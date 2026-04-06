// ============================================================
//  background.js  -  Learnify v2.0.0
//
//  Service worker: fetches transcripts on behalf of content
//  scripts (no CORS restrictions in service workers).
// ============================================================

const API_KEY_NAMES = {
  anthropic:  "ANTHROPIC_API_KEY",
  openai:     "OPENAI_API_KEY",
  google:     "GOOGLE_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};


// ============================================================
//  AI config  (background copy — populated per GENERATE_QUESTION)
// ============================================================
const AI_CONFIG = {
  provider: "google",
  models: {
    openai:     "gpt-4o-mini",
    anthropic:  "claude-4-5-haiku-20241022",
    google:     "gemini-2.0-flash",
    openrouter: "openai/gpt-4o-mini",
  },
  endpoints: {
    openai:     "https://api.openai.com/v1/chat/completions",
    anthropic:  "https://api.anthropic.com/v1/messages",
    google:     "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
    openrouter: "https://openrouter.ai/api/v1/chat/completions",
  },
  difficulty:     "medium",
  knowledgeLevel: "general",
  questionTypes:  ["multiple_choice", "true_false"],
  language:       "English",
  maxTokens:      1200,
  temperature:    0.7,
  manualMode:     false,
};

function lfy_fmt(s) {
  return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
}


// ============================================================
//  buildPrompt
// ============================================================
function buildPrompt(chunk, previousSummary, chunkIndex, totalChunks) {
  const systemPrompt =
`You are an expert educational assistant. You MUST respond with a single valid JSON object only.
No markdown fences, no explanation text before or after. Just the raw JSON object.`;

  const types      = AI_CONFIG.questionTypes;
  const chosenType = types[Math.floor(Math.random() * types.length)];

  const typeInstructions = chosenType === "multiple_choice"
    ? `Question type: multiple_choice
"correctAnswer": the exact text of the correct answer (string)
"incorrectAnswers": exactly 3 plausible but wrong answers (array of strings)`
    : `Question type: true_false
"correctAnswer": true or false (boolean)
"incorrectAnswers": [] (empty array)`;

  const summaryBlock = previousSummary
    ? "RUNNING SUMMARY OF PREVIOUS SECTIONS:\n" + previousSummary + "\n\n"
    : "";

  const userPrompt =
`${summaryBlock}VIDEO TRANSCRIPT (chunk ${chunkIndex + 1} of ${totalChunks}, covers ${lfy_fmt(chunk.startTime)}-${lfy_fmt(chunk.endTime)}):
${chunk.text}

TASK:
1. Generate ONE quiz question at ${AI_CONFIG.difficulty} difficulty for a "${AI_CONFIG.knowledgeLevel}" knowledge level learner.
2. Identify the specific timestamp (seconds) where the answer comes from.
3. Write a 2-3 sentence summary of this chunk.
4. Respond in ${AI_CONFIG.language}.

${typeInstructions}

OUTPUT - respond with ONLY this JSON object:
{
  "summary": "<2-3 sentence summary of this chunk>",
  "runningSummary": "<cumulative summary of entire video so far, max 120 words>",
  "question": {
    "type": "${chosenType}",
    "text": "<the question text>",
    "correctAnswer": <string for multiple_choice, boolean for true_false>,
    "incorrectAnswers": [<wrong answers>],
    "explanation": "<why the correct answer is right, 1-2 sentences>",
    "referenceTimestamp": <seconds as number>,
    "pauseAt": <seconds as number, roughly 80% through this chunk>,
    "chunkStart": ${chunk.startTime},
    "chunkEnd": ${chunk.endTime}
  }
}`;

  return { systemPrompt, userPrompt, fullPrompt: systemPrompt + "\n\n" + userPrompt };
}


// ============================================================
//  callAI  -  entry point
// ============================================================
async function callAI(chunk, previousSummary, chunkIndex, totalChunks) {
  const { systemPrompt, userPrompt, fullPrompt } =
    buildPrompt(chunk, previousSummary, chunkIndex, totalChunks);

  return AI_CONFIG.manualMode
    ? callAIManual(fullPrompt, chunkIndex)
    : callAILive(systemPrompt, userPrompt);
}


// ============================================================
//  callAIManual  -  write prompt to storage, poll for paste
// ============================================================
async function callAIManual(fullPrompt, chunkIndex) {
  const promptKey   = "lfy_manual_prompt_"   + chunkIndex;
  const responseKey = "lfy_manual_response_" + chunkIndex;

  await new Promise(r => chrome.storage.local.remove(responseKey, r));
  await new Promise(r => chrome.storage.local.set(
    { [promptKey]: { prompt: fullPrompt, chunkIndex, ts: Date.now() } }, r));

  const raw = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 300000; // 5 min
    const iv = setInterval(() => {
      chrome.storage.local.get(responseKey, data => {
        if (data[responseKey]?.response) {
          clearInterval(iv);
          resolve(data[responseKey].response);
        } else if (Date.now() > deadline) {
          clearInterval(iv);
          reject(new Error("Manual mode: timed out waiting for response"));
        }
      });
    }, 500);
  });

  await new Promise(r => chrome.storage.local.remove(promptKey, r));
  await new Promise(r => chrome.storage.local.remove(responseKey, r));
  return parseAndNormalise(raw);
}


// ============================================================
//  callAILive  -  direct API call (reads key from storage)
// ============================================================
async function callAILive(systemPrompt, userPrompt) {
  const provider = AI_CONFIG.provider;
  const model    = AI_CONFIG.models[provider];
  const endpoint = AI_CONFIG.endpoints[provider].replace("{model}", model);

  const keyName = API_KEY_NAMES[provider];
  const stored  = await new Promise(r => chrome.storage.local.get(keyName, r));
  const apiKey  = stored[keyName];
  if (!apiKey) throw new Error("No API key stored for provider: " + provider + " \u2014 open popup \u2192 Settings");

  let raw = "";

  // ── Google Gemini ──────────────────────────────────────────
  if (provider === "google") {
    const res = await fetch(endpoint + "?key=" + apiKey, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: systemPrompt + "\n\n" + userPrompt }] }],
        generationConfig: {
          temperature:      AI_CONFIG.temperature,
          maxOutputTokens:  AI_CONFIG.maxTokens,
          responseMimeType: "application/json",
        },
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error("Gemini " + res.status + ": " + err.slice(0, 200));
    }
    const data = await res.json();
    raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (!raw) throw new Error("Gemini returned empty content. Response: " + JSON.stringify(data).slice(0, 300));

  // ── OpenAI / OpenRouter ───────────────────────────────────
  } else if (provider === "openai" || provider === "openrouter") {
    const res = await fetch(endpoint, {
      method:  "POST",
      headers: {
        "Content-Type":  "application/json",
        "Authorization": "Bearer " + apiKey,
        ...(provider === "openrouter" ? { "HTTP-Referer": "https://learnify-extension", "X-Title": "Learnify" } : {}),
      },
      body: JSON.stringify({
        model,
        max_tokens:      AI_CONFIG.maxTokens,
        temperature:     AI_CONFIG.temperature,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user",   content: userPrompt   },
        ],
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error((provider === "openai" ? "OpenAI " : "OpenRouter ") + res.status + ": " + err.slice(0, 200));
    }
    const data = await res.json();
    raw = data?.choices?.[0]?.message?.content || "";

  // ── Anthropic ─────────────────────────────────────────────
  } else if (provider === "anthropic") {
    const res = await fetch(endpoint, {
      method:  "POST",
      headers: {
        "Content-Type":                            "application/json",
        "x-api-key":                               apiKey,
        "anthropic-version":                       "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens:  AI_CONFIG.maxTokens,
        temperature: AI_CONFIG.temperature,
        system:      systemPrompt,
        messages:    [{ role: "user", content: userPrompt }],
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error("Anthropic " + res.status + ": " + err.slice(0, 200));
    }
    const data = await res.json();
    raw = data?.content?.[0]?.text || "";

  } else {
    throw new Error("Unknown AI provider: " + provider);
  }

  return parseAndNormalise(raw);
}


// ============================================================
//  parseAndNormalise
// ============================================================
function parseAndNormalise(raw) {
  if (!raw || typeof raw !== "string") throw new Error("AI returned empty response");

  let cleaned = raw
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/, "")
    .replace(/\s*```$/, "")
    .trim();

  const s = cleaned.indexOf("{");
  const e = cleaned.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error("No JSON object found in response: " + raw.slice(0, 120));
  cleaned = cleaned.slice(s, e + 1);

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error("JSON parse failed: " + err.message + " | Extracted: " + cleaned.slice(0, 200));
  }

  if (!parsed.question) {
    throw new Error("Missing 'question' field. Keys present: " + Object.keys(parsed).join(", "));
  }

  const q = parsed.question;

  if (q.type === "multiple_choice") {
    const correct   = String(q.correctAnswer || "").trim();
    const incorrect = Array.isArray(q.incorrectAnswers) ? q.incorrectAnswers : [];
    const all       = [correct, ...incorrect.slice(0, 3)];
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
    const letters   = ["A", "B", "C", "D"];
    q.options       = all.map((a, i) => letters[i] + ") " + a);
    q.correctAnswer = letters[all.indexOf(correct)] || "A";

  } else if (q.type === "true_false") {
    if (typeof q.correctAnswer === "string")
      q.correctAnswer = q.correctAnswer.toLowerCase() === "true";
    q.options = [];
  }

  if (typeof q.pauseAt !== "number" || isNaN(q.pauseAt))
    q.pauseAt = (q.chunkStart || 0) + ((q.chunkEnd || 60) - (q.chunkStart || 0)) * 0.8;

  if (typeof q.referenceTimestamp !== "number")
    q.referenceTimestamp = q.pauseAt;

  return parsed;
}


chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {

  if (msg.type === "FETCH_TRANSCRIPT") {
    fetchTranscript(msg.videoId)
      .then(r  => sendResponse({ ok: true,  transcript: r.transcript, api: r.api }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true; // keep port open for async response
  }

  if (msg.type === "CHECK_API_KEY") {
    const keyName = API_KEY_NAMES[msg.provider];
    if (!keyName) { sendResponse({ ok: true, exists: false }); return false; }
    chrome.storage.local.get(keyName, data => {
      sendResponse({ ok: true, exists: !!data[keyName] });
    });
    return true;
  }

  if (msg.type === "GENERATE_QUESTION") {
    AI_CONFIG.provider              = msg.provider;
    AI_CONFIG.models[msg.provider]  = msg.model;
    AI_CONFIG.difficulty            = msg.difficulty;
    AI_CONFIG.knowledgeLevel        = msg.knowledgeLevel;
    AI_CONFIG.language              = msg.language;
    AI_CONFIG.questionTypes         = msg.questionTypes;
    AI_CONFIG.manualMode            = msg.manualMode;
    callAI(msg.chunk, msg.runningSummary, msg.chunkIndex, msg.totalChunks)
      .then(r  => sendResponse({ ok: true,  result: r }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === "STORE_API_KEY") {
    const keyName = API_KEY_NAMES[msg.provider];
    if (keyName) {
      chrome.storage.local.set({ [keyName]: msg.apiKey }, () => sendResponse({ ok: true }));
    } else {
      sendResponse({ ok: false, error: "Unknown provider: " + msg.provider });
    }
    return true;
  }

  if (msg.type === "RECORD_ANSWER") {
    chrome.storage.local.get("lfy_history", data => {
      const h = [msg.entry].concat(data.lfy_history || []).slice(0, 500);
      chrome.storage.local.set({ lfy_history: h }, () => sendResponse({ ok: true }));
    });
    return true;
  }

  if (msg.type === "CLEAR_SESSION") {
    chrome.storage.local.remove("session_" + msg.videoId,
      () => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "CLEAR_HISTORY") {
    chrome.storage.local.remove("lfy_history",
      () => sendResponse({ ok: true }));
    return true;
  }
});


// ============================================================
//  Transcript entry point  -  background strategies
//
//  NOTE: The background service worker does NOT have access to
//  the user's YouTube session cookies (MV3 constraint). All
//  strategies here work without authentication.
//
//  The primary strategies now live in the content script
//  (transcript.js: fetchViaPlayerCS, fetchViaTimedtextCS).
//  This background is only called as a last resort.
// ============================================================
async function fetchTranscript(videoId) {
  const errors = [];

  // Strategy BG-1: fetch the YouTube watch page HTML, extract
  // ytInitialPlayerResponse from the raw HTML, get caption URL.
  // No cookies needed — YouTube serves the page to anonymous users,
  // and the embedded caption URLs contain their own auth tokens.
  try {
    const t = await fetchViaPageHTML(videoId);
    if (t.length) return { transcript: t, api: "pageHTML" };
  } catch (e) {
    errors.push("pageHTML: " + e.message);
    console.warn("[Learnify bg] pageHTML strategy failed:", e.message);
  }

  // Strategy BG-2: /api/timedtext (public endpoint, no auth)
  try {
    const t = await fetchViaTimedtext(videoId);
    if (t.length) return { transcript: t, api: "timedtext" };
  } catch (e) {
    errors.push("timedtext: " + e.message);
    console.warn("[Learnify bg] timedtext failed:", e.message);
  }

  // Strategy BG-3: /youtubei/v1/player (may 403 without cookies)
  try {
    const t = await fetchViaPlayer(videoId);
    if (t.length) return { transcript: t, api: "player" };
  } catch (e) {
    errors.push("player: " + e.message);
    console.warn("[Learnify bg] player strategy failed:", e.message);
  }

  throw new Error("All transcript strategies failed. " + errors.join(" | "));
}


// ============================================================
//  Strategy BG-1:  fetch YouTube watch page HTML
// ============================================================
async function fetchViaPageHTML(videoId) {
  const res = await fetch("https://www.youtube.com/watch?v=" + videoId, {
    credentials: "omit",
    headers: {
      // Pretend to be a browser — YouTube serves a richer page this way
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
        "AppleWebKit/537.36 (KHTML, like Gecko) " +
        "Chrome/124.0.0.0 Safari/537.36",
    },
  });
  if (!res.ok) throw new Error("HTTP " + res.status);

  const html   = await res.text();
  const json   = bracketExtractBG(html, "ytInitialPlayerResponse");
  if (!json)   throw new Error("ytInitialPlayerResponse not found in page HTML");

  let data;
  try   { data = JSON.parse(json); }
  catch (e) { throw new Error("JSON parse failed: " + e.message); }

  const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!tracks?.length) throw new Error("No captionTracks in page HTML player response");

  const track = tracks.find(t => t.languageCode === "en" && t.kind !== "asr")
             || tracks.find(t => t.languageCode === "en")
             || tracks.find(t => t.languageCode?.startsWith("en"))
             || tracks[0];

  if (!track?.baseUrl) throw new Error("No usable caption URL");

  const xmlRes = await fetch(track.baseUrl, { credentials: "omit" });
  if (!xmlRes.ok) throw new Error("HTTP " + xmlRes.status + " fetching caption XML");
  const xml  = await xmlRes.text();
  const segs = parseXML(xml);
  if (!segs.length) throw new Error("Caption XML yielded 0 segments");
  return segs;
}

// Bracket-counting JSON extractor (safe for large nested objects)
function bracketExtractBG(src, varName) {
  const idx = src.indexOf(varName);
  if (idx === -1) return null;
  const start = src.indexOf("{", idx);
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (esc)        { esc = false;   continue; }
    if (c === "\\") { esc = true;    continue; }
    if (c === '"')  { inStr = !inStr; continue; }
    if (inStr)      continue;
    if (c === "{")  depth++;
    else if (c === "}") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  return null;
}


// ============================================================
//  Strategy 1:  /youtubei/v1/player
// ============================================================
async function fetchViaPlayer(videoId) {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      videoId,
      context: {
        client: {
          clientName:    "WEB",
          clientVersion: "2.20240101.00.00",
          hl:            "en",
          gl:            "US",
        },
      },
    }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);

  const data   = await res.json();
  const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!tracks?.length) throw new Error("No captionTracks in player response");

  // Prefer manually-created English captions; fall back to auto-generated, then anything
  const track = tracks.find(t => t.languageCode === "en" && t.kind !== "asr")
             || tracks.find(t => t.languageCode === "en")
             || tracks.find(t => t.languageCode?.startsWith("en"))
             || tracks[0];

  if (!track?.baseUrl) throw new Error("No usable caption URL");

  const xml = await (await fetch(track.baseUrl, { credentials: "omit" })).text();
  const segs = parseXML(xml);
  if (!segs.length) throw new Error("Caption XML yielded 0 segments");
  return segs;
}


// ============================================================
//  Strategy 2:  /youtubei/v1/get_transcript
// ============================================================
async function fetchViaGetTranscript(videoId, client) {
  const isAndroid = client === "ANDROID";
  const res = await fetch("https://www.youtube.com/youtubei/v1/get_transcript", {
    method: "POST",
    headers: {
      "Content-Type":          "application/json",
      "X-YouTube-Client-Name": isAndroid ? "3" : "1",
    },
    body: JSON.stringify({
      videoId,
      params:  "CgIQBg==",
      context: isAndroid
        ? { client: { clientName: "ANDROID", clientVersion: "19.09.37", androidSdkVersion: 30 } }
        : { client: { clientName: "WEB",     clientVersion: "2.20231219.04.00" } },
    }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);

  const data    = await res.json();
  const actions = data?.actions;
  if (!actions) throw new Error("No actions in response");

  const segs = [];
  for (const action of actions) {
    const groups = action?.updateEngagementPanelAction?.content
      ?.transcriptRenderer?.body?.transcriptBodyRenderer?.cueGroups;
    if (!groups) continue;
    for (const g of groups) {
      const cue = g?.transcriptCueGroupRenderer?.cues?.[0]?.transcriptCueRenderer;
      if (!cue) continue;
      const text  = cue.cue?.simpleText
                 || (cue.cue?.runs || []).map(r => r.text).join("")
                 || "";
      const start = parseInt(cue.startOffsetMs || "0",    10) / 1000;
      const dur   = parseInt(cue.durationMs    || "2000", 10) / 1000;
      if (text.trim()) segs.push({ text: text.trim(), start, duration: dur });
    }
  }

  if (!segs.length) throw new Error("Parsed 0 segments from get_transcript");
  return segs;
}


// ============================================================
//  Strategy 3:  /api/timedtext
// ============================================================
async function fetchViaTimedtext(videoId) {
  const langs   = ["en", "en-US", "en-GB", "a.en"];
  const formats = ["json3", "srv3"];

  for (const lang of langs) {
    for (const fmt of formats) {
      try {
        const url  = "https://www.youtube.com/api/timedtext?v=" + videoId
                   + "&lang=" + lang + "&fmt=" + fmt + "&xoaf=5";
        const res  = await fetch(url, { credentials: "omit" });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text || text.length < 50) continue;
        const parsed = fmt === "json3" ? parseJSON3(text) : parseXML(text);
        if (parsed.length) return parsed;
      } catch (_) { /* try next combo */ }
    }
  }
  throw new Error("No captions found via timedtext");
}


// ============================================================
//  Parsers  (no DOMParser in service workers)
// ============================================================
function parseXML(xml) {
  const segs = [];
  const re   = /<(?:text|p)[^>]*\bstart="([\d.]+)"[^>]*(?:\bdur="([\d.]+)")?[^>]*>([\s\S]*?)<\/(?:text|p)>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const text = m[3]
      .replace(/<[^>]+>/g,  "")
      .replace(/&amp;/g,    "&")
      .replace(/&lt;/g,     "<")
      .replace(/&gt;/g,     ">")
      .replace(/&#39;/g,    "'")
      .replace(/&quot;/g,   '"')
      .trim();
    if (text) segs.push({ text, start: parseFloat(m[1]), duration: parseFloat(m[2] || "2") });
  }
  return segs;
}

function parseJSON3(jsonText) {
  try {
    return (JSON.parse(jsonText).events || [])
      .filter(e => e.segs?.length)
      .map(e => ({
        text:     e.segs.map(s => s.utf8 || "").join("").trim(),
        start:    (e.tStartMs    || 0)    / 1000,
        duration: (e.dDurationMs || 2000) / 1000,
      }))
      .filter(e => e.text && e.text !== "\n");
  } catch (_) { return []; }
}
