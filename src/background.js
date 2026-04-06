// ============================================================
//  background.js  -  Learnify v2.0.0
//
//  Service worker: fetches transcripts on behalf of content
//  scripts (no CORS restrictions in service workers).
// ============================================================

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {

  if (msg.type === "FETCH_TRANSCRIPT") {
    fetchTranscript(msg.videoId)
      .then(r  => sendResponse({ ok: true,  transcript: r.transcript, api: r.api }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true; // keep port open for async response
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
