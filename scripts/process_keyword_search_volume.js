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
const INPUT_FILE = path.join(DATA_DIR, "unique_keywords.txt");
const PENDING_TASKS_FILE = path.join(DATA_DIR, "pending_dataforseo_tasks.json");
const COMPLETED_TASKS_FILE = path.join(DATA_DIR, "completed_dataforseo_tasks.json");
const CSV_OUTPUT_FILE = path.join(DATA_DIR, "all_keywords_metrics.csv");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Greek letters map
const GREEK_MAP = {
  "α": "alpha", "Α": "alpha",
  "β": "beta",  "Β": "beta",
  "γ": "gamma", "Γ": "gamma",
  "δ": "delta", "Δ": "delta",
  "ε": "epsilon","Ε": "epsilon",
  "θ": "theta", "Θ": "theta",
  "κ": "kappa", "Κ": "kappa",
  "λ": "lambda","Λ": "lambda",
  "μ": "micro", "Μ": "micro",
  "ω": "omega", "Ω": "omega",
  "±": "+/-",
};

// Sanitize keyword for Google Ads API
function sanitizeKeyword(kw) {
  if (!kw) return "";

  // 1. Convert Greek letters to English (e.g. β-Defensin -> beta-Defensin)
  let cleaned = kw;
  for (const [greek, eng] of Object.entries(GREEK_MAP)) {
    if (cleaned.includes(greek)) {
      cleaned = cleaned.split(greek).join(eng);
    }
  }

  // 2. Clean punctuation
  cleaned = cleaned
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/&/g, "and")
    .replace(/[,!@%^()={};~<>?\\|#*+\[\]\/:"_]/g, " ") // replace illegal punctuation with space
    .replace(/[^\x20-\x7E]/g, "")                     // remove any other non-ASCII symbols
    .replace(/\s+/g, " ")                             // collapse multiple spaces
    .trim();

  // 3. Strip any LEADING or TRAILING hyphens/dots/symbols (CRITICAL: Google Ads rejects keywords starting with '-')
  cleaned = cleaned.replace(/^[^a-zA-Z0-9]+/, "").replace(/[^a-zA-Z0-9)]+$/, "").trim();

  // 4. Google Ads rule: Max 10 words per keyword
  const words = cleaned.split(" ");
  if (words.length > 10) {
    cleaned = words.slice(-10).join(" ");
  }

  // 5. Google Ads rule: Max 80 characters
  if (cleaned.length > 80) {
    cleaned = cleaned.substring(0, 80).trim();
  }

  // 6. Ensure it does not start with a hyphen or be too short
  if (cleaned.startsWith("-") || cleaned.length < 2) {
    return "";
  }

  return cleaned;
}

// Classify SEO value based on volume and commercial intent (CPC)
function classifySEOTier(volume, cpc) {
  if (volume >= 100) return "Tier 1 (Core Volume >= 100)";
  if (volume >= 20 && cpc >= 0.50) return "Tier 2 (High-Intent B2B Gem)";
  if (volume === 0 && (!cpc || cpc === 0)) return "Worthless (0 Volume & 0 CPC)";
  return "Low Volume (10-90)";
}

// Check current user balance on DataForSEO
async function getAccountBalance() {
  try {
    const res = await axios.get("https://api.dataforseo.com/v3/appendix/user_data", { auth });
    const balance = res.data?.tasks?.[0]?.result?.[0]?.money?.balance ?? 0;
    return balance;
  } catch (err) {
    console.error("Warning: could not fetch account balance:", err.message);
    return null;
  }
}

/**
 * 1. Submit keywords in unique_keywords.txt to DataForSEO Standard Queue ($0.06 / 1k kw)
 */
export async function submitAllBatches(maxKeywords = null, skipCount = 0) {
  if (!fs.existsSync(INPUT_FILE)) {
    throw new Error(`Input file not found: ${INPUT_FILE}. Please run extract_unique_keywords.js first.`);
  }

  const balance = await getAccountBalance();
  console.log("=======================================================");
  console.log("🚀 SUBMITTING KEYWORDS TO DATAFORSEO STANDARD QUEUE");
  console.log(`💳 Current Balance:    $${balance !== null ? balance.toFixed(2) : "Unknown"}`);
  console.log(`🌍 Target Location:     Worldwide / Global`);
  console.log(`📦 Batch Size:          1,000 keywords per task ($0.06)`);
  if (skipCount > 0) {
    console.log(`⏭ Skipping first:      ${skipCount.toLocaleString()} keywords (already queued)`);
  }
  if (maxKeywords) {
    console.log(`🎯 Submit limit:        ${maxKeywords.toLocaleString()} keywords`);
  }
  console.log("=======================================================\n");

  const fileStream = fs.createReadStream(INPUT_FILE);
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  let allPendingTasks = [];
  if (fs.existsSync(PENDING_TASKS_FILE)) {
    try {
      allPendingTasks = JSON.parse(fs.readFileSync(PENDING_TASKS_FILE, "utf-8"));
    } catch {}
  }

  let currentBatch = [];
  let postTasks = []; // up to 100 tasks in 1 POST call
  let totalKeywordsSubmitted = 0;
  let totalTasksSubmitted = 0;
  let linesRead = 0;

  for await (const line of rl) {
    linesRead++;
    if (skipCount && linesRead <= skipCount) {
      continue;
    }

    const kw = sanitizeKeyword(line);
    if (!kw) continue;

    currentBatch.push(kw);

    if (currentBatch.length === 1000) {
      postTasks.push({
        keywords: currentBatch,
        language_name: "English",
        location_code: null, // Worldwide / Global
        tag: `batch_${allPendingTasks.length + postTasks.length + 1}`,
      });
      currentBatch = [];

      // Send when we accumulate 100 tasks (100,000 keywords)
      if (postTasks.length === 100) {
        console.log(`Submitting 100 tasks (100,000 keywords) to DataForSEO...`);
        const taskIds = await sendPostCall(postTasks);
        allPendingTasks.push(...taskIds);
        totalKeywordsSubmitted += 100000;
        totalTasksSubmitted += taskIds.length;
        postTasks = [];
        fs.writeFileSync(PENDING_TASKS_FILE, JSON.stringify(allPendingTasks, null, 2));

        console.log(`   ↳ Saved ${allPendingTasks.length} total pending task IDs.`);
        await sleep(500); // 500ms safety pause between 100-task POSTs
      }
    }

    if (maxKeywords && totalKeywordsSubmitted >= maxKeywords) {
      console.log(`Reached requested limit of ${maxKeywords.toLocaleString()} keywords.`);
      break;
    }
  }

  // Handle remaining keywords in last batch
  if (currentBatch.length > 0 && (!maxKeywords || totalKeywordsSubmitted < maxKeywords)) {
    postTasks.push({
      keywords: currentBatch,
      language_name: "English",
      location_code: null, // Worldwide / Global
      tag: `batch_${allPendingTasks.length + postTasks.length + 1}`,
    });
  }

  // Flush remaining tasks
  if (postTasks.length > 0) {
    console.log(`Submitting final ${postTasks.length} tasks...`);
    const taskIds = await sendPostCall(postTasks);
    allPendingTasks.push(...taskIds);
    totalKeywordsSubmitted += postTasks.reduce((acc, t) => acc + t.keywords.length, 0);
    totalTasksSubmitted += taskIds.length;
    fs.writeFileSync(PENDING_TASKS_FILE, JSON.stringify(allPendingTasks, null, 2));
  }

  const estCost = (totalTasksSubmitted * 0.06).toFixed(2);
  console.log("\n=======================================================");
  console.log("✔ SUBMISSION COMPLETE!");
  console.log("=======================================================");
  console.log(`Total Tasks Submitted:     ${totalTasksSubmitted.toLocaleString()}`);
  console.log(`Total Keywords Submitted:  ~${totalKeywordsSubmitted.toLocaleString()}`);
  console.log(`Total Billed:              ~$${estCost}`);
  console.log(`Pending Task Tracker:      ${PENDING_TASKS_FILE}`);
  console.log("\n⏳ Standard Queue processing takes ~1 to 3 hours.");
  console.log("👉 When ready, collect your master CSV with:");
  console.log("   node scripts/process_keyword_search_volume.js --collect");
  console.log("=======================================================\n");
}

async function sendPostCall(tasksArray) {
  const response = await axios({
    method: "post",
    url: "https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/task_post",
    auth,
    data: tasksArray,
    headers: { "Content-Type": "application/json" },
  });

  const tasks = response.data?.tasks || [];
  const validTaskIds = [];

  for (const t of tasks) {
    if (t.status_code === 20100 && t.id) {
      validTaskIds.push(t.id);
    } else {
      console.warn(`⚠️ Warning: Task rejected with code ${t.status_code}: ${t.status_message}`);
    }
  }

  return validTaskIds;
}

/**
 * 2. Collect results for completed tasks and stream them into the CSV
 */
export async function collectResultsToCSV() {
  if (!fs.existsSync(PENDING_TASKS_FILE)) {
    throw new Error(`No pending tasks found in ${PENDING_TASKS_FILE}`);
  }

  const taskIds = JSON.parse(fs.readFileSync(PENDING_TASKS_FILE, "utf-8"));
  console.log("=======================================================");
  console.log(`🔍 CHECKING ${taskIds.length.toLocaleString()} PENDING TASKS FROM DATAFORSEO...`);
  console.log("=======================================================\n");

  // Track already collected tasks so we never write duplicates
  let completedSet = new Set();
  if (fs.existsSync(COMPLETED_TASKS_FILE)) {
    try {
      const arr = JSON.parse(fs.readFileSync(COMPLETED_TASKS_FILE, "utf-8"));
      completedSet = new Set(arr);
    } catch {}
  }

  // Initialize CSV with header if it doesn't exist
  if (!fs.existsSync(CSV_OUTPUT_FILE)) {
    fs.writeFileSync(
      CSV_OUTPUT_FILE,
      "keyword,avg_monthly_volume,latest_month_volume,cpc,competition,competition_level,low_top_bid,high_top_bid,tier\n",
      "utf-8"
    );
  }

  const csvStream = fs.createWriteStream(CSV_OUTPUT_FILE, { flags: "a", encoding: "utf-8" });
  const remainingTasks = [];
  let completedInThisRun = 0;
  let totalKeywordsCollected = 0;

  for (let i = 0; i < taskIds.length; i++) {
    const taskId = taskIds[i];

    // Skip if already collected in a previous run
    if (completedSet.has(taskId)) {
      continue;
    }

    try {
      const response = await axios({
        method: "get",
        url: `https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/task_get/${taskId}`,
        auth,
      });

      const task = response.data?.tasks?.[0];

      // If task is still in queue or not finished yet (40401, 40601, 40602, 20100)
      if (
        !task ||
        task.status_code === 40401 ||
        task.status_code === 40601 ||
        task.status_code === 40602 ||
        task.status_code === 20100 ||
        !task.result
      ) {
        remainingTasks.push(taskId);
        continue;
      }

      // If task completed successfully (20000)
      if (task.status_code === 20000 && Array.isArray(task.result)) {
        for (const item of task.result) {
          const kw = (item.keyword || "").replace(/"/g, '""');
          const avgVol = item.search_volume || 0;
          const latestVol = item.monthly_searches?.[0]?.search_volume ?? avgVol;
          const cpc = item.cpc || 0;
          const comp = item.competition || 0;
          const compLevel = item.competition_level || "NONE";
          const lowBid = item.low_top_of_page_bid || 0;
          const highBid = item.high_top_of_page_bid || 0;
          const tier = classifySEOTier(avgVol, cpc);

          csvStream.write(
            `"${kw}",${avgVol},${latestVol},${cpc},${comp},"${compLevel}",${lowBid},${highBid},"${tier}"\n`
          );
          totalKeywordsCollected++;
        }

        completedInThisRun++;
        completedSet.add(taskId);
      } else {
        // If it failed with a permanent error, log and do not loop forever
        console.warn(`\n⚠️ Task ${taskId} reported: ${task.status_code} - ${task.status_message}`);
      }

      process.stdout.write(
        `\r   ↳ Progress: ${i + 1}/${taskIds.length} checked | Ready & Written: ${completedInThisRun} tasks (~${totalKeywordsCollected.toLocaleString()} keywords)`
      );

      // 40ms pause to stay safely under rate limits (~25 requests/sec)
      await sleep(40);
    } catch (err) {
      console.error(`\nNetwork/HTTP error fetching task ${taskId}:`, err.message);
      remainingTasks.push(taskId);
    }
  }

  csvStream.end();

  // Save updated trackers
  fs.writeFileSync(PENDING_TASKS_FILE, JSON.stringify(remainingTasks, null, 2));
  fs.writeFileSync(COMPLETED_TASKS_FILE, JSON.stringify(Array.from(completedSet), null, 2));

  console.log("\n\n=======================================================");
  console.log("✔ COLLECTION RUN FINISHED!");
  console.log("=======================================================");
  console.log(`Tasks Completed & Appended: ${completedInThisRun.toLocaleString()}`);
  console.log(`Keywords Added to CSV:      ~${totalKeywordsCollected.toLocaleString()}`);
  console.log(`Master CSV Path:            ${CSV_OUTPUT_FILE}`);

  if (remainingTasks.length > 0) {
    console.log(`⏳ ${remainingTasks.length.toLocaleString()} tasks are STILL PROCESSING in Google Ads.`);
    console.log("👉 Please run the collect command again in 30–60 minutes.");
  } else {
    console.log("🎉 ALL PENDING TASKS HAVE BEEN FULLY COLLECTED!");
  }
  console.log("=======================================================\n");
}

// CLI handler
const mode = process.argv[2];
let limitArg = null;
let skipArg = 0;

for (let i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === "--skip" && process.argv[i + 1]) {
    skipArg = parseInt(process.argv[i + 1], 10) || 0;
    i++;
  } else if (!isNaN(parseInt(process.argv[i], 10)) && limitArg === null) {
    limitArg = parseInt(process.argv[i], 10);
  }
}

if (mode === "--submit") {
  submitAllBatches(limitArg, skipArg).catch(console.error);
} else if (mode === "--collect") {
  collectResultsToCSV().catch(console.error);
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log("\nUsage:");
  console.log("  1. Submit keywords to DataForSEO Standard Queue ($0.06/1k):");
  console.log("     node scripts/process_keyword_search_volume.js --submit");
  console.log("     (Optionally submit with limit and skip: node scripts/process_keyword_search_volume.js --submit 800000 --skip 100000)");
  console.log("\n  2. Collect completed results and write to Master CSV (run after 1-2 hours):");
  console.log("     node scripts/process_keyword_search_volume.js --collect\n");
}
