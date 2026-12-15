import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  PUBLISHER_SITES,
  canonicalizeMarketTopic,
  getKeywordMatchVariants,
  isNewPublisher,
} from "./constants.js";
import pool from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

function parseArgs(argv) {
  const getVal = (prefix) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
  };

  return {
    all: argv.includes("--all"),
    publisher: (getVal("--publisher=") || "dir").toLowerCase(),
    minImpressions: Math.max(1, parseInt(getVal("--min-impressions=") || "5", 10) || 5),
    matchMode: (getVal("--match=") || "both").toLowerCase(), // exact | canonical | both
    limit: Math.max(1, parseInt(getVal("--limit=") || "25", 10) || 25),
    minAgeDays: Math.max(0, parseInt(getVal("--min-age-days=") || "0", 10) || 0),
    exportFormat: getVal("--export=")?.toLowerCase() || null, // csv | json
    locale: (getVal("--locale=") || "en").toLowerCase(), // en | all
    json: argv.includes("--json"),
  };
}

function escapeCsv(val) {
  const s = val == null ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatDate(d) {
  if (!d) return "";
  if (typeof d === "string") return d.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function buildReportUrl(domain, slug, locale = "en") {
  const prefix = locale && locale !== "en" ? `/${locale}` : "";
  return `https://www.${domain}${prefix}/reports/${slug}`;
}

async function fetchActiveReports(publisherCode, trackedKeywords, matchMode) {
  if (!trackedKeywords || trackedKeywords.length === 0) {
    return [];
  }

  // Fast SQL-side filter when only exact/near-exact variants are needed
  if (matchMode === "exact") {
    const variantSet = new Set();
    for (const kw of trackedKeywords) {
      for (const v of getKeywordMatchVariants(kw.normalized_keyword)) {
        variantSet.add(v);
      }
    }
    const variants = Array.from(variantSet);
    if (variants.length === 0) return [];

    if (isNewPublisher(publisherCode)) {
      const res = await pool.query(
        `
        SELECT
          id::text AS id,
          slug,
          "marketKeyword",
          "categoryId",
          "publishedAt",
          "updatedAt",
          COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
        FROM "report"
        WHERE publisher_code = $1
          AND active = true
          AND slug IS NOT NULL
          AND TRIM(slug) <> ''
          AND "marketKeyword" IS NOT NULL
          AND LOWER(TRIM("marketKeyword")) = ANY($2::text[])
        `,
        [publisherCode, variants],
      );
      return res.rows;
    }

    const res = await pool.query(
      `
      SELECT
        id::text AS id,
        slug,
        "marketKeyword",
        "categoryId",
        "publishedAt",
        "updatedAt",
        COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
      FROM "${publisherCode}_report"
      WHERE active = true
        AND slug IS NOT NULL
        AND TRIM(slug) <> ''
        AND "marketKeyword" IS NOT NULL
        AND LOWER(TRIM("marketKeyword")) = ANY($1::text[])
      `,
      [variants],
    );
    return res.rows;
  }

  // Lightweight full-active scan (id, slug, marketKeyword only — metadata hydrated later for matches)
  if (isNewPublisher(publisherCode)) {
    const res = await pool.query(
      `
      SELECT id::text AS id, slug, "marketKeyword"
      FROM "report"
      WHERE publisher_code = $1
        AND active = true
        AND slug IS NOT NULL
        AND TRIM(slug) <> ''
        AND "marketKeyword" IS NOT NULL
      `,
      [publisherCode],
    );
    return res.rows;
  }

  const res = await pool.query(
    `
    SELECT id::text AS id, slug, "marketKeyword"
    FROM "${publisherCode}_report"
    WHERE active = true
      AND slug IS NOT NULL
      AND TRIM(slug) <> ''
      AND "marketKeyword" IS NOT NULL
    `,
  );
  return res.rows;
}

async function hydrateMatchedReportMetadata(publisherCode, findings) {
  if (!findings || findings.length === 0) return;
  const ids = Array.from(new Set(findings.map((f) => f.targetReportId).filter(Boolean)));
  if (ids.length === 0) return;

  let res;
  if (isNewPublisher(publisherCode)) {
    res = await pool.query(
      `
      SELECT
        id::text AS id,
        "categoryId",
        "publishedAt",
        "updatedAt",
        COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
      FROM "report"
      WHERE publisher_code = $1
        AND id::text = ANY($2::text[])
      `,
      [publisherCode, ids],
    );
  } else {
    const intIds = ids.map((x) => parseInt(x, 10)).filter((n) => !Number.isNaN(n));
    if (intIds.length === 0) return;
    res = await pool.query(
      `
      SELECT
        id::text AS id,
        "categoryId",
        "publishedAt",
        "updatedAt",
        COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
      FROM "${publisherCode}_report"
      WHERE id = ANY($1::int[])
      `,
      [intIds],
    );
  }

  const metaMap = new Map(res.rows.map((r) => [r.id, r]));
  for (const f of findings) {
    const m = metaMap.get(f.targetReportId);
    if (!m) continue;
    f.targetPublishedAt = formatDate(m.publishedAt);
    f.targetUpdatedAt = formatDate(m.updatedAt);
    f.targetSimilarCount = Number(m.similar_count || 0);
  }
}

async function fetchTrackedPages(publisherCode) {
  const res = await pool.query(
    `
    SELECT
      id,
      canonical_path,
      page_url,
      locale,
      slug,
      keyword_count,
      total_impressions,
      total_clicks,
      best_position
    FROM seo_tracked_page
    WHERE publisher_code = $1
    `,
    [publisherCode],
  );
  return res.rows;
}

async function fetchTrackedKeywords(publisherCode, minImpressions, localeFilter) {
  const params = [publisherCode, minImpressions];
  let localeClause = "";
  if (localeFilter && localeFilter !== "all") {
    params.push(localeFilter);
    localeClause = `AND tk.locale = $3`;
  }

  const res = await pool.query(
    `
    SELECT
      tk.id AS tracked_keyword_id,
      tk.keyword,
      tk.normalized_keyword,
      tk.locale AS query_locale,
      tk.latest_position,
      tk.prev_position,
      tk.position_delta,
      tk.latest_impressions,
      tk.latest_clicks,
      tk.latest_ctr,
      tk.is_cannibalized,
      tp.id AS ranking_page_id,
      tp.canonical_path AS ranking_path,
      tp.page_url AS ranking_url,
      tp.slug AS ranking_slug,
      tp.total_impressions AS ranking_page_impressions,
      tp.total_clicks AS ranking_page_clicks
    FROM seo_tracked_keyword tk
    JOIN seo_tracked_page tp ON tp.id = tk.page_id
    WHERE tk.publisher_code = $1
      AND tk.latest_impressions >= $2
      ${localeClause}
    ORDER BY tk.latest_impressions DESC, tk.latest_clicks DESC
    `,
    params,
  );
  return res.rows;
}

function indexReportsByTopic(reports) {
  const exactMap = new Map(); // exact variant -> Report[]
  const canonicalMap = new Map(); // canonical topic -> Report[]

  for (const r of reports) {
    const variants = getKeywordMatchVariants(r.marketKeyword);
    for (const v of variants) {
      if (!exactMap.has(v)) exactMap.set(v, []);
      exactMap.get(v).push(r);
    }

    const canon = canonicalizeMarketTopic(r.marketKeyword);
    if (canon) {
      if (!canonicalMap.has(canon)) canonicalMap.set(canon, []);
      canonicalMap.get(canon).push(r);
    }
  }

  return { exactMap, canonicalMap };
}

function classifyFindingsForPublisher(site, activeReports, trackedPages, trackedKeywords, options) {
  const trackedBySlugAnyLocale = new Map();
  const trackedBySlugAndLocale = new Map();

  for (const p of trackedPages) {
    if (!trackedBySlugAnyLocale.has(p.slug)) {
      trackedBySlugAnyLocale.set(p.slug, p);
    }
    trackedBySlugAndLocale.set(`${p.locale}::${p.slug}`, p);
  }

  const { exactMap, canonicalMap } = indexReportsByTopic(activeReports);

  const findings = [];
  const seenPairs = new Set();

  for (const kw of trackedKeywords) {
    const normKw = (kw.normalized_keyword || "").trim().toLowerCase();
    if (!normKw) continue;

    // 1. Find matching active reports (exact variants first, then canonical topic)
    let matchType = null;
    let candidates = [];

    if (options.matchMode === "exact" || options.matchMode === "both") {
      const variants = getKeywordMatchVariants(normKw);
      const hitSet = new Map();
      for (const v of variants) {
        const list = exactMap.get(v);
        if (list) {
          for (const r of list) hitSet.set(r.id, r);
        }
      }
      if (hitSet.size > 0) {
        candidates = Array.from(hitSet.values());
        matchType = "EXACT_KEYWORD";
      }
    }

    if (candidates.length === 0 && (options.matchMode === "canonical" || options.matchMode === "both")) {
      const canon = canonicalizeMarketTopic(normKw);
      if (canon && canonicalMap.has(canon)) {
        candidates = canonicalMap.get(canon);
        matchType = "CANONICAL_TOPIC";
      }
    }

    if (candidates.length === 0) continue;

    // Check if the ranking page itself IS already an active report on the same keyword or canonical topic
    // (either exact slug match OR legacy same report ID with renamed slug like foo-15728 vs bar-15728)
    const canon = canonicalizeMarketTopic(normKw);
    const canonicalPool = (canon && canonicalMap.get(canon)) || candidates;
    const isLegacy = !isNewPublisher(site.publisherCode);
    const matchesRankingSlug = (r) =>
      r.slug === kw.ranking_slug ||
      (isLegacy && String(kw.ranking_slug || "").endsWith(`-${r.id}`));

    const rankingIsExactActive = canonicalPool.some(matchesRankingSlug);

    for (const targetReport of candidates) {
      if (targetReport.slug === kw.ranking_slug) continue;

      const isSameLegacyReportRenamedSlug =
        isLegacy && String(kw.ranking_slug || "").endsWith(`-${targetReport.id}`);

      const localeKey = `${kw.query_locale}::${targetReport.slug}`;
      const targetTrackedInSameLocale = trackedBySlugAndLocale.get(localeKey) || null;
      const targetTrackedAnyLocale = trackedBySlugAnyLocale.get(targetReport.slug) || null;

      let issueType;
      let recommendedAction;

      if (isSameLegacyReportRenamedSlug) {
        issueType = "SAME_REPORT_OLD_SLUG";
        recommendedAction =
          "301 redirect old GSC slug -> current DB slug (same report ID)";
      } else if (rankingIsExactActive) {
        issueType = targetTrackedAnyLocale
          ? "DUPLICATE_ACTIVE_CANNIBALIZING"
          : "DUPLICATE_ACTIVE_UNINDEXED";
        recommendedAction =
          "Consolidate/301 or deactivate duplicate active report into stronger ranking URL";
      } else if (!targetTrackedAnyLocale) {
        issueType = "UNINDEXED_ACTIVE_REPORT";
        recommendedAction =
          "Add contextual internal link from ranking page -> target URL + refresh content/sitemap";
      } else if (!targetTrackedInSameLocale) {
        issueType = "UNINDEXED_IN_QUERY_LOCALE";
        recommendedAction =
          "Check hreflang/locale canonical & add same-locale internal link from ranking page";
      } else {
        issueType = "MISROUTED_TO_OTHER_PAGE";
        recommendedAction =
          "Cross-link ranking page -> target report with exact anchor & sharpen target H1/Title";
      }

      const pairKey = `${kw.ranking_page_id}:${targetReport.id}:${kw.normalized_keyword}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      findings.push({
        publisher: site.publisherCode,
        issueType,
        matchType,
        query: kw.keyword,
        queryLocale: kw.query_locale,
        rankingPosition: Number(kw.latest_position || 0),
        positionDelta: kw.position_delta != null ? Number(kw.position_delta) : null,
        impressions: Number(kw.latest_impressions || 0),
        clicks: Number(kw.latest_clicks || 0),
        ctr: Number(kw.latest_ctr || 0),
        isCannibalized: Boolean(kw.is_cannibalized),
        rankingReportSlug: kw.ranking_slug,
        rankingUrl: kw.ranking_url,
        rankingPageImpressions: Number(kw.ranking_page_impressions || 0),
        targetReportId: targetReport.id,
        targetMarketKeyword: targetReport.marketKeyword,
        targetSlug: targetReport.slug,
        targetUrl: buildReportUrl(site.domain, targetReport.slug, kw.query_locale),
        targetPublishedAt: formatDate(targetReport.publishedAt),
        targetUpdatedAt: formatDate(targetReport.updatedAt),
        targetSimilarCount: Number(targetReport.similar_count || 0),
        targetGscImpressions: targetTrackedInSameLocale
          ? Number(targetTrackedInSameLocale.total_impressions || 0)
          : targetTrackedAnyLocale
            ? Number(targetTrackedAnyLocale.total_impressions || 0)
            : 0,
        recommendedAction,
      });
    }
  }

  // Sort highest opportunity first: UNINDEXED_ACTIVE_REPORT first by impressions DESC
  const typePriority = {
    UNINDEXED_ACTIVE_REPORT: 1,
    UNINDEXED_IN_QUERY_LOCALE: 2,
    MISROUTED_TO_OTHER_PAGE: 3,
    DUPLICATE_ACTIVE_UNINDEXED: 4,
    DUPLICATE_ACTIVE_CANNIBALIZING: 5,
  };

  findings.sort((a, b) => {
    const impDiff = b.impressions - a.impressions;
    if (impDiff !== 0) return impDiff;
    return (typePriority[a.issueType] || 9) - (typePriority[b.issueType] || 9);
  });

  // Rollup unique target reports for summary metrics
  const summaryByType = {};
  const uniqueUnindexedTargets = new Map();
  for (const f of findings) {
    summaryByType[f.issueType] = (summaryByType[f.issueType] || 0) + 1;
    if (f.issueType === "UNINDEXED_ACTIVE_REPORT" && !uniqueUnindexedTargets.has(f.targetReportId)) {
      uniqueUnindexedTargets.set(f.targetReportId, f);
    }
  }

  return {
    publisher: site.publisherCode,
    domain: site.domain,
    activeReportsCount: activeReports.length,
    trackedPagesCount: trackedPages.length,
    trackedKeywordsCount: trackedKeywords.length,
    totalFindings: findings.length,
    uniqueUnindexedTargetsCount: uniqueUnindexedTargets.size,
    summaryByType,
    findings,
  };
}

function writeExportFile(results, allFindings, format, label) {
  const reportsDir = path.resolve(__dirname, "..", "reports");
  if (!fs.existsSync(reportsDir)) {
    fs.mkdirSync(reportsDir, { recursive: true });
  }
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileName = `misrouted-audit-${label}-${dateStr}.${format}`;
  const outPath = path.join(reportsDir, fileName);

  if (format === "json") {
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          summary: results.map(({ findings, ...rest }) => rest),
          findings: allFindings,
        },
        null,
        2,
      ),
      "utf8",
    );
    return outPath;
  }

  const headers = [
    "publisher",
    "issue_type",
    "match_type",
    "query",
    "query_locale",
    "impressions",
    "clicks",
    "ranking_position",
    "ctr",
    "ranking_slug",
    "ranking_url",
    "target_report_id",
    "target_market_keyword",
    "target_slug",
    "target_url",
    "target_published_at",
    "target_updated_at",
    "target_similar_count",
    "target_gsc_impressions",
    "recommended_action",
  ];

  const lines = [headers.join(",")];
  for (const f of allFindings) {
    lines.push(
      [
        f.publisher,
        f.issueType,
        f.matchType,
        f.query,
        f.queryLocale,
        f.impressions,
        f.clicks,
        f.rankingPosition,
        f.ctr,
        f.rankingReportSlug,
        f.rankingUrl,
        f.targetReportId,
        f.targetMarketKeyword,
        f.targetSlug,
        f.targetUrl,
        f.targetPublishedAt,
        f.targetUpdatedAt,
        f.targetSimilarCount,
        f.targetGscImpressions,
        f.recommendedAction,
      ]
        .map(escapeCsv)
        .join(","),
    );
  }

  fs.writeFileSync(outPath, lines.join("\n"), "utf8");
  return outPath;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = options.all
    ? PUBLISHER_SITES
    : PUBLISHER_SITES.filter((p) => p.publisherCode === options.publisher);

  if (targets.length === 0) {
    console.error(
      `❌ Unknown publisher "${options.publisher}". Valid: ${PUBLISHER_SITES.map((p) => p.publisherCode).join(", ")}`,
    );
    process.exit(1);
  }

  if (!options.json) {
    console.log("🔎 Misrouted & Unindexed Exact-Match Report Diagnostic (Read-Only)");
    console.log(
      `⚙️  Options: publishers=${options.all ? "ALL (12)" : options.publisher}, minImpressions=${options.minImpressions}, match=${options.matchMode}, locale=${options.locale}, minAgeDays=${options.minAgeDays}`,
    );
  }

  const cutoffMs =
    options.minAgeDays > 0 ? Date.now() - options.minAgeDays * 86400 * 1000 : null;

  const results = [];
  const allFindings = [];

  for (const site of targets) {
    const [trackedPages, trackedKeywords] = await Promise.all([
      fetchTrackedPages(site.publisherCode),
      fetchTrackedKeywords(site.publisherCode, options.minImpressions, options.locale),
    ]);
    const activeReports = await fetchActiveReports(
      site.publisherCode,
      trackedKeywords,
      options.matchMode,
    );

    const res = classifyFindingsForPublisher(
      site,
      activeReports,
      trackedPages,
      trackedKeywords,
      options,
    );
    if (options.matchMode !== "exact") {
      await hydrateMatchedReportMetadata(site.publisherCode, res.findings);
    }
    if (cutoffMs !== null) {
      res.findings = res.findings.filter((f) => {
        if (!f.targetPublishedAt) return true;
        const t = Date.parse(f.targetPublishedAt);
        return Number.isNaN(t) || t <= cutoffMs;
      });
      const summaryByType = {};
      const uniq = new Set();
      for (const f of res.findings) {
        summaryByType[f.issueType] = (summaryByType[f.issueType] || 0) + 1;
        if (f.issueType === "UNINDEXED_ACTIVE_REPORT") uniq.add(f.targetReportId);
      }
      res.totalFindings = res.findings.length;
      res.summaryByType = summaryByType;
      res.uniqueUnindexedTargetsCount = uniq.size;
    }
    results.push(res);
    allFindings.push(...res.findings);

    if (!options.json) {
      console.log(`\n============================================================`);
      console.log(`📊 ${site.publisherCode.toUpperCase()} (${site.domain})`);
      console.log(
        `   Active Reports: ${res.activeReportsCount} | GSC Tracked Pages: ${res.trackedPagesCount} | Tracked Queries (>=${options.minImpressions} imp): ${res.trackedKeywordsCount}`,
      );

      if (res.trackedPagesCount === 0 || res.trackedKeywordsCount === 0) {
        console.log("   ℹ️ No GSC snapshot data available for this publisher yet.");
        continue;
      }

      const unindexedExact = res.findings.filter(
        (f) => f.issueType === "UNINDEXED_ACTIVE_REPORT",
      );
      const unindexedUniqueReports = res.uniqueUnindexedTargetsCount;
      const misrouted = res.findings.filter(
        (f) => f.issueType === "MISROUTED_TO_OTHER_PAGE",
      );
      const dupes = res.findings.filter((f) =>
        f.issueType.startsWith("DUPLICATE_ACTIVE"),
      );
      const renamedSlugs = res.findings.filter(
        (f) => f.issueType === "SAME_REPORT_OLD_SLUG",
      );

      console.log(
        `   🚨 Unindexed Active Reports whose keyword ranks elsewhere: ${unindexedExact.length} query pairs (${unindexedUniqueReports} unique active reports)`,
      );
      console.log(
        `   🔀 Indexed Active Reports beaten by another page on own keyword: ${misrouted.length} query pairs`,
      );
      console.log(
        `   ♻️ Active Duplicate Reports on same keyword/topic: ${dupes.length} query pairs`,
      );
      if (renamedSlugs.length > 0) {
        console.log(
          `   🔗 Legacy Renamed Slugs (GSC old URL -> same report ID): ${renamedSlugs.length} query pairs`,
        );
      }

      const sampleUnindexed = unindexedExact.slice(0, options.limit);
      if (sampleUnindexed.length > 0) {
        console.log(
          `\n   📌 Top ${sampleUnindexed.length} UNINDEXED_ACTIVE_REPORT opportunities:`,
        );
        sampleUnindexed.forEach((f, idx) => {
          console.log(
            `   ${idx + 1}. [${f.matchType}] Query: "${f.query}" (${f.impressions} imp, ${f.clicks} clicks, Pos ${f.rankingPosition.toFixed(1)})`,
          );
          console.log(`      Ranking URL : ${f.rankingUrl}`);
          console.log(
            `      Target (0 GSC): ${f.targetUrl} (ID ${f.targetReportId}, kw="${f.targetMarketKeyword}", pub=${f.targetPublishedAt}, links=${f.targetSimilarCount})`,
          );
        });
      }

      if (dupes.length > 0) {
        const sampleDupes = dupes.slice(0, 5);
        console.log(`\n   ⚠️ Top ${sampleDupes.length} DUPLICATE_ACTIVE pairs detected:`);
        sampleDupes.forEach((f, idx) => {
          console.log(
            `   ${idx + 1}. [${f.issueType}] Query: "${f.query}" (${f.impressions} imp) -> Ranks on ${f.rankingReportSlug}, duplicate active ID ${f.targetReportId} (${f.targetSlug})`,
          );
        });
      }
    }
  }

  let exportedPath = null;
  if (options.exportFormat === "csv" || options.exportFormat === "json") {
    const label = options.all ? "all" : options.publisher;
    exportedPath = writeExportFile(results, allFindings, options.exportFormat, label);
    if (!options.json) {
      console.log(`\n💾 Exported ${allFindings.length} finding(s) to: ${exportedPath}`);
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          summary: results.map(({ findings, ...rest }) => rest),
          exportedPath,
          sampleFindings: allFindings.slice(0, options.limit),
        },
        null,
        2,
      ),
    );
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error("❌ Diagnostic failed:", err);
  await pool.end().catch(() => {});
  process.exit(1);
});
