// The likelihood model.
//
// WHAT IT IS
// For each candidate disorder D the engine asks one question of every entered
// marker: how much more probable is this value if the patient has D than if
// the patient has no disorder on this marker's axis? That ratio is the marker's
// likelihood ratio (LR). The logs of the LRs add up to the disorder's weight of
// evidence, and disorders are ranked by it.
//
//   LR(x) = s · g(x) / f(x)  +  (1 − s)
//
//   f(x)  how a value is distributed in people WITHOUT the disorder: the
//         reference interval, with heavy tails, plus a small floor for values
//         that are abnormal for some other reason (specificity).
//   g(x)  how a value is distributed when the disorder expresses on this
//         marker: beyond the reference limit, typically several-fold.
//   s     how often the disorder expresses on this marker (sensitivity).
//
// Three properties follow from the form, none of them hand-tuned:
//   • A marker that was not measured contributes nothing (LR = 1). A disorder
//     is no longer rewarded for having few markers that all happen to be
//     entered — the defect behind six known-wrong textbook rankings.
//   • A marker that was measured and is normal counts AGAINST the disorder, by
//     an amount set by its sensitivity: (1 − s) at the limit.
//   • An abnormal value a disorder does not explain is not held against it
//     directly; it is credited to the disorders that do explain it, which is
//     what makes succinylacetone decide tyrosinaemia type I and orotic acid
//     separate OTC from the proximal urea-cycle defects.
//
// WHAT IS SOURCED AND WHAT IS ASSUMED — read this before trusting a number.
// The STRUCTURE is standard: naive-Bayes combination of likelihood ratios
// (METHOD_REFS.lrProduct — Jaeschke 1994, PMID 8309035; likelihood-based
// post-analytical interpretation after Marquardt 2012, PMID 22766634).
// The PARAMETERS are not published values. No source gives a likelihood ratio
// for each of this tool's 400-odd marker–disorder pairs, and none is invented
// here. Every parameter below is a stated modelling assumption, exported in
// LIKELIHOOD_ASSUMPTIONS so the UI and the report can show it as such:
//   – sensitivity comes from the marker's weight tier in the knowledge base;
//   – specificity comes from the analyte's class (pathognomonic … non-specific);
//   – the disease distribution is a generic shape, not disorder-specific;
//   – the reference distribution is derived from the reference interval, so it
//     is exactly as well sourced as that interval is.
// What makes the result defensible is therefore not the parameters but the
// measurement: scripts/validate-engine.mjs reports how often the leader is the
// confirmed diagnosis on published cases. Trust that figure, not the LR.
//
// A marker can replace an assumed parameter with a sourced one by carrying
// `sens:{value,ref}` or `spec:{value,ref}`; markerEvidence() prefers those.
//
// MILD vs GROSS. The generic disease shape says "typically ~4× the limit, and
// more extreme is never less disease-like". That cannot tell a disorder whose
// published values are only mildly abnormal from one whose values are gross —
// MAT I/III deficiency (tHcy mildly raised) from CBS deficiency (tHcy usually
// > 100 µmol/L). A marker may therefore carry a sourced magnitude:
//   magnitude:{ typical, upper?, ref:[…], quote }   (in the analyte's units)
//   typical  the value the source describes as usual for the disorder;
//   upper    a value the source says the disorder seldom exceeds. With it,
//            values beyond 'upper' count as LESS like this disorder (no plateau).
// Only a source may set these; without one the generic shape applies.

import { ANALYTE_DIST, DEFAULT_DIST } from "./analytes.js";

export const LIKELIHOOD_ASSUMPTIONS = {
  sensitivityByWeight: { 3: 0.95, 2: 0.80, 1: 0.50,
    basis: "assumed — the knowledge base's weight tier read as how consistently the disorder shows the marker" },
  // Probability that a person WITHOUT the disorder has a grossly abnormal value
  // for another reason (secondary elevation, diet, drugs, artefact).
  specificityFloor: { pathognomonic: 0.001, specific: 0.005, ordinary: 0.02, nonspecific: 0.08,
    basis: "assumed — from the analyte's specificity class (ANALYTE_DIST hSig/lSig), itself hand-set" },
  referenceTailDf: 5,          // Student-t tails on the log reference distribution
  floorSpanLog: Math.log(1000) * 2,   // the 'abnormal for another reason' floor is spread over ±1000-fold
  disease: {
    high: { typicalFold: 4, sdLog: 1.0 },   // values typically ~4× the upper limit, plateau above
    low:  { typicalFold: 3, sdLog: 0.8 },   // values typically ~1/3 of the lower limit, plateau below
    plateauLog: Math.log(1000),
    basis: "assumed — one generic shape for every marker; not fitted to any disorder" },
  basis: "Structure: naive-Bayes product of likelihood ratios. Parameters: stated assumptions, not published values.",
};

const A = LIKELIHOOD_ASSUMPTIONS;
const T975_DF5 = 2.5706;   // 97.5th percentile of Student-t, 5 df
const tPdf5 = (t) => 0.3796 * Math.pow(1 + (t * t) / 5, -3);

/** Sensitivity for a knowledge-base weight (1–3, or a learned non-integer). */
export function sensitivityForWeight(w) {
  if (!(w > 0)) return 0.2;
  const pts = [[0, 0.2], [1, 0.5], [2, 0.8], [3, 0.95]];
  if (w >= 3) return 0.95;
  for (let i = 1; i < pts.length; i++) {
    if (w <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return y0 + ((w - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return 0.95;
}

/** Specificity class of an analyte in one direction, from its hand-set significance multiplier. */
export function specificityClass(analyteId, direction) {
  const d = ANALYTE_DIST[analyteId] ?? DEFAULT_DIST;
  const sig = (direction === "high" ? d.hSig : d.lSig) ?? 1;
  if (sig >= 2.0) return "pathognomonic";
  if (sig >= 1.3) return "specific";
  if (sig >= 0.95) return "ordinary";
  return "nonspecific";
}

/** The reference (no-disorder) distribution of log(value), from the reference limits. */
export function referenceModel(analyte) {
  let lo = analyte.lo, hi = analyte.hi;
  if (!(hi > 0) && lo > 0) hi = lo * 20;      // a 'low is abnormal' ratio with no upper limit
  if (!(lo > 0)) lo = hi * 0.05;              // undetectable-is-normal analytes: same convention as empiricalLogScale
  if (!(hi > lo)) return null;
  const mu = (Math.log(lo) + Math.log(hi)) / 2;
  const scale = Math.max(0.02, (Math.log(hi) - Math.log(lo)) / 2 / T975_DF5);
  return { mu, scale, lo, hi };
}

/** Log distance of a value beyond the reference limit (abnormal direction). */
function beyond(value, analyte, dir) {
  return dir === "high" ? Math.log(value) - Math.log(analyte.hi) : Math.log(analyte.lo) - Math.log(value);
}

function diseaseDensity(d, dir, magnitude, analyte) {
  // d = log distance beyond the reference limit, in the abnormal direction.
  let { typicalFold, sdLog } = A.disease[dir];
  if (magnitude?.typical > 0) {
    // A sourced typical value: never placed inside the reference interval.
    const mTyp = Math.max(Math.log(1.2), beyond(magnitude.typical, analyte, dir));
    if (magnitude.upper > 0) {
      // Bounded: 'upper' is read as the ~97.5th centile of the disease values.
      const mUp = beyond(magnitude.upper, analyte, dir);
      const sd = Math.max(0.2, (mUp - mTyp) / 1.96);
      return Math.exp(-((d - mTyp) ** 2) / (2 * sd * sd)) / (sd * Math.sqrt(2 * Math.PI));
    }
    typicalFold = Math.exp(mTyp);
  }
  const m = Math.log(typicalFold);
  const peak = 1 / (sdLog * Math.sqrt(2 * Math.PI) * (0.5 + A.disease.plateauLog / (sdLog * Math.sqrt(2 * Math.PI))));
  if (d >= m) return peak;                                   // plateau: more extreme is never less disease-like
  return peak * Math.exp(-((d - m) ** 2) / (2 * sdLog * sdLog));
}

/**
 * Evidence from one marker.
 * @returns {{lr:number, logLR:number, sens:number, floor:number, specClass:string, sensSource:string, specSource:string}|null}
 *   null when the marker cannot be evaluated (no usable reference limit in that direction).
 */
export function markerEvidence({ analyte, val, direction, weight, sens: sensOverride, spec: specOverride, magnitude }) {
  if (direction === "low" && !(analyte.lo > 0)) return null;
  if (direction === "high" && !(analyte.hi > 0)) return null;
  const ref = referenceModel(analyte);
  if (!ref) return null;
  const y = Math.log(Math.max(val, 1e-9));
  const specClass = specificityClass(analyte.id, direction);
  const floor = specOverride?.value != null ? 1 - specOverride.value : A.specificityFloor[specClass];
  const sens = sensOverride?.value != null ? sensOverride.value : sensitivityForWeight(weight);
  const fRef = tPdf5((y - ref.mu) / ref.scale) / ref.scale;
  const f = (1 - floor) * fRef + floor / A.floorSpanLog;
  const d = direction === "high" ? y - Math.log(analyte.hi) : Math.log(analyte.lo) - y;
  const g = diseaseDensity(d, direction, magnitude, analyte);
  const lr = (sens * g) / f + (1 - sens);
  return { lr, logLR: Math.log(lr), sens, floor, specClass,
    sensSource: sensOverride?.ref ?? "assumed", specSource: specOverride?.ref ?? "assumed",
    magnitudeSource: magnitude?.ref ?? null };
}

/**
 * Evidence against a disorder from an analyte it requires to be NORMAL
 * (disorders.js `negativeEvidence`). Normal: no effect. Abnormal: the value is
 * scored under the reference distribution WITHOUT the secondary-cause floor,
 * relative to with it — bounded so one analyte cannot erase a disorder.
 */
export function mustBeNormalEvidence({ analyte, val }) {
  const ref = referenceModel(analyte);
  if (!ref || !(val > 0)) return { lr: 1, logLR: 0 };
  const inRange = val <= analyte.hi && val >= (analyte.lo || 0);
  if (inRange) return { lr: 1, logLR: 0 };
  const y = Math.log(val);
  const fRef = tPdf5((y - ref.mu) / ref.scale) / ref.scale;
  const floor = A.specificityFloor.ordinary;
  const lr = Math.max(0.05, fRef / ((1 - floor) * fRef + floor / A.floorSpanLog));
  return { lr, logLR: Math.log(lr) };
}

// ── Correlated markers ───────────────────────────────────────
// Naive Bayes assumes markers are independent. A derived ratio and its own
// numerator are not, and neither are two assays of one analyte. Counting each
// separately would multiply the same finding several times over (propionic
// acidaemia lists C3, C3/C2, C3/C16 and C3/glycine). Markers that share a base
// analyte form one group, and a group contributes once: its strongest positive
// member plus its strongest negative member.
export const RATIO_BASE = {
  C8C10: "C8", C14_1C16: "C14_1", C3C2: "C3", C0LC: "C0", C16OHC16: "C16OH", C5DCC8: "C5DC", C5C3: "C5",
  C14_1C14: "C14_1", C3C16: "C3", C14_1C12: "C14_1", C14_1C12_1: "C14_1", C16C18_1C2: "C16", C4OHC4: "C4OH",
  C16OHC18_1OH: "C16OH", PheTyr: "Phe", CitArg: "Cit", OrnCit: "Orn", GlnAla: "Gln", GlyCit: "Gly", GlySer: "Gly",
  LeuAla: "Leu", MetHcy: "Met", C3Gly: "C3", LacPyr: "Lactic", OHGAtoGA: "3OHGA", MMAtoMCA: "MMA", pGAACr: "pGAA",
};
export const SAME_ANALYTE = { tHcy: "Hcy", CarFree: "C0", OroticU: "Orotic" };
export const evidenceGroup = (id) => { const b = RATIO_BASE[id] ?? id; return SAME_ANALYTE[b] ?? b; };

/**
 * Combine per-marker evidence into a disorder's weight of evidence.
 * @param {{id:string, logLR:number}[]} items
 * @returns {{logLR:number, counted:Set<string>}} `counted` holds the ids that actually contributed.
 */
export function combineEvidence(items) {
  const groups = new Map();
  for (const it of items) {
    const k = evidenceGroup(it.id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  let logLR = 0; const counted = new Set();
  for (const members of groups.values()) {
    let pos = null, neg = null;
    for (const m of members) {
      if (m.logLR > 0 && (!pos || m.logLR > pos.logLR)) pos = m;
      if (m.logLR < 0 && (!neg || m.logLR < neg.logLR)) neg = m;
    }
    if (pos) { logLR += pos.logLR; counted.add(pos.id); }
    if (neg) { logLR += neg.logLR; counted.add(neg.id); }
  }
  return { logLR, counted };
}

/** log10 of a natural-log LR, for display ("weight of evidence"). */
export const toLog10 = (logLR) => logLR / Math.LN10;
