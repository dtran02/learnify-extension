# ⚡ Learnify – Interactive Video Learning Extension

Transform passive YouTube watching into active learning. Learnify fetches transcripts, uses AI to generate quiz questions, and injects them directly into the video at key moments.

---

## 🚀 Quick Setup

### 1. Load the Extension in Chrome

1. Open Chrome and navigate to `chrome://extensions`
2. Enable **Developer Mode** (toggle in top-right corner)
3. Click **Load unpacked**
4. Select this `learnify-extension` folder

### 2. Configure Your API Key

1. Click the Learnify icon (⚡) in your Chrome toolbar
2. In the **Settings** tab:
   - Select your AI **Provider** (default: OpenAI)
   - Paste your **API Key**
   - Adjust difficulty/knowledge level as desired
3. Click **Save Settings**

### 3. Watch & Learn

Navigate to any YouTube video with captions. Learnify will:
- Fetch the transcript automatically
- Generate questions in the background while you watch
- Pause the video at key moments to quiz you
- Track your results in the **History** tab

---

## ⚙️ Configuration Reference

All AI settings live in `src/ai-config.js`. You can also configure everything through the popup.

### Provider Setup

| Provider | Where to get key | Model default |
|----------|-----------------|---------------|
| **OpenAI** | [platform.openai.com](https://platform.openai.com/api-keys) | `gpt-4o` |
| **Anthropic** | [console.anthropic.com](https://console.anthropic.com/) | `claude-opus-4-6` |
| **Google** | [aistudio.google.com](https://aistudio.google.com/) | `gemini-1.5-pro` |
| **OpenRouter** | [openrouter.ai](https://openrouter.ai/) | `openai/gpt-4o` |

### Pedagogical Settings

| Setting | Options | Effect |
|---------|---------|--------|
| `difficulty` | `easy` / `medium` / `hard` | Controls question complexity |
| `knowledgeLevel` | `beginner` / `general` / `expert` | Adjusts assumed background knowledge |
| `questionTypes` | `multiple_choice`, `true_false`, `short_answer` | Which question formats to generate |
| `language` | Any language name | AI responds in that language |

### Chunk Formula

Number of questions = `Math.round(Math.sqrt(videoMinutes))`

| Video Length | Questions Generated |
|-------------|-------------------|
| 4 min | 2 |
| 9 min | 3 |
| 16 min | 4 |
| 25 min | 5 |
| 60 min | 8 |
| 100 min | 10 |

If the creator has added **chapter timestamps**, those are used as chunk boundaries instead.

---

## 📁 File Structure

```
learnify-extension/
├── manifest.json          # Extension config, permissions, script order
├── popup.html             # Settings & history popup UI
├── popup.js               # Popup logic
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── src/
    ├── ai-config.js       # ← ALL AI settings here. Edit to change provider/model/prompt
    ├── transcript.js      # Transcript fetching (youtube-transcript.io + fallback)
    ├── overlay.js         # Quiz overlay UI component
    ├── overlay.css        # Overlay styles
    ├── background.js      # Service worker (storage, tab events)
    └── content.js         # Main orchestrator injected into YouTube
```

---

## 🔧 Customising the AI Prompt

The prompt is built in `src/ai-config.js` in the `buildPrompt()` function. Edit it to:

- Change the question format or JSON schema
- Add subject-specific instructions (e.g. "focus on mathematical concepts")
- Modify the summary length
- Add custom rubrics for short answers

---

## 🧩 How It Works (Pipeline)

```
YouTube Video
     │
     ▼
[transcript.js]  ──── fetchTranscript(videoId)
     │                 ↳ youtube-transcript.io API
     │                 ↳ YouTube timedtext fallback
     ▼
[transcript.js]  ──── detectCreatorChapters()
     │                 ↳ Use creator chapters if available
     │                 ↳ Otherwise: N = sqrt(durationMinutes) chunks
     ▼
[content.js]     ──── processNextChunk() loop
     │                 ↳ Sends chunk + running summary to AI
     │                 ↳ AI returns: runningSummary + question JSON
     │                 ↳ Caches to chrome.storage.local
     ▼
[content.js]     ──── checkPauses() on timeupdate
     │                 ↳ Detects when video reaches pauseAt timestamp
     ▼
[overlay.js]     ──── QuizOverlay.show(question)
                       ↳ Pauses video
                       ↳ Renders MC / T/F / Short answer
                       ↳ 1 retry before revealing answer
                       ↳ Saves result to history
```

---

## 🐛 Troubleshooting

**"Could not get transcript"**
- The video may not have captions. Try a video with CC/auto-captions enabled.
- Some region-restricted videos block transcript access.

**"No API key set"**
- Open the popup and save your API key in Settings.

**Questions not appearing**
- Open DevTools Console on YouTube and look for `[Learnify]` logs.
- Ensure the video has captions (CC button visible in player).

**Extension not loading**
- Make sure Developer Mode is enabled in `chrome://extensions`.
- Check the Extensions page for any error messages.

---

## 🔒 Privacy

- Your API key is stored locally in `chrome.storage.sync` (synced to your Chrome profile only).
- Transcript text is sent to your chosen AI provider's API.
- No data is sent to any Learnify server — this is entirely local + your own API key.
