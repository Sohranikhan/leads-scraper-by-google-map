/* =============================================================================
 * Places Scraper Pro - background.js (service worker)
 *
 * Responsibilities:
 *  - Receive scraped records from the content script and store them in
 *    chrome.storage.session so the popup can read them.
 *  - Generate CSV (with proper escaping + UTF-8 BOM for Excel) and trigger a
 *    download via chrome.downloads.
 *  - POST the scraped JSON array to a user-supplied webhook/API endpoint with
 *    custom headers, including retry-once-on-failure.
 *
 * NOTE on CORS: fetch() from a background service worker is subject to the
 * extension's host_permissions. We request google.com/maps in the manifest
 * and use optional_host_permissions for the webhook domain. If the user's
 * endpoint returns CORS errors or a non-2xx status, the popup will surface
 * the HTTP status / error message.
 * ========================================================================== */

// ---------------------------------------------------------------------------
// State: keep records in chrome.storage.session so the popup can read them
// even after it closes and reopens. We also keep an in-memory copy for speed.
// ---------------------------------------------------------------------------
let cachedRecords = [];

async function saveRecords(records) {
  cachedRecords = records;
  await chrome.storage.session.set({ records });
}

async function loadRecords() {
  const data = await chrome.storage.session.get("records");
  cachedRecords = data.records || [];
  return cachedRecords;
}

async function appendRecords(newRecords) {
  const existing = await loadRecords();
  const seen = new Set(existing.map((r) => r.place_id));
  const merged = [...existing];
  for (const r of newRecords) {
    if (!seen.has(r.place_id)) {
      merged.push(r);
      seen.add(r.place_id);
    }
  }
  await saveRecords(merged);
  return merged.length;
}

// ---------------------------------------------------------------------------
// Progress log (last 50 messages) kept in session storage for the popup
// ---------------------------------------------------------------------------
async function addLog(message) {
  const data = await chrome.storage.session.get("log");
  const log = data.log || [];
  log.push({ t: Date.now(), message });
  if (log.length > 50) log.shift();
  await chrome.storage.session.set({ log });
}

async function setProgress(message) {
  await chrome.storage.session.set({ progress: message });
  await addLog(message);
}

// ---------------------------------------------------------------------------
// CSV generation
// ---------------------------------------------------------------------------
const CSV_COLUMNS = [
  "business_name",
  "category",
  "rating",
  "review_count",
  "address",
  "phone",
  "website",
  "maps_url",
  "place_id",
  "latitude",
  "longitude",
  "hours"
];

function csvEscape(value) {
  if (value === null || value === undefined) return "";
  const s = String(value);
  if (/[",\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function buildCsv(records) {
  const header = CSV_COLUMNS.join(",");
  const rows = records.map((r) =>
    CSV_COLUMNS.map((c) => csvEscape(r[c])).join(",")
  );
  // Prepend UTF-8 BOM for Excel compatibility.
  return "\uFEFF" + [header, ...rows].join("\r\n");
}

function timestampFileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `places-export-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.csv`;
}

// ---------------------------------------------------------------------------
// Webhook / API dispatch
// ---------------------------------------------------------------------------
async function sendToWebhook(url, method, headersText, records) {
  if (!url) throw new Error("No webhook URL provided.");
  if (!records || !records.length) throw new Error("No records to send.");

  // Parse headers (one per line, "key: value")
  const headers = { "Content-Type": "application/json" };
  if (headersText) {
    for (const line of headersText.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim();
        if (key) headers[key] = val;
      }
    }
  }

  const body = JSON.stringify(records);
  const doFetch = () =>
    fetch(url, { method: method || "POST", headers, body });

  try {
    let res = await doFetch();
    if (!res.ok) {
      // Retry once on failure.
      await new Promise((r) => setTimeout(r, 800));
      res = await doFetch();
    }
    let respText = "";
    try { respText = await res.text(); } catch (_) {}
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      body: respText.slice(0, 500)
    };
  } catch (e) {
    return { ok: false, status: 0, statusText: "Network/CORS error", body: String(e) };
  }
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  // ---- From content script: progress updates ----
  if (message.type === "PROGRESS") {
    setProgress(message.message);
    sendResponse({ ok: true });
    return;
  }

  // ---- From content script: content ready ----
  if (message.type === "CONTENT_READY") {
    addLog(`Content script ready on ${message.url}`);
    sendResponse({ ok: true });
    return;
  }

  // ---- From content script: new records ----
  if (message.type === "RECORDS") {
    (async () => {
      const count = await appendRecords(message.records || []);
      await setProgress(`Stored ${count} total listings.`);
      // If streaming auto-send is on, send each new record now.
      const cfg = await chrome.storage.local.get("autoSend");
      if (cfg.autoSend) {
        const wh = await chrome.storage.local.get(["webhookUrl", "webhookHeaders", "webhookMethod"]);
        if (wh.webhookUrl) {
          const result = await sendToWebhook(wh.webhookUrl, wh.webhookMethod || "POST", wh.webhookHeaders || "", message.records || []);
          await setProgress(`Auto-send: ${result.ok ? "OK" : "FAILED"} (${result.status || result.statusText})`);
        }
      }
    })();
    sendResponse({ ok: true });
    return;
  }

  // ---- From popup: get current state ----
  if (message.type === "GET_STATE") {
    (async () => {
      const records = await loadRecords();
      const prog = await chrome.storage.session.get("progress");
      const log = await chrome.storage.session.get("log");
      sendResponse({
        records,
        progress: prog.progress || "",
        log: log.log || []
      });
    })();
    return true; // async
  }

  // ---- From popup: start scraping ----
  if (message.type === "START_SCRAPE") {
    (async () => {
      // Reset stored records before a fresh scrape.
      await saveRecords([]);
      await chrome.storage.session.set({ log: [] });
      await setProgress("Starting scrape…");

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) {
        await setProgress("No active tab found.");
        sendResponse({ ok: false, error: "No active tab." });
        return;
      }
      // Ensure content script is injected (it may already be).
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "PING" });
      } catch (_) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content-script.js"]
          });
        } catch (e) {
          await setProgress(`Could not inject script: ${String(e)}`);
          sendResponse({ ok: false, error: String(e) });
          return;
        }
      }
      chrome.tabs.sendMessage(tab.id, {
        type: "SCRAPE",
        scope: message.scope,
        maxResults: message.maxResults
      }, () => {
        if (chrome.runtime.lastError) {
          setProgress(`Content script error: ${chrome.runtime.lastError.message}`);
        }
      });
      sendResponse({ ok: true });
    })();
    return true; // async
  }

  // ---- From popup: export CSV ----
  if (message.type === "EXPORT_CSV") {
    (async () => {
      const records = await loadRecords();
      if (!records.length) {
        sendResponse({ ok: false, error: "No records to export." });
        return;
      }
      const csv = buildCsv(records);
      const filename = timestampFileName();
      const dataUrl = "data:text/csv;charset=utf-8," + encodeURIComponent(csv);
      chrome.downloads.download(
        { url: dataUrl, filename, saveAs: true },
        (downloadId) => {
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            addLog(`Exported ${records.length} rows to ${filename}`);
            sendResponse({ ok: true, downloadId, filename, count: records.length });
          }
        }
      );
    })();
    return true; // async
  }

  // ---- From popup: send to webhook ----
  if (message.type === "SEND_WEBHOOK") {
    (async () => {
      const records = await loadRecords();
      const result = await sendToWebhook(
        message.url,
        message.method,
        message.headers,
        records
      );
      addLog(`Webhook ${message.method} ${message.url} -> ${result.status} ${result.statusText}`);
      sendResponse(result);
    })();
    return true; // async
  }

  // ---- From popup: clear records ----
  if (message.type === "CLEAR") {
    (async () => {
      await saveRecords([]);
      await chrome.storage.session.set({ progress: "", log: [] });
      sendResponse({ ok: true });
    })();
    return true; // async
  }
});

// On startup, clear session records so stale data doesn't linger.
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.session.set({ records: [], log: [], progress: "" });
});
