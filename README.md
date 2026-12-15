# SEO Analyser & Automated Publisher - CLI & Architecture Reference

A quick reference guide for running daemon workers, manual publishing/updating jobs, search volume pipelines, and SEO scripts.

---

## 🚀 1. Core Daemon & Server Commands

### Run Cron Worker Daemon (24/7 Automation)
Runs the continuous alternating hourly publisher/updater scheduler using DeepSeek via OpenRouter:
```bash
npm run cron
# or
node scripts/cron_worker.js
```

### Run HTTP Trigger Server
Runs the webhooks / API trigger server (default port `4000`, `API_PORT` / `PORT` env):
```bash
npm run server
# or
node server.js
```

### PM2 Process Manager (Background Services)
```bash
# Start cron worker under PM2
pm2 start scripts/cron_worker.js --name "seo-cron"

# Start API server under PM2
pm2 start server.js --name "seo-server"

# View status & logs
pm2 list
pm2 logs seo-cron
pm2 logs seo-server

# Restart or Stop
pm2 restart seo-cron
pm2 stop seo-cron
```

---

## ⏰ 2. Cron Worker & Alternating Hourly Strategy (`scripts/cron_worker.js`)

### How the Alternating Schedule Works
To protect and grow Google Search rankings without doubling API load, the hourly dispatcher alternates modes every hour across **all 10 legacy publishers** and **both new publishers (`imd`, `ira`)**:

| Hour Parity | Mode | Target Rule | Priority Order |
| :--- | :--- | :--- | :--- |
| **Even Hours** (`00, 02, 04...`) | **`update`** | `active = true`, `"updatedAt" < NOW() - 3 months`, `search_volume > 0` | Tier 1 ($\ge 100$ vol) + Long-Tail ($\ge 4$ words) $\rightarrow$ Tier 2 B2B Gems + Long-Tail $\rightarrow$ Remaining with volume (`updatedAt ASC`). Skips 0-volume pages (leaves them live). |
| **Odd Hours** (`01, 03, 05...`) | **`new`** | `active = false` + `GSCKeywords` queue first | Tier 1 ($\ge 100$ vol) + Long-Tail ($\ge 4$ words) $\rightarrow$ Tier 2 B2B Gems + Long-Tail $\rightarrow$ Shorter Tier 1 $\rightarrow$ Low Volume ($10\text{–}90$) Long-Tail. Skips confirmed 0-volume rows. |

#### Key SEO & Reliability Safeguards
- **Original Publish Date Preserved:** Refreshing an existing active report updates `"updatedAt" = NOW()` (reflected in `<lastmod>` sitemaps) while keeping `"publishedAt"` unchanged.
- **No Single-Update Lock:** Removed the legacy `"seoengine" = false` filter from update selection so active reports can refresh every 3 months continuously.
- **Automatic Mode Fallback:** If a publisher has `0` reports eligible in `"update"` mode (for example, newer sites `imd`, `ira`, `mra`, or `rih` before articles reach 3 months old), that run automatically falls back to `"new"` mode (and vice versa).
- **GSC Queue Isolation:** During `"update"` hours, `GSCKeywords` creation is skipped (`mode !== "update"`) so update hours stay dedicated to refreshing aging active URLs.
- **New Publisher Rules (`imd`, `ira`):**
  - Stored in the partitioned `"report"` table (`publisher_code = 'imd' | 'ira'`).
  - Preserves the 15-day cross-publisher anti-cannibalization guard on `"new"` publishes.
  - Because some `"report"` rows are not yet in `keyword_metrics`, `"new"` mode prioritizes matched `search_volume > 0` tiers first, falls back to unmatched rows, and skips confirmed `search_volume = 0` rows.
  - Fixed the `:55` dispatcher filter (`.filter()` instead of `.find()`) so both `imd` and `ira` enqueue in the FIFO queue at `:55`.

### Cron Worker CLI Commands
```bash
# Continuous hourly alternating daemon (default)
node scripts/cron_worker.js

# Force a specific mode in daemon or sequential run
node scripts/cron_worker.js --mode=update
node scripts/cron_worker.js --mode=new

# Run a single publisher ad-hoc
node scripts/cron_worker.js dim 5 --once
node scripts/cron_worker.js amr 5 --once --mode=update
node scripts/cron_worker.js dir 5 --once --mode=new

# Run ALL publishers sequentially in one pass
node scripts/cron_worker.js --all
node scripts/cron_worker.js --all --limit=5 --mode=update
```

### Provider & Model Flags
```bash
# Use OpenRouter explicitly (default)
node scripts/cron_worker.js dim 2 --once --openrouter

# Override model
node scripts/cron_worker.js dim 2 --once --model=deepseek/deepseek-chat

# Fallback to native DeepSeek API (enforces off-peak UTC hours)
node scripts/cron_worker.js dim 2 --once --provider=deepseek
```

### Automated Report Translation (`dir` Only — `ja` & `de`)
Runs inside `scripts/cron_worker.js` (and `server.js` when `ENABLE_CRON !== "false"`) 3× per hour at **`:13`, `:27`, and `:43`** (`limit: 6` per run = 18 reports/hour, 432/day). **Restricted strictly to publisher `"dir"`**.

- **Selection & Priority:** Picks the most recently published **active English** `dir_report` rows (`r.active = true` with `dir_rd."r2Key"`) missing either `ja` or `de` in `dir_report_localization` (`ORDER BY r."publishedAt" DESC NULLS LAST, r.id DESC`).
- **Model & Quality:** Uses `deepseek/deepseek-v4.1-flash-1017` (`reasoning: { effort: "none" }`, `temperature: 0.2`) via OpenRouter to localize metadata, `faq`, structured segments/regions, optional methodology JSON, and full HTML + a scannable country-specific market analysis section (`日本市場の詳細分析` / `Detaillierte Analyse des deutschen Marktes`).
- **URL Slugs:** Uses clean English ASCII slugs (`{englishSlug}-{id}`) for `ja` and German ASCII transliteration (`ä→ae`, `ö→oe`, `ü→ue`, `ß→ss`) for `de`.
- **Quality Gates:** Retries automatically on untranslated `marketKeyword`, missing kana, Simplified Chinese character leakage in `ja`, `segments_json`/`regionData_json`/`faq` schema mismatches, or truncated HTML.

```bash
# Direct translation CLI (scripts/translate_reports.js)
npm run translate -- 6
node scripts/translate_reports.js 6 --dry-run
node scripts/translate_reports.js --ids=447618
node scripts/translate_reports.js --ids=447618 --locale=ja

# Via cron worker CLI (FIFO queue, restricted to dir)
node scripts/cron_worker.js --translate --dry-run
node scripts/cron_worker.js dir 6 --translate

# Via HTTP API (server.js)
curl -X POST http://localhost:4000/api/translate \
  -H "Authorization: Bearer your_api_secret_here" \
  -H "Content-Type: application/json" \
  -d '{"prefix":"dir","limit":6}'
```

---

## 📝 3. Direct Publishing / Updating Commands (`scripts/publish_new_report.js`)

Used to test, debug, update, or publish specific reports directly:

```bash
# Syntax: node scripts/publish_new_report.js <prefix> [limit] [id] [segmentsJSON] [flags]

# 1. Publish 1 new report (Tier 1/2 Long-Tail priority)
node scripts/publish_new_report.js dim 1 --mode=new

# 2. Update/refresh 3 aging (>3 months) reports with volume
node scripts/publish_new_report.js amr 3 --mode=update

# 3. Publish/update a SPECIFIC report by ID
node scripts/publish_new_report.js dim 1 12345

# 4. Publish with custom segments
node scripts/publish_new_report.js dim 1 null '["Software", "Hardware"]'

# 5. Skip GSCKeywords priority check
node scripts/publish_new_report.js dim 5 --mode=new --skip-gsc

# 6. Explicitly specify provider or model
node scripts/publish_new_report.js dim 1 --openrouter
node scripts/publish_new_report.js dim 1 --provider=openrouter --model=deepseek/deepseek-v4.1-flash-1017
```

---

## 📊 4. Search Volume & `keyword_metrics` Pipeline

Global Google Ads search volume data (12-month average `search_volume`, `latest_volume`, `cpc`, `competition`, bids, and SEO `tier`) is stored in a standalone lookup table **`keyword_metrics`** (indexed on `keyword`, `search_volume`, and `tier`). Report tables join dynamically on `r."marketKeyword" = km.keyword` without requiring foreign key constraints.

### SEO Tier Definitions
- **`Tier 1 (Core Volume >= 100)`**: High/steady monthly search volume ($\ge 100$).
- **`Tier 2 (High-Intent B2B Gem)`**: Lower volume ($< 100$) with strong commercial CPC.
- **`Low Volume (10-90)`**: Long-tail niche volume ($10\text{–}90$).
- **`Worthless (0 Volume & 0 CPC)`**: Zero search volume and \$0 CPC.

### Pipeline Scripts
1. **Extract & Deduplicate Keywords** across all 10 legacy tables + `keyword_data` into `data/unique_keywords.txt`:
   ```bash
   node scripts/extract_unique_keywords.js
   ```
2. **Fetch Global Search Volumes via DataForSEO Batch Queue** (`data/all_keywords_metrics.csv`):
   ```bash
   # Submit keywords in 1,000-keyword batches (handles Google Ads sanitization)
   node scripts/process_keyword_search_volume.js --submit
   # Optional limit & skip: node scripts/process_keyword_search_volume.js --submit 800000 --skip 100000

   # Collect completed batch results into data/all_keywords_metrics.csv
   node scripts/process_keyword_search_volume.js --collect
   ```
3. **Bulk Import CSV into PostgreSQL (`keyword_metrics`)**:
   Uses deterministic keyword-sorted 10,000-row `UNNEST` batches with `ON CONFLICT (keyword) DO UPDATE` (zero deadlocks, resumable):
   ```bash
   node scripts/import_metrics_to_db.js
   ```

### Useful SQL Inspection Queries
```sql
-- Tier breakdown for a legacy publisher (e.g. amr_report)
SELECT
  COALESCE(km.tier, 'Unmatched / Not in Metrics') AS tier,
  COUNT(*) AS report_count,
  ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 2) AS percentage
FROM amr_report r
LEFT JOIN keyword_metrics km ON r."marketKeyword" = km.keyword
GROUP BY COALESCE(km.tier, 'Unmatched / Not in Metrics')
ORDER BY report_count DESC;

-- Volume breakdown for a new publisher (e.g. imd)
SELECT
  r.active,
  COALESCE(km.tier, 'Unmatched / Not in Metrics') AS tier,
  COUNT(*) AS count
FROM "report" r
LEFT JOIN keyword_metrics km ON r."marketKeyword" = km.keyword
WHERE r.publisher_code = 'imd'
GROUP BY r.active, COALESCE(km.tier, 'Unmatched / Not in Metrics')
ORDER BY r.active, count DESC;
```

---

## 🔍 5. GSC, Gap & Maintenance Scripts

### Sync Google Search Console Keywords
Fetches and syncs search console keywords to `GSCKeywords`:
```bash
npm run sync-keywords
# or
node scripts/sync_gsc_keywords.js
```

### Publish from GSC Queue
```bash
npm run publish-gsc
```

### GSC Keyword & Page Snapshot Tracking (`scripts/gap_finder.js`)
Captures weekly & on-demand Google Search Console rank, impression, click, and CTR snapshots across **all 12 publishers** (`PUBLISHER_SITES` in `scripts/constants.js`) and persists them to PostgreSQL:

- **Dual Rolling Windows (`7d` & `28d`):**
  - **`7d` (7-Day Pulse):** Captures short-term rank jumps, drops, and non-overlapping weekly clicks/impressions.
  - **`28d` (28-Day Baseline):** Smooths monthly rank averages and retains lower-volume niche B2B queries.
  - Accounts for GSC's 2-day reporting lag (`endDate = today - 2 days`) and paginates `searchanalytics.query` in `25,000`-row batches (`dataState: "all"`).
- **Canonical Page Grouping (`seo_tracked_page`):**
  - Filters `/reports/` and `/{locale}/reports/` URLs, normalizes `(publisher_code, canonical_path)`, extracts `locale` + `slug`, and aggregates keyword clusters into page-level snapshots (`seo_page_snapshot`) without modifying `report` or `{prefix}_report` tables.
- **PostgreSQL Tables (`D:\ama\amr\prisma\schema.prisma`):**
  - `seo_snapshot_run`: Audit log of `WEEKLY_CRON` and `MANUAL` runs.
  - `seo_tracked_page`: Canonical report pages with rolled-up `keyword_count`, `best_position`, `weighted_avg_position`, `avg_position_delta`, `total_impressions`, `total_clicks`, `page_ctr`, and 8-point `recent_series`.
  - `seo_tracked_keyword`: Per `(page_id, normalized_keyword)` tracking with deltas, `is_cannibalized`, `is_new_in_latest`, and 8-point `recent_positions`.
  - `seo_keyword_snapshot` & `seo_page_snapshot`: Idempotent time-series tables keyed by `(..., snapshot_date, window_days)`.
- **Automatic Retention Cleanup (post-`COMPLETED` runs only):**
  - Prunes `seo_keyword_snapshot` and inactive `seo_tracked_keyword` rows older than **90 days**.
  - Prunes `seo_page_snapshot`, orphan `seo_tracked_page`, and `seo_snapshot_run` rows older than **180 days**.
- **Weekly Schedule & HTTP Trigger:**
  - Embedded in `scripts/cron_worker.js`: runs automatically every **Monday at 02:00 UTC** (`SNAPSHOT_CRON_DAY_UTC=1`, `SNAPSHOT_CRON_HOUR_UTC=2`).
  - HTTP endpoints on `server.js`: `POST /api/snapshot` (authenticated via `API_SECRET_KEY` / `DASHBOARD_API_KEY`) and `GET /api/snapshot/status`.
- **Dashboard (`D:\ama\amr\app\v2\admin\rank-tracker` — route `/v2/admin/rank-tracker`):**
  - Three modes backed by `/api/seo-analyser/*` (`snapshots`, `pages/[id]`, `keywords/[id]`, `cohort`, `runs`):
    1. **By Report Page:** Grouped page performance with expandable ranking keywords & `PageDrawer`.
    2. **By Keyword:** Individual query rank, deltas, sparklines, low-CTR & cannibalization flags & `KeywordDrawer`.
    3. **Top-N Cohort Compare:** Lock the Top `N` pages (`1`–`5,000`) from a chosen baseline snapshot and track how those exact pages perform across all other snapshots.

```bash
# Run full 7d + 28d snapshot across all 12 publishers + retention cleanup
npm run snapshot
# or
node scripts/gap_finder.js --all

# Single publisher or single window
node scripts/gap_finder.js --publisher=dir --windows=28

# Dry run (fetches GSC & prints counts without writing to PostgreSQL)
node scripts/gap_finder.js --publisher=dir --windows=28 --dry-run

# Optional flags: --no-cleanup, --json, --cleanup-days=90, --page-cleanup-days=180
```

### Gap Fixer (Legacy CLI)
```bash
node scripts/gap_fixer.js
```

### Legacy Keyword Metrics Script
```bash
node scripts/get_keyword_metrics.js
```

---

## 🗺️ 6. Sitemap Generation & Indexing Policy

- **Do NOT bulk-submit to the Google Indexing API:** Google restricts the Indexing API to `JobPosting` and `BroadcastEvent` pages and caps projects at 200/day. At 2,112 reports/day, discovery relies on **XML Sitemaps (`<lastmod>` = `"updatedAt"`)** and internal linking.
- **On-Demand CLI Command:**
  ```bash
  npm run sitemap
  # or
  node scripts/cron_worker.js --sitemap
  ```
- **Automated Daily Schedule:** Triggers **automatically twice daily** at **02:00 AM** and **02:00 PM** local server time.
- **Trigger via HTTP API:**
  ```bash
  curl -X POST http://localhost:3000/api/sitemap/generate
  # With authorization header if API_SECRET is configured:
  curl -X POST http://localhost:3000/api/sitemap/generate \
    -H "Authorization: Bearer your_api_secret_here"
  ```
- **Next.js Generator Endpoint:** `SITEMAP_API_URL` (defaults to `http://localhost:3000/api/v5/report/sitemap/generate`).

---

## 📋 7. Publisher Schedule & Capacity Reference

Total scheduled throughput: **88 reports/hour** (**2,112 slots/day** = 1,056 across 12 Update hours + 1,056 across 12 New Publish hours).

| Prefix | Type | Designated Minute | Limit / Hour | Max Updates / Day *(12 hrs)* | Max New / Day *(12 hrs)* | Total / Day |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`amr`** | Legacy (`amr_report`) | `:05` | 8 | 96 | 96 | 192 |
| **`mra`** | Legacy (`mra_report`) | `:10` | 8 | 96 *(auto-fallback if 0)* | 96 | 192 |
| **`dim`** | Legacy (`dim_report`) | `:15` | 12 | 144 | 144 | 288 |
| **`dir`** | Legacy (`dir_report`) | `:20` | 16 | 192 | 192 | 384 |
| **`sdi`** | Legacy (`sdi_report`) | `:25` | 6 | 72 | 72 | 144 |
| **`miq`** | Legacy (`miq_report`) | `:30` | 6 | 72 | 72 | 144 |
| **`pmr`** | Legacy (`pmr_report`) | `:35` | 8 | 96 | 96 | 192 |
| **`mpu`** | Legacy (`mpu_report`) | `:40` | 6 | 72 | 72 | 144 |
| **`idi`** | Legacy (`idi_report`) | `:45` | 6 | 72 | 72 | 144 |
| **`rih`** | Legacy (`rih_report`) | `:50` | 6 | 72 *(auto-fallback if 0)* | 72 | 144 |
| **`imd`** | New (`report`) | `:55` | 4 | 48 *(auto-fallback if 0)* | 48 | 96 |
| **`ira`** | New (`report`) | `:55` | 2 | 24 *(auto-fallback if 0)* | 24 | 48 |

#### Translation Schedule (`dir` Only)
| Prefix | Target Locales | Designated Minutes | Limit / Run | Max Reports / Hour | Max Reports / Day |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`dir`** | `ja`, `de` | `:13`, `:27`, `:43` | 6 | 18 | 432 *(864 localized pages)* |

*Note: Pending optional DB optimization — adding partial indexes `ON "<prefix>_report" ("updatedAt" ASC) WHERE active = true` on legacy tables will further speed up `"update"` mode queries.*

---

## ⚙️ 8. Environment Variables (`.env`)

Essential variables for PostgreSQL, AI providers, DataForSEO, and automation:

```env
DATABASE_URL=postgresql://user:password@host:5432/postgres

AI_PROVIDER=openrouter
OPENROUTER_MODEL=deepseek/deepseek-v4.1-flash-1017
TRANSLATE_OPENROUTER_MODEL=deepseek/deepseek-v4.1-flash-1017
OPENROUTER_API_KEY=your_openrouter_api_key_here

# DataForSEO (Keyword Search Volume Pipeline)
DATAFORSEO_LOGIN=your_dataforseo_login
DATAFORSEO_PASSWORD=your_dataforseo_password

# Optional OpenRouter Tuning
# OPENROUTER_PROVIDER_ORDER=DeepInfra
# OPENROUTER_ALLOW_FALLBACKS=true
# OPENROUTER_REASONING_EFFORT=none

# Headless browser mode (default: true)
# HEADLESS=true

# GSC Snapshot Cron & Retention Tuning (optional)
# SNAPSHOT_CRON_DAY_UTC=1
# SNAPSHOT_CRON_HOUR_UTC=2
# SEO_KEYWORD_RETENTION_DAYS=90
# SEO_PAGE_RETENTION_DAYS=180
# API_SECRET_KEY=seo-secret-key-2026
```
