// Run: npm test. Skin observations: labels, metrics, CSV tooling, holdout subset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { validateObservations, readSkin, SKIN_LOCATIONS, SKIN_SIGN_TYPES } from "../../src/data/skinObservations.js";
import { computeMetrics, computeObservationMetrics } from "../../src/services/evalMetrics.js";
import { validateManifest } from "./lib.mjs";
import { parseCsv, rowsToImages, nextIndex } from "./csv.mjs";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const obs = (findings, infectionSigns = "no") => ({ findings, infectionSigns });
const F = (location, signType) => ({ location, signType });

// --- enums and validation ---

test("enums match the spec the orthotist reviews", () => {
  assert.deepEqual(SKIN_LOCATIONS, ["heel", "top_of_foot", "side_inner", "side_outer", "toes", "ankle", "other", "unclear"]);
  assert.deepEqual(SKIN_SIGN_TYPES, ["flat_mark", "raised_dome", "broken_skin", "peeling", "other", "unclear"]);
});

test("validateObservations: accepts valid, rejects bad enums, too many findings, missing fields", () => {
  assert.deepEqual(validateObservations(obs([F("heel", "flat_mark")])), []);
  assert.deepEqual(validateObservations(obs([], "unclear")), []); // skin visible, nothing notable
  assert.ok(validateObservations(obs([F("underfoot", "flat_mark")])).length);
  assert.ok(validateObservations(obs([F("heel", "bruise")])).length);
  assert.ok(validateObservations(obs([F("heel", "flat_mark")], "maybe")).length);
  assert.ok(validateObservations(obs([F("heel", "flat_mark"), F("toes", "peeling"), F("ankle", "other"), F("heel", "other")])).length);
  assert.ok(validateObservations({ infectionSigns: "no" }).length);
  assert.ok(validateObservations(null).length);
});

test("readSkin never throws and drops invalid values", () => {
  assert.equal(readSkin(undefined).present, false);
  assert.equal(readSkin("heel").present, false);
  const r = readSkin({ findings: [F("heel", "raised_dome"), { location: "x", signType: "y" }, null], infectionSigns: "sometimes" });
  assert.equal(r.present, true);
  assert.deepEqual(r.findings, [F("heel", "raised_dome")]);
  assert.equal(r.infectionSigns, null);
  assert.equal(r.invalid, 3);
});

const baseImg = { id: "g0001", file: "g0001.jpg", label: "brace_blister_or_redness", split: "eval", source: "permission_granted", consent: "c", labeler: "alex" };
const manifestWith = (over) => ({ name: "t", threshold: { urgentFNRUpper95Max: 0.15, decidedOn: "2026-12-15" }, images: [{ ...baseImg, ...over }] });

test("manifest accepts urgency, observations, holdout; rejects bad ones", () => {
  assert.deepEqual(validateManifest(manifestWith({ urgency: "urgent", observations: obs([F("heel", "raised_dome")]), holdout: true })).errors, []);
  assert.ok(validateManifest(manifestWith({ urgency: "severe" })).errors.some((e) => e.includes("urgency")));
  assert.ok(validateManifest(manifestWith({ observations: obs([F("heel", "bruise")]) })).errors.some((e) => e.includes("signType")));
  assert.ok(validateManifest(manifestWith({ holdout: "yes" })).errors.some((e) => e.includes("holdout")));
  assert.ok(validateManifest(manifestWith({ split: "fewshot", holdout: true })).errors.some((e) => e.includes("held out")));
});

// --- per-photo expected urgency ---

test("expectedUrgency overrides the condition default (an open blister is not 'monitor')", () => {
  const predicted = { primaryCondition: "brace_blister_or_redness", urgency: "monitor", confidence: "medium" };
  const withoutOverride = computeMetrics([{ correction: "brace_blister_or_redness", predicted }]);
  assert.equal(withoutOverride.trueUrgentCount, 0); // condition default is monitor, so nothing urgent to miss
  const withOverride = computeMetrics([{ correction: "brace_blister_or_redness", expectedUrgency: "urgent", predicted, note: "g1" }]);
  assert.equal(withOverride.trueUrgentCount, 1);
  assert.equal(withOverride.urgentMissedCount, 1);
  assert.equal(withOverride.tierCounts.urgent, 1);
  const fa = computeMetrics([{ correction: "brace_blister_or_redness", expectedUrgency: "normal", predicted: { ...predicted, urgency: "urgent" } }]);
  assert.equal(fa.falseAlarmCount, 1); // a normal-skin photo called urgent
});

// --- observation metrics ---

test("computeObservationMetrics: matches, partial matches, missing skin, invalid values", () => {
  const rows = [
    { expectedObservations: obs([F("heel", "raised_dome")], "no"), predictedSkin: { findings: [F("heel", "raised_dome")], infectionSigns: "no" } },
    { expectedObservations: obs([F("heel", "flat_mark")], "no"), predictedSkin: { findings: [F("heel", "raised_dome")], infectionSigns: "no" } }, // right place, wrong sign
    { expectedObservations: obs([F("top_of_foot", "flat_mark"), F("toes", "peeling")], "no"), predictedSkin: { findings: [F("top_of_foot", "flat_mark")], infectionSigns: "unclear" } }, // one of two
    { expectedObservations: obs([F("ankle", "peeling")], "no"), predictedSkin: undefined }, // model didn't return skin
    { expectedObservations: obs([F("toes", "other")], "no"), predictedSkin: { findings: [F("toes", "other"), { location: "x", signType: "y" }], infectionSigns: "no" } },
    { predictedSkin: { findings: [], infectionSigns: "no" } }, // unlabeled row: ignored
    { expectedObservations: obs([F("heel", "flat_mark")], "no"), error: "HTTP 500" }, // errored row: ignored
  ];
  const m = computeObservationMetrics(rows);
  assert.equal(m.n, 5);
  assert.deepEqual([m.skinReturned.k, m.skinReturned.n], [4, 5]);
  assert.equal(m.invalidValues, 1);
  assert.equal(m.exactMatch.k, 2); // rows 1 and 5
  assert.equal(m.locationSetMatch.k, 3); // rows 1, 2, 5
  assert.equal(m.signTypeSetMatch.k, 2);
  assert.deepEqual([m.findingRecall.k, m.findingRecall.n], [3, 6]); // matched pairs / expected pairs
  assert.deepEqual([m.findingPrecision.k, m.findingPrecision.n], [3, 4]); // the invalid finding is dropped, not counted as a predicted pair
  assert.deepEqual(m.signTypeConfusion.flat_mark, { raised_dome: 1 });
  assert.deepEqual(m.signTypeConfusion.peeling, { none: 1 });
});

test("infection signs: caught / unclear / missed, a missing field counts as missed, with an interval", () => {
  const rows = [
    ["yes", "yes"], ["yes", "unclear"], ["yes", "no"], ["yes", undefined], ["no", "yes"], ["no", "no"], ["no", "unclear"],
  ].map(([exp, pred]) => ({ expectedObservations: obs([], exp), predictedSkin: { findings: [], infectionSigns: pred } }));
  const i = computeObservationMetrics(rows).infection;
  assert.deepEqual([i.expectedYes, i.caught, i.unclearInstead, i.missed], [4, 1, 1, 2]);
  assert.equal(i.missRate, 0.5);
  assert.ok(i.missCI.low < 0.5 && i.missCI.high > 0.5);
  assert.deepEqual([i.expectedNo, i.falseYes], [3, 1]);
  assert.equal(i.confusion.yes.missing, 1);
});

test("computeObservationMetrics with no labeled rows returns n=0 without dividing by zero", () => {
  const m = computeObservationMetrics([{ predictedSkin: {} }]);
  assert.equal(m.n, 0);
  assert.equal(m.exactMatch.rate, null);
  assert.equal(m.infection.missRate, null);
  assert.equal(m.infection.missCI, null);
});

// --- CSV ---

test("parseCsv: quotes, commas, escaped quotes, CRLF, BOM, blank lines", () => {
  const rows = parseCsv('﻿a,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,,\r\n');
  assert.deepEqual(rows, [{ a: "1", b: "x, y", c: 'say "hi"' }, { a: "2", b: "", c: "" }]);
  assert.deepEqual(parseCsv(""), []);
});

const HEADER = "photo_file,location_1,signType_1,location_2,signType_2,infectionSigns,correct_condition,correct_urgency,holdout,consent,labeled_by,notes";
const sheet = (...lines) => parseCsv([HEADER, ...lines].join("\n"));
const OPTS = { startIndex: 8, source: "permission_granted", defaultConsent: "", defaultLabeler: "" };

test("rowsToImages builds entries with continuing ids, observations, urgency and holdout", () => {
  const { images, problems } = rowsToImages(sheet(
    'a.jpg,heel,flat_mark,,,no,brace_blister_or_redness,monitor,no,"Orthotist; families consented",alex,',
    'b.jpg,top_of_foot,raised_dome,toes,flat_mark,unclear,brace_blister_or_redness,urgent,yes,"Orthotist; families consented",alex,"two marks"',
  ), OPTS);
  assert.deepEqual(problems, []);
  assert.deepEqual(images.map((i) => i.id), ["g0008", "g0009"]);
  assert.equal(images[0].holdout, undefined);
  assert.equal(images[1].holdout, true);
  assert.deepEqual(images[1].observations, { findings: [F("top_of_foot", "raised_dome"), F("toes", "flat_mark")], infectionSigns: "unclear" });
  assert.equal(images[1].urgency, "urgent");
  assert.equal(images[1].notes, "two marks");
  assert.deepEqual(validateManifest({ name: "t", threshold: { urgentFNRUpper95Max: 0.15, decidedOn: "2026-12-15" }, images: images.map(({ srcFile, ...i }) => ({ ...i, file: `${i.id}.jpg` })) }).errors, []);
});

test("rowsToImages reports every problem and names the row", () => {
  const { problems } = rowsToImages(sheet(
    ",heel,flat_mark,,,no,brace_normal,,,c,alex,",                                   // no photo
    "a.jpg,heel,,,,no,brace_normal,,,c,alex,",                                       // half a pair
    "b.jpg,underfoot,flat_mark,,,no,brace_normal,,,c,alex,",                          // bad location
    "c.jpg,heel,flat_mark,,,maybe,brace_normal,,,c,alex,",                            // bad infection value
    "d.jpg,heel,flat_mark,,,no,not_a_condition,severe,perhaps,,,",                    // bad condition, urgency, holdout, no consent, no labeler
    "e.jpg,heel,flat_mark,,,no,brace_normal,,,c,alex,",
    "e.jpg,heel,flat_mark,,,no,brace_normal,,,c,alex,",                               // listed twice
  ), OPTS);
  const text = problems.join("\n");
  for (const needle of ["row 2", "photo_file is required", "both be filled", "underfoot", "maybe", "not_a_condition", "severe", "holdout", "consent is required", "labeled_by is required", "listed twice"]) {
    assert.match(text, new RegExp(needle), needle);
  }
});

test("nextIndex continues after the highest gNNNN", () => {
  assert.equal(nextIndex([]), 1);
  assert.equal(nextIndex([{ id: "g0007" }, { id: "g0003" }, { id: "weird" }]), 8);
});

// --- end to end: add-from-csv and the holdout subset (temp folders OUTSIDE the repo) ---

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "clubfoot-skin-test-"));
  const photos = path.join(root, "photos");
  mkdirSync(photos);
  for (const [name, body] of [["a.jpg", "photo-a"], ["b.jpg", "photo-b"], ["c.jpg", "photo-c"], ["a-copy.jpg", "photo-a"]]) writeFileSync(path.join(photos, name), body);
  const csv = path.join(root, "labels.csv");
  writeFileSync(csv, [
    HEADER,
    'a.jpg,heel,flat_mark,,,no,brace_blister_or_redness,monitor,no,"Orthotist; families consented",alex,',
    'b.jpg,top_of_foot,raised_dome,,,no,brace_blister_or_redness,urgent,no,"Orthotist; families consented",alex,',
    'c.jpg,ankle,broken_skin,,,yes,brace_blister_or_redness,urgent,yes,"Orthotist; families consented",alex,hold this out',
  ].join("\n"));
  return { root, photos, csv, set: path.join(root, "set") };
}
const run = (script, args, env = {}) => spawnSync("node", [path.join(REPO, script), ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("add-from-csv: dry run writes nothing; real run creates a set; second run needs --append and skips duplicates", () => {
  const f = fixture();
  const base = ["--csv", f.csv, "--photos", f.photos, "--set", f.set, "--source", "permission_granted"];

  const dry = run("scripts/eval/add-from-csv.mjs", [...base, "--threshold", "0.15", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Would add 3 photo/);
  assert.equal(existsSync(path.join(f.set, "manifest.json")), false);

  const first = run("scripts/eval/add-from-csv.mjs", [...base, "--threshold", "0.15"]);
  assert.equal(first.status, 0, first.stderr);
  const manifest = JSON.parse(readFileSync(path.join(f.set, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.images.map((i) => i.id), ["g0001", "g0002", "g0003"]);
  assert.equal(manifest.images[2].holdout, true);
  assert.equal(manifest.threshold.urgentFNRUpper95Max, 0.15);
  assert.deepEqual(validateManifest(manifest).errors, []);
  assert.ok(existsSync(path.join(f.set, "g0001.jpg")));

  // without --append: refuses
  assert.equal(run("scripts/eval/add-from-csv.mjs", base).status, 2);

  // append the same sheet plus a duplicate-content file: nothing new is added, manifest is unchanged
  const dupCsv = path.join(f.root, "dup.csv");
  writeFileSync(dupCsv, [HEADER, 'a-copy.jpg,heel,flat_mark,,,no,brace_blister_or_redness,monitor,no,"Orthotist; families consented",alex,'].join("\n"));
  const dup = run("scripts/eval/add-from-csv.mjs", ["--csv", dupCsv, "--photos", f.photos, "--set", f.set, "--source", "permission_granted", "--append"]);
  assert.equal(dup.status, 0, dup.stderr);
  assert.match(dup.stdout, /skipped duplicates: a-copy\.jpg \(same as g0001\)/);
  assert.equal(JSON.parse(readFileSync(path.join(f.set, "manifest.json"), "utf8")).images.length, 3);

  // append a genuinely new photo: ids continue, a backup is written
  writeFileSync(path.join(f.photos, "d.jpg"), "photo-d");
  const moreCsv = path.join(f.root, "more.csv");
  writeFileSync(moreCsv, [HEADER, 'd.jpg,toes,peeling,,,no,brace_blister_or_redness,monitor,no,"Orthotist; families consented",alex,'].join("\n"));
  const more = run("scripts/eval/add-from-csv.mjs", ["--csv", moreCsv, "--photos", f.photos, "--set", f.set, "--source", "permission_granted", "--append"]);
  assert.equal(more.status, 0, more.stderr);
  const after = JSON.parse(readFileSync(path.join(f.set, "manifest.json"), "utf8"));
  assert.equal(after.images.at(-1).id, "g0004");
  assert.ok(readdirSync(f.set).some((n) => n.startsWith("manifest.backup-")));
});

test("add-from-csv: bad sheet writes nothing; set inside the public repo is refused", () => {
  const f = fixture();
  const bad = path.join(f.root, "bad.csv");
  writeFileSync(bad, [HEADER, 'a.jpg,underfoot,flat_mark,,,no,brace_normal,,,c,alex,', 'missing.jpg,heel,flat_mark,,,no,brace_normal,,,c,alex,'].join("\n"));
  const r = run("scripts/eval/add-from-csv.mjs", ["--csv", bad, "--photos", f.photos, "--set", f.set, "--source", "own", "--threshold", "0.15"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /underfoot/);
  assert.match(r.stderr, /missing\.jpg: not found/);
  assert.equal(existsSync(f.set), false);

  const inRepo = run("scripts/eval/add-from-csv.mjs", ["--csv", f.csv, "--photos", f.photos, "--set", path.join(REPO, "tmp-skin-set"), "--source", "own", "--threshold", "0.15"]);
  assert.equal(inRepo.status, 2);
  assert.match(inRepo.stderr, /inside the public repo/);
  assert.equal(existsSync(path.join(REPO, "tmp-skin-set")), false);
});

test("runner: default run skips holdout photos; --subset holdout runs only them and logs the look; observations are scored", () => {
  const f = fixture();
  const base = ["--csv", f.csv, "--photos", f.photos, "--set", f.set, "--source", "permission_granted", "--threshold", "0.15"];
  assert.equal(run("scripts/eval/add-from-csv.mjs", base).status, 0);

  const stub = path.join(f.root, "stub.mjs");
  writeFileSync(stub, `globalThis.fetch = async () => new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({
    imageQuality: "sufficient", primaryCondition: "brace_blister_or_redness", confidence: "medium", differential: [], secondaryConditions: [],
    reasoning: "x", urgency: "urgent", careTeamMessage: "m", skin: { findings: [{ location: "heel", signType: "flat_mark" }], infectionSigns: "no" } }) }],
    usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });`);
  const env = { ANTHROPIC_API_KEY: "x", NODE_OPTIONS: `--import=${stub}` };

  const dev = run("scripts/eval/run.mjs", ["--set", f.set, "--models", "sonnet"], env);
  assert.match(dev.stdout, /2 eval images/);
  assert.match(dev.stdout, /1 holdout photos held back/);
  assert.match(dev.stdout, /skin observations \(2 labeled\)/);
  assert.equal(existsSync(path.join(f.set, "holdout-runs.log")), false);
  const devJson = JSON.parse(readFileSync(path.join(f.set, "results", readdirSync(path.join(f.set, "results")).find((n) => n.endsWith(".json"))), "utf8"));
  assert.equal(devJson.subset, "dev");
  assert.deepEqual(devJson.perModel["claude-sonnet-4-6"].items.map((i) => i.id), ["g0001", "g0002"]);
  // expected urgency overrides: g0002 (raised dome) is urgent and was called urgent; g0001 (flat mark, monitor) called urgent is not a miss
  assert.equal(devJson.perModel["claude-sonnet-4-6"].metrics.trueUrgentCount, 1);
  assert.ok(devJson.perModel["claude-sonnet-4-6"].observation.n === 2);

  const hold = run("scripts/eval/run.mjs", ["--set", f.set, "--models", "sonnet", "--subset", "holdout"], env);
  assert.match(hold.stdout, /1 eval images/);
  assert.match(hold.stdout, /ONE final check/);
  const log = readFileSync(path.join(f.set, "holdout-runs.log"), "utf8").trim().split("\n");
  assert.equal(log.length, 1);
  assert.match(log[0], /subset=holdout/);
  assert.ok(readdirSync(path.join(f.set, "results")).some((n) => n.endsWith("-holdout.md")));
});

test("runner: a set with no holdout photos behaves as before (default subset runs everything)", () => {
  const f = fixture();
  const csv = path.join(f.root, "nohold.csv");
  writeFileSync(csv, [HEADER, 'a.jpg,heel,flat_mark,,,no,brace_blister_or_redness,,no,"consent",alex,'].join("\n"));
  assert.equal(run("scripts/eval/add-from-csv.mjs", ["--csv", csv, "--photos", f.photos, "--set", f.set, "--source", "own", "--threshold", "0.15"]).status, 0);
  const r = run("scripts/eval/run.mjs", ["--set", f.set, "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 eval images/);
  assert.doesNotMatch(r.stdout, /held back/);
  execFileSync("true");
});
