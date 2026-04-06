// ============================================================
//  transcript.js  -  Learnify v2.0.0
//
//  Page-side caption strategies (run in content script context).
//  Also provides: chunkTranscript, detectCreatorChapters.
// ============================================================


// ============================================================
//  Strategy CS-NET  -  Performance API network timing
//
//  YouTube's player makes caption/timedtext requests when the
//  video loads. The Performance API records these URLs, including
//  all auth tokens (pot, signature, expire, etc.). We re-fetch
//  the same URL that YouTube itself used — the most reliable
//  approach because the token is guaranteed valid.
// ============================================================
async function fetchViaNetworkTiming() {
  // Collect all timedtext URLs the player has already fetched
  const entries = performance.getEntriesByType("resource")
    .filter(e => e.name.includes("/api/timedtext"));

  if (!entries.length) throw new Error("No timedtext entries in performance timing");

  // Try newest entries first (most recent = most valid token)
  for (const entry of [...entries].reverse()) {
    try {
      const url = entry.name;
      // Prefer json3 format but keep the rest of the URL intact
      const jsonUrl = url.includes("fmt=") ? url : url + "&fmt=json3";
      const res = await fetch(jsonUrl, { credentials: "include" });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || text.length < 20) continue;
      const segs = parseAnyCaptionFormat(text);
      if (segs.length) return segs;

      // Try original URL without format change
      if (jsonUrl !== url) {
        const res2 = await fetch(url, { credentials: "include" });
        if (!res2.ok) continue;
        const text2 = await res2.text();
        const segs2 = parseAnyCaptionFormat(text2);
        if (segs2.length) return segs2;
      }
    } catch (_) {}
  }
  throw new Error("All timedtext timing entries yielded 0 segments");
}


// ============================================================
//  Strategy CS-0  -  direct baseUrl scan from page scripts
//
//  Reads inline <script> tags for ytInitialPlayerResponse and
//  extracts captionTrack.baseUrl using bracket-counting (safe
//  for large nested JSON objects that break regex).
// ============================================================
async function fetchViaDirectBaseUrl() {
  const baseUrl = findBaseUrlInScripts();
  if (!baseUrl) throw new Error("No captionTrack baseUrl found in page scripts");
  return fetchBaseUrl(baseUrl);
}

function findBaseUrlInScripts() {
  for (const el of document.querySelectorAll("script")) {
    const src = el.textContent || "";
    if (!src.includes("ytInitialPlayerResponse")) continue;
    // Use bracket-counting (safe for large nested JSON, unlike regex)
    const json = bracketExtract(src, "ytInitialPlayerResponse");
    if (!json) continue;
    try {
      const data   = JSON.parse(json);
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      const track  = pickBestTrack(tracks);
      if (track?.baseUrl) return track.baseUrl;
    } catch (_) {}
  }
  return null;
}


// ============================================================
//  Strategy CS-A  -  /youtubei/v1/player from content script
//
//  Content scripts share the tab's cookie store so this sends
//  the user's session cookies and avoids 403s.
// ============================================================
async function fetchViaPlayerCS(videoId) {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player", {
    method:      "POST",
    headers:     { "Content-Type": "application/json" },
    credentials: "include",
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

  const track = pickBestTrack(tracks);
  if (!track?.baseUrl) throw new Error("No usable caption URL");
  return fetchBaseUrl(track.baseUrl);
}


// ============================================================
//  Strategy CS-B  -  /api/timedtext from content script
// ============================================================
async function fetchViaTimedtextCS(videoId) {
  const langs   = ["en", "a.en", "en-US", "en-GB"];
  const formats = ["json3", "srv3", "srv1"];

  for (const lang of langs) {
    for (const fmt of formats) {
      try {
        const url = "https://www.youtube.com/api/timedtext?v=" + videoId
                  + "&lang=" + lang + "&fmt=" + fmt + "&xoaf=5";
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text || text.length < 20) continue;
        const segs = parseAnyCaptionFormat(text);
        if (segs.length) return segs;
      } catch (_) {}
    }
  }
  throw new Error("No captions via timedtext-CS");
}


// ============================================================
//  Strategy CS-C  -  fetch current page HTML with cookies
// ============================================================
async function fetchViaPageHTMLWithCookies(videoId) {
  const res = await fetch(window.location.href, { credentials: "include" });
  if (!res.ok) throw new Error("HTTP " + res.status + " fetching page HTML");
  const html   = await res.text();
  const tracks = extractTracksFromHTML(html);
  if (!tracks?.length) throw new Error("No captionTracks in page HTML");

  const track = pickBestTrack(tracks);
  if (!track?.baseUrl) throw new Error("No usable caption URL in page HTML");
  return fetchBaseUrl(track.baseUrl);
}

function extractTracksFromHTML(html) {
  const patterns = [
    /window\["ytInitialPlayerResponse"\]\s*=\s*(\{[\s\S]+?\});\s*/,
    /var ytInitialPlayerResponse\s*=\s*(\{[\s\S]+?\});\s*/,
    /ytInitialPlayerResponse\s*=\s*(\{[\s\S]+?\});\s*(?:var|let|const|<\/script>)/,
  ];
  for (const pat of patterns) {
    const m = html.match(pat);
    if (!m) continue;
    try {
      const data   = JSON.parse(m[1]);
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (tracks?.length) return tracks;
    } catch (_) {}
  }
  return null;
}


// ============================================================
//  Strategy CS-D  -  DOM transcript panel
//
//  Opens YouTube's built-in transcript panel by clicking the
//  "Show transcript" button, then reads timestamps + text
//  directly from the rendered DOM.
// ============================================================
async function fetchViaDOMTranscript() {
  // Both new and legacy YouTube UIs — wait for whichever appears first
  const newSel    = "transcript-segment-view-model";
  const legacySel = "#segments-container > ytd-transcript-segment-renderer";
  const anySeg    = newSel + ", " + legacySel;

  // --- Attempt 1: find the button directly ---
  let btn = findTranscriptButton();

  // --- Attempt 2: expand description "...more" then look again ---
  if (!btn) {
    const expandSels = [
      "#description-inline-expander #expand",
      "tp-yt-paper-button#expand",
      "#expand.yt-formatted-string",
      "ytd-text-inline-expander #expand",
    ];
    for (const sel of expandSels) {
      const el = document.querySelector(sel);
      if (el) { el.click(); break; }
    }
    // Poll up to 2 s for description to render transcript button
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 250));
      btn = findTranscriptButton();
      if (btn) break;
    }
  }

  // --- Attempt 3: open "..." more-actions menu ---
  if (!btn) {
    const opened = await openTranscriptViaMoreMenu();
    if (opened) {
      const appeared = await waitForDOMElement(anySeg, 6000);
      if (!appeared) throw new Error("Transcript panel did not open after menu click");
      await new Promise(r => setTimeout(r, 300));
      return scrapeTranscriptDOM();
    }
  }

  if (!btn) throw new Error("Show transcript button not found");

  btn.click();
  const appeared = await waitForDOMElement(anySeg, 6000);
  if (!appeared) throw new Error("Transcript panel did not open");
  await new Promise(r => setTimeout(r, 300));
  return scrapeTranscriptDOM();
}

function findTranscriptButton() {
  const selectors = [
    'button[aria-label="Show transcript"]',
    '#button[aria-label="Show transcript"]',
    "ytd-video-description-transcript-section-renderer #primary-button button",
    "#primary-button > ytd-button-renderer > yt-button-shape > button",
    "ytd-transcript-footer-renderer button",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

async function openTranscriptViaMoreMenu() {
  const menuBtnSels = [
    'ytd-menu-renderer button[aria-label="More actions"]',
    '#actions button[aria-label="More actions"]',
    'button[aria-label="More actions"]',
  ];
  let menuBtn = null;
  for (const sel of menuBtnSels) {
    menuBtn = document.querySelector(sel);
    if (menuBtn) break;
  }
  if (!menuBtn) return false;

  menuBtn.click();
  await new Promise(r => setTimeout(r, 600));

  const itemSels = [
    "ytd-menu-service-item-renderer",
    "tp-yt-paper-item",
    "yt-formatted-string",
  ];
  for (const sel of itemSels) {
    for (const el of document.querySelectorAll(sel)) {
      if (/transcript/i.test(el.textContent || "")) {
        el.click();
        return true;
      }
    }
  }

  document.body.click(); // close menu
  return false;
}

function waitForDOMElement(sel, timeout) {
  return new Promise(resolve => {
    if (document.querySelector(sel)) return resolve(true);
    const obs = new MutationObserver(() => {
      if (document.querySelector(sel)) { obs.disconnect(); resolve(true); }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { obs.disconnect(); resolve(false); }, timeout);
  });
}

function scrapeTranscriptDOM() {
  // ── New YouTube UI (2024+) ─────────────────────────────────
  // Structure: transcript-segment-view-model
  //   .ytwTranscriptSegmentViewModelTimestamp  → "2:44"
  //   span.yt-core-attributed-string[role="text"] → caption text
  const newNodes = document.querySelectorAll("transcript-segment-view-model");
  if (newNodes.length) {
    const segs = [];
    newNodes.forEach(node => {
      const tsEl   = node.querySelector(".ytwTranscriptSegmentViewModelTimestamp");
      const textEl = node.querySelector("span.yt-core-attributed-string[role='text']")
                  || node.querySelector("span.yt-core-attributed-string");
      const tsText = tsEl?.textContent?.trim();
      const text   = textEl?.textContent?.trim();
      if (!tsText || !text) return;
      const parts = tsText.split(":").map(Number).reverse();
      const start = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600;
      segs.push({ text, start, duration: 2 });
    });
    if (segs.length) return segs;
  }

  // ── Legacy YouTube UI ──────────────────────────────────────
  // Structure: ytd-transcript-segment-renderer
  //   div.segment-timestamp → "2:44"
  //   yt-formatted-string   → caption text
  const oldNodes = document.querySelectorAll(
    "#segments-container > ytd-transcript-segment-renderer"
  );
  if (oldNodes.length) {
    const segs = [];
    oldNodes.forEach(node => {
      const tsText = node.querySelector("div.segment-timestamp")?.textContent?.trim();
      const text   = node.querySelector("yt-formatted-string")?.textContent?.trim();
      if (!tsText || !text) return;
      const parts = tsText.split(":").map(Number).reverse();
      const start = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600;
      segs.push({ text, start, duration: 2 });
    });
    if (segs.length) return segs;
  }

  throw new Error("No transcript segments found in DOM (tried new + legacy selectors)");
}


// ============================================================
//  Strategy CS-E  -  /youtubei/v1/get_transcript with
//                    ytInitialData engagement panel params
// ============================================================
async function fetchViaGetTranscriptEndpoint() {
  // Wait up to 5s for ytInitialData to be populated
  let ytData = null;
  for (let i = 0; i < 20; i++) {
    if (window.ytInitialData?.engagementPanels) { ytData = window.ytInitialData; break; }
    await new Promise(r => setTimeout(r, 250));
  }
  if (!ytData) throw new Error("ytInitialData not available");

  const params = (ytData?.engagementPanels || [])
    .find(p =>
      p?.engagementPanelSectionListRenderer?.content
        ?.continuationItemRenderer?.continuationEndpoint?.getTranscriptEndpoint
    )
    ?.engagementPanelSectionListRenderer?.content
    ?.continuationItemRenderer?.continuationEndpoint?.getTranscriptEndpoint?.params;

  if (!params) throw new Error("No getTranscriptEndpoint params in ytInitialData");

  const hl          = ytData?.topbar?.desktopTopbarRenderer?.searchbox
                        ?.fusionSearchboxRenderer?.config?.webSearchboxConfig?.requestLanguage || "en";
  const visitorData = ytData?.responseContext?.webResponseContextExtensionData
                        ?.ytConfigData?.visitorData || "";
  const dateStr       = new Date().toISOString().split("T")[0].replace(/-/g, "");
  const clientVersion = "2." + dateStr + ".00.00";

  const res = await fetch(
    "https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false",
    {
      method:      "POST",
      headers:     { "Content-Type": "application/json" },
      credentials: "include",
      body:        JSON.stringify({
        context: {
          client:  { hl, visitorData, clientName: "WEB", clientVersion },
          request: { useSsl: true },
        },
        params,
      }),
    }
  );
  if (!res.ok) throw new Error("HTTP " + res.status);

  const data        = await res.json();
  const initialSegs = data?.actions?.[0]
    ?.updateEngagementPanelAction?.content?.transcriptRenderer
    ?.content?.transcriptSearchPanelRenderer?.body
    ?.transcriptSegmentListRenderer?.initialSegments || [];

  if (!initialSegs.length) throw new Error("No initialSegments in get_transcript response");

  const segs = [];
  for (const item of initialSegs) {
    const r = item?.transcriptSegmentRenderer;
    if (!r) continue;
    const text  = (r.snippet?.runs || []).map(x => x.text).join(" ").replace(/\n/g, " ").trim();
    const tsStr = r.startTimeText?.simpleText || "0:00";
    const parts = tsStr.split(":").map(Number).reverse();
    const start = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600;
    if (text) segs.push({ text, start, duration: 2 });
  }

  if (!segs.length) throw new Error("Parsed 0 segments from get_transcript");
  return segs;
}


// ============================================================
//  Strategy 1  -  ytInitialPlayerResponse already in the page
// ============================================================
async function getCaptionTrackFromPageData(videoId) {
  let playerResponse = null;

  for (let i = 0; i < 24; i++) {
    const r = window.ytInitialPlayerResponse;
    if (r?.videoDetails?.videoId === videoId) { playerResponse = r; break; }
    await new Promise(res => setTimeout(res, 250));
  }

  if (!playerResponse) playerResponse = extractPlayerResponseFromDOM(videoId);
  if (!playerResponse) throw new Error("ytInitialPlayerResponse not found");

  const tracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!tracks?.length) throw new Error("No captionTracks in page data");

  const track = pickBestTrack(tracks);
  if (!track?.baseUrl) throw new Error("No usable caption track URL");
  return fetchBaseUrl(track.baseUrl);
}


// ─── Shared helpers ────────────────────────────────────────────

function pickBestTrack(tracks) {
  if (!tracks?.length) return null;
  return tracks.find(t => t.languageCode === "en" && t.kind !== "asr")
      || tracks.find(t => t.languageCode === "en")
      || tracks.find(t => t.languageCode?.startsWith("en"))
      || tracks[0];
}

// Fetches a caption baseUrl, trying multiple formats and parsers.
async function fetchBaseUrl(baseUrl) {
  const urls = [
    baseUrl + "&fmt=json3",
    baseUrl + "&fmt=srv3",
    baseUrl + "&fmt=srv1",
    baseUrl,
  ];

  let lastResponse = "";

  for (const url of urls) {
    try {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || text.length < 20) continue;
      lastResponse = text;
      const segs = parseAnyCaptionFormat(text);
      if (segs.length) return segs;
    } catch (_) {}
  }

  // Include a preview of what we got to help diagnose format issues
  const preview = lastResponse.slice(0, 120).replace(/\s+/g, " ");
  throw new Error("Caption fetch yielded 0 segments. Response: " + (preview || "(empty)"));
}

// Tries all known caption format parsers in order.
function parseAnyCaptionFormat(text) {
  // JSON3 (YouTube's primary format)
  const j3 = parseJSON3CaptionsCS(text);
  if (j3.length) return j3;

  // WebVTT
  if (text.includes("WEBVTT")) {
    const vtt = parseVTTCaptions(text);
    if (vtt.length) return vtt;
  }

  // srv1/srv3 XML with <text> elements
  const xml = parseXMLCaptions(text);
  if (xml.length) return xml;

  return [];
}


// ─── Safe JSON extractor using bracket counting ──────────────
function extractPlayerResponseFromDOM(videoId) {
  for (const el of document.querySelectorAll("script")) {
    const src = el.textContent || "";
    if (!src.includes("ytInitialPlayerResponse")) continue;
    const json = bracketExtract(src, "ytInitialPlayerResponse");
    if (!json) continue;
    try {
      const p = JSON.parse(json);
      if (p?.videoDetails?.videoId === videoId) return p;
    } catch (_) {}
  }
  return null;
}

function bracketExtract(src, varName) {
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


// ─── Caption parsers ──────────────────────────────────────────

// JSON3 — accepts string or already-parsed object
function parseJSON3CaptionsCS(data) {
  try {
    const events = (typeof data === "string" ? JSON.parse(data) : data).events || [];
    return events
      .filter(e => e.segs?.length)
      .map(e => ({
        text:     e.segs.map(s => s.utf8 || "").join("").trim(),
        start:    (e.tStartMs    || 0)    / 1000,
        duration: (e.dDurationMs || 2000) / 1000,
      }))
      .filter(e => e.text && e.text !== "\n");
  } catch (_) { return []; }
}

// WebVTT
function parseVTTCaptions(vtt) {
  const segs  = [];
  const lines = vtt.split(/\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    // Look for timestamp lines:  00:00:01.000 --> 00:00:03.000
    const tm = line.match(/^(\d+:\d+[\d:.]+)\s*-->/);
    if (tm) {
      const start = parseVTTTime(tm[1]);
      const textLines = [];
      i++;
      while (i < lines.length && lines[i].trim() !== "") {
        // Strip VTT tags like <c>, <00:00:00.000>, etc.
        textLines.push(lines[i].trim().replace(/<[^>]+>/g, ""));
        i++;
      }
      const text = textLines.join(" ").trim();
      if (text) segs.push({ text, start, duration: 2 });
    } else {
      i++;
    }
  }
  return segs;
}

function parseVTTTime(ts) {
  const parts = ts.replace(",", ".").split(":").map(parseFloat).reverse();
  return (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600;
}

// srv1/srv3 XML with <text> or <p> elements
function parseXMLCaptions(xml) {
  try {
    const doc   = new DOMParser().parseFromString(xml, "text/xml");
    let nodes   = Array.from(doc.getElementsByTagName("text"));
    if (!nodes.length) nodes = Array.from(doc.getElementsByTagName("p"));
    return nodes.map(n => ({
      text:     decodeEntities((n.textContent || "").trim()),
      start:    parseFloat(n.getAttribute("start")    || n.getAttribute("begin")    || "0"),
      duration: parseFloat(n.getAttribute("dur")      || n.getAttribute("duration") || "2"),
    })).filter(e => e.text.length > 0);
  } catch (_) { return []; }
}

function decodeEntities(str) {
  try {
    const ta = document.createElement("textarea");
    ta.innerHTML = str;
    return ta.value;
  } catch (_) { return str; }
}


// ============================================================
//  Chapter detection
// ============================================================
function detectCreatorChapters() {
  try {
    const contents = window.ytInitialData?.contents
      ?.twoColumnWatchNextResults?.results?.results?.contents;
    if (!contents) return null;

    for (const c of contents) {
      const panels = c?.engagementPanelSectionListRenderer
        ?.content?.macroMarkersListRenderer?.contents;
      if (panels && panels.length > 1) {
        const chapters = panels.map(item => {
          const r = item.macroMarkersListItemRenderer;
          return {
            title: r?.title?.simpleText || "Chapter",
            start: parseChapterTime(r?.timeDescription?.simpleText || "0:00"),
          };
        });
        if (chapters.length > 1) return chapters;
      }
    }
  } catch (_) {}
  return null;
}

function parseChapterTime(text) {
  const parts = text.split(":").map(Number).reverse();
  return (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600;
}


// ============================================================
//  chunkTranscript
// ============================================================
function chunkTranscript(transcript, videoDuration, creatorChapters) {
  if (creatorChapters && creatorChapters.length >= 2) {
    console.log("[Learnify] Using", creatorChapters.length, "creator chapters");
    return chaptersToChunks(transcript, creatorChapters, videoDuration);
  }

  const mins      = (videoDuration || 60) / 60;
  const numChunks = Math.min(20, Math.max(2, Math.round(Math.sqrt(mins))));
  console.log("[Learnify]", Math.round(mins) + "min =>", numChunks, "chunks");
  const chunkDur  = (videoDuration || 60) / numChunks;
  const chunks    = [];

  for (let i = 0; i < numChunks; i++) {
    const s       = i * chunkDur;
    const e       = (i + 1) * chunkDur;
    const entries = transcript.filter(t => t.start >= s && t.start < e);
    if (!entries.length) continue;
    chunks.push({
      index:     i,
      startTime: s,
      endTime:   e,
      text:      entries.map(t => t.text).join(" "),
      entries,
    });
  }
  return chunks;
}

function chaptersToChunks(transcript, chapters, videoDuration) {
  return chapters.map((ch, i) => {
    const s       = ch.start;
    const e       = chapters[i + 1] ? chapters[i + 1].start : (videoDuration || 9999);
    const entries = transcript.filter(t => t.start >= s && t.start < e);
    return {
      index:     i,
      startTime: s,
      endTime:   e,
      title:     ch.title,
      text:      entries.map(t => t.text).join(" "),
      entries,
    };
  }).filter(c => c.text.trim().length > 0);
}
