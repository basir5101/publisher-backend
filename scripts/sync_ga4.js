import dotenv from "dotenv";
import fs from "fs";
import { google } from "googleapis";
import path from "path";
import { fileURLToPath } from "url";
import { getGa4PropertyId, PUBLISHER_SITES } from "./constants.js";
import pool from "./db.js";
import { parseReportPage } from "./gap_finder.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const DEFAULT_WINDOWS = [7, 28];
const GA4_ROW_LIMIT = 100000;
const UPSERT_CHUNK_SIZE = 2000;

function resolveProjectFile(envVal, defaultName) {
  if (envVal) {
    const resolved = path.resolve(envVal);
    if (fs.existsSync(resolved)) return resolved;
  }
  const cwdPath = path.resolve(defaultName);
  if (fs.existsSync(cwdPath)) return cwdPath;
  return path.resolve(__dirname, "..", defaultName);
}

async function getGa4Client() {
  const credentialsPath = resolveProjectFile(
    process.env.GSC_CLIENT_SECRET_FILE,
    "credentials.json",
  );
  const tokenPath = resolveProjectFile(
    process.env.GA4_TOKEN_FILE,
    "ga4_token.json",
  );

  if (!fs.existsSync(tokenPath)) {
    throw new Error(
      `GA4 token not found at ${tokenPath}. Run "node scripts/test_ga4_dir.js" first to authorize analytics.readonly.`,
    );
  }

  const credentials = JSON.parse(fs.readFileSync(credentialsPath, "utf8"));
  const { client_secret, client_id } =
    credentials.installed || credentials.web || {};
  if (!client_secret || !client_id) {
    throw new Error(`Invalid credentials JSON at ${credentialsPath}`);
  }

  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret);
  const token = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
  oAuth2Client.setCredentials(token);
  await oAuth2Client.getAccessToken();

  return google.analyticsdata({ version: "v1beta", auth: oAuth2Client });
}

function getYesterdayUTC() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split("T")[0];
}

async function runPaginatedGa4Report(analyticsdata, propertyId, requestBody) {
  const property = `properties/${propertyId}`;
  const allRows = [];
  let offset = 0;

  while (true) {
    const res = await analyticsdata.properties.runReport({
      property,
      requestBody: {
        ...requestBody,
        limit: GA4_ROW_LIMIT,
        offset,
      },
    });

    const dims = (res.data.dimensionHeaders || []).map((h) => h.name);
    const mets = (res.data.metricHeaders || []).map((h) => h.name);
    const batch = (res.data.rows || []).map((row) => {
      const item = {};
      dims.forEach((d, i) => {
        item[d] = row.dimensionValues?.[i]?.value ?? "";
      });
      mets.forEach((m, i) => {
        item[m] = Number(row.metricValues?.[i]?.value ?? 0);
      });
      return item;
    });

    allRows.push(...batch);
    if (batch.length < GA4_ROW_LIMIT) break;
    offset += GA4_ROW_LIMIT;
  }

  return allRows;
}

/**
 * Normalize GA4 page paths like `/report/<slug>/sample-report/thank-you`
 * or `/<locale>/reports/<slug>` back to canonical `/reports/<slug>` form.
 */
function normalizeGa4ReportPath(domain, pagePath) {
  const cleanPath = String(pagePath || "").split("?")[0].trim();
  if (!cleanPath) return null;

  const parsed = parseReportPage(`https://${domain}${cleanPath}`);
  if (parsed) return parsed.canonicalPath;

  const thankYouMatch = cleanPath.match(
    /^\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?reports?\/([^/]+)\/(?:sample-report\/)?thank-you\/?$/i,
  );
  if (thankYouMatch) {
    const localePrefix = thankYouMatch[1]
      ? `/${thankYouMatch[1].toLowerCase()}`
      : "";
    return `${localePrefix}/reports/${thankYouMatch[2]}`;
  }

  return null;
}

function buildCanonicalFromSlug(slug, pagePath = "") {
  const cleanSlug = String(slug || "").trim();
  if (!cleanSlug || cleanSlug === "(none)" || cleanSlug === "(not set)") {
    return null;
  }
  const localeMatch = String(pagePath || "").match(
    /^\/([a-z]{2}(?:-[a-z]{2})?)(?:\/|$)/i,
  );
  const localePrefix = localeMatch
    ? `/${localeMatch[1].toLowerCase()}`
    : "";
  return `${localePrefix}/reports/${cleanSlug}`;
}

function ensurePageAgg(map, canonicalPath) {
  let entry = map.get(canonicalPath);
  if (!entry) {
    entry = {
      canonicalPath,
      views: 0,
      sessions: 0,
      activeUsers: 0,
      organicSessions: 0,
      organicEngaged: 0,
      organicDurationWeightedSum: 0,
      leads: 0,
      purchases: 0,
    };
    map.set(canonicalPath, entry);
  }
  return entry;
}

async function fetchPublisherGa4Metrics(analyticsdata, pub, windowDays) {
  const propertyId = getGa4PropertyId(pub);
  const startDate = `${Math.max(1, windowDays)}daysAgo`;
  const endDate = "yesterday";

  const pageFilter = {
    filter: {
      fieldName: "pagePath",
      stringFilter: { matchType: "CONTAINS", value: "/reports/" },
    },
  };

  // 1. All-channel views & sessions for `/reports/`
  const allChannelRows = await runPaginatedGa4Report(analyticsdata, propertyId, {
    dateRanges: [{ startDate, endDate }],
    dimensions: [{ name: "pagePath" }],
    dimensionFilter: pageFilter,
    metrics: [
      { name: "screenPageViews" },
      { name: "sessions" },
      { name: "activeUsers" },
    ],
  });

  // 2. Organic Search quality metrics (filters out noisy Direct bot spikes)
  const organicRows = await runPaginatedGa4Report(analyticsdata, propertyId, {
    dateRanges: [{ startDate, endDate }],
    dimensions: [{ name: "pagePath" }],
    dimensionFilter: {
      andGroup: {
        expressions: [
          pageFilter,
          {
            filter: {
              fieldName: "sessionDefaultChannelGroup",
              stringFilter: { matchType: "EXACT", value: "Organic Search" },
            },
          },
        ],
      },
    },
    metrics: [
      { name: "sessions" },
      { name: "engagedSessions" },
      { name: "averageSessionDuration" },
    ],
  });

  // 3. Lead & purchase attribution (custom events if custom dimension exists, plus /thank-you paths)
  let eventRows = [];
  try {
    eventRows = await runPaginatedGa4Report(analyticsdata, propertyId, {
      dateRanges: [{ startDate, endDate }],
      dimensions: [
        { name: "eventName" },
        { name: "customEvent:report_slug" },
        { name: "pagePath" },
      ],
      dimensionFilter: {
        filter: {
          fieldName: "eventName",
          inListFilter: { values: ["generate_lead", "purchase"] },
        },
      },
      metrics: [{ name: "eventCount" }],
    });
  } catch {
    // Fallback before `report_slug` custom dimension is registered in GA4 Admin
    eventRows = await runPaginatedGa4Report(analyticsdata, propertyId, {
      dateRanges: [{ startDate, endDate }],
      dimensions: [{ name: "eventName" }, { name: "pagePath" }],
      dimensionFilter: {
        filter: {
          fieldName: "eventName",
          inListFilter: { values: ["generate_lead", "purchase"] },
        },
      },
      metrics: [{ name: "eventCount" }],
    });
  }

  const thankYouRows = await runPaginatedGa4Report(analyticsdata, propertyId, {
    dateRanges: [{ startDate, endDate }],
    dimensions: [{ name: "pagePath" }],
    dimensionFilter: {
      filter: {
        fieldName: "pagePath",
        stringFilter: { matchType: "CONTAINS", value: "thank-you" },
      },
    },
    metrics: [{ name: "sessions" }],
  });

  const aggMap = new Map();

  for (const row of allChannelRows) {
    const canonicalPath = normalizeGa4ReportPath(pub.domain, row.pagePath);
    if (!canonicalPath) continue;
    const agg = ensurePageAgg(aggMap, canonicalPath);
    agg.views += Math.round(row.screenPageViews || 0);
    agg.sessions += Math.round(row.sessions || 0);
    agg.activeUsers += Math.round(row.activeUsers || 0);
  }

  for (const row of organicRows) {
    const canonicalPath = normalizeGa4ReportPath(pub.domain, row.pagePath);
    if (!canonicalPath) continue;
    const agg = ensurePageAgg(aggMap, canonicalPath);
    const orgSess = Math.round(row.sessions || 0);
    agg.organicSessions += orgSess;
    agg.organicEngaged += Math.round(row.engagedSessions || 0);
    agg.organicDurationWeightedSum += (row.averageSessionDuration || 0) * orgSess;
  }

  // Track which canonical paths received explicit GA4 event conversions to avoid double-counting
  const eventAttributedPaths = new Set();
  for (const row of eventRows) {
    const canonicalPath =
      buildCanonicalFromSlug(row["customEvent:report_slug"], row.pagePath) ||
      normalizeGa4ReportPath(pub.domain, row.pagePath);
    if (!canonicalPath) continue;
    const count = Math.round(row.eventCount || 0);
    if (count <= 0) continue;
    const agg = ensurePageAgg(aggMap, canonicalPath);
    if (row.eventName === "purchase") {
      agg.purchases += count;
    } else {
      agg.leads += count;
    }
    eventAttributedPaths.add(canonicalPath);
  }

  for (const row of thankYouRows) {
    const canonicalPath = normalizeGa4ReportPath(pub.domain, row.pagePath);
    if (!canonicalPath || eventAttributedPaths.has(canonicalPath)) continue;
    const count = Math.round(row.sessions || 0);
    if (count <= 0) continue;
    const agg = ensurePageAgg(aggMap, canonicalPath);
    agg.leads += count;
  }

  const pages = Array.from(aggMap.values()).map((item) => {
    const organicEngagementRate =
      item.organicSessions > 0
        ? Math.round((item.organicEngaged / item.organicSessions) * 1000) / 10
        : 0;
    const avgEngagementSec =
      item.organicSessions > 0
        ? Math.round((item.organicDurationWeightedSum / item.organicSessions) * 10) / 10
        : 0;
    return {
      canonicalPath: item.canonicalPath,
      views: item.views,
      sessions: item.sessions,
      activeUsers: item.activeUsers,
      organicSessions: item.organicSessions,
      organicEngaged: item.organicEngaged,
      organicEngagementRate,
      avgEngagementSec,
      leads: item.leads,
      purchases: item.purchases,
    };
  });

  return pages.sort((a, b) => b.organicSessions - a.organicSessions || b.views - a.views);
}

async function persistGa4Metrics(publisherCode, windowDays, snapshotDateStr, pages) {
  if (pages.length === 0) return { matchedPages: 0 };

  const pageIdByPath = new Map();
  const resPages = await pool.query(
    `SELECT id, canonical_path FROM seo_tracked_page WHERE publisher_code = $1`,
    [publisherCode],
  );
  for (const row of resPages.rows) {
    pageIdByPath.set(row.canonical_path, row.id);
  }

  const matched = pages
    .map((p) => ({ ...p, pageId: pageIdByPath.get(p.canonicalPath) }))
    .filter((p) => p.pageId != null)
    .sort((a, b) => a.pageId - b.pageId);

  for (let i = 0; i < matched.length; i += UPSERT_CHUNK_SIZE) {
    const chunk = matched.slice(i, i + UPSERT_CHUNK_SIZE);
    await pool.query(
      `
      INSERT INTO seo_page_ga4_snapshot (
        page_id, snapshot_date, window_days, views, sessions, active_users,
        organic_sessions, organic_engaged, organic_engagement_rate, avg_engagement_sec,
        leads, purchases
      )
      SELECT pid, $1::date, $2, v, s, au, os, oe, oer, dur, ld, pur
      FROM UNNEST(
        $3::int[], $4::int[], $5::int[], $6::int[],
        $7::int[], $8::int[], $9::float8[], $10::float8[], $11::int[], $12::int[]
      ) AS t(pid, v, s, au, os, oe, oer, dur, ld, pur)
      ON CONFLICT (page_id, snapshot_date, window_days) DO UPDATE SET
        views = EXCLUDED.views,
        sessions = EXCLUDED.sessions,
        active_users = EXCLUDED.active_users,
        organic_sessions = EXCLUDED.organic_sessions,
        organic_engaged = EXCLUDED.organic_engaged,
        organic_engagement_rate = EXCLUDED.organic_engagement_rate,
        avg_engagement_sec = EXCLUDED.avg_engagement_sec,
        leads = EXCLUDED.leads,
        purchases = EXCLUDED.purchases
      `,
      [
        snapshotDateStr,
        windowDays,
        chunk.map((p) => p.pageId),
        chunk.map((p) => p.views),
        chunk.map((p) => p.sessions),
        chunk.map((p) => p.activeUsers),
        chunk.map((p) => p.organicSessions),
        chunk.map((p) => p.organicEngaged),
        chunk.map((p) => p.organicEngagementRate),
        chunk.map((p) => p.avgEngagementSec),
        chunk.map((p) => p.leads),
        chunk.map((p) => p.purchases),
      ],
    );
  }

  if (windowDays === 28) {
    // Reset stale 28d GA4 counters for this publisher before applying latest matched rows
    await pool.query(
      `
      UPDATE seo_tracked_page
      SET ga_views_28d = 0,
          ga_sessions_28d = 0,
          ga_organic_sessions_28d = 0,
          ga_organic_engagement_rate = NULL,
          ga_avg_engagement_sec = NULL,
          ga_leads_28d = 0,
          ga_synced_at = NOW()
      WHERE publisher_code = $1
      `,
      [publisherCode],
    );

    for (let i = 0; i < matched.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = matched.slice(i, i + UPSERT_CHUNK_SIZE);
      await pool.query(
        `
        UPDATE seo_tracked_page tp
        SET ga_views_28d = t.v,
            ga_sessions_28d = t.s,
            ga_organic_sessions_28d = t.os,
            ga_organic_engagement_rate = CASE WHEN t.os > 0 THEN t.oer ELSE NULL END,
            ga_avg_engagement_sec = CASE WHEN t.os > 0 THEN t.dur ELSE NULL END,
            ga_leads_28d = t.conv,
            ga_synced_at = NOW(),
            "updatedAt" = NOW()
        FROM UNNEST(
          $1::int[], $2::int[], $3::int[], $4::int[], $5::float8[], $6::float8[], $7::int[]
        ) AS t(pid, v, s, os, oer, dur, conv)
        WHERE tp.id = t.pid
        `,
        [
          chunk.map((p) => p.pageId),
          chunk.map((p) => p.views),
          chunk.map((p) => p.sessions),
          chunk.map((p) => p.organicSessions),
          chunk.map((p) => p.organicEngagementRate),
          chunk.map((p) => p.avgEngagementSec),
          chunk.map((p) => p.leads + p.purchases),
        ],
      );
    }
  }

  return { matchedPages: matched.length };
}

export async function runGa4Sync({
  publisher = "all",
  windows = DEFAULT_WINDOWS,
  dryRun = false,
} = {}) {
  const analyticsdata = await getGa4Client();
  const snapshotDateStr = getYesterdayUTC();

  const targets = PUBLISHER_SITES.filter((pub) => {
    const propId = getGa4PropertyId(pub);
    if (!propId) return false;
    if (!publisher || publisher.toLowerCase() === "all") return true;
    return pub.publisherCode.toLowerCase() === publisher.toLowerCase();
  });

  if (targets.length === 0) {
    throw new Error(
      `No publisher matched "${publisher}" with a configured ga4PropertyId.`,
    );
  }

  const results = [];
  for (const pub of targets) {
    const propId = getGa4PropertyId(pub);
    console.log(
      `\n📊 Syncing GA4 [${pub.publisherCode.toUpperCase()}] property ${propId} (${pub.domain})...`,
    );

    try {
      for (const windowDays of windows) {
        const pages = await fetchPublisherGa4Metrics(analyticsdata, pub, windowDays);
        const totalViews = pages.reduce((s, p) => s + p.views, 0);
        const totalOrgSess = pages.reduce((s, p) => s + p.organicSessions, 0);
        const totalLeads = pages.reduce((s, p) => s + p.leads + p.purchases, 0);

        console.log(
          `   • ${windowDays}d: ${pages.length} report paths | ${totalViews.toLocaleString()} views | ${totalOrgSess.toLocaleString()} organic sessions | ${totalLeads} leads/purchases`,
        );

        if (dryRun) {
          if (windowDays === 28 && pages.length > 0) {
            console.log(`   Sample top 5 Organic Search pages (${windowDays}d):`);
            console.table(pages.slice(0, 5));
          }
          results.push({
            publisherCode: pub.publisherCode,
            windowDays,
            dryRun: true,
            pagesCount: pages.length,
            totalViews,
            totalOrgSess,
            totalLeads,
          });
          continue;
        }

        const persisted = await persistGa4Metrics(
          pub.publisherCode,
          windowDays,
          snapshotDateStr,
          pages,
        );
        console.log(
          `   ✅ Persisted ${persisted.matchedPages}/${pages.length} tracked pages into PostgreSQL (${snapshotDateStr}).`,
        );
        results.push({
          publisherCode: pub.publisherCode,
          windowDays,
          snapshotDate: snapshotDateStr,
          pagesCount: pages.length,
          matchedPages: persisted.matchedPages,
          totalViews,
          totalOrgSess,
          totalLeads,
        });
      }
    } catch (err) {
      console.error(
        `   ❌ Failed GA4 sync for ${pub.publisherCode} (${propId}): ${err.message}`,
      );
      results.push({
        publisherCode: pub.publisherCode,
        propertyId: propId,
        error: err.message,
      });
    }
  }

  return results;
}

if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const isAll = args.includes("--all");
  const publisherArg = args
    .find((a) => a.startsWith("--publisher="))
    ?.split("=")[1];
  const windowsArg = args
    .find((a) => a.startsWith("--windows="))
    ?.split("=")[1];

  const windows = windowsArg
    ? windowsArg
        .split(",")
        .map((n) => parseInt(n.trim(), 10))
        .filter((n) => !Number.isNaN(n) && n > 0)
    : DEFAULT_WINDOWS;

  runGa4Sync({
    publisher: publisherArg || (isAll ? "all" : "dir"),
    windows,
    dryRun,
  })
    .then(async () => {
      await pool.end();
    })
    .catch(async (err) => {
      console.error("❌ GA4 sync failed:", err.message);
      await pool.end();
      process.exit(1);
    });
}
