import axios from "axios";
import dotenv from "dotenv";
import pLimit from "p-limit";
import { fileURLToPath } from "url";
import { callOpenRouter } from "./ai_calls.js";
import pool from "./db.js";
import {
  getR2Rd,
  readR2RM,
  updateR2Asset,
  updateR2Rd,
} from "./r2_helper.js";

dotenv.config();

// =============================================================================
// 🌐 TRANSLATION CONFIGURATION
// =============================================================================

export const ALLOWED_TRANSLATE_PUBLISHERS = new Set(["dir", "sdi", "miq"]);
export const ALLOWED_LOCALES = new Set(["ja", "de"]);

export const DEFAULT_TRANSLATE_MODEL =
  process.env.TRANSLATE_OPENROUTER_MODEL ||
  process.env.OPENROUTER_MODEL ||
  "deepseek/deepseek-v4.1-flash-1017";

const DIM_CLOUDFLARE_ZONE_ID = "4d1258a9e0d0c08269aadde1978f31a1";
const DIR_CLOUDFLARE_ZONE_ID_FALLBACK = "6ffff652d108b69e0c159adf008cc13b";

const TAB_VARIANTS = [
  "",
  "?tab=summary",
  "?tab=segments",
  "?tab=toc",
  "?tab=faq",
  "?tab=methodology",
];

// Clean English slugs for Japanese; proper German ASCII transliteration for German.
const USE_ENGLISH_SLUG_LOCALES = new Set(["ja"]);

const LOCALE_LABELS = {
  ja: {
    country: "Japan",
    language: "Japanese",
    currencyNote: "Japanese yen (JPY, e.g. 約5,000億円)",
    sectionHeading: "日本市場の詳細分析",
    sectionSubheadings: {
      players: "国内主要プレイヤーおよび参入企業の動向",
      regulation: "日本国内の関連法規・技術規格",
      procurement: "商流・調達慣行と購買担当者の評価ポイント",
    },
    sectionLengthGuide: "approx. 900–1,200 Japanese characters (日本語で約900〜1,200字)",
    footerNote:
      "※ 本分析はグローバル調査データおよび日本市場の最新動向をもとに編集しています。日本市場向けの詳細データや個別カスタマイズのご相談は、無料サンプル請求・お問い合わせより承ります。",
    styleRules: `
- Use natural, authoritative B2B Japanese ("です・ます" polite business register for body prose, summaries, and FAQs; concise noun-ending "体言止め" for headings, titles, and segment labels).
- Use standard Japanese Shinjitai kanji and standard Japanese Katakana industry loanwords. NEVER output Simplified Chinese characters or leave multi-word English phrases untranslated in marketKeyword/title/summary/table headers.
- Use standard Japanese market research terminology: 市場規模, 市場シェア, 年平均成長率（CAGR）, 予測期間, 成長要因, 市場動向, 競合環境, 主要企業, 地域別分析.
- Keep corporate brand names accurate (standard English or official Japanese Katakana); never literally translate brand names.
- Never duplicate "市場" (avoid "〇〇市場市場規模").`,
    seoMetadataRules: `
- metaTitle: 28–38 Japanese characters optimized for Japanese B2B search CTR; front-load the primary Japanese keyword, include forecast year/CAGR or scope (e.g., "〇〇市場規模・シェア・成長予測（2026〜2032年）").
- metaDescription: 100–130 Japanese characters summarizing market size, CAGR, key segments, and a B2B conversion CTA (e.g., "詳細分析・無料サンプル請求はこちら。").
- metaKeywords: comma-separated string of 5–8 natural Japanese search phrases (e.g., "〇〇市場, 〇〇 市場規模, 〇〇 市場シェア, 〇〇 成長予測, 〇〇 主要企業").
- summary: 2–3 direct, fact-dense sentences leading with exact market size, base year, forecast year/value, and CAGR (easy for both human buyers and AI search summaries to cite).`,
    regulatoryRule:
      "Identify ONLY the 1–3 Japanese laws, JIS/industrial standards, or certification frameworks that genuinely govern THIS exact product/industry (e.g., PSE/JIS for electrical goods, PMDA/薬機法 for medical, 食品衛生法 for food — never force-cite unrelated laws).",
  },
  de: {
    country: "Germany",
    language: "German",
    currencyNote: "Euro (EUR, e.g. ca. 3,10 Mrd. €)",
    sectionHeading: "Detaillierte Analyse des deutschen Marktes",
    sectionSubheadings: {
      players: "Wichtige Anbieter und Marktpräsenz in Deutschland",
      regulation: "Relevante Normen und regulatorische Rahmenbedingungen",
      procurement: "Beschaffung, Vertriebskanäle und Kaufkriterien im B2B-Sektor",
    },
    sectionLengthGuide: "approx. 350–450 German words",
    footerNote:
      "Hinweis: Diese Analyse basiert auf globalen Marktdaten sowie aktuellen Entwicklungen im deutschen Markt. Für detaillierte Datenauszüge oder individuelle Anpassungen fordern Sie gerne einen kostenlosen Musterbericht an.",
    styleRules: `
- Use natural, authoritative B2B German (formal register, accurate German compound nouns, avoid awkward literal calques).
- Use German number formatting in prose, tables, and summaries (decimal comma, e.g. "6,4 %", "3,34 Mrd. USD").
- Translate all headings, table headers, and segment labels cleanly into German.
- Keep corporate brand names accurate and recognizable.
- Never duplicate "Markt" (avoid "Markt für ... Markt").`,
    seoMetadataRules: `
- metaTitle: 50–60 characters optimized for German B2B Google search CTR; front-load the German market keyword + "Marktgröße, Anteile & Prognose" + year.
- metaDescription: 135–155 characters summarizing exact market size, CAGR, key segments, and a B2B CTA ("Kostenlosen Musterbericht anfordern").
- metaKeywords: comma-separated string of 5–8 natural German B2B search phrases.
- summary: 2–3 direct, fact-dense sentences leading with exact market size, base year, forecast year/value, and CAGR.`,
    regulatoryRule:
      "Identify ONLY the 1–3 German/EU laws, DIN/EN norms, or certification frameworks that genuinely govern THIS exact product/industry (e.g., CE/DIN/VDE for electrical hardware, BfArM/MDR for medical, REACH for chemicals — never force-cite unrelated regulations).",
  },
};

const REQUIRED_TRANSLATION_FIELDS = [
  "marketKeyword",
  "title",
  "summary",
  "metaTitle",
  "metaDescription",
  "metaKeywords",
  "companies",
  "segments_json",
  "regionData_json",
  "faq",
];

// Unambiguous Simplified-Chinese-only characters that do not exist in standard Japanese Shinjitai
const SIMPLIFIED_CHINESE_ONLY_RE = /[们为产发开电经结统网车进这长门问间飞设证试说调质资转输运选]/;
const JAPANESE_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
const JAPANESE_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;

function findSimplifiedChineseMatch(text) {
  const m = String(text || "").match(SIMPLIFIED_CHINESE_ONLY_RE);
  if (!m) return null;
  const idx = m.index ?? 0;
  const start = Math.max(0, idx - 10);
  const end = Math.min(text.length, idx + 11);
  return { char: m[0], snippet: text.slice(start, end) };
}

function asciiSlugify(text) {
  return String(text ?? "")
    .toLowerCase()
    .trim()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Build a clean URL slug ending with `-${id}`.
 * Uses clean English slug for Japanese (and fallback), and German ASCII transliteration for German.
 */
export function buildLocalizedSlug({
  locale,
  englishSlug,
  englishKeyword,
  localizedKeyword,
  id,
}) {
  const idSuffix = `-${id}`;
  const cleanEnglishBase = asciiSlugify(
    String(englishSlug || "").replace(/-\d+$/, "") || englishKeyword || "report",
  );

  if (USE_ENGLISH_SLUG_LOCALES.has(locale)) {
    const base = cleanEnglishBase || "report";
    return `${base}${idSuffix}`;
  }

  const localizedBase = asciiSlugify(localizedKeyword);
  const base = localizedBase || cleanEnglishBase || "report";
  return `${base}${idSuffix}`;
}

async function withRetry(fn, { retries = 2, label = "op", baseMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delay = baseMs * Math.pow(2, attempt);
        console.warn(
          `⚠️ [retry] ${label} attempt ${attempt + 1}/${retries + 1} failed (${err.message}); retrying in ${delay}ms`,
        );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

function parseJsonResponse(raw, contextLabel) {
  const cleaned = String(raw || "")
    .replace(/^\uFEFF/, "")
    .trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : cleaned;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error(`Invalid JSON from translation model (${contextLabel})`);
  }
}

async function callTranslationModel(
  prompt,
  modelName,
  label,
  { expectJson = false } = {},
) {
  const res = await callOpenRouter(prompt, modelName, {
    max_tokens: 16384,
    timeout: 5 * 60 * 1000,
    temperature: 0.2,
    providerRouting: null,
    reasoning: { effort: "none" },
    response_format: expectJson ? { type: "json_object" } : null,
  });
  const text = res?.text?.trim();
  if (!text) {
    throw new Error(`Empty AI response for ${label}`);
  }
  return text;
}

function validateTreeNodes(translatedNodes, sourceNodes, fieldName) {
  if (!Array.isArray(sourceNodes)) return;
  if (!Array.isArray(translatedNodes)) {
    throw new Error(`${fieldName} must be an array`);
  }
  if (sourceNodes.length > 0 && translatedNodes.length !== sourceNodes.length) {
    throw new Error(
      `${fieldName} length mismatch (expected ${sourceNodes.length}, got ${translatedNodes.length})`,
    );
  }
  for (let i = 0; i < translatedNodes.length; i++) {
    const node = translatedNodes[i];
    if (!node || typeof node.name !== "string" || !node.name.trim()) {
      throw new Error(`${fieldName}[${i}] missing valid "name"`);
    }
    const srcNode = sourceNodes[i];
    if (Array.isArray(srcNode?.sub_items)) {
      if (!Array.isArray(node.sub_items)) {
        throw new Error(`${fieldName}[${i}] missing "sub_items" array`);
      }
      if (node.sub_items.length !== srcNode.sub_items.length) {
        throw new Error(
          `${fieldName}[${i}].sub_items length mismatch (expected ${srcNode.sub_items.length}, got ${node.sub_items.length})`,
        );
      }
    }
  }
}

function validateStructuredOutput(structured, input, locale) {
  const missing = REQUIRED_TRANSLATION_FIELDS.filter(
    (f) => structured[f] === undefined || structured[f] === null,
  );
  if (missing.length > 0) {
    throw new Error(
      `Translation missing required fields for ${locale}: ${missing.join(", ")}`,
    );
  }

  for (const key of [
    "marketKeyword",
    "title",
    "summary",
    "metaTitle",
    "metaDescription",
  ]) {
    if (typeof structured[key] !== "string" || !structured[key].trim()) {
      throw new Error(`Field "${key}" is empty for ${locale}`);
    }
  }

  if (typeof structured.metaKeywords !== "string" || !structured.metaKeywords.trim()) {
    throw new Error(`Field "metaKeywords" is empty for ${locale}`);
  }

  if (locale === "ja") {
    if (!JAPANESE_CHAR_RE.test(structured.marketKeyword)) {
      throw new Error(
        `Japanese marketKeyword was not translated: "${structured.marketKeyword}"`,
      );
    }
    if (!JAPANESE_KANA_RE.test(structured.title) && !JAPANESE_KANA_RE.test(structured.summary)) {
      throw new Error(`Japanese title/summary missing kana characters`);
    }
    const combinedJa = `${structured.marketKeyword} ${structured.title} ${structured.summary} ${structured.metaTitle} ${structured.metaDescription}`;
    const scMatch = findSimplifiedChineseMatch(combinedJa);
    if (scMatch) {
      throw new Error(
        `Japanese metadata contains Simplified Chinese char "${scMatch.char}" near "${scMatch.snippet}"`,
      );
    }
  } else if (locale === "de") {
    const wordCount = String(input.marketKeyword || "").trim().split(/\s+/).length;
    if (
      wordCount >= 2 &&
      structured.marketKeyword.trim().toLowerCase() ===
        String(input.marketKeyword || "").trim().toLowerCase()
    ) {
      throw new Error(
        `German marketKeyword remained identical to English: "${structured.marketKeyword}"`,
      );
    }
  }

  validateTreeNodes(structured.segments_json, input.segments_json, "segments_json");
  validateTreeNodes(structured.regionData_json, input.regionData_json, "regionData_json");

  if (Array.isArray(input.faq) && input.faq.length > 0) {
    if (!Array.isArray(structured.faq) || structured.faq.length !== input.faq.length) {
      throw new Error(
        `faq length mismatch for ${locale} (expected ${input.faq.length}, got ${Array.isArray(structured.faq) ? structured.faq.length : "non-array"})`,
      );
    }
    for (let i = 0; i < structured.faq.length; i++) {
      const item = structured.faq[i];
      if (!item?.question?.trim() || !item?.answer?.trim()) {
        throw new Error(`faq[${i}] missing question/answer for ${locale}`);
      }
    }
  }
}

function validateTranslatedHtml(translatedHtml, locale, id) {
  if (!translatedHtml || translatedHtml.length < 300) {
    throw new Error(`Translated HTML too short for ${locale}`);
  }
  if (!/<(h2|p|ul|table)\b/i.test(translatedHtml)) {
    throw new Error(`Translated HTML missing expected HTML tags for ${locale}`);
  }

  const L = LOCALE_LABELS[locale];
  if (locale === "ja") {
    if (!JAPANESE_KANA_RE.test(translatedHtml)) {
      throw new Error(`Translated Japanese HTML missing kana characters`);
    }
    const scMatch = findSimplifiedChineseMatch(translatedHtml);
    if (scMatch) {
      throw new Error(
        `Translated Japanese HTML contains Simplified Chinese char "${scMatch.char}" near "${scMatch.snippet}"`,
      );
    }
  }

  if (L?.sectionHeading && !translatedHtml.includes(L.sectionHeading)) {
    console.warn(
      `⚠️ [local-translate] id=${id} locale=${locale} local section heading "${L.sectionHeading}" missing from HTML`,
    );
  }
}

async function purgeLocalizedCache(id, prefix, locale, englishSlug, localizedSlug) {
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) return;

  try {
    const rdBaseUrl = (
      process.env.R2_RD_URL || "https://rd.datainsightsmarket.com"
    ).replace(/\/+$/, "");
    const rdUrl = `${rdBaseUrl}/rd/${prefix}/${locale}/${id}.html`;

    await axios.post(
      `https://api.cloudflare.com/client/v4/zones/${DIM_CLOUDFLARE_ZONE_ID}/purge_cache`,
      { files: [rdUrl] },
      {
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      },
    );

    const pubRes = await pool.query(
      `SELECT domain, config FROM publishers WHERE prefix = $1 LIMIT 1;`,
      [prefix],
    );
    const pub = pubRes.rows[0];
    let domain = (pub?.domain || "https://www.datainsightsreports.com")
      .trim()
      .replace(/\/+$/, "");
    if (!domain.startsWith("http://") && !domain.startsWith("https://")) {
      domain = `https://${domain}`;
    }
    const wwwDomain = domain.includes("www.")
      ? domain
      : domain.replace("https://", "https://www.");
    const zoneId =
      pub?.config?.cloudFlare?.zoneId ||
      (prefix === "dir" ? DIR_CLOUDFLARE_ZONE_ID_FALLBACK : null);

    const urlsToPurge = [];
    if (englishSlug) {
      for (const tab of TAB_VARIANTS) {
        urlsToPurge.push(`${wwwDomain}/reports/${englishSlug}${tab}`);
      }
    }
    if (localizedSlug) {
      for (const tab of TAB_VARIANTS) {
        urlsToPurge.push(`${wwwDomain}/${locale}/reports/${localizedSlug}${tab}`);
      }
    }

    if (urlsToPurge.length > 0 && zoneId) {
      await axios.post(
        `https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`,
        { files: urlsToPurge },
        {
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          timeout: 15000,
        },
      );
    }
  } catch (err) {
    console.warn(
      `⚠️ [local-translate] id=${id} locale=${locale} Cloudflare purge failed (non-fatal): ${err.message}`,
    );
  }
}

async function translateMethodology(methodPayload, reportId, prefix, locale, modelName) {
  const L = LOCALE_LABELS[locale];
  if (!L) throw new Error(`No locale labels configured for ${locale}`);

  const prompt = `
You are a senior B2B market research translator specializing in ${L.language}. Translate the following methodology payload from English into natural, authoritative ${L.language}.

CRITICAL RULES:
1. Return ONLY a valid JSON object. No markdown fences, no extra text.
2. Translate "methodology_content" — it contains HTML. Keep ALL HTML tags exactly as they are. Only translate the visible text content inside the tags.
3. For "chart_data_companies" and "chart_data_stakeholders": translate only the "name" field (company type / job title). Keep all "value" numbers unchanged.
4. Maintain formal, native B2B ${L.language} appropriate for executive market research buyers.

JSON to translate:
${JSON.stringify(methodPayload, null, 2)}
`.trim();

  const translatedPayload = await withRetry(
    async () => {
      const raw = await callTranslationModel(
        prompt,
        modelName,
        `methodology ${reportId} ${locale}`,
        { expectJson: true },
      );
      const parsed = parseJsonResponse(raw, `methodology ${reportId} ${locale}`);
      if (!parsed.methodology_content) {
        throw new Error(
          `Translated methodology missing methodology_content for report ${reportId}`,
        );
      }
      return parsed;
    },
    { retries: 1, label: `translate-method ${reportId} ${locale}` },
  );

  const r2Key = `methodology/${prefix}/${locale}/${reportId}.json`;
  const uploadRes = await withRetry(
    () => updateR2Asset(r2Key, JSON.stringify(translatedPayload), "application/json"),
    { retries: 2, label: `r2-method-upload ${r2Key}` },
  );
  if (!uploadRes?.success) {
    throw new Error(
      `Failed to upload translated methodology to R2: ${uploadRes?.error || "unknown error"}`,
    );
  }

  console.log(
    `   [local-translate] id=${reportId} locale=${locale} methodology -> ${r2Key}`,
  );
  return r2Key;
}

async function translateAndSave(input, locale, modelName) {
  const tLocale = Date.now();
  const {
    id,
    prefix,
    slug: englishSlug,
    marketKeyword,
    title,
    summery,
    marketData,
    faq,
    rd,
    companies,
    segments_json,
    regionData_json,
    methodPayload = null,
  } = input;

  if (!rd) throw new Error("Missing source HTML for translation (rd)");

  const L = LOCALE_LABELS[locale];
  if (!L) throw new Error(`No locale labels configured for ${locale}`);

  const safeFaq = Array.isArray(faq) ? faq : [];

  const structurePrompt = `
You are a senior B2B market research localization editor for ${L.country}. Localize the following report metadata and structured fields from English into natural, high-converting ${L.language} optimized for local search (SEO), AI answer engines (GEO), and executive buyers.

STYLE & TERMINOLOGY RULES:
${L.styleRules}

SEO & GEO METADATA RULES:
${L.seoMetadataRules}

TECHNICAL RULES:
1. Return ONLY a valid JSON object. No prose, no markdown fences.
2. The JSON MUST contain ALL of these keys: ${REQUIRED_TRANSLATION_FIELDS.join(", ")}.
3. "marketKeyword" MUST be translated into natural ${L.language} (never leave multi-word English product names untranslated).
4. "segments_json" and "regionData_json" MUST preserve the exact same array lengths, nesting, and keys ("name", "sub_items"). Translate ONLY the "name" string values. Do NOT add keys like "name_jp" or "name_local".
5. "faq" is an array of {"question", "answer"} objects. Translate BOTH "question" and "answer" into natural ${L.language}, preserving exact array length and order. Write each answer as a clear, self-contained 2–3 sentence response leading with the direct fact/number first (optimized for FAQ rich snippets & AI citations).
6. Ground numbers in MarketData below — never invent or alter market size, CAGR, or base year.

MarketData (reference only):
${JSON.stringify(marketData || {})}

Input Data:
{
  "marketKeyword": ${JSON.stringify(marketKeyword)},
  "title": ${JSON.stringify(title)},
  "summary": ${JSON.stringify(summery)},
  "metaTitle": ${JSON.stringify(title)},
  "metaDescription": ${JSON.stringify(summery)},
  "metaKeywords": "",
  "companies": ${JSON.stringify(companies)},
  "segments_json": ${JSON.stringify(segments_json)},
  "regionData_json": ${JSON.stringify(regionData_json)},
  "faq": ${JSON.stringify(safeFaq)}
}
  `.trim();

  const htmlPrompt = `
You are a senior B2B market research localization editor for ${L.country}. Complete BOTH tasks below in natural, authoritative ${L.language} optimized for local B2B readers, search engines (SEO), and AI search citations (GEO). Return raw HTML only.

STYLE RULES:
${L.styleRules}

TASK 1 — Localize the provided report HTML into ${L.language}:
- Preserve ALL HTML tags, attributes, and table structures exactly as they are.
- Translate ALL visible text including headings, list items, table headers (<th>), and table cells (<td>). Never leave English table headers untranslated.
- Do NOT wrap in markdown fences (\`\`\`html) or add commentary. Return raw HTML only.
- On the FIRST mention of any USD figure in the body, add the approximate ${L.currencyNote} equivalent in parentheses. Do not convert on every subsequent mention.
- Where the text lists competing companies, reorder lists/tables so ${L.country}-based or ${L.country}-active companies appear first, adding a brief one-line note in ${L.language} on their domestic presence where relevant.

TASK 2 — Append a NEW localized ${L.country} market analysis section right after the translated HTML, structured cleanly with scannable headings and bullets (${L.sectionLengthGuide}):
  <h2>${L.sectionHeading}</h2>
  <p>...concise executive lead paragraph grounding ${L.country}'s market context, demand drivers, and ${L.currencyNote} scale without fabricating unverified country statistics...</p>
  <h3>${L.sectionSubheadings.players}</h3>
  <ul>...2–4 concise bullet points with <strong>...</strong> lead-ins covering domestic leaders or ${L.country} subsidiaries from the report...</ul>
  <h3>${L.sectionSubheadings.regulation}</h3>
  <p>...concise analysis of domain-accurate standards/regulations in ${L.country}...</p>
  <h3>${L.sectionSubheadings.procurement}</h3>
  <ul>...2–4 concise bullet points with <strong>...</strong> lead-ins covering ${L.country} distribution channels, lead-time/compliance expectations, and B2B buyer criteria...</ul>
  <p>${L.footerNote}</p>

IMPORTANT for Task 2:
- ${L.regulatoryRule}
- Use only facts reasonably derived from the source report plus established ${L.country} industry/regulatory context. Do not fabricate exact market share percentages or unverified statistics.
- Do NOT use <em> italics on the closing note — close Task 2 with exactly:
  <p>${L.footerNote}</p>

MarketData (reference only):
${JSON.stringify(marketData || {})}

HTML to localize:
${rd}
`.trim();

  const [structured, translatedHtml] = await Promise.all([
    withRetry(
      async () => {
        const raw = await callTranslationModel(
          structurePrompt,
          modelName,
          `structure ${id} ${locale}`,
          { expectJson: true },
        );
        const parsed = parseJsonResponse(raw, `structure ${id} ${locale}`);
        validateStructuredOutput(parsed, { marketKeyword, segments_json, regionData_json, faq: safeFaq }, locale);
        return parsed;
      },
      { retries: 2, label: `translate-struct ${id} ${locale}` },
    ),
    withRetry(
      async () => {
        const raw = await callTranslationModel(
          htmlPrompt,
          modelName,
          `html ${id} ${locale}`,
          { expectJson: false },
        );
        const cleanedHtml = raw
          .replace(/^```html\s*/i, "")
          .replace(/```$/g, "")
          .trim();
        validateTranslatedHtml(cleanedHtml, locale, id);
        return cleanedHtml;
      },
      { retries: 2, label: `translate-html ${id} ${locale}` },
    ),
  ]);

  const r2Key = `rd/${prefix}/${locale}/${id}.html`;
  const uploadResult = await withRetry(
    () => updateR2Rd(r2Key, translatedHtml),
    { retries: 2, label: `r2-upload ${r2Key}` },
  );
  if (!uploadResult?.success) {
    throw new Error(
      `Failed to upload translated RD to R2: ${uploadResult?.error || "unknown error"}`,
    );
  }

  let methodR2Key = null;
  if (methodPayload) {
    try {
      methodR2Key = await translateMethodology(
        methodPayload,
        id,
        prefix,
        locale,
        modelName,
      );
    } catch (methodErr) {
      console.error(
        `⚠️ [local-translate] id=${id} locale=${locale} methodology translation failed (non-fatal): ${methodErr.message}`,
      );
    }
  }

  const localizedSlug = buildLocalizedSlug({
    locale,
    englishSlug,
    englishKeyword: marketKeyword,
    localizedKeyword: structured.marketKeyword,
    id,
  });

  const localizedCompanies = Array.isArray(structured.companies)
    ? structured.companies.map((c) => String(c))
    : [];

  const localizationTable = `${prefix}_report_localization`;
  const reportTable = `${prefix}_report`;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `
      INSERT INTO "${localizationTable}" (
        "reportId",
        locale,
        "marketKeyword",
        title,
        slug,
        summary,
        "metaTitle",
        "metaDescription",
        "metaKeywords",
        companies,
        segments_json,
        "regionData_json",
        faq,
        "r2Key",
        active,
        method_r2key,
        "createdAt",
        "updatedAt"
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9,
        $10::text[], $11::jsonb, $12::jsonb, $13::jsonb,
        $14, true, $15, NOW(), NOW()
      )
      ON CONFLICT ("reportId", locale)
      DO UPDATE SET
        "marketKeyword" = EXCLUDED."marketKeyword",
        title = EXCLUDED.title,
        slug = EXCLUDED.slug,
        summary = EXCLUDED.summary,
        "metaTitle" = EXCLUDED."metaTitle",
        "metaDescription" = EXCLUDED."metaDescription",
        "metaKeywords" = EXCLUDED."metaKeywords",
        companies = EXCLUDED.companies,
        segments_json = EXCLUDED.segments_json,
        "regionData_json" = EXCLUDED."regionData_json",
        faq = EXCLUDED.faq,
        "r2Key" = EXCLUDED."r2Key",
        active = true,
        method_r2key = COALESCE(EXCLUDED.method_r2key, "${localizationTable}".method_r2key),
        "updatedAt" = NOW();
      `,
      [
        id,
        locale,
        String(structured.marketKeyword),
        String(structured.title),
        localizedSlug,
        String(structured.summary),
        String(structured.metaTitle),
        String(structured.metaDescription),
        String(structured.metaKeywords ?? ""),
        localizedCompanies,
        JSON.stringify(structured.segments_json),
        JSON.stringify(structured.regionData_json),
        JSON.stringify(Array.isArray(structured.faq) ? structured.faq : []),
        r2Key,
        methodR2Key,
      ],
    );

    await client.query(
      `
      UPDATE "${reportTable}"
      SET translated_locales = (
        SELECT COALESCE(ARRAY_AGG(DISTINCT l.locale ORDER BY l.locale), ARRAY[]::text[])
        FROM "${localizationTable}" l
        WHERE l."reportId" = $1
      )
      WHERE id = $1;
      `,
      [id],
    );

    await client.query("COMMIT");
  } catch (dbErr) {
    await client.query("ROLLBACK").catch(() => {});
    throw dbErr;
  } finally {
    client.release();
  }

  // Purge CDN cache non-blockingly
  purgeLocalizedCache(id, prefix, locale, englishSlug, localizedSlug).catch(() => {});

  console.log(
    `✅ [local-translate] id=${id} locale=${locale} slug=${localizedSlug} done in ${Date.now() - tLocale}ms`,
  );
  return locale;
}

/**
 * Translate recently published active English reports into ja/de for allowed publishers (dir, sdi, miq).
 */
export async function translateReports({
  prefix = "dir",
  limit = 6,
  ids = [],
  locales = null,
  model = DEFAULT_TRANSLATE_MODEL,
  concurrency = 5,
  dryRun = false,
} = {}) {
  const normalizedPrefix = String(prefix || "").trim().toLowerCase();
  if (!ALLOWED_TRANSLATE_PUBLISHERS.has(normalizedPrefix)) {
    throw new Error(
      `Translation is restricted to publishers [${[...ALLOWED_TRANSLATE_PUBLISHERS].join(", ")}] (received "${prefix}").`,
    );
  }

  const targetLocales =
    Array.isArray(locales) && locales.length > 0
      ? locales.map((l) => String(l).trim().toLowerCase())
      : [...ALLOWED_LOCALES];

  for (const loc of targetLocales) {
    if (!ALLOWED_LOCALES.has(loc)) {
      throw new Error(
        `Unsupported locale "${loc}". Allowed: ${[...ALLOWED_LOCALES].join(", ")}.`,
      );
    }
  }

  const safeLimit = Math.max(1, parseInt(limit, 10) || 6);
  const reportTable = `${normalizedPrefix}_report`;
  const localizationTable = `${normalizedPrefix}_report_localization`;
  const analysisTable = `${normalizedPrefix}_marketAnalysis`;
  const rdTable = `${normalizedPrefix}_rd`;

  let targetIds = Array.isArray(ids)
    ? ids.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const hasExplicitIds = targetIds.length > 0;

  if (!hasExplicitIds) {
    // Prioritize most recently published active English reports missing any requested locale
    const pendingRes = await pool.query(
      `
      SELECT r.id
      FROM "${reportTable}" r
      JOIN "${rdTable}" rd ON rd."reportId" = r.id
      WHERE r.active = true
        AND rd."r2Key" IS NOT NULL
        AND rd."r2Key" <> ''
        AND (
          SELECT COUNT(DISTINCT l.locale)
          FROM "${localizationTable}" l
          WHERE l."reportId" = r.id
            AND l.locale = ANY($2::text[])
        ) < $3
      ORDER BY r."publishedAt" DESC NULLS LAST, r.id DESC
      LIMIT $1;
      `,
      [safeLimit, targetLocales, targetLocales.length],
    );
    targetIds = pendingRes.rows.map((r) => r.id);

    if (targetIds.length === 0) {
      console.log(
        `ℹ️ [local-translate] No untranslated active English reports remaining for [${normalizedPrefix}] (${targetLocales.join(", ")}).`,
      );
      return {
        locales: targetLocales,
        prefix: normalizedPrefix,
        requested: 0,
        found: 0,
        succeeded: 0,
        failed: 0,
        totalMs: 0,
        results: [],
      };
    }
  }

  const t0 = Date.now();
  // Always verify r.active = true (English report must be active)
  const reportsRes = await pool.query(
    `
    SELECT
      r.id,
      r.active,
      r."marketKeyword",
      r.slug,
      r.title,
      r.summery,
      r."marketData",
      r.faq,
      r.translated_locales,
      COALESCE(
        (
          SELECT ARRAY_AGG(DISTINCT l.locale)
          FROM "${localizationTable}" l
          WHERE l."reportId" = r.id
        ),
        ARRAY[]::text[]
      ) AS existing_locales,
      ma.companies,
      ma.segments_json,
      ma."regionData_json",
      rd."r2Key" AS rd_r2_key
    FROM "${reportTable}" r
    LEFT JOIN "${analysisTable}" ma ON ma."reportId" = r.id
    LEFT JOIN "${rdTable}" rd ON rd."reportId" = r.id
    WHERE r.id = ANY($1::int[])
      AND r.active = true
    ORDER BY r."publishedAt" DESC NULLS LAST, r.id DESC;
    `,
    [targetIds],
  );

  const reports = reportsRes.rows;
  console.log(
    `🌐 [local-translate] [${normalizedPrefix}] Found ${reports.length} active English report(s): [${reports.map((r) => r.id).join(", ")}] | locales: [${targetLocales.join(", ")}] | model: ${model}`,
  );

  if (dryRun) {
    for (const r of reports) {
      const jaSlug = buildLocalizedSlug({
        locale: "ja",
        englishSlug: r.slug,
        englishKeyword: r.marketKeyword,
        localizedKeyword: "",
        id: r.id,
      });
      console.log(
        `   [DRY RUN] ID=${r.id} | active=${r.active} | "${r.marketKeyword}" | jaSlug=${jaSlug} | faq=${Array.isArray(r.faq) ? r.faq.length : 0} | rd=${r.rd_r2_key || "MISSING"}`,
      );
    }
    return {
      dryRun: true,
      locales: targetLocales,
      prefix: normalizedPrefix,
      requested: targetIds.length,
      found: reports.length,
      succeeded: 0,
      failed: 0,
      totalMs: Date.now() - t0,
      results: reports.map((r) => ({ id: r.id, marketKeyword: r.marketKeyword })),
    };
  }

  if (reports.length === 0) {
    console.warn(
      `⚠️ [local-translate] None of the requested IDs [${targetIds.join(", ")}] are active in "${reportTable}".`,
    );
    return {
      locales: targetLocales,
      prefix: normalizedPrefix,
      requested: targetIds.length,
      found: 0,
      succeeded: 0,
      failed: 0,
      totalMs: Date.now() - t0,
      results: [],
    };
  }

  const concLimit = pLimit(concurrency);

  const results = await Promise.all(
    reports.map((report) =>
      concLimit(async () => {
        try {
          if (!report.rd_r2_key) {
            throw new Error(
              `Report ${report.id} has no rd r2Key — ensure it is published first.`,
            );
          }

          const rdResult = await getR2Rd(report.rd_r2_key);
          if (!rdResult?.success || !rdResult.data) {
            throw new Error(
              `Could not load English RD HTML for report ${report.id}: ${rdResult?.error || "unknown error"}`,
            );
          }

          const methodPayload = await readR2RM(
            `methodology/${normalizedPrefix}/en/${report.id}.json`,
          );

          const translationInput = {
            id: report.id,
            prefix: normalizedPrefix,
            slug: report.slug,
            marketKeyword: report.marketKeyword,
            title: report.title,
            summery: report.summery,
            marketData: report.marketData || null,
            faq: report.faq || [],
            rd: rdResult.data,
            companies: report.companies ?? [],
            segments_json: report.segments_json,
            regionData_json: report.regionData_json,
            methodPayload,
            existing_translated_locales: report.translated_locales || [],
          };

          const existingSet = new Set(report.existing_locales || []);
          const localesForReport = hasExplicitIds
            ? targetLocales
            : targetLocales.filter((loc) => !existingSet.has(loc));

          const localeResults = await Promise.all(
            localesForReport.map((loc) =>
              translateAndSave(translationInput, loc, model)
                .then(() => ({ locale: loc, success: true }))
                .catch((err) => {
                  console.error(
                    `❌ [local-translate] FAILED id=${report.id} locale=${loc}: ${err.message}`,
                  );
                  return { locale: loc, success: false, error: err.message };
                }),
            ),
          );

          const allOk = localeResults.every((r) => r.success);
          return { success: allOk, reportId: report.id, locales: localeResults };
        } catch (err) {
          console.error(
            `❌ [local-translate] FAILED id=${report.id}: ${err.message}`,
          );
          return { success: false, reportId: report.id, error: err.message };
        }
      }),
    ),
  );

  const succeeded = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;
  const summary = {
    locales: targetLocales,
    prefix: normalizedPrefix,
    requested: targetIds.length,
    found: reports.length,
    succeeded,
    failed,
    totalMs: Date.now() - t0,
    results,
  };

  console.log(
    `🏁 [local-translate] [${normalizedPrefix}] Done in ${summary.totalMs}ms | succeeded=${succeeded}, failed=${failed}`,
  );
  return summary;
}

// CLI execution:
//   node scripts/translate_reports.js [limit] [idsCommaSeparated] [locale] [--dry-run] [--model=...]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flags = args.filter((a) => a.startsWith("--"));
  const positional = args.filter((a) => !a.startsWith("--"));

  const prefixFlag = flags.find((a) => a.startsWith("--prefix="))?.split("=")[1];
  const modelFlag = flags.find((a) => a.startsWith("--model="))?.split("=")[1];
  const localeFlag = flags.find((a) => a.startsWith("--locale="))?.split("=")[1];
  const idsFlag = flags.find((a) => a.startsWith("--ids="))?.split("=")[1];
  const limitFlag = flags.find((a) => a.startsWith("--limit="))?.split("=")[1];
  const dryRun = flags.includes("--dry-run");

  const targetPrefix = prefixFlag || "dir";
  const targetLimit = parseInt(limitFlag || positional[0] || "6", 10) || 6;
  const rawIds = idsFlag || positional[1] || "";
  const targetIds = rawIds
    ? rawIds
        .split(",")
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => !isNaN(n) && n > 0)
    : [];
  const rawLocale = localeFlag || positional[2] || "";
  const targetLocales = rawLocale ? [rawLocale] : null;

  translateReports({
    prefix: targetPrefix,
    limit: targetLimit,
    ids: targetIds,
    locales: targetLocales,
    model: modelFlag || DEFAULT_TRANSLATE_MODEL,
    dryRun,
  })
    .then((res) => {
      process.exit(res.failed > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error("❌ Translation failed:", err.message || err);
      process.exit(1);
    })
    .finally(() => {
      pool.end();
    });
}
