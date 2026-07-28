/* =============================================================================
 * Places Scraper Pro - popup.js
 * ========================================================================== */

(() => {
  "use strict";

  // ---- Element refs ----
  const startBtn = document.getElementById("startBtn");
  const clearBtn = document.getElementById("clearBtn");
  const exportBtn = document.getElementById("exportBtn");
  const sendBtn = document.getElementById("sendBtn");
  const maxResultsInput = document.getElementById("maxResults");
  const progressEl = document.getElementById("progress");
  const countEl = document.getElementById("count");
  const logEl = document.getElementById("log");
  const webhookUrlInput = document.getElementById("webhookUrl");
  const webhookHeadersInput = document.getElementById("webhookHeaders");
  const webhookMethodSelect = document.getElementById("webhookMethod");
  const autoSendCheckbox = document.getElementById("autoSend");

  // ---- Helpers ----
  function sendMessage(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response || { ok: true });
        }
      });
    });
  }

  function addLogLine(message, type) {
    const line = document.createElement("div");
    line.className = "log-line" + (type ? ` log-${type}` : "");
    line.textContent = message;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function renderLog(log) {
    logEl.innerHTML = "";
    for (const entry of log) {
      const msg = entry.message || "";
      let type = "";
      if (/error|fail|could not|cannot/i.test(msg)) type = "error";
      else if (/ok|done|exported|success/i.test(msg)) type = "success";
      addLogLine(msg, type);
    }
  }

  // ---- Load saved webhook config ----
  async function loadConfig() {
    const cfg = await chrome.storage.local.get([
      "webhookUrl",
      "webhookHeaders",
      "webhookMethod",
      "autoSend",
      "maxResults"
    ]);
    if (cfg.webhookUrl) webhookUrlInput.value = cfg.webhookUrl;
    if (cfg.webhookHeaders) webhookHeadersInput.value = cfg.webhookHeaders;
    if (cfg.webhookMethod) webhookMethodSelect.value = cfg.webhookMethod;
    if (cfg.autoSend) autoSendCheckbox.checked = true;
    if (cfg.maxResults) maxResultsInput.value = cfg.maxResults;
  }

  async function saveConfig() {
    await chrome.storage.local.set({
      webhookUrl: webhookUrlInput.value.trim(),
      webhookHeaders: webhookHeadersInput.value.trim(),
      webhookMethod: webhookMethodSelect.value,
      autoSend: autoSendCheckbox.checked,
      maxResults: parseInt(maxResultsInput.value, 10) || 0
    });
  }

  // ---- Refresh state from background ----
  async function refreshState() {
    const state = await sendMessage({ type: "GET_STATE" });
    if (!state) return;
    const count = (state.records || []).length;
    countEl.textContent = count;
    exportBtn.disabled = count === 0;
    sendBtn.disabled = count === 0;
    if (state.progress) progressEl.textContent = state.progress;
    renderLog(state.log || []);
  }

  // ---- Event handlers ----
  startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    progressEl.textContent = "Starting…";
    const scope = document.querySelector('input[name="scope"]:checked').value;
    const maxResults = parseInt(maxResultsInput.value, 10) || 0;
    await saveConfig();
    await sendMessage({ type: "START_SCRAPE", scope, maxResults });
    // Poll for progress updates.
    startBtn.disabled = false;
  });

  clearBtn.addEventListener("click", async () => {
    await sendMessage({ type: "CLEAR" });
    progressEl.textContent = "Ready.";
    countEl.textContent = "0";
    exportBtn.disabled = true;
    sendBtn.disabled = true;
    logEl.innerHTML = "";
  });

  exportBtn.addEventListener("click", async () => {
    progressEl.textContent = "Generating CSV…";
    const res = await sendMessage({ type: "EXPORT_CSV" });
    if (res.ok) {
      progressEl.textContent = `Exported ${res.count} rows to ${res.filename}`;
    } else {
      progressEl.textContent = `Export failed: ${res.error || "unknown error"}`;
    }
    await refreshState();
  });

  sendBtn.addEventListener("click", async () => {
    await saveConfig();
    const url = webhookUrlInput.value.trim();
    if (!url) {
      progressEl.textContent = "Please enter a webhook URL.";
      return;
    }
    progressEl.textContent = "Sending to webhook…";
    const res = await sendMessage({
      type: "SEND_WEBHOOK",
      url,
      method: webhookMethodSelect.value,
      headers: webhookHeadersInput.value.trim()
    });
    if (res.ok) {
      progressEl.textContent = `Sent. Server responded: ${res.status} ${res.statusText}`;
    } else {
      progressEl.textContent = `Send failed: ${res.status || ""} ${res.statusText || res.error || ""}`;
    }
    await refreshState();
  });

  // Save config on change.
  [webhookUrlInput, webhookHeadersInput, webhookMethodSelect, autoSendCheckbox, maxResultsInput]
    .forEach((el) => el.addEventListener("change", saveConfig));

  // ---- Init ----
  loadConfig().then(refreshState);

  // Poll for live updates while the popup is open.
  setInterval(refreshState, 1500);
})();
