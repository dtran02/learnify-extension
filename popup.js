// ============================================================
//  popup.js  -  Learnify v2.0.0
// ============================================================

// ── Tab switching ─────────────────────────────────────────────
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab, .panel").forEach(el => el.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById("panel-" + tab.dataset.tab).classList.add("active");

    if (tab.dataset.tab === "history") loadHistory();
    if (tab.dataset.tab === "manual")  initManualPanel();
    if (tab.dataset.tab === "debug")   initDebugPanel();
    else                               stopDebugPanel();
  });
});


// ============================================================
//  Enabled toggle
// ============================================================
const toggleBtn  = document.getElementById("enabled-toggle");
const enabledLbl = document.getElementById("enabled-label");
let isEnabled = true;

chrome.storage.sync.get("enabled", data => {
  isEnabled = data.enabled !== false;
  toggleBtn.classList.toggle("on", isEnabled);
  enabledLbl.textContent = isEnabled ? "ON" : "OFF";
});
toggleBtn.addEventListener("click", () => {
  isEnabled = !isEnabled;
  chrome.storage.sync.set({ enabled: isEnabled });
  toggleBtn.classList.toggle("on", isEnabled);
  enabledLbl.textContent = isEnabled ? "ON" : "OFF";
});


// ============================================================
//  Manual mode toggle (in Settings)
// ============================================================
const manualToggle = document.getElementById("manual-toggle");
let isManualMode = false;

chrome.storage.sync.get("manualMode", data => {
  isManualMode = !!data.manualMode;
  manualToggle.classList.toggle("on", isManualMode);
});
manualToggle.addEventListener("click", () => {
  isManualMode = !isManualMode;
  manualToggle.classList.toggle("on", isManualMode);
  chrome.storage.sync.set({ manualMode: isManualMode });
});


// ============================================================
//  Load & save settings
// ============================================================
chrome.storage.sync.get(
  ["provider", "apiKey", "model", "difficulty", "knowledgeLevel", "language", "questionTypes"],
  data => {
    if (data.provider)       document.getElementById("sel-provider")  .value = data.provider;
    if (data.apiKey)         document.getElementById("inp-apikey")    .value = data.apiKey;
    if (data.model)          document.getElementById("inp-model")     .value = data.model;
    if (data.difficulty)     document.getElementById("sel-difficulty").value = data.difficulty;
    if (data.knowledgeLevel) document.getElementById("sel-knowledge") .value = data.knowledgeLevel;
    if (data.language)       document.getElementById("inp-language")  .value = data.language;
    if (data.questionTypes) {
      document.querySelectorAll(".checkbox-group input[type=checkbox]").forEach(cb => {
        cb.checked = data.questionTypes.includes(cb.value);
      });
    }
  }
);

document.getElementById("btn-save").addEventListener("click", () => {
  const questionTypes = Array.from(
    document.querySelectorAll(".checkbox-group input[type=checkbox]:checked")
  ).map(cb => cb.value);

  if (!questionTypes.length) { showSaveMsg("Select at least one question type!", true); return; }

  const provider = document.getElementById("sel-provider").value;
  const apiKey   = document.getElementById("inp-apikey").value.trim();

  chrome.storage.sync.set({
    provider,
    model:          document.getElementById("inp-model")     .value.trim(),
    difficulty:     document.getElementById("sel-difficulty").value,
    knowledgeLevel: document.getElementById("sel-knowledge") .value,
    language:       document.getElementById("inp-language")  .value.trim() || "English",
    questionTypes,
    enabled: isEnabled,
  }, () => showSaveMsg("Saved \u2713"));

  if (apiKey) {
    chrome.runtime.sendMessage({ type: "STORE_API_KEY", provider, apiKey });
  }
});

function showSaveMsg(msg, isError) {
  const el = document.getElementById("save-msg");
  el.textContent = msg;
  el.style.color = isError ? "var(--red)" : "var(--accent)";
  setTimeout(() => { el.textContent = ""; }, 2500);
}


// ============================================================
//  MANUAL AI PANEL
// ============================================================
const inputEl   = document.getElementById("manual-input");
const outputEl  = document.getElementById("manual-output");
const statusEl  = document.getElementById("manual-status");
const submitBtn = document.getElementById("btn-submit-output");
const copyBtn   = document.getElementById("btn-copy-prompt");
const previewEl = document.getElementById("parsed-preview");
const errorEl   = document.getElementById("parsed-error");

let currentPromptKey   = null;
let currentResponseKey = null;
let manualPollTimer    = null;

outputEl.addEventListener("input", () => {
  submitBtn.disabled = outputEl.value.trim().length === 0;
  previewEl.classList.remove("visible");
  errorEl  .classList.remove("visible");
});

copyBtn.addEventListener("click", () => {
  if (!inputEl.value) return;
  navigator.clipboard.writeText(inputEl.value).then(() => {
    copyBtn.textContent = "Copied!";
    setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
  });
});

submitBtn.addEventListener("click", () => {
  const raw = outputEl.value.trim();
  if (!raw || !currentResponseKey) return;

  try   { showPreview(parseAndPreview(raw)); }
  catch (e) { showParseError(e.message); }

  chrome.storage.local.set({ [currentResponseKey]: { response: raw, ts: Date.now() } });
  setManualStatus("ready", "Response submitted \u2014 extension is processing\u2026");
  submitBtn.disabled = true;
  outputEl.value     = "";
});

function initManualPanel() {
  if (manualPollTimer) clearInterval(manualPollTimer);
  checkForPendingPrompt();
  manualPollTimer = setInterval(checkForPendingPrompt, 800);
}

function checkForPendingPrompt() {
  chrome.storage.local.get(null, allData => {
    const entry = Object.entries(allData).find(([k]) => k.startsWith("lfy_manual_prompt_"));

    if (!entry) {
      chrome.storage.sync.get("manualMode", d => {
        if (d.manualMode) setManualStatus("waiting", "\u23F3 Waiting \u2014 navigate to a YouTube video to start\u2026");
        else              setManualStatus("", "Manual mode is OFF. Enable it in Settings.");
      });
      return;
    }

    const [key, data]  = entry;
    const chunkIndex   = data.chunkIndex;
    currentPromptKey   = key;
    currentResponseKey = "lfy_manual_response_" + chunkIndex;

    if (inputEl.dataset.promptKey !== key) {
      inputEl.dataset.promptKey = key;
      inputEl.value  = data.prompt || "";
      outputEl.value = "";
      submitBtn.disabled = true;
      previewEl.classList.remove("visible");
      errorEl  .classList.remove("visible");
      setManualStatus("waiting",
        "\u23F3 Prompt ready for chunk " + (chunkIndex + 1) +
        " \u2014 copy it, paste into any AI, paste response below");
    }
  });
}

function setManualStatus(type, text) {
  statusEl.textContent = text;
  statusEl.className   = "manual-status" + (type ? " " + type : "");
}

function parseAndPreview(raw) {
  let cleaned = raw
    .replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/\s*```$/, "").trim();
  const s = cleaned.indexOf("{"), e = cleaned.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error("No JSON object found.");
  cleaned = cleaned.slice(s, e + 1);
  let parsed;
  try   { parsed = JSON.parse(cleaned); }
  catch (err) { throw new Error("JSON parse error: " + err.message); }
  if (!parsed.question) throw new Error("Missing 'question' field. Keys: " + Object.keys(parsed).join(", "));
  return parsed;
}

function showPreview(parsed) {
  const q       = parsed.question;
  const optsEl  = document.getElementById("pv-opts");
  document.getElementById("pv-q").textContent = q.text || "(no question text)";
  optsEl.innerHTML = "";

  if (q.type === "multiple_choice") {
    const correct = String(q.correctAnswer || "").trim();
    const wrong   = Array.isArray(q.incorrectAnswers) ? q.incorrectAnswers : [];
    [correct, ...wrong.slice(0, 3)].forEach(ans => {
      const d = document.createElement("div");
      d.className   = "pv-opt" + (ans === correct ? " correct" : "");
      d.textContent = (ans === correct ? "\u2713 " : "  ") + ans;
      optsEl.appendChild(d);
    });
  } else if (q.type === "true_false") {
    const d = document.createElement("div");
    d.className   = "pv-opt correct";
    d.textContent = "\u2713 Answer: " + q.correctAnswer;
    optsEl.appendChild(d);
  }

  const parts = [];
  if (q.referenceTimestamp != null) parts.push("\uD83D\uDCCD " + fmtSec(q.referenceTimestamp) + " in video");
  if (parsed.summary) parts.push("\uD83D\uDCDD " + parsed.summary.slice(0, 80) + (parsed.summary.length > 80 ? "\u2026" : ""));
  document.getElementById("pv-ts").textContent = parts.join("   ");

  errorEl  .classList.remove("visible");
  previewEl.classList.add   ("visible");
}

function showParseError(msg) {
  errorEl .textContent = "Parse error: " + msg;
  errorEl .classList.add   ("visible");
  previewEl.classList.remove("visible");
}


// ============================================================
//  HISTORY
// ============================================================
function loadHistory() {
  chrome.storage.local.get("lfy_history", data => renderHistory(data.lfy_history || []));
}

function renderHistory(history) {
  document.getElementById("history-count").textContent =
    history.length + " question" + (history.length !== 1 ? "s" : "");

  const total   = history.length;
  const correct = history.filter(h => h.correct).length;
  document.getElementById("stat-total")  .textContent = total;
  document.getElementById("stat-correct").textContent = correct;
  document.getElementById("stat-pct")    .textContent =
    total > 0 ? Math.round((correct / total) * 100) + "%" : "\u2014";

  const list = document.getElementById("history-list");
  if (!history.length) {
    list.innerHTML = '<div class="empty-state"><div class="emoji">\uD83D\uDCDA</div>Watch a YouTube video to start!</div>';
    return;
  }

  list.innerHTML = history.slice(0, 50).map(h => {
    const typeLabel = { multiple_choice: "MC", true_false: "T/F" }[h.type] || h.type;
    const ts   = h.timestamp ? fmtSec(h.timestamp)                : "";
    const date = h.date      ? new Date(h.date).toLocaleDateString() : "";
    return '<div class="history-item">' +
      '<div class="history-item-header">' +
        '<div class="dot ' + (h.correct ? "correct" : "wrong") + '"></div>' +
        '<span class="history-q">' + esc(h.question || "") + '</span>' +
      '</div>' +
      '<div class="history-meta-row">' +
        '<span class="badge">' + typeLabel + '</span>' +
        (ts   ? '<span>@ ' + ts   + '</span>' : '') +
        (date ? '<span>'   + date + '</span>' : '') +
      '</div>' +
    '</div>';
  }).join("");
}

document.getElementById("btn-clear-history").addEventListener("click", () => {
  if (!confirm("Clear all question history?")) return;
  chrome.storage.local.remove("lfy_history", loadHistory);
});


// ============================================================
//  DEBUG PANEL
// ============================================================
let debugTimer = null;

function initDebugPanel() {
  refreshDebug();
  if (!debugTimer) debugTimer = setInterval(refreshDebug, 2000);
}

function stopDebugPanel() {
  if (debugTimer) { clearInterval(debugTimer); debugTimer = null; }
}

function refreshDebug() {
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    const tab = tabs[0];

    if (!tab || !tab.url || !tab.url.includes("youtube.com/watch")) {
      document.getElementById("dbg-not-youtube").style.display = "block";
      document.getElementById("dbg-content")    .style.display = "none";
      document.getElementById("dbg-not-youtube").textContent =
        tab?.url?.includes("youtube.com")
          ? "On YouTube but not on a video page.\nNavigate to a video to see debug info."
          : "Not on YouTube.\nOpen youtube.com/watch?v=\u2026 in the active tab.";
      return;
    }

    chrome.tabs.sendMessage(tab.id, { type: "LEARNIFY_GET_STATE" }, response => {
      if (chrome.runtime.lastError || !response) {
        document.getElementById("dbg-not-youtube").style.display = "block";
        document.getElementById("dbg-content")    .style.display = "none";
        document.getElementById("dbg-not-youtube").textContent =
          "Content script not responding.\n" +
          "Try reloading the YouTube page (F5),\n" +
          "then re-open this popup.";
        return;
      }
      renderDebugState(response);
    });
  });
}

function renderDebugState(s) {
  document.getElementById("dbg-not-youtube").style.display = "none";
  document.getElementById("dbg-content")    .style.display = "block";

  // Video section
  setDbg("dbg-detected", s.videoFound ? "Yes" : "No",  s.videoFound ? "ok" : "warn");
  setDbg("dbg-videoid",  s.videoId    || "\u2014",       s.videoId    ? ""   : "muted");
  setDbg("dbg-duration",
    s.videoDuration
      ? fmtSec(s.videoDuration) + " (" + Math.round(s.videoDuration / 60) + " min)"
      : "\u2014", "");

  // Transcript section
  const txCls = { ok: "ok", error: "error", fetching: "warn", idle: "muted" }[s.transcriptStatus] || "";
  setDbg("dbg-tx-status", s.transcriptStatus || "idle",  txCls);
  setDbg("dbg-tx-api",    s.transcriptApi    || "\u2014", s.transcriptApi  ? "ok"  : "muted");
  setDbg("dbg-tx-count",  s.transcriptCount != null ? s.transcriptCount + " segments" : "\u2014", "");
  setDbg("dbg-chunks",    s.chunksTotal      ? s.chunksTotal + " chunks" : "\u2014", "");

  // AI section
  const aiCls = { done: "ok", error: "error", working: "warn", idle: "muted" }[s.aiStatus] || "";
  setDbg("dbg-ai-status", s.aiStatus       || "idle",  aiCls);
  setDbg("dbg-q-ready",   s.questionsReady != null ? String(s.questionsReady) : "\u2014", "");
  setDbg("dbg-q-shown",   s.questionsShown != null ? String(s.questionsShown) : "\u2014", "");

  // Questions Schedule
  const qList  = document.getElementById("dbg-q-list");
  const qEmpty = document.getElementById("dbg-q-empty");
  const queue  = Array.isArray(s.questionQueue) ? s.questionQueue : [];

  // Remove old question rows (keep only the empty placeholder)
  qList.querySelectorAll(".dbg-q-row").forEach(el => el.remove());

  if (!queue.length) {
    qEmpty.style.display = "";
  } else {
    qEmpty.style.display = "none";
    queue.forEach((item, i) => {
      const row  = document.createElement("div");
      row.className = "dbg-q-item dbg-q-row";

      const ts   = document.createElement("span");
      ts.className  = "dbg-q-ts";
      ts.textContent = "Q" + (i + 1) + "  @  " + fmtSec(item.pauseAt);

      const pill = document.createElement("span");
      pill.className  = "dbg-q-pill " + (item.shown ? "shown" : "pending");
      pill.textContent = item.shown ? "shown" : "pending";

      row.appendChild(ts);
      row.appendChild(pill);
      qList.appendChild(row);
    });
  }

  // Error box
  const errBox = document.getElementById("dbg-error-box");
  if (s.lastError) {
    errBox.textContent = s.lastError;
    errBox.classList.add("visible");
  } else {
    errBox.classList.remove("visible");
  }
}

function setDbg(id, text, cls) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className   = "dbg-val" + (cls ? " " + cls : "");
}

document.getElementById("btn-dbg-retry").addEventListener("click", () => {
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    const tab = tabs[0];
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { type: "LEARNIFY_CMD", cmd: "retry" }, () => {
      // Optimistically clear displayed values
      ["dbg-tx-status","dbg-tx-api","dbg-tx-count","dbg-chunks",
       "dbg-ai-status","dbg-q-ready","dbg-q-shown"].forEach(id => setDbg(id, "\u2014", "muted"));
      document.getElementById("dbg-error-box").classList.remove("visible");
      document.querySelectorAll(".dbg-q-row").forEach(el => el.remove());
      document.getElementById("dbg-q-empty").style.display = "";
      setTimeout(refreshDebug, 1200);
    });
  });
});


// ============================================================
//  Utilities
// ============================================================
function fmtSec(s) {
  return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
}

function esc(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
