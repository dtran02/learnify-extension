// ============================================================
//  ai-config.js  -  Learnify v2.0.0
//
//  Loaded first in the content script chain. Defines:
//    - AI_CONFIG  (global config object)
//    - callAI     (main entry point)
//    - lfy_fmt    (shared time-format helper used by all files)
//    - lfy_set / lfy_rm  (storage helpers for manual mode)
// ============================================================

const AI_CONFIG = {
  provider: "google",

  models: {
    openai:     "gpt-4o-mini",
    anthropic:  "claude-haiku-4-5-20251001",
    google:     "gemini-2.0-flash",
    openrouter: "openai/gpt-4o-mini",
  },

  apiKeys: {
    openai:     "",
    anthropic:  "",
    google:     "",
    openrouter: "",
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


// ============================================================
//  Shared utility  (used by overlay.js and content.js too)
// ============================================================
function lfy_fmt(s) {
  return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
}

// Storage helpers for manual-mode polling
function lfy_set(key, value) {
  return new Promise(r => chrome.storage.local.set({ [key]: value }, r));
}
function lfy_rm(key) {
  return new Promise(r => chrome.storage.local.remove(key, r));
}


// AI call functions (buildPrompt, callAI, callAILive, callAIManual, parseAndNormalise)
// have been moved to src/background.js — all AI API calls go through the service worker.
