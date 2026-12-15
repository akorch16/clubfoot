// Pure helpers for the private golden-set eval runner (no network, no fs
// writes) so they can be unit tested. See scripts/eval/README.md.
import path from "node:path";
import { conditionMap } from "../../src/data/conditions.js";
import { validateObservations } from "../../src/data/skinObservations.js";

export const SPLITS = ["eval", "fewshot"];
export const URGENCIES = ["urgent", "monitor", "normal", "meta"];
export const SOURCES = ["own", "parent_consented", "permission_granted"];
export const MEDIA_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

// Anthropic caps a base64 image at 5MB; base64 is 4/3 the raw size.
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

export const MODEL_ALIASES = {
  haiku: "claude-haiku-4-5",
  sonnet: "claude-sonnet-4-6", // Scan's production model (MODEL in scanPrompt.js)
  opus: "claude-opus-4-8",
  // Claude 5 family — eval only; not allowed by the Worker until a result
  // justifies switching production. No pricing entry yet, so $/scan shows "—".
  haiku5: "claude-haiku-5-5",
  sonnet5: "claude-sonnet-5-5",
  opus5: "claude-opus-5-5",
  fable: "claude-fable-5-2",
};

/**
 * Validate a golden-set manifest. Returns { errors: string[] }.
 * Every image must say where it came from and record consent — the set is
 * health photos of infants, so provenance is not optional metadata.
 */
export function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== "object") return { errors: ["manifest must be a JSON object"] };
  if (typeof m.name !== "string" || !m.name) errors.push("name: required string");

  const t = m.threshold;
  if (!t || typeof t.urgentFNRUpper95Max !== "number" || t.urgentFNRUpper95Max <= 0 || t.urgentFNRUpper95Max >= 1) {
    errors.push("threshold.urgentFNRUpper95Max: required number between 0 and 1 (decide it BEFORE the first run)");
  }
  if (t && (typeof t.decidedOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t.decidedOn))) {
    errors.push("threshold.decidedOn: required YYYY-MM-DD (when the threshold was set)");
  }

  if (!Array.isArray(m.images) || m.images.length === 0) {
    errors.push("images: required non-empty array");
    return { errors };
  }

  const ids = new Set();
  const files = new Set();
  m.images.forEach((img, i) => {
    const at = `images[${i}]${img?.id ? ` (${img.id})` : ""}`;
    if (!img || typeof img !== "object") return errors.push(`${at}: must be an object`);
    if (typeof img.id !== "string" || !img.id) errors.push(`${at}.id: required string`);
    else if (ids.has(img.id)) errors.push(`${at}.id: duplicate`);
    else ids.add(img.id);

    if (typeof img.file !== "string" || !img.file) errors.push(`${at}.file: required string`);
    else {
      if (img.file.startsWith("/") || img.file.split(/[\\/]/).includes("..")) {
        errors.push(`${at}.file: must be a relative path inside the set folder`);
      }
      const ext = img.file.slice(img.file.lastIndexOf(".")).toLowerCase();
      if (!MEDIA_TYPES[ext]) errors.push(`${at}.file: unsupported type ${ext} (use jpg/png/webp/gif)`);
      if (files.has(img.file)) errors.push(`${at}.file: same file listed twice`);
      files.add(img.file);
    }

    if (!conditionMap[img.label]) errors.push(`${at}.label: "${img.label}" is not a condition id in src/data/conditions.js`);
    if (!SPLITS.includes(img.split)) errors.push(`${at}.split: must be one of ${SPLITS.join(", ")}`);
    if (!SOURCES.includes(img.source)) errors.push(`${at}.source: must be one of ${SOURCES.join(", ")}`);
    if (typeof img.consent !== "string" || !img.consent.trim()) {
      errors.push(`${at}.consent: required — who agreed, when, under which form/permission`);
    }
    if (typeof img.labeler !== "string" || !img.labeler.trim()) errors.push(`${at}.labeler: required`);

    // Optional per-photo ground truth. `urgency` overrides the condition's default
    // (a flat mark and an open blister are the same condition but not the same urgency).
    if (img.urgency !== undefined && !URGENCIES.includes(img.urgency)) errors.push(`${at}.urgency: must be one of ${URGENCIES.join(", ")}`);
    if (img.observations !== undefined) errors.push(...validateObservations(img.observations, `${at}.observations`));
    if (img.holdout !== undefined && typeof img.holdout !== "boolean") errors.push(`${at}.holdout: must be true or false`);
    if (img.holdout === true && img.split !== "eval") errors.push(`${at}.holdout: only "eval" images can be held out`);
  });
  return { errors };
}

export function resolveModels(arg) {
  const list = (arg || "sonnet").split(",").map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const m of list) {
    const id = MODEL_ALIASES[m] ?? m;
    if (!Object.values(MODEL_ALIASES).includes(id)) throw new Error(`Unknown model "${m}". Use: ${Object.keys(MODEL_ALIASES).join(", ")}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Pre-registered pass/fail: the UPPER 95% bound on missed-urgent rate must be
 * at or under the threshold. Using the bound (not the point estimate) means a
 * small set can't pass by luck — 0 misses out of 5 urgent photos fails a 15%
 * threshold, because the true rate could plausibly be ~43%.
 */
export function checkThreshold(metrics, threshold) {
  const max = threshold.urgentFNRUpper95Max;
  if (!metrics.trueUrgentCount) {
    return { pass: false, reason: "no urgent-labeled images were scored — can't measure missed-urgent rate" };
  }
  const upper = metrics.urgentFNRCI.high;
  return upper <= max
    ? { pass: true, reason: `upper 95% bound ${pct(upper)} ≤ ${pct(max)}` }
    : { pass: false, reason: `upper 95% bound ${pct(upper)} > ${pct(max)}` };
}

export const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);

export function formatSummary({ setName, promptVersion, runAt, threshold, perModel, subset }) {
  const lines = [
    `# Scan eval — ${setName}`,
    "",
    `Run: ${runAt} · Prompt ${promptVersion}${subset ? ` · Subset: ${subset}` : ""} · Threshold: missed-urgent upper 95% bound ≤ ${pct(threshold.urgentFNRUpper95Max)} (set ${threshold.decidedOn})`,
    "",
    "| Model | Missed urgent | 95% CI | False alarms (normal→urgent) | Condition acc. | Errors | $/scan | Result |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const [model, { metrics: m, verdict }] of Object.entries(perModel)) {
    const ci = m.urgentFNRCI ? `${pct(m.urgentFNRCI.low)}–${pct(m.urgentFNRCI.high)}` : "—";
    lines.push(
      `| ${model} | ${m.urgentMissedCount}/${m.trueUrgentCount} (${pct(m.urgentFNR)}) | ${ci} | ` +
        `${m.falseAlarmCount}/${m.trueNormalCount} (${pct(m.falseAlarmRate)}) | ` +
        `${m.correctCondition}/${m.scored} (${pct(m.conditionAccuracy)}) | ${m.erroredCount} | ` +
        `${m.avgCost == null ? "—" : `$${m.avgCost.toFixed(4)}`} | ${verdict.pass ? "PASS" : "FAIL"} — ${verdict.reason} |`
    );
  }
  for (const [model, { metrics: m, contract, observation: o }] of Object.entries(perModel)) {
    lines.push("", `## ${model}`);
    if (o?.n) {
      const f = (x) => `${x.k}/${x.n}`;
      const i = o.infection;
      lines.push(
        "",
        `Skin observations (${o.n} labeled photos): returned ${f(o.skinReturned)} · location set ${f(o.locationSetMatch)} · sign-type set ${f(o.signTypeSetMatch)} · exact ${f(o.exactMatch)} · finding recall ${f(o.findingRecall)}, precision ${f(o.findingPrecision)}.`,
        `Infection signs: missed ${i.missed}/${i.expectedYes}${i.missCI ? ` (95% CI ${pct(i.missCI.low)}–${pct(i.missCI.high)})` : ""}, called "unclear" ${i.unclearInstead}, false "yes" ${i.falseYes}/${i.expectedNo}.`
      );
    }
    if (contract?.total) lines.push("", `Output contract: ${contract.total} flagged or repaired (${Object.entries(contract.byRule).map(([k, v]) => `${k} ${v}`).join(", ")}). Scores use the repaired output; raw predictions are in the .json.`);
    lines.push("", "Accuracy by true condition:", "");
    for (const [cond, c] of Object.entries(m.perCondition).sort()) {
      lines.push(`- ${cond}: ${c.correct}/${c.total}`);
    }
    if (m.dangerous.length) {
      lines.push("", "**Urgent photos called NORMAL:**", "");
      for (const d of m.dangerous) lines.push(`- ${d.note}: true ${d.correction}, predicted ${d.predicted}`);
    }
  }
  return lines.join("\n") + "\n";
}

// --- Import from the /train page's "Export" JSON -----------------------------

// heic/heif are written as-is and must be converted to JPEG by the caller
// (import-train.mjs uses macOS `sips`) — the API rejects them.
const EXT_FOR_MEDIA = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/heif": "heic" };

/**
 * Turn /train export records into golden-set entries. Pure: returns the
 * manifest images plus decoded file buffers, and counts of what was skipped.
 *
 * Facebook-imported records are ALWAYS skipped: they're other families'
 * photos, posted to a group, with no consent for this use.
 */
export function convertTrainExport(records, { source, consent, labeler, startIndex = 1, includeFacebookTagged = false, relabel = {}, since = null, until = null }) {
  // includeFacebookTagged: before Dec 2026 /train tagged hand uploads as
  // facebook_import too. Explicit opt-in only — the person importing vouches
  // for where these photos came from (use since/until to pick the batch).
  const skipped = { outsideWindow: 0, noLabel: 0, noImage: 0, facebook: 0, duplicate: 0, badLabel: 0, badImage: 0 };
  const seen = new Set();
  const images = [];
  const files = [];
  let n = startIndex;
  for (const r of Array.isArray(records) ? records : []) {
    const ts = r.timestamp ? Date.parse(r.timestamp) : NaN;
    if ((since && !(ts >= since)) || (until && !(ts < until))) { skipped.outsideWindow++; continue; }
    if ((r.source ?? "user_capture") === "facebook_import" && !includeFacebookTagged) { skipped.facebook++; continue; }
    const label = relabel[r.correction] ?? r.correction;
    if (!label) { skipped.noLabel++; continue; }
    if (!conditionMap[label]) { skipped.badLabel++; continue; }
    if (!r.imageData) { skipped.noImage++; continue; }
    const key = r.imageHash ?? r.imageData.slice(0, 200);
    if (seen.has(key)) { skipped.duplicate++; continue; }
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(r.imageData);
    if (!m || !EXT_FOR_MEDIA[m[1]]) { skipped.badImage++; continue; }
    seen.add(key);
    const id = `g${String(n++).padStart(4, "0")}`;
    const file = `${id}.${EXT_FOR_MEDIA[m[1]]}`;
    images.push({
      id,
      file,
      label,
      split: "eval",
      source,
      consent,
      labeler: r.trustedContributor || labeler,
      notes: (label !== r.correction ? `[relabeled from ${r.correction}] ` : "") + (r.correctionNote ?? ""),
      importedFrom: r.id ?? null,
    });
    files.push({ file, data: Buffer.from(m[2], "base64") });
  }
  return { images, files, skipped };
}

// True if `dir` is inside the repo and git would NOT ignore it.
export function isCommittableInRepo(dir, repoRoot, isIgnored) {
  const rel = path.relative(repoRoot, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !isIgnored(dir);
}

export { maxTokensFor } from "../../src/services/scanPrompt.js";
