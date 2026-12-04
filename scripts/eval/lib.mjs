// Pure helpers for the private golden-set eval runner (no network, no fs
// writes) so they can be unit tested. See scripts/eval/README.md.
import { conditionMap } from "../../src/data/conditions.js";

export const SPLITS = ["eval", "fewshot"];
export const SOURCES = ["own", "parent_consented", "permission_granted"];
export const MEDIA_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

// Anthropic caps a base64 image at 5MB; base64 is 4/3 the raw size.
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

export const MODEL_ALIASES = {
  haiku: "claude-haiku-4-5",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-8",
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

export function formatSummary({ setName, promptVersion, runAt, threshold, perModel }) {
  const lines = [
    `# Scan eval — ${setName}`,
    "",
    `Run: ${runAt} · Prompt ${promptVersion} · Threshold: missed-urgent upper 95% bound ≤ ${pct(threshold.urgentFNRUpper95Max)} (set ${threshold.decidedOn})`,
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
  for (const [model, { metrics: m }] of Object.entries(perModel)) {
    lines.push("", `## ${model}`, "", "Accuracy by true condition:", "");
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
