#!/usr/bin/env node
// Add labeled photos to a private golden set from a CSV labeling sheet.
//
//   npm run eval:add -- --csv ~/labels.csv --photos ~/orthotist-photos \
//     --set ~/clubfoot-evals/golden-v1 --append --source permission_granted \
//     --consent "Orthotist shared; families consented 2026-12-xx; sent to an AI provider for testing only"
//
// Never touches the public repo: refuses a set folder inside it unless git
// ignores it. Skips photos already in the set (by content hash). Writes a
// backup of the manifest before changing it. HEIC photos are converted to JPEG
// with macOS `sips` (the API rejects HEIC).
import { readFile, writeFile, copyFile, mkdir, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseCsv, rowsToImages, nextIndex } from "./csv.mjs";
import { validateManifest, isCommittableInRepo, SOURCES, MEDIA_TYPES, MAX_IMAGE_BYTES } from "./lib.mjs";
import { trueUrgency } from "../../src/services/evalMetrics.js";

const { values: a } = parseArgs({
  options: {
    csv: { type: "string" }, photos: { type: "string" }, set: { type: "string" },
    source: { type: "string" }, consent: { type: "string" }, labeler: { type: "string" },
    threshold: { type: "string" }, name: { type: "string" },
    append: { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false },
  },
});

if (!a.csv || !a.photos || !a.set || !a.source) {
  console.log(`Usage: node scripts/eval/add-from-csv.mjs --csv <sheet.csv> --photos <folder> --set <set folder>
       --source <${SOURCES.join("|")}> [--consent "<default for rows with none>"] [--labeler <default>]
       [--append]                      (required when the set already has a manifest)
       [--threshold 0.15 --name x]     (required only when creating a NEW set)
       [--dry-run]                     (validate and report, write nothing)`);
  process.exit(2);
}
if (!SOURCES.includes(a.source)) { console.error(`--source must be one of ${SOURCES.join(", ")}`); process.exit(2); }

const setDir = path.resolve(a.set);
const photosDir = path.resolve(a.photos);
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const ignored = (d) => { try { execFileSync("git", ["check-ignore", "-q", d], { cwd: repoRoot }); return true; } catch { return false; } };
if (isCommittableInRepo(setDir, repoRoot, ignored)) {
  console.error(`Refusing: ${setDir} is inside the public repo and not gitignored. Use a folder outside the repo.`);
  process.exit(2);
}

const manifestPath = path.join(setDir, "manifest.json");
const exists = await access(manifestPath).then(() => true, () => false);
let manifest;
if (exists) {
  if (!a.append) { console.error(`${manifestPath} already exists. Pass --append to add to it (a backup is written first).`); process.exit(2); }
  manifest = JSON.parse(await readFile(manifestPath, "utf8"));
} else {
  if (!a.threshold) { console.error("A new set needs --threshold (decide it BEFORE the first run) and --name."); process.exit(2); }
  manifest = {
    name: a.name ?? path.basename(setDir),
    threshold: { urgentFNRUpper95Max: Number(a.threshold), decidedOn: new Date().toISOString().slice(0, 10), note: "Set before the first run." },
    images: [],
  };
}

const rows = parseCsv(await readFile(path.resolve(a.csv), "utf8"));
const { images, problems } = rowsToImages(rows, {
  startIndex: nextIndex(manifest.images), source: a.source, defaultConsent: a.consent ?? "", defaultLabeler: a.labeler ?? "",
});

// Check the photos exist, fit the API limit, and aren't already in the set.
const sha = async (p) => createHash("sha256").update(await readFile(p)).digest("hex");
const existingHashes = new Map();
for (const im of manifest.images) {
  const p = path.join(setDir, im.file);
  if (await access(p).then(() => true, () => false)) existingHashes.set(await sha(p), im.id);
}
const toAdd = [], skippedDupes = [];
for (const im of images) {
  const src = path.join(photosDir, im.srcFile);
  if (!(await access(src).then(() => true, () => false))) { problems.push(`${im.srcFile}: not found in ${photosDir}`); continue; }
  const ext = path.extname(im.srcFile).toLowerCase();
  if (![...Object.keys(MEDIA_TYPES), ".heic", ".heif"].includes(ext)) { problems.push(`${im.srcFile}: unsupported type ${ext}`); continue; }
  const h = await sha(src);
  if (existingHashes.has(h)) { skippedDupes.push(`${im.srcFile} (same as ${existingHashes.get(h)})`); continue; }
  existingHashes.set(h, im.id);
  toAdd.push({ im, src, ext });
}
if (problems.length) {
  console.error("Nothing written. Fix these first:\n  " + problems.join("\n  "));
  process.exit(2);
}

// Assign files (HEIC becomes .jpg) and validate the merged manifest before writing anything.
const merged = { ...manifest, images: [...manifest.images] };
const plan = [];
for (const { im, src, ext } of toAdd) {
  const outExt = ext === ".heic" || ext === ".heif" ? ".jpg" : ext;
  const { srcFile, ...entry } = im;
  entry.file = `${im.id}${outExt}`;
  merged.images.push(entry);
  plan.push({ src, ext, dest: path.join(setDir, entry.file), entry });
}
const { errors } = validateManifest(merged);
if (errors.length) { console.error("Merged manifest would be invalid:\n  " + errors.slice(0, 20).join("\n  ")); process.exit(2); }

const tally = {};
for (const { entry } of plan) {
  const u = entry.urgency ?? trueUrgency(entry.label);
  tally[u] = (tally[u] ?? 0) + 1;
}
const holdoutN = plan.filter((p) => p.entry.holdout).length;
console.log(`${a["dry-run"] ? "[dry run] Would add" : "Adding"} ${plan.length} photo(s) to "${merged.name}" (${merged.images.length} total after).`);
console.log(`  by expected urgency: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(", ") || "none"} · holdout ${holdoutN}, dev ${plan.length - holdoutN}`);
if (skippedDupes.length) console.log(`  skipped duplicates: ${skippedDupes.join(", ")}`);
if (a["dry-run"] || !plan.length) process.exit(0);

await mkdir(setDir, { recursive: true });
if (exists) await copyFile(manifestPath, path.join(setDir, `manifest.backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
for (const { src, ext, dest } of plan) {
  if (ext === ".heic" || ext === ".heif") {
    try {
      execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "85", "-Z", "1600", src, "--out", dest], { stdio: "ignore" });
    } catch {
      console.error(`Couldn't convert ${path.basename(src)} from HEIC. This needs macOS (the built-in 'sips'). Export it as JPEG and try again.`);
      process.exit(2);
    }
  } else await copyFile(src, dest);
  const size = (await readFile(dest)).length;
  if (size > MAX_IMAGE_BYTES) { console.error(`${path.basename(dest)} is ${(size / 1e6).toFixed(1)}MB — over the API's 5MB limit. Downscale it (about 1600px JPEG).`); process.exit(2); }
}
await writeFile(manifestPath, JSON.stringify(merged, null, 2) + "\n");
console.log(`Wrote ${manifestPath}. Run: npm run eval -- --set ${a.set} --dry-run`);
