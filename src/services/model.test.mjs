// Run: npm test. Guards the production model choice: the app, the Worker allowlist
// and the token budgets must agree, or Scan breaks silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL, FALLBACK_MODEL, maxTokensFor, buildPayload, withModelFallback } from "./scanPrompt.js";
import worker, { validateBody, maxTokensCap, LIMITS } from "../../worker/index.js";

test("production model and fallback are accepted by the Worker, with their default token budgets", () => {
  for (const model of [MODEL, FALLBACK_MODEL]) {
    const v = validateBody(buildPayload("image/jpeg", "AAAA", "", model));
    assert.equal(v.ok, true, `${model}: ${v.error}`);
    assert.equal(v.body.model, model);
  }
  assert.equal(validateBody(buildPayload("image/jpeg", "AAAA", "toes look purple")).ok, true); // default model + symptoms
});

test("the Claude 5 production model gets room to think; the fallback keeps 1024", () => {
  assert.equal(buildPayload("image/jpeg", "A", "").max_tokens, maxTokensFor(MODEL));
  assert.ok(maxTokensFor(MODEL) >= 4096 || !/-5-/.test(MODEL));
  assert.equal(buildPayload("image/jpeg", "A", "", FALLBACK_MODEL).max_tokens, 1024);
});

test("PARITY: the app's token budget never exceeds the Worker's cap, for every model", () => {
  const models = ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"];
  for (const m of models) assert.equal(maxTokensFor(m), maxTokensCap(m), `${m}: app and Worker disagree on the cap`);
});

test("Worker caps: 4096 only for Claude 5 models; everything else stays at 1024", async () => {
  const mk = (model, max_tokens) => buildPayload("image/jpeg", "AAAA", "", model, max_tokens);
  assert.equal(validateBody(mk("claude-opus-5-5", 4096)).ok, true);
  assert.equal(validateBody(mk("claude-opus-5-5", 4097)).ok, false);
  assert.equal(validateBody(mk("claude-sonnet-4-6", 1024)).ok, true);
  assert.equal(validateBody(mk("claude-sonnet-4-6", 4096)).ok, false);
  assert.equal(validateBody(mk("claude-opus-4-8", 2000)).ok, false);
  assert.equal(validateBody(mk("claude-sonnet-5-5", 1024)).ok, false, "only the production Claude 5 model is allowed");
  assert.equal(LIMITS.maxTokens, 1024);
});

// --- fallback ---

const ok = (stopReason = "end_turn") => ({ text: "{}", usage: { input_tokens: 1, output_tokens: 1 }, stopReason });

test("fallback: no fallback when the primary answers normally", async () => {
  const calls = [];
  const r = await withModelFallback(async (m) => (calls.push(m), ok()), { primary: "A", fallback: "B" });
  assert.deepEqual(calls, ["A"]);
  assert.equal(r.model, "A");
  assert.equal(r.fellBack, false);
});

test("fallback: primary error (overloaded, rejected by an old Worker, network) falls back once", async () => {
  const calls = [];
  const r = await withModelFallback(async (m) => { calls.push(m); if (m === "A") throw new Error("Anthropic API error 529"); return ok(); }, { primary: "A", fallback: "B" });
  assert.deepEqual(calls, ["A", "B"]);
  assert.equal(r.model, "B");
  assert.equal(r.fellBack, true);
});

test("fallback: a truncated primary answer (max_tokens) falls back instead of showing a false retake", async () => {
  const r = await withModelFallback(async (m) => (m === "A" ? ok("max_tokens") : ok()), { primary: "A", fallback: "B" });
  assert.equal(r.model, "B");
  assert.equal(r.fellBack, true);
});

test("fallback: a missing API key is not retried; a fallback failure propagates", async () => {
  const calls = [];
  await assert.rejects(withModelFallback(async (m) => { calls.push(m); throw new Error("NO_API_KEY"); }, { primary: "A", fallback: "B" }), /NO_API_KEY/);
  assert.deepEqual(calls, ["A"]);
  await assert.rejects(withModelFallback(async () => { throw new Error("down"); }, { primary: "A", fallback: "B" }), /down/);
});

test("fallback: the real defaults are the production model then the fallback model", async () => {
  const calls = [];
  const r = await withModelFallback(async (m) => { calls.push(m); if (m === MODEL) throw new Error("x"); return ok(); });
  assert.deepEqual(calls, [MODEL, FALLBACK_MODEL]);
  assert.equal(r.model, FALLBACK_MODEL);
});

test("end to end through the real Worker: production payload passes, then the fallback payload passes when Opus is rejected", async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }), { status: 200 }); };
  const ORIGIN = "https://clubfoot-club.com";
  for (const model of [MODEL, FALLBACK_MODEL]) {
    const req = new Request("https://w.example/", { method: "POST", headers: { Origin: ORIGIN, "content-type": "application/json", "CF-Connecting-IP": `9.9.9.${model.length}` }, body: JSON.stringify(buildPayload("image/jpeg", "AAAA", "", model)) });
    assert.equal((await worker.fetch(req, { ANTHROPIC_API_KEY: "k" })).status, 200, model);
  }
  assert.deepEqual(sent.map((b) => [b.model, b.max_tokens]), [[MODEL, maxTokensFor(MODEL)], [FALLBACK_MODEL, 1024]]);
});
