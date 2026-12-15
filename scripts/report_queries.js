import axios from "axios";
import {
  DEFAULT_REPORT_PRICE,
  getKeywordMatchVariants,
  getNoOfPages,
  isNewPublisher,
  isSameMarketTopic,
} from "./constants.js";
import pool from "./db.js";

const WORD_COUNT_SQL = (colExpr) =>
  `(length(trim(${colExpr})) - length(replace(trim(${colExpr}), ' ', '')) + 1)`;

const UPDATE_PRIORITY_CASE_SQL = (kwExpr) => `
  CASE
    WHEN km.tier = 'Tier 1 (Core Volume >= 100)' AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 1
    WHEN km.tier = 'Tier 2 (High-Intent B2B Gem)' AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 2
    WHEN km.tier = 'Tier 1 (Core Volume >= 100)' THEN 3
    WHEN km.tier = 'Tier 2 (High-Intent B2B Gem)' THEN 4
    WHEN ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 5
    ELSE 6
  END
`;

const NEW_PUBLISHER_PRIORITY_CASE_SQL = (kwExpr) => `
  CASE
    WHEN km.tier = 'Tier 1 (Core Volume >= 100)' AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 1
    WHEN km.tier = 'Tier 2 (High-Intent B2B Gem)' AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 2
    WHEN km.tier = 'Tier 1 (Core Volume >= 100)' THEN 3
    WHEN km.tier = 'Tier 2 (High-Intent B2B Gem)' THEN 4
    WHEN km.search_volume > 0 AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 5
    WHEN km.search_volume > 0 THEN 6
    WHEN km.keyword IS NULL AND ${WORD_COUNT_SQL(kwExpr)} >= 4 THEN 7
    ELSE 8
  END
`;

const NEW_PUBLISHER_CROSS_COUNT_SQL = `
  COALESCE((
    SELECT COUNT(DISTINCT r2.publisher_code)
    FROM "report" r2
    WHERE (
      (r."keyword_data_Id" IS NOT NULL AND r2."keyword_data_Id" = r."keyword_data_Id")
      OR r2."marketKeyword" = r."marketKeyword"
    )
    AND r2.active = true
    AND r2.publisher_code != r.publisher_code
  ), 0)::int AS already_published_count,
  COALESCE((
    SELECT ARRAY_AGG(DISTINCT r2.publisher_code)
    FROM "report" r2
    WHERE (
      (r."keyword_data_Id" IS NOT NULL AND r2."keyword_data_Id" = r."keyword_data_Id")
      OR r2."marketKeyword" = r."marketKeyword"
    )
    AND r2.active = true
    AND r2.publisher_code != r.publisher_code
  ), ARRAY[]::text[]) AS published_publishers
`;

/**
 * Prioritize aged (>3 months) active reports for --mode=update using live GSC signals:
 * 1. Consolidated Winners flagged with rd_update_metadata.needs_priority_refresh = true (legacy)
 * 2. Priority 1: Page 2-5 Striking Zone (pos 8-30 with high impressions; protects Top-3 clickers)
 * 3. Priority 2: Unindexed aged reports (0 GSC) whose keyword ranks on another active report
 * 4. Fallback: existing keyword_metrics Tier 1/2 aging queue
 */
async function queryGscPriorityUpdateReports(prefix, limit, isNew) {
  const collected = [];
  const seenIds = new Set();

  const pushUnique = (rows) => {
    for (const r of rows) {
      const sid = String(r.id);
      if (seenIds.has(sid)) continue;
      seenIds.add(sid);
      collected.push(r);
      if (collected.length >= limit) break;
    }
  };

  // Stage 1: Consolidated Winners flagged for priority refresh (legacy tables have rd_update_metadata)
  if (!isNew && collected.length < limit) {
    const remaining = limit - collected.length;
    const res1 = await pool.query(
      `
      SELECT
        r.id,
        r.active,
        r."marketKeyword",
        r.slug,
        r."categoryId",
        'consolidated_winner'::text AS upgrade_tier,
        NULL::text AS link_source_report_id,
        NULL::text AS discovery_keyword,
        COALESCE(tp.total_impressions, 0)::int AS gsc_impressions,
        tp.best_position AS gsc_best_position
      FROM "${prefix}_report" r
      LEFT JOIN seo_tracked_page tp
        ON tp.publisher_code = $1
       AND tp.slug = r.slug
       AND tp.locale = 'en'
      WHERE r.active = true
        AND r."updatedAt" < NOW() - INTERVAL '3 months'
        AND COALESCE((r.rd_update_metadata->>'needs_priority_refresh')::boolean, false) = true
        AND NOT (COALESCE(tp.best_position, 99) <= 3 AND COALESCE(tp.total_clicks, 0) > 0)
      ORDER BY COALESCE(tp.total_impressions, 0) DESC, r."updatedAt" ASC
      LIMIT $2;
      `,
      [prefix, remaining],
    );
    pushUnique(res1.rows);
  }

  // Stage 2: Priority 1 — Striking Zone (Pos 8-30) driven from indexed seo_tracked_page
  if (collected.length < limit) {
    const remaining = limit - collected.length;
    const excludeIds = Array.from(seenIds);
    let res2;

    if (isNew) {
      res2 = await pool.query(
        `
        SELECT
          r.id,
          r.active,
          r."marketKeyword",
          r.slug,
          r."content_key",
          r."categoryId",
          r."keyword_data_Id",
          'priority_1_striking'::text AS upgrade_tier,
          NULL::text AS link_source_report_id,
          NULL::text AS discovery_keyword,
          tp.total_impressions::int AS gsc_impressions,
          tp.weighted_avg_position AS gsc_avg_position,
          tp.best_position AS gsc_best_position,
          ${NEW_PUBLISHER_CROSS_COUNT_SQL}
        FROM seo_tracked_page tp
        JOIN "report" r
          ON r.publisher_code = $1
         AND r.slug = tp.slug
        WHERE tp.publisher_code = $1
          AND tp.locale = 'en'
          AND tp.total_impressions >= 5
          AND (
            tp.weighted_avg_position BETWEEN 8 AND 30
            OR tp.best_position BETWEEN 8 AND 30
          )
          AND NOT (COALESCE(tp.best_position, 99) <= 3 AND COALESCE(tp.total_clicks, 0) > 0)
          AND r.active = true
          AND r."updatedAt" < NOW() - INTERVAL '3 months'
          ${excludeIds.length > 0 ? `AND NOT (r.id::text = ANY($3::text[]))` : ""}
        ORDER BY tp.total_impressions DESC, tp.weighted_avg_position ASC, r."updatedAt" ASC
        LIMIT $2;
        `,
        excludeIds.length > 0 ? [prefix, remaining, excludeIds] : [prefix, remaining],
      );
    } else {
      res2 = await pool.query(
        `
        SELECT
          r.id,
          r.active,
          r."marketKeyword",
          r.slug,
          r."categoryId",
          'priority_1_striking'::text AS upgrade_tier,
          NULL::text AS link_source_report_id,
          NULL::text AS discovery_keyword,
          tp.total_impressions::int AS gsc_impressions,
          tp.weighted_avg_position AS gsc_avg_position,
          tp.best_position AS gsc_best_position
        FROM seo_tracked_page tp
        JOIN "${prefix}_report" r
          ON r.id = substring(tp.slug FROM '-([0-9]+)$')::int
         AND r.slug = tp.slug
        WHERE tp.publisher_code = $1
          AND tp.locale = 'en'
          AND tp.slug ~ '-[0-9]+$'
          AND tp.total_impressions >= 5
          AND (
            tp.weighted_avg_position BETWEEN 8 AND 30
            OR tp.best_position BETWEEN 8 AND 30
          )
          AND NOT (COALESCE(tp.best_position, 99) <= 3 AND COALESCE(tp.total_clicks, 0) > 0)
          AND r.active = true
          AND r."updatedAt" < NOW() - INTERVAL '3 months'
          ${excludeIds.length > 0 ? `AND NOT (r.id::text = ANY($3::text[]))` : ""}
        ORDER BY tp.total_impressions DESC, tp.weighted_avg_position ASC, r."updatedAt" ASC
        LIMIT $2;
        `,
        excludeIds.length > 0 ? [prefix, remaining, excludeIds] : [prefix, remaining],
      );
    }
    pushUnique(res2.rows);
  }

  // Stage 3: Priority 2 — Aged (>3 months) unindexed active reports whose exact keyword ranks elsewhere
  if (collected.length < limit) {
    const remaining = limit - collected.length;
    const gscRes = await pool.query(
      `
      SELECT
        tk.keyword,
        tk.normalized_keyword,
        tk.latest_impressions::int AS impressions,
        tk.latest_position AS position,
        tp.slug AS ranking_slug,
        tp.top_keyword AS ranking_top_keyword
      FROM seo_tracked_keyword tk
      JOIN seo_tracked_page tp ON tp.id = tk.page_id
      WHERE tk.publisher_code = $1
        AND tk.locale = 'en'
        AND tp.locale = 'en'
        AND tk.latest_impressions >= 3
      ORDER BY tk.latest_impressions DESC
      LIMIT 600;
      `,
      [prefix],
    );

    if (gscRes.rows.length > 0) {
      const variantToBestSource = new Map();
      for (const row of gscRes.rows) {
        const variants = getKeywordMatchVariants(row.normalized_keyword);
        for (const v of variants) {
          if (!variantToBestSource.has(v)) {
            variantToBestSource.set(v, row);
          }
        }
      }

      const allVariants = Array.from(variantToBestSource.keys());
      if (allVariants.length > 0) {
        const excludeIds = Array.from(seenIds);
        let unindexedRes;

        if (isNew) {
          unindexedRes = await pool.query(
            `
            SELECT
              r.id,
              r.active,
              r."marketKeyword",
              r.slug,
              r."content_key",
              r."categoryId",
              r."keyword_data_Id",
              ${NEW_PUBLISHER_CROSS_COUNT_SQL}
            FROM "report" r
            WHERE r.publisher_code = $1
              AND r.active = true
              AND r."updatedAt" < NOW() - INTERVAL '3 months'
              AND LOWER(TRIM(r."marketKeyword")) = ANY($2::text[])
              AND NOT EXISTS (
                SELECT 1
                FROM seo_tracked_page tp2
                WHERE tp2.publisher_code = $1
                  AND tp2.slug = r.slug
              )
              ${excludeIds.length > 0 ? `AND NOT (r.id::text = ANY($3::text[]))` : ""}
            LIMIT 100;
            `,
            excludeIds.length > 0 ? [prefix, allVariants, excludeIds] : [prefix, allVariants],
          );
        } else {
          unindexedRes = await pool.query(
            `
            SELECT
              r.id,
              r.active,
              r."marketKeyword",
              r.slug,
              r."categoryId"
            FROM "${prefix}_report" r
            WHERE r.active = true
              AND r."updatedAt" < NOW() - INTERVAL '3 months'
              AND LOWER(TRIM(r."marketKeyword")) = ANY($2::text[])
              AND NOT EXISTS (
                SELECT 1
                FROM seo_tracked_page tp2
                WHERE tp2.publisher_code = $1
                  AND tp2.slug = r.slug
              )
              ${excludeIds.length > 0 ? `AND NOT (r.id::text = ANY($3::text[]))` : ""}
            LIMIT 100;
            `,
            excludeIds.length > 0 ? [prefix, allVariants, excludeIds] : [prefix, allVariants],
          );
        }

        // Pair each unindexed report with its highest-impression non-duplicate ranking source page
        const pairedCandidates = [];
        const newRankingSlugsToResolve = new Set();

        for (const r of unindexedRes.rows) {
          const rVariants = getKeywordMatchVariants(r.marketKeyword);
          let bestSrc = null;
          for (const rv of rVariants) {
            const candidateSrc = variantToBestSource.get(rv);
            if (
              candidateSrc &&
              candidateSrc.ranking_slug !== r.slug &&
              !isSameMarketTopic(candidateSrc.ranking_slug, r.marketKeyword) &&
              (!bestSrc || candidateSrc.impressions > bestSrc.impressions)
            ) {
              bestSrc = candidateSrc;
            }
          }
          if (!bestSrc) continue;

          let linkSourceId = null;
          if (!isNew) {
            const m = String(bestSrc.ranking_slug || "").match(/-(\d+)$/);
            if (m) linkSourceId = m[1];
          } else {
            newRankingSlugsToResolve.add(bestSrc.ranking_slug);
          }

          pairedCandidates.push({
            ...r,
            upgrade_tier: "priority_2_unindexed",
            link_source_report_id: linkSourceId,
            link_source_slug: bestSrc.ranking_slug,
            discovery_keyword: bestSrc.keyword,
            gsc_impressions: bestSrc.impressions,
            gsc_best_position: bestSrc.position,
          });
        }

        if (isNew && newRankingSlugsToResolve.size > 0) {
          const srcLookup = await pool.query(
            `SELECT id::text AS id, slug FROM "report" WHERE publisher_code = $1 AND slug = ANY($2::text[]) AND active = true`,
            [prefix, Array.from(newRankingSlugsToResolve)],
          );
          const slugToId = new Map(srcLookup.rows.map((x) => [x.slug, x.id]));
          for (const c of pairedCandidates) {
            if (!c.link_source_report_id) {
              c.link_source_report_id = slugToId.get(c.link_source_slug) || null;
            }
          }
        }

        pairedCandidates.sort((a, b) => (b.gsc_impressions || 0) - (a.gsc_impressions || 0));
        pushUnique(pairedCandidates.slice(0, remaining));
      }
    }
  }

  return { collected, seenIds };
}

/**
 * Fetch top GSC search queries (own page + any consolidated redirect sources, or Priority 2 discovery)
 * so update prompts can address real Google Search user intent.
 */
export async function fetchGscUpgradeContext({
  prefix,
  id,
  slug,
  linkSourceReportId = null,
  discoveryKeyword = null,
  maxQueries = 12,
}) {
  const gscQueries = [];
  const seenNorm = new Set();

  try {
    if (slug || id) {
      const ownRes = await pool.query(
        `
        WITH TargetSlugs AS (
          SELECT $2::text AS slug WHERE $2::text IS NOT NULL AND $2::text <> ''
          UNION
          SELECT sr.from_slug
          FROM seo_report_redirect sr
          WHERE sr.publisher_code = $1
            AND sr.to_report_id = $3::bigint
            AND sr.is_active = true
        )
        SELECT
          tk.keyword,
          tk.normalized_keyword,
          ROUND(AVG(tk.latest_position)::numeric, 1)::float8 AS position,
          SUM(tk.latest_impressions)::int AS impressions,
          SUM(tk.latest_clicks)::int AS clicks
        FROM seo_tracked_keyword tk
        JOIN seo_tracked_page tp ON tp.id = tk.page_id
        JOIN TargetSlugs ts ON tp.slug = ts.slug
        WHERE tk.publisher_code = $1
          AND tp.locale = 'en'
          AND tk.latest_impressions > 0
        GROUP BY tk.keyword, tk.normalized_keyword
        ORDER BY SUM(tk.latest_impressions) DESC, AVG(tk.latest_position) ASC
        LIMIT $4;
        `,
        [prefix, slug || "", String(id || 0), maxQueries],
      );

      for (const row of ownRes.rows) {
        const kwClean = String(row.keyword || "").trim();
        if (
          !kwClean ||
          kwClean.length > 100 ||
          /(?:^|\s)(?:site|inurl|intitle|filetype):/i.test(kwClean)
        ) {
          continue;
        }
        if (!seenNorm.has(row.normalized_keyword)) {
          seenNorm.add(row.normalized_keyword);
          gscQueries.push({
            keyword: row.keyword,
            position: row.position,
            impressions: row.impressions,
            clicks: row.clicks,
          });
        }
      }
    }

    if (discoveryKeyword) {
      const normDisc = String(discoveryKeyword).trim().toLowerCase();
      if (normDisc && !seenNorm.has(normDisc)) {
        seenNorm.add(normDisc);
        gscQueries.unshift({
          keyword: discoveryKeyword,
          position: null,
          impressions: null,
          clicks: 0,
        });
      }
    }

    // If unindexed Priority 2 report has few/no queries yet, pull closely related queries from ranking source page
    if (gscQueries.length < 3 && linkSourceReportId && !isNewPublisher(prefix)) {
      const srcSlugRes = await pool.query(
        `SELECT slug FROM "${prefix}_report" WHERE id = $1 LIMIT 1`,
        [parseInt(linkSourceReportId, 10)],
      );
      const srcSlug = srcSlugRes.rows[0]?.slug;
      if (srcSlug) {
        const srcKwRes = await pool.query(
          `
          SELECT tk.keyword, tk.normalized_keyword, tk.latest_position AS position, tk.latest_impressions AS impressions, tk.latest_clicks AS clicks
          FROM seo_tracked_keyword tk
          JOIN seo_tracked_page tp ON tp.id = tk.page_id
          WHERE tk.publisher_code = $1
            AND tp.slug = $2
            AND tp.locale = 'en'
          ORDER BY tk.latest_impressions DESC
          LIMIT 6;
          `,
          [prefix, srcSlug],
        );
        for (const row of srcKwRes.rows) {
          if (gscQueries.length >= maxQueries) break;
          if (!seenNorm.has(row.normalized_keyword)) {
            seenNorm.add(row.normalized_keyword);
            gscQueries.push({
              keyword: row.keyword,
              position: Number(row.position || 0),
              impressions: Number(row.impressions || 0),
              clicks: Number(row.clicks || 0),
            });
          }
        }
      }
    }
  } catch (err) {
    console.warn(`⚠️ [GSC Context] Failed loading queries for ${prefix}/${id}:`, err.message);
  }

  return { gscQueries: gscQueries.slice(0, maxQueries) };
}

async function queryNewPublisherReports(prefix, limit, targetMode) {
  if (targetMode === "update") {
    const { collected, seenIds } = await queryGscPriorityUpdateReports(
      prefix,
      limit,
      true,
    );
    if (collected.length >= limit) {
      return collected.slice(0, limit);
    }

    const remaining = limit - collected.length;
    const excludeIds = Array.from(seenIds);
    const excludeClause =
      excludeIds.length > 0 ? `AND NOT (r.id::text = ANY($3::text[]))` : "";
    const params =
      excludeIds.length > 0 ? [prefix, remaining, excludeIds] : [prefix, remaining];

    const res = await pool.query(
      `
      WITH EligibleReports AS (
        SELECT
          r.id,
          r.active,
          r."marketKeyword",
          r.slug,
          r."content_key",
          r."categoryId",
          r."publisher_code",
          r."keyword_data_Id",
          r."updatedAt",
          km.search_volume,
          km.tier,
          ${WORD_COUNT_SQL('r."marketKeyword"')} AS word_count,
          ${UPDATE_PRIORITY_CASE_SQL('r."marketKeyword"')} AS priority_rank,
          ROW_NUMBER() OVER (
            PARTITION BY r."categoryId"
            ORDER BY
              ${UPDATE_PRIORITY_CASE_SQL('r."marketKeyword"')} ASC,
              ${WORD_COUNT_SQL('r."marketKeyword"')} DESC,
              km.search_volume DESC,
              r."updatedAt" ASC
          ) AS rn
        FROM "report" r
        JOIN keyword_metrics km ON r."marketKeyword" = km.keyword
        WHERE r."publisher_code" = $1
          AND r.active = true
          AND r."updatedAt" < NOW() - INTERVAL '3 months'
          AND km.search_volume > 0
          ${excludeClause}
      )
      SELECT
        r.id,
        r.active,
        r."marketKeyword",
        r.slug,
        r."content_key",
        r."categoryId",
        r."keyword_data_Id",
        'standard_volume_update'::text AS upgrade_tier,
        ${NEW_PUBLISHER_CROSS_COUNT_SQL}
      FROM EligibleReports r
      ORDER BY r.rn ASC, r.priority_rank ASC, r.word_count DESC, r.search_volume DESC, r."updatedAt" ASC
      LIMIT $2;
      `,
      params,
    );
    return [...collected, ...res.rows];
  }

  // New publish mode for partitioned publisher ("imd", "ira")
  const res = await pool.query(
    `
    WITH PendingReports AS (
      SELECT
        r.id,
        r.active,
        r."marketKeyword",
        r.slug,
        r."content_key",
        r."categoryId",
        r."publisher_code",
        r."keyword_data_Id",
        COALESCE(km.search_volume, 0) AS search_volume,
        COALESCE(km.cpc, 0) AS cpc,
        ${WORD_COUNT_SQL('r."marketKeyword"')} AS word_count,
        ${NEW_PUBLISHER_PRIORITY_CASE_SQL('r."marketKeyword"')} AS priority_rank,
        ROW_NUMBER() OVER (
          PARTITION BY r."categoryId"
          ORDER BY
            ${NEW_PUBLISHER_PRIORITY_CASE_SQL('r."marketKeyword"')} ASC,
            ${WORD_COUNT_SQL('r."marketKeyword"')} DESC,
            COALESCE(km.search_volume, 0) DESC,
            COALESCE(km.cpc, 0) DESC
        ) AS rn
      FROM "report" r
      LEFT JOIN keyword_metrics km ON r."marketKeyword" = km.keyword
      WHERE r."publisher_code" = $1
        AND r.active = false
        AND (km.keyword IS NULL OR km.search_volume > 0)
        AND NOT EXISTS (
          SELECT 1
          FROM seo_report_redirect sr
          WHERE sr.publisher_code = $1
            AND sr.from_report_id = r.id
            AND sr.reason = 'DUPLICATE_CONSOLIDATED'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "report" r2
          WHERE (
            (r."keyword_data_Id" IS NOT NULL AND r2."keyword_data_Id" = r."keyword_data_Id")
            OR r2."marketKeyword" = r."marketKeyword"
          )
          AND r2.publisher_code != r.publisher_code
          AND r2.active = true
          AND r2."publishedAt" >= NOW() - INTERVAL '15 days'
        )
    )
    SELECT
      r.id,
      r.active,
      r."marketKeyword",
      r.slug,
      r."content_key",
      r."categoryId",
      r."keyword_data_Id",
      ${NEW_PUBLISHER_CROSS_COUNT_SQL}
    FROM PendingReports r
    ORDER BY r.rn ASC, r.priority_rank ASC, r.word_count DESC, r.search_volume DESC, r.cpc DESC
    LIMIT $2;
    `,
    [prefix, limit],
  );
  return res.rows;
}

async function queryLegacyPublisherReports(reportTable, limit, targetMode) {
  const publisherPrefix = reportTable.replace(/_report$/, "");

  if (targetMode === "update") {
    const { collected, seenIds } = await queryGscPriorityUpdateReports(
      publisherPrefix,
      limit,
      false,
    );
    if (collected.length >= limit) {
      return collected.slice(0, limit);
    }

    const remaining = limit - collected.length;
    const excludeIds = Array.from(seenIds)
      .map((x) => parseInt(x, 10))
      .filter((n) => !Number.isNaN(n));
    const excludeClause =
      excludeIds.length > 0 ? `AND NOT (r.id = ANY($2::int[]))` : "";
    const params = excludeIds.length > 0 ? [remaining, excludeIds] : [remaining];

    const res = await pool.query(
      `
      WITH EligibleReports AS (
        SELECT
          r.id,
          r.active,
          r."marketKeyword",
          r.slug,
          r."categoryId",
          r."updatedAt",
          km.search_volume,
          ${WORD_COUNT_SQL('r."marketKeyword"')} AS word_count,
          ${UPDATE_PRIORITY_CASE_SQL('r."marketKeyword"')} AS priority_rank,
          ROW_NUMBER() OVER (
            PARTITION BY r."categoryId"
            ORDER BY
              ${UPDATE_PRIORITY_CASE_SQL('r."marketKeyword"')} ASC,
              ${WORD_COUNT_SQL('r."marketKeyword"')} DESC,
              km.search_volume DESC,
              r."updatedAt" ASC
          ) AS rn
        FROM "${reportTable}" r
        JOIN keyword_metrics km ON r."marketKeyword" = km.keyword
        WHERE r.active = true
          AND r."updatedAt" < NOW() - INTERVAL '3 months'
          AND km.search_volume > 0
          ${excludeClause}
      )
      SELECT
        id,
        active,
        "marketKeyword",
        slug,
        "categoryId",
        'standard_volume_update'::text AS upgrade_tier
      FROM EligibleReports
      ORDER BY rn ASC, priority_rank ASC, word_count DESC, search_volume DESC, "updatedAt" ASC
      LIMIT $1;
      `,
      params,
    );
    return [...collected, ...res.rows];
  }

  // New publish mode for legacy publisher: staged index-driven queries so large tables (dim/amr/mra) stay fast
  const crmStages =
    publisherPrefix === "dir"
      ? [
          {
            label: "DIR CRM Priority Keywords (after GSC)",
            fromSql: `
              FROM "keyword_data" kd
              JOIN "${reportTable}" r ON r."marketKeyword" = kd.keyword
              LEFT JOIN keyword_metrics km ON km.keyword = r."marketKeyword"
            `,
            filterSql: `'CRM' = ANY(kd.sources)`,
            driverOrderSql: `COALESCE(km.search_volume, 0) DESC, ${WORD_COUNT_SQL('r."marketKeyword"')} DESC, r.id ASC`,
            rankOrderSql: `search_volume DESC, word_count DESC, id ASC`,
            selectMetricsSql: `COALESCE(km.search_volume, 0) AS search_volume, COALESCE(km.cpc, 0) AS cpc, ${WORD_COUNT_SQL('r."marketKeyword"')} AS word_count`,
          },
        ]
      : [];

  const stages = [
    ...crmStages,
    {
      label: "Tier 1 Long-Tail (>=4 words, vol >= 100)",
      filterSql: `km.search_volume >= 100 AND ${WORD_COUNT_SQL("km.keyword")} >= 4`,
      driverOrderSql: `km.search_volume DESC`,
      rankOrderSql: `word_count DESC, search_volume DESC`,
    },
    {
      label: "Tier 2 B2B Gems Long-Tail (>=4 words, CPC > $2)",
      filterSql: `km.tier = 'Tier 2 (High-Intent B2B Gem)' AND km.search_volume > 0 AND ${WORD_COUNT_SQL("km.keyword")} >= 4`,
      driverOrderSql: `km.cpc DESC, km.search_volume DESC`,
      rankOrderSql: `word_count DESC, cpc DESC, search_volume DESC`,
    },
    {
      label: "Tier 1 Core Volume (<4 words, vol >= 100)",
      filterSql: `km.search_volume >= 100`,
      driverOrderSql: `km.search_volume DESC`,
      rankOrderSql: `word_count DESC, search_volume DESC`,
    },
    {
      label: "Low Volume Long-Tail (>=4 words, vol > 0)",
      filterSql: `km.search_volume > 0 AND ${WORD_COUNT_SQL("km.keyword")} >= 4`,
      driverOrderSql: `km.search_volume DESC`,
      rankOrderSql: `word_count DESC, search_volume DESC`,
    },
    {
      label: "Remaining Volume (> 0)",
      filterSql: `km.search_volume > 0`,
      driverOrderSql: `km.search_volume DESC`,
      rankOrderSql: `word_count DESC, search_volume DESC`,
    },
  ];

  const collected = [];
  const seenIds = new Set();

  for (const stage of stages) {
    const remaining = limit - collected.length;
    if (remaining <= 0) break;

    const excludeIds = Array.from(seenIds);
    const excludeClause = excludeIds.length > 0 ? `AND NOT (r.id = ANY($2::int[]))` : "";
    const params = excludeIds.length > 0 ? [remaining, excludeIds] : [remaining];
    const fromSql =
      stage.fromSql ||
      `
        FROM keyword_metrics km
        JOIN "${reportTable}" r ON r."marketKeyword" = km.keyword
      `;
    const selectMetricsSql =
      stage.selectMetricsSql ||
      `
        km.search_volume,
        km.cpc,
        ${WORD_COUNT_SQL("km.keyword")} AS word_count
      `;

    const res = await pool.query(
      `
      WITH CandidatePool AS (
        SELECT
          r.id,
          r.active,
          r."marketKeyword",
          r.slug,
          r."categoryId",
          ${selectMetricsSql}
        ${fromSql}
        WHERE r.active = false
          AND COALESCE(r."skipEngine", false) = false
          AND NOT EXISTS (
            SELECT 1
            FROM seo_report_redirect sr
            WHERE sr.publisher_code = '${publisherPrefix}'
              AND sr.from_report_id = r.id
              AND sr.reason = 'DUPLICATE_CONSOLIDATED'
          )
          AND ${stage.filterSql}
          ${excludeClause}
        ORDER BY ${stage.driverOrderSql}
        LIMIT 300
      ),
      Ranked AS (
        SELECT
          *,
          ROW_NUMBER() OVER (
            PARTITION BY "categoryId"
            ORDER BY ${stage.rankOrderSql}
          ) AS rn
        FROM CandidatePool
      )
      SELECT
        id,
        active,
        "marketKeyword",
        slug,
        "categoryId"
      FROM Ranked
      ORDER BY rn ASC, ${stage.rankOrderSql}
      LIMIT $1;
      `,
      params,
    );

    for (const row of res.rows) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        collected.push(row);
      }
    }
  }

  return collected;
}

// Simple db call for fetching reports for publishing (new) or refreshing (update)
export async function findInactiveMarketKeywords(
  prefix,
  limit = 1,
  id = null,
  mode = "auto",
) {
  const reportTable = `${prefix}_report`;
  const normalizedMode = ["update", "new"].includes(String(mode || "").toLowerCase())
    ? String(mode).toLowerCase()
    : "new";

  try {
    console.log("Connecting to PostgreSQL...");

    if (id) {
      let result;
      if (isNewPublisher(prefix)) {
        result = await pool.query(
          `
          SELECT 
            r.id, 
            r.active, 
            r."marketKeyword", 
            r.slug, 
            r."content_key", 
            r."categoryId",
            r."keyword_data_Id",
            ${NEW_PUBLISHER_CROSS_COUNT_SQL}
          FROM "report" r
          WHERE r."publisher_code" = $1 AND r.id = $2
          LIMIT 1;
          `,
          [prefix, id],
        );
      } else {
        result = await pool.query(
          `
          SELECT 
            id, 
            active, 
            "marketKeyword", 
            slug,
            "categoryId"
          FROM "${reportTable}"
          WHERE id = $1
          LIMIT 1;
          `,
          [id],
        );
      }

      console.log(
        `Successfully queried ${isNewPublisher(prefix) ? '"report"' : reportTable} by ID=${id}. Found ${result.rowCount} rows.`,
      );
      return result.rows;
    }

    const runQuery = (targetMode) =>
      isNewPublisher(prefix)
        ? queryNewPublisherReports(prefix, limit, targetMode)
        : queryLegacyPublisherReports(reportTable, limit, targetMode);

    let rows = await runQuery(normalizedMode);
    let effectiveMode = normalizedMode;

    // Automatic fallback if requested mode has 0 eligible reports for this publisher
    if (rows.length === 0) {
      const fallbackMode = normalizedMode === "update" ? "new" : "update";
      console.log(
        `ℹ️ [${prefix}] 0 reports eligible in "${normalizedMode}" mode. Falling back to "${fallbackMode}" mode...`,
      );
      rows = await runQuery(fallbackMode);
      effectiveMode = fallbackMode;
    }

    console.log(
      `Successfully queried ${isNewPublisher(prefix) ? '"report"' : reportTable} [mode: ${effectiveMode}]. Found ${rows.length} rows.`,
    );
    console.log(
      "reports",
      rows.map((r) => r?.id),
      "prefix",
      prefix,
    );
    return rows;
  } catch (err) {
    console.error("Error executing query:", err.stack);
    throw err;
  }
}

export function getUnitValue(str) {
  if (!str) return { marketValue: 0, unit: "Million" };

  // Strip currency symbols and common currency ticker abbreviations
  let cleaned = String(str)
    .replace(/[$€£¥]/g, "")
    .replace(/\b(?:USD|EUR|GBP|INR|CAD|AUD)\b/gi, "")
    .trim();

  // Handle shorthand like "450M", "1.2B", "1.2T", "500k"
  const shorthandMatch = cleaned.match(/^([\d.,]+)\s*([mbtk])\b/i);
  if (shorthandMatch) {
    const val = parseFloat(shorthandMatch[1].replace(/,/g, ""));
    const code = shorthandMatch[2].toLowerCase();
    const unitMap = {
      m: "Million",
      b: "Billion",
      t: "Trillion",
      k: "Thousand",
    };
    let marketValue = isNaN(val) ? 0 : val;
    let unit = unitMap[code] || "Million";
    if (marketValue >= 1000 && unit === "Million") {
      marketValue = Number((marketValue / 1000).toFixed(2));
      unit = "Billion";
    }
    return { marketValue, unit };
  }

  // Handle standard "454 Million", "20.97 Billion" or raw numbers "454"
  const match = cleaned.match(/^([\d.,]+)\s*([a-zA-Z]+)?/);
  if (match) {
    let marketValue = parseFloat(match[1].replace(/,/g, ""));
    let unit = (match[2] || "").trim();

    if (isNaN(marketValue)) {
      return { marketValue: 0, unit: "Million" };
    }

    if (!unit) {
      if (marketValue >= 1e9) {
        marketValue = Number((marketValue / 1e9).toFixed(2));
        unit = "Billion";
      } else if (marketValue >= 1e6) {
        marketValue = Number((marketValue / 1e6).toFixed(2));
        unit = "Million";
      } else {
        unit = "Million";
      }
    } else {
      const lower = unit.toLowerCase();
      if (lower.startsWith("trill")) unit = "Trillion";
      else if (lower.startsWith("bill")) unit = "Billion";
      else if (lower.startsWith("mill")) unit = "Million";
      else unit = "Million";
    }

    if (marketValue >= 1000 && unit === "Million") {
      marketValue = Number((marketValue / 1000).toFixed(2));
      unit = "Billion";
    }

    return { marketValue, unit };
  }
  return { marketValue: 0, unit: "Million" };
}

function parseNestedString(input) {
  if (!input || typeof input !== "string") return [];

  // Clean up wrapping quotes or prefixes like "regions: '"
  let cleaned = input.replace(/^(?:regions|segments):\s*['"]?/gi, "").replace(/['"]/g, "").trim();

  // Defensive fallback: If accidentally wrapped in "Global(...)", unwrap it so continents/regions become the parent categories
  const globalWrapMatch = cleaned.match(/^global\s*\(([\s\S]+)\)$/i);
  if (globalWrapMatch) {
    cleaned = globalWrapMatch[1].trim();
  }

  const categories = [];
  let depth = 0;
  let categoryName = "";
  let content = "";

  for (let i = 0; i < cleaned.length; i++) {
    const char = cleaned[i];

    if (char === "(") {
      if (depth === 0) {
        // We found the opening bracket for a category
        categoryName = categoryName.trim().replace(/^,\s*/, "");
      } else {
        // Inner parenthesis (e.g., "(STS)" or "(IMDG)")
        content += char;
      }
      depth++;
    } else if (char === ")") {
      depth--;
      if (depth === 0) {
        // We reached the matching closing bracket for the category
        const subItems = splitSubItems(content).map((item) => ({
          name: item.trim(),
        }));

        if (categoryName) {
          // Remove "By " (case-insensitive) from the start of the category name
          const formattedCategoryName = categoryName
            .trim()
            .replace(/^by\s+/i, "");

          categories.push({
            name: formattedCategoryName,
            sub_items: subItems,
          });
        }

        categoryName = "";
        content = "";
      } else {
        content += char;
      }
    } else {
      if (depth === 0) {
        categoryName += char;
      } else {
        content += char;
      }
    }
  }

  return categories;
}

// Split items on commas, ignoring commas inside nested parentheses
function splitSubItems(str) {
  const items = [];
  let depth = 0;
  let current = "";

  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === "(") depth++;
    if (char === ")") depth--;

    if (char === "," && depth === 0) {
      if (current.trim()) items.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  if (current.trim()) items.push(current.trim());
  return items;
}

export function formatParentSegmentsOrRegions(input) {
  if (!input) return [];

  const items = Array.isArray(input) ? input : [input];
  const result = [];

  for (const item of items) {
    if (typeof item !== "string") continue;

    // Clean up wrapping quotes, prefixes like "regions: '" or brackets
    const cleaned = item
      .replace(/^(?:regions|segments):\s*['"]?/gi, "")
      .replace(/^\[|\]$/g, "")
      .replace(/^['"]|['"]$/g, "")
      .trim();

    if (!cleaned) continue;

    let depth = 0;
    let current = "";

    for (let i = 0; i < cleaned.length; i++) {
      const char = cleaned[i];
      if (char === "(") depth++;
      if (char === ")") {
        if (depth > 0) depth--;
      }

      if (char === "," && depth === 0) {
        const trimmed = current.trim().replace(/^['"]|['"]$/g, "");
        if (trimmed) result.push(trimmed);
        current = "";
      } else {
        current += char;
      }
    }

    const finalTrimmed = current.trim().replace(/^['"]|['"]$/g, "");
    if (finalTrimmed) {
      result.push(finalTrimmed);
    }
  }

  return result;
}

export const flattenSegmentsOrRegions = formatParentSegmentsOrRegions;

export async function updatePartitionedReport(summaryLog) {
  const {
    id,
    prefix,
    active,
    meta_title,
    meta_description,
    cagr,
    marketSize,
    baseYear,
    baseyear,
    volumeUnit,
    segments,
    companies,
    regions,
    content_key,
    price,
    noOfPages,
    noOfpages,
    image_r2_key,
  } = summaryLog;

  const { marketValue, unit } = getUnitValue(marketSize);

  const marketValueJson = {
    cagr: String(cagr || ""),
    marketsize: String(marketValue || ""),
    valueUnit: unit || "Million",
    volumeUnit: volumeUnit || "",
  };

  const priceJson = price || DEFAULT_REPORT_PRICE;

  const calculatedPages =
    noOfPages || noOfpages || parseInt(getNoOfPages(), 10);
  const calculatedBaseYear = parseInt(baseYear || baseyear, 10) || 2025;
  const finalContentKey = content_key || `rd-content/${prefix}/en/${id}.json`;

  const imagesJson = Array.isArray(summaryLog.images)
    ? summaryLog.images
    : image_r2_key
      ? [
          {
            type: "primary",
            url: image_r2_key,
          },
        ]
      : null;

  const segmentsArray = formatParentSegmentsOrRegions(segments);
  const regionsArray = formatParentSegmentsOrRegions(regions);
  const companiesArray = Array.isArray(companies)
    ? companies.map((c) => String(c).trim()).filter(Boolean)
    : typeof companies === "string"
      ? companies
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const queryText = `
      UPDATE "report"
      SET active = true,
          "updatedAt" = NOW(),
          "publishedAt" = COALESCE("publishedAt", NOW()),
          "metaTitle" = $1,
          "metaDescription" = $2,
          "marketValue" = $3::jsonb,
          "baseYear" = $4,
          price = $5::jsonb,
          "noOfPages" = $6,
          content_key = $7,
          segments = $8::text[],
          regions = $9::text[],
          companies = $10::text[],
          images = COALESCE($11::jsonb, images)
      WHERE publisher_code = $12 AND id = $13
    `;

    const values = [
      meta_title || "",
      meta_description || "",
      JSON.stringify(marketValueJson),
      calculatedBaseYear,
      JSON.stringify(priceJson),
      calculatedPages,
      finalContentKey,
      segmentsArray,
      regionsArray,
      companiesArray,
      imagesJson ? JSON.stringify(imagesJson) : null,
      prefix,
      id,
    ];

    await client.query(queryText, values);
    await client.query("COMMIT");
    console.log(
      `✅ Database successfully updated for report ID: ${id} (publisher: ${prefix}) in "report" table`,
    );
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("❌ SQL Transaction failed for partitioned report: ", e);
    throw e;
  } finally {
    client.release();
  }

  await purgeCache(id, prefix);
  console.log("\n💡 === Generated Report AI Output ===");
}

export async function updateReport(summaryLog) {
  if (isNewPublisher(summaryLog.prefix)) {
    return await updatePartitionedReport(summaryLog);
  }
  const {
    id,
    prefix,
    active,
    meta_title,
    meta_description,
    region,
    cagr,
    marketSize,
    baseYear,
    volumeUnit,
    trends,
    restraints,
    drivers,
    challenges,
    segments,
    companies,
    developments,
    faq,
    regions,
    rd_r2_key,
    rm_r2_key,
    image_r2_key,
    regional_market_share,
  } = summaryLog;
  const tables = {
    report: `${prefix}_report`,
    analysis: `${prefix}_marketAnalysis`,
    marketReport: `${prefix}_marketReport`,
    rd: `${prefix}_rd`,
  };

  const { marketValue, unit } = getUnitValue(marketSize);

  const marketData = {
    cagr: String(cagr),
    marketSize: String(marketValue),
    baseYear: String(baseYear),
    volumeUnit,
    valueUnit: unit,
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const priceJson = summaryLog.price || DEFAULT_REPORT_PRICE;
    const calculatedPages = String(
      summaryLog.noOfPages || summaryLog.noOfpages || getNoOfPages(),
    );

    const upgradeMetaJson = JSON.stringify({
      last_gsc_upgrade: new Date().toISOString(),
      upgrade_tier: summaryLog.upgrade_tier || "standard_update",
      gsc_query_count: Number(summaryLog.gsc_query_count || 0),
    });

    let reportQuery = `
            UPDATE "${tables.report}"
            SET active = true, 
                "updatedAt" = NOW(), 
                region = $1, 
                "marketData" = $2::jsonb, 
                baseyear = $3, 
                seoengine = $4, 
                title = $5, 
                aicharts = true, 
                aird = true, 
                summery = $6, 
                faq = $7::jsonb, 
                method_r2key = $8, 
                "method_updatedAt" = NOW(),
                price = $9::jsonb,
                "noOfPages" = COALESCE("noOfPages", $10),
                rd_update_metadata = (COALESCE(rd_update_metadata, '{}'::jsonb) - 'needs_priority_refresh') || $11::jsonb
        `;

    const reportValues = [
      region,
      JSON.stringify(marketData),
      baseYear,
      active ? true : false,
      meta_title,
      meta_description || "",
      JSON.stringify(faq),
      rm_r2_key,
      JSON.stringify(priceJson),
      calculatedPages,
      upgradeMetaJson,
    ];

    if (image_r2_key) {
      reportQuery += `, images = $${reportValues.length + 1}::jsonb`;
      reportValues.push(
        JSON.stringify([
          {
            type: "primary",
            url: image_r2_key,
          },
        ]),
      );
    }

    if (!active) {
      reportQuery += `, "publishedAt" = NOW()`;
    }

    reportQuery += ` WHERE id = $${reportValues.length + 1}`;
    reportValues.push(id);

    await client.query(reportQuery, reportValues);

    const chart = buildMarketSizeInMillions({
      cagr: cagr,
      current_size: marketValue,
      current_year: baseYear,
      current_unit: unit || "million",
      market_size_series:
        summaryLog.market_size_series ||
        summaryLog.data?.market_size_series,
    });

    const chartData = {
      market_size: chart,
    };

    // Conditionally include regional_market_share if available
    if (
      regional_market_share &&
      typeof regional_market_share === "object" &&
      !Array.isArray(regional_market_share)
    ) {
      const entries = Object.entries(regional_market_share);
      if (entries.length > 0) {
        const sum = entries.reduce(
          (acc, [, v]) => acc + (parseFloat(v) || 0),
          0,
        );
        const cleaned = {};
        for (const [rName, rVal] of entries) {
          const num = parseFloat(rVal) || 0;
          cleaned[rName] =
            sum > 1.5
              ? Math.round((num / sum) * 100) / 100
              : Math.round(num * 100) / 100;
        }
        chartData.regional_market_share = cleaned;
      }
    }

    await client.query(
      `
            INSERT INTO "${tables.rd}" ("reportId", "r2Key", "chart", "updatedAt") 
            VALUES ($1, $2, $3, NOW()) 
            ON CONFLICT ("reportId") 
            DO UPDATE SET 
                "r2Key" = EXCLUDED."r2Key",
                "chart" = EXCLUDED."chart",
                "updatedAt" = EXCLUDED."updatedAt"
            `,
      [id, rd_r2_key, JSON.stringify(chartData)],
    );

    const parsedSegments = Array.isArray(segments)
      ? segments
      : parseNestedString(segments);
    const parsedRegions = Array.isArray(regions)
      ? regions
      : parseNestedString(regions);
    const flattenedSegments = flattenSegmentsOrRegions(segments);
    const flattenedRegions = flattenSegmentsOrRegions(regions);

    await client.query(
      `
      INSERT INTO "${tables.analysis}" (
        "reportId",
        companies,
        segments,
        developments,
        "regionData",
        segments_json,
        "regionData_json",
        "createdAt",
        "updatedAt"
      )
      VALUES ($1, $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb, $7::jsonb, NOW(), NOW())
      ON CONFLICT ("reportId") 
      DO UPDATE SET 
        companies = EXCLUDED.companies,
        segments = CASE WHEN array_length(EXCLUDED.segments, 1) > 0 THEN EXCLUDED.segments ELSE "${tables.analysis}".segments END,
        developments = EXCLUDED.developments,
        "regionData" = CASE WHEN array_length(EXCLUDED."regionData", 1) > 0 THEN EXCLUDED."regionData" ELSE "${tables.analysis}"."regionData" END,
        segments_json = EXCLUDED.segments_json,
        "regionData_json" = EXCLUDED."regionData_json",
        "updatedAt" = NOW()
      `,
      [
        id,
        companies || [],
        flattenedSegments || [],
        developments || [],
        flattenedRegions || [],
        JSON.stringify(parsedSegments),
        JSON.stringify(parsedRegions),
      ],
    );

    const formatCommaList = (val) => {
      if (!val) return "";
      if (Array.isArray(val)) {
        return val.map((s) => String(s).trim()).filter(Boolean).join(", ");
      }
      return String(val).trim();
    };

    await client.query(
      `
      INSERT INTO "${tables.marketReport}" (
        "reportId",
        drivers,
        trends,
        restrains,
        "createdAt",
        "updatedAt"
      )
      VALUES ($1, $2, $3, $4, NOW(), NOW())
      ON CONFLICT ("reportId") 
      DO UPDATE SET 
        drivers = EXCLUDED.drivers,
        trends = EXCLUDED.trends,
        restrains = EXCLUDED.restrains,
        "updatedAt" = NOW()
      `,
      [
        id,
        formatCommaList(drivers),
        formatCommaList(trends),
        formatCommaList(restraints || summaryLog.restrains),
      ],
    );

    await client.query("COMMIT");
    console.log(`✅ Database successfully updated for report ID: ${id}`);
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("❌ SQL Transaction failed: ", e);
    throw e;
  } finally {
    client.release();
  }
  // console.dir(summaryLog, { depth: null, colors: true });
  await purgeCache(id, prefix);
  console.log("\n💡 === Generated Report AI Output ===");
}

export async function purgePartitionedCache(id, prefix) {
  try {
    const repRes = await pool.query(
      `SELECT slug FROM "report" WHERE publisher_code = $1 AND id = $2;`,
      [prefix, id],
    );
    if (!repRes.rows[0]) {
      console.warn(
        `⚠️ Report record missing in "report" table for id ${id}, prefix ${prefix}`,
      );
      return null;
    }
    const { slug } = repRes.rows[0];

    const pubRes = await pool.query(
      `SELECT domain FROM publisher WHERE code = $1;`,
      [prefix],
    );
    const domainRaw = pubRes.rows[0]?.domain || "insightmarketdata.com";
    let domain = domainRaw.trim().replace(/\/+$/, "");
    if (!domain.startsWith("http://") && !domain.startsWith("https://")) {
      domain = `https://${domain}`;
    }

    console.log(
      `🧹 Purging cache for partitioned [${prefix}] ID: ${id} | ${domain}/reports/${slug}`,
    );
    console.log(`   ✅ Cache check completed for [${prefix}] ID: ${id}`);
  } catch (err) {
    console.error(
      `   ❌ Failed to purge cache for partitioned report:`,
      err.message || err,
    );
  }
}

export async function purgeCache(id, prefix) {
  if (isNewPublisher(prefix)) {
    return await purgePartitionedCache(id, prefix);
  }
  const reportTable = `${prefix}_report`;
  const result = await pool.query(
    `
            SELECT domain, config 
            FROM publishers
            WHERE prefix = $1;
        `,
    [prefix],
  );

  const reports = await pool.query(
    `
            SELECT slug 
            FROM "${reportTable}"
            WHERE id = $1;
        `,
    [id],
  );

  if (!result.rows[0] || !reports.rows[0]) {
    console.warn(
      `⚠️ Publisher or Report record missing for id ${id}, prefix ${prefix}`,
    );
    return null;
  }

  const publisher = result.rows[0];
  const { slug } = reports.rows[0];
  let domain = (publisher.domain || "").trim().replace(/\/+$/, "");
  if (!domain.startsWith("http://") && !domain.startsWith("https://")) {
    domain = `https://${domain.replace(/^https?\/\//, "")}`;
  }
  const zoneId = publisher.config?.cloudFlare?.zoneId;
  const dimZoneId = "4d1258a9e0d0c08269aadde1978f31a1";

  console.log(
    `🧹 Purging cache for [${prefix}] ID: ${id} | ${domain}/reports/${slug}`,
  );

  // =========================================================================
  // 1. CLOUDFLARE PAGE CACHING RULE PURGE — 5 canonical URLs only
  // =========================================================================
  const wwwDomain = domain.includes("www.")
    ? domain
    : domain.replace("https://", "https://www.");
  const basePath = `${wwwDomain}/reports/${slug}`;
  const pageUrlList = [
    basePath,
    `${basePath}?tab=segments`,
    `${basePath}?tab=toc`,
    `${basePath}?tab=faq`,
    `${basePath}?tab=methodology`,
  ];
  // =========================================================================
  // 2. RD CONTENT FROM CLOUDFLARE WORKER
  // =========================================================================
  const rdBaseUrl =
    process.env.R2_RD_URL || "https://rd.datainsightsmarket.com";
  const rd_worker_url = `${rdBaseUrl}/rd/${prefix}/en/${id}.html?key=${process.env.R2_RD_AUTH_KEY}`;
  const rd_clean_url = `${rdBaseUrl}/rd/${prefix}/en/${id}.html`;

  try {
    const workerRes = await axios.delete(rd_worker_url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      timeout: 10000,
    });
    console.log(
      `   ✅ [2/3] RD Worker DELETE Result:`,
      workerRes.status,
      workerRes.data,
    );
  } catch (err) {
    console.error(
      `   ❌ [2/3] RD Worker DELETE Failed:`,
      err.response?.status,
      err.response?.data || err.message,
    );
  }

  // =========================================================================
  // 3. RM CONTENT FROM R2 & RD CDN PURGE
  // =========================================================================
  const rmBaseUrl =
    process.env.R2_RM_URL || "https://rm.datainsightsmarket.com";
  const rm_r2_url = `${rmBaseUrl}/methodology/${prefix}/en/${id}.json`;

  try {
    const r2PurgeRes = await axios.post(
      `https://api.cloudflare.com/client/v4/zones/${dimZoneId}/purge_cache`,
      {
        files: [rd_clean_url, rm_r2_url],
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    );
    console.log(
      `   ✅ [3/3] RM & RD R2 CDN Cache Purge:`,
      r2PurgeRes.data.success ? "SUCCESS" : r2PurgeRes.data,
    );
  } catch (err) {
    console.error(
      `   ❌ [3/3] RM & RD R2 CDN Cache Purge Failed:`,
      err.response?.status,
      err.response?.data || err.message,
    );
  }
  try {
    const pagePurgeRes = await axios.post(
      `https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`,
      { files: pageUrlList },
      {
        headers: {
          Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
      },
    );
    console.log(
      `   ✅ [1/3] Page Cache Purge (${pageUrlList.length} URLs):`,
      pagePurgeRes.data.success ? "SUCCESS" : pagePurgeRes.data,
    );
  } catch (err) {
    console.error(
      `   ❌ [1/3] Page Cache Purge Failed:`,
      err.response?.status,
      err.response?.data || err.message,
    );
  }

  return { domain, zoneId };
}

function mergeSimilarIds(existingIds, idsToPrepend, selfId, maxLinks = 10) {
  const selfStr = String(selfId);
  const seen = new Set();
  const merged = [];

  for (const raw of [...(idsToPrepend || []), ...(existingIds || [])]) {
    if (raw === null || raw === undefined) continue;
    const str = String(raw).trim();
    if (!str || str === selfStr || seen.has(str)) continue;
    seen.add(str);
    merged.push(str);
    if (merged.length >= maxLinks) break;
  }

  return merged;
}

/**
 * Bidirectionally cross-link Report A (newly published from GSC) and Report B (source_report_id)
 * plus up to 3 active sibling reports spawned from the same Report B, capped at maxLinks (8-10).
 */
export async function linkSimilarReports({
  publisherCode,
  newReportId,
  sourceReportId,
  maxLinks = 10,
}) {
  if (!publisherCode || !newReportId || !sourceReportId) {
    return { linked: false, reason: "missing_ids" };
  }
  if (String(newReportId) === String(sourceReportId)) {
    return { linked: false, reason: "self_link_skipped" };
  }

  const isNew = isNewPublisher(publisherCode);
  const arrayCast = isNew ? "bigint[]" : "int[]";
  const formatParam = (ids) => (isNew ? ids.map(String) : ids.map((x) => parseInt(x, 10)));

  try {
    // 1. Verify sourceReportId (Report B) is active and load its current similar_reports
    const sourceRes = isNew
      ? await pool.query(
          `SELECT id, similar_reports FROM "report" WHERE publisher_code = $1 AND id = $2 AND active = true LIMIT 1`,
          [publisherCode, String(sourceReportId)],
        )
      : await pool.query(
          `SELECT id, similar_reports FROM "${publisherCode}_report" WHERE id = $1 AND active = true LIMIT 1`,
          [parseInt(sourceReportId, 10)],
        );

    if (sourceRes.rows.length === 0) {
      console.log(
        `ℹ️ [Cross-Link] Source report ${sourceReportId} not found or inactive for ${publisherCode}. Skipping.`,
      );
      return { linked: false, reason: "source_inactive_or_missing" };
    }

    // 2. Load current similar_reports of Report A (newReportId)
    const targetRes = isNew
      ? await pool.query(
          `SELECT id, similar_reports FROM "report" WHERE publisher_code = $1 AND id = $2 AND active = true LIMIT 1`,
          [publisherCode, String(newReportId)],
        )
      : await pool.query(
          `SELECT id, similar_reports FROM "${publisherCode}_report" WHERE id = $1 AND active = true LIMIT 1`,
          [parseInt(newReportId, 10)],
        );

    if (targetRes.rows.length === 0) {
      return { linked: false, reason: "target_inactive_or_missing" };
    }

    // 3. Find up to 3 active sibling reports previously discovered on the same Report B
    const siblingRes = await pool.query(
      `
      SELECT published_report_id
      FROM "GSCKeywords"
      WHERE publisher_code = $1
        AND source_report_id = $2
        AND status = 'approved'
        AND published_report_id IS NOT NULL
        AND published_report_id != $3
      ORDER BY COALESCE(impressions, 0) DESC, id DESC
      LIMIT 3
      `,
      [publisherCode, String(sourceReportId), String(newReportId)],
    );
    const siblingIds = siblingRes.rows.map((r) => String(r.published_report_id));

    // Verify siblings are still active
    let activeSiblingRows = [];
    if (siblingIds.length > 0) {
      const sibQuery = isNew
        ? await pool.query(
            `SELECT id, similar_reports FROM "report" WHERE publisher_code = $1 AND id = ANY($2::bigint[]) AND active = true`,
            [publisherCode, siblingIds],
          )
        : await pool.query(
            `SELECT id, similar_reports FROM "${publisherCode}_report" WHERE id = ANY($1::int[]) AND active = true`,
            [siblingIds.map((x) => parseInt(x, 10))],
          );
      activeSiblingRows = sibQuery.rows;
    }

    const activeSiblingIds = activeSiblingRows.map((r) => String(r.id));

    // 4. Update Report A: link to Report B + siblings
    const mergedForA = mergeSimilarIds(
      targetRes.rows[0].similar_reports,
      [String(sourceReportId), ...activeSiblingIds],
      newReportId,
      maxLinks,
    );

    // 5. Update Report B: link to Report A
    const mergedForB = mergeSimilarIds(
      sourceRes.rows[0].similar_reports,
      [String(newReportId)],
      sourceReportId,
      maxLinks,
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      if (isNew) {
        await client.query(
          `UPDATE "report" SET similar_reports = $1::${arrayCast} WHERE publisher_code = $2 AND id = $3`,
          [formatParam(mergedForA), publisherCode, String(newReportId)],
        );
        await client.query(
          `UPDATE "report" SET similar_reports = $1::${arrayCast} WHERE publisher_code = $2 AND id = $3`,
          [formatParam(mergedForB), publisherCode, String(sourceReportId)],
        );
      } else {
        await client.query(
          `UPDATE "${publisherCode}_report" SET similar_reports = $1::${arrayCast} WHERE id = $2`,
          [formatParam(mergedForA), parseInt(newReportId, 10)],
        );
        await client.query(
          `UPDATE "${publisherCode}_report" SET similar_reports = $1::${arrayCast} WHERE id = $2`,
          [formatParam(mergedForB), parseInt(sourceReportId, 10)],
        );
      }

      // Cross-link siblings back to Report A as well
      for (const sibRow of activeSiblingRows) {
        const mergedForSib = mergeSimilarIds(
          sibRow.similar_reports,
          [String(newReportId)],
          sibRow.id,
          maxLinks,
        );
        if (isNew) {
          await client.query(
            `UPDATE "report" SET similar_reports = $1::${arrayCast} WHERE publisher_code = $2 AND id = $3`,
            [formatParam(mergedForSib), publisherCode, String(sibRow.id)],
          );
        } else {
          await client.query(
            `UPDATE "${publisherCode}_report" SET similar_reports = $1::${arrayCast} WHERE id = $2`,
            [formatParam(mergedForSib), parseInt(sibRow.id, 10)],
          );
        }
      }

      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    console.log(
      `🔗 [Cross-Link] [${publisherCode}] Report ${newReportId} ↔ Source ${sourceReportId}${activeSiblingIds.length ? ` (+${activeSiblingIds.length} sibling(s))` : ""} linked via similar_reports (cap ${maxLinks}).`,
    );

    // Purge source report page cache so Googlebot sees the new link immediately
    await purgeCache(isNew ? String(sourceReportId) : parseInt(sourceReportId, 10), publisherCode).catch(() => {});

    return {
      linked: true,
      reportA: String(newReportId),
      reportB: String(sourceReportId),
      siblingsLinked: activeSiblingIds,
    };
  } catch (err) {
    console.error(
      `⚠️ [Cross-Link] Failed linking ${newReportId} <-> ${sourceReportId} (${publisherCode}):`,
      err.message,
    );
    return { linked: false, reason: err.message };
  }
}

export function buildMarketSizeInMillions(historicalData) {
  const today = new Date();
  const currentYear = today.getFullYear();

  let {
    cagr,
    current_size,
    current_year: baseYear,
    current_unit = "million", // Default to million if empty
    market_size_series,
  } = historicalData || {};

  // 1. If market_size_series is provided as an array with valid items, use it
  if (Array.isArray(market_size_series) && market_size_series.length > 0) {
    const seriesResult = {};
    for (const item of market_size_series) {
      const year = parseInt(item.year || item.Year, 10);
      if (!isNaN(year)) {
        const { marketValue, unit } = getUnitValue(
          item.value || item.size || item.val,
        );
        if (marketValue > 0) {
          let valInMillions = marketValue;
          if (unit.toLowerCase() === "billion") valInMillions *= 1000;
          if (unit.toLowerCase() === "trillion") valInMillions *= 1000000;
          seriesResult[year] = Math.round(valInMillions);
        }
      }
    }
    if (Object.keys(seriesResult).length >= 2) {
      return seriesResult;
    }
  }

  // 2. Otherwise compute from current_size and cagr
  const cleanSize = parseFloat(String(current_size).replace(/,/g, ""));
  const cleanCagr = parseFloat(String(cagr).replace(/[%,\s]/g, ""));
  let cleanBaseYear = parseInt(String(baseYear), 10);
  if (isNaN(cleanBaseYear)) {
    cleanBaseYear = currentYear - 1;
  }

  // Safety check: if conversion failed or size is zero/negative, return empty to prevent all-0 chart JSON
  if (isNaN(cleanSize) || cleanSize <= 0) return {};

  const rate = (cleanCagr || 0) / 100;

  // 3. NORMALIZE UNITS
  let baseSizeInMillions = cleanSize;
  const unit = String(current_unit || "")
    .toLowerCase()
    .trim();

  if (unit === "billion") baseSizeInMillions = cleanSize * 1000;
  if (unit === "trillion") baseSizeInMillions = cleanSize * 1000000;

  const yearsPassed = currentYear - cleanBaseYear;

  // Calculate current year value
  const currentSizeInMillions =
    baseSizeInMillions * Math.pow(1 + rate, yearsPassed);

  const result = {};

  // Previous Year
  result[currentYear - 1] = Math.round(currentSizeInMillions / (1 + rate));
  // Current Year
  result[currentYear] = Math.round(currentSizeInMillions);

  // Future 5 Years
  for (let i = 1; i <= 5; i++) {
    const year = currentYear + i;
    result[year] = Math.round(currentSizeInMillions * Math.pow(1 + rate, i));
  }

  return result;
}
