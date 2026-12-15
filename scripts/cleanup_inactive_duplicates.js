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

const SCAN_CHUNK_SIZE = 50000;
const DELETE_CHUNK_SIZE = 2000;

function parseArgs(argv) {
  const getVal = (prefix) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
  };

  return {
    all: argv.includes("--all"),
    publisher: (getVal("--publisher=") || "dir").toLowerCase(),
    matchMode: (getVal("--match=") || "canonical").toLowerCase(), // exact | canonical
    scope: (getVal("--scope=") || "all").toLowerCase(), // all | vs-active
    execute: argv.includes("--execute"),
    exportCsv: argv.includes("--export=csv") || argv.includes("--export"),
    sampleLimit: Math.max(1, parseInt(getVal("--sample=") || "15", 10) || 15),
    maxDelete: getVal("--max-delete=")
      ? Math.max(1, parseInt(getVal("--max-delete="), 10) || 0)
      : null,
  };
}

function getTopicKey(keyword, matchMode) {
  if (!keyword || typeof keyword !== "string") return "";
  if (matchMode === "exact") {
    const variants = getKeywordMatchVariants(keyword);
    // variants[1] is the lowercased string without trailing "market(s)"
    return variants[1] || variants[0] || "";
  }
  // Keep multi-word parenthetical qualifiers like "(Food and Beverages)" distinct;
  // only strip short single-token acronyms like "(DAM)", "(BMC)", "(EHM)"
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

/**
 * Keyset-paginated scan of active + inactive reports (id, active, marketKeyword).
 * Uses low memory even on 1M+ row tables.
 */
async function scanPublisherReports(publisherCode) {
  const isNew = isNewPublisher(publisherCode);
  const rows = [];

  if (isNew) {
    let lastId = 0n;
    while (true) {
      const res = await pool.query(
        `
        SELECT id::text AS id, active, "marketKeyword"
        FROM "report"
        WHERE publisher_code = $1
          AND id > $2::bigint
          AND "marketKeyword" IS NOT NULL
          AND TRIM("marketKeyword") <> ''
        ORDER BY id ASC
        LIMIT $3
        `,
        [publisherCode, lastId.toString(), SCAN_CHUNK_SIZE],
      );
      if (res.rows.length === 0) break;
      for (const r of res.rows) rows.push(r);
      lastId = BigInt(res.rows[res.rows.length - 1].id);
      if (res.rows.length < SCAN_CHUNK_SIZE) break;
    }
    return rows;
  }

  let lastId = 0;
  while (true) {
    const res = await pool.query(
      `
      SELECT id, active, "marketKeyword"
      FROM "${publisherCode}_report"
      WHERE id > $1
        AND "marketKeyword" IS NOT NULL
        AND TRIM("marketKeyword") <> ''
      ORDER BY id ASC
      LIMIT $2
      `,
      [lastId, SCAN_CHUNK_SIZE],
    );
    if (res.rows.length === 0) break;
    for (const r of res.rows) rows.push(r);
    lastId = Number(res.rows[res.rows.length - 1].id);
    if (res.rows.length < SCAN_CHUNK_SIZE) break;
  }
  return rows;
}

/**
 * Fetch keyword_metrics search_volume only for candidate keywords in multi-draft groups
 * so we keep whichever inactive draft actually matches keyword_metrics volume.
 */
async function fetchMetricsLookup(keywords) {
  const map = new Map();
  const unique = Array.from(new Set(keywords.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 10000) {
    const chunk = unique.slice(i, i + 10000);
    const res = await pool.query(
      `
      SELECT keyword, COALESCE(search_volume, 0)::int AS search_volume
      FROM keyword_metrics
      WHERE keyword = ANY($1::text[])
      `,
      [chunk],
    );
    for (const r of res.rows) {
      map.set(r.keyword, r.search_volume);
    }
  }
  return map;
}

function scoreDraftForKeep(row, metricsMap) {
  const kw = String(row.marketKeyword || "").trim();
  const vol = metricsMap.get(kw) || 0;
  const hasMarketSuffix = /\bmarket$/i.test(kw) ? 1 : 0;
  const cleanPrefix = /^(?:global|growth\s+in|trends\s+in)\s+/i.test(kw) ? 0 : 1;
  // Prefer: positive search_volume > has "Market" suffix > no filler prefix > shorter cleaner kw > higher ID
  return { vol, hasMarketSuffix, cleanPrefix, negLen: -kw.length, id: BigInt(row.id) };
}

function compareKeepCandidate(a, b, metricsMap) {
  const sa = scoreDraftForKeep(a, metricsMap);
  const sb = scoreDraftForKeep(b, metricsMap);
  if (sb.vol !== sa.vol) return sb.vol - sa.vol;
  if (sb.hasMarketSuffix !== sa.hasMarketSuffix) {
    return sb.hasMarketSuffix - sa.hasMarketSuffix;
  }
  if (sb.cleanPrefix !== sa.cleanPrefix) {
    return sb.cleanPrefix - sa.cleanPrefix;
  }
  if (sb.negLen !== sa.negLen) {
    return sb.negLen - sa.negLen;
  }
  return sb.id > sa.id ? 1 : sb.id < sa.id ? -1 : 0;
}

async function analyzeInactiveDuplicates(publisherCode, rows, options) {
  const activeKeyToKeeper = new Map();
  const inactiveByKey = new Map();

  let activeCount = 0;
  let inactiveCount = 0;

  for (const r of rows) {
    const key = getTopicKey(r.marketKeyword, options.matchMode);
    if (!key) continue;

    if (r.active) {
      activeCount++;
      if (!activeKeyToKeeper.has(key)) {
        activeKeyToKeeper.set(key, r);
      }
    } else {
      inactiveCount++;
      if (!inactiveByKey.has(key)) {
        inactiveByKey.set(key, []);
      }
      inactiveByKey.get(key).push(r);
    }
  }

  // Collect keywords from multi-draft groups without an active report to preserve search_volume ties
  const tieBreakKeywords = [];
  if (options.scope === "all") {
    for (const [key, list] of inactiveByKey.entries()) {
      if (!activeKeyToKeeper.has(key) && list.length > 1) {
        for (const r of list) tieBreakKeywords.push(String(r.marketKeyword).trim());
      }
    }
  }

  const metricsMap =
    tieBreakKeywords.length > 0 ? await fetchMetricsLookup(tieBreakKeywords) : new Map();

  const toDelete = []; // { id, marketKeyword, reason, keeperId, keeperKeyword }
  let dupOfActiveCount = 0;
  let dupOfInactiveCount = 0;

  for (const [key, list] of inactiveByKey.entries()) {
    const activeKeeper = activeKeyToKeeper.get(key);

    if (activeKeeper) {
      for (const r of list) {
        dupOfActiveCount++;
        toDelete.push({
          id: String(r.id),
          marketKeyword: r.marketKeyword,
          reason: "DUP_OF_ACTIVE",
          keeperId: String(activeKeeper.id),
          keeperKeyword: activeKeeper.marketKeyword,
        });
      }
      continue;
    }

    if (options.scope === "all" && list.length > 1) {
      list.sort((a, b) => compareKeepCandidate(a, b, metricsMap));
      const keeper = list[0];
      for (let i = 1; i < list.length; i++) {
        dupOfInactiveCount++;
        toDelete.push({
          id: String(list[i].id),
          marketKeyword: list[i].marketKeyword,
          reason: "DUP_OF_INACTIVE",
          keeperId: String(keeper.id),
          keeperKeyword: keeper.marketKeyword,
        });
      }
    }
  }

  return {
    publisher: publisherCode,
    activeCount,
    inactiveCount,
    uniqueInactiveTopics: inactiveByKey.size,
    dupOfActiveCount,
    dupOfInactiveCount,
    totalToDelete: toDelete.length,
    remainingInactive: inactiveCount - toDelete.length,
    toDelete,
  };
}

async function deleteInactiveIds(publisherCode, idsToDelete) {
  if (!idsToDelete || idsToDelete.length === 0) return 0;
  const isNew = isNewPublisher(publisherCode);
  let deleted = 0;

  for (let i = 0; i < idsToDelete.length; i += DELETE_CHUNK_SIZE) {
    const chunk = idsToDelete.slice(i, i + DELETE_CHUNK_SIZE);
    let res;
    if (isNew) {
      res = await pool.query(
        `
        DELETE FROM "report"
        WHERE publisher_code = $1
          AND active = false
          AND id = ANY($2::bigint[])
        `,
        [publisherCode, chunk],
      );
    } else {
      const intChunk = chunk.map((id) => parseInt(id, 10)).filter((n) => !Number.isNaN(n));
      if (intChunk.length === 0) continue;
      res = await pool.query(
        `
        DELETE FROM "${publisherCode}_report"
        WHERE active = false
          AND id = ANY($1::int[])
        `,
        [intChunk],
      );
    }
    deleted += res.rowCount || 0;
    if (i + DELETE_CHUNK_SIZE < idsToDelete.length && deleted % 10000 === 0) {
      console.log(`   🗑️ Deleted ${deleted}/${idsToDelete.length} inactive duplicates...`);
    }
  }

  return deleted;
}

function writeDeletionCsv(allDeletedRows, label) {
  const reportsDir = path.resolve(__dirname, "..", "reports");
  if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
  const dateStr = new Date().toISOString().slice(0, 10);
  const outPath = path.join(reportsDir, `inactive-duplicates-${label}-${dateStr}.csv`);
  const headers = [
    "publisher",
    "delete_id",
    "delete_keyword",
    "reason",
    "kept_id",
    "kept_keyword",
  ];
  const lines = [headers.join(",")];
  for (const r of allDeletedRows) {
    lines.push(
      [r.publisher, r.id, r.marketKeyword, r.reason, r.keeperId, r.keeperKeyword]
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
    `🧹 Inactive Report Duplicate Cleaner (${options.execute ? "LIVE DELETE MODE" : "DRY RUN — NO CHANGES"})`,
  );
  console.log(
    `⚙️  Options: publishers=${options.all ? "ALL (12)" : options.publisher}, match=${options.matchMode}, scope=${options.scope}${options.maxDelete ? `, maxDelete=${options.maxDelete}` : ""}`,
  );

  const exportRows = [];
  let grandTotalDeleted = 0;

  for (const site of targets) {
    const t0 = Date.now();
    console.log(`\n============================================================`);
    console.log(`🌐 Scanning ${site.publisherCode.toUpperCase()} (${site.domain})...`);

    const rows = await scanPublisherReports(site.publisherCode);
    const analysis = await analyzeInactiveDuplicates(site.publisherCode, rows, options);

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `   ⏱️  Scanned ${rows.length.toLocaleString()} rows in ${elapsed}s (Active: ${analysis.activeCount.toLocaleString()}, Inactive: ${analysis.inactiveCount.toLocaleString()})`,
    );
    console.log(
      `   🔍 Duplicate active=false rows found: ${analysis.totalToDelete.toLocaleString()} (Already active: ${analysis.dupOfActiveCount.toLocaleString()}, Extra inactive drafts: ${analysis.dupOfInactiveCount.toLocaleString()})`,
    );
    console.log(
      `   ✅ Clean inactive drafts kept: ${analysis.remainingInactive.toLocaleString()}`,
    );

    if (analysis.toDelete.length > 0) {
      console.log(`   📌 Sample deletions (up to ${options.sampleLimit}):`);
      analysis.toDelete.slice(0, options.sampleLimit).forEach((item, idx) => {
        console.log(
          `      ${idx + 1}. [${item.reason}] DEL ID ${item.id} ("${item.marketKeyword}") -> kept ID ${item.keeperId} ("${item.keeperKeyword}")`,
        );
      });
    }

    const candidates = options.maxDelete
      ? analysis.toDelete.slice(0, options.maxDelete)
      : analysis.toDelete;

    for (const item of candidates) {
      exportRows.push({ publisher: site.publisherCode, ...item });
    }

    if (options.execute && candidates.length > 0) {
      console.log(
        `   🚀 Deleting ${candidates.length.toLocaleString()} duplicate inactive rows (WHERE active = false)...`,
      );
      const deleted = await deleteInactiveIds(
        site.publisherCode,
        candidates.map((c) => c.id),
      );
      grandTotalDeleted += deleted;
      console.log(`   🗑️ Deleted ${deleted.toLocaleString()} rows.`);
    }
  }

  if (options.exportCsv) {
    const label = options.all ? "all" : options.publisher;
    const csvPath = writeDeletionCsv(exportRows, label);
    console.log(`\n💾 Exported ${exportRows.length.toLocaleString()} rows to: ${csvPath}`);
  }

  if (options.execute) {
    console.log(`\n🎉 Done! Total duplicate inactive rows deleted: ${grandTotalDeleted.toLocaleString()}`);
  } else {
    console.log(
      `\nℹ️ Dry run finished — zero rows modified. Re-run with --execute to delete.`,
    );
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error("❌ Cleanup failed:", err);
  await pool.end().catch(() => {});
  process.exit(1);
});
