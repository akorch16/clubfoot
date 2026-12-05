// Run: npm test
// Content integrity checks. These guard silent failures: a [[n]] marker that
// points at nothing renders a dead superscript, and a phantom product id just
// disappears (the .filter(Boolean) hides it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { phases } from "./phases.js";
import { products } from "./products.js";
import { doctors } from "./doctors.js";
import { conditions } from "./conditions.js";

// Known gaps found when these tests were first written (2026-12-05). They are
// listed so NEW instances fail CI; each should be fixed and removed here.
// Content fixes need a fact-check pass (see the clubfoot-fact-check skill).
const KNOWN_UNCITED_SOURCES = { casting: [2, 3], "boots-and-bar": [2, 3] }; // listed on the page, back no claim
const KNOWN_DOCTORS_WITHOUT_LOCATION = [51]; // Harold Van Bosse, MD (MO): no city, no coordinates
const KNOWN_CONDITIONS_WITHOUT_ACTION_TEXT = ["other_unlabeled"]; // Scan could return it; the result shows a blank advice line

const CITE_RE = /\[\[(\d+(?:\s*,\s*\d+)*)\]\]/g;
const markerIds = (text) => [...text.matchAll(CITE_RE)].flatMap((m) => m[1].split(",").map((n) => Number(n.trim())));

// Every string value anywhere inside an object, with a path for error messages.
function* strings(value, path = "") {
  if (typeof value === "string") yield [path, value];
  else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) yield* strings(value[i], `${path}[${i}]`);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) yield* strings(v, path ? `${path}.${k}` : k);
}

function checkSources(sources, where) {
  assert.ok(Array.isArray(sources) && sources.length > 0, `${where}: no sources array`);
  const ids = new Set();
  for (const s of sources) {
    assert.ok(Number.isInteger(s.id) && s.id > 0, `${where}: source id must be a positive integer (${JSON.stringify(s.id)})`);
    assert.ok(!ids.has(s.id), `${where}: duplicate source id ${s.id}`);
    ids.add(s.id);
    assert.ok(typeof s.label === "string" && s.label.length > 10, `${where}: source ${s.id} needs a real label`);
    assert.match(s.url ?? "", /^https:\/\/\S+$/, `${where}: source ${s.id} needs an https url`);
  }
  return ids;
}

// --- citations ---

test("every [[n]] in phases.js resolves to that phase's source list", () => {
  for (const phase of phases) {
    const ids = checkSources(phase.sources, `phase ${phase.id}`);
    for (const [path, text] of strings({ ...phase, sources: undefined })) {
      for (const n of markerIds(text)) {
        assert.ok(ids.has(n), `phase ${phase.id} ${path}: cites [[${n}]] but sources only has ${[...ids].join(", ")}`);
      }
    }
  }
});

test("every source in phases.js is cited somewhere in its phase", () => {
  for (const phase of phases) {
    const used = new Set();
    for (const [, text] of strings({ ...phase, sources: undefined })) for (const n of markerIds(text)) used.add(n);
    const known = KNOWN_UNCITED_SOURCES[phase.id] ?? [];
    for (const s of phase.sources) {
      if (used.has(s.id)) assert.ok(!known.includes(s.id), `phase ${phase.id}: source ${s.id} is now cited — remove it from KNOWN_UNCITED_SOURCES`);
      else assert.ok(known.includes(s.id), `phase ${phase.id}: source ${s.id} is listed but never cited`);
    }
  }
});

test("every [[n]] on the Ponseti Method page resolves to its local source list", () => {
  const file = readFileSync(new URL("../pages/PonsetiMethod.jsx", import.meta.url), "utf8");
  const block = /const sources = \[([\s\S]*?)\n\];/.exec(file);
  assert.ok(block, "couldn't find `const sources = [...]` in PonsetiMethod.jsx");
  const ids = new Set([...block[1].matchAll(/\{\s*id:\s*(\d+)/g)].map((m) => Number(m[1])));
  assert.ok(ids.size > 0);
  for (const s of block[1].matchAll(/url:\s*"([^"]+)"/g)) assert.match(s[1], /^https:\/\//);
  const cited = markerIds(file.replace(block[0], ""));
  assert.ok(cited.length > 0, "no citations found on the Method page");
  for (const n of cited) assert.ok(ids.has(n), `PonsetiMethod.jsx cites [[${n}]] but sources only has ${[...ids].join(", ")}`);
});

// --- product references ---

test("product ids are unique", () => {
  const seen = new Set();
  for (const p of products) {
    assert.ok(!seen.has(p.id), `duplicate product id ${p.id}`);
    seen.add(p.id);
  }
});

test("relatedProducts and featuredProductIds reference products that exist", () => {
  const ids = new Set(products.map((p) => p.id));
  const check = (list, where) => { for (const id of list ?? []) assert.ok(ids.has(id), `${where}: phantom product id ${id}`); };
  for (const phase of phases) {
    check(phase.featuredProductIds, `phase ${phase.id} featuredProductIds`);
    for (const group of ["tips", "keyPoints", "problemCasts", "scenarios"]) {
      for (const item of phase[group] ?? []) check(item.relatedProducts, `phase ${phase.id} ${group}`);
    }
  }
});

// --- doctor directory ---

test("doctor directory: required fields, unique ids, valid coordinates", () => {
  assert.ok(doctors.length >= 300, `expected 300+ doctors, found ${doctors.length}`);
  const seen = new Set();
  for (const d of doctors) {
    const who = `doctor ${d.id} (${d.name})`;
    assert.ok(Number.isInteger(d.id) && !seen.has(d.id), `${who}: id must be a unique integer`);
    seen.add(d.id);
    assert.ok(typeof d.name === "string" && d.name.trim().length > 3, `${who}: name`);
    assert.equal(typeof d.ponseti, "boolean", `${who}: ponseti flag`);
    if (d.email) assert.match(d.email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, `${who}: email`);
    const located = typeof d.city === "string" && d.city.trim() && Number.isFinite(d.lat) && Number.isFinite(d.lng);
    if (KNOWN_DOCTORS_WITHOUT_LOCATION.includes(d.id)) { assert.ok(!located, `${who}: now has a location — remove it from KNOWN_DOCTORS_WITHOUT_LOCATION`); continue; }
    assert.ok(located, `${who}: needs a city and numeric lat/lng to appear in location search`);
    assert.ok(d.lat >= -90 && d.lat <= 90, `${who}: latitude out of range`);
    assert.ok(d.lng >= -180 && d.lng <= 180, `${who}: longitude out of range`);
  }
});

// --- Scan conditions ---

test("condition ids are unique and every condition has the fields Scan renders", () => {
  const ids = new Set();
  for (const c of conditions) {
    assert.ok(!ids.has(c.id), `duplicate condition id ${c.id}`);
    ids.add(c.id);
    for (const f of ["domain", "label", "urgency", "description"]) assert.ok(c[f], `${c.id}: missing ${f}`);
    if (KNOWN_CONDITIONS_WITHOUT_ACTION_TEXT.includes(c.id)) assert.ok(!c.actionText, `${c.id}: now has actionText — remove it from KNOWN_CONDITIONS_WITHOUT_ACTION_TEXT`);
    else assert.ok(c.actionText, `${c.id}: missing actionText (Scan shows it as the parent's advice)`);
    assert.ok(["urgent", "monitor", "normal", "meta"].includes(c.urgency), `${c.id}: bad urgency ${c.urgency}`);
  }
  assert.ok(ids.has("image_unclear"), "image_unclear is the retake/fallback condition and must exist");
});
