const csvFileInput = document.getElementById("csvFile");
const subjectTemplateInput = document.getElementById("subjectTemplate");
const senderNameInput = document.getElementById("senderName");
const resumeFileInput = document.getElementById("resumeFile");
const bodyTemplateInput = document.getElementById("bodyTemplate");
const signatureInput = document.getElementById("signature");
const loadSampleButton = document.getElementById("loadSampleButton");
const buildButton = document.getElementById("buildButton");
const createDraftsButton = document.getElementById("createDraftsButton");
const connectGmailButton = document.getElementById("connectGmailButton");
const disconnectGmailButton = document.getElementById("disconnectGmailButton");
const downloadCsvButton = document.getElementById("downloadCsvButton");
const draftList = document.getElementById("draftList");
const statusText = document.getElementById("statusText");
const gmailStatus = document.getElementById("gmailStatus");
const gmailConfigHint = document.getElementById("gmailConfigHint");
const draftCardTemplate = document.getElementById("draftCardTemplate");

const draftMadeColumn = "draftMade";
const defaultStatusText = "No contacts loaded yet.";

let contacts = [];
let csvHeaders = [];
let contactsSourceName = "sample-contacts.csv";
let gmailAuth = {
  configured: false,
  connected: false,
  email: ""
};

if (window.location.protocol === "file:") {
  window.location.replace("http://127.0.0.1:4173/");
}

loadSampleButton.addEventListener("click", async () => {
  try {
    const sampleResponse = await fetch("/sample-contacts.csv");
    if (!sampleResponse.ok) {
      throw new Error("Unable to load sample-contacts.csv.");
    }

    const imported = await fetchJson("/api/contacts/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        content: await sampleResponse.text(),
        filename: "sample-contacts.csv"
      })
    });

    applyContactsPayload(imported);
    setTemporaryStatus("Loaded sample-contacts.csv.");
  } catch (error) {
    setTemporaryStatus(error.message || "Unable to load sample contacts.");
  }
});

buildButton.addEventListener("click", async () => {
  await ensureContactsLoaded();
  renderDrafts();
});

createDraftsButton.addEventListener("click", async () => {
  await ensureContactsLoaded();

  const drafts = getPendingDrafts();
  if (drafts.length === 0) {
    setTemporaryStatus("No pending contacts left. Everything loaded is already marked with draftMade=1.");
    return;
  }

  if (!gmailAuth.configured) {
    setTemporaryStatus("Add google-oauth-client.json first so the app can connect to Gmail.");
    return;
  }

  if (!gmailAuth.connected) {
    setTemporaryStatus("Connect Gmail first, then build drafts.");
    return;
  }

  createDraftsButton.disabled = true;
  createDraftsButton.textContent = "Building...";
  setTemporaryStatus(`Creating ${drafts.length} Gmail draft${drafts.length === 1 ? "" : "s"}...`);

  try {
    const response = await fetchJson("/api/create-drafts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        drafts: drafts.map((draft) => ({
          rowIndex: draft.rowIndex,
          to: draft.email,
          subject: draft.subject,
          plainBody: draft.body,
          htmlBody: draft.htmlBody,
          attachmentFile: resumeFileInput.value.trim()
        }))
      })
    });

    if (!response.results) {
      throw new Error("Unexpected response from Gmail draft API.");
    }

    let createdCount = 0;
    response.results.forEach((result) => {
      if (result.success) {
        const contact = contacts.find((item) => item._rowIndex === result.rowIndex);
        if (contact) {
          contact[draftMadeColumn] = "1";
        }
        createdCount += 1;
      }
    });

    renderDrafts();
    setTemporaryStatus(`Created ${createdCount} Gmail draft${createdCount === 1 ? "" : "s"} in ${gmailAuth.email || "your account"}.`);
  } catch (error) {
    setTemporaryStatus(error.message || "Unable to create Gmail drafts.");
  } finally {
    syncActionButtons();
    createDraftsButton.textContent = "Build Gmail drafts";
  }
});

connectGmailButton.addEventListener("click", () => {
  window.location.href = "/auth/google";
});

disconnectGmailButton.addEventListener("click", async () => {
  disconnectGmailButton.disabled = true;

  try {
    await fetchJson("/api/signout", { method: "POST" });
    await refreshAuthStatus();
    setTemporaryStatus("Disconnected Gmail.");
  } catch (error) {
    setTemporaryStatus(error.message || "Unable to disconnect Gmail.");
  }
});

downloadCsvButton.addEventListener("click", () => {
  if (contacts.length === 0) {
    return;
  }

  const csv = stringifyCsv(contacts, csvHeaders);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const sourceName = csvFileInput.files[0]?.name || "contacts";
  const downloadName = contactsSourceName.replace(/\.csv$/i, "") + "-updated.csv";

  link.href = url;
  link.download = downloadName;
  link.click();
  URL.revokeObjectURL(url);
});

window.addEventListener("DOMContentLoaded", async () => {
  if (window.location.protocol === "file:") {
    return;
  }
  applyAuthQueryMessage();
  await refreshAuthStatus();
  await loadStoredContacts();
  syncActionButtons();
});

function renderDrafts() {
  draftList.innerHTML = "";
  downloadCsvButton.disabled = contacts.length === 0;

  if (contacts.length === 0) {
    statusText.textContent = "No contacts available. Upload a CSV or load the sample data.";
    syncActionButtons();
    return;
  }

  const drafts = getPendingDrafts();

  const draftedCount = contacts.filter((contact) => contact[draftMadeColumn] === "1").length;
  if (drafts.length === 0) {
    statusText.textContent = `All loaded contacts are already marked with ${draftMadeColumn}=1. Load a new file if you want more rows.`;
  } else {
    statusText.textContent = `${drafts.length} pending preview${drafts.length === 1 ? "" : "s"} ready from ${contactsSourceName}. ${draftedCount} contact${draftedCount === 1 ? "" : "s"} already marked with ${draftMadeColumn}=1.`;
  }

  drafts.forEach((draft) => {
    const fragment = draftCardTemplate.content.cloneNode(true);
    fragment.querySelector(".draftTitle").textContent = draft.contactLabel;
    fragment.querySelector(".draftSubtitle").textContent = draft.email;
    fragment.querySelector(".subjectPreview").textContent = draft.subject;
    fragment.querySelector(".bodyPreview").textContent = draft.body;
    fragment.querySelector(".richPreview").innerHTML = draft.htmlBody;
    fragment.querySelector(".attachmentPreview").textContent = draft.attachmentNote;
    fragment.querySelector(".draftStatusPreview").textContent = draft.statusNote;

    const openLink = fragment.querySelector(".openLink");
    openLink.href = draft.gmailUrl;

    const copyRichButton = fragment.querySelector(".copyRichButton");
    const copySubjectButton = fragment.querySelector(".copySubjectButton");

    copySubjectButton.addEventListener("click", async () => {
      const copied = await copyPlainText(draft.subject);
      if (copied) {
        flashButton(copySubjectButton, "Copy subject");
        setTemporaryStatus("Subject copied.");
      } else {
        setTemporaryStatus("Subject copy was blocked by the browser. Copy it manually from the preview.");
      }
    });

    copyRichButton.addEventListener("click", async () => {
      const copied = await copyRichBody(draft.htmlBody, draft.body);
      if (copied) {
        flashButton(copyRichButton, "Copy rich body");
        setTemporaryStatus("Rich body copied. Paste it into the Gmail message body with Ctrl+V.");
      } else {
        setTemporaryStatus("Rich copy was blocked by the browser. Try the localhost page or copy from the rich preview manually.");
      }
    });

    draftList.appendChild(fragment);
  });

  syncActionButtons();
}

function buildDraft(contact) {
  const senderName = senderNameInput.value.trim();
  const templateValues = {
    email: contact.email || "",
    firstName: contact.firstName || "there",
    company: contact.company || "your team",
    role: contact.role || "the role",
    notes: contact.notes || "",
    senderName,
    resumeFile: resumeFileInput.value.trim()
  };

  const signature = signatureInput.value.trim();
  const subject = interpolate(subjectTemplateInput.value, templateValues);
  const bodyCore = interpolate(bodyTemplateInput.value, templateValues).trim();
  const richBody = mergeBodyAndSignature(bodyCore, signature);
  const body = toPlainText(richBody);
  const htmlBody = renderRichText(richBody);
  const gmailUrl = buildGmailComposeUrl(contact.email, subject, body);
  const contactLabel = `${templateValues.firstName} at ${templateValues.company}`;
  const attachmentNote = templateValues.resumeFile
    ? `Build Gmail drafts will attach ${templateValues.resumeFile} from this folder.`
    : "No resume file set.";
  const statusNote = contact[draftMadeColumn] === "1"
    ? `${draftMadeColumn}=1`
    : `${draftMadeColumn}=0`;

  return {
    attachmentNote,
    contactLabel,
    email: contact.email,
    rowIndex: contact._rowIndex,
    subject,
    body,
    htmlBody,
    gmailUrl,
    statusNote
  };
}

async function ensureContactsLoaded() {
  if (csvFileInput.files.length > 0) {
    const file = csvFileInput.files[0];
    const text = await file.text();
    const imported = await fetchJson("/api/contacts/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        content: text,
        filename: file.name
      })
    });
    applyContactsPayload(imported);
    csvFileInput.value = "";
    return;
  }

  if (contacts.length === 0) {
    await loadStoredContacts();
  }
}

function getPendingDrafts() {
  return contacts
    .filter((contact) => contact.email && contact[draftMadeColumn] !== "1")
    .map((contact) => buildDraft(contact));
}

function syncActionButtons() {
  const pendingDrafts = getPendingDrafts();
  createDraftsButton.disabled = pendingDrafts.length === 0 || !gmailAuth.connected || !gmailAuth.configured;
  connectGmailButton.disabled = !gmailAuth.configured || gmailAuth.connected;
  disconnectGmailButton.disabled = !gmailAuth.connected;
}

async function refreshAuthStatus() {
  try {
    gmailAuth = await fetchJson("/api/auth/status");
  } catch (error) {
    gmailAuth = {
      configured: false,
      connected: false,
      email: ""
    };
  }

  if (!gmailAuth.configured) {
    gmailStatus.textContent = "Google OAuth is not configured yet.";
    gmailConfigHint.textContent = "Add google-oauth-client.json in this folder, then refresh the page.";
  } else if (!gmailAuth.connected) {
    gmailStatus.textContent = "Gmail not connected yet.";
    gmailConfigHint.textContent = "Connect once and the app will create drafts in that Gmail account.";
  } else {
    gmailStatus.textContent = `Connected to ${gmailAuth.email}.`;
    gmailConfigHint.textContent = "Build Gmail drafts will now create rich drafts directly in this account.";
  }

  syncActionButtons();
}

async function loadStoredContacts() {
  try {
    const stored = await fetchJson("/api/contacts");
    if (stored.exists) {
      applyContactsPayload(stored);
    }
  } catch (error) {
    setTemporaryStatus(error.message || "Unable to load saved contacts.");
  }
}

function applyContactsPayload(payload) {
  csvHeaders = payload.headers || [];
  contactsSourceName = payload.sourceName || "sample-contacts.csv";
  contacts = (payload.records || []).map((contact, index) => ({
    ...contact,
    _rowIndex: Number(contact._rowIndex ?? index),
    [draftMadeColumn]: contact[draftMadeColumn] || "0"
  }));
  renderDrafts();
}

function applyAuthQueryMessage() {
  const params = new URLSearchParams(window.location.search);
  const auth = params.get("auth");
  const message = params.get("message");

  if (auth === "success") {
    setTemporaryStatus("Gmail connected. You can build drafts now.");
  } else if (auth === "error") {
    setTemporaryStatus(message || "Gmail authorization failed.");
  }

  if (auth) {
    window.history.replaceState({}, document.title, window.location.pathname);
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || "Request failed.");
  }

  return data;
}

function interpolate(template, values) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => values[key] ?? "");
}

function buildGmailComposeUrl(email, subject, body) {
  const params = new URLSearchParams({
    view: "cm",
    fs: "1",
    to: email,
    su: subject,
    body
  });

  return `https://mail.google.com/mail/?${params.toString()}`;
}

function mergeBodyAndSignature(bodyCore, signature) {
  if (!signature) {
    return bodyCore.trim();
  }

  const bodyLines = bodyCore.split("\n");
  const signatureLines = signature.split("\n");
  const lastBodyLine = [...bodyLines].reverse().find((line) => line.trim() !== "") || "";
  const firstSignatureLine = signatureLines.find((line) => line.trim() !== "") || "";

  if (lastBodyLine.trim().toLowerCase() === firstSignatureLine.trim().toLowerCase()) {
    const trimmedBodyLines = [...bodyLines];
    for (let index = trimmedBodyLines.length - 1; index >= 0; index -= 1) {
      if (trimmedBodyLines[index].trim() === "") {
        continue;
      }
      trimmedBodyLines.splice(index, 1);
      break;
    }
    return `${trimmedBodyLines.join("\n").trim()}\n\n${signature}`.trim();
  }

  return `${bodyCore}\n\n${signature}`.trim();
}

function toPlainText(text) {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1: $2")
    .replace(/\*\*([^*]+)\*\*/g, "$1");
}

function renderRichText(text) {
  const escaped = escapeHtml(text);
  const linked = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  const bolded = linked.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const withAutoLinks = bolded.replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');

  return withAutoLinks
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function copyRichBody(htmlBody, plainTextBody) {
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      const item = new ClipboardItem({
        "text/html": new Blob([htmlBody], { type: "text/html" }),
        "text/plain": new Blob([plainTextBody], { type: "text/plain" })
      });
      await navigator.clipboard.write([item]);
      return true;
    }
  } catch (error) {
    // Fall through to DOM-based copy if HTML clipboard is blocked.
  }

  const richCopied = copyRichBodyWithSelection(htmlBody);
  if (richCopied) {
    return true;
  }

  return copyPlainText(plainTextBody);
}

async function copyPlainText(value) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (error) {
    // Fall through to execCommand-based plain-text copy.
  }

  return copyPlainTextWithSelection(value);
}

function copyRichBodyWithSelection(htmlBody) {
  const container = document.createElement("div");
  container.contentEditable = "true";
  container.innerHTML = htmlBody;
  container.style.position = "fixed";
  container.style.left = "-9999px";
  container.style.top = "0";
  container.style.opacity = "0";
  document.body.appendChild(container);

  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(container);
  selection.removeAllRanges();
  selection.addRange(range);

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } finally {
    selection.removeAllRanges();
    document.body.removeChild(container);
  }

  return copied;
}

function copyPlainTextWithSelection(value) {
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

function flashButton(button, originalText) {
  button.textContent = "Copied";
  window.setTimeout(() => {
    button.textContent = originalText;
  }, 1600);
}

function setTemporaryStatus(message) {
  const previous = statusText.textContent || defaultStatusText;
  statusText.textContent = message;
  window.setTimeout(() => {
    if (statusText.textContent === message) {
      statusText.textContent = previous;
    }
  }, 2800);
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

  const headers = rows[0].map((header) => header.trim());
  if (!headers.includes(draftMadeColumn)) {
    headers.push(draftMadeColumn);
  }

  const records = rows
    .slice(1)
    .filter((cells) => cells.some((cell) => cell.trim() !== ""))
    .map((cells) => {
      const record = {};
      headers.forEach((header, index) => {
        record[header] = (cells[index] || "").trim();
      });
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

  const lines = [
    resolvedHeaders.join(","),
    ...records.map((record) => resolvedHeaders.map((header) => escapeCsvValue(record[header] || "")).join(","))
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
