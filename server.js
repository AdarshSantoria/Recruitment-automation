const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const root = __dirname;
const port = 4173;
const clientConfigPath = path.join(root, "google-oauth-client.json");
const contactsDataPath = path.join(root, "sample-contacts.csv");
const contactsMetaPath = path.join(root, "contacts-meta.json");
const tokenPath = path.join(root, "gmail-tokens.json");
const oauthStateStore = new Map();

const gmailScope = "https://www.googleapis.com/auth/gmail.compose";
const draftMadeColumn = "draftMade";
const mimeTypes = {
  ".pdf": "application/pdf",
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);

    if (url.pathname === "/api/auth/status" && request.method === "GET") {
      return handleAuthStatus(response);
    }

    if (url.pathname === "/api/contacts" && request.method === "GET") {
      return handleContactsStatus(response);
    }

    if (url.pathname === "/api/contacts/import" && request.method === "POST") {
      return handleContactsImport(request, response);
    }

    if (url.pathname === "/auth/google" && request.method === "GET") {
      return handleGoogleAuthStart(response);
    }

    if (url.pathname === "/oauth2/callback" && request.method === "GET") {
      return handleGoogleAuthCallback(url, response);
    }

    if (url.pathname === "/api/signout" && request.method === "POST") {
      return handleSignout(response);
    }

    if (url.pathname === "/api/create-drafts" && request.method === "POST") {
      return handleCreateDrafts(request, response);
    }

    if (request.method !== "GET") {
      return writeJson(response, 404, { error: "Not found." });
    }

    return serveStaticFile(url.pathname, response);
  } catch (error) {
    console.error(error);
    return writeJson(response, 500, { error: error.message || "Server error." });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Outreach Draft Builder running at http://127.0.0.1:${port}`);
});

async function handleAuthStatus(response) {
  const clientConfig = loadClientConfig();

  if (!clientConfig) {
    return writeJson(response, 200, {
      configured: false,
      connected: false,
      email: ""
    });
  }

  const tokenData = loadTokenData();
  return writeJson(response, 200, {
    configured: true,
    connected: Boolean(tokenData?.refresh_token),
    email: tokenData?.email || ""
  });
}

async function handleContactsStatus(response) {
  if (!fs.existsSync(contactsDataPath)) {
    return writeJson(response, 200, { exists: false });
  }

  const data = loadStoredContacts();
  return writeJson(response, 200, {
    exists: true,
    headers: data.headers,
    records: data.records,
    sourceName: data.sourceName
  });
}

async function handleContactsImport(request, response) {
  const body = await readJsonBody(request);
  const content = typeof body?.content === "string" ? body.content : "";
  const sourceName = typeof body?.filename === "string" && body.filename.trim() !== ""
    ? path.basename(body.filename)
    : "contacts-data.csv";
  const sourcePath = resolveSourcePath(sourceName);

  if (!content.trim()) {
    return writeJson(response, 400, { error: "Contacts file is empty." });
  }

  const parsed = parseCsv(content);
  if (!parsed.records.length) {
    return writeJson(response, 400, { error: "No contact rows were found in the uploaded file." });
  }

  const mergedRecords = fs.existsSync(contactsDataPath)
    ? mergeImportedRecordsWithStoredStatus(parsed.records)
    : parsed.records;

  saveStoredContacts({
    headers: parsed.headers,
    records: mergedRecords,
    sourceName,
    sourcePath
  });

  return writeJson(response, 200, {
    exists: true,
    headers: parsed.headers,
    records: mergedRecords,
    sourceName
  });
}

async function handleGoogleAuthStart(response) {
  const clientConfig = requireClientConfig();
  const state = crypto.randomBytes(24).toString("hex");
  oauthStateStore.set(state, Date.now());
  pruneOldStates();

  const params = new URLSearchParams({
    access_type: "offline",
    client_id: clientConfig.clientId,
    prompt: "consent",
    redirect_uri: clientConfig.redirectUri,
    response_type: "code",
    scope: gmailScope,
    state
  });

  response.writeHead(302, {
    Location: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
  });
  response.end();
}

async function handleGoogleAuthCallback(url, response) {
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    return redirectToApp(response, "error", `Google returned: ${error}`);
  }

  if (!state || !oauthStateStore.has(state)) {
    return redirectToApp(response, "error", "Invalid OAuth state.");
  }

  oauthStateStore.delete(state);

  if (!code) {
    return redirectToApp(response, "error", "Missing authorization code.");
  }

  try {
    const clientConfig = requireClientConfig();
    const tokenResponse = await exchangeCodeForTokens(code, clientConfig);
    const existingTokens = loadTokenData() || {};
    const mergedTokens = {
      ...existingTokens,
      ...tokenResponse,
      refresh_token: tokenResponse.refresh_token || existingTokens.refresh_token,
      expires_at: Date.now() + ((tokenResponse.expires_in || 0) * 1000)
    };

    const gmailProfile = await fetchGmailProfile(mergedTokens.access_token);
    mergedTokens.email = gmailProfile.emailAddress || "";
    saveTokenData(mergedTokens);

    return redirectToApp(response, "success");
  } catch (authError) {
    return redirectToApp(response, "error", authError.message || "Authorization failed.");
  }
}

async function handleSignout(response) {
  if (fs.existsSync(tokenPath)) {
    fs.unlinkSync(tokenPath);
  }

  return writeJson(response, 200, { success: true });
}

async function handleCreateDrafts(request, response) {
  const clientConfig = requireClientConfig();
  const body = await readJsonBody(request);
  const drafts = Array.isArray(body?.drafts) ? body.drafts : [];

  if (drafts.length === 0) {
    return writeJson(response, 400, { error: "No drafts were provided." });
  }

  let tokens = requireTokenData();
  tokens = await ensureFreshAccessToken(tokens, clientConfig);

  const results = [];
  for (const draft of drafts) {
    try {
      const rawMessage = buildRawDraftMessage(draft);
      const created = await createGmailDraft(tokens.access_token, rawMessage);
      results.push({
        draftId: created.id,
        rowIndex: draft.rowIndex,
        success: true,
        to: draft.to
      });
    } catch (draftError) {
      results.push({
        error: draftError.message || "Draft creation failed.",
        rowIndex: draft.rowIndex,
        success: false,
        to: draft.to
      });
    }
  }

  const successfulRowIndexes = results
    .filter((result) => result.success)
    .map((result) => result.rowIndex);

  if (successfulRowIndexes.length > 0) {
    markStoredContactsAsDrafted(successfulRowIndexes);
  }

  return writeJson(response, 200, { results });
}

async function serveStaticFile(requestPath, response) {
  const resolvedPath = requestPath === "/" ? "/index.html" : requestPath;
  const safePath = path.normalize(resolvedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(root, safePath);

  if (!filePath.startsWith(root)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      response.writeHead(error.code === "ENOENT" ? 404 : 500, {
        "Content-Type": "text/plain; charset=utf-8"
      });
      response.end(error.code === "ENOENT" ? "Not found" : "Server error");
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": mimeTypes[extension] || "application/octet-stream"
    });
    response.end(data);
  });
}

function loadClientConfig() {
  if (!fs.existsSync(clientConfigPath)) {
    return null;
  }

  const parsed = JSON.parse(fs.readFileSync(clientConfigPath, "utf8"));
  const source = parsed.web || parsed.installed || parsed;
  const clientId = source.client_id || source.clientId;
  const clientSecret = source.client_secret || source.clientSecret;
  const redirectUri = source.redirect_uri || source.redirectUri || "http://127.0.0.1:4173/oauth2/callback";

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("google-oauth-client.json is missing client_id, client_secret, or redirect_uri.");
  }

  return {
    clientId,
    clientSecret,
    redirectUri
  };
}

function requireClientConfig() {
  const config = loadClientConfig();
  if (!config) {
    throw new Error("google-oauth-client.json was not found in the workspace.");
  }
  return config;
}

function loadTokenData() {
  if (!fs.existsSync(tokenPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(tokenPath, "utf8"));
}

function requireTokenData() {
  const tokenData = loadTokenData();
  if (!tokenData?.refresh_token) {
    throw new Error("Gmail is not connected yet.");
  }
  return tokenData;
}

function saveTokenData(tokenData) {
  fs.writeFileSync(tokenPath, JSON.stringify(tokenData, null, 2));
}

async function exchangeCodeForTokens(code, clientConfig) {
  return requestJson("https://oauth2.googleapis.com/token", {
    body: new URLSearchParams({
      client_id: clientConfig.clientId,
      client_secret: clientConfig.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: clientConfig.redirectUri
    }),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    method: "POST"
  });
}

async function ensureFreshAccessToken(tokens, clientConfig) {
  if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at - 60_000) {
    return tokens;
  }

  const refreshed = await requestJson("https://oauth2.googleapis.com/token", {
    body: new URLSearchParams({
      client_id: clientConfig.clientId,
      client_secret: clientConfig.clientSecret,
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token
    }),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    method: "POST"
  });

  const merged = {
    ...tokens,
    ...refreshed,
    expires_at: Date.now() + ((refreshed.expires_in || 0) * 1000)
  };
  saveTokenData(merged);
  return merged;
}

async function fetchGmailProfile(accessToken) {
  return requestJson("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: {
      Authorization: `Bearer ${accessToken}`
    },
    method: "GET"
  });
}

async function createGmailDraft(accessToken, rawMessage) {
  return requestJson("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
    body: JSON.stringify({
      message: {
        raw: rawMessage
      }
    }),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    method: "POST"
  });
}

function buildRawDraftMessage(draft) {
  const attachment = loadAttachmentData(draft.attachmentFile);
  const mixedBoundary = `mix-${crypto.randomBytes(12).toString("hex")}`;
  const alternativeBoundary = `alt-${crypto.randomBytes(12).toString("hex")}`;
  const lines = [
    `To: ${draft.to}`,
    `Subject: ${encodeMimeHeader(draft.subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    "",
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`,
    "",
    `--${alternativeBoundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(draft.plainBody, "utf8").toString("base64")),
    "",
    `--${alternativeBoundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(draft.htmlBody, "utf8").toString("base64")),
    "",
    `--${alternativeBoundary}--`,
    ""
  ];

  if (attachment) {
    lines.push(
      `--${mixedBoundary}`,
      `Content-Type: ${attachment.mimeType}; name="${attachment.filename}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      "",
      wrapBase64(attachment.base64),
      ""
    );
  }

  lines.push(
    `--${mixedBoundary}--`,
    ""
  );

  return Buffer.from(lines.join("\r\n"), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function encodeMimeHeader(value) {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return value;
  }

  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function wrapBase64(value) {
  return value.match(/.{1,76}/g)?.join("\r\n") || "";
}

function loadAttachmentData(fileName) {
  if (!fileName) {
    return null;
  }

  const safeName = path.basename(fileName);
  const filePath = path.join(root, safeName);

  if (!filePath.startsWith(root) || !fs.existsSync(filePath)) {
    throw new Error(`Attachment file not found: ${safeName}`);
  }

  return {
    base64: fs.readFileSync(filePath).toString("base64"),
    filename: safeName,
    mimeType: mimeTypes[path.extname(safeName).toLowerCase()] || "application/octet-stream"
  };
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks).toString("utf8");
  return body ? JSON.parse(body) : {};
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const bodyText = await response.text();
  const data = bodyText ? JSON.parse(bodyText) : {};

  if (!response.ok) {
    const errorMessage = data.error_description || data.error?.message || data.error || `Request failed with ${response.status}`;
    throw new Error(errorMessage);
  }

  return data;
}

function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function redirectToApp(response, authStatus, message = "") {
  const params = new URLSearchParams({ auth: authStatus });
  if (message) {
    params.set("message", message);
  }

  response.writeHead(302, {
    Location: `/?${params.toString()}`
  });
  response.end();
}

function pruneOldStates() {
  const cutoff = Date.now() - (10 * 60 * 1000);
  for (const [state, timestamp] of oauthStateStore.entries()) {
    if (timestamp < cutoff) {
      oauthStateStore.delete(state);
    }
  }
}

function loadStoredContacts() {
  const meta = loadContactsMeta();
  const csvContent = fs.readFileSync(contactsDataPath, "utf8");
  const parsed = parseCsv(csvContent);

  return {
    headers: parsed.headers,
    records: parsed.records,
    sourceName: meta.sourceName || "contacts-data.csv",
    sourcePath: meta.sourcePath || ""
  };
}

function saveStoredContacts(payload) {
  const csvContent = stringifyCsv(payload.records, payload.headers);
  fs.writeFileSync(contactsDataPath, csvContent);
  fs.writeFileSync(contactsMetaPath, JSON.stringify({
    sourceName: payload.sourceName,
    sourcePath: payload.sourcePath || ""
  }, null, 2));

  if (payload.sourcePath && payload.sourcePath !== contactsDataPath) {
    fs.writeFileSync(payload.sourcePath, csvContent);
  }
}

function markStoredContactsAsDrafted(rowIndexes) {
  if (!fs.existsSync(contactsDataPath)) {
    return;
  }

  const stored = loadStoredContacts();
  const draftedSet = new Set(rowIndexes.map((value) => Number(value)));
  const updated = stored.records.map((record, index) => {
    const rowIndex = Number(record._rowIndex ?? index);
    if (draftedSet.has(rowIndex)) {
      return {
        ...record,
        [draftMadeColumn]: "1"
      };
    }
    return record;
  });

  saveStoredContacts({
    headers: stored.headers,
    records: updated,
    sourceName: stored.sourceName,
    sourcePath: stored.sourcePath
  });

  if (stored.sourcePath) {
    fs.writeFileSync(stored.sourcePath, stringifyCsv(updated, stored.headers));
  }
}

function mergeImportedRecordsWithStoredStatus(importedRecords) {
  const stored = loadStoredContacts();
  const draftedEmailMap = new Map(
    stored.records
      .filter((record) => normalizeEmail(record.email) && record[draftMadeColumn] === "1")
      .map((record) => [normalizeEmail(record.email), "1"])
  );

  return importedRecords.map((record) => {
    const normalizedEmail = normalizeEmail(record.email);
    if (normalizedEmail && draftedEmailMap.has(normalizedEmail)) {
      return {
        ...record,
        [draftMadeColumn]: "1"
      };
    }
    return record;
  });
}

function parseCsv(text) {
  const rows = [];
  let current = "";
  let row = [];
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const nextChar = text[index + 1];

    if (char === "\"") {
      if (inQuotes && nextChar === "\"") {
        current += "\"";
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === "," && !inQuotes) {
      row.push(current);
      current = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && nextChar === "\n") {
        index += 1;
      }
      row.push(current);
      rows.push(row);
      row = [];
      current = "";
      continue;
    }

    current += char;
  }

  if (current.length > 0 || row.length > 0) {
    row.push(current);
    rows.push(row);
  }

  if (rows.length === 0) {
    return {
      headers: [],
      records: []
    };
  }

  const rawHeaders = rows[0].map((header) => header.trim()).filter((header) => header !== "");
  const headers = rawHeaders.includes(draftMadeColumn)
    ? [...rawHeaders]
    : [...rawHeaders, draftMadeColumn];

  const records = rows
    .slice(1)
    .filter((cells) => cells.some((cell) => cell.trim() !== ""))
    .map((cells, index) => {
      const record = {};
      headers.forEach((header, cellIndex) => {
        record[header] = (cells[cellIndex] || "").trim();
      });
      record._rowIndex = index;
      record[draftMadeColumn] = record[draftMadeColumn] || "0";
      return record;
    });

  return {
    headers,
    records
  };
}

function stringifyCsv(records, headers) {
  const resolvedHeaders = headers.includes(draftMadeColumn)
    ? headers
    : [...headers, draftMadeColumn];
  const persistedHeaders = resolvedHeaders.filter((header) => header !== "_rowIndex");
  const lines = [
    persistedHeaders.join(","),
    ...records.map((record) => persistedHeaders.map((header) => escapeCsvValue(record[header] || "")).join(","))
  ];

  return lines.join("\r\n");
}

function escapeCsvValue(value) {
  const stringValue = String(value);
  if (/[",\r\n]/.test(stringValue)) {
    return `"${stringValue.replace(/"/g, "\"\"")}"`;
  }
  return stringValue;
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function loadContactsMeta() {
  if (!fs.existsSync(contactsMetaPath)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(contactsMetaPath, "utf8"));
  } catch {
    return {};
  }
}

function resolveSourcePath(sourceName) {
  if (!sourceName) {
    return "";
  }

  const candidatePath = path.join(root, path.basename(sourceName));
  if (candidatePath.startsWith(root) && fs.existsSync(candidatePath)) {
    return candidatePath;
  }

  return "";
}
