import crypto from "crypto";
import dotenv from "dotenv";
import fs from "fs";
import pLimit from "p-limit";
import path from "path";
import { fileURLToPath } from "url";
import { callAI } from "./ai_calls.js";
import {
  DEFAULT_REPORT_PRICE,
  canonicalizeMarketTopic,
  getKeywordMatchVariants,
  getNoOfPages,
} from "./constants.js";
import pool from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const REPORTS_DIR = path.resolve(__dirname, "..", "reports");
const CACHE_PATH = path.join(REPORTS_DIR, "crm_dir_llm_cache.json");
const PLAN_JSON_PATH = path.join(REPORTS_DIR, "crm_to_dir_plan.json");
const PLAN_CSV_PATH = path.join(REPORTS_DIR, "crm_to_dir_plan.csv");

const GLOBAL_REGION_DATA = [
  {
    name: "North America",
    sub_items: [
      { name: "United States" },
      { name: "Canada" },
      { name: "Mexico" },
    ],
  },
  {
    name: "South America",
    sub_items: [
      { name: "Brazil" },
      { name: "Argentina" },
      { name: "Rest of South America" },
    ],
  },
  {
    name: "Europe",
    sub_items: [
      { name: "United Kingdom" },
      { name: "Germany" },
      { name: "France" },
      { name: "Italy" },
      { name: "Spain" },
      { name: "Russia" },
      { name: "Benelux" },
      { name: "Nordics" },
      { name: "Rest of Europe" },
    ],
  },
  {
    name: "Middle East & Africa",
    sub_items: [
      { name: "Turkey" },
      { name: "Israel" },
      { name: "GCC" },
      { name: "North Africa" },
      { name: "South Africa" },
      { name: "Rest of Middle East & Africa" },
    ],
  },
  {
    name: "Asia Pacific",
    sub_items: [
      { name: "China" },
      { name: "India" },
      { name: "Japan" },
      { name: "South Korea" },
      { name: "ASEAN" },
      { name: "Oceania" },
      { name: "Rest of Asia Pacific" },
    ],
  },
];

function parseArgs(argv) {
  const getVal = (prefix) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
  };
  return {
    apply: argv.includes("--apply"),
    dryRun: argv.includes("--dry-run") || !argv.includes("--apply"),
    refreshCache: argv.includes("--refresh-cache"),
    limit: getVal("--limit=") ? Math.max(1, parseInt(getVal("--limit="), 10)) : null,
    batchSize: Math.max(10, parseInt(getVal("--batch-size=") || "60", 10) || 60),
    concurrency: Math.max(1, parseInt(getVal("--concurrency=") || "8", 10) || 8),
    provider: (getVal("--provider=") || process.env.AI_PROVIDER || "openrouter").toLowerCase(),
    model: getVal("--model=") || null,
  };
}

function slugify(title) {
  return (title || "")
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\w\-]+/g, "")
    .replace(/\-\-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

function escapeCsv(val) {
  const s = val == null ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function parseJsonSafe(raw) {
  let text = String(raw || "").trim();
  if (text.startsWith("```json")) text = text.slice(7);
  else if (text.startsWith("```")) text = text.slice(3);
  if (text.endsWith("```")) text = text.slice(0, -3);
  text = text.trim();

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(text);
}

/**
 * Deterministic post-LLM cleanup & validation so every keyword meets strict rules:
 * - Balanced parentheses
 * - No trailing Report / Industry / Global Market noise
 * - Starts uppercase (unless Greek/chemical prefix like ε- or p-)
 * - Ends with a single "Market"
 */
function postNormalizeKeyword(raw) {
  let s = String(raw || "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.)\]])/g, "$1")
    .replace(/([(])\s+/g, "$1")
    .trim();

  if (!s) return "";
  if (/^marketkeyword(\s+market)?$/i.test(s)) return "";

  // Balance single unclosed "(" by closing it before trailing "Market" if present, else at end
  const openCount = (s.match(/\(/g) || []).length;
  const closeCount = (s.match(/\)/g) || []).length;
  if (openCount > closeCount) {
    const diff = openCount - closeCount;
    if (/\s+market$/i.test(s)) {
      s = s.replace(/\s+market$/i, `${")".repeat(diff)} Market`);
    } else {
      s = `${s}${")".repeat(diff)}`;
    }
  } else if (closeCount > openCount) {
    let extra = closeCount - openCount;
    while (extra > 0 && s.includes(")")) {
      s = s.replace(/\)/, "");
      extra--;
    }
  }

  // Strip stray trailing punctuation or colons
  s = s.replace(/[:;,-]+$/g, "").trim();

  // Strip trailing "Report" or "Industry" if LLM left one behind
  s = s.replace(/\s+(?:Report|Industry)$/i, "").trim();

  // Collapse duplicate "Market Market"
  s = s.replace(/\b(market)(\s+market)+\b/gi, "Market");

  // Ensure trailing "Market"
  if (/\bmarket$/i.test(s)) {
    s = s.replace(/\bmarket$/i, "Market");
  } else if (!/\bmarket\b/i.test(s)) {
    s = `${s} Market`;
  } else {
    // Contains "market" mid-string without ending in it (e.g. "Market for X")
    s = `${s} Market`;
  }

  // Capitalize first ASCII letter if token starts lowercase, while preserving:
  // - chemical locants/stereochemical prefixes (p-, n-, o-, m-, t-, ε-, L-, D-)
  // - intentional camelCase terms (eCommerce, iPhone, iOS, mRNA, siRNA, pH, cGMP, eLearning)
  s = s
    .split(" ")
    .map((word, idx, arr) => {
      if (!word) return word;
      if (idx === arr.length - 1 && word.toLowerCase() === "market") {
        return "Market";
      }
      // Preserve intentional camelCase like eCommerce, mRNA, iOS, pH, cGMP
      if (/^[a-z][A-Z]/.test(word) || /^[a-z]{1,2}[A-Z][a-zA-Z]*/.test(word)) {
        return word;
      }
      // Preserve chemical stereochemical / locant prefixes like p-Menthane, n-Butyl, ε-Poly-L-Lysine
      const chemPrefix = word.match(/^([a-zεαβγδ]+-|L-|D-|DL-)([a-z])(.*)$/);
      if (chemPrefix) {
        return `${chemPrefix[1]}${chemPrefix[2].toUpperCase()}${chemPrefix[3]}`;
      }
      // If word begins with "(" followed by lowercase letter (and not camelCase like (eCommerce))
      if (word.startsWith("(") && word.length > 1 && /[a-z]/.test(word[1]) && !/^\([a-z][A-Z]/.test(word)) {
        return `(${word[1].toUpperCase()}${word.slice(2)}`;
      }
      if (/^[a-z]/.test(word)) {
        return word[0].toUpperCase() + word.slice(1);
      }
      return word;
    })
    .join(" ");

  return s.replace(/\s+/g, " ").trim();
}

function buildBatchPrompt(items, dirCategories) {
  const catList = dirCategories
    .map(
      (c) =>
        `- "${c.link}" (id=${c.id}, label="${c.label}"${
          c.parentLabel ? `, parent="${c.parentLabel}"` : ", top-level"
        })`,
    )
    .join("\n");

  const inputRows = items.map((it) => ({
    id: it.id,
    keyword: it.keyword,
    source_category: it.category_slug,
  }));

  return `You are a market research taxonomy and editorial specialist preparing report titles for Data Insights Reports (dir).

For each input record, produce:
1. "cleaned_keyword":
   - Fix capitalization to clean Title Case / Camel Case (e.g. "sound therapy Market" -> "Sound Therapy Market", "iron market" -> "Iron Market", "wheat global market" -> "Wheat Market").
   - Preserve genuine acronyms & technical symbols (e.g. "AI", "IoT", "IIoT", "NGS", "PMD", "3D", "5G", "MRO", "IC", "EV", "BOPA", "RoRo", "pH", "mRNA", "ε-Poly-L-Lysine (ε-PL)").
   - Fix broken/unclosed parentheses (e.g. "1,4-Cyclohexanedimethanol (CHDM Market" -> "1,4-Cyclohexanedimethanol (CHDM) Market", "3,4-Dihydro-2H-pyran(DHP" -> "3,4-Dihydro-2H-Pyran (DHP) Market").
   - Remove editorial/template subtitle noise such as ": A Technology Perspective", "Competitive Advantage: Market", "Analysis Uncovered: Market", "in Focus: Growth Trajectories and Market", "Growth Trajectories", "Consumer Preferences Market", "Drivers of Growth: Opportunities to Market", "Growth Pathways: Market", "Analysis and Projections" while keeping the core product/market topic intact.
   - Replace trailing "Report" or "Industry" or redundant "Global Market" with "Market", and append "Market" if missing (e.g. "rose" -> "Rose Market", "india battery" -> "India Battery Market").
   - Preserve legitimate geography/country/region qualifiers (e.g. "India Cold Chain Pharma Market", "ASEAN Cybersecurity Market").
   - Set "skip": true ONLY if the input is meaningless template junk (e.g. "marketKeyword Market").

2. "category_link":
   - Choose the SINGLE best matching category "link" from the exact list of 30 dir categories below.
   - IMPORTANT: Many inputs have source_category "manufacturing-products-and-services" as a generic catch-all. Ignore that generic label when the keyword clearly belongs to healthcare, pharmaceuticals, biotechnology, medical-devices, chemicals, food-and-beverages, consumer-goods, energy, semiconductors, aerospace-and-defense, automotive-and-transportation, industrial-automation, etc.
   - Prefer the most specific child category when applicable (e.g. "biotechnology", "medical-devices", "pharmaceutical", "clinical-diagnostic", "medical-imaging", "healthcare-information-technology", "bulk-chemicals", "advanced-materials", "agrochemicals", "specialty-and-fine-chemicals", "food-ingredients", "cosmetic-ingredients", "polymers-and-resins", "green-chemicals", "aerospace-and-defense", "automotive-and-transportation", "construction-engineering", "consumer-electronics", "industrial-automation", "information-and-communication-technology", "semiconductors", "smart-technologies").
   - Use "Others" ONLY if none of the other 29 categories fit.

Allowed dir categories (use exact "link" string):
${catList}

Return ONLY a JSON object with this exact shape:
{
  "results": [
    {
      "id": 123,
      "cleaned_keyword": "Example Market",
      "category_link": "industrial-automation",
      "skip": false
    }
  ]
}

Inputs (${items.length} records):
${JSON.stringify(inputRows)}`;
}

async function callWithFallback(prompt, options) {
  const { provider, model } = options;
  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await callAI(prompt, {
        provider,
        model,
        max_tokens: 8192,
        temperature: 0.1,
      });
    } catch (err) {
      const isLast = attempt === maxRetries;
      console.warn(
        `⚠️ AI call failed (attempt ${attempt}/${maxRetries}, provider=${provider}): ${err.message}`,
      );
      if (isLast && provider === "openrouter" && process.env.DEEPSEEK_API_KEY) {
        console.warn(`🔄 Falling back to native deepseek-chat...`);
        return await callAI(prompt, {
          provider: "deepseek",
          model: "deepseek-chat",
          max_tokens: 8192,
          temperature: 0.1,
        });
      }
      if (isLast) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

function loadCache(refreshCache) {
  if (!refreshCache && fs.existsSync(CACHE_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch (e) {
      console.warn(`⚠️ Could not parse cache at ${CACHE_PATH}, starting fresh.`);
    }
  }
  return {};
}

function saveCache(cache) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2), "utf8");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`\n============================================================`);
  console.log(`🚀 CRM -> DIR_REPORT MIGRATION & CLEANER`);
  console.log(`   Mode: ${opts.apply ? "APPLY (LIVE DB WRITES)" : "DRY RUN (NO DB WRITES)"}`);
  console.log(`   AI Provider: ${opts.provider}${opts.model ? ` (${opts.model})` : ""}`);
  console.log(`   Batch Size: ${opts.batchSize} | Concurrency: ${opts.concurrency}`);
  if (opts.limit) console.log(`   Limit: ${opts.limit}`);
  console.log(`============================================================`);

  // 1. Load dir categories
  const { rows: rawDirCats } = await pool.query(`
    SELECT id, label, link, "parentCategory"
    FROM "categories"
    WHERE prefix = 'dir'
    ORDER BY id ASC
  `);
  const catById = new Map(rawDirCats.map((c) => [c.id, c]));
  const dirCategories = rawDirCats.map((c) => ({
    ...c,
    parentLabel: c.parentCategory ? catById.get(c.parentCategory)?.label || null : null,
  }));
  const catByLinkLower = new Map(
    dirCategories.map((c) => [c.link.toLowerCase(), c]),
  );
  const fallbackOthersCat =
    catByLinkLower.get("others") || dirCategories[dirCategories.length - 1];

  console.log(`📂 Loaded ${dirCategories.length} 'dir' categories (fallback: "${fallbackOthersCat.link}" id=${fallbackOthersCat.id}).`);

  // 2. Load CRM keywords
  const crmQuery = `
    SELECT id, keyword, category_slug, sources
    FROM "keyword_data"
    WHERE 'CRM' = ANY("sources")
    ORDER BY id ASC
    ${opts.limit ? `LIMIT ${opts.limit}` : ""}
  `;
  const { rows: crmRows } = await pool.query(crmQuery);
  console.log(`📥 Loaded ${crmRows.length} CRM keyword_data rows.`);

  // 3. Run LLM cleaning + categorization with persistent cache
  const cache = loadCache(opts.refreshCache);
  const uncached = crmRows.filter((r) => !cache[String(r.id)]);
  console.log(
    `🧠 Cache status: ${crmRows.length - uncached.length} cached, ${uncached.length} to process via LLM.`,
  );

  if (uncached.length > 0) {
    const batches = [];
    for (let i = 0; i < uncached.length; i += opts.batchSize) {
      batches.push(uncached.slice(i, i + opts.batchSize));
    }

    const limit = pLimit(opts.concurrency);
    let completedBatches = 0;

    await Promise.all(
      batches.map((batch, bIdx) =>
        limit(async () => {
          const prompt = buildBatchPrompt(batch, dirCategories);
          const res = await callWithFallback(prompt, opts);
          const parsed = parseJsonSafe(res.text);
          const results = Array.isArray(parsed?.results) ? parsed.results : [];
          const resultMap = new Map(results.map((x) => [Number(x.id), x]));

          for (const item of batch) {
            const aiOut = resultMap.get(Number(item.id));
            if (aiOut) {
              const catLinkRaw = String(aiOut.category_link || "").trim().toLowerCase();
              const matchedCat = catByLinkLower.get(catLinkRaw) || fallbackOthersCat;
              const cleaned = aiOut.skip
                ? ""
                : postNormalizeKeyword(aiOut.cleaned_keyword || item.keyword);
              cache[String(item.id)] = {
                raw_keyword: item.keyword,
                cleaned_keyword: cleaned,
                source_category_slug: item.category_slug,
                category_id: matchedCat.id,
                category_link: matchedCat.link,
                skip: Boolean(aiOut.skip) || !cleaned,
              };
            } else {
              console.warn(`⚠️ Missing LLM output for id=${item.id} ("${item.keyword}"), using deterministic fallback.`);
              const cleaned = postNormalizeKeyword(item.keyword);
              cache[String(item.id)] = {
                raw_keyword: item.keyword,
                cleaned_keyword: cleaned,
                source_category_slug: item.category_slug,
                category_id: fallbackOthersCat.id,
                category_link: fallbackOthersCat.link,
                skip: !cleaned,
                fallback: true,
              };
            }
          }

          completedBatches++;
          if (completedBatches % 5 === 0 || completedBatches === batches.length) {
            saveCache(cache);
            console.log(`   ✓ LLM batch ${completedBatches}/${batches.length} saved to cache.`);
          }
        }),
      ),
    );
    saveCache(cache);
  }

  // 4. Load all keyword_data (for collision check) and all dir_report (for duplicate check)
  console.log(`🔍 Loading keyword_data & dir_report indexes for collision/duplicate detection...`);
  const { rows: allKdRows } = await pool.query(
    `SELECT id, keyword, sources FROM "keyword_data"`,
  );
  const kdById = new Map(allKdRows.map((r) => [r.id, r]));
  const kdExactMap = new Map();
  for (const r of allKdRows) {
    kdExactMap.set(r.keyword, r);
  }

  const { rows: allDirRows } = await pool.query(
    `SELECT id, "marketKeyword", active, slug, "categoryId" FROM "dir_report"`,
  );
  console.log(
    `📊 Loaded ${allKdRows.length} keyword_data rows and ${allDirRows.length} dir_report rows.`,
  );

  const dirLowerMap = new Map();
  const dirCanonMap = new Map();
  for (const d of allDirRows) {
    const l = (d.marketKeyword || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (l) {
      const prev = dirLowerMap.get(l);
      if (!prev || (!prev.active && d.active)) dirLowerMap.set(l, d);
    }
    const c = canonicalizeMarketTopic(d.marketKeyword);
    if (c) {
      const prev = dirCanonMap.get(c);
      if (!prev || (!prev.active && d.active)) dirCanonMap.set(c, d);
    }
  }

  // 5. Build execution plan (keyword_data cleanup + dir_report deduplication)
  const plan = [];
  const seenCleanedCanonInBatch = new Set();
  const seenCleanedLowerInBatch = new Set();

  let stats = {
    total: crmRows.length,
    skippedGarbage: 0,
    kdNeedsUpdate: 0,
    kdAlreadyClean: 0,
    kdCollisionMerge: 0,
    dirDuplicateExactOrVariant: 0,
    dirDuplicateCanonical: 0,
    dirDuplicateInBatch: 0,
    dirToInsert: 0,
    dirInactiveMatchesToNormalize: 0,
  };

  for (const row of crmRows) {
    const cached = cache[String(row.id)];
    const cleaned = postNormalizeKeyword(cached?.cleaned_keyword || "");
    const matchedCat =
      catById.get(cached?.category_id) ||
      catByLinkLower.get(String(cached?.category_link || "").toLowerCase()) ||
      fallbackOthersCat;

    if (cached?.skip || !cleaned) {
      stats.skippedGarbage++;
      plan.push({
        kd_id: row.id,
        raw_keyword: row.keyword,
        cleaned_keyword: "",
        source_category_slug: row.category_slug,
        dir_category_id: null,
        dir_category_link: null,
        kd_action: "SKIP_GARBAGE",
        kd_target_id: null,
        dir_action: "SKIP_GARBAGE",
        dir_match_id: null,
        dir_match_keyword: null,
        dir_match_active: null,
      });
      continue;
    }

    // Determine keyword_data action (case-sensitive exact match matching PostgreSQL UNIQUE constraint)
    let kdAction = "KEEP";
    let kdTargetId = row.id;
    if (row.keyword !== cleaned) {
      const existingTarget = kdExactMap.get(cleaned);
      if (existingTarget && existingTarget.id !== row.id) {
        kdAction = "MERGE_COLLISION";
        kdTargetId = existingTarget.id;
        stats.kdCollisionMerge++;
      } else {
        kdAction = "UPDATE";
        kdExactMap.delete(row.keyword);
        kdExactMap.set(cleaned, {
          ...row,
          keyword: cleaned,
        });
        stats.kdNeedsUpdate++;
      }
    } else {
      stats.kdAlreadyClean++;
    }

    // Determine dir_report match (check raw AND cleaned variants + canonical topic)
    let dirMatch = null;
    let matchType = null;
    const allVariants = new Set([
      ...getKeywordMatchVariants(row.keyword),
      ...getKeywordMatchVariants(cleaned),
    ]);
    for (const v of allVariants) {
      if (dirLowerMap.has(v)) {
        dirMatch = dirLowerMap.get(v);
        matchType = "EXACT_OR_VARIANT";
        break;
      }
    }
    if (!dirMatch) {
      const cClean = canonicalizeMarketTopic(cleaned);
      const cRaw = canonicalizeMarketTopic(row.keyword);
      dirMatch =
        (cClean && dirCanonMap.get(cClean)) ||
        (cRaw && dirCanonMap.get(cRaw)) ||
        null;
      if (dirMatch) matchType = "CANONICAL";
    }

    let dirAction = "INSERT";
    const cleanedLower = cleaned.toLowerCase();
    const cleanedCanon = canonicalizeMarketTopic(cleaned);

    if (dirMatch) {
      if (matchType === "EXACT_OR_VARIANT") stats.dirDuplicateExactOrVariant++;
      else stats.dirDuplicateCanonical++;

      if (!dirMatch.active) {
        dirAction = "SKIP_DUP_INACTIVE";
        stats.dirInactiveMatchesToNormalize++;
      } else {
        dirAction = "SKIP_DUP_ACTIVE";
      }
    } else if (
      seenCleanedLowerInBatch.has(cleanedLower) ||
      (cleanedCanon && seenCleanedCanonInBatch.has(cleanedCanon))
    ) {
      dirAction = "SKIP_DUP_BATCH";
      stats.dirDuplicateInBatch++;
    } else {
      seenCleanedLowerInBatch.add(cleanedLower);
      if (cleanedCanon) seenCleanedCanonInBatch.add(cleanedCanon);
      stats.dirToInsert++;
    }

    plan.push({
      kd_id: row.id,
      raw_keyword: row.keyword,
      cleaned_keyword: cleaned,
      source_category_slug: row.category_slug,
      dir_category_id: matchedCat.id,
      dir_category_link: matchedCat.link,
      kd_action: kdAction,
      kd_target_id: kdTargetId,
      dir_action: dirAction,
      dir_match_id: dirMatch?.id || null,
      dir_match_keyword: dirMatch?.marketKeyword || null,
      dir_match_active: dirMatch ? Boolean(dirMatch.active) : null,
    });
  }

  // Category distribution summary
  const catDist = {};
  for (const p of plan) {
    if (p.dir_action === "INSERT") {
      catDist[p.dir_category_link] = (catDist[p.dir_category_link] || 0) + 1;
    }
  }

  // Write plan JSON & CSV
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(
    PLAN_JSON_PATH,
    JSON.stringify({ stats, categoryDistributionForInserts: catDist, plan }, null, 2),
    "utf8",
  );
  const csvHeader = [
    "kd_id",
    "raw_keyword",
    "cleaned_keyword",
    "source_category_slug",
    "dir_category_id",
    "dir_category_link",
    "kd_action",
    "kd_target_id",
    "dir_action",
    "dir_match_id",
    "dir_match_keyword",
    "dir_match_active",
  ].join(",");
  const csvLines = [
    csvHeader,
    ...plan.map((p) =>
      [
        p.kd_id,
        escapeCsv(p.raw_keyword),
        escapeCsv(p.cleaned_keyword),
        escapeCsv(p.source_category_slug),
        p.dir_category_id ?? "",
        escapeCsv(p.dir_category_link),
        p.kd_action,
        p.kd_target_id ?? "",
        p.dir_action,
        p.dir_match_id ?? "",
        escapeCsv(p.dir_match_keyword),
        p.dir_match_active ?? "",
      ].join(","),
    ),
  ];
  fs.writeFileSync(PLAN_CSV_PATH, csvLines.join("\n"), "utf8");

  console.log(`\n📈 Plan Summary:`, JSON.stringify(stats, null, 2));
  console.log(`📂 Insert Category Distribution:`, JSON.stringify(catDist, null, 2));
  console.log(`📝 Wrote plan to:\n   - ${PLAN_JSON_PATH}\n   - ${PLAN_CSV_PATH}`);

  if (!opts.apply) {
    console.log(`\n🧪 DRY RUN complete. Run with --apply to execute DB updates & inserts.`);
    return;
  }

  // 6. Apply updates & inserts inside a client transaction per phase/item
  console.log(`\n⚡ Applying plan to PostgreSQL...`);
  const client = await pool.connect();
  let kdUpdated = 0;
  let kdMerged = 0;
  let kdDeletedAfterMerge = 0;
  let dirInserted = 0;
  let dirNormalizedInactive = 0;
  const errors = [];

  try {
    const BATCH = 200;

    // Phase A: Update keyword_data.keyword in safe batches, then process collision merges
    const kdUpdates = plan.filter((item) => item.kd_action === "UPDATE");
    const rawUpdateKeywords = new Set(kdUpdates.map((u) => u.raw_keyword));
    const safeBatchUpdates = kdUpdates.filter((u) => !rawUpdateKeywords.has(u.cleaned_keyword));
    const sequentialUpdates = kdUpdates.filter((u) => rawUpdateKeywords.has(u.cleaned_keyword));

    for (let i = 0; i < safeBatchUpdates.length; i += BATCH) {
      const chunk = safeBatchUpdates.slice(i, i + BATCH);
      const ids = chunk.map((c) => c.kd_id);
      const keywords = chunk.map((c) => c.cleaned_keyword);
      try {
        const res = await client.query(
          `
          UPDATE "keyword_data" kd
          SET keyword = v.cleaned, "updatedAt" = NOW()
          FROM (
            SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS cleaned
          ) v
          WHERE kd.id = v.id
          `,
          [ids, keywords],
        );
        kdUpdated += res.rowCount || 0;
      } catch (err) {
        errors.push({ phase: "kd_update_batch", batchStart: i, error: err.message });
      }
    }
    console.log(`   ✓ Phase A1: Updated ${kdUpdated} keyword_data rows.`);

    for (const item of sequentialUpdates) {
      try {
        await client.query(
          `UPDATE "keyword_data" SET keyword = $1, "updatedAt" = NOW() WHERE id = $2`,
          [item.cleaned_keyword, item.kd_id],
        );
        kdUpdated++;
      } catch (err) {
        errors.push({ phase: "kd_update_seq", kd_id: item.kd_id, error: err.message });
      }
    }

    for (const item of plan) {
      if (item.kd_action === "MERGE_COLLISION") {
        try {
          await client.query("BEGIN");
          const srcRow = kdById.get(item.kd_id);
          const mergedSources = Array.from(
            new Set([...(srcRow?.sources || []), "CRM"]),
          );
          await client.query(
            `
            UPDATE "keyword_data"
            SET sources = (
              SELECT ARRAY(SELECT DISTINCT unnest(sources || $1::text[]))
            ),
            "updatedAt" = NOW()
            WHERE id = $2
            `,
            [mergedSources, item.kd_target_id],
          );

          // Re-point any report rows that do not conflict with (publisher_code, target_id)
          await client.query(
            `
            UPDATE "report" r
            SET "keyword_data_Id" = $2, "updatedAt" = NOW()
            WHERE r."keyword_data_Id" = $1
              AND NOT EXISTS (
                SELECT 1 FROM "report" r2
                WHERE r2.publisher_code = r.publisher_code
                  AND r2."keyword_data_Id" = $2
              )
            `,
            [item.kd_id, item.kd_target_id],
          );

          const remainingRefs = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM "report" WHERE "keyword_data_Id" = $1`,
            [item.kd_id],
          );
          if (remainingRefs.rows[0].cnt === 0) {
            await client.query(`DELETE FROM "keyword_data" WHERE id = $1`, [item.kd_id]);
            kdDeletedAfterMerge++;
          }
          await client.query("COMMIT");
          kdMerged++;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          errors.push({ phase: "kd_merge", kd_id: item.kd_id, error: err.message });
        }
      }
    }
    console.log(`   ✓ Phase A2: Merged ${kdMerged} keyword_data collisions (deleted ${kdDeletedAfterMerge} unreferenced).`);

    // Phase B: Tag & normalize existing inactive dir_report matches in batches so DIR CRM queue picks them up
    const inactiveToNormalize = plan.filter(
      (item) => item.dir_action === "SKIP_DUP_INACTIVE" && item.dir_match_id,
    );
    for (let i = 0; i < inactiveToNormalize.length; i += BATCH) {
      const chunk = inactiveToNormalize.slice(i, i + BATCH);
      const ids = chunk.map((c) => c.dir_match_id);
      const keywords = chunk.map((c) => c.cleaned_keyword);
      const catIds = chunk.map((c) => c.dir_category_id);
      const slugs = chunk.map((c) => `${slugify(c.cleaned_keyword)}-${c.dir_match_id}`);
      try {
        const res = await client.query(
          `
          UPDATE "dir_report" r
          SET "marketKeyword" = v.cleaned,
              "categoryId" = COALESCE(r."categoryId", v.cat_id),
              slug = COALESCE(NULLIF(r.slug, ''), v.fallback_slug),
              rd_update_metadata = COALESCE(r.rd_update_metadata, '{}'::jsonb) || '{"crm_source": true}'::jsonb,
              "updatedAt" = NOW()
          FROM (
            SELECT
              unnest($1::int[]) AS id,
              unnest($2::text[]) AS cleaned,
              unnest($3::int[]) AS cat_id,
              unnest($4::text[]) AS fallback_slug
          ) v
          WHERE r.id = v.id AND r.active = false
          `,
          [ids, keywords, catIds, slugs],
        );
        dirNormalizedInactive += res.rowCount || 0;
      } catch (err) {
        errors.push({
          phase: "dir_normalize_inactive_batch",
          batchStart: i,
          error: err.message,
        });
      }
    }

    // Phase C: Insert new dir_report + dir_marketAnalysis + dir_marketReport in batches
    const toInsert = plan.filter((item) => item.dir_action === "INSERT");
    const priceJson = JSON.stringify(DEFAULT_REPORT_PRICE);
    const regionDataJson = JSON.stringify(GLOBAL_REGION_DATA);

    for (let i = 0; i < toInsert.length; i += BATCH) {
      const chunk = toInsert.slice(i, i + BATCH);
      const uuids = chunk.map(() => crypto.randomUUID());
      const catIds = chunk.map((c) => c.dir_category_id);
      const keywords = chunk.map((c) => c.cleaned_keyword);
      const pagesList = chunk.map(() => getNoOfPages());

      try {
        await client.query("BEGIN");

        const ins = await client.query(
          `
          INSERT INTO "dir_report" (
            "reportId",
            "categoryId",
            "reportUrl",
            "marketKeyword",
            title,
            "marketData",
            price,
            region,
            "noOfPages",
            active,
            rd_update_metadata,
            "createdAt",
            "updatedAt"
          )
          SELECT
            v.report_uuid,
            v.cat_id,
            'not available',
            v.market_keyword,
            '',
            '{}'::jsonb,
            $5::jsonb,
            'Global',
            v.pages,
            false,
            '{"crm_source": true}'::jsonb,
            NOW(),
            NOW()
          FROM (
            SELECT
              unnest($1::text[]) AS report_uuid,
              unnest($2::int[]) AS cat_id,
              unnest($3::text[]) AS market_keyword,
              unnest($4::text[]) AS pages
          ) v
          RETURNING id, "marketKeyword"
          `,
          [uuids, catIds, keywords, pagesList, priceJson],
        );

        const insertedIds = ins.rows.map((r) => r.id);
        const insertedSlugs = ins.rows.map(
          (r) => `${slugify(r.marketKeyword)}-${r.id}`,
        );

        await client.query(
          `
          UPDATE "dir_report" r
          SET slug = v.slug
          FROM (
            SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS slug
          ) v
          WHERE r.id = v.id
          `,
          [insertedIds, insertedSlugs],
        );

        await client.query(
          `
          INSERT INTO "dir_marketAnalysis" (
            "reportId",
            companies,
            segments,
            developments,
            "regionData",
            "regionData_json",
            "createdAt",
            "updatedAt"
          )
          SELECT
            id,
            ARRAY[]::text[],
            ARRAY[]::text[],
            ARRAY[]::text[],
            ARRAY[]::text[],
            $2::jsonb,
            NOW(),
            NOW()
          FROM unnest($1::int[]) AS id
          ON CONFLICT ("reportId") DO NOTHING
          `,
          [insertedIds, regionDataJson],
        );

        await client.query(
          `
          INSERT INTO "dir_marketReport" (
            "reportId",
            drivers,
            trends,
            restrains,
            "createdAt",
            "updatedAt"
          )
          SELECT
            id,
            '',
            '',
            '',
            NOW(),
            NOW()
          FROM unnest($1::int[]) AS id
          ON CONFLICT ("reportId") DO NOTHING
          `,
          [insertedIds],
        );

        await client.query("COMMIT");
        dirInserted += insertedIds.length;
        console.log(`   ✓ Inserted ${dirInserted}/${toInsert.length} dir_report drafts...`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        errors.push({
          phase: "dir_insert_batch",
          batchStart: i,
          error: err.message,
        });
      }
    }
  } finally {
    client.release();
  }

  console.log(`\n🎉 APPLY COMPLETE:`);
  console.log(`   keyword_data updated:          ${kdUpdated}`);
  console.log(`   keyword_data merged:           ${kdMerged} (deleted unreferenced: ${kdDeletedAfterMerge})`);
  console.log(`   dir_report inactive normalized:${dirNormalizedInactive}`);
  console.log(`   dir_report inserted:           ${dirInserted}`);
  console.log(`   errors:                        ${errors.length}`);
  if (errors.length > 0) {
    const errPath = path.join(REPORTS_DIR, "crm_to_dir_errors.json");
    fs.writeFileSync(errPath, JSON.stringify(errors, null, 2), "utf8");
    console.error(`❌ Error details saved to ${errPath}`);
  }
}

main()
  .catch((err) => {
    console.error("❌ Fatal error:", err);
    process.exit(1);
  })
  .finally(() => pool.end());
