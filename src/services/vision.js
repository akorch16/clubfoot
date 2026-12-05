import { MODEL, PROMPT_VERSION, extractMediaType, stripPrefix, parseResponse, buildPayload, responseText, enforceContract, withModelFallback } from "./scanPrompt.js";

export { MODEL, PROMPT_VERSION };

async function resizeIfNeeded(base64DataUrl) {
  // Anthropic limit is 5MB for base64; ~3.75MB raw image
  if (base64DataUrl.length <= 5_000_000) return base64DataUrl;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const MAX = 1200;
      const scale = Math.min(MAX / img.width, MAX / img.height, 1);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => resolve(base64DataUrl);
    img.src = base64DataUrl;
  });
}

const WORKER_URL = import.meta.env.VITE_WORKER_URL ?? "";
const API_KEY_STORAGE = "cf_anthropic_key";

export const hasSharedKey = !!WORKER_URL;

export function getStoredApiKey() {
  try { return localStorage.getItem(API_KEY_STORAGE) ?? ""; } catch { return ""; }
}

export function saveApiKey(key) {
  try { localStorage.setItem(API_KEY_STORAGE, key.trim()); } catch { /* ignore */ }
}

export function clearApiKey() {
  try { localStorage.removeItem(API_KEY_STORAGE); } catch { /* ignore */ }
}

// Core request: returns the raw response text and token usage for one model.
async function sendRequest(payload) {
  let response;
  if (WORKER_URL) {
    response = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } else {
    const apiKey = getStoredApiKey();
    if (!apiKey) throw new Error("NO_API_KEY");
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  }

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Anthropic API error ${response.status}: ${err}`);
  }

  const json = await response.json();
  return { text: responseText(json), usage: json.usage ?? null, stopReason: json.stop_reason ?? null };
}

// Core request: returns the raw response text, token usage and the model that
// actually answered. With no explicit `model` (the app), it uses the production
// model and falls back to FALLBACK_MODEL on errors or truncated answers. With an
// explicit model (the /eval page) there is no fallback: we want to measure that model.
async function callModel(base64DataUrl, symptoms, model) {
  const resized = await resizeIfNeeded(base64DataUrl);
  const mediaType = extractMediaType(resized);
  const data = stripPrefix(resized);
  const attempt = (m) => sendRequest(buildPayload(mediaType, data, symptoms, m));

  if (model) return { ...(await attempt(model)), model, fellBack: false };
  const result = await withModelFallback(attempt);
  if (result.fellBack) console.warn(`Scan fell back to ${result.model}`);
  return result;
}

export async function analyzeImage(base64DataUrl, symptoms = "", { model } = {}) {
  const { text, model: modelUsed } = await callModel(base64DataUrl, symptoms, model);
  // modelUsed lets the scan log record the model that really answered (it may be the fallback).
  return { ...enforceContract(parseResponse(text)).diagnosis, modelUsed };
}

// Eval variant: also returns token usage, latency, and the model used, so the
// harness can compare accuracy AND cost across models.
export async function analyzeImageDetailed(base64DataUrl, symptoms = "", { model } = {}) {
  const start = Date.now();
  const { text, usage } = await callModel(base64DataUrl, symptoms, model);
  return { diagnosis: enforceContract(parseResponse(text)).diagnosis, usage, latencyMs: Date.now() - start, model: model || MODEL };
}
