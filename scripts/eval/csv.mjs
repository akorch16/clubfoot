// CSV labeling sheet -> golden-set manifest entries. Pure functions (no fs, no
// network) so they're unit tested. See scripts/eval/README.md.
import { conditionMap } from "../../src/data/conditions.js";
import { validateObservations } from "../../src/data/skinObservations.js";
import { URGENCIES } from "./lib.mjs";

/** Minimal RFC-4180 parser: quoted fields, escaped quotes, CRLF, BOM, blank lines. Returns objects keyed by header. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

const TRUE = new Set(["yes", "true", "1", "y"]);
const FALSE = new Set(["", "no", "false", "0", "n"]);

/**
 * Turn parsed CSV rows into manifest image entries (without `file`; the caller
 * copies the photo and sets it). Returns { images, problems }; any problem means
 * nothing should be written.
 *
 * Columns: photo_file, location_1, signType_1, location_2, signType_2,
 *          infectionSigns, correct_condition, correct_urgency, holdout,
 *          consent, labeled_by, notes
 */
export function rowsToImages(rows, { startIndex, source, defaultConsent = "", defaultLabeler = "" }) {
  const images = [];
  const problems = [];
  let n = startIndex;
  rows.forEach((r, idx) => {
    const at = `row ${idx + 2}${r.photo_file ? ` (${r.photo_file})` : ""}`;
    if (!r.photo_file) return problems.push(`${at}: photo_file is required`);

    const findings = [];
    for (const k of ["1", "2", "3"]) {
      const loc = r[`location_${k}`] ?? "", sign = r[`signType_${k}`] ?? "";
      if (!loc && !sign) continue;
      if (!loc || !sign) problems.push(`${at}: location_${k} and signType_${k} must both be filled or both empty`);
      else findings.push({ location: loc, signType: sign });
    }
    const observations = { findings, infectionSigns: r.infectionSigns };
    problems.push(...validateObservations(observations, `${at} observations`));

    if (!conditionMap[r.correct_condition]) problems.push(`${at}: correct_condition "${r.correct_condition}" is not a condition id`);
    if (r.correct_urgency && !URGENCIES.includes(r.correct_urgency)) problems.push(`${at}: correct_urgency "${r.correct_urgency}" must be one of ${URGENCIES.join(", ")}`);

    const hv = (r.holdout ?? "").toLowerCase();
    if (!TRUE.has(hv) && !FALSE.has(hv)) problems.push(`${at}: holdout "${r.holdout}" must be yes or no`);

    const consent = r.consent || defaultConsent;
    if (!consent) problems.push(`${at}: consent is required (who agreed, when, under what permission)`);
    const labeler = r.labeled_by || defaultLabeler;
    if (!labeler) problems.push(`${at}: labeled_by is required`);

    images.push({
      id: `g${String(n++).padStart(4, "0")}`,
      srcFile: r.photo_file,
      label: r.correct_condition,
      ...(r.correct_urgency && { urgency: r.correct_urgency }),
      observations,
      split: "eval",
      ...(TRUE.has(hv) && { holdout: true }),
      source,
      consent,
      labeler,
      notes: r.notes ?? "",
    });
  });
  const seen = new Set();
  for (const im of images) {
    if (seen.has(im.srcFile)) problems.push(`${im.srcFile}: listed twice in the sheet`);
    seen.add(im.srcFile);
  }
  return { images, problems };
}

/** Next free gNNNN index given existing manifest images. */
export function nextIndex(existingImages = []) {
  let max = 0;
  for (const im of existingImages) {
    const m = /^g(\d+)$/.exec(im.id ?? "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}
