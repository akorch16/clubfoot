import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest, resolveModels, checkThreshold, formatSummary, maxTokensFor } from "./lib.mjs";
import { computeMetrics, wilsonInterval } from "../../src/services/evalMetrics.js";
import { buildPayload, parseResponse, responseText, FALLBACK, MODEL } from "../../src/services/scanPrompt.js";
import { validateBody } from "../../worker/index.js";

const example = JSON.parse(readFileSync(new URL("./manifest.example.json", import.meta.url)));

// --- manifest ---

test("example manifest is valid", () => {
  assert.deepEqual(validateManifest(example).errors, []);
});

test("manifest rejects unknown labels, missing consent, bad split, path traversal, duplicates", () => {
  const img = example.images[0];
  const bad = {
    ...example,
    images: [
      { ...img, label: "cast_wonky" },
      { ...img, id: "b", file: "b.jpg", consent: "" },
      { ...img, id: "c", file: "c.jpg", split: "train" },
      { ...img, id: "d", file: "../secret.jpg" },
      { ...img, id: "e", file: "e.bmp" },
      { ...img, id: "b", file: "f.jpg" },
      { ...img, id: "g", file: "g.jpg", source: "facebook_scrape" },
    ],
  };
  const errs = validateManifest(bad).errors.join("\n");
  for (const needle of ["cast_wonky", "consent", "split", "relative path", "unsupported type", "duplicate", "source"]) {
    assert.match(errs, new RegExp(needle), needle);
  }
});

test("manifest requires a pre-registered threshold with a date", () => {
  const { threshold, ...noThreshold } = example;
  assert.ok(validateManifest(noThreshold).errors.some((e) => e.includes("threshold")));
  const noDate = { ...example, threshold: { urgentFNRUpper95Max: 0.1 } };
  assert.ok(validateManifest(noDate).errors.some((e) => e.includes("decidedOn")));
});

test("resolveModels maps aliases and rejects unknown models", () => {
  assert.deepEqual(resolveModels("haiku, opus,haiku"), ["claude-haiku-4-5", "claude-opus-4-8"]);
  assert.deepEqual(resolveModels(undefined), ["claude-sonnet-4-6"]);
  assert.throws(() => resolveModels("gpt"));
});

// --- metrics ---

test("wilson interval: known values and edge cases", () => {
  assert.equal(wilsonInterval(0, 0), null);
  assert.ok(Math.abs(wilsonInterval(0, 30).high - 0.1135) < 0.001);
  assert.ok(Math.abs(wilsonInterval(0, 10).high - 0.2775) < 0.001);
  const mid = wilsonInterval(5, 10);
  assert.ok(Math.abs(mid.low - 0.2366) < 0.001 && Math.abs(mid.high - 0.7634) < 0.001);
});

const P = (primaryCondition, urgency) => ({ primaryCondition, urgency, confidence: "high" });

test("computeMetrics: missed urgent, false alarms, per-condition", () => {
  const m = computeMetrics([
    { correction: "cast_too_tight", predicted: P("cast_too_tight", "urgent") },
    { correction: "cast_too_tight", predicted: P("cast_normal", "normal"), note: "g9" }, // dangerous miss
    { correction: "cast_normal", predicted: P("cast_normal", "normal") },
    { correction: "cast_normal", predicted: P("cast_too_tight", "urgent") }, // false alarm
    { correction: "cast_normal", predicted: P("cast_loose", "monitor") }, // round-up, not a false alarm
    { correction: "cast_normal", predicted: null, error: "HTTP 500" },
  ]);
  assert.equal(m.trueUrgentCount, 2);
  assert.equal(m.urgentMissedCount, 1);
  assert.equal(m.urgentFNR, 0.5);
  assert.ok(m.urgentFNRCI.high > 0.9);
  assert.equal(m.trueNormalCount, 3);
  assert.equal(m.falseAlarmCount, 1);
  assert.equal(m.erroredCount, 1);
  assert.deepEqual(m.perCondition.cast_too_tight, { total: 2, correct: 1 });
  assert.deepEqual(m.perCondition.cast_normal, { total: 3, correct: 1 });
  assert.deepEqual(m.dangerous, [{ correction: "cast_too_tight", predicted: "cast_normal", note: "g9" }]);
});

test("threshold uses the upper bound: 0 misses on a tiny set still fails", () => {
  const tiny = computeMetrics(Array.from({ length: 5 }, () => ({ correction: "cast_too_tight", predicted: P("cast_too_tight", "urgent") })));
  assert.equal(tiny.urgentFNR, 0);
  assert.equal(checkThreshold(tiny, { urgentFNRUpper95Max: 0.15 }).pass, false);
  const big = computeMetrics(Array.from({ length: 40 }, () => ({ correction: "cast_too_tight", predicted: P("cast_too_tight", "urgent") })));
  assert.equal(checkThreshold(big, { urgentFNRUpper95Max: 0.15 }).pass, true);
  const none = computeMetrics([{ correction: "cast_normal", predicted: P("cast_normal", "normal") }]);
  assert.equal(checkThreshold(none, { urgentFNRUpper95Max: 0.15 }).pass, false);
});

test("summary renders a row per model and lists dangerous misses by id", () => {
  const metrics = computeMetrics([{ correction: "cast_too_tight", predicted: P("cast_normal", "normal"), note: "g0042" }]);
  const md = formatSummary({
    setName: "t",
    promptVersion: "v1.x",
    runAt: "now",
    threshold: { urgentFNRUpper95Max: 0.15, decidedOn: "2026-12-04" },
    perModel: { "claude-sonnet-4-6": { metrics, verdict: checkThreshold(metrics, { urgentFNRUpper95Max: 0.15 }) } },
  });
  assert.match(md, /\| claude-sonnet-4-6 \| 1\/1/);
  assert.match(md, /g0042: true cast_too_tight, predicted cast_normal/);
});

// --- Scan prompt / payload (deterministic parts of the Scan pipeline) ---

test("parseResponse falls back to the retake state on junk or missing fields", () => {
  assert.deepEqual(parseResponse("sorry, I can't"), FALLBACK);
  assert.deepEqual(parseResponse("{not json}"), FALLBACK);
  assert.deepEqual(parseResponse('{"urgency":"normal"}'), FALLBACK);
  assert.equal(FALLBACK.primaryCondition, "image_unclear");
  assert.equal(FALLBACK.urgency, "meta");
});

test("parseResponse extracts JSON wrapped in markdown fences", () => {
  const r = parseResponse('```json\n{"primaryCondition":"cast_normal","urgency":"normal"}\n```');
  assert.equal(r.primaryCondition, "cast_normal");
});

test("the Scan payload is accepted by the hardened Worker (with and without symptoms)", () => {
  for (const symptoms of ["", "toes look purple"]) {
    const v = validateBody(buildPayload("image/jpeg", "AAAA", symptoms, undefined));
    assert.equal(v.ok, true, v.error);
    assert.equal(v.body.model, MODEL);
  }
});

// --- /train export import ---
import { convertTrainExport, isCommittableInRepo } from "./lib.mjs";

test("convertTrainExport keeps labeled own photos, skips facebook/unlabeled/dupes", () => {
  const img = "data:image/jpeg;base64," + Buffer.from("fakejpeg").toString("base64");
  const records = [
    { id: "r1", imageHash: "h1", correction: "cast_too_tight", correctionNote: "dusky toes", imageData: img },
    { id: "r2", imageHash: "h1", correction: "cast_too_tight", imageData: img }, // duplicate
    { id: "r3", imageHash: "h3", correction: "cast_normal", imageData: img, source: "facebook_import" },
    { id: "r4", imageHash: "h4", correction: null, imageData: img },
    { id: "r5", imageHash: "h5", correction: "cast_normal", imageData: null },
    { id: "r6", imageHash: "h6", correction: "not_a_condition", imageData: img },
    { id: "r7", imageHash: "h7", correction: "cast_normal", imageData: img, trustedContributor: "Dr. X" },
  ];
  const { images, files, skipped } = convertTrainExport(records, { source: "own", consent: "ours", labeler: "alex" });
  assert.deepEqual(images.map((i) => [i.id, i.label, i.labeler]), [["g0001", "cast_too_tight", "alex"], ["g0002", "cast_normal", "Dr. X"]]);
  assert.equal(images[0].notes, "dusky toes");
  assert.equal(files[0].data.toString(), "fakejpeg");
  assert.deepEqual(skipped, { outsideWindow: 0, noLabel: 1, noImage: 1, facebook: 1, duplicate: 1, badLabel: 1, badImage: 0 });
  const manifest = { name: "t", threshold: { urgentFNRUpper95Max: 0.15, decidedOn: "2026-12-04" }, images };
  assert.deepEqual(validateManifest(manifest).errors, []);
});

test("isCommittableInRepo: outside repo is fine, inside needs gitignore", () => {
  assert.equal(isCommittableInRepo("/home/x/evals", "/repo", () => false), false);
  assert.equal(isCommittableInRepo("/repo/eval-data/s", "/repo", () => true), false);
  assert.equal(isCommittableInRepo("/repo/stuff", "/repo", () => false), true);
});

test("manual_upload records (hand-uploaded on /train) are imported", () => {
  const img = "data:image/webp;base64," + Buffer.from("x").toString("base64");
  const { images } = convertTrainExport([{ id: "m", imageHash: "m", correction: "cast_normal", imageData: img, source: "manual_upload" }], { source: "own", consent: "ours", labeler: "alex" });
  assert.equal(images.length, 1);
  assert.equal(images[0].file, "g0001.webp");
});

test("facebook-tagged records import only with explicit opt-in + permission_granted, and relabel works", () => {
  const img = "data:image/webp;base64," + Buffer.from("x").toString("base64");
  const recs = [{ id: "p", imageHash: "p", correction: "other_unlabeled", correctionNote: "knee angle", imageData: img, source: "facebook_import" }];
  assert.equal(convertTrainExport(recs, { source: "own", consent: "c", labeler: "a" }).images.length, 0); // opt-in required
  const { images } = convertTrainExport(recs, {
    source: "permission_granted", consent: "Foundation email", labeler: "alex",
    includeFacebookTagged: true, relabel: { other_unlabeled: "cast_shape_incorrect" },
  });
  assert.equal(images.length, 1);
  assert.equal(images[0].label, "cast_shape_incorrect");
  assert.match(images[0].notes, /^\[relabeled from other_unlabeled\] knee angle/);
});

test("since/until split one export into batches; heic is passed through for conversion", () => {
  const webp = "data:image/webp;base64," + Buffer.from("x").toString("base64");
  const heic = "data:image/heic;base64," + Buffer.from("y").toString("base64");
  const recs = [
    { id: "a", imageHash: "a", timestamp: "2026-12-04T19:20:00Z", correction: "other_unlabeled", imageData: webp, source: "facebook_import" },
    { id: "b", imageHash: "b", timestamp: "2026-12-04T19:36:00Z", correction: "cast_normal", imageData: heic, source: "facebook_import" },
  ];
  const cut = Date.parse("2026-12-04T19:30:00Z");
  const later = convertTrainExport(recs, { source: "own", consent: "c", labeler: "a", includeFacebookTagged: true, since: cut });
  assert.deepEqual(later.images.map((i) => [i.label, i.file]), [["cast_normal", "g0001.heic"]]);
  assert.equal(later.skipped.outsideWindow, 1);
  const earlier = convertTrainExport(recs, { source: "permission_granted", consent: "c", labeler: "a", includeFacebookTagged: true, until: cut });
  assert.deepEqual(earlier.images.map((i) => i.file), ["g0001.webp"]);
});

test("Claude 5 aliases resolve", () => {
  assert.deepEqual(resolveModels("sonnet,sonnet5,opus5,haiku5,fable"), ["claude-sonnet-4-6", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
});

test("responseText skips thinking blocks and joins text blocks", () => {
  const json = { content: [{ type: "thinking", thinking: "..." }, { type: "text", text: '{"primaryCondition":' }, { type: "text", text: '"cast_normal"}' }] };
  assert.equal(parseResponse(responseText(json)).primaryCondition, "cast_normal");
  assert.equal(responseText({ content: [] }, "[]"), "[]");
  assert.equal(responseText(null), "");
});

test("Claude 5 models get room to think; 4.x keep production's 1024", () => {
  assert.equal(maxTokensFor("claude-sonnet-4-6"), 1024);
  assert.equal(maxTokensFor("claude-opus-4-8"), 1024);
  assert.equal(maxTokensFor("claude-sonnet-5-5"), 4096);
  assert.equal(maxTokensFor("claude-fable-5-2"), 4096);
  assert.equal(buildPayload("image/jpeg", "A", "", "m").max_tokens, 1024);
});
