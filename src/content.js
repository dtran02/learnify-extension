// ============================================================
//  content.js  -  Learnify v2.0.0
//
//  Injected on ALL youtube.com pages (not just /watch).
//  Waits for SPA navigation to a watch page, then initialises.
//  Depends on: ai-config.js, transcript.js, overlay.js (loaded first).
// ============================================================

// ── Global debug state (read by popup Debug tab) ─────────────
window.__learnifyState = {
  running:          false,
  videoId:          null,
  videoDuration:    0,
  videoFound:       false,
  transcriptStatus: "idle",   // idle | fetching | ok | error
  transcriptApi:    null,
  transcriptCount:  0,
  chunksTotal:      0,
  questionsReady:   0,
  questionsShown:   0,
  aiStatus:         "idle",   // idle | working | done | error
  lastError:        null,
  questionsHidden:  false,
};

function lfy_setState(patch) {
  Object.assign(window.__learnifyState, patch);
}

// ── Per-page guard (prevent double-init on same video) ───────
let _activeVideoId  = null;
let _running        = false;
let _questionQueue  = [];   // exposed to debug panel via GET_STATE

// ── Message handler (popup <-> content script) ───────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "LEARNIFY_GET_STATE") {
    sendResponse({
      ...window.__learnifyState,
      videoFound:    !!document.querySelector("video"),
      questionQueue: _questionQueue.map(item => ({
        pauseAt: item.pauseAt,
        shown:   item.shown,
      })),
    });
    return false; // synchronous
  }

  if (msg.type === "LEARNIFY_CMD") {
    handleCommand(msg.cmd, msg.data);
    sendResponse({ ok: true });
    return false;
  }
});

function handleCommand(cmd, data) {
  if (cmd === "toggle_questions") {
    lfy_setState({ questionsHidden: !window.__learnifyState.questionsHidden });
  }
  if (cmd === "retry" && _activeVideoId) {
    lfy_bgMessage({ type: "CLEAR_SESSION", videoId: _activeVideoId }).then(() => {
      _running       = false;
      _activeVideoId = null;
      lfy_setState({
        running: false, videoId: null, videoDuration: 0, videoFound: false,
        transcriptStatus: "idle", transcriptApi: null, transcriptCount: 0,
        chunksTotal: 0, questionsReady: 0, questionsShown: 0,
        aiStatus: "idle", lastError: null,
      });
      tryInit();
    });
  }
}


// ============================================================
//  Bootstrap  -  run now and on every YouTube SPA navigation
// ============================================================
function isWatchPage() {
  return window.location.pathname === "/watch"
      && !!new URLSearchParams(window.location.search).get("v");
}

function getVideoId() {
  return new URLSearchParams(window.location.search).get("v") || null;
}

function tryInit() {
  if (!isWatchPage()) return;
  const vid = getVideoId();
  if (!vid) return;
  if (_running && _activeVideoId === vid) return; // already running for this video

  // New video — reset state
  _running       = true;
  _activeVideoId = vid;
  lfy_setState({
    running: true, videoId: vid, videoFound: false, videoDuration: 0,
    transcriptStatus: "idle", transcriptApi: null, transcriptCount: 0,
    chunksTotal: 0, questionsReady: 0, questionsShown: 0,
    aiStatus: "idle", lastError: null,
  });

  learnifyInit(vid).catch(err => {
    console.error("[Learnify] Unhandled init error:", err);
    lfy_setState({ running: false, lastError: err.message });
    _running = false;
  });
}

// Initial run (handles direct navigation to a watch URL)
tryInit();

// SPA navigation listener
window.addEventListener("yt-navigate-finish", () => {
  const vid = getVideoId();
  if (vid !== _activeVideoId) {
    _running = false; // allow re-init for new video
  }
  tryInit();
});


// ============================================================
//  Main initialisation
// ============================================================
async function learnifyInit(videoId) {
  console.log("[Learnify] Init:", videoId);

  // ── Load settings ────────────────────────────────────────
  const settings = await lfy_storageSync([
    "provider", "model",
    "difficulty", "knowledgeLevel", "language",
    "questionTypes", "enabled", "manualMode",
  ]);

  if (settings.enabled === false) {
    console.log("[Learnify] Disabled in settings.");
    lfy_setState({ running: false });
    _running = false;
    return;
  }

  const provider = settings.provider || AI_CONFIG.provider;
  AI_CONFIG.provider = provider;
  if (settings.model)          AI_CONFIG.models[provider]   = settings.model;
  if (settings.difficulty)     AI_CONFIG.difficulty         = settings.difficulty;
  if (settings.knowledgeLevel) AI_CONFIG.knowledgeLevel     = settings.knowledgeLevel;
  if (settings.language)       AI_CONFIG.language           = settings.language;
  if (settings.questionTypes?.length) AI_CONFIG.questionTypes = settings.questionTypes;
  AI_CONFIG.manualMode = !!settings.manualMode;

  if (!AI_CONFIG.manualMode) {
    const keyCheck = await lfy_bgMessage({ type: "CHECK_API_KEY", provider });
    if (!keyCheck.exists) {
      const msg = "No API key set \u2014 open popup \u2192 Settings";
      console.warn("[Learnify]", msg);
      lfy_setState({ running: false, lastError: msg });
      _running = false;
      return;
    }
  }

  // ── Wait for <video> element ─────────────────────────────
  const video = await lfy_waitFor(() => document.querySelector("video"), 15000);
  if (!video) {
    const msg = "Video element not found \u2014 try reloading";
    lfy_setState({ running: false, lastError: msg });
    _running = false;
    return;
  }
  await lfy_waitForDuration(video, 10000);

  // Guard: still on the same video?
  if (getVideoId() !== videoId) { _running = false; return; }

  lfy_setState({ videoFound: true, videoDuration: video.duration || 0 });
  console.log("[Learnify] Video ready:", videoId, Math.round((video.duration || 0) / 60) + "min");

  // ── Create overlay ───────────────────────────────────────
  const overlay = new QuizOverlay((signal, question, userAnswer) => {
    handleAnswer(signal, question, userAnswer, video, state);
  });
  overlay.inject();

  // ── Per-video mutable state ──────────────────────────────
  _questionQueue = [];   // reset for new video
  const state = {
    videoId,
    active:          true,   // set false on navigation away
    chunks:          [],
    questionQueue:   _questionQueue,  // shared reference for GET_STATE
    processedChunks: 0,
    runningSummary:  null,
    sessionResults:  [],
    overlayActive:   false,
    aiWorking:       false,
  };

  // ── Check session cache ──────────────────────────────────
  const cached = await lfy_localGet("session_" + videoId);
  if (cached?.questionQueue?.length > 0) {
    state.chunks        = cached.chunks          || [];
    const cq            = cached.questionQueue   || [];
    cq.forEach(q => _questionQueue.push(q));   // populate shared ref
    state.runningSummary  = cached.runningSummary  || null;
    state.processedChunks = cached.processedChunks || 0;

    lfy_setState({
      transcriptStatus: "ok",
      transcriptApi:    cached.transcriptApi   || "cached",
      transcriptCount:  cached.transcriptCount || 0,
      chunksTotal:      state.chunks.length,
      questionsReady:   state.questionQueue.length,
      aiStatus:         state.processedChunks >= state.chunks.length ? "done" : "working",
    });
    console.log("[Learnify] Loaded from cache:", state.processedChunks + "/" + state.chunks.length);

    if (state.processedChunks < state.chunks.length)
      setTimeout(() => processNextChunk(video, state), 2000);

    startWatcher(video, state, overlay);
    return;
  }

  // ── Fetch transcript ─────────────────────────────────────
  lfy_setState({ transcriptStatus: "fetching" });
  console.log("[Learnify] Fetching transcript...");

  let transcript, transcriptApi;
  const txErrors = [];

  // Strategy 0: Performance API network timing — reuse the exact timedtext URL
  // YouTube's player already fetched (includes pot token & all auth params).
  try {
    const t = await fetchViaNetworkTiming();
    if (t?.length) { transcript = t; transcriptApi = "network-timing"; }
  } catch (e) {
    console.warn("[Learnify] network-timing strategy failed:", e.message);
    txErrors.push("network-timing: " + e.message);
  }

  // Strategy 1: direct baseUrl scan from inline <script> tags (no API call)
  if (!transcript?.length) {
    try {
      const t = await fetchViaDirectBaseUrl();
      if (t?.length) { transcript = t; transcriptApi = "directBaseUrl"; }
    } catch (e) {
      console.warn("[Learnify] directBaseUrl strategy failed:", e.message);
      txErrors.push("directBaseUrl: " + e.message);
    }
  }

  // Strategy 2: ytInitialPlayerResponse from window object
  if (!transcript?.length) {
    try {
      const t = await getCaptionTrackFromPageData(videoId);
      if (t?.length) { transcript = t; transcriptApi = "pageData"; }
    } catch (e) {
      console.warn("[Learnify] pageData strategy failed:", e.message);
      txErrors.push("pageData: " + e.message);
    }
  }

  // Strategy 3: /youtubei/v1/player from content script WITH cookies
  if (!transcript?.length) {
    try {
      const t = await fetchViaPlayerCS(videoId);
      if (t?.length) { transcript = t; transcriptApi = "player-cs"; }
    } catch (e) {
      console.warn("[Learnify] player-cs strategy failed:", e.message);
      txErrors.push("player-cs: " + e.message);
    }
  }

  // Strategy 4: DOM transcript panel (click "Show transcript" button)
  if (!transcript?.length) {
    try {
      const t = await fetchViaDOMTranscript();
      if (t?.length) { transcript = t; transcriptApi = "dom"; }
    } catch (e) {
      console.warn("[Learnify] DOM transcript strategy failed:", e.message);
      txErrors.push("dom: " + e.message);
    }
  }

  // Strategy 5: /youtubei/v1/get_transcript with ytInitialData params
  if (!transcript?.length) {
    try {
      const t = await fetchViaGetTranscriptEndpoint();
      if (t?.length) { transcript = t; transcriptApi = "get_transcript"; }
    } catch (e) {
      console.warn("[Learnify] get_transcript strategy failed:", e.message);
      txErrors.push("get_transcript: " + e.message);
    }
  }

  // Strategy 6: fetch current page HTML with cookies
  if (!transcript?.length) {
    try {
      const t = await fetchViaPageHTMLWithCookies(videoId);
      if (t?.length) { transcript = t; transcriptApi = "pageHTML-cs"; }
    } catch (e) {
      console.warn("[Learnify] pageHTML-cs strategy failed:", e.message);
      txErrors.push("pageHTML-cs: " + e.message);
    }
  }

  // Strategy 7: /api/timedtext from content script WITH cookies
  if (!transcript?.length) {
    try {
      const t = await fetchViaTimedtextCS(videoId);
      if (t?.length) { transcript = t; transcriptApi = "timedtext-cs"; }
    } catch (e) {
      console.warn("[Learnify] timedtext-cs strategy failed:", e.message);
      txErrors.push("timedtext-cs: " + e.message);
    }
  }

  // Strategy 8: background service worker (last resort — no cookies, may 403)
  if (!transcript?.length) {
    try {
      const r = await lfy_bgMessage({ type: "FETCH_TRANSCRIPT", videoId });
      if (r.ok && r.transcript?.length) {
        transcript    = r.transcript;
        transcriptApi = r.api;
      } else {
        txErrors.push("background: " + (r.error || "empty"));
      }
    } catch (e) {
      txErrors.push("background: " + e.message);
    }
  }

  if (!transcript?.length) {
    const msg = "All transcript strategies failed. " + txErrors.join(" | ");
    console.error("[Learnify]", msg);
    lfy_setState({ transcriptStatus: "error", lastError: msg, running: false });
    _running = false;
    return;
  }

  lfy_setState({
    transcriptStatus: "ok",
    transcriptApi,
    transcriptCount:  transcript.length,
  });
  console.log("[Learnify] Transcript via", transcriptApi + ":", transcript.length, "segments");

  // ── Chunk transcript ─────────────────────────────────────
  const chapters = detectCreatorChapters();
  state.chunks   = chunkTranscript(transcript, video.duration || 0, chapters);

  if (!state.chunks.length) {
    const msg = "Could not create chunks (transcript may be empty)";
    lfy_setState({ lastError: msg, running: false });
    _running = false;
    return;
  }
  lfy_setState({ chunksTotal: state.chunks.length });

  // Persist minimal session so we can resume on reload
  await lfy_localSet("session_" + videoId, {
    chunks:          state.chunks,
    questionQueue:   [],
    runningSummary:  null,
    processedChunks: 0,
    transcriptApi,
    transcriptCount: transcript.length,
  });

  // ── Start AI processing ──────────────────────────────────
  lfy_setState({ aiStatus: "working" });
  processNextChunk(video, state);
  startWatcher(video, state, overlay);
}


// ============================================================
//  AI processing pipeline
// ============================================================
async function processNextChunk(video, state) {
  if (state.aiWorking)                          return;
  if (!state.active)                             return;
  if (state.processedChunks >= state.chunks.length) {
    console.log("[Learnify] All", state.questionQueue.length, "questions ready.");
    lfy_setState({ aiStatus: "done", questionsReady: state.questionQueue.length });
    return;
  }

  const idx   = state.processedChunks;
  const chunk = state.chunks[idx];
  state.aiWorking = true;
  lfy_setState({ aiStatus: "working" });
  console.log("[Learnify] Generating question", idx + 1, "of", state.chunks.length);

  let attempts = 0;
  while (true) {
    try {
      const r = await lfy_bgMessage({
        type:           "GENERATE_QUESTION",
        chunk,
        runningSummary: state.runningSummary,
        chunkIndex:     idx,
        totalChunks:    state.chunks.length,
        provider:       AI_CONFIG.provider,
        model:          AI_CONFIG.models[AI_CONFIG.provider],
        difficulty:     AI_CONFIG.difficulty,
        knowledgeLevel: AI_CONFIG.knowledgeLevel,
        language:       AI_CONFIG.language,
        questionTypes:  AI_CONFIG.questionTypes,
        manualMode:     AI_CONFIG.manualMode,
      });
      if (!r.ok) throw new Error(r.error);
      const result = r.result;
      if (!result?.question) throw new Error("AI returned no question object");

      state.runningSummary = result.runningSummary || result.summary || null;

      const q        = result.question;
      const rawPause = (q.pauseAt != null) ? q.pauseAt
                     : chunk.startTime + (chunk.endTime - chunk.startTime) * 0.8;
      const pauseAt  = Math.min(chunk.endTime - 1, Math.max(chunk.startTime + 1, rawPause));

      q.chunkSummary = result.summary || null;
      console.log("[Learnify] Question generated for chunk", idx + 1, "PauseAt:", lfy_fmt(pauseAt), "Question:", q);
      state.questionQueue.push({ question: q, pauseAt, shown: false });
      state.processedChunks++;
      state.aiWorking = false;

      lfy_setState({ questionsReady: state.questionQueue.length });
      console.log("[Learnify] Question", state.processedChunks, "ready. PauseAt:", lfy_fmt(pauseAt));

      // Persist updated session
      await lfy_localSet("session_" + state.videoId, {
        chunks:          state.chunks,
        questionQueue:   state.questionQueue,
        runningSummary:  state.runningSummary,
        processedChunks: state.processedChunks,
        transcriptApi:   window.__learnifyState.transcriptApi,
        transcriptCount: window.__learnifyState.transcriptCount,
      });

      if (state.processedChunks < state.chunks.length)
        setTimeout(() => processNextChunk(video, state), 800);
      else
        lfy_setState({ aiStatus: "done" });

      return;

    } catch (err) {
      attempts++;
      const msg = "AI error (chunk " + (idx + 1) + ", attempt " + attempts + "): " + err.message;
      console.error("[Learnify]", msg);
      lfy_setState({ aiStatus: "error", lastError: msg });

      if (attempts >= 3) {
        // Skip this chunk and continue
        state.aiWorking = false;
        state.processedChunks++;
        console.warn("[Learnify] Skipping chunk", idx + 1, "after 3 failures.");
        setTimeout(() => processNextChunk(video, state), 1000);
        return;
      }

      // Backoff: 5s, 10s
      await new Promise(r => setTimeout(r, attempts * 5000));
      lfy_setState({ aiStatus: "working" });
    }
  }
}


// ============================================================
//  Playback watcher  &  quiz trigger
// ============================================================
function startWatcher(video, state, overlay) {
  video.addEventListener("timeupdate", () => {
    if (!state.active)           return;
    if (state.overlayActive)     return;
    if (window.__learnifyState.questionsHidden) return;
    checkPauses(video, state, overlay);
  });

  // Deactivate when navigating to a different video
  window.addEventListener("yt-navigate-finish", function onNav() {
    if (getVideoId() !== state.videoId) {
      state.active = false;
      overlay.hide();
      window.removeEventListener("yt-navigate-finish", onNav);
    }
  });
}

function checkPauses(video, state, overlay) {
  const t = video.currentTime;
  for (const item of state.questionQueue) {
    if (!item.shown && t >= item.pauseAt && t <= item.pauseAt + 2.5) {
      item.shown          = true;
      state.overlayActive = true;
      lfy_setState({ questionsShown: (window.__learnifyState.questionsShown || 0) + 1 });
      video.pause();
      const idx = state.questionQueue.indexOf(item);
      overlay.show(item.question, idx, state.chunks.length);
      return;
    }
  }
}

function handleAnswer(signal, question, userAnswer, video, state) {
  if (signal === true || signal === false) {
    const entry = {
      videoId:    state.videoId,
      question:   question?.text     || "",
      type:       question?.type     || "unknown",
      correct:    signal,
      userAnswer: userAnswer != null ? String(userAnswer) : null,
      timestamp:  question?.pauseAt  || 0,
      date:       Date.now(),
    };
    state.sessionResults.push(entry);
    lfy_bgMessage({ type: "RECORD_ANSWER", entry });
  }
  state.overlayActive = false;
  video.play();
}


// ============================================================
//  Utilities
// ============================================================
function lfy_waitFor(fn, timeout) {
  return new Promise(resolve => {
    const found = fn();
    if (found) return resolve(found);
    const obs = new MutationObserver(() => {
      const el = fn();
      if (el) { obs.disconnect(); resolve(el); }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { obs.disconnect(); resolve(null); }, timeout);
  });
}

function lfy_waitForDuration(video, timeout) {
  return new Promise(resolve => {
    if (video.duration && isFinite(video.duration) && video.duration > 0) return resolve();
    video.addEventListener("loadedmetadata", resolve, { once: true });
    setTimeout(resolve, timeout);
  });
}

function lfy_storageSync(keys) {
  return new Promise(resolve => chrome.storage.sync.get(keys, resolve));
}

function lfy_localGet(key) {
  return new Promise(resolve =>
    chrome.storage.local.get(key, data => resolve(data[key] || null))
  );
}

function lfy_localSet(key, value) {
  return new Promise(resolve => chrome.storage.local.set({ [key]: value }, resolve));
}

function lfy_bgMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError)
        return reject(new Error(chrome.runtime.lastError.message));
      if (!response)
        return reject(new Error("No response from background"));
      resolve(response);
    });
  });
}
