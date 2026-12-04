#!/usr/bin/env node
// Turn the /train page's "Export" JSON into a private golden set.
//
//   npm run eval:import -- --from ~/Downloads/clubfoot-training-2026-12-04.json \
//     --set ~/clubfoot-evals/golden-v1 --threshold 0.15 \
//     --source own --consent "Our own child's photos" --labeler alex
//
// Skips unlabeled records, records without an image, duplicates, and ALL
// Facebook-imported records (other families' photos — no consent for this).
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { convertTrainExport, validateManifest, isCommittableInRepo, SOURCES } from "./lib.mjs";
import { trueUrgency } from "../../src/services/evalMetrics.js";

const { values: a } = parseArgs({
  options: {
    from: { type: "string" },
    set: { type: "string" },
    threshold: { type: "string" },
    source: { type: "string" },
    consent: { type: "string" },
    labeler: { type: "string", default: "alex" },
    name: { type: "string" },
    "include-facebook-tagged": { type: "boolean", default: false },
    relabel: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
  },
});

if (!a.from || !a.set || !a.threshold || !a.source || !a.consent) {
  console.log(`Usage: node scripts/eval/import-train.mjs --from <export.json> --set <new folder>
       --threshold <0-1, e.g. 0.15> --source <${SOURCES.join("|")}> --consent "<who agreed, when>"
       [--labeler alex] [--name golden-v1] [--relabel from=to,...]
       [--include-facebook-tagged]  (older /train uploads, which were mis-tagged)
       [--since 2026-12-04T19:30] [--until ...]  (labeled-at window; the export stores UTC, so add Z: 2026-12-04T19:30Z)
--source/--consent apply to every imported photo; only import photos they're true for.`);
  process.exit(2);
}

const setDir = path.resolve(a.set);
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const ignored = (d) => {
  try { execFileSync("git", ["check-ignore", "-q", d], { cwd: repoRoot }); return true; } catch { return false; }
};
if (isCommittableInRepo(setDir, repoRoot, ignored)) {
  console.error(`Refusing: ${setDir} is inside the public repo and not gitignored. Use a folder outside the repo.`);
  process.exit(2);
}
if (await access(path.join(setDir, "manifest.json")).then(() => true, () => false)) {
  console.error(`Refusing: ${setDir}/manifest.json already exists — won't overwrite a set. Pick a new folder.`);
  process.exit(2);
}

const records = JSON.parse(await readFile(path.resolve(a.from), "utf8"));
// --relabel other_unlabeled=cast_shape_incorrect[,from=to...]
const relabel = Object.fromEntries((a.relabel ?? "").split(",").filter(Boolean).map((p) => p.split("=").map((x) => x.trim())));
const when = (v, flag) => {
  if (!v) return null;
  const t = Date.parse(v); // no timezone given → local time
  if (Number.isNaN(t)) { console.error(`--${flag}: can't read "${v}" (use e.g. 2026-12-04T19:30)`); process.exit(2); }
  return t;
};
const { images, files, skipped } = convertTrainExport(records, {
  source: a.source, consent: a.consent, labeler: a.labeler,
  includeFacebookTagged: a["include-facebook-tagged"], relabel,
  since: when(a.since, "since"), until: when(a.until, "until"),
});

const manifest = {
  name: a.name ?? path.basename(setDir),
  threshold: {
    urgentFNRUpper95Max: Number(a.threshold),
    decidedOn: new Date().toISOString().slice(0, 10),
    note: "Set before the first run. Pass = upper 95% bound on missed-urgent rate <= threshold.",
  },
  images,
};
// Convert HEIC/HEIF (iPhone) to JPEG with macOS's built-in `sips`; the API
// rejects HEIC. Done in a temp dir so nothing half-written lands in the set.
const heic = files.filter((f) => f.file.endsWith(".heic"));
if (heic.length) {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "clubfoot-heic-"));
  try {
    for (const f of heic) {
      const src = path.join(tmp, f.file);
      const jpgName = f.file.replace(/\.heic$/, ".jpg");
      const dst = path.join(tmp, jpgName);
      await writeFile(src, f.data);
      try {
        execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "85", "-Z", "1600", src, "--out", dst], { stdio: "ignore" });
      } catch {
        console.error(`Couldn't convert ${f.file} from HEIC to JPEG. This needs macOS (the built-in 'sips' tool).`);
        process.exit(2);
      }
      f.data = await readFile(dst);
      images.find((i) => i.file === f.file).file = jpgName;
      f.file = jpgName;
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  console.log(`Converted ${heic.length} HEIC photo(s) to JPEG.`);
}

const skippedLine = Object.entries(skipped).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
if (images.length === 0) {
  console.error(`No photos to import from ${records.length ?? 0} record(s). Skipped: ${skippedLine}.`);
  if (skipped.facebook) {
    console.error(`  ${skipped.facebook} record(s) are tagged facebook_import. Before Dec 2026, /train tagged hand-uploaded photos`);
    console.error(`  that way too, so they can't be told apart from real Facebook imports — re-upload those photos on /train.`);
  }
  process.exit(2);
}
const { errors } = validateManifest(manifest);
if (errors.length) {
  console.error("Would produce an invalid manifest:\n  " + errors.slice(0, 20).join("\n  "));
  process.exit(2);
}

await mkdir(setDir, { recursive: true });
for (const f of files) await writeFile(path.join(setDir, f.file), f.data);
await writeFile(path.join(setDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

const byTier = {};
for (const i of images) byTier[trueUrgency(i.label)] = (byTier[trueUrgency(i.label)] ?? 0) + 1;
console.log(`Wrote ${images.length} photos + manifest.json to ${setDir}`);
console.log(`  by true urgency: ${Object.entries(byTier).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
console.log(`  skipped: ${skippedLine}`);
if ((byTier.urgent ?? 0) < 30) {
  console.log(`  note: ${byTier.urgent ?? 0} urgent photos — under ~30, the pass check will likely FAIL on uncertainty alone. That's the honest result, not a bug.`);
}
