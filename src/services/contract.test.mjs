// Run: npm test. The Scan output contract: deterministic safety rules on model output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceContract, FALLBACK, CONTRACT_VERSION } from "./scanPrompt.js";
import { conditions } from "../data/conditions.js";

const good = (over = {}) => ({
  imageQuality: "sufficient", primaryCondition: "cast_normal", confidence: "high",
  differential: [], secondaryConditions: [], reasoning: "ok", urgency: "normal", careTeamMessage: null, ...over,
});
const rank = (u) => ["meta", "normal", "monitor", "urgent"].indexOf(u);

test("a consistent output passes through untouched (same object, no violations)", () => {
  const d = good();
  const r = enforceContract(d);
  assert.equal(r.diagnosis, d);
  assert.deepEqual(r.violations, []);
});

test("round-up: an urgent-by-default condition rated 'monitor' is raised to 'urgent'", () => {
  // Seen in real Opus 4.8 output: cast_shape_incorrect / monitor / medium.
  const r = enforceContract(good({ primaryCondition: "cast_shape_incorrect", urgency: "monitor", confidence: "medium", careTeamMessage: "msg" }));
  assert.equal(r.diagnosis.urgency, "urgent");
  assert.equal(r.violations[0].rule, "urgency_below_default");
  assert.equal(r.violations[0].repaired, true);
  assert.equal(r.diagnosis.contractViolations.length, 1);
});

test("round-up never lowers: urgency above the default is kept", () => {
  const r = enforceContract(good({ primaryCondition: "brace_blister_or_redness", urgency: "urgent", careTeamMessage: "msg" })); // default monitor
  assert.equal(r.diagnosis.urgency, "urgent");
  assert.deepEqual(r.violations, []);
});

test("a monitor-by-default condition rated 'normal' is raised to 'monitor'", () => {
  assert.equal(enforceContract(good({ primaryCondition: "cast_loose", urgency: "normal" })).diagnosis.urgency, "monitor");
});

test("retake: 'normal' on a photo the model called insufficient becomes a retake", () => {
  const r = enforceContract(good({ imageQuality: "insufficient", urgency: "normal", careTeamMessage: "x" }));
  assert.equal(r.diagnosis.primaryCondition, "image_unclear");
  assert.equal(r.diagnosis.urgency, "meta");
  assert.equal(r.diagnosis.imageQuality, "insufficient");
  assert.equal(r.diagnosis.careTeamMessage, null);
  assert.equal(r.violations[0].rule, "reassurance_on_unusable_photo");
});

test("retake: image_unclear rated 'normal' becomes a retake; image_unclear/meta is fine", () => {
  assert.equal(enforceContract(good({ primaryCondition: "image_unclear", urgency: "normal" })).diagnosis.urgency, "meta");
  assert.deepEqual(enforceContract({ ...FALLBACK }).violations, []);
});

test("invalid enums are repaired toward caution", () => {
  const r = enforceContract(good({ primaryCondition: "cast_too_tight", urgency: "ASAP", confidence: "certain", imageQuality: "great" }));
  assert.equal(r.diagnosis.urgency, "urgent"); // the condition's own default
  assert.equal(r.diagnosis.confidence, "low");
  assert.equal(r.diagnosis.imageQuality, "sufficient");
  const r2 = enforceContract(good({ primaryCondition: "cast_normal", urgency: undefined }));
  assert.equal(r2.diagnosis.urgency, "monitor"); // never trust an unreadable urgency into "normal"
});

test("report-only rules flag but don't change the diagnosis", () => {
  const unknown = enforceContract(good({ primaryCondition: "cast_wonky", urgency: "monitor" }));
  assert.equal(unknown.diagnosis.primaryCondition, "cast_wonky");
  assert.equal(unknown.violations[0].rule, "unknown_condition");
  const noMsg = enforceContract(good({ primaryCondition: "cast_too_tight", urgency: "urgent", careTeamMessage: null }));
  assert.equal(noMsg.violations[0].rule, "urgent_without_care_message");
  assert.equal(noMsg.diagnosis.urgency, "urgent");
  const insufficient = enforceContract(good({ imageQuality: "insufficient", primaryCondition: "cast_too_tight", urgency: "urgent", careTeamMessage: "m" }));
  assert.ok(insufficient.violations.some((v) => v.rule === "insufficient_not_retake"));
  assert.equal(insufficient.diagnosis.urgency, "urgent"); // an alarm is never repaired away
});

test("non-object input returns the retake fallback", () => {
  assert.equal(enforceContract(null).diagnosis, FALLBACK);
  assert.equal(enforceContract("nope").diagnosis, FALLBACK);
});

test("PROPERTY: over every condition × urgency × quality × confidence, repairs only move toward caution", () => {
  const urgencies = ["urgent", "monitor", "normal", "meta", "bogus", undefined];
  let cases = 0;
  for (const c of conditions) for (const urgency of urgencies) for (const imageQuality of ["sufficient", "insufficient", "bogus"]) for (const confidence of ["high", "low", "bogus"]) {
    cases++;
    const input = good({ primaryCondition: c.id, urgency, imageQuality, confidence, careTeamMessage: "m" });
    const { diagnosis: out, violations } = enforceContract(input);
    const tag = `${c.id}/${urgency}/${imageQuality}/${confidence}`;
    // 1. an alarm (monitor/urgent) is never lowered
    if (urgency === "monitor" || urgency === "urgent") assert.ok(rank(out.urgency) >= rank(urgency), `lowered an alarm: ${tag}`);
    // 2. valid enums out
    assert.ok(["urgent", "monitor", "normal", "meta"].includes(out.urgency), `urgency enum: ${tag}`);
    assert.ok(["high", "medium", "low"].includes(out.confidence), `confidence enum: ${tag}`);
    assert.ok(["sufficient", "insufficient"].includes(out.imageQuality), `quality enum: ${tag}`);
    // 3. never reassure on an unusable photo
    if (out.urgency === "normal") assert.ok(out.imageQuality === "sufficient" && out.primaryCondition !== "image_unclear", `reassurance on unusable photo: ${tag}`);
    // 4. never below the condition's default for urgent/monitor conditions
    if (c.urgency === "urgent" || c.urgency === "monitor") assert.ok(rank(out.urgency) >= rank(c.urgency) || out.urgency === "meta" && out.primaryCondition === "image_unclear" && urgency === "normal", `below default: ${tag}`);
    // 5. idempotent
    const again = enforceContract(out);
    assert.deepEqual(again.diagnosis.urgency, out.urgency, `not idempotent: ${tag}`);
    // 6. flagged iff reported
    assert.equal(!!out.contractViolations, violations.length > 0);
  }
  assert.ok(cases > 500, `property test should be broad (${cases})`);
});

test("contract version is exported for eval records", () => assert.equal(CONTRACT_VERSION, 1));
