import fs from "fs";
import path from "path";
import readline from "readline";
import axios from "axios";
import dotenv from "dotenv";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const auth = {
  username: process.env.DATAFORSEO_LOGIN,
  password: process.env.DATAFORSEO_PASSWORD,
};

const DATA_DIR = path.join(__dirname, "..", "data");
const INPUT_CSV = path.join(DATA_DIR, "test_1000_keywords_live.csv");
const OUTPUT_CSV = path.join(DATA_DIR, "comparison_global_us_germany_1000.csv");

// 1. Read the 1,000 keywords & their Global metrics from the previous test
function loadGlobalKeywords() {
  if (!fs.existsSync(INPUT_CSV)) {
    throw new Error(`File not found: ${INPUT_CSV}`);
  }

  const lines = fs.readFileSync(INPUT_CSV, "utf-8").split("\n").filter(Boolean);
  const data = new Map(); // keyword -> global record

  // Skip header
  for (let i = 1; i < lines.length; i++) {
    // Parse CSV line safely (handles quotes)
    const match = lines[i].match(/"([^"]+)",([0-9.]+),([0-9.]+),([0-9.]+)/);
    if (match) {
      const kw = match[1];
      const avgVol = parseInt(match[2], 10) || 0;
      const cpc = parseFloat(match[4]) || 0;
      data.set(kw, { keyword: kw, globalVol: avgVol, globalCpc: cpc });
    }
  }

  console.log(`Loaded ${data.size} keywords with Global data from ${INPUT_CSV}`);
  return data;
}

// 2. Fetch live metrics for a specific geo location
async function fetchGeoMetrics(keywords, locationName, label) {
  console.log(`\n🚀 Fetching Live Metrics for ${label} (${locationName || "Worldwide"})...`);
  console.log(`   Batch size: ${keywords.length} keywords | Cost: $0.09`);

  const startTime = Date.now();
  const payload = {
    keywords: keywords,
    language_name: "English",
  };

  if (locationName) {
    payload.location_name = locationName;
  } else {
    payload.location_code = null;
  }

  const response = await axios({
    method: "post",
    url: "https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live",
    auth,
    data: [payload],
    headers: { "Content-Type": "application/json" },
    timeout: 60000,
  });

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
  const task = response.data?.tasks?.[0];

  if (!task || task.status_code !== 20000) {
    throw new Error(`DataForSEO returned error: ${task?.status_message || response.data?.status_message}`);
  }

  const items = task.result || [];
  console.log(`✔ Received ${items.length} keywords for ${label} in ${durationSec}s!`);

  const metricsMap = new Map();
  for (const item of items) {
    metricsMap.set(item.keyword, {
      vol: item.search_volume || 0,
      cpc: item.cpc || 0,
      comp: item.competition_level || "NONE",
    });
  }

  return metricsMap;
}

async function runComparison() {
  const globalData = loadGlobalKeywords();
  const keywordList = Array.from(globalData.keys());

  // 1. Fetch Germany
  const germanyMap = await fetchGeoMetrics(keywordList, "Germany", "GERMANY 🇩🇪");

  // 2. Fetch United States
  const usMap = await fetchGeoMetrics(keywordList, "United States", "UNITED STATES 🇺🇸");

  console.log("\n=======================================================");
  console.log("📊 COMPILING 3-WAY COMPARISON DATA...");
  console.log("=======================================================\n");

  const csvRows = [
    "keyword,global_volume,us_volume,germany_volume,us_share_pct,germany_share_pct,cpc_global,cpc_us,cpc_germany",
  ];

  const comparisonRows = [];

  let global100Plus = 0;
  let us100Plus = 0;
  let germany100Plus = 0;

  for (const [kw, g] of globalData) {
    const us = usMap.get(kw) || { vol: 0, cpc: 0, comp: "NONE" };
    const de = germanyMap.get(kw) || { vol: 0, cpc: 0, comp: "NONE" };

    if (g.globalVol >= 100) global100Plus++;
    if (us.vol >= 100) us100Plus++;
    if (de.vol >= 100) germany100Plus++;

    const usShare = g.globalVol > 0 ? ((us.vol / g.globalVol) * 100).toFixed(1) : "0.0";
    const deShare = g.globalVol > 0 ? ((de.vol / g.globalVol) * 100).toFixed(1) : "0.0";

    const cleanKw = kw.replace(/"/g, '""');
    csvRows.push(
      `"${cleanKw}",${g.globalVol},${us.vol},${de.vol},${usShare}%,${deShare}%,${g.globalCpc},${us.cpc},${de.cpc}`
    );

    comparisonRows.push({
      Keyword: kw.length > 30 ? kw.substring(0, 27) + "..." : kw,
      "Global Vol": g.globalVol,
      "US Vol": us.vol,
      "DE Vol": de.vol,
      "US Share": `${usShare}%`,
      "DE Share": `${deShare}%`,
      "DE CPC": `$${de.cpc.toFixed(2)}`,
    });
  }

  // Save CSV
  fs.writeFileSync(OUTPUT_CSV, csvRows.join("\n"), "utf-8");

  // Top 15 Keywords Ranked by Global Volume
  const top15 = [...comparisonRows].sort((a, b) => b["Global Vol"] - a["Global Vol"]).slice(0, 15);
  console.log("Top 15 Keywords: Global vs US vs Germany Comparison:");
  console.table(top15);

  console.log("\n=======================================================");
  console.log("📈 GEOGRAPHIC BREAKDOWN SUMMARY (1,000 KEYWORDS):");
  console.log("=======================================================");
  console.log(`Total Keywords Compared:                 ${globalData.size}`);
  console.log(`Keywords with >= 100/mo Volume:`);
  console.log(`  • 🌍 Global (Worldwide):              ${global100Plus} (${((global100Plus / globalData.size) * 100).toFixed(1)}%)`);
  console.log(`  • 🇺🇸 United States:                   ${us100Plus} (${((us100Plus / globalData.size) * 100).toFixed(1)}%)`);
  console.log(`  • 🇩🇪 Germany:                          ${germany100Plus} (${((germany100Plus / globalData.size) * 100).toFixed(1)}%)`);
  console.log(`\n💾 Saved detailed comparison CSV to:`);
  console.log(`   ${OUTPUT_CSV}`);
  console.log("=======================================================\n");
}

runComparison().catch((err) => {
  if (err.response?.data) {
    console.error("\n❌ API Error:", JSON.stringify(err.response.data, null, 2));
  } else {
    console.error("\n❌ Error:", err.message);
  }
});
