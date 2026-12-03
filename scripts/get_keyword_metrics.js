import dotenv from 'dotenv';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const auth = {
    username: process.env.DATAFORSEO_LOGIN,
    password: process.env.DATAFORSEO_PASSWORD
};

function ensureCredentials() {
    if (!auth.username || !auth.password) {
        throw new Error('DATAFORSEO_LOGIN or DATAFORSEO_PASSWORD is not set in .env');
    }
}

/**
 * Detect and display DataForSEO payment / balance errors in console
 */
function checkAndLogPaymentError(error, context = '') {
    const status = error.response?.status;
    const data = error.response?.data;
    const taskStatus = data?.tasks?.[0]?.status_code;
    const taskMessage = data?.tasks?.[0]?.status_message;
    const apiMessage = data?.status_message;

    const isPaymentError =
        status === 402 ||
        taskStatus === 40200 ||
        taskStatus === 40201 ||
        (apiMessage && /payment|funds|balance|credit/i.test(apiMessage)) ||
        (taskMessage && /payment|funds|balance|credit/i.test(taskMessage));

    if (isPaymentError) {
        console.error(`\n💳 =======================================================`);
        console.error(`💳 [DataForSEO Payment Error]${context ? ` (${context})` : ''}`);
        console.error(`   Status: 402 Payment Required / Insufficient Funds`);
        if (apiMessage) console.error(`   API Message: ${apiMessage}`);
        if (taskMessage) console.error(`   Task Message: ${taskMessage}`);
        console.error(`   👉 Your DataForSEO account balance is exhausted or below zero.`);
        console.error(`   👉 Please top up your account at: https://app.dataforseo.com/`);
        console.error(`💳 =======================================================\n`);
        return true;
    }
    return false;
}

/**
 * Fetch Google Search Volume and Keyword Difficulty from DataForSEO Labs
 * If Labs returns no data (e.g. niche long-tail phrase), falls back to Google Ads Search Volume API.
 */
export async function getKeywordMetrics(keywords, options = {}) {
    ensureCredentials();

    const keywordList = Array.isArray(keywords) ? keywords : [keywords];
    if (keywordList.length === 0 || !keywordList[0]) {
        throw new Error('Please provide at least one valid keyword.');
    }

    const locationName = options.location_name || 'United States';
    const languageName = options.language_name || 'English';

    // 1. Try DataForSEO Labs Keyword Overview (Volume + Keyword Difficulty)
    let labsResults = [];
    try {
        const response = await axios({
            method: 'post',
            url: 'https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live',
            auth,
            data: [
                {
                    keywords: keywordList,
                    location_name: locationName,
                    language_name: languageName,
                    include_serp_info: false
                }
            ],
            headers: { 'Content-Type': 'application/json' },
            timeout: 30000
        });

        const task = response.data?.tasks?.[0];
        if (task && (task.status_code === 40200 || task.status_code === 40201)) {
            checkAndLogPaymentError({ response: { status: 402, data: response.data } }, 'DataForSEO Labs');
            throw new Error(`DataForSEO payment required: ${task.status_message}`);
        }

        const items = task?.result?.[0]?.items || [];
        labsResults = items.map(item => ({
            keyword: item.keyword,
            search_volume: item.keyword_info?.search_volume ?? 0,
            keyword_difficulty: item.keyword_properties?.keyword_difficulty ?? null,
            cpc: item.keyword_info?.cpc ?? 0,
            competition_level: item.keyword_info?.competition_level ?? 'N/A'
        }));
    } catch (e) {
        if (checkAndLogPaymentError(e, 'DataForSEO Labs')) {
            throw e;
        }
        // Other non-payment errors can attempt fallback
    }

    // 2. Identify keywords that had no data in Labs
    const foundKeywords = new Set(labsResults.map(r => r.keyword.toLowerCase()));
    const missingKeywords = keywordList.filter(kw => !foundKeywords.has(kw.toLowerCase()));

    // 3. Fallback: check Google Ads live search volume for missing/zero-volume keywords
    if (missingKeywords.length > 0) {
        try {
            const gadsRes = await axios({
                method: 'post',
                url: 'https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live',
                auth,
                data: [
                    {
                        keywords: missingKeywords,
                        location_name: locationName,
                        language_name: languageName
                    }
                ],
                headers: { 'Content-Type': 'application/json' },
                timeout: 30000
            });

            const task = gadsRes.data?.tasks?.[0];
            if (task && (task.status_code === 40200 || task.status_code === 40201)) {
                checkAndLogPaymentError({ response: { status: 402, data: gadsRes.data } }, 'Google Ads Search Volume fallback');
                throw new Error(`DataForSEO payment required: ${task.status_message}`);
            }

            const gadsItems = task?.result || [];
            for (const item of gadsItems) {
                labsResults.push({
                    keyword: item.keyword,
                    search_volume: item.search_volume ?? 0,
                    keyword_difficulty: 'N/A (Low/No SERP competition)',
                    cpc: item.cpc ?? 0,
                    competition_level: item.competition ?? 'NONE'
                });
            }
        } catch (e) {
            if (checkAndLogPaymentError(e, 'Google Ads Search Volume fallback')) {
                throw e;
            }
            // For any remaining keywords, mark as 0 volume
            for (const kw of missingKeywords) {
                labsResults.push({
                    keyword: kw,
                    search_volume: 0,
                    keyword_difficulty: 'N/A',
                    cpc: 0,
                    competition_level: 'NONE'
                });
            }
        }
    }

    return labsResults;
}

/**
 * Fetch Worldwide/Global Search Volume & Country Distribution via Clickstream Data
 */
export async function getGlobalSearchVolume(keywords) {
    ensureCredentials();

    const keywordList = Array.isArray(keywords) ? keywords : [keywords];

    try {
        const response = await axios({
            method: 'post',
            url: 'https://api.dataforseo.com/v3/keywords_data/clickstream_data/global_search_volume/live',
            auth,
            data: [
                {
                    keywords: keywordList
                }
            ],
            headers: { 'Content-Type': 'application/json' },
            timeout: 30000
        });

        const task = response.data?.tasks?.[0];
        if (task && (task.status_code === 40200 || task.status_code === 40201)) {
            checkAndLogPaymentError({ response: { status: 402, data: response.data } }, 'Global Search Volume');
            throw new Error(`DataForSEO payment required: ${task.status_message}`);
        }

        const items = task?.result?.[0]?.items || [];
        return items.map(item => ({
            keyword: item.keyword,
            global_volume: item.search_volume ?? 0,
            country_distribution: (item.country_distribution || []).slice(0, 5) // top 5 countries
        }));
    } catch (error) {
        if (!checkAndLogPaymentError(error, 'Global Search Volume')) {
            if (error.response?.data) {
                console.error('DataForSEO API Error:', JSON.stringify(error.response.data, null, 2));
            }
        }
        throw error;
    }
}

// Direct CLI Execution Support
// Usage:
//   node scripts/get_keyword_metrics.js "safety critical software"
//   node scripts/get_keyword_metrics.js --global "software testing"
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const rawArgs = process.argv.slice(2);
    const isGlobal = rawArgs.includes('--global') || rawArgs.includes('-g');
    const cliKeywords = rawArgs.filter(arg => arg !== '--global' && arg !== '-g');

    if (cliKeywords.length === 0) {
        console.log('\nℹ️ Usage:');
        console.log('  Single/Multiple keywords (US):');
        console.log('    node scripts/get_keyword_metrics.js "safety critical software"');
        console.log('\n  Global / Worldwide Search Volume:');
        console.log('    node scripts/get_keyword_metrics.js --global "safety critical software"');
        process.exit(0);
    }

    if (isGlobal) {
        console.log(`\n🌍 Fetching Global (Worldwide) Search Volume for:`, cliKeywords, '\n');
        getGlobalSearchVolume(cliKeywords)
            .then(results => {
                results.forEach(res => {
                    console.log(`📌 Keyword: "${res.keyword}"`);
                    console.log(`   Global Search Volume: ${res.global_volume.toLocaleString()}/mo`);
                    if (res.country_distribution && res.country_distribution.length > 0) {
                        console.log('   Top Countries:');
                        res.country_distribution.forEach(c => {
                            console.log(`     • ${c.country_iso_code}: ${c.search_volume.toLocaleString()} searches (${c.percentage.toFixed(1)}%)`);
                        });
                    } else {
                        console.log('   Country Breakdown: No significant regional volume recorded.');
                    }
                    console.log('');
                });
            })
            .catch(err => {
                if (err.response?.status !== 402 && !err.message?.toLowerCase().includes('payment')) {
                    console.error('❌ Request failed:', err.message);
                }
                process.exit(1);
            });
    } else {
        console.log(`\n🔍 Fetching Google Search Volume & Difficulty for:`, cliKeywords);
        console.log(`📍 Location: United States | Language: English\n`);

        getKeywordMetrics(cliKeywords)
            .then(results => {
                console.table(
                    results.map(r => ({
                        Keyword: r.keyword,
                        'Search Volume': r.search_volume === 0 ? '0 (< 10 / mo)' : r.search_volume.toLocaleString(),
                        'Difficulty (0-100)': r.keyword_difficulty,
                        'CPC ($)': r.cpc,
                        Competition: r.competition_level
                    }))
                );
            })
            .catch(err => {
                if (err.response?.status !== 402 && !err.message?.toLowerCase().includes('payment')) {
                    console.error('❌ Request failed:', err.message);
                }
                process.exit(1);
            });
    }
}
