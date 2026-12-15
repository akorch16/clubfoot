#!/usr/bin/env node
// Private golden-set eval for Scan & Assess. See scripts/eval/README.md.
//
//   ANTHROPIC_API_KEY=... node scripts/eval/run.mjs --set ~/clubfoot-evals/golden-v1 --models haiku,sonnet,opus
//
// Images never enter this repo: the set lives in a folder outside it (or a
// gitignored one), and results files contain labels/predictions only.
import { readFile, writeFile, appendFile, mkdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildPayload, parseResponse, responseText, enforceContract, CONTRACT_VERSION, PROMPT_VERSION } from "../../src/services/scanPrompt.js";
import { computeMetrics, computeObservationMetrics, PRICING, trueUrgency } from "../../src/services/evalMetrics.js";
import { validateManifest, resolveModels, checkThreshold, formatSummary, MEDIA_TYPES, MAX_IMAGE_BYTES, pct, isCommittableInRepo, maxTokensFor } from "./lib.mjs";

const { values: args } = parseArgs({
  options: {
    set: { type: "string" },
    models: { type: "string", default: "sonnet" },
    out: { type: "string" },
    limit: { type: "string" },
    concurrency: { type: "string", default: "2" },
    subset: { type: "string", default: "dev" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

if (args.help || !args.set) {
  console.log(`Usage: node scripts/eval/run.mjs --set <folder with manifest.json> [--models haiku,sonnet,opus]
       [--out <folder>] [--limit N] [--concurrency 2] [--dry-run]
       [--subset dev|holdout|all]   (default dev: photos marked "holdout" stay unseen until the final check)
Exits 1 if any model fails the manifest's pre-registered threshold.`);
  process.exit(args.help ? 0 : 2);
}

const setDir = path.resolve(args.set);
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

// Refuse to run on a set inside this (public) repo unless git ignores it.
const ignored = (d) => {
  try { execFileSync("git", ["check-ignore", "-q", d], { cwd: repoRoot }); return true; } catch { return false; }
};
function assertNotCommittable(dir) {
  if (isCommittableInRepo(dir, repoRoot, ignored)) {
    console.error(`Refusing: ${dir} is inside the public repo and NOT gitignored. Move it outside the repo, or under eval-data/.`);
    process.exit(2);
  }
}
assertNotCommittable(setDir);

const manifestRaw = await readFile(path.join(setDir, "manifest.json"), "utf8");
const manifest = JSON.parse(manifestRaw);
const { errors } = validateManifest(manifest);
if (errors.length) {
  console.error("Manifest errors:\n  " + errors.join("\n  "));
  process.exit(2);
}

const models = resolveModels(args.models);
const subset = args.subset;
if (!["dev", "holdout", "all"].includes(subset)) {
  console.error(`--subset must be dev, holdout or all (got "${subset}")`);
  process.exit(2);
}
// Few-shot images are never scored. Holdout photos are only scored with --subset holdout|all,
// so the default run can't tune against them.
const evalImages = manifest.images.filter((i) => i.split === "eval");
const heldOut = evalImages.filter((i) => i.holdout).length;
let items = evalImages.filter((i) => subset === "all" || !!i.holdout === (subset === "holdout"));
if (!items.length) {
  console.error(`No images in subset "${subset}" (${evalImages.length} eval images, ${heldOut} marked holdout).`);
  process.exit(2);
}
if (args.limit) items = items.slice(0, Number(args.limit));

// Load + check every image up front so a bad file fails before we spend money.
const loaded = [];
for (const img of items) {
  const p = path.join(setDir, img.file);
  const st = await stat(p).catch(() => null);
  if (!st) {
    console.error(`Missing file: ${img.file}`);
    process.exit(2);
  }
  if (st.size > MAX_IMAGE_BYTES) {
    console.error(`${img.file} is ${(st.size / 1e6).toFixed(1)}MB — over the API's 5MB base64 limit. Downscale it (e.g. 1600px JPEG).`);
    process.exit(2);
  }
  loaded.push({ img, p, mediaType: MEDIA_TYPES[path.extname(img.file).toLowerCase()] });
}

const out = path.resolve(args.out ?? path.join(setDir, "results"));
assertNotCommittable(out);

const urgentN = loaded.filter((l) => (l.img.urgency ?? trueUrgency(l.img.label)) === "urgent").length;
console.log(`Set "${manifest.name}": ${loaded.length} eval images (${urgentN} urgent-labeled) × ${models.length} model(s) · prompt ${PROMPT_VERSION} · subset ${subset}${heldOut && subset === "dev" ? ` (${heldOut} holdout photos held back)` : ""}`);
if (subset !== "dev") console.log("  Holdout photos are for ONE final check. Don't tune the prompt on what you see here — each run is logged to holdout-runs.log.");
if (args["dry-run"]) {
  console.log("Dry run — manifest and files OK, no API calls made.");
  process.exit(0);
}

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("Set ANTHROPIC_API_KEY in your shell (calls go straight to the API, not the site's Worker).");
  process.exit(2);
}

async function callOnce(model, { p, mediaType }) {
  const data = (await readFile(p)).toString("base64");
  const payload = buildPayload(mediaType, data, "", model, maxTokensFor(model));
  for (let attempt = 0; ; attempt++) {
    const start = Date.now();
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const json = await res.json();
      const text = responseText(json);
      const raw = parseResponse(text);
      const { diagnosis: predicted, violations } = enforceContract(raw);
      // If the answer couldn't be parsed, keep enough to debug it — a harness
      // failure must not silently look like the model saying "unclear".
      const parseFailed = !text.match(/\{[\s\S]*\}/) || !predicted.primaryCondition || predicted.reasoning?.startsWith("Could not parse");
      return {
        predicted, usage: json.usage ?? null, latencyMs: Date.now() - start, error: null,
        ...(violations.length && { predictedRaw: raw, contractViolations: violations }),
        ...(parseFailed && { parseFailed: true, stopReason: json.stop_reason ?? null, blockTypes: (json.content ?? []).map((b) => b.type), rawText: text.slice(0, 500) }),
      };
    }
    const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
    if (!retryable || attempt >= 3) {
      return { predicted: null, usage: null, latencyMs: null, error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
    }
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
}

async function pool(list, n, fn) {
  const results = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, n) }, async () => {
      while (next < list.length) {
        const i = next++;
        results[i] = await fn(list[i], i);
      }
    })
  );
  return results;
}

const runAt = new Date().toISOString();
if (subset !== "dev") {
  await appendFile(path.join(setDir, "holdout-runs.log"), `${runAt}\tsubset=${subset}\tprompt=${PROMPT_VERSION}\tmodels=${models.join(",")}\tn=${loaded.length}\n`);
}
const perModel = {};
for (const model of models) {
  let done = 0;
  const rows = await pool(loaded, Number(args.concurrency) || 2, async (l) => {
    const r = await callOnce(model, l).catch((e) => ({ predicted: null, usage: null, latencyMs: null, error: String(e) }));
    process.stdout.write(`\r${model}: ${++done}/${loaded.length}`);
    return { id: l.img.id, label: l.img.label, expectedUrgency: l.img.urgency, expectedObservations: l.img.observations, ...r };
  });
  process.stdout.write("\n");
  const metrics = computeMetrics(
    rows.map((r) => ({ correction: r.label, expectedUrgency: r.expectedUrgency, predicted: r.predicted, usage: r.usage, latencyMs: r.latencyMs, error: r.error, note: r.id })),
    PRICING[model]
  );
  const observation = computeObservationMetrics(rows.map((r) => ({ expectedObservations: r.expectedObservations, predictedSkin: r.predicted?.skin, error: r.error })));
  if (observation.n) {
    const i = observation.infection;
    console.log(`  skin observations (${observation.n} labeled): returned ${observation.skinReturned.k}/${observation.n}, location set ${observation.locationSetMatch.k}/${observation.n}, sign-type set ${observation.signTypeSetMatch.k}/${observation.n}, infection signs missed ${i.missed}/${i.expectedYes}`);
  }
  const parseFails = rows.filter((r) => r.parseFailed).length;
  if (parseFails) console.log(`  ⚠ ${parseFails}/${rows.length} answers couldn't be parsed (scored as image_unclear) — likely a harness/model-format issue, not a judgment. See parseFailed rows in the .json.`);
  const byRule = {};
  for (const r of rows) for (const v of r.contractViolations ?? []) byRule[v.rule] = (byRule[v.rule] ?? 0) + 1;
  const contract = { total: Object.values(byRule).reduce((a, b) => a + b, 0), byRule };
  if (contract.total) console.log(`  contract: ${contract.total} flagged/repaired (${Object.entries(byRule).map(([k, v]) => `${k} ${v}`).join(", ")}) — the scores below use the repaired output`);
  const verdict = checkThreshold(metrics, manifest.threshold);
  perModel[model] = { metrics, verdict, contract, ...(observation.n && { observation }), items: rows };
  console.log(`  missed urgent ${metrics.urgentMissedCount}/${metrics.trueUrgentCount} (${pct(metrics.urgentFNR)}, 95% CI ${pct(metrics.urgentFNRCI?.low)}–${pct(metrics.urgentFNRCI?.high)}) → ${verdict.pass ? "PASS" : "FAIL"}`);
}

await mkdir(out, { recursive: true });
const stamp = runAt.replace(/[:.]/g, "-");
const record = {
  setName: manifest.name,
  manifestSha256: createHash("sha256").update(manifestRaw).digest("hex"),
  promptVersion: PROMPT_VERSION,
  contractVersion: CONTRACT_VERSION,
  runAt,
  subset,
  threshold: manifest.threshold,
  perModel, // labels, predictions, usage — never image data
};
await writeFile(path.join(out, `eval-${stamp}${subset === "dev" ? "" : `-${subset}`}.json`), JSON.stringify(record, null, 2));
await writeFile(path.join(out, `eval-${stamp}${subset === "dev" ? "" : `-${subset}`}.md`), formatSummary(record));
console.log(`\nWrote ${path.join(out, `eval-${stamp}${subset === "dev" ? "" : `-${subset}`}.md`)} (+ .json)`);

process.exit(Object.values(perModel).every((m) => m.verdict.pass) ? 0 : 1);
