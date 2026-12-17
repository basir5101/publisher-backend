import dotenv from "dotenv";
import fs from "fs";
import { google } from "googleapis";
import http from "http";
import path from "path";
import url, { fileURLToPath } from "url";
import { PUBLISHER_SITES } from "./constants.js";
import pool from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const DEFAULT_WINDOWS = [7, 28];
const DEFAULT_MIN_POSITION = parseFloat(process.env.GSC_MIN_POSITION) || 1;
const DEFAULT_MAX_POSITION = parseFloat(process.env.GSC_MAX_POSITION) || 80;
const DEFAULT_MIN_IMPRESSIONS = parseInt(process.env.GSC_MIN_IMPRESSIONS, 10) || 1;
const DEFAULT_KEYWORD_RETENTION_DAYS = parseInt(process.env.SEO_KEYWORD_RETENTION_DAYS, 10) || 90;
const DEFAULT_PAGE_RETENTION_DAYS = parseInt(process.env.SEO_PAGE_RETENTION_DAYS, 10) || 180;
const GSC_ROW_LIMIT = 25000;
const MAX_GSC_ROWS_PER_CALL = 100000;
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

// ── Google Search Console auth ──────────────────────────────────────────────
async function getGscService({ allowInteractive = false } = {}) {
  const credentialsPath = resolveProjectFile(
    process.env.GSC_CLIENT_SECRET_FILE,
    "credentials.json",
  );
  const tokenPath = resolveProjectFile(process.env.GSC_TOKEN_FILE, "token.json");
  const scopes = ["https://www.googleapis.com/auth/webmasters.readonly"];

  let credentials;
  try {
    const credString = fs.readFileSync(credentialsPath, "utf8");
    credentials = JSON.parse(credString);
  } catch (err) {
    throw new Error(
      `Error loading client secret file at ${credentialsPath}: ${err.message}`,
    );
  }

  const { client_secret, client_id, redirect_uris } =
    credentials.installed || credentials.web || {};

  if (!client_secret || !client_id) {
    throw new Error(
      "Invalid credentials JSON format. Expected 'installed' or 'web' property with client_id and client_secret.",
    );
  }

  let redirectUri = "http://localhost:3000";
  let localPort = 3000;

  if (redirect_uris && redirect_uris.length > 0) {
    try {
      const parsedUrl = new url.URL(redirect_uris[0]);
      if (
        parsedUrl.hostname === "localhost" ||
        parsedUrl.hostname === "127.0.0.1"
      ) {
        localPort = parsedUrl.port ? parseInt(parsedUrl.port, 10) : 3000;
        redirectUri = `http://${parsedUrl.hostname}:${localPort}${parsedUrl.pathname}`;
      }
    } catch {
      // Ignore URL parsing errors and stick to fallback
    }
  }

  const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirectUri,
  );

  try {
    const tokenString = fs.readFileSync(tokenPath, "utf8");
    const token = JSON.parse(tokenString);
    oAuth2Client.setCredentials(token);
    await oAuth2Client.getAccessToken();
  } catch (err) {
    if (!allowInteractive) {
      throw new Error(`GSC token missing or invalid at ${tokenPath}: ${err.message}`);
    }
    console.log("Token not found or invalid, starting interactive OAuth...");
    await getNewToken(oAuth2Client, scopes, tokenPath, localPort, redirectUri);
  }

  return google.searchconsole({ version: "v1", auth: oAuth2Client });
}

function getNewToken(oAuth2Client, scopes, tokenPath, port, redirectUri) {
  return new Promise((resolve, reject) => {
    const authUrl = oAuth2Client.generateAuthUrl({
      access_type: "offline",
      scope: scopes,
    });
    console.log("Authorize this app by visiting this url:", authUrl);

    const redirectUrl = new url.URL(redirectUri);

    const server = http.createServer(async (req, res) => {
      try {
        if (req.url.indexOf(redirectUrl.pathname) > -1) {
          const qs = new url.URL(req.url, `http://localhost:${port}`).searchParams;
          const code = qs.get("code");
          res.end("Authentication successful! Please return to the console.");
          server.destroy();

          if (code) {
            const { tokens } = await oAuth2Client.getToken(code);
            oAuth2Client.setCredentials(tokens);
            fs.writeFileSync(tokenPath, JSON.stringify(tokens));
            console.log("Token stored to", tokenPath);
            resolve(oAuth2Client);
          } else {
            reject(new Error("No code found in response"));
          }
        }
      } catch (e) {
        reject(e);
      }
    });

    const connections = new Set();
    server.on("connection", (conn) => {
      connections.add(conn);
      conn.on("close", () => connections.delete(conn));
    });

    server.destroy = () => {
      for (const conn of connections) {
        conn.destroy();
      }
      server.close();
    };

    server.listen(port, () => {
      console.log(`Listening for authorization code on port ${port}...`);
    });
  });
}

// ── URL & Keyword Normalization ─────────────────────────────────────────────
export function parseReportPage(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const canonicalPath = parsed.pathname.replace(/\/+$/, "") || "/";
  // Match /reports/<slug> or /<locale>/reports/<slug>
  const match = canonicalPath.match(/^\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?reports\/([^/]+)$/i);
  if (!match) {
    return null;
  }

  const locale = (match[1] || "en").toLowerCase();
  const slug = match[2];
  const cleanUrl = `${parsed.origin}${canonicalPath}`;

  return {
    canonicalPath,
    cleanUrl,
    locale,
    slug,
  };
}

function normalizeKeyword(query) {
  return String(query || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function formatDateUTC(date) {
  return date.toISOString().split("T")[0];
}

// ── Paginated GSC Data Fetch ────────────────────────────────────────────────
async function fetchGscDimensionRows(
  service,
  siteUrl,
  startDateStr,
  endDateStr,
  dimensions,
) {
  const allRows = [];
  let startRow = 0;

  while (startRow < MAX_GSC_ROWS_PER_CALL) {
    const response = await service.searchanalytics.query({
      siteUrl,
      requestBody: {
        startDate: startDateStr,
        endDate: endDateStr,
        dimensions,
        dataState: "all",
        rowLimit: GSC_ROW_LIMIT,
        startRow,
      },
    });

    const batch = response.data.rows || [];
    allRows.push(...batch);

    if (batch.length < GSC_ROW_LIMIT) {
      break;
    }
    startRow += GSC_ROW_LIMIT;
  }

  return allRows;
}

async function fetchGscData(service, siteUrl, windowDays) {
  // Account for GSC's 2-day processing lag
  const endDate = new Date();
  endDate.setUTCDate(endDate.getUTCDate() - 2);

  const startDate = new Date(endDate);
  startDate.setUTCDate(endDate.getUTCDate() - Math.max(1, windowDays) + 1);

  const startDateStr = formatDateUTC(startDate);
  const endDateStr = formatDateUTC(endDate);

  const [rows, pageRows] = await Promise.all([
    fetchGscDimensionRows(service, siteUrl, startDateStr, endDateStr, [
      "query",
      "page",
    ]),
    fetchGscDimensionRows(service, siteUrl, startDateStr, endDateStr, ["page"]),
  ]);

  return {
    startDateStr,
    endDateStr,
    snapshotDateStr: endDateStr,
    rows,
    pageRows,
  };
}

// ── Filter & Aggregate Raw GSC Rows ─────────────────────────────────────────
function processGscRows(rows, options) {
  const { minPosition, maxPosition, minImpressions } = options;
  const pageMap = new Map();
  const kwMap = new Map();

  for (const row of rows) {
    const query = (row.keys?.[0] || "").trim();
    const rawPageUrl = row.keys?.[1] || "";
    const position = Number(row.position || 0);
    const impressions = Number(row.impressions || 0);
    const clicks = Number(row.clicks || 0);

    if (!query || impressions < minImpressions) continue;
    if (position < minPosition || position > maxPosition) continue;

    const parsedPage = parseReportPage(rawPageUrl);
    if (!parsedPage) continue;

    const normKw = normalizeKeyword(query);
    if (!normKw) continue;

    if (!pageMap.has(parsedPage.canonicalPath)) {
      pageMap.set(parsedPage.canonicalPath, parsedPage);
    }

    const kwKey = `${parsedPage.canonicalPath}\0${normKw}`;
    const existing = kwMap.get(kwKey);
    if (!existing) {
      kwMap.set(kwKey, {
        canonicalPath: parsedPage.canonicalPath,
        locale: parsedPage.locale,
        keyword: query,
        normalizedKeyword: normKw,
        impressionsSum: impressions,
        clicksSum: clicks,
        posWeightedSum: position * Math.max(1, impressions),
        weightSum: Math.max(1, impressions),
      });
    } else {
      existing.impressionsSum += impressions;
      existing.clicksSum += clicks;
      existing.posWeightedSum += position * Math.max(1, impressions);
      existing.weightSum += Math.max(1, impressions);
    }
  }

  const pages = Array.from(pageMap.values()).sort((a, b) =>
    a.canonicalPath.localeCompare(b.canonicalPath),
  );

  const keywords = Array.from(kwMap.values()).map((item) => {
    const impressions = Math.round(item.impressionsSum);
    const clicks = Math.round(item.clicksSum);
    const position = Math.round((item.posWeightedSum / item.weightSum) * 10) / 10;
    const ctr =
      impressions > 0 ? Math.round((clicks / impressions) * 1000) / 10 : 0;

    return {
      canonicalPath: item.canonicalPath,
      locale: item.locale,
      keyword: item.keyword,
      normalizedKeyword: item.normalizedKeyword,
      position,
      impressions,
      clicks,
      ctr,
    };
  });

  keywords.sort((a, b) => b.impressions - a.impressions);

  return { pages, keywords };
}

/**
 * Aggregate authoritative page-level GSC metrics (`dimensions: ["page"]`).
 * Google Search Console omits anonymized long-tail queries from `query+page`
 * responses, which can hide >90% of report-page clicks unless we also pull
 * `dimensions: ["page"]`.
 */
function processGscPageRows(pageRows = []) {
  const pageMetricMap = new Map();

  for (const row of pageRows) {
    const rawPageUrl = row.keys?.[0] || "";
    const position = Number(row.position || 0);
    const impressions = Number(row.impressions || 0);
    const clicks = Number(row.clicks || 0);

    if (impressions <= 0 && clicks <= 0) continue;

    const parsedPage = parseReportPage(rawPageUrl);
    if (!parsedPage) continue;

    const weight = Math.max(1, impressions);
    const existing = pageMetricMap.get(parsedPage.canonicalPath);
    if (!existing) {
      pageMetricMap.set(parsedPage.canonicalPath, {
        ...parsedPage,
        impressionsSum: impressions,
        clicksSum: clicks,
        posWeightedSum: position * weight,
        weightSum: weight,
      });
    } else {
      existing.impressionsSum += impressions;
      existing.clicksSum += clicks;
      existing.posWeightedSum += position * weight;
      existing.weightSum += weight;
    }
  }

  return Array.from(pageMetricMap.values())
    .map((item) => {
      const impressions = Math.round(item.impressionsSum);
      const clicks = Math.round(item.clicksSum);
      const position = Math.round((item.posWeightedSum / item.weightSum) * 10) / 10;
      const ctr =
        impressions > 0 ? Math.round((clicks / impressions) * 1000) / 10 : 0;

      return {
        canonicalPath: item.canonicalPath,
        cleanUrl: item.cleanUrl,
        locale: item.locale,
        slug: item.slug,
        position,
        impressions,
        clicks,
        ctr,
      };
    })
    .sort((a, b) => b.impressions - a.impressions);
}

// ── Persist Snapshot to PostgreSQL ──────────────────────────────────────────
async function persistSnapshotToDb({
  publisherCode,
  siteUrl,
  windowDays,
  startDateStr,
  endDateStr,
  snapshotDateStr,
  trigger,
  pages,
  pageMetrics = [],
  keywords,
}) {
  const runInsert = await pool.query(
    `
    INSERT INTO seo_snapshot_run (
      publisher_code, site_url, snapshot_date, window_days,
      start_date, end_date, trigger, status, started_at
    )
    VALUES ($1, $2, $3::date, $4, $5::date, $6::date, $7, 'RUNNING', NOW())
    RETURNING id
    `,
    [publisherCode, siteUrl, snapshotDateStr, windowDays, startDateStr, endDateStr, trigger],
  );
  const runId = runInsert.rows[0].id;

  try {
    // 1. Upsert seo_tracked_page
    const pageIdByPath = new Map();
    for (let i = 0; i < pages.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = pages.slice(i, i + UPSERT_CHUNK_SIZE);
      const res = await pool.query(
        `
        INSERT INTO seo_tracked_page (
          publisher_code, canonical_path, page_url, locale, slug, "createdAt", "updatedAt"
        )
        SELECT $1, cp, pu, loc, sl, NOW(), NOW()
        FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[]) AS t(cp, pu, loc, sl)
        ON CONFLICT (publisher_code, canonical_path) DO UPDATE SET
          page_url = EXCLUDED.page_url,
          locale = EXCLUDED.locale,
          slug = EXCLUDED.slug,
          "updatedAt" = NOW()
        RETURNING id, canonical_path
        `,
        [
          publisherCode,
          chunk.map((p) => p.canonicalPath),
          chunk.map((p) => p.cleanUrl),
          chunk.map((p) => p.locale),
          chunk.map((p) => p.slug),
        ],
      );
      for (const row of res.rows) {
        pageIdByPath.set(row.canonical_path, row.id);
      }
    }

    // 2. Upsert seo_tracked_keyword
    const kwWithPageId = keywords
      .map((kw) => ({
        ...kw,
        pageId: pageIdByPath.get(kw.canonicalPath),
      }))
      .filter((kw) => kw.pageId != null)
      .sort((a, b) =>
        a.pageId !== b.pageId
          ? a.pageId - b.pageId
          : a.normalizedKeyword.localeCompare(b.normalizedKeyword),
      );

    const trackedKwIdByKey = new Map();
    for (let i = 0; i < kwWithPageId.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = kwWithPageId.slice(i, i + UPSERT_CHUNK_SIZE);
      const res = await pool.query(
        `
        INSERT INTO seo_tracked_keyword (
          page_id, publisher_code, keyword, normalized_keyword, locale,
          first_seen_date, is_new_in_latest, "createdAt", "updatedAt"
        )
        SELECT pid, $1, kw, nkw, loc, $6::date, true, NOW(), NOW()
        FROM UNNEST($2::int[], $3::text[], $4::text[], $5::text[]) AS t(pid, kw, nkw, loc)
        ON CONFLICT (page_id, normalized_keyword) DO UPDATE SET
          keyword = EXCLUDED.keyword,
          locale = EXCLUDED.locale,
          is_new_in_latest = (seo_tracked_keyword.first_seen_date = $6::date),
          "updatedAt" = NOW()
        RETURNING id, page_id, normalized_keyword
        `,
        [
          publisherCode,
          chunk.map((k) => k.pageId),
          chunk.map((k) => k.keyword),
          chunk.map((k) => k.normalizedKeyword),
          chunk.map((k) => k.locale),
          snapshotDateStr,
        ],
      );
      for (const row of res.rows) {
        trackedKwIdByKey.set(`${row.page_id}\0${row.normalized_keyword}`, row.id);
      }
    }

    // 3. Upsert seo_keyword_snapshot
    const snapshotRows = kwWithPageId
      .map((kw) => ({
        trackedKeywordId: trackedKwIdByKey.get(`${kw.pageId}\0${kw.normalizedKeyword}`),
        position: kw.position,
        impressions: kw.impressions,
        clicks: kw.clicks,
        ctr: kw.ctr,
      }))
      .filter((r) => r.trackedKeywordId != null)
      .sort((a, b) => a.trackedKeywordId - b.trackedKeywordId);

    for (let i = 0; i < snapshotRows.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = snapshotRows.slice(i, i + UPSERT_CHUNK_SIZE);
      await pool.query(
        `
        INSERT INTO seo_keyword_snapshot (
          tracked_keyword_id, snapshot_run_id, snapshot_date, window_days,
          position, impressions, clicks, ctr
        )
        SELECT tk_id, $2, $3::date, $4, pos, imp, clk, ctr
        FROM UNNEST($1::int[], $5::float8[], $6::int[], $7::int[], $8::float8[])
          AS t(tk_id, pos, imp, clk, ctr)
        ON CONFLICT (tracked_keyword_id, snapshot_date, window_days) DO UPDATE SET
          snapshot_run_id = EXCLUDED.snapshot_run_id,
          position = EXCLUDED.position,
          impressions = EXCLUDED.impressions,
          clicks = EXCLUDED.clicks,
          ctr = EXCLUDED.ctr
        `,
        [
          chunk.map((r) => r.trackedKeywordId),
          runId,
          snapshotDateStr,
          windowDays,
          chunk.map((r) => r.position),
          chunk.map((r) => r.impressions),
          chunk.map((r) => r.clicks),
          chunk.map((r) => r.ctr),
        ],
      );
    }

    // 4. Rebuild seo_page_snapshot from keyword stats, then overlay authoritative
    //    GSC dimensions:["page"] totals so anonymized long-tail clicks/impressions
    //    are preserved alongside keyword counts & best positions.
    await pool.query(
      `
      DELETE FROM seo_page_snapshot ps
      USING seo_tracked_page tp
      WHERE ps.page_id = tp.id
        AND tp.publisher_code = $1
        AND ps.snapshot_date = $2::date
        AND ps.window_days = $3
      `,
      [publisherCode, snapshotDateStr, windowDays],
    );

    await pool.query(
      `
      INSERT INTO seo_page_snapshot (
        page_id, snapshot_run_id, snapshot_date, window_days,
        keyword_count, best_position, weighted_avg_position, impressions, clicks, ctr
      )
      SELECT
        tk.page_id,
        $1,
        $2::date,
        $3,
        COUNT(*)::int AS keyword_count,
        MIN(ks.position) AS best_position,
        ROUND((SUM(ks.position * GREATEST(1, ks.impressions)) / SUM(GREATEST(1, ks.impressions)))::numeric, 1)::float8 AS weighted_avg_position,
        SUM(ks.impressions)::int AS impressions,
        SUM(ks.clicks)::int AS clicks,
        CASE
          WHEN SUM(ks.impressions) > 0
          THEN ROUND((SUM(ks.clicks)::numeric / SUM(ks.impressions) * 100), 1)::float8
          ELSE 0
        END AS ctr
      FROM seo_keyword_snapshot ks
      JOIN seo_tracked_keyword tk ON tk.id = ks.tracked_keyword_id
      WHERE tk.publisher_code = $4
        AND ks.snapshot_date = $2::date
        AND ks.window_days = $3
      GROUP BY tk.page_id
      ON CONFLICT (page_id, snapshot_date, window_days) DO UPDATE SET
        snapshot_run_id = EXCLUDED.snapshot_run_id,
        keyword_count = EXCLUDED.keyword_count,
        best_position = EXCLUDED.best_position,
        weighted_avg_position = EXCLUDED.weighted_avg_position,
        impressions = EXCLUDED.impressions,
        clicks = EXCLUDED.clicks,
        ctr = EXCLUDED.ctr
      `,
      [runId, snapshotDateStr, windowDays, publisherCode],
    );

    const pageMetricsWithId = pageMetrics
      .map((pm) => ({
        ...pm,
        pageId: pageIdByPath.get(pm.canonicalPath),
      }))
      .filter((pm) => pm.pageId != null)
      .sort((a, b) => a.pageId - b.pageId);

    for (let i = 0; i < pageMetricsWithId.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = pageMetricsWithId.slice(i, i + UPSERT_CHUNK_SIZE);
      await pool.query(
        `
        INSERT INTO seo_page_snapshot (
          page_id, snapshot_run_id, snapshot_date, window_days,
          keyword_count, best_position, weighted_avg_position, impressions, clicks, ctr
        )
        SELECT pid, $1, $2::date, $3, 0, pos, pos, imp, clk, ctr_val
        FROM UNNEST($4::int[], $5::float8[], $6::int[], $7::int[], $8::float8[]) AS t(pid, pos, imp, clk, ctr_val)
        ON CONFLICT (page_id, snapshot_date, window_days) DO UPDATE SET
          snapshot_run_id = EXCLUDED.snapshot_run_id,
          weighted_avg_position = EXCLUDED.weighted_avg_position,
          impressions = GREATEST(seo_page_snapshot.impressions, EXCLUDED.impressions),
          clicks = GREATEST(seo_page_snapshot.clicks, EXCLUDED.clicks),
          ctr = CASE
            WHEN GREATEST(seo_page_snapshot.impressions, EXCLUDED.impressions) > 0
            THEN ROUND(
              (GREATEST(seo_page_snapshot.clicks, EXCLUDED.clicks)::numeric /
               GREATEST(seo_page_snapshot.impressions, EXCLUDED.impressions) * 100),
              1
            )::float8
            ELSE 0
          END
        `,
        [
          runId,
          snapshotDateStr,
          windowDays,
          chunk.map((p) => p.pageId),
          chunk.map((p) => p.position),
          chunk.map((p) => p.impressions),
          chunk.map((p) => p.clicks),
          chunk.map((p) => p.ctr),
        ],
      );
    }

    // 5. Mark run COMPLETED using persisted page-level totals
    const runTotalsRes = await pool.query(
      `
      SELECT
        COALESCE(SUM(ps.impressions), 0)::int AS total_impressions,
        COALESCE(SUM(ps.clicks), 0)::int AS total_clicks,
        COALESCE(
          ROUND(
            (SUM(ps.weighted_avg_position * GREATEST(1, ps.impressions)) /
             NULLIF(SUM(GREATEST(1, ps.impressions)), 0))::numeric,
            1
          )::float8,
          0
        ) AS avg_position
      FROM seo_page_snapshot ps
      JOIN seo_tracked_page tp ON tp.id = ps.page_id
      WHERE tp.publisher_code = $1
        AND ps.snapshot_date = $2::date
        AND ps.window_days = $3
      `,
      [publisherCode, snapshotDateStr, windowDays],
    );
    const totalImpressions = runTotalsRes.rows[0]?.total_impressions ?? 0;
    const totalClicks = runTotalsRes.rows[0]?.total_clicks ?? 0;
    const avgPosition = runTotalsRes.rows[0]?.avg_position ?? 0;

    await pool.query(
      `
      UPDATE seo_snapshot_run
      SET status = 'COMPLETED',
          total_keywords = $2,
          total_impressions = $3,
          total_clicks = $4,
          avg_position = $5,
          completed_at = NOW()
      WHERE id = $1
      `,
      [runId, keywords.length, totalImpressions, totalClicks, avgPosition],
    );

    return {
      runId,
      totalKeywords: keywords.length,
      totalPages: pages.length,
      totalImpressions,
      totalClicks,
      avgPosition,
    };
  } catch (err) {
    await pool
      .query(
        `
        UPDATE seo_snapshot_run
        SET status = 'FAILED', error_message = $2, completed_at = NOW()
        WHERE id = $1
        `,
        [runId, String(err.message || err).slice(0, 1000)],
      )
      .catch(() => {});
    throw err;
  }
}

// ── Refresh Denormalized Summary Columns on Master Tables ───────────────────
async function refreshDenormalizedSummaries(publisherCode, baselineWindow = 28) {
  // Update seo_tracked_keyword summaries from baseline window (fallback to any window if baseline absent)
  await pool.query(
    `
    WITH chosen_window AS (
      SELECT COALESCE(
        (SELECT $2::int WHERE EXISTS (
          SELECT 1 FROM seo_keyword_snapshot ks
          JOIN seo_tracked_keyword tk ON tk.id = ks.tracked_keyword_id
          WHERE tk.publisher_code = $1 AND ks.window_days = $2
        )),
        (SELECT MAX(ks.window_days)
         FROM seo_keyword_snapshot ks
         JOIN seo_tracked_keyword tk ON tk.id = ks.tracked_keyword_id
         WHERE tk.publisher_code = $1)
      ) AS w
    ),
    ranked AS (
      SELECT
        ks.tracked_keyword_id,
        ks.snapshot_date,
        ks.position,
        ks.impressions,
        ks.clicks,
        ks.ctr,
        ROW_NUMBER() OVER (PARTITION BY ks.tracked_keyword_id ORDER BY ks.snapshot_date DESC) AS rn
      FROM seo_keyword_snapshot ks
      JOIN seo_tracked_keyword tk ON tk.id = ks.tracked_keyword_id
      CROSS JOIN chosen_window cw
      WHERE tk.publisher_code = $1
        AND ks.window_days = cw.w
    ),
    agg AS (
      SELECT
        tracked_keyword_id,
        MAX(CASE WHEN rn = 1 THEN snapshot_date END) AS latest_snapshot_date,
        MAX(CASE WHEN rn = 1 THEN position END) AS latest_position,
        MAX(CASE WHEN rn = 2 THEN position END) AS prev_position,
        MAX(CASE WHEN rn = 1 THEN impressions END) AS latest_impressions,
        MAX(CASE WHEN rn = 2 THEN impressions END) AS prev_impressions,
        MAX(CASE WHEN rn = 1 THEN clicks END) AS latest_clicks,
        MAX(CASE WHEN rn = 2 THEN clicks END) AS prev_clicks,
        MAX(CASE WHEN rn = 1 THEN ctr END) AS latest_ctr,
        MIN(position) AS best_position,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'snapshotDate', TO_CHAR(snapshot_date, 'YYYY-MM-DD'),
            'position', position,
            'impressions', impressions,
            'clicks', clicks,
            'ctr', ctr
          )
          ORDER BY snapshot_date ASC
        ) FILTER (WHERE rn <= 8) AS recent_positions
      FROM ranked
      GROUP BY tracked_keyword_id
    )
    UPDATE seo_tracked_keyword tk
    SET
      latest_snapshot_date = agg.latest_snapshot_date,
      latest_position = agg.latest_position,
      prev_position = agg.prev_position,
      position_delta = CASE
        WHEN agg.prev_position IS NOT NULL AND agg.latest_position IS NOT NULL
        THEN ROUND((agg.prev_position - agg.latest_position)::numeric, 1)::float8
        ELSE NULL
      END,
      best_position = agg.best_position,
      latest_impressions = COALESCE(agg.latest_impressions, 0),
      impressions_delta = CASE
        WHEN agg.prev_impressions IS NOT NULL
        THEN (agg.latest_impressions - agg.prev_impressions)::int
        ELSE NULL
      END,
      latest_clicks = COALESCE(agg.latest_clicks, 0),
      clicks_delta = CASE
        WHEN agg.prev_clicks IS NOT NULL
        THEN (agg.latest_clicks - agg.prev_clicks)::int
        ELSE NULL
      END,
      latest_ctr = agg.latest_ctr,
      recent_positions = agg.recent_positions,
      is_new_in_latest = (tk.first_seen_date = agg.latest_snapshot_date),
      "updatedAt" = NOW()
    FROM agg
    WHERE tk.id = agg.tracked_keyword_id
      AND tk.publisher_code = $1
    `,
    [publisherCode, baselineWindow],
  );

  // Flag cannibalized keywords (same publisher_code + normalized_keyword across >1 page)
  await pool.query(
    `
    WITH latest_pub_date AS (
      SELECT MAX(latest_snapshot_date) AS max_dt
      FROM seo_tracked_keyword
      WHERE publisher_code = $1
    ),
    cannibal AS (
      SELECT tk.normalized_keyword
      FROM seo_tracked_keyword tk
      CROSS JOIN latest_pub_date lpd
      WHERE tk.publisher_code = $1
        AND tk.latest_snapshot_date = lpd.max_dt
      GROUP BY tk.normalized_keyword
      HAVING COUNT(DISTINCT tk.page_id) > 1
    )
    UPDATE seo_tracked_keyword tk
    SET is_cannibalized = EXISTS (
      SELECT 1 FROM cannibal c WHERE c.normalized_keyword = tk.normalized_keyword
    )
    WHERE tk.publisher_code = $1
    `,
    [publisherCode],
  );

  // Update seo_tracked_page summaries from seo_page_snapshot + top_keyword
  await pool.query(
    `
    WITH chosen_window AS (
      SELECT COALESCE(
        (SELECT $2::int WHERE EXISTS (
          SELECT 1 FROM seo_page_snapshot ps
          JOIN seo_tracked_page tp ON tp.id = ps.page_id
          WHERE tp.publisher_code = $1 AND ps.window_days = $2
        )),
        (SELECT MAX(ps.window_days)
         FROM seo_page_snapshot ps
         JOIN seo_tracked_page tp ON tp.id = ps.page_id
         WHERE tp.publisher_code = $1)
      ) AS w
    ),
    ranked AS (
      SELECT
        ps.page_id,
        ps.snapshot_date,
        ps.keyword_count,
        ps.best_position,
        ps.weighted_avg_position,
        ps.impressions,
        ps.clicks,
        ps.ctr,
        ROW_NUMBER() OVER (PARTITION BY ps.page_id ORDER BY ps.snapshot_date DESC) AS rn
      FROM seo_page_snapshot ps
      JOIN seo_tracked_page tp ON tp.id = ps.page_id
      CROSS JOIN chosen_window cw
      WHERE tp.publisher_code = $1
        AND ps.window_days = cw.w
    ),
    top_kw AS (
      SELECT DISTINCT ON (page_id)
        page_id,
        keyword AS top_keyword
      FROM seo_tracked_keyword
      WHERE publisher_code = $1
      ORDER BY page_id, latest_impressions DESC, latest_position ASC NULLS LAST
    ),
    agg AS (
      SELECT
        page_id,
        MAX(CASE WHEN rn = 1 THEN snapshot_date END) AS latest_snapshot_date,
        MAX(CASE WHEN rn = 1 THEN keyword_count END) AS keyword_count,
        MAX(CASE WHEN rn = 1 THEN best_position END) AS best_position,
        MAX(CASE WHEN rn = 1 THEN weighted_avg_position END) AS weighted_avg_position,
        MAX(CASE WHEN rn = 2 THEN weighted_avg_position END) AS prev_weighted_avg_position,
        MAX(CASE WHEN rn = 1 THEN impressions END) AS total_impressions,
        MAX(CASE WHEN rn = 2 THEN impressions END) AS prev_impressions,
        MAX(CASE WHEN rn = 1 THEN clicks END) AS total_clicks,
        MAX(CASE WHEN rn = 2 THEN clicks END) AS prev_clicks,
        MAX(CASE WHEN rn = 1 THEN ctr END) AS page_ctr,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'snapshotDate', TO_CHAR(snapshot_date, 'YYYY-MM-DD'),
            'position', weighted_avg_position,
            'bestPosition', best_position,
            'impressions', impressions,
            'clicks', clicks,
            'ctr', ctr
          )
          ORDER BY snapshot_date ASC
        ) FILTER (WHERE rn <= 8) AS recent_series
      FROM ranked
      GROUP BY page_id
    )
    UPDATE seo_tracked_page tp
    SET
      latest_snapshot_date = agg.latest_snapshot_date,
      keyword_count = COALESCE(agg.keyword_count, 0),
      top_keyword = top_kw.top_keyword,
      best_position = agg.best_position,
      weighted_avg_position = agg.weighted_avg_position,
      avg_position_delta = CASE
        WHEN agg.prev_weighted_avg_position IS NOT NULL AND agg.weighted_avg_position IS NOT NULL
        THEN ROUND((agg.prev_weighted_avg_position - agg.weighted_avg_position)::numeric, 1)::float8
        ELSE NULL
      END,
      total_impressions = COALESCE(agg.total_impressions, 0),
      impressions_delta = CASE
        WHEN agg.prev_impressions IS NOT NULL
        THEN (agg.total_impressions - agg.prev_impressions)::int
        ELSE NULL
      END,
      total_clicks = COALESCE(agg.total_clicks, 0),
      clicks_delta = CASE
        WHEN agg.prev_clicks IS NOT NULL
        THEN (agg.total_clicks - agg.prev_clicks)::int
        ELSE NULL
      END,
      page_ctr = agg.page_ctr,
      recent_series = agg.recent_series,
      "updatedAt" = NOW()
    FROM agg
    LEFT JOIN top_kw ON top_kw.page_id = agg.page_id
    WHERE tp.id = agg.page_id
      AND tp.publisher_code = $1
    `,
    [publisherCode, baselineWindow],
  );
}

// ── Retention Cleanup (Only runs after successful snapshot) ─────────────────
async function cleanupOldSnapshots(
  publisherCode,
  keywordRetentionDays = DEFAULT_KEYWORD_RETENTION_DAYS,
  pageRetentionDays = DEFAULT_PAGE_RETENTION_DAYS,
) {
  const kwSnapDel = await pool.query(
    `
    DELETE FROM seo_keyword_snapshot ks
    USING seo_tracked_keyword tk
    WHERE ks.tracked_keyword_id = tk.id
      AND tk.publisher_code = $1
      AND ks.snapshot_date < (CURRENT_DATE - ($2::int * INTERVAL '1 day'))::date
    `,
    [publisherCode, keywordRetentionDays],
  );

  const pageSnapDel = await pool.query(
    `
    DELETE FROM seo_page_snapshot ps
    USING seo_tracked_page tp
    WHERE ps.page_id = tp.id
      AND tp.publisher_code = $1
      AND ps.snapshot_date < (CURRENT_DATE - ($2::int * INTERVAL '1 day'))::date
    `,
    [publisherCode, pageRetentionDays],
  );

  const staleKwDel = await pool.query(
    `
    DELETE FROM seo_tracked_keyword
    WHERE publisher_code = $1
      AND latest_snapshot_date < (CURRENT_DATE - ($2::int * INTERVAL '1 day'))::date
    `,
    [publisherCode, keywordRetentionDays],
  );

  const orphanPageDel = await pool.query(
    `
    DELETE FROM seo_tracked_page tp
    WHERE tp.publisher_code = $1
      AND NOT EXISTS (
        SELECT 1 FROM seo_tracked_keyword tk WHERE tk.page_id = tp.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM seo_page_snapshot ps WHERE ps.page_id = tp.id
      )
    `,
    [publisherCode],
  );

  const runDel = await pool.query(
    `
    DELETE FROM seo_snapshot_run
    WHERE publisher_code = $1
      AND snapshot_date < (CURRENT_DATE - ($2::int * INTERVAL '1 day'))::date
    `,
    [publisherCode, pageRetentionDays],
  );

  return {
    deletedKeywordSnapshots: kwSnapDel.rowCount || 0,
    deletedPageSnapshots: pageSnapDel.rowCount || 0,
    deletedStaleKeywords: staleKwDel.rowCount || 0,
    deletedOrphanPages: orphanPageDel.rowCount || 0,
    deletedOldRuns: runDel.rowCount || 0,
  };
}

// ── Run Snapshots for Publishers ────────────────────────────────────────────
export async function runSnapshots(options = {}) {
  const {
    publisher = "all",
    windows = DEFAULT_WINDOWS,
    minPosition = DEFAULT_MIN_POSITION,
    maxPosition = DEFAULT_MAX_POSITION,
    minImpressions = DEFAULT_MIN_IMPRESSIONS,
    trigger = "MANUAL",
    dryRun = false,
    writeJson = false,
    cleanup = true,
    keywordRetentionDays = DEFAULT_KEYWORD_RETENTION_DAYS,
    pageRetentionDays = DEFAULT_PAGE_RETENTION_DAYS,
    allowInteractive = false,
  } = options;

  const targetList =
    !publisher || publisher.toLowerCase() === "all"
      ? PUBLISHER_SITES
      : PUBLISHER_SITES.filter(
          (p) =>
            p.publisherCode.toLowerCase() === publisher.toLowerCase() ||
            p.domain.toLowerCase().includes(publisher.toLowerCase()),
        );

  if (targetList.length === 0) {
    throw new Error(`No matching publisher found for "${publisher}".`);
  }

  console.log(`🔍 Connecting to Google Search Console...`);
  const service = await getGscService({ allowInteractive });

  const summaryResults = [];

  for (const pub of targetList) {
    console.log(`\n============================================================`);
    console.log(`📸 Snapshot [${pub.publisherCode.toUpperCase()}] ${pub.domain} (${pub.siteUrl})`);
    console.log(`============================================================`);

    let anySuccess = false;
    const pubReport = {
      publisherCode: pub.publisherCode,
      domain: pub.domain,
      windows: [],
    };

    for (const windowDays of windows) {
      try {
        console.log(`   ⏳ Fetching ${windowDays}-day GSC window...`);
        const gscResult = await fetchGscData(service, pub.siteUrl, windowDays);
        const { pages: kwPages, keywords } = processGscRows(gscResult.rows, {
          minPosition,
          maxPosition,
          minImpressions,
        });
        const pageMetrics = processGscPageRows(gscResult.pageRows);

        const mergedPageMap = new Map();
        for (const p of kwPages) mergedPageMap.set(p.canonicalPath, p);
        for (const pm of pageMetrics) {
          if (!mergedPageMap.has(pm.canonicalPath)) {
            mergedPageMap.set(pm.canonicalPath, {
              canonicalPath: pm.canonicalPath,
              cleanUrl: pm.cleanUrl,
              locale: pm.locale,
              slug: pm.slug,
            });
          }
        }
        const pages = Array.from(mergedPageMap.values()).sort((a, b) =>
          a.canonicalPath.localeCompare(b.canonicalPath),
        );

        console.log(
          `   📊 ${windowDays}d (${gscResult.startDateStr} -> ${gscResult.endDateStr}): ${gscResult.rows.length} query+page / ${gscResult.pageRows.length} page rows -> ${keywords.length} keywords across ${pages.length} report pages`,
        );

        if (writeJson) {
          const reportsDir = path.resolve(__dirname, "..", "reports");
          if (!fs.existsSync(reportsDir)) {
            fs.mkdirSync(reportsDir, { recursive: true });
          }
          const jsonPath = path.join(
            reportsDir,
            `gap-analysis-${pub.publisherCode}-${windowDays}d-${gscResult.snapshotDateStr}.json`,
          );
          fs.writeFileSync(
            jsonPath,
            JSON.stringify(
              {
                date: gscResult.snapshotDateStr,
                publisher_code: pub.publisherCode,
                site_url: pub.siteUrl,
                window_days: windowDays,
                total_gap_keywords: keywords.length,
                total_pages: pages.length,
                keywords,
              },
              null,
              2,
            ),
          );
          console.log(`   💾 Saved JSON backup: ${jsonPath}`);
        }

        if (dryRun) {
          console.log(`   [DRY RUN] Skipping PostgreSQL writes.`);
          pubReport.windows.push({ windowDays, dryRun: true, keywords: keywords.length, pages: pages.length });
          continue;
        }

        const dbStats = await persistSnapshotToDb({
          publisherCode: pub.publisherCode,
          siteUrl: pub.siteUrl,
          windowDays,
          startDateStr: gscResult.startDateStr,
          endDateStr: gscResult.endDateStr,
          snapshotDateStr: gscResult.snapshotDateStr,
          trigger,
          pages,
          pageMetrics,
          keywords,
        });

        anySuccess = true;
        console.log(
          `   ✅ Persisted run #${dbStats.runId}: ${dbStats.totalKeywords} keywords, ${dbStats.totalPages} pages, ${dbStats.totalImpressions.toLocaleString()} imp, ${dbStats.totalClicks.toLocaleString()} clicks`,
        );
        pubReport.windows.push({ windowDays, ...dbStats });
      } catch (err) {
        console.error(
          `   ❌ Failed ${windowDays}d snapshot for ${pub.publisherCode}: ${err.message}`,
        );
        pubReport.windows.push({ windowDays, error: err.message });
      }
    }

    if (!dryRun && anySuccess) {
      const baselineWindow = windows.includes(28) ? 28 : Math.max(...windows);
      await refreshDenormalizedSummaries(pub.publisherCode, baselineWindow);
      console.log(`   🔄 Refreshed denormalized page/keyword summaries (${baselineWindow}d baseline).`);

      if (cleanup) {
        const cleaned = await cleanupOldSnapshots(
          pub.publisherCode,
          keywordRetentionDays,
          pageRetentionDays,
        );
        console.log(
          `   🧹 Cleanup (${keywordRetentionDays}d kw / ${pageRetentionDays}d page): removed ${cleaned.deletedKeywordSnapshots} kw snapshots, ${cleaned.deletedPageSnapshots} page snapshots, ${cleaned.deletedStaleKeywords} stale kws`,
        );
        pubReport.cleanup = cleaned;
      }
    }

    summaryResults.push(pubReport);
  }

  return summaryResults;
}

// ── CLI Entrypoint ──────────────────────────────────────────────────────────
if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const writeJson = args.includes("--json");
  const noCleanup = args.includes("--no-cleanup");
  const isAll = args.includes("--all");
  const publisherArg = args.find((a) => a.startsWith("--publisher="))?.split("=")[1];
  const windowsArg = args.find((a) => a.startsWith("--windows="))?.split("=")[1];
  const daysArg = args.find((a) => a.startsWith("--days="))?.split("=")[1];
  const minPosArg = parseFloat(args.find((a) => a.startsWith("--min-pos="))?.split("=")[1]);
  const maxPosArg = parseFloat(args.find((a) => a.startsWith("--max-pos="))?.split("=")[1]);
  const minImpArg = parseInt(args.find((a) => a.startsWith("--min-impressions="))?.split("=")[1], 10);
  const triggerArg = args.find((a) => a.startsWith("--trigger="))?.split("=")[1];
  const kwRetArg = parseInt(args.find((a) => a.startsWith("--cleanup-days="))?.split("=")[1], 10);
  const pageRetArg = parseInt(args.find((a) => a.startsWith("--page-cleanup-days="))?.split("=")[1], 10);

  let windows = DEFAULT_WINDOWS;
  if (windowsArg) {
    windows = windowsArg
      .split(",")
      .map((w) => parseInt(w.trim(), 10))
      .filter((n) => !Number.isNaN(n) && n > 0);
  } else if (daysArg) {
    const parsed = parseInt(daysArg, 10);
    if (!Number.isNaN(parsed) && parsed > 0) windows = [parsed];
  }

  // Fallback to GSC_SITE_URL domain if no --publisher or --all passed
  let targetPublisher = publisherArg || (isAll ? "all" : null);
  if (!targetPublisher && process.env.GSC_SITE_URL) {
    const matched = PUBLISHER_SITES.find((p) => p.siteUrl === process.env.GSC_SITE_URL);
    targetPublisher = matched ? matched.publisherCode : "all";
  }
  if (!targetPublisher) targetPublisher = "all";

  runSnapshots({
    publisher: targetPublisher,
    windows,
    minPosition: !Number.isNaN(minPosArg) ? minPosArg : DEFAULT_MIN_POSITION,
    maxPosition: !Number.isNaN(maxPosArg) ? maxPosArg : DEFAULT_MAX_POSITION,
    minImpressions: !Number.isNaN(minImpArg) ? minImpArg : DEFAULT_MIN_IMPRESSIONS,
    trigger: triggerArg || "MANUAL",
    dryRun,
    writeJson,
    cleanup: !noCleanup,
    keywordRetentionDays: !Number.isNaN(kwRetArg) ? kwRetArg : DEFAULT_KEYWORD_RETENTION_DAYS,
    pageRetentionDays: !Number.isNaN(pageRetArg) ? pageRetArg : DEFAULT_PAGE_RETENTION_DAYS,
    allowInteractive: true,
  })
    .then(async () => {
      console.log("\n🎉 Snapshot run completed.");
      await pool.end();
    })
    .catch(async (err) => {
      console.error("❌ Error running snapshot:", err);
      await pool.end();
      process.exit(1);
    });
}
