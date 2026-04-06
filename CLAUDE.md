# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A Chrome Manifest V3 extension that injects quiz questions into YouTube videos. There is no build step — load the folder directly via `chrome://extensions` → Developer Mode → Load unpacked.

## How to Reload After Changes

1. Go to `chrome://extensions`
2. Click the refresh icon on the Learnify card
3. Hard-refresh any open YouTube tab (`Ctrl+Shift+R`)

For background.js changes, also click "Service Worker" → "terminate" then reload.

## Architecture

Content scripts are loaded in this order (defined in `manifest.json`):

```
src/ai-config.js   → globals: AI_CONFIG (settings cache), lfy_fmt, lfy_set, lfy_rm
src/transcript.js  → globals: fetchVia*, chunkTranscript, detectCreatorChapters
src/overlay.js     → class QuizOverlay (self-contained, depends on lfy_fmt)
src/content.js     → main orchestrator, depends on all above
```

All four files share the same content script context, so globals defined in earlier files are available in later ones without imports.

### Pipeline

```
learnifyInit(videoId)          [content.js]
  → CHECK_API_KEY → background   [content.js]    — verifies key exists, never returns key
  → fetch transcript             [transcript.js] — 8 fallback strategies tried in order
  → chunkTranscript()            [transcript.js] — sqrt(minutes) chunks, or creator chapters
  → processNextChunk() loop      [content.js]    — sends GENERATE_QUESTION to background
      → callAI()                 [background.js] — builds prompt, calls provider API
          → callAILive()         [background.js] — reads key from storage, fetches API
  → startWatcher()               [content.js]    — video timeupdate → checkPauses()
  → QuizOverlay.show()           [overlay.js]    — pauses video, renders question
```

### Context boundaries

- **Content scripts** (`src/ai-config.js`, `transcript.js`, `overlay.js`, `content.js`): run on every `youtube.com` page, share the tab's cookies (used by transcript strategies with `credentials: "include"`), have DOM access.
- **Service worker** (`src/background.js`): no DOM, no cookies (MV3 constraint). Owns all AI API calls and key management. Handles `CHECK_API_KEY`, `GENERATE_QUESTION`, `FETCH_TRANSCRIPT`, `STORE_API_KEY`, `RECORD_ANSWER`, `CLEAR_SESSION`, and `CLEAR_HISTORY` messages. Called from content.js via `lfy_bgMessage()`.
- **Popup** (`popup.js` / `popup.html`): communicates with the active tab's content script via `chrome.tabs.sendMessage` using `LEARNIFY_GET_STATE` and `LEARNIFY_CMD` message types. On settings save, sends `STORE_API_KEY` directly to background (not via content script).

### AI API calls

All AI API calls (`callAI`, `callAILive`, `callAIManual`, `buildPrompt`, `parseAndNormalise`) live in `background.js`. The content script sends a `GENERATE_QUESTION` message with non-secret settings (provider, model, difficulty, etc.) and receives back the parsed result. **API keys never leave the service worker** — background reads them from `chrome.storage.local` at call time and never returns them in any message response.

### API key storage

When the user saves an API key in popup Settings, popup sends `{ type: "STORE_API_KEY", provider, apiKey }` to background, which stores it in `chrome.storage.local` under a provider-named key:

| Provider | `chrome.storage.local` key |
|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google` | `GOOGLE_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |

The generic `apiKey` field is no longer written to or read from `chrome.storage.sync`.

### Session caching

Questions are persisted to `chrome.storage.local` under the key `session_<videoId>` after each chunk is processed. On re-visit, the cached session is loaded and AI processing resumes from the last processed chunk.

### Transcript fallback chain (content script, tried in order)

0. Performance API network timing (reuses YouTube's already-fetched timedtext URL with auth tokens)
1. `ytInitialPlayerResponse` from inline `<script>` tags
2. `ytInitialPlayerResponse` from `window` object
3. `/youtubei/v1/player` with cookies
4. DOM transcript panel (clicks "Show transcript" button)
5. `/youtubei/v1/get_transcript` with `ytInitialData` params
6. Page HTML fetch with cookies
7. `/api/timedtext` with cookies
8. Background service worker (last resort, no cookies)

## Key Files

| File | Purpose |
|------|---------|
| `src/ai-config.js` | `AI_CONFIG` settings cache (content script), `lfy_fmt`, `lfy_set`, `lfy_rm` |
| `src/transcript.js` | All transcript fetch strategies + `chunkTranscript()` + caption parsers |
| `src/overlay.js` | `QuizOverlay` class — full quiz UI, retry logic, answer handling |
| `src/content.js` | Orchestrator: init, `processNextChunk`, `startWatcher`, `checkPauses`, `handleAnswer` |
| `src/background.js` | Service worker: all AI calls (`callAI`, `callAILive`, `callAIManual`, `buildPrompt`, `parseAndNormalise`), API key storage, quiz history writes, transcript fetch |
| `popup.js` | Settings, history, manual mode panel, debug tab |
| `manifest.json` | Script load order, permissions, host_permissions |

## AI Response Shape

`callAI()` expects the AI to return a JSON object parsed by `parseAndNormalise()`:

```json
{
  "summary": "...",
  "runningSummary": "...",
  "question": {
    "type": "multiple_choice | true_false",
    "text": "...",
    "correctAnswer": "string | boolean",
    "incorrectAnswers": [],
    "explanation": "...",
    "referenceTimestamp": 123,
    "pauseAt": 123,
    "chunkStart": 0,
    "chunkEnd": 300
  }
}
```

`parseAndNormalise()` shuffles MC options into `question.options` (lettered A–D) and normalises `correctAnswer` to the letter of the correct option.

## Chunk Count Formula

`numChunks = Math.min(20, Math.max(2, Math.round(Math.sqrt(videoMinutes))))`

If the video has creator chapter timestamps in `ytInitialData`, those are used as chunk boundaries instead.
