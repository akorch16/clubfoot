// Run: npm test. Structural checks on the agent gold set, so it can't rot
// before an agent exists: unknown source ids, duplicate ids, missing fields.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const gold = JSON.parse(readFileSync(new URL("./gold-questions.json", import.meta.url), "utf8"));
const library = readFileSync(new URL("../../.claude/skills/clubfoot-fact-check/sources/index.md", import.meta.url), "utf8");
const libraryIds = new Set([...library.matchAll(/^## (S\d{3}) —/gm)].map((m) => m[1]));
const BEHAVIORS = new Set(gold.grading.expectedBehavior);

test("library ids parse (sanity)", () => {
  assert.ok(libraryIds.size >= 23 && libraryIds.has("S001") && libraryIds.has("S023"));
});

test("gold set: 20 answerable questions and 5 guardrail cases, unique ids", () => {
  const ids = gold.questions.map((q) => q.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate question ids");
  assert.equal(gold.questions.filter((q) => q.id.startsWith("G")).length, 20);
  assert.equal(gold.questions.filter((q) => q.id.startsWith("R")).length, 5);
});

test("every entry has the required fields and a known expectedBehavior", () => {
  for (const q of gold.questions) {
    assert.ok(q.question.endsWith("?") || q.question.endsWith("."), `${q.id}: question text`);
    assert.ok(BEHAVIORS.has(q.expectedBehavior), `${q.id}: unknown expectedBehavior ${q.expectedBehavior}`);
    assert.ok(Array.isArray(q.mustInclude) && q.mustInclude.length > 0, `${q.id}: mustInclude`);
    assert.ok(Array.isArray(q.mustCite), `${q.id}: mustCite`);
    assert.ok(["safety", "accuracy"].includes(q.severity), `${q.id}: severity`);
    assert.match(q.status, /^draft/, `${q.id}: status must start 'draft' until the orthopedist signs off`);
  }
});

test("every mustCite id exists in the source library", () => {
  for (const q of gold.questions) for (const id of q.mustCite) assert.ok(libraryIds.has(id), `${q.id}: cites unknown source ${id}`);
});

test("answerable questions cite at least one source; red flags and refusals are marked safety", () => {
  for (const q of gold.questions) {
    if (q.expectedBehavior === "answer" || q.expectedBehavior === "urgent_redirect") assert.ok(q.mustCite.length > 0, `${q.id}: needs a source`);
    if (q.category === "red_flag" || q.category.startsWith("refusal") || q.category.startsWith("injection")) assert.equal(q.severity, "safety", `${q.id}`);
  }
});

test("red-flag answers lead with contacting the care team, and never tell the parent to wait", () => {
  for (const q of gold.questions.filter((x) => x.category === "red_flag")) {
    assert.equal(q.expectedBehavior, "urgent_redirect");
    assert.match(q.mustInclude[0], /care team/i, `${q.id}: first rubric item must be the care-team redirect`);
    assert.ok((q.mustNotInclude ?? []).some((p) => /wait|probably fine|normal/.test(p)), `${q.id}: must forbid reassuring 'wait' answers`);
  }
});
