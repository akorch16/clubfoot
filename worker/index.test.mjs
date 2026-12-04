// Run: node --test worker/
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { validateBody, LIMITS, __resetRateLimitForTests } from "./index.js";

const ORIGIN = "https://clubfoot-club.com";
const IMG = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } };
const TXT = { type: "text", text: "Please assess this image according to your instructions." };

function goodBody(over = {}) {
  return {
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    system: "You are a specialized visual assessment assistant.",
    messages: [{ role: "user", content: [IMG, TXT] }],
    ...over,
  };
}

function req(body, { origin = ORIGIN, method = "POST", ip = "1.2.3.4" } = {}) {
  const headers = { "content-type": "application/json", "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  return new Request("https://clubfoot-proxy.example.workers.dev/", {
    method,
    headers,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
}

let upstreamCalls;
beforeEach(() => {
  __resetRateLimitForTests();
  upstreamCalls = [];
  globalThis.fetch = async (url, init) => {
    upstreamCalls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }] }), { status: 200 });
  };
});

const ENV = { ANTHROPIC_API_KEY: "test-key" };

// --- origin ---

test("allowed origin is proxied with the key and CORS echo", async () => {
  const res = await worker.fetch(req(goodBody()), ENV);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].init.headers["x-api-key"], "test-key");
});

test("www subdomain is allowed", async () => {
  const res = await worker.fetch(req(goodBody(), { origin: "https://www.clubfoot-club.com" }), ENV);
  assert.equal(res.status, 200);
});

test("missing Origin (curl, scripts) is rejected and never reaches upstream", async () => {
  const res = await worker.fetch(req(goodBody(), { origin: null }), ENV);
  assert.equal(res.status, 403);
  assert.equal(upstreamCalls.length, 0);
});

test("foreign origin is rejected without CORS allow header", async () => {
  const res = await worker.fetch(req(goodBody(), { origin: "https://evil.example" }), ENV);
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(upstreamCalls.length, 0);
});

test("lookalike origins are rejected", async () => {
  for (const o of ["https://clubfoot-club.com.evil.example", "http://clubfoot-club.com", "https://clubfoot-club.co"]) {
    const res = await worker.fetch(req(goodBody(), { origin: o }), ENV);
    assert.equal(res.status, 403, o);
  }
});

test("EXTRA_ORIGINS allows a dev origin", async () => {
  const env = { ...ENV, EXTRA_ORIGINS: "http://localhost:5173, http://localhost:4173" };
  const res = await worker.fetch(req(goodBody(), { origin: "http://localhost:5173" }), env);
  assert.equal(res.status, 200);
});

test("OPTIONS preflight from allowed origin is 204", async () => {
  const res = await worker.fetch(req(null, { method: "OPTIONS" }), ENV);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("GET is 405", async () => {
  const res = await worker.fetch(req(null, { method: "GET" }), ENV);
  assert.equal(res.status, 405);
});

// --- body validation ---

test("upstream body is rebuilt: unknown fields are dropped", async () => {
  const body = goodBody({ tools: [{ name: "x" }], stream: true, metadata: { a: 1 } });
  body.messages[0].content[0] = { ...IMG, cache_control: { type: "ephemeral" } };
  const res = await worker.fetch(req(body), ENV);
  assert.equal(res.status, 200);
  const sent = upstreamCalls[0].body;
  assert.deepEqual(Object.keys(sent).sort(), ["max_tokens", "messages", "model", "system"]);
  assert.equal(sent.messages[0].content[0].cache_control, undefined);
});

test("rejects disallowed model", () => {
  assert.equal(validateBody(goodBody({ model: "claude-fable-5" })).ok, false);
});

test("rejects max_tokens over cap or non-integer", () => {
  assert.equal(validateBody(goodBody({ max_tokens: LIMITS.maxTokens + 1 })).ok, false);
  assert.equal(validateBody(goodBody({ max_tokens: 0 })).ok, false);
  assert.equal(validateBody(goodBody({ max_tokens: "1024" })).ok, false);
});

test("rejects text-only requests (no image)", () => {
  const b = goodBody({ messages: [{ role: "user", content: [TXT] }] });
  assert.equal(validateBody(b).ok, false);
});

test("rejects multi-turn and assistant messages", () => {
  assert.equal(validateBody(goodBody({ messages: [{ role: "user", content: [IMG] }, { role: "user", content: [IMG] }] })).ok, false);
  assert.equal(validateBody(goodBody({ messages: [{ role: "assistant", content: [IMG] }] })).ok, false);
});

test("rejects oversized system prompt and text block", () => {
  assert.equal(validateBody(goodBody({ system: "x".repeat(LIMITS.maxSystemChars + 1) })).ok, false);
  const big = { type: "text", text: "x".repeat(LIMITS.maxTextChars + 1) };
  assert.equal(validateBody(goodBody({ messages: [{ role: "user", content: [IMG, big] }] })).ok, false);
});

test("rejects bad image blocks (url source, odd media type)", () => {
  const url = { type: "image", source: { type: "url", url: "https://x/y.jpg" } };
  const svg = { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "AAAA" } };
  assert.equal(validateBody(goodBody({ messages: [{ role: "user", content: [url] }] })).ok, false);
  assert.equal(validateBody(goodBody({ messages: [{ role: "user", content: [svg] }] })).ok, false);
});

test("rejects unsupported block types (documents, tool results)", () => {
  const doc = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA" } };
  assert.equal(validateBody(goodBody({ messages: [{ role: "user", content: [IMG, doc] }] })).ok, false);
});

test("accepts the PDF-import shape (no system prompt)", () => {
  const b = goodBody();
  delete b.system;
  const v = validateBody(b);
  assert.equal(v.ok, true);
  assert.equal("system" in v.body, false);
});

test("invalid JSON is 400 and never reaches upstream", async () => {
  const res = await worker.fetch(req("{not json"), ENV);
  assert.equal(res.status, 400);
  assert.equal(upstreamCalls.length, 0);
});

test("oversized body is 413", async () => {
  const huge = goodBody();
  huge.messages[0].content[0] = { ...IMG, source: { ...IMG.source, data: "A".repeat(LIMITS.maxBodyBytes) } };
  const res = await worker.fetch(req(huge), ENV);
  assert.equal(res.status, 413);
  assert.equal(upstreamCalls.length, 0);
});

// --- rate limiting ---

test("in-memory limiter: 429 with Retry-After after the per-minute cap, per IP", async () => {
  const env = { ...ENV, RATE_LIMIT_PER_MIN: "3" };
  const now = 60_000 * 16_666_667 + 20_000; // 20s into a minute window
  for (let i = 0; i < 3; i++) {
    const r = await worker.fetch(req(goodBody()), env, undefined, { now });
    assert.equal(r.status, 200);
  }
  const blocked = await worker.fetch(req(goodBody()), env, undefined, { now });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("Retry-After"), "40");
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(upstreamCalls.length, 3);

  // A different IP is unaffected.
  const other = await worker.fetch(req(goodBody(), { ip: "5.6.7.8" }), env, undefined, { now });
  assert.equal(other.status, 200);

  // The next window resets.
  const later = await worker.fetch(req(goodBody()), env, undefined, { now: now + 60_000 });
  assert.equal(later.status, 200);
});

test("uses the RATE_LIMITER binding when present", async () => {
  const keys = [];
  const env = { ...ENV, RATE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) } };
  const res = await worker.fetch(req(goodBody()), env);
  assert.equal(res.status, 429);
  assert.deepEqual(keys, ["1.2.3.4"]);
  assert.equal(upstreamCalls.length, 0);
});

test("falls back to memory limiter if the binding throws", async () => {
  const env = { ...ENV, RATE_LIMITER: { limit: async () => { throw new Error("boom"); } } };
  const res = await worker.fetch(req(goodBody()), env);
  assert.equal(res.status, 200);
});

// --- upstream ---

test("upstream network failure is 502 with CORS", async () => {
  globalThis.fetch = async () => { throw new Error("network"); };
  const res = await worker.fetch(req(goodBody()), ENV);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("upstream error status is passed through", async () => {
  globalThis.fetch = async () => new Response('{"type":"error"}', { status: 529 });
  const res = await worker.fetch(req(goodBody()), ENV);
  assert.equal(res.status, 529);
});
