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

const BATCH_CHUNK_SIZE = 1000;

function parseArgs(argv) {
  const getVal = (prefix) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
  };

  return {
    all: argv.includes("--all"),
    publisher: (getVal("--publisher=") || "dir").toLowerCase(),
    matchMode: (getVal("--match=") || "exact").toLowerCase(), // exact | canonical
    execute: argv.includes("--execute"),
    seedOldSlugs: !argv.includes("--no-old-slugs"),
    flagWinnerRefresh: !argv.includes("--no-refresh-flag"),
    exportCsv: argv.includes("--export=csv") || argv.includes("--export"),
    sampleLimit: Math.max(1, parseInt(getVal("--sample=") || "15", 10) || 15),
    limitClusters: getVal("--limit=")
      ? Math.max(1, parseInt(getVal("--limit="), 10) || 0)
      : null,
  };
}

function getTopicKey(keyword, matchMode) {
  if (!keyword || typeof keyword !== "string") return "";
  if (matchMode === "exact") {
    const variants = getKeywordMatchVariants(keyword);
    return variants[1] || variants[0] || "";
  }
  // Strip short single-token acronyms like (DAM)/(EHM), preserve multi-word parenthetical qualifiers
  const preNormalized = keyword
    .replace(/\(\s*[A-Za-z0-9&/.-]{1,8}\s*\)/g, " ")
    .replace(/[()]/g, " ");
  return canonicalizeMarketTopic(preNormalized);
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

/**
 * Fetch all active=true reports for a publisher directly (avoids pkey index quirks
 * and keeps even the largest active table <=160k rows in a single clean scan).
 */
async function scanActiveReports(publisherCode) {
  const isNew = isNewPublisher(publisherCode);

  if (isNew) {
    const res = await pool.query(
      `
      SELECT
        id::text AS id,
        slug,
        "marketKeyword",
        "publishedAt",
        "updatedAt",
        COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
      FROM "report"
      WHERE publisher_code = $1
        AND active = true
        AND slug IS NOT NULL
        AND TRIM(slug) <> ''
        AND "marketKeyword" IS NOT NULL
        AND TRIM("marketKeyword") <> ''
      `,
      [publisherCode],
    );
    return res.rows;
  }

  const res = await pool.query(
    `
    SELECT
      id::text AS id,
      slug,
      "marketKeyword",
      "publishedAt",
      "updatedAt",
      COALESCE(array_length(similar_reports, 1), 0)::int AS similar_count
    FROM "${publisherCode}_report"
    WHERE active = true
      AND slug IS NOT NULL
      AND TRIM(slug) <> ''
      AND "marketKeyword" IS NOT NULL
      AND TRIM("marketKeyword") <> ''
    `,
  );
  return res.rows;
}

/**
 * Fetch GSC page-level performance rolled up by slug across locales for winner scoring
 * and also return individual tracked pages for legacy renamed-slug detection.
 */
async function fetchGscPageStats(publisherCode) {
  const res = await pool.query(
    `
    SELECT
      slug,
      locale,
      canonical_path,
      COALESCE(total_clicks, 0)::int AS total_clicks,
      COALESCE(total_impressions, 0)::int AS total_impressions,
      best_position
    FROM seo_tracked_page
    WHERE publisher_code = $1
    `,
    [publisherCode],
  );

  const bySlug = new Map();
  for (const r of res.rows) {
    const existing = bySlug.get(r.slug) || {
      clicks: 0,
      impressions: 0,
      bestPosition: null,
    };
    existing.clicks += Number(r.total_clicks || 0);
    existing.impressions += Number(r.total_impressions || 0);
    if (r.best_position != null) {
      const pos = Number(r.best_position);
      existing.bestPosition =
        existing.bestPosition == null ? pos : Math.min(existing.bestPosition, pos);
    }
    bySlug.set(r.slug, existing);
  }

  return { bySlug, trackedPages: res.rows };
}

function compareWinnerPriority(a, b) {
  // 1. Highest GSC clicks
  if (b.gscClicks !== a.gscClicks) return b.gscClicks - a.gscClicks;
  // 2. Highest GSC impressions
  if (b.gscImpressions !== a.gscImpressions) {
    return b.gscImpressions - a.gscImpressions;
  }
  // 3. Best GSC position (lower is better; only meaningful when impressions > 0)
  const aPos = a.gscBestPos ?? 999;
  const bPos = b.gscBestPos ?? 999;
  if (aPos !== bPos) return aPos - bPos;
  // 4. Most recently updated (typically newer AI prompt/model)
  const aUpd = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
  const bUpd = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
  if (bUpd !== aUpd) return bUpd - aUpd;
  // 5. Most recently published
  const aPub = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
  const bPub = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
  if (bPub !== aPub) return bPub - aPub;
  // 6. More existing similar_reports links
  if (b.similarCount !== a.similarCount) return b.similarCount - a.similarCount;
  // 7. Cleaner keyword format (prefer "Market" suffix & non-"Global" prefix)
  const aMarket = /\bmarket$/i.test(a.marketKeyword) ? 1 : 0;
  const bMarket = /\bmarket$/i.test(b.marketKeyword) ? 1 : 0;
  if (bMarket !== aMarket) return bMarket - aMarket;
  const aNonGlobal = /^global\s+/i.test(a.marketKeyword) ? 0 : 1;
  const bNonGlobal = /^global\s+/i.test(b.marketKeyword) ? 0 : 1;
  if (bNonGlobal !== aNonGlobal) return bNonGlobal - aNonGlobal;
  // 8. Highest ID
  const aid = BigInt(a.id);
  const bid = BigInt(b.id);
  return bid > aid ? 1 : bid < aid ? -1 : 0;
}

function buildConsolidationPlan(publisherCode, activeRows, gscData, options) {
  const { bySlug, trackedPages } = gscData;
  const clusters = new Map();

  for (const r of activeRows) {
    const key = getTopicKey(r.marketKeyword, options.matchMode);
    if (!key) continue;
    if (!clusters.has(key)) clusters.set(key, []);
    const gsc = bySlug.get(r.slug) || {
      clicks: 0,
      impressions: 0,
      bestPosition: null,
    };
    clusters.get(key).push({
      id: r.id,
      slug: r.slug,
      marketKeyword: r.marketKeyword,
      publishedAt: r.publishedAt,
      updatedAt: r.updatedAt,
      similarCount: Number(r.similar_count || 0),
      gscClicks: gsc.clicks,
      gscImpressions: gsc.impressions,
      gscBestPos: gsc.bestPosition,
    });
  }

  const actions = [];
  const skippedPage1DualWinners = [];
  let clusterCount = 0;

  for (const [, members] of clusters.entries()) {
    if (members.length < 2) continue;

    // Protect rare case where >=2 copies BOTH rank in Top 10 AND drive clicks
    const convertingPage1 = members.filter(
      (m) => m.gscClicks > 0 && m.gscBestPos != null && m.gscBestPos <= 10,
    );
    if (convertingPage1.length >= 2) {
      skippedPage1DualWinners.push(members);
      continue;
    }

    clusterCount++;
    if (options.limitClusters && clusterCount > options.limitClusters) {
      break;
    }

    members.sort(compareWinnerPriority);
    const winner = members[0];
    const reasonBasis =
      winner.gscClicks > 0
        ? "GSC_CLICKS"
        : winner.gscImpressions > 0
          ? "GSC_IMPRESSIONS"
          : "MOST_RECENT";

    for (let i = 1; i < members.length; i++) {
      const loser = members[i];
      if (loser.slug === winner.slug) continue;
      actions.push({
        publisher: publisherCode,
        actionType: "DUPLICATE_CONSOLIDATED",
        reasonBasis,
        winnerId: winner.id,
        winnerSlug: winner.slug,
        winnerKeyword: winner.marketKeyword,
        winnerClicks: winner.gscClicks,
        winnerImpressions: winner.gscImpressions,
        winnerBestPos: winner.gscBestPos,
        winnerUpdatedAt: formatDate(winner.updatedAt),
        loserId: loser.id,
        loserSlug: loser.slug,
        loserKeyword: loser.marketKeyword,
        loserClicks: loser.gscClicks,
        loserImpressions: loser.gscImpressions,
        loserBestPos: loser.gscBestPos,
        loserUpdatedAt: formatDate(loser.updatedAt),
      });
    }
  }

  // Detect legacy SAME_REPORT_OLD_SLUG from GSC (e.g. gasusens-15728 -> gas-sensor-market-15728)
  const oldSlugRedirects = [];
  if (options.seedOldSlugs && !isNewPublisher(publisherCode) && trackedPages.length > 0) {
    const activeById = new Map(activeRows.map((r) => [r.id, r]));
    const loserSet = new Set(actions.map((a) => a.loserId));
    const winnerByLoserId = new Map(actions.map((a) => [a.loserId, a]));

    const seenFromSlug = new Set(actions.map((a) => a.loserSlug));
    for (const tp of trackedPages) {
      // Only compare English GSC pages against English DB slugs; localized (/de/, /ja/) have translated slugs
      if (tp.locale !== "en") continue;
      const m = String(tp.slug || "").match(/-(\d+)$/);
      if (!m) continue;
      const reportId = m[1];
      const dbReport = activeById.get(reportId);
      if (!dbReport || dbReport.slug === tp.slug) continue;
      if (seenFromSlug.has(tp.slug)) continue;
      seenFromSlug.add(tp.slug);

      // If this report itself is being consolidated as a loser, point old slug straight to the final winner
      const consolidated = loserSet.has(reportId) ? winnerByLoserId.get(reportId) : null;
      oldSlugRedirects.push({
        publisher: publisherCode,
        actionType: "OLD_SLUG_RENAMED",
        reasonBasis: "GSC_OLD_SLUG",
        winnerId: consolidated ? consolidated.winnerId : dbReport.id,
        winnerSlug: consolidated ? consolidated.winnerSlug : dbReport.slug,
        winnerKeyword: consolidated ? consolidated.winnerKeyword : dbReport.marketKeyword,
        winnerClicks: Number(tp.total_clicks || 0),
        winnerImpressions: Number(tp.total_impressions || 0),
        winnerBestPos: tp.best_position != null ? Number(tp.best_position) : null,
        winnerUpdatedAt: formatDate(dbReport.updatedAt),
        loserId: dbReport.id,
        loserSlug: tp.slug,
        loserKeyword: dbReport.marketKeyword,
        loserClicks: Number(tp.total_clicks || 0),
        loserImpressions: Number(tp.total_impressions || 0),
        loserBestPos: tp.best_position != null ? Number(tp.best_position) : null,
        loserUpdatedAt: formatDate(dbReport.updatedAt),
      });
    }
  }

  return {
    duplicateClustersCount: clusterCount,
    skippedPage1DualWinnersCount: skippedPage1DualWinners.length,
    duplicateLosersCount: actions.length,
    oldSlugRedirectsCount: oldSlugRedirects.length,
    actions,
    oldSlugRedirects,
  };
}

/**
 * Execute redirects, deactivations, chain flattening, similar_reports remapping,
 * and priority-refresh flagging inside PostgreSQL.
 */
async function executePlan(publisherCode, plan, options) {
  const isNew = isNewPublisher(publisherCode);
  const allRedirects = [...plan.actions, ...plan.oldSlugRedirects];
  if (allRedirects.length === 0) {
    return { redirectsUpserted: 0, deactivated: 0, chainsFlattened: 0, winnersFlagged: 0, similarUpdated: 0 };
  }

  // 1. Upsert into seo_report_redirect
  let redirectsUpserted = 0;
  for (let i = 0; i < allRedirects.length; i += BATCH_CHUNK_SIZE) {
    const chunk = allRedirects.slice(i, i + BATCH_CHUNK_SIZE);
    const pubs = chunk.map((c) => c.publisher);
    const fromSlugs = chunk.map((c) => c.loserSlug);
    const toSlugs = chunk.map((c) => c.winnerSlug);
    const fromIds = chunk.map((c) => c.loserId);
    const toIds = chunk.map((c) => c.winnerId);
    const fromKeywords = chunk.map((c) => c.loserKeyword || null);
    const reasons = chunk.map((c) => c.actionType);

    const res = await pool.query(
      `
      INSERT INTO seo_report_redirect (
        publisher_code,
        from_slug,
        to_slug,
        from_report_id,
        to_report_id,
        from_keyword,
        reason,
        status_code,
        is_active,
        "updatedAt"
      )
      SELECT
        t.pub,
        t.from_slug,
        t.to_slug,
        t.from_id::bigint,
        t.to_id::bigint,
        t.from_kw,
        t.reason,
        301,
        true,
        NOW()
      FROM UNNEST(
        $1::text[],
        $2::text[],
        $3::text[],
        $4::text[],
        $5::text[],
        $6::text[],
        $7::text[]
      ) AS t(pub, from_slug, to_slug, from_id, to_id, from_kw, reason)
      ON CONFLICT (publisher_code, from_slug)
      DO UPDATE SET
        to_slug = EXCLUDED.to_slug,
        to_report_id = EXCLUDED.to_report_id,
        reason = EXCLUDED.reason,
        is_active = true,
        "updatedAt" = NOW()
      `,
      [pubs, fromSlugs, toSlugs, fromIds, toIds, fromKeywords, reasons],
    );
    redirectsUpserted += res.rowCount || chunk.length;
  }

  // 2. Flatten any existing multi-hop chains (e.g. A -> B and now B -> C => A -> C)
  const flattenRes = await pool.query(
    `
    UPDATE seo_report_redirect r1
    SET
      to_slug = r2.to_slug,
      to_report_id = r2.to_report_id,
      "updatedAt" = NOW()
    FROM seo_report_redirect r2
    WHERE r1.publisher_code = $1
      AND r2.publisher_code = $1
      AND r1.to_slug = r2.from_slug
      AND r1.from_slug <> r2.to_slug
      AND r2.is_active = true
    `,
    [publisherCode],
  );
  const chainsFlattened = flattenRes.rowCount || 0;

  // 3. Deactivate duplicate losers (and set skipEngine=true on legacy tables)
  const loserIds = Array.from(new Set(plan.actions.map((a) => a.loserId)));
  let deactivated = 0;

  for (let i = 0; i < loserIds.length; i += BATCH_CHUNK_SIZE) {
    const chunk = loserIds.slice(i, i + BATCH_CHUNK_SIZE);
    let res;
    if (isNew) {
      res = await pool.query(
        `
        UPDATE "report"
        SET active = false, "updatedAt" = NOW()
        WHERE publisher_code = $1
          AND active = true
          AND id = ANY($2::bigint[])
        `,
        [publisherCode, chunk],
      );
    } else {
      const intChunk = chunk.map((id) => parseInt(id, 10)).filter((n) => !Number.isNaN(n));
      if (intChunk.length === 0) continue;
      res = await pool.query(
        `
        UPDATE "${publisherCode}_report"
        SET
          active = false,
          "skipEngine" = true,
          status = COALESCE(status, '{}'::jsonb) || '{"consolidated_duplicate": true}'::jsonb,
          "updatedAt" = NOW()
        WHERE active = true
          AND id = ANY($1::int[])
        `,
        [intChunk],
      );
    }
    deactivated += res.rowCount || 0;
  }

  // 4. Remap similar_reports arrays on active reports pointing to any consolidated loser -> winner
  let similarUpdated = 0;
  if (plan.actions.length > 0) {
    const loserToWinnerMap = new Map(plan.actions.map((a) => [a.loserId, a.winnerId]));
    const activeSimRes = isNew
      ? await pool.query(
          `
          SELECT id::text AS id, similar_reports::text[] AS sim
          FROM "report"
          WHERE publisher_code = $1
            AND active = true
            AND COALESCE(array_length(similar_reports, 1), 0) > 0
          `,
          [publisherCode],
        )
      : await pool.query(
          `
          SELECT id::text AS id, similar_reports::text[] AS sim
          FROM "${publisherCode}_report"
          WHERE active = true
            AND COALESCE(array_length(similar_reports, 1), 0) > 0
          `,
        );

    const updates = [];
    for (const row of activeSimRes.rows) {
      const sim = row.sim || [];
      let changed = false;
      const newSimSet = new Set();
      for (const sid of sim) {
        const replacement = loserToWinnerMap.get(sid);
        if (replacement) {
          changed = true;
          if (replacement !== row.id) newSimSet.add(replacement);
        } else if (sid !== row.id) {
          newSimSet.add(sid);
        }
      }
      if (changed) {
        updates.push({ id: row.id, newSim: Array.from(newSimSet) });
      }
    }

    for (let i = 0; i < updates.length; i += BATCH_CHUNK_SIZE) {
      const chunk = updates.slice(i, i + BATCH_CHUNK_SIZE);
      for (const u of chunk) {
        if (isNew) {
          await pool.query(
            `UPDATE "report" SET similar_reports = $1::bigint[] WHERE publisher_code = $2 AND id = $3::bigint`,
            [u.newSim, publisherCode, u.id],
          );
        } else {
          await pool.query(
            `UPDATE "${publisherCode}_report" SET similar_reports = $1::int[] WHERE id = $2::int`,
            [u.newSim.map((x) => parseInt(x, 10)), parseInt(u.id, 10)],
          );
        }
        similarUpdated++;
      }
    }
  }

  // 5. Flag aged (>3 months) legacy Winners for priority content refresh
  let winnersFlagged = 0;
  if (options.flagWinnerRefresh && !isNew && plan.actions.length > 0) {
    const winnerIds = Array.from(
      new Set(plan.actions.map((a) => parseInt(a.winnerId, 10)).filter((n) => !Number.isNaN(n))),
    );
    for (let i = 0; i < winnerIds.length; i += BATCH_CHUNK_SIZE) {
      const chunk = winnerIds.slice(i, i + BATCH_CHUNK_SIZE);
      const flagRes = await pool.query(
        `
        UPDATE "${publisherCode}_report"
        SET rd_update_metadata = COALESCE(rd_update_metadata, '{}'::jsonb) || '{"needs_priority_refresh": true}'::jsonb
        WHERE id = ANY($1::int[])
          AND active = true
          AND "updatedAt" < NOW() - INTERVAL '3 months'
        `,
        [chunk],
      );
      winnersFlagged += flagRes.rowCount || 0;
    }
  }

  return { redirectsUpserted, deactivated, chainsFlattened, winnersFlagged, similarUpdated };
}

function writeExportCsv(allRows, label) {
  const reportsDir = path.resolve(__dirname, "..", "reports");
  if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
  const dateStr = new Date().toISOString().slice(0, 10);
  const outPath = path.join(reportsDir, `active-consolidation-${label}-${dateStr}.csv`);
  const headers = [
    "publisher",
    "action_type",
    "reason_basis",
    "winner_id",
    "winner_slug",
    "winner_keyword",
    "winner_clicks",
    "winner_impressions",
    "winner_best_pos",
    "winner_updated_at",
    "loser_id",
    "loser_slug",
    "loser_keyword",
    "loser_clicks",
    "loser_impressions",
    "loser_best_pos",
    "loser_updated_at",
  ];
  const lines = [headers.join(",")];
  for (const r of allRows) {
    lines.push(
      [
        r.publisher,
        r.actionType,
        r.reasonBasis,
        r.winnerId,
        r.winnerSlug,
        r.winnerKeyword,
        r.winnerClicks,
        r.winnerImpressions,
        r.winnerBestPos ?? "",
        r.winnerUpdatedAt,
        r.loserId,
        r.loserSlug,
        r.loserKeyword,
        r.loserClicks,
        r.loserImpressions,
        r.loserBestPos ?? "",
        r.loserUpdatedAt,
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

  console.log(
    `🔀 Active Duplicate Consolidator & 301 Redirect Builder (${options.execute ? "LIVE EXECUTE MODE" : "DRY RUN — NO CHANGES"})`,
  );
  console.log(
    `⚙️  Options: publishers=${options.all ? "ALL (12)" : options.publisher}, match=${options.matchMode}, seedOldSlugs=${options.seedOldSlugs}${options.limitClusters ? `, limitClusters=${options.limitClusters}` : ""}`,
  );

  const exportRows = [];
  let totalDeactivated = 0;
  let totalRedirects = 0;

  for (const site of targets) {
    const t0 = Date.now();
    console.log(`\n============================================================`);
    console.log(`🌐 Processing ${site.publisherCode.toUpperCase()} (${site.domain})...`);

    const [activeRows, gscData] = await Promise.all([
      scanActiveReports(site.publisherCode),
      fetchGscPageStats(site.publisherCode),
    ]);

    const plan = buildConsolidationPlan(site.publisherCode, activeRows, gscData, options);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

    const byBasis = {};
    for (const a of plan.actions) {
      byBasis[a.reasonBasis] = (byBasis[a.reasonBasis] || 0) + 1;
    }

    console.log(
      `   ⏱️  Scanned ${activeRows.length.toLocaleString()} active reports + ${gscData.trackedPages.length.toLocaleString()} GSC pages in ${elapsed}s`,
    );
    console.log(
      `   🔍 Duplicate clusters: ${plan.duplicateClustersCount.toLocaleString()} | Losers to deactivate + 301: ${plan.duplicateLosersCount.toLocaleString()} (Winner picked by: ${JSON.stringify(byBasis)})`,
    );
    if (plan.skippedPage1DualWinnersCount > 0) {
      console.log(
        `   🛡️ Skipped ${plan.skippedPage1DualWinnersCount} cluster(s) where >=2 copies both convert on Page 1.`,
      );
    }
    if (plan.oldSlugRedirectsCount > 0) {
      console.log(
        `   🔗 Legacy renamed-slug 301s from GSC: ${plan.oldSlugRedirectsCount.toLocaleString()}`,
      );
    }

    if (plan.actions.length > 0) {
      console.log(`   📌 Sample duplicate consolidations (up to ${options.sampleLimit}):`);
      // Show GSC-weighted wins first in sample preview so user can inspect real ranking pairs
      const sortedPreview = [...plan.actions].sort(
        (a, b) =>
          b.winnerClicks + b.winnerImpressions + b.loserImpressions -
          (a.winnerClicks + a.winnerImpressions + a.loserImpressions),
      );
      sortedPreview.slice(0, options.sampleLimit).forEach((a, idx) => {
        console.log(
          `      ${idx + 1}. [${a.reasonBasis}] ${a.loserSlug} (imp=${a.loserImpressions}, pos=${a.loserBestPos ?? "-"}, upd=${a.loserUpdatedAt}) --301--> ${a.winnerSlug} (imp=${a.winnerImpressions}, pos=${a.winnerBestPos ?? "-"}, upd=${a.winnerUpdatedAt})`,
        );
      });
    }

    if (plan.oldSlugRedirects.length > 0) {
      console.log(`   📌 Sample old-slug redirects (up to 5):`);
      plan.oldSlugRedirects.slice(0, 5).forEach((o, idx) => {
        console.log(
          `      ${idx + 1}. ${o.loserSlug} (imp=${o.loserImpressions}, pos=${o.loserBestPos ?? "-"}) --301--> ${o.winnerSlug}`,
        );
      });
    }

    exportRows.push(...plan.actions, ...plan.oldSlugRedirects);

    if (options.execute) {
      const execStats = await executePlan(site.publisherCode, plan, options);
      totalRedirects += execStats.redirectsUpserted;
      totalDeactivated += execStats.deactivated;
      console.log(
        `   ✅ Executed: redirectsUpserted=${execStats.redirectsUpserted}, deactivated=${execStats.deactivated}, chainsFlattened=${execStats.chainsFlattened}, similarRemapped=${execStats.similarUpdated}, winnersFlaggedForRefresh=${execStats.winnersFlagged}`,
      );
    }
  }

  if (options.exportCsv) {
    const label = options.all ? "all" : options.publisher;
    const csvPath = writeExportCsv(exportRows, label);
    console.log(`\n💾 Exported ${exportRows.length.toLocaleString()} redirect action(s) to: ${csvPath}`);
  }

  if (options.execute) {
    console.log(
      `\n🎉 Consolidation complete! Total redirects written: ${totalRedirects.toLocaleString()}, total duplicate active reports deactivated: ${totalDeactivated.toLocaleString()}`,
    );
  } else {
    console.log(
      `\nℹ️ Dry run finished — zero rows modified. Inspect output/CSV, then re-run with --execute.`,
    );
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error("❌ Consolidation failed:", err);
  await pool.end().catch(() => {});
  process.exit(1);
});
