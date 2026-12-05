// Cloudflare Worker that proxies Scan & Assess (and PDF import) requests to
// the Anthropic API so the API key never reaches the browser.
//
// The key is a spend liability, so this Worker does NOT forward arbitrary
// bodies. Defence in layers:
//   1. Origin allowlist — rejects other websites' browsers outright. (Origin
//      can be forged by non-browser clients, so this alone isn't enough.)
//   2. Strict body validation — only the exact request shape the app sends
//      gets through: allowlisted model, capped max_tokens, one user message
//      that must contain an image, size caps. The upstream body is REBUILT
//      from validated fields, so unknown fields (tools, huge prompts, other
//      models) can't ride along. This makes the proxy useless as a general
//      free-Claude endpoint even when Origin is forged.
//   3. Per-IP rate limit — Cloudflare's rate-limit binding when configured
//      (see wrangler.toml), otherwise a best-effort per-isolate fallback.
// The real backstop is a monthly spend limit on the Anthropic key itself.

const DEFAULT_ORIGINS = ["https://clubfoot-club.com", "https://www.clubfoot-club.com"];

// Keep in sync with EVAL_MODELS in src/services/evalMetrics.js and MODEL in
// src/services/vision.js.
const ALLOWED_MODELS = new Set(["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8", "claude-opus-5-5"]);
const ALLOWED_MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const LIMITS = {
  maxBodyBytes: 6_000_000, // ~5MB base64 image + prompt + JSON overhead
  maxTokens: 1024,
  maxTokensThinking: 4096, // Claude 5 models: their thinking counts toward max_tokens
  maxSystemChars: 32_000, // the Scan prompt is ~15k chars
  maxTextChars: 8_000, // PDF-import prompt / symptoms text block
  maxImageChars: 5_500_000, // base64 chars (Anthropic caps images at 5MB)
  maxBlocks: 4,
  defaultPerMinute: 30,
};

function allowedOrigins(env) {
  const extra = (env.EXTRA_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ORIGINS, ...extra]);
}

function corsHeaders(origin) {
  const h = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function reply(status, message, cors, extra = {}) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...cors, "content-type": "application/json", ...extra },
  });
}

// Keep in sync with maxTokensFor() in src/services/scanPrompt.js (a test checks it).
export function maxTokensCap(model) {
  return /^claude-(haiku|sonnet|opus)-5-|^claude-fable-5/.test(model) ? LIMITS.maxTokensThinking : LIMITS.maxTokens;
}

// --- Body validation -------------------------------------------------------

// Returns { ok: true, body } with a rebuilt, minimal upstream body, or
// { ok: false, error } describing the first problem found.
export function validateBody(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Body must be a JSON object" };
  }
  const { model, max_tokens, system, messages } = input;

  if (!ALLOWED_MODELS.has(model)) return { ok: false, error: "Model not allowed" };
  const cap = maxTokensCap(model);
  if (!Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > cap) {
    return { ok: false, error: `max_tokens must be 1-${cap}` };
  }
  if (system !== undefined && (typeof system !== "string" || system.length > LIMITS.maxSystemChars)) {
    return { ok: false, error: "Invalid system prompt" };
  }
  if (!Array.isArray(messages) || messages.length !== 1) {
    return { ok: false, error: "Exactly one message required" };
  }
  const [msg] = messages;
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) {
    return { ok: false, error: "Message must be a user message with content blocks" };
  }
  if (msg.content.length < 1 || msg.content.length > LIMITS.maxBlocks) {
    return { ok: false, error: "Too many or too few content blocks" };
  }

  const content = [];
  let images = 0;
  for (const block of msg.content) {
    if (block?.type === "image") {
      const src = block.source;
      if (
        !src ||
        src.type !== "base64" ||
        !ALLOWED_MEDIA.has(src.media_type) ||
        typeof src.data !== "string" ||
        src.data.length === 0 ||
        src.data.length > LIMITS.maxImageChars
      ) {
        return { ok: false, error: "Invalid image block" };
      }
      images += 1;
      content.push({ type: "image", source: { type: "base64", media_type: src.media_type, data: src.data } });
    } else if (block?.type === "text") {
      if (typeof block.text !== "string" || block.text.length > LIMITS.maxTextChars) {
        return { ok: false, error: "Invalid text block" };
      }
      content.push({ type: "text", text: block.text });
    } else {
      return { ok: false, error: "Unsupported content block" };
    }
  }
  // Every legitimate caller (Scan, PDF import) sends an image. Requiring one
  // stops the proxy being used as a free text-only chatbot.
  if (images < 1) return { ok: false, error: "An image is required" };

  const body = { model, max_tokens, messages: [{ role: "user", content }] };
  if (system !== undefined) body.system = system;
  return { ok: true, body };
}

// --- Rate limiting ---------------------------------------------------------

// Fallback limiter: fixed 60s window per IP, held in this isolate's memory.
// Cloudflare runs many isolates, so this is best-effort only — configure the
// RATE_LIMITER binding for a real limit.
const memoryWindows = new Map();

export function __resetRateLimitForTests() {
  memoryWindows.clear();
}

function memoryLimit(key, perMinute, now) {
  const windowStart = Math.floor(now / 60_000) * 60_000;
  const entry = memoryWindows.get(key);
  if (!entry || entry.windowStart !== windowStart) {
    memoryWindows.set(key, { windowStart, count: 1 });
    if (memoryWindows.size > 10_000) memoryWindows.clear(); // bound memory
    return { success: true, retryAfter: 0 };
  }
  entry.count += 1;
  if (entry.count > perMinute) {
    return { success: false, retryAfter: Math.ceil((windowStart + 60_000 - now) / 1000) };
  }
  return { success: true, retryAfter: 0 };
}

async function checkRateLimit(env, ip, now) {
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
    try {
      const { success } = await env.RATE_LIMITER.limit({ key: ip });
      return { success, retryAfter: success ? 0 : 60 };
    } catch {
      // Binding misconfigured or unavailable — fall through to memory limiter.
    }
  }
  const perMinute = Number(env.RATE_LIMIT_PER_MIN) || LIMITS.defaultPerMinute;
  return memoryLimit(ip, perMinute, now);
}

// --- Handler ---------------------------------------------------------------

export default {
  async fetch(request, env, _ctx, { now = Date.now() } = {}) {
    const origin = request.headers.get("Origin");
    const originOk = !!origin && allowedOrigins(env).has(origin);
    const cors = corsHeaders(originOk ? origin : null);

    if (!originOk) return reply(403, "Origin not allowed", cors);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return reply(405, "Method not allowed", cors);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rl = await checkRateLimit(env, ip, now);
    if (!rl.success) {
      return reply(429, "Too many requests — please wait a minute and try again", cors, {
        "Retry-After": String(rl.retryAfter || 60),
      });
    }

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > LIMITS.maxBodyBytes) return reply(413, "Request too large", cors);

    let raw;
    try {
      raw = await request.text();
    } catch {
      return reply(400, "Could not read body", cors);
    }
    if (raw.length > LIMITS.maxBodyBytes) return reply(413, "Request too large", cors);

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return reply(400, "Invalid JSON", cors);
    }

    const v = validateBody(parsed);
    if (!v.ok) return reply(400, v.error, cors);

    let upstream;
    try {
      upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(v.body),
      });
    } catch {
      return reply(502, "Upstream request failed", cors);
    }

    const data = await upstream.text();
    return new Response(data, {
      status: upstream.status,
      headers: { ...cors, "content-type": "application/json" },
    });
  },
};
