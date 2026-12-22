export const NEW_PUBLISHERS = ["imd", "ira"];

export const isNewPublisher = (prefix) =>
  Boolean(prefix && NEW_PUBLISHERS.includes(String(prefix).toLowerCase()));

export const PUBLISHER_SITES = [
  // --- Old / Legacy Publishers ---
  {
    domain: "archivemarketresearch.com",
    siteUrl: "sc-domain:archivemarketresearch.com",
    publisherCode: "amr",
    type: "old",
    ga4PropertyId: "571224261",
  },
  {
    domain: "datainsightsmarket.com",
    siteUrl: "sc-domain:datainsightsmarket.com",
    publisherCode: "dim",
    type: "old",
    ga4PropertyId: "571247939",
  },
  {
    domain: "promarketreports.com",
    siteUrl: "sc-domain:promarketreports.com",
    publisherCode: "pmr",
    type: "old",
    ga4PropertyId: "571239895",
  },
  {
    domain: "marketreportanalytics.com",
    siteUrl: "sc-domain:marketreportanalytics.com",
    publisherCode: "mra",
    type: "old",
    ga4PropertyId: "571211446",
  },
  {
    domain: "datainsightsreports.com",
    siteUrl: "sc-domain:datainsightsreports.com",
    publisherCode: "dir",
    type: "old",
    ga4PropertyId: "517377128",
  },
  {
    domain: "marketlensiq.com",
    siteUrl: "sc-domain:marketlensiq.com",
    publisherCode: "miq",
    type: "old",
    ga4PropertyId: "571201150",
  },
  {
    domain: "sectordatainsights.com",
    siteUrl: "sc-domain:sectordatainsights.com",
    publisherCode: "sdi",
    type: "old",
    ga4PropertyId: "571241310",
  },
  {
    domain: "marketdatapulse.com",
    siteUrl: "sc-domain:marketdatapulse.com",
    publisherCode: "mpu",
    type: "old",
    ga4PropertyId: "571241132",
  },
  {
    domain: "industrydatainsights.com",
    siteUrl: "sc-domain:industrydatainsights.com",
    publisherCode: "idi",
    type: "old",
    ga4PropertyId: "571224282",
  },
  {
    domain: "researchinsighthub.com",
    siteUrl: "sc-domain:researchinsighthub.com",
    publisherCode: "rih",
    type: "old",
    ga4PropertyId: "571228619",
  },

  // --- New Publishers ---
  {
    domain: "insightmarketdata.com",
    siteUrl: "sc-domain:insightmarketdata.com",
    publisherCode: "imd",
    type: "new",
    ga4PropertyId: "571205050",
  },
  {
    domain: "industryresearchanalytics.com",
    siteUrl: "sc-domain:industryresearchanalytics.com",
    publisherCode: "ira",
    type: "new",
    ga4PropertyId: "571257630",
  },
];

/**
 * Resolve GA4 numeric Property ID for a publisher (env override first, then constants).
 */
export function getGa4PropertyId(pubOrCode) {
  const pub =
    typeof pubOrCode === "string"
      ? PUBLISHER_SITES.find(
          (p) => p.publisherCode.toLowerCase() === pubOrCode.toLowerCase(),
        )
      : pubOrCode;
  const code = (pub?.publisherCode || pubOrCode || "").toUpperCase();
  const envVal = code ? process.env[`GA4_PROPERTY_${code}`] : null;
  const raw = envVal || pub?.ga4PropertyId || null;
  return raw ? String(raw).replace(/^properties\//i, "").trim() : null;
}

export const DEFAULT_REPORT_PRICE = {
  singlePrice: 4480.0,
  multiPrice: 6720.0,
  enterprisePrice: 8960.0,
};

export function getNoOfPages() {
  return String(Math.floor(Math.random() * (280 - 180 + 1)) + 180);
}

const CANONICAL_NOISE_WORDS = new Set([
  "market", "markets", "industry", "industries", "report", "reports",
  "size", "share", "forecast", "forecasts", "trends", "trend", "growth",
  "outlook", "analysis", "research", "overview", "global",
  "and", "the", "of", "in", "for", "with", "by", "on", "to", "a", "an",
]);

const DEMONYM_REPLACEMENTS = [
  [/\bunited states of america\b|\bunited states\b|\busa\b|\bamerican\b/g, "us"],
  [/\bunited kingdom\b|\bbritish\b/g, "uk"],
  [/\begyptian\b/g, "egypt"],
  [/\bjapanese\b/g, "japan"],
  [/\bchinese\b/g, "china"],
  [/\bindian\b/g, "india"],
  [/\bgerman\b/g, "germany"],
  [/\bfrench\b/g, "france"],
  [/\bitalian\b/g, "italy"],
  [/\bspanish\b/g, "spain"],
  [/\bcanadian\b/g, "canada"],
  [/\baustralian\b/g, "australia"],
  [/\bbrazilian\b/g, "brazil"],
  [/\bkorean\b/g, "korea"],
  [/\bmexican\b/g, "mexico"],
  [/\bsaudi\b/g, "ksa"],
];

/**
 * Return lowercase exact variants with and without trailing "market"
 * so DB checks match legacy reports that omit "Market" (e.g. "Cyanine Dye").
 */
export function getKeywordMatchVariants(keyword) {
  if (!keyword || typeof keyword !== "string") return [];
  const lower = keyword.trim().toLowerCase().replace(/\s+/g, " ");
  if (!lower) return [];
  const withoutMarket = lower.replace(/\s+markets?$/i, "").trim();
  const variants = new Set([lower]);
  if (withoutMarket) {
    variants.add(withoutMarket);
    variants.add(`${withoutMarket} market`);
  }
  return Array.from(variants);
}

/**
 * Normalize a market keyword or URL slug into a compact canonical token string
 * to detect same-market duplicates (plural/singular, hyphens, "and", "market", demonyms).
 */
export function canonicalizeMarketTopic(input) {
  if (!input || typeof input !== "string") return "";
  let text = input
    .toLowerCase()
    .trim()
    .replace(/-\d+$/, "") // strip trailing legacy -<id> from URL slugs
    .replace(/\([^)]*\)/g, " "); // strip parenthetical acronyms like (DMDS), (PAT), (UTI)

  for (const [pattern, replacement] of DEMONYM_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }

  // Normalize British/US spelling variants (e.g. disulphide -> disulfide)
  text = text.replace(/ph/g, "f");

  const tokens = text
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t && !CANONICAL_NOISE_WORDS.has(t))
    .map((t) => {
      if (t.endsWith("ies") && t.length > 4) return `${t.slice(0, -3)}y`;
      if (
        t.endsWith("s") &&
        !t.endsWith("ss") &&
        !t.endsWith("us") &&
        !t.endsWith("is") &&
        t.length > 3
      ) {
        return t.slice(0, -1);
      }
      return t;
    });

  return tokens.join("");
}

export function isSameMarketTopic(a, b) {
  const ca = canonicalizeMarketTopic(a);
  const cb = canonicalizeMarketTopic(b);
  return Boolean(ca && cb && ca === cb);
}
