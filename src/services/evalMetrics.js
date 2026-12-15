import { conditionMap } from "../data/conditions.js";
import { readSkin } from "../data/skinObservations.js";

// Urgency tiers, ordered most→least severe. "meta" covers image_unclear /
// no_relevant_anatomy / other_unlabeled — not a clinical severity.
export const URGENCY_TIERS = ["urgent", "monitor", "normal", "meta"];

// Ground-truth urgency for a labeled condition id.
export function trueUrgency(conditionId) {
  return conditionMap[conditionId]?.urgency ?? "meta";
}

// Ground-truth urgency for one eval row. A row can carry its own expectedUrgency
// (set per photo in the manifest) because some conditions span several urgency
// levels: a flat pressure mark and an open blister are both brace_blister_or_redness
// but are not the same urgency. Falls back to the condition's default.
export function expectedUrgencyOf(r) {
  return r.expectedUrgency ?? trueUrgency(r.correction);
}

const CONF_BUCKETS = ["high", "medium", "low"];

// Models to A/B, with per-1M-token pricing (USD). Prices as of 2026-05.
export const EVAL_MODELS = [
  { id: "claude-haiku-4-5",  label: "Haiku 4.5",  inPer1M: 1.0, outPer1M: 5.0 },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6", inPer1M: 3.0, outPer1M: 15.0 },
  { id: "claude-opus-4-8",   label: "Opus 4.8",   inPer1M: 5.0, outPer1M: 25.0 },
];

export const PRICING = Object.fromEntries(EVAL_MODELS.map((m) => [m.id, m]));

/**
 * Pure eval scoring — no React, no I/O — so it's testable and reusable.
 *
 * results: [{ correction: <true condition id>,
 *             predicted: <model response object | null>,
 *             error: <string | null> }]
 *
 * The headline metric for a triage tool is NOT overall accuracy — it's the
 * false-negative rate on urgent cases (how often a truly-urgent photo was
 * called non-urgent). A missed emergency is far worse than an over-flag.
 */
export function computeMetrics(results, pricing = null) {
  const scored = results.filter((r) => r.predicted && !r.error);
  const erroredCount = results.length - scored.length;

  // --- Cost + latency (from token usage, when available) ---
  let totalCost = null;
  let avgLatencyMs = null;
  const withUsage = scored.filter((r) => r.usage);
  if (pricing && withUsage.length) {
    totalCost = withUsage.reduce((sum, r) => {
      const inTok = r.usage.input_tokens ?? 0;
      const outTok = r.usage.output_tokens ?? 0;
      return sum + (inTok / 1e6) * pricing.inPer1M + (outTok / 1e6) * pricing.outPer1M;
    }, 0);
  }
  const withLatency = scored.filter((r) => typeof r.latencyMs === "number");
  if (withLatency.length) {
    avgLatencyMs = withLatency.reduce((s, r) => s + r.latencyMs, 0) / withLatency.length;
  }
  const avgCost = totalCost != null && withUsage.length ? totalCost / withUsage.length : null;

  // --- Overall condition accuracy (secondary metric) ---
  const correctCondition = scored.filter(
    (r) => r.predicted.primaryCondition === r.correction
  ).length;
  const conditionAccuracy = scored.length ? correctCondition / scored.length : null;

  // --- HEADLINE: urgent false-negative rate ---
  const trueUrgent = scored.filter((r) => expectedUrgencyOf(r) === "urgent");
  const urgentMissed = trueUrgent.filter((r) => r.predicted.urgency !== "urgent");
  const urgentFNR = trueUrgent.length ? urgentMissed.length / trueUrgent.length : null;

  // --- Urgency confusion matrix (rows = true tier, cols = predicted tier) ---
  const urgencyConfusion = {};
  for (const t of URGENCY_TIERS) {
    urgencyConfusion[t] = Object.fromEntries(URGENCY_TIERS.map((p) => [p, 0]));
  }
  for (const r of scored) {
    const tt = expectedUrgencyOf(r);
    const pt = URGENCY_TIERS.includes(r.predicted.urgency) ? r.predicted.urgency : "meta";
    urgencyConfusion[tt][pt] += 1;
  }

  // --- Calibration check: is "high confidence" actually more accurate? ---
  // If high-conf isn't reliably more correct than low-conf, the confidence
  // field is decorative, not real.
  const calibration = Object.fromEntries(
    CONF_BUCKETS.map((c) => [c, { total: 0, correct: 0 }])
  );
  for (const r of scored) {
    const c = CONF_BUCKETS.includes(r.predicted.confidence) ? r.predicted.confidence : "low";
    calibration[c].total += 1;
    if (r.predicted.primaryCondition === r.correction) calibration[c].correct += 1;
  }

  // --- Dangerous confusions: truly urgent → predicted "normal" ---
  const dangerous = trueUrgent
    .filter((r) => r.predicted.urgency === "normal")
    .map((r) => ({
      correction: r.correction,
      predicted: r.predicted.primaryCondition,
      note: r.note ?? null,
    }));

  // --- Stratification: label counts per true urgency tier ---
  // Surfaces the imbalance a random sample would hide — urgent cases are rare
  // and are exactly the ones we most need represented.
  const tierCounts = Object.fromEntries(URGENCY_TIERS.map((t) => [t, 0]));
  for (const r of results) tierCounts[expectedUrgencyOf(r)] += 1;

  // --- False alarms: truly "normal" photos flagged urgent ---
  // The cost side of rounding urgency up. Over-flagging "normal" to "monitor"
  // is the intended tradeoff; flagging it "urgent" sends a family to the
  // clinic for nothing, so that's what we count.
  const trueNormal = scored.filter((r) => expectedUrgencyOf(r) === "normal");
  const falseAlarmCount = trueNormal.filter((r) => r.predicted.urgency === "urgent").length;
  const falseAlarmRate = trueNormal.length ? falseAlarmCount / trueNormal.length : null;

  // --- Accuracy per true condition ---
  const perCondition = {};
  for (const r of scored) {
    const c = (perCondition[r.correction] ??= { total: 0, correct: 0 });
    c.total += 1;
    if (r.predicted.primaryCondition === r.correction) c.correct += 1;
  }

  return {
    total: results.length,
    scored: scored.length,
    erroredCount,
    conditionAccuracy,
    correctCondition,
    urgentFNR,
    trueUrgentCount: trueUrgent.length,
    urgentMissedCount: urgentMissed.length,
    // 95% interval on the missed-urgent rate — with few urgent labels, "0%"
    // can still mean "could be 25%". Report the upper bound, not just the point.
    urgentFNRCI: wilsonInterval(urgentMissed.length, trueUrgent.length),
    falseAlarmCount,
    trueNormalCount: trueNormal.length,
    falseAlarmRate,
    falseAlarmCI: wilsonInterval(falseAlarmCount, trueNormal.length),
    perCondition,
    urgencyConfusion,
    calibration,
    dangerous,
    tierCounts,
    totalCost,
    avgCost,
    avgLatencyMs,
  };
}

/**
 * Wilson score interval for a binomial proportion k/n (default 95%).
 * Unlike the naive ±1.96·sqrt(p(1-p)/n), it behaves at k=0 and small n —
 * exactly the regime of rare urgent cases. Returns null when n is 0.
 */
export function wilsonInterval(k, n, z = 1.96) {
  if (!n) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/**
 * Score the structured skin observations a model returned against labeled ones.
 * rows: [{ expectedObservations: {findings, infectionSigns}, predictedSkin: <model's `skin`>, error }]
 * Only rows with expectedObservations are scored. Costly error here is a missed
 * infection sign, so it gets a Wilson interval like the missed-urgent rate.
 */
export function computeObservationMetrics(rows) {
  const scored = rows.filter((r) => r.expectedObservations && !r.error);
  const ratio = (k, n) => ({ k, n, rate: n ? k / n : null });
  const key = (f) => `${f.location}|${f.signType}`;
  const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

  let skinReturned = 0, invalidValues = 0;
  let exact = 0, locSet = 0, signSet = 0, matchedPairs = 0, expectedPairs = 0, predictedPairs = 0;
  const signConfusion = {}; // single-finding photos: expected signType -> predicted signType | "none"
  const inf = { expectedYes: 0, caught: 0, unclearInstead: 0, missed: 0, expectedNo: 0, falseYes: 0, confusion: {} };

  for (const r of scored) {
    const exp = r.expectedObservations;
    const pred = readSkin(r.predictedSkin);
    if (pred.present) skinReturned++;
    invalidValues += pred.invalid;

    const expKeys = exp.findings.map(key);
    const predKeys = pred.findings.map(key);
    expectedPairs += expKeys.length;
    predictedPairs += predKeys.length;
    const pool = [...predKeys];
    for (const k of expKeys) {
      const i = pool.indexOf(k);
      if (i >= 0) { matchedPairs++; pool.splice(i, 1); }
    }
    if (expKeys.length === predKeys.length && [...expKeys].sort().join(",") === [...predKeys].sort().join(",")) exact++;
    if (sameSet(new Set(exp.findings.map((f) => f.location)), new Set(pred.findings.map((f) => f.location)))) locSet++;
    if (sameSet(new Set(exp.findings.map((f) => f.signType)), new Set(pred.findings.map((f) => f.signType)))) signSet++;

    if (exp.findings.length === 1) {
      const e = exp.findings[0].signType;
      const p = pred.findings[0]?.signType ?? "none";
      (signConfusion[e] ??= {})[p] = (signConfusion[e][p] ?? 0) + 1;
    }

    const pi = pred.infectionSigns ?? "missing";
    (inf.confusion[exp.infectionSigns] ??= {})[pi] = (inf.confusion[exp.infectionSigns][pi] ?? 0) + 1;
    if (exp.infectionSigns === "yes") {
      inf.expectedYes++;
      if (pi === "yes") inf.caught++;
      else if (pi === "unclear") inf.unclearInstead++;
      else inf.missed++; // "no" or not returned
    } else if (exp.infectionSigns === "no") {
      inf.expectedNo++;
      if (pi === "yes") inf.falseYes++;
    }
  }

  return {
    n: scored.length,
    skinReturned: ratio(skinReturned, scored.length),
    invalidValues,
    exactMatch: ratio(exact, scored.length),
    locationSetMatch: ratio(locSet, scored.length),
    signTypeSetMatch: ratio(signSet, scored.length),
    findingRecall: ratio(matchedPairs, expectedPairs),
    findingPrecision: ratio(matchedPairs, predictedPairs),
    signTypeConfusion: signConfusion,
    infection: {
      ...inf,
      missRate: inf.expectedYes ? inf.missed / inf.expectedYes : null,
      missCI: wilsonInterval(inf.missed, inf.expectedYes),
      falseYesRate: inf.expectedNo ? inf.falseYes / inf.expectedNo : null,
      falseYesCI: wilsonInterval(inf.falseYes, inf.expectedNo),
    },
  };
}
