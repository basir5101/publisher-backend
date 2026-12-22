import dotenv from "dotenv";
import fs from "fs";
import { google } from "googleapis";
import http from "http";
import path from "path";
import url, { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const PROPERTY_ID = process.argv[2] || "517377128";
const SCOPES = ["https://www.googleapis.com/auth/analytics.readonly"];
const CALLBACK_PORT = parseInt(process.env.GA4_OAUTH_PORT || "4873", 10);

function resolveProjectFile(envVal, defaultName) {
  if (envVal) {
    const resolved = path.resolve(envVal);
    if (fs.existsSync(resolved)) return resolved;
  }
  const cwdPath = path.resolve(defaultName);
  if (fs.existsSync(cwdPath)) return cwdPath;
  return path.resolve(__dirname, "..", defaultName);
}

async function authorizeGa4() {
  const credentialsPath = resolveProjectFile(
    process.env.GSC_CLIENT_SECRET_FILE,
    "credentials.json",
  );
  const tokenPath = path.resolve(
    __dirname,
    "..",
    process.env.GA4_TOKEN_FILE || "ga4_token.json",
  );

  const credentials = JSON.parse(fs.readFileSync(credentialsPath, "utf8"));
  const { client_secret, client_id } = credentials.installed || credentials.web || {};
  if (!client_secret || !client_id) {
    throw new Error(`Invalid credentials JSON at ${credentialsPath}`);
  }

  const redirectUri = `http://localhost:${CALLBACK_PORT}`;
  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirectUri);

  if (fs.existsSync(tokenPath)) {
    const token = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    oAuth2Client.setCredentials(token);
    await oAuth2Client.getAccessToken();
    return oAuth2Client;
  }

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });

  console.log(`\nAuthorize GA4 access by visiting this URL:\n${authUrl}\n`);

  await new Promise((resolve, reject) => {
    const connections = new Set();
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new url.URL(req.url, redirectUri);
        const code = reqUrl.searchParams.get("code");
        const error = reqUrl.searchParams.get("error");

        if (error) {
          res.end(`Authorization failed: ${error}`);
          for (const c of connections) c.destroy();
          server.close();
          reject(new Error(`OAuth error: ${error}`));
          return;
        }

        if (code) {
          res.end("GA4 authorization successful! You can close this tab.");
          for (const c of connections) c.destroy();
          server.close();

          const { tokens } = await oAuth2Client.getToken(code);
          oAuth2Client.setCredentials(tokens);
          fs.writeFileSync(tokenPath, JSON.stringify(tokens, null, 2));
          console.log(`Saved GA4 token to ${tokenPath}`);
          resolve();
        }
      } catch (err) {
        reject(err);
      }
    });

    server.on("connection", (conn) => {
      connections.add(conn);
      conn.on("close", () => connections.delete(conn));
    });

    server.listen(CALLBACK_PORT, () => {
      console.log(`Waiting for OAuth callback on ${redirectUri} ...`);
    });
  });

  return oAuth2Client;
}

function formatRows(res) {
  const dims = (res.data.dimensionHeaders || []).map((h) => h.name);
  const mets = (res.data.metricHeaders || []).map((h) => h.name);
  return (res.data.rows || []).map((row) => {
    const obj = {};
    dims.forEach((d, i) => {
      obj[d] = row.dimensionValues?.[i]?.value ?? "";
    });
    mets.forEach((m, i) => {
      const val = row.metricValues?.[i]?.value ?? "0";
      obj[m] = Number(val);
    });
    return obj;
  });
}

async function main() {
  const auth = await authorizeGa4();
  const analyticsdata = google.analyticsdata({ version: "v1beta", auth });
  const analyticsadmin = google.analyticsadmin({ version: "v1beta", auth });
  const property = `properties/${PROPERTY_ID}`;

  // 1. Account summaries (optional, if Analytics Admin API is enabled)
  try {
    const summaries = await analyticsadmin.accountSummaries.list({ pageSize: 50 });
    const props = [];
    for (const acc of summaries.data.accountSummaries || []) {
      for (const p of acc.propertySummaries || []) {
        props.push({
          account: acc.displayName,
          property: p.property,
          displayName: p.displayName,
        });
      }
    }
    console.log(`\n=== Accessible GA4 Properties (${props.length}) ===`);
    console.table(props);
  } catch (err) {
    console.log(`\n[Admin API note]: ${err.message}`);
  }

  // 2. 7d & 28d Overview
  for (const [label, startDate] of [
    ["7D", "7daysAgo"],
    ["28D", "28daysAgo"],
  ]) {
    const overview = await analyticsdata.properties.runReport({
      property,
      requestBody: {
        dateRanges: [{ startDate, endDate: "yesterday" }],
        metrics: [
          { name: "activeUsers" },
          { name: "sessions" },
          { name: "screenPageViews" },
          { name: "engagedSessions" },
          { name: "engagementRate" },
          { name: "bounceRate" },
          { name: "averageSessionDuration" },
          { name: "keyEvents" },
        ],
      },
    });
    console.log(`\n=== DIR (${PROPERTY_ID}) ${label} Site Overview ===`);
    console.table(formatRows(overview));
  }

  // 3. 28D Traffic by Channel
  const channels = await analyticsdata.properties.runReport({
    property,
    requestBody: {
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "sessionDefaultChannelGroup" }],
      metrics: [
        { name: "sessions" },
        { name: "activeUsers" },
        { name: "engagedSessions" },
        { name: "engagementRate" },
        { name: "keyEvents" },
      ],
      orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
    },
  });
  console.log(`\n=== DIR (${PROPERTY_ID}) 28D Channels ===`);
  console.table(formatRows(channels));

  // 4. 28D Top Events
  const events = await analyticsdata.properties.runReport({
    property,
    requestBody: {
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "eventName" }],
      metrics: [{ name: "eventCount" }, { name: "keyEvents" }],
      orderBys: [{ metric: { metricName: "eventCount" }, desc: true }],
      limit: 15,
    },
  });
  console.log(`\n=== DIR (${PROPERTY_ID}) 28D Events ===`);
  console.table(formatRows(events));

  // 5. 28D Top /reports/ Pages
  const topReports = await analyticsdata.properties.runReport({
    property,
    requestBody: {
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "pagePath" }],
      dimensionFilter: {
        filter: {
          fieldName: "pagePath",
          stringFilter: { matchType: "CONTAINS", value: "/reports/" },
        },
      },
      metrics: [
        { name: "screenPageViews" },
        { name: "sessions" },
        { name: "activeUsers" },
        { name: "engagementRate" },
        { name: "averageSessionDuration" },
        { name: "keyEvents" },
      ],
      orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
      limit: 15,
    },
  });
  console.log(`\n=== DIR (${PROPERTY_ID}) 28D Top 15 /reports/ Pages ===`);
  console.table(formatRows(topReports));

  // 6. 28D Thank-You / Lead Paths
  const thankYou = await analyticsdata.properties.runReport({
    property,
    requestBody: {
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "pagePath" }],
      dimensionFilter: {
        filter: {
          fieldName: "pagePath",
          stringFilter: { matchType: "CONTAINS", value: "thank-you" },
        },
      },
      metrics: [
        { name: "screenPageViews" },
        { name: "sessions" },
        { name: "activeUsers" },
      ],
      orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
      limit: 20,
    },
  });
  console.log(`\n=== DIR (${PROPERTY_ID}) 28D Thank-You Pages ===`);
  console.table(formatRows(thankYou));
}

main().catch((err) => {
  console.error("❌ GA4 test failed:", err.message);
  process.exit(1);
});
