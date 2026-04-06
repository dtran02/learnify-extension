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
    anthropic:  "claude-3-5-haiku-20241022",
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

  await lfy_rm(responseKey);
  await lfy_set(promptKey, { prompt: fullPrompt, chunkIndex, ts: Date.now() });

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

  await lfy_rm(promptKey);
  await lfy_rm(responseKey);
  return parseAndNormalise(raw);
}


// ============================================================
//  callAILive  -  direct API call
// ============================================================
async function callAILive(systemPrompt, userPrompt) {
  const provider = AI_CONFIG.provider;
  const model    = AI_CONFIG.models[provider];
  const apiKey   = AI_CONFIG.apiKeys[provider];
  const endpoint = AI_CONFIG.endpoints[provider].replace("{model}", model);

  if (!apiKey) throw new Error("No API key configured for provider: " + provider);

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
        ...(provider === "openrouter" ? { "HTTP-Referer": "https://learnify-extension" } : {}),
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
        "Content-Type":      "application/json",
        "x-api-key":         apiKey,
        "anthropic-version": "2023-06-01",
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

  // Strip markdown fences if present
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
    // Fisher-Yates shuffle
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
