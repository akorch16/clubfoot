// Structured skin observations for brace-skin photos (see the spec the
// orthotist reviews). Pure data + validation, no browser or Node APIs, so the
// app, the eval runner and the tests share one definition.
//
// A photo can show several marks, so observations are a list of findings plus
// one infection flag. "unclear" is the honest answer when a photo can't show
// it; "other" covers anything outside the list.

export const SKIN_LOCATIONS = ["heel", "top_of_foot", "side_inner", "side_outer", "toes", "ankle", "other", "unclear"];
export const SKIN_SIGN_TYPES = ["flat_mark", "raised_dome", "broken_skin", "peeling", "other", "unclear"];
export const INFECTION_SIGNS = ["yes", "no", "unclear"];
export const MAX_FINDINGS = 3;

/** Validate an observations object. Returns string[] of problems (empty = valid). */
export function validateObservations(o, at = "observations") {
  const errors = [];
  if (!o || typeof o !== "object" || Array.isArray(o)) return [`${at}: must be an object`];
  if (!Array.isArray(o.findings)) errors.push(`${at}.findings: must be an array (empty if skin is visible but nothing notable)`);
  else {
    if (o.findings.length > MAX_FINDINGS) errors.push(`${at}.findings: at most ${MAX_FINDINGS} findings`);
    o.findings.forEach((f, i) => {
      if (!f || typeof f !== "object") return errors.push(`${at}.findings[${i}]: must be an object`);
      if (!SKIN_LOCATIONS.includes(f.location)) errors.push(`${at}.findings[${i}].location: "${f.location}" must be one of ${SKIN_LOCATIONS.join(", ")}`);
      if (!SKIN_SIGN_TYPES.includes(f.signType)) errors.push(`${at}.findings[${i}].signType: "${f.signType}" must be one of ${SKIN_SIGN_TYPES.join(", ")}`);
    });
  }
  if (!INFECTION_SIGNS.includes(o.infectionSigns)) errors.push(`${at}.infectionSigns: "${o.infectionSigns}" must be one of ${INFECTION_SIGNS.join(", ")}`);
  return errors;
}

/**
 * Read what a model returned in `skin`. Never throws. Returns
 * { present, findings (valid ones only), infectionSigns (valid or null), invalid (count of dropped values) }.
 */
export function readSkin(skin) {
  if (!skin || typeof skin !== "object" || Array.isArray(skin)) return { present: false, findings: [], infectionSigns: null, invalid: 0 };
  let invalid = 0;
  const findings = [];
  for (const f of Array.isArray(skin.findings) ? skin.findings : []) {
    if (f && SKIN_LOCATIONS.includes(f.location) && SKIN_SIGN_TYPES.includes(f.signType)) findings.push({ location: f.location, signType: f.signType });
    else invalid++;
  }
  const infectionSigns = INFECTION_SIGNS.includes(skin.infectionSigns) ? skin.infectionSigns : null;
  if (skin.infectionSigns != null && infectionSigns === null) invalid++;
  return { present: true, findings: findings.slice(0, MAX_FINDINGS), infectionSigns, invalid };
}
