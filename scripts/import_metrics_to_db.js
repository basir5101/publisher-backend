import fs from "fs";
import path from "path";
import readline from "readline";
import pool from "./db.js";

const DEFAULT_CSV_PATH = path.join(process.cwd(), "data", "all_keywords_metrics.csv");
const BATCH_SIZE = 10000;

function parseCsvLine(line) {
  const row = [];
  let inQuotes = false;
  let curr = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') {
        curr += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === "," && !inQuotes) {
      row.push(curr);
      curr = "";
    } else {
      curr += c;
    }
  }
  row.push(curr);
  return row;
}

function parseRecord(cols) {
  const keyword = (cols[0] || "").trim();
  if (!keyword) return null;

  const searchVolume = parseInt(cols[1], 10) || 0;
  const latestVolume = parseInt(cols[2], 10) || 0;
  const cpc = parseFloat(cols[3]) || 0.0;

  // Handle competition column which may contain "LOW", "MEDIUM", "HIGH" or numbers
  let rawComp = (cols[4] || "").trim().toUpperCase();
  let compLevel = (cols[5] || "").trim().replace(/^"|"$/g, "").toUpperCase();
  let competition = 0.0;

  if (["LOW", "MEDIUM", "HIGH"].includes(rawComp)) {
    compLevel = rawComp;
    competition = compLevel === "HIGH" ? 0.9 : compLevel === "MEDIUM" ? 0.5 : 0.2;
  } else {
    const parsed = parseFloat(rawComp);
    if (!isNaN(parsed)) competition = parsed;
  }

  if (!compLevel || compLevel === '""' || compLevel === "NONE") {
    compLevel = "NONE";
  }

  const lowTopBid = parseFloat(cols[6]) || 0.0;
  const highTopBid = parseFloat(cols[7]) || 0.0;
  const tier = (cols[8] || "").trim().replace(/^"|"$/g, "") || null;

  return {
    keyword,
    searchVolume,
    latestVolume,
    cpc,
    competition,
    compLevel,
    lowTopBid,
    highTopBid,
    tier,
  };
}

async function executeBatchWithRetry(batchItems, maxRetries = 3) {
  if (batchItems.length === 0) return 0;

  // Sort items deterministically by keyword to prevent any index deadlock
  batchItems.sort((a, b) => (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0));

  const keywords = [];
  const searchVolumes = [];
  const latestVolumes = [];
  const cpcs = [];
  const competitions = [];
  const compLevels = [];
  const lowBids = [];
  const highBids = [];
  const tiers = [];
  const updatedAts = [];

  const now = new Date();
  for (const item of batchItems) {
    keywords.push(item.keyword);
    searchVolumes.push(item.searchVolume);
    latestVolumes.push(item.latestVolume);
    cpcs.push(item.cpc);
    competitions.push(item.competition);
    compLevels.push(item.compLevel);
    lowBids.push(item.lowTopBid);
    highBids.push(item.highTopBid);
    tiers.push(item.tier);
    updatedAts.push(now);
  }

  const query = `
    INSERT INTO keyword_metrics (
      keyword, search_volume, latest_volume, cpc, competition,
      competition_level, low_top_bid, high_top_bid, tier, "updatedAt"
    )
    SELECT * FROM UNNEST(
      $1::text[],
      $2::int[],
      $3::int[],
      $4::numeric[],
      $5::float8[],
      $6::text[],
      $7::numeric[],
      $8::numeric[],
      $9::text[],
      $10::timestamp[]
    )
    ON CONFLICT (keyword) DO UPDATE SET
      search_volume = EXCLUDED.search_volume,
      latest_volume = EXCLUDED.latest_volume,
      cpc = EXCLUDED.cpc,
      competition = EXCLUDED.competition,
      competition_level = EXCLUDED.competition_level,
      low_top_bid = EXCLUDED.low_top_bid,
      high_top_bid = EXCLUDED.high_top_bid,
      tier = EXCLUDED.tier,
      "updatedAt" = EXCLUDED."updatedAt";
  `;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await pool.query(query, [
        keywords,
        searchVolumes,
        latestVolumes,
        cpcs,
        competitions,
        compLevels,
        lowBids,
        highBids,
        tiers,
        updatedAts,
      ]);
      return batchItems.length;
    } catch (err) {
      if (attempt === maxRetries) throw err;
      console.warn(`\n⚠️ Batch retry ${attempt}/${maxRetries} after error: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function main() {
  const csvFile =
    process.argv[2] && !process.argv[2].startsWith("-")
      ? path.resolve(process.argv[2])
      : DEFAULT_CSV_PATH;

  if (!fs.existsSync(csvFile)) {
    console.error(`❌ CSV file not found: ${csvFile}`);
    process.exit(1);
  }

  console.log("=======================================================");
  console.log("🚀 BULK IMPORT KEYWORDS INTO POSTGRESQL (keyword_metrics)");
  console.log(`📂 Source File:   ${csvFile}`);
  console.log(`📦 Batch Size:    ${BATCH_SIZE.toLocaleString()} rows`);
  console.log("⚡ Mode:          Deterministic Sequential Pipeline (Zero Deadlocks)");
  console.log("=======================================================\n");

  const startTime = Date.now();
  let totalLinesRead = 0;
  let totalUploaded = 0;
  let currentBatchMap = new Map();

  const fileStream = fs.createReadStream(csvFile);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  const printProgress = () => {
    const elapsedSec = (Date.now() - startTime) / 1000 || 1;
    const rate = Math.round(totalUploaded / elapsedSec);
    process.stdout.write(
      `\r⏳ Processed: ${totalUploaded.toLocaleString()} / 890,000 rows | Rate: ${rate.toLocaleString()} rows/sec | Elapsed: ${Math.round(
        elapsedSec
      )}s`
    );
  };

  for await (const line of rl) {
    totalLinesRead++;
    if (totalLinesRead === 1) continue; // Skip header

    const cols = parseCsvLine(line);
    if (cols.length < 8) continue;

    const record = parseRecord(cols);
    if (!record) continue;

    currentBatchMap.set(record.keyword, record);

    if (currentBatchMap.size >= BATCH_SIZE) {
      const batchItems = Array.from(currentBatchMap.values());
      currentBatchMap.clear();

      const inserted = await executeBatchWithRetry(batchItems);
      totalUploaded += inserted;
      printProgress();
    }
  }

  // Flush remaining
  if (currentBatchMap.size > 0) {
    const batchItems = Array.from(currentBatchMap.values());
    currentBatchMap.clear();

    const inserted = await executeBatchWithRetry(batchItems);
    totalUploaded += inserted;
    printProgress();
  }

  const totalTimeSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log("\n\n=======================================================");
  console.log("✅ BULK IMPORT COMPLETED SUCCESSFULLY!");
  console.log(`📊 Total Lines Read:  ${(totalLinesRead - 1).toLocaleString()}`);
  console.log(`💾 Total Uploaded:    ${totalUploaded.toLocaleString()} keywords`);
  console.log(`⏱️ Total Time:        ${totalTimeSec} seconds`);
  console.log("=======================================================");

  // Verify DB state
  try {
    const countRes = await pool.query("SELECT COUNT(*) AS total FROM keyword_metrics;");
    const volStatsRes = await pool.query(`
      SELECT 
        COUNT(*) FILTER (WHERE search_volume = 0) AS zero_volume_count,
        COUNT(*) FILTER (WHERE search_volume > 0 AND search_volume < 100) AS low_volume_count,
        COUNT(*) FILTER (WHERE search_volume >= 100) AS core_volume_count,
        MAX(search_volume) as max_volume,
        ROUND(AVG(search_volume), 2) as avg_volume
      FROM keyword_metrics;
    `);

    console.log(`\n🔍 Current total rows in keyword_metrics: ${parseInt(countRes.rows[0].total, 10).toLocaleString()}`);
    console.log("\n📊 Search Volume Distribution in Database:");
    console.table(volStatsRes.rows);

    const sampleRes = await pool.query(`
      SELECT keyword, search_volume, latest_volume, cpc, competition, competition_level, tier 
      FROM keyword_metrics 
      WHERE search_volume >= 10000 
      ORDER BY search_volume DESC 
      LIMIT 5;
    `);
    console.log("\n🔥 Top 5 High-Volume Keywords Sample:");
    console.table(sampleRes.rows);
  } catch (err) {
    console.error("Warning: could not verify stats:", err.message);
  } finally {
    await pool.end();
  }
}

main().catch(async (err) => {
  console.error("\n❌ Fatal error during import:", err);
  await pool.end();
  process.exit(1);
});
