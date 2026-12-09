import dotenv from "dotenv";
import fs from "fs";
import { google } from "googleapis";
import pLimit from "p-limit";
import path from "path";
import { fileURLToPath } from "url";
import { callOpenRouter } from "./ai_calls.js";
import {
  getKeywordMatchVariants,
  isSameMarketTopic,
  PUBLISHER_SITES,
} from "./constants.js";
import pool from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

export { PUBLISHER_SITES };

const DEFAULT_DAYS = 7;
const DEFAULT_MAX_KEYWORDS = 140;
const DEFAULT_MAX_AI_CANDIDATES = 160;

const JUNK_QUERY_REGEX =
  /\b(login|log in|signin|sign in|signup|sign up|careers|contact us|privacy policy|terms of service|terms and conditions|about us|cookie|unsubscribe|wikipedia|wiki|salary|jobs|internship|ppt|free download|how to|what is|why is|meaning|definition)\b/i;

const COMMERCIAL_MODIFIER_REGEX =
  /\b(market|size|share|forecast|growth|trends|industry|outlook|report|analysis|demand|revenue|valuation|companies|manufacturers|suppliers|vendors|segments)\b/i;

const GEO_QUALIFIER_REGEX =
  /\b(us|uk|usa|uae|eu|apac|gcc|mena|latam|ksa|asean|global|europe|asia|north america|south america|latin america|middle east|africa|india|china|japan|germany|france|italy|spain|canada|australia|brazil|mexico|korea)\b/i;

function resolveProjectFile(envVal, defaultName) {
  if (envVal) {
    const resolved = path.resolve(envVal);
    if (fs.existsSync(resolved)) return resolved;
  }
  const cwdPath = path.resolve(defaultName);
  if (fs.existsSync(cwdPath)) return cwdPath;
  return path.resolve(__dirname, "..", defaultName);
}

export function generateBaseSlug(keyword) {
  if (!keyword) return "";
  let slug = keyword
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (slug && !slug.includes("market")) {
    slug += "-market";
  }
  return slug;
}

// ── Google Search Console Auth ───────────────────────────────────────────────
async function getGscService() {
  const credentialsPath = resolveProjectFile(
    process.env.GSC_CLIENT_SECRET_FILE,
    "credentials.json",
  );
  const tokenPath = resolveProjectFile(
    process.env.GSC_TOKEN_FILE,
    "token.json",
  );

  if (!fs.existsSync(credentialsPath)) {
    throw new Error(`GSC credentials file not found at ${credentialsPath}`);
  }
  if (!fs.existsSync(tokenPath)) {
    throw new Error(`GSC token.json file not found at ${tokenPath}`);
  }

  const credString = fs.readFileSync(credentialsPath, "utf8");
  const credentials = JSON.parse(credString);
  const { client_secret, client_id, redirect_uris } =
    credentials.installed || credentials.web;

  const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris ? redirect_uris[0] : "http://localhost:3000",
  );

  const tokenString = fs.readFileSync(tokenPath, "utf8");
  const token = JSON.parse(tokenString);
  oAuth2Client.setCredentials(token);

  // Refresh access token if expired
  await oAuth2Client.getAccessToken();

  return google.searchconsole({ version: "v1", auth: oAuth2Client });
}

// ── Fetch Raw GSC Queries ────────────────────────────────────────────────────
async function fetchGscData(service, siteUrl, days = DEFAULT_DAYS) {
  // GSC has a 2-3 day processing lag for search data.
  // Setting endDate to 2 days ago targets the most recent available window.
  const endDate = new Date();
  endDate.setDate(endDate.getDate() - 2);

  const startDate = new Date(endDate);
  startDate.setDate(endDate.getDate() - Math.max(1, days) + 1);

  const formatDate = (date) => date.toISOString().split("T")[0];

  const body = {
    startDate: formatDate(startDate),
    endDate: formatDate(endDate),
    dimensions: ["query", "page"],
    dataState: "all",
    rowLimit: 5000,
    startRow: 0,
  };

  console.log(
    `   📅 Date range: ${body.startDate} to ${body.endDate} (${days} day${days > 1 ? "s" : ""})`,
  );

  const response = await service.searchanalytics.query({
    siteUrl,
    requestBody: body,
  });

  return response.data.rows || [];
}

// ── Fetch Category Slugs by Publisher ────────────────────────────────────────
async function fetchCategories(publisher) {
  if (publisher.type === "new") {
    const res = await pool.query(
      `
      SELECT c.label, c.slug 
      FROM "category" c 
      JOIN "publisher" p ON c."publisherId" = p.id 
      WHERE p.code = $1 
      ORDER BY c.label ASC
      `,
      [publisher.publisherCode],
    );
    return res.rows;
  } else {
    const res = await pool.query(
      `
      SELECT label, link AS slug 
      FROM "categories" 
      WHERE prefix = $1 
      ORDER BY label ASC
      `,
      [publisher.publisherCode],
    );
    return res.rows;
  }
}

// ── Score Query Commercial Intent Before AI ──────────────────────────────────
function scorePreCandidate({ keyword, page_url, impressions, clicks, position }) {
  let score = Math.log10((impressions || 0) + 1) * 10 + (clicks || 0) * 5;
  if (COMMERCIAL_MODIFIER_REGEX.test(keyword)) score += 15;
  if (GEO_QUALIFIER_REGEX.test(keyword)) score += 5;
  if (position >= 4 && position <= 35) score += 5;
  if (page_url && /\/reports\/[^/?#]+/i.test(page_url)) score += 3;
  return score;
}

function extractReportSlug(pageUrl) {
  if (!pageUrl) return null;
  try {
    const pathname = new URL(pageUrl).pathname;
    const match = pathname.match(/\/reports\/([^/?#]+)/i);
    if (!match) return null;
    return decodeURIComponent(match[1]).replace(/\/+$/, "") || null;
  } catch {
    return null;
  }
}

// ── Check Existing Keywords in DB (Exclude Active & Queue; Flag Inactive) ───
async function filterCandidatesAgainstDb(candidateQueries, publisher) {
  if (candidateQueries.length === 0) {
    return { candidates: [], inactiveReportMap: new Map(), activeSkipCount: 0, gscSkipCount: 0, sameTopicSkipCount: 0 };
  }

  // Build exact + "market"-stripped variants so legacy titles without "Market" match cleanly
  const variantSet = new Set();
  for (const q of candidateQueries) {
    for (const v of getKeywordMatchVariants(q.keyword)) {
      variantSet.add(v);
    }
  }
  const allVariants = Array.from(variantSet);

  // 1. Exclude anything already in GSCKeywords (any status: pending, processing, approved, rejected)
  const gscSet = new Set();
  const chunkSize = 1000;
  for (let i = 0; i < allVariants.length; i += chunkSize) {
    const slice = allVariants.slice(i, i + chunkSize);
    const gscRes = await pool.query(
      `
      SELECT LOWER(market_keyword) AS kw 
      FROM "GSCKeywords" 
      WHERE publisher_code = $1 
        AND LOWER(market_keyword) = ANY($2)
      `,
      [publisher.publisherCode, slice],
    );
    gscRes.rows.forEach((r) => gscSet.add(r.kw));
  }

  // 2. Check existing reports in report / ${prefix}_report
  const activeSet = new Set();
  const inactiveReportMap = new Map(); // lower(marketKeyword) -> inactive report ID

  for (let i = 0; i < allVariants.length; i += 500) {
    const slice = allVariants.slice(i, i + 500);
    let reportRes;
    if (publisher.type === "new") {
      reportRes = await pool.query(
        `
        SELECT id, LOWER("marketKeyword") AS kw, active
        FROM "report"
        WHERE publisher_code = $1
          AND LOWER("marketKeyword") = ANY($2)
        `,
        [publisher.publisherCode, slice],
      );
    } else {
      reportRes = await pool.query(
        `
        SELECT id, LOWER("marketKeyword") AS kw, active
        FROM "${publisher.publisherCode}_report"
        WHERE LOWER("marketKeyword") = ANY($1)
        `,
        [slice],
      );
    }

    for (const r of reportRes.rows) {
      if (r.active) {
        activeSet.add(r.kw);
      } else if (!inactiveReportMap.has(r.kw)) {
        inactiveReportMap.set(r.kw, r.id);
      }
    }
  }

  let gscSkipCount = 0;
  let activeSkipCount = 0;
  let sameTopicSkipCount = 0;

  const candidates = [];
  for (const c of candidateQueries) {
    const variants = getKeywordMatchVariants(c.keyword);
    if (variants.some((v) => gscSet.has(v))) {
      gscSkipCount++;
      continue;
    }
    if (variants.some((v) => activeSet.has(v))) {
      activeSkipCount++;
      continue;
    }

    // Immediate same-topic guard against the landing page URL slug
    const sourceSlug = extractReportSlug(c.page_url);
    if (sourceSlug && isSameMarketTopic(c.keyword, sourceSlug)) {
      sameTopicSkipCount++;
      continue;
    }

    // Carry over any inactive match across variants
    for (const v of variants) {
      if (inactiveReportMap.has(v)) {
        inactiveReportMap.set(c.keyword.trim().toLowerCase(), inactiveReportMap.get(v));
        break;
      }
    }

    candidates.push({ ...c, source_slug: sourceSlug });
  }

  return { candidates, inactiveReportMap, activeSkipCount, gscSkipCount, sameTopicSkipCount };
}

// ── Batch Resolve Source Reports & Drop Same-Topic Collisions Pre-AI ─────────
async function attachSourceReportsAndFilterSameTopic(candidates, publisher) {
  if (candidates.length === 0) return { filtered: [], sameSourceDbSkipped: 0 };

  const sourceBySlug = new Map();
  const legacyIds = new Set();
  const slugs = new Set();

  for (const c of candidates) {
    if (!c.source_slug) continue;
    slugs.add(c.source_slug);
    const idMatch = c.source_slug.match(/-(\d+)$/);
    if (idMatch) legacyIds.add(parseInt(idMatch[1], 10));
  }

  if (publisher.type === "new" && slugs.size > 0) {
    const res = await pool.query(
      `SELECT id, slug, "marketKeyword" FROM "report" WHERE publisher_code = $1 AND slug = ANY($2) AND active = true`,
      [publisher.publisherCode, Array.from(slugs)],
    );
    for (const r of res.rows) {
      sourceBySlug.set(r.slug, { id: r.id, marketKeyword: r.marketKeyword });
    }
  } else if (publisher.type !== "new") {
    const sourceById = new Map();
    if (legacyIds.size > 0) {
      const idRes = await pool.query(
        `SELECT id, slug, "marketKeyword" FROM "${publisher.publisherCode}_report" WHERE id = ANY($1::int[]) AND active = true`,
        [Array.from(legacyIds)],
      );
      for (const r of idRes.rows) {
        sourceById.set(r.id, { id: r.id, marketKeyword: r.marketKeyword });
        if (r.slug) sourceBySlug.set(r.slug, { id: r.id, marketKeyword: r.marketKeyword });
      }
    }
    const missingSlugs = Array.from(slugs).filter((s) => !sourceBySlug.has(s));
    if (missingSlugs.length > 0) {
      const slugRes = await pool.query(
        `SELECT id, slug, "marketKeyword" FROM "${publisher.publisherCode}_report" WHERE slug = ANY($1) AND active = true`,
        [missingSlugs],
      );
      for (const r of slugRes.rows) {
        sourceBySlug.set(r.slug, { id: r.id, marketKeyword: r.marketKeyword });
      }
    }
    for (const s of slugs) {
      if (!sourceBySlug.has(s)) {
        const idMatch = s.match(/-(\d+)$/);
        if (idMatch) {
          const hit = sourceById.get(parseInt(idMatch[1], 10));
          if (hit) sourceBySlug.set(s, hit);
        }
      }
    }
  }

  const filtered = [];
  let sameSourceDbSkipped = 0;

  for (const c of candidates) {
    const src = c.source_slug ? sourceBySlug.get(c.source_slug) : null;
    if (src?.marketKeyword && isSameMarketTopic(c.keyword, src.marketKeyword)) {
      sameSourceDbSkipped++;
      continue;
    }
    filtered.push({
      ...c,
      source_report_id: src?.id || null,
      source_market_keyword: src?.marketKeyword || null,
    });
  }

  return { filtered, sameSourceDbSkipped };
}

// ── Batch Post-AI Check for Normalized Keywords Against DB ───────────────────
async function batchFilterNormalizedKeywords(items, publisher) {
  if (items.length === 0) return { verified: [], postAiSkipped: 0 };

  const variantSet = new Set();
  const baseSlugSet = new Set();
  for (const i of items) {
    for (const v of getKeywordMatchVariants(i.market_keyword)) {
      variantSet.add(v);
    }
    const bs = generateBaseSlug(i.market_keyword);
    if (bs) {
      baseSlugSet.add(bs);
      baseSlugSet.add(bs.replace(/-market$/, ""));
    }
  }
  const allVariants = Array.from(variantSet);
  const baseSlugs = Array.from(baseSlugSet);

  // 1. Batch check GSCKeywords
  const gscRes = await pool.query(
    `SELECT LOWER(market_keyword) AS kw FROM "GSCKeywords" WHERE publisher_code = $1 AND LOWER(market_keyword) = ANY($2)`,
    [publisher.publisherCode, allVariants],
  );
  const gscSet = new Set(gscRes.rows.map((r) => r.kw));

  // 2. Batch check report / ${prefix}_report
  const activeKwSet = new Set();
  const activeSlugSet = new Set();
  const inactiveByKw = new Map();

  if (publisher.type === "new") {
    const repRes = await pool.query(
      `
      SELECT id, active, LOWER("marketKeyword") AS kw, LOWER(slug) AS slug
      FROM "report"
      WHERE publisher_code = $1
        AND (LOWER("marketKeyword") = ANY($2) OR LOWER(slug) = ANY($3))
      `,
      [publisher.publisherCode, allVariants, baseSlugs],
    );
    for (const r of repRes.rows) {
      if (r.active) {
        activeKwSet.add(r.kw);
        if (r.slug) activeSlugSet.add(r.slug);
      } else {
        if (!inactiveByKw.has(r.kw)) inactiveByKw.set(r.kw, []);
        inactiveByKw.get(r.kw).push(r.id);
      }
    }
  } else {
    const repRes = await pool.query(
      `
      SELECT id, active, LOWER("marketKeyword") AS kw
      FROM "${publisher.publisherCode}_report"
      WHERE LOWER("marketKeyword") = ANY($1)
      `,
      [allVariants],
    );
    for (const r of repRes.rows) {
      if (r.active) {
        activeKwSet.add(r.kw);
      } else {
        if (!inactiveByKw.has(r.kw)) inactiveByKw.set(r.kw, []);
        inactiveByKw.get(r.kw).push(r.id);
      }
    }
  }

  const verified = [];
  let postAiSkipped = 0;

  for (const item of items) {
    const variants = getKeywordMatchVariants(item.market_keyword);
    const baseSlug = generateBaseSlug(item.market_keyword);
    const slugNoMarket = baseSlug.replace(/-market$/, "");

    const inGsc = variants.some((v) => gscSet.has(v));
    const inActiveDb =
      variants.some((v) => activeKwSet.has(v)) ||
      activeSlugSet.has(baseSlug) ||
      activeSlugSet.has(slugNoMarket);

    const sourceSlug = extractReportSlug(item.page_url);
    const matchesSource =
      (item.source_market_keyword &&
        isSameMarketTopic(item.market_keyword, item.source_market_keyword)) ||
      (sourceSlug && isSameMarketTopic(item.market_keyword, sourceSlug));

    if (inGsc || inActiveDb || matchesSource) {
      postAiSkipped++;
      continue;
    }

    const inactiveIds = new Set();
    for (const v of variants) {
      for (const id of inactiveByKw.get(v) || []) inactiveIds.add(id);
    }

    verified.push({
      ...item,
      dbInactiveIds: Array.from(inactiveIds),
    });
  }

  return { verified, postAiSkipped };
}

// ── Resolve Source Report ID from GSC page_url ───────────────────────────────
async function resolveSourceReportId(pageUrl, publisher) {
  if (!pageUrl) return null;
  let pathname = "";
  try {
    pathname = new URL(pageUrl).pathname;
  } catch {
    return null;
  }

  const match = pathname.match(/\/reports\/([^/?#]+)/i);
  if (!match) return null;
  const slug = decodeURIComponent(match[1]).replace(/\/+$/, "");
  if (!slug) return null;

  if (publisher.type === "new") {
    const res = await pool.query(
      `SELECT id FROM "report" WHERE publisher_code = $1 AND slug = $2 AND active = true LIMIT 1`,
      [publisher.publisherCode, slug],
    );
    return res.rows[0]?.id || null;
  } else {
    // Fast path: legacy URLs end with -<id> (indexed primary key lookup)
    const idMatch = slug.match(/-(\d+)$/);
    if (idMatch) {
      const parsedId = parseInt(idMatch[1], 10);
      const idRes = await pool.query(
        `SELECT id FROM "${publisher.publisherCode}_report" WHERE id = $1 AND active = true LIMIT 1`,
        [parsedId],
      );
      if (idRes.rows[0]?.id) return idRes.rows[0].id;
    }

    const res = await pool.query(
      `SELECT id FROM "${publisher.publisherCode}_report" WHERE slug = $1 AND active = true LIMIT 1`,
      [slug],
    );
    return res.rows[0]?.id || null;
  }
}

// ── Post-process and Normalize Keyword Casing ──────────────────────────────
function formatMarketKeyword(keyword) {
  if (!keyword) return "";
  let formatted = keyword.trim();

  const uppercaseWords = [
    "US", "UK", "USA", "UAE", "EU", "APAC", "GCC", "MENA", "LATAM", "KSA", "ASEAN",
    "MRO", "EV", "PLC", "LAN", "AI", "SAML", "HSS", "FMCG", "B2B", "3PL", "GPS", "IoT", "RFID", "CSP", "OEM", "LLM"
  ];

  for (const word of uppercaseWords) {
    const regex = new RegExp(`\\b${word}\\b`, "gi");
    formatted = formatted.replace(regex, word);
  }

  return formatted;
}

// ── Streamlined AI Evaluation with High-Intent & Anti-Cannibalization Scoring ─
async function evaluateKeywordsWithAI(batch, categorySlugs) {
  const aiPayload = batch.map((item, idx) => ({
    idx,
    keyword: item.keyword,
    source_topic: item.source_market_keyword || item.source_slug || null,
    page_url: item.page_url,
    impressions: item.impressions,
  }));

  const prompt = `You are a B2B Market Research Analyst.
Filter, score, and classify Google Search Console queries into high-intent syndicated market research report titles.

Allowed Category Slugs:
${JSON.stringify(categorySlugs)}

Input Queries (each has "idx", "keyword", "source_topic" of the landing page, "page_url", and "impressions"):
${JSON.stringify(aiPayload, null, 2)}

Instructions:
1. Include ONLY queries that represent a genuinely NEW, high-intent B2B commercial market research report topic (e.g., "Abemaciclib Market", "Japan Diabetic Retinopathy Market", "US Tall Oil Fatty Acid Market").
2. CRITICAL — NO SAME-MARKET CANNIBALIZATION: Compare "keyword" against the landing page's "source_topic". EXCLUDE any query that refers to the SAME underlying market as "source_topic" — including:
   - Adding/removing "Market", "Size", "Share", "Forecast", "Industry", or "Report" (e.g., keyword "Cyanine Dye Market" on source_topic "Cyanine Dye" -> EXCLUDE!)
   - Singular/plural, spacing, hyphens, conjunctions, or punctuation variants (e.g., "Germanium68 Gallium68 Generator" vs "Germanium 68 and Gallium 68 Generators", "Flowmeter" vs "Flow Meter" -> EXCLUDE!)
   - Abbreviations/acronyms or minor synonyms of the exact same report (e.g., "UTI Market" vs "Urinary Tract Infection (UTI)", "AR Inhibitor" vs "Antiandrogen", "PAT Market" vs "Process Analytical Technology (PAT)", "Egypt" vs "Egyptian", "Drugs" vs "Medication" -> EXCLUDE!)
   ONLY include a query if it deserves its OWN separate report (e.g., a specific country/region when source_topic is global or a different region, a narrower sub-segment, or a distinct adjacent product/application).
3. EXCLUDE navigational noise ("careers", "contact us", "login"), informational/academic questions ("what is", "how does", "pdf", "salary", "jobs"), overly vague single-word terms without commercial report intent, and irrelevant non-market queries.
4. Score commercial B2B report buyer intent on a scale of 1 to 10 ("intent_score"). Include ONLY items with intent_score >= 7.
5. For each valid NEW high-intent keyword:
   - Keep the exact "idx" from the input item.
   - Convert "market_keyword" into Title Case and end with "Market" (not "Market Report" or "Market Size").
   - Country codes, country names, and regional acronyms MUST be fully uppercase: "US" (NOT "Us"), "UK" (NOT "Uk"), "USA", "UAE", "EU", "APAC", "GCC", "MENA", "LATAM", "KSA".
   - Common industry acronyms must also be uppercase where appropriate ("MRO", "EV", "PLC", "LAN", "AI", "SAML", "HSS", "FMCG", "CSP", "OEM", "LLM").
   - Assign the single best matching "category_slug" from Allowed Category Slugs.
6. Output strictly a compact JSON object with a "results" array:
{"results":[{"idx":0,"market_keyword":"Standardized Title Case Market Keyword","category_slug":"exact-matching-category-slug","intent_score":9}]}`;

  const response = await callOpenRouter(prompt, "deepseek/deepseek-chat", {
    temperature: 0.1,
    max_tokens: 8192,
  });

  let parsed = [];
  try {
    let cleanText = response.text.trim();
    if (cleanText.startsWith("```json")) {
      cleanText = cleanText
        .replace(/^```json/, "")
        .replace(/```$/, "")
        .trim();
    } else if (cleanText.startsWith("```")) {
      cleanText = cleanText.replace(/^```/, "").replace(/```$/, "").trim();
    }
    const rawParsed = JSON.parse(cleanText);
    if (Array.isArray(rawParsed)) {
      parsed = rawParsed;
    } else if (rawParsed && typeof rawParsed === "object") {
      if (Array.isArray(rawParsed.results)) {
        parsed = rawParsed.results;
      } else {
        const firstArray = Object.values(rawParsed).find((v) => Array.isArray(v));
        parsed = firstArray || [];
      }
    } else {
      parsed = [];
    }
  } catch (err) {
    console.error("⚠️ Failed to parse AI JSON response:", response.text);
    return [];
  }

  const validCategorySlugs = new Set(categorySlugs);
  const results = [];

  for (const item of parsed || []) {
    const source = batch[item.idx];
    if (!source) continue;
    if (!item.market_keyword || !validCategorySlugs.has(item.category_slug)) continue;

    const intentScore = Number(item.intent_score) || 7;
    if (intentScore < 7) continue;

    results.push({
      market_keyword: formatMarketKeyword(item.market_keyword),
      category_slug: item.category_slug,
      intent_score: intentScore,
      raw_keyword: source.keyword,
      page_url: source.page_url,
      impressions: source.impressions || 0,
      source_report_id: source.source_report_id || null,
      source_market_keyword: source.source_market_keyword || null,
    });
  }

  return results;
}

// ── Safely Delete Inactive Drafts & Insert into GSCKeywords ──────────────────
async function replaceInactiveAndInsertGscKeywords(
  selectedKeywords,
  publisher,
  dryRun = false,
) {
  let insertedCount = 0;
  let replacedInactiveCount = 0;
  const sourceIdCache = new Map();

  for (const item of selectedKeywords) {
    let sourceReportId = item.source_report_id || null;
    if (!sourceReportId && item.page_url) {
      if (sourceIdCache.has(item.page_url)) {
        sourceReportId = sourceIdCache.get(item.page_url);
      } else {
        sourceReportId = await resolveSourceReportId(item.page_url, publisher);
        sourceIdCache.set(item.page_url, sourceReportId);
      }
    }
    const inactiveIds = Array.from(new Set(item.inactiveIds || []));

    if (dryRun) {
      console.log(
        `   [DRY RUN] Would insert: "${item.market_keyword}" | Cat: ${item.category_slug} | Intent: ${item.intent_score} | Imp: ${item.impressions} | SourceReportID: ${sourceReportId || "none"}${inactiveIds.length > 0 ? ` | Would delete inactive report IDs: [${inactiveIds.join(", ")}]` : ""}`,
      );
      insertedCount++;
      if (inactiveIds.length > 0) replacedInactiveCount += inactiveIds.length;
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Delete any matching inactive (active = false) drafts so GSC priority creates a clean fresh report
      for (const inactiveId of inactiveIds) {
        let delRes;
        if (publisher.type === "new") {
          delRes = await client.query(
            `DELETE FROM "report" WHERE publisher_code = $1 AND id = $2 AND active = false RETURNING id`,
            [publisher.publisherCode, inactiveId],
          );
        } else {
          // Child tables (_marketAnalysis, _marketReport, _rd, _report_localization) use ON DELETE CASCADE
          delRes = await client.query(
            `DELETE FROM "${publisher.publisherCode}_report" WHERE id = $1 AND active = false RETURNING id`,
            [inactiveId],
          );
        }
        if (delRes.rowCount > 0) {
          replacedInactiveCount++;
          console.log(
            `   🗑️ Deleted inactive ${publisher.publisherCode} report ID ${inactiveId} in favor of GSC priority keyword "${item.market_keyword}"`,
          );
        }
      }

      const insRes = await client.query(
        `
        INSERT INTO "GSCKeywords" (
          "market_keyword",
          "publisher_code",
          "category_slug",
          "status",
          "source_url",
          "source_report_id",
          "impressions",
          "createdAt",
          "updatedAt"
        )
        VALUES ($1, $2, $3, 'pending', $4, $5, $6, NOW(), NOW())
        ON CONFLICT ("market_keyword", "publisher_code") DO NOTHING
        RETURNING id
        `,
        [
          item.market_keyword,
          publisher.publisherCode,
          item.category_slug,
          item.page_url || null,
          sourceReportId,
          item.impressions || 0,
        ],
      );

      await client.query("COMMIT");

      if (insRes.rowCount > 0) {
        insertedCount++;
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(
        `⚠️ Error inserting keyword "${item.market_keyword}": ${err.message}`,
      );
    } finally {
      client.release();
    }
  }

  return { insertedCount, replacedInactiveCount };
}

// ── Process One Publisher ───────────────────────────────────────────────────
async function processPublisher(service, publisher, options) {
  const maxKeywords = options.limit || DEFAULT_MAX_KEYWORDS;

  console.log(`\n============================================================`);
  console.log(
    `🌐 Processing: ${publisher.domain} (${publisher.publisherCode.toUpperCase()} - ${publisher.type.toUpperCase()})`,
  );
  console.log(`   Site URL: ${publisher.siteUrl} | Max New Keywords: ${maxKeywords}`);
  console.log(`============================================================`);

  // 1. Fetch Categories
  console.log(`📂 Fetching categories from DB...`);
  const categories = await fetchCategories(publisher);
  const categorySlugs = categories.map((c) => c.slug);
  console.log(`✅ Loaded ${categorySlugs.length} categories.`);
  if (categorySlugs.length === 0) {
    console.warn(
      `⚠️ No categories found for publisher ${publisher.publisherCode}. Skipping.`,
    );
    return { publisher: publisher.publisherCode, inserted: 0, replacedInactive: 0 };
  }

  // 2. Fetch GSC Queries
  console.log(
    `🔍 Fetching GSC data (Lookback: ${options.days} days, Min Impressions: ${options.minImpressions})...`,
  );
  let rows = [];
  try {
    rows = await fetchGscData(service, publisher.siteUrl, options.days);
  } catch (err) {
    console.error(
      `❌ Failed to fetch GSC data for ${publisher.siteUrl}:`,
      err.message,
    );
    return { publisher: publisher.publisherCode, inserted: 0, replacedInactive: 0, error: err.message };
  }

  console.log(`📊 Total GSC query-page rows returned: ${rows.length}`);
  if (rows.length === 0) {
    console.log(`ℹ️ No GSC queries found. Moving to next publisher.`);
    return { publisher: publisher.publisherCode, inserted: 0, replacedInactive: 0 };
  }

  // 3. Deduplicate & Pre-filter Junk + Score Commercial Intent
  const queryMap = new Map();
  for (const row of rows) {
    const keyword = (row.keys?.[0] || "").trim();
    const pageUrl = row.keys?.[1] || "";
    const impressions = row.impressions || 0;
    const clicks = row.clicks || 0;
    const position = row.position || 100;

    if (!keyword || keyword.length < 3) continue;
    if (impressions < options.minImpressions) continue;
    if (JUNK_QUERY_REGEX.test(keyword)) continue;
    if (keyword.split(/\s+/).length < 2 && !/market/i.test(keyword)) continue;

    const kwKey = keyword.toLowerCase();
    const isReportPage = /\/reports\/[^/?#]+/i.test(pageUrl);
    const existing = queryMap.get(kwKey);

    if (!existing) {
      queryMap.set(kwKey, {
        keyword,
        page_url: pageUrl,
        impressions,
        clicks,
        position,
        isReportPage,
      });
    } else {
      // Accumulate impressions and prefer a /reports/ URL for source cross-linking
      existing.impressions += impressions;
      existing.clicks += clicks;
      existing.position = Math.min(existing.position, position);
      if (
        (isReportPage && !existing.isReportPage) ||
        (isReportPage === existing.isReportPage && impressions > (existing._bestPageImp || 0))
      ) {
        existing.page_url = pageUrl;
        existing.isReportPage = isReportPage;
        existing._bestPageImp = impressions;
      }
    }
  }

  const candidateQueries = Array.from(queryMap.values())
    .map((item) => ({
      ...item,
      preScore: scorePreCandidate(item),
    }))
    .sort((a, b) => b.preScore - a.preScore || b.impressions - a.impressions);

  console.log(
    `🎯 Unique high-signal queries passing pre-filters: ${candidateQueries.length}`,
  );

  // 4. Exclude already-queued GSCKeywords & Active DB reports (Keep Inactive for replacement)
  console.log(
    `🔎 Checking DB (excluding GSCKeywords & active reports; flagging inactive drafts)...`,
  );
  const {
    candidates: freshCandidates,
    inactiveReportMap,
    activeSkipCount,
    gscSkipCount,
    sameTopicSkipCount,
  } = await filterCandidatesAgainstDb(candidateQueries, publisher);

  console.log(
    `✨ Candidates after DB check: ${freshCandidates.length} (Skipped ${gscSkipCount} in GSCKeywords, ${activeSkipCount} active in DB, ${sameTopicSkipCount} same-slug; ${inactiveReportMap.size} inactive match(es) eligible for priority replacement)`,
  );

  if (freshCandidates.length === 0) {
    console.log(
      `🎉 All high-signal GSC queries are already active or queued. Nothing new to add!`,
    );
    return { publisher: publisher.publisherCode, inserted: 0, replacedInactive: 0 };
  }

  // Resolve source reports and filter out queries matching their source report's marketKeyword
  const aiCap =
    options.maxAiCandidates ||
    Math.max(Math.ceil(maxKeywords * 2.5), DEFAULT_MAX_AI_CANDIDATES);
  const preAiPool = freshCandidates.slice(0, aiCap * 2);
  const { filtered: nonDuplicateCandidates, sameSourceDbSkipped } =
    await attachSourceReportsAndFilterSameTopic(preAiPool, publisher);

  if (sameSourceDbSkipped > 0) {
    console.log(
      `   🛡️ Excluded ${sameSourceDbSkipped} query(s) matching their source report's marketKeyword.`,
    );
  }

  if (nonDuplicateCandidates.length === 0) {
    console.log(
      `🎉 Remaining candidates matched existing source report topics. Nothing new to add!`,
    );
    return { publisher: publisher.publisherCode, inserted: 0, replacedInactive: 0 };
  }

  const toEvaluate = nonDuplicateCandidates.slice(0, aiCap);

  const batches = [];
  for (let i = 0; i < toEvaluate.length; i += options.batchSize) {
    batches.push(toEvaluate.slice(i, i + options.batchSize));
  }

  console.log(
    `🤖 Sending top ${toEvaluate.length} candidate queries to OpenRouter DeepSeek in ${batches.length} batch(es)...`,
  );

  const limiter = pLimit(options.concurrency);
  const aiApprovedRaw = [];

  const batchPromises = batches.map((batch, index) =>
    limiter(async () => {
      const batchNum = index + 1;
      console.log(
        `   ⏳ Evaluating batch ${batchNum}/${batches.length} (${batch.length} queries)...`,
      );
      try {
        const validItems = await evaluateKeywordsWithAI(batch, categorySlugs);
        console.log(
          `      ✓ Approved ${validItems.length} high-intent market keywords in batch ${batchNum}`,
        );
        aiApprovedRaw.push(...validItems);
      } catch (err) {
        console.error(`      ❌ Batch ${batchNum} AI error:`, err.message);
      }
    }),
  );

  await Promise.all(batchPromises);

  // 5. Deduplicate post-AI normalized keywords & re-check against active DB reports
  const dedupedNormalized = new Map();
  for (const item of aiApprovedRaw) {
    const key = item.market_keyword.toLowerCase();
    const existing = dedupedNormalized.get(key);
    if (
      !existing ||
      item.intent_score > existing.intent_score ||
      (item.intent_score === existing.intent_score && item.impressions > existing.impressions)
    ) {
      dedupedNormalized.set(key, item);
    }
  }

  const scoreFinalCandidate = (item) =>
    (item.intent_score || 7) * 1.5 + Math.log10((item.impressions || 0) + 1) * 4;

  const rankedNormalized = Array.from(dedupedNormalized.values()).sort(
    (a, b) => scoreFinalCandidate(b) - scoreFinalCandidate(a) || b.impressions - a.impressions,
  );

  const { verified, postAiSkipped } = await batchFilterNormalizedKeywords(
    rankedNormalized,
    publisher,
  );

  const verifiedCandidates = verified.map((item) => {
    const rawInactiveId = inactiveReportMap.get(item.raw_keyword.toLowerCase());
    const combinedInactiveIds = new Set(item.dbInactiveIds || []);
    if (rawInactiveId) combinedInactiveIds.add(rawInactiveId);
    return {
      ...item,
      inactiveIds: Array.from(combinedInactiveIds),
    };
  });

  const selectedTop = verifiedCandidates.slice(0, maxKeywords);

  console.log(
    `\n📋 Post-AI Selection: ${selectedTop.length} selected (max ${maxKeywords}) from ${verifiedCandidates.length} verified high-intent keywords (Post-AI DB duplicates skipped: ${postAiSkipped}).`,
  );

  // 6. Delete matching inactive drafts & insert into GSCKeywords
  console.log(
    `💾 Storing top ${selectedTop.length} keywords into "GSCKeywords"${options.dryRun ? " [DRY RUN]" : ""}...`,
  );
  const { insertedCount, replacedInactiveCount } =
    await replaceInactiveAndInsertGscKeywords(selectedTop, publisher, options.dryRun);

  console.log(`\n✅ Finished ${publisher.domain}:`);
  console.log(`   - GSC Rows Analyzed: ${rows.length}`);
  console.log(`   - Fresh Pre-filtered Candidates: ${freshCandidates.length}`);
  console.log(`   - Top Selected (cap ${maxKeywords}): ${selectedTop.length}`);
  console.log(`   - Inactive DB Reports Replaced: ${replacedInactiveCount}`);
  console.log(`   - Inserted into GSCKeywords: ${insertedCount}`);

  if (selectedTop.length > 0) {
    console.log(
      `\n📌 Sample Selected Keywords for ${publisher.publisherCode.toUpperCase()}:`,
    );
    selectedTop.slice(0, 10).forEach((kw, idx) => {
      console.log(
        `   ${idx + 1}. "${kw.market_keyword}" [Intent: ${kw.intent_score}, Imp: ${kw.impressions}] -> ${kw.category_slug}${kw.inactiveIds?.length ? ` (replaces inactive ID: ${kw.inactiveIds.join(",")})` : ""}`,
      );
    });
  }

  return {
    publisher: publisher.publisherCode,
    inserted: insertedCount,
    replacedInactive: replacedInactiveCount,
  };
}

// ── Exported Programmatic Entrypoint (Used by Cron Worker & CLI) ─────────────
export async function syncAllPublishersFromGSC(options = {}) {
  const resolvedOptions = {
    dryRun: Boolean(options.dryRun),
    days: options.days || DEFAULT_DAYS,
    minImpressions: options.minImpressions || 1,
    limit: options.limit || DEFAULT_MAX_KEYWORDS,
    batchSize: options.batchSize || 40,
    concurrency: options.concurrency || 3,
    maxAiCandidates: options.maxAiCandidates || null,
    publisher: options.publisher || null,
  };

  console.log(`🚀 Starting GSC Keyword Harvester`);
  console.log(`⚙️  Options:`, resolvedOptions);

  const service = await getGscService();

  const targets = resolvedOptions.publisher
    ? PUBLISHER_SITES.filter(
        (p) =>
          p.publisherCode.toLowerCase() === resolvedOptions.publisher.toLowerCase() ||
          p.domain.toLowerCase().includes(resolvedOptions.publisher.toLowerCase()),
      )
    : PUBLISHER_SITES;

  if (targets.length === 0) {
    throw new Error(
      `No matching publisher found for argument: ${resolvedOptions.publisher}`,
    );
  }

  const pubLimiter = pLimit(2);
  const summary = await Promise.all(
    targets.map((publisher) =>
      pubLimiter(() => processPublisher(service, publisher, resolvedOptions)),
    ),
  );

  console.log(`\n🎉 All ${targets.length} publisher(s) synced successfully.`);
  return summary;
}

// ── CLI Execution ────────────────────────────────────────────────────────────
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const publisherArg = args
    .find((a) => a.startsWith("--publisher="))
    ?.split("=")[1];
  const daysArg =
    parseInt(args.find((a) => a.startsWith("--days="))?.split("=")[1], 10) ||
    DEFAULT_DAYS;
  const minImpArg =
    parseInt(
      args.find((a) => a.startsWith("--min-impressions="))?.split("=")[1],
      10,
    ) || 1;
  const limitArg =
    parseInt(args.find((a) => a.startsWith("--limit="))?.split("=")[1], 10) ||
    DEFAULT_MAX_KEYWORDS;
  const batchSizeArg =
    parseInt(
      args.find((a) => a.startsWith("--batch-size="))?.split("=")[1],
      10,
    ) || 40;
  const concurrencyArg =
    parseInt(
      args.find((a) => a.startsWith("--concurrency="))?.split("=")[1],
      10,
    ) || 3;

  syncAllPublishersFromGSC({
    dryRun,
    publisher: publisherArg,
    days: daysArg,
    minImpressions: minImpArg,
    limit: limitArg,
    batchSize: batchSizeArg,
    concurrency: concurrencyArg,
  })
    .catch((err) => {
      console.error("❌ Fatal Error:", err);
      process.exitCode = 1;
    })
    .finally(() => {
      pool.end();
    });
}
