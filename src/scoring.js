// The scoring engine.
//
// Age/covariate resolution, the Student-t tail rarity model, per-disorder
// scoring, derived ratios, the likelihood-ratio product and the learning
// engine. Extracted from App.jsx so it can be imported, tested and reasoned
// about without React — the differential is the part of this app that has to be
// defensible, and it should not be entangled with rendering.
//
// Method provenance is recorded in references.js (METHOD_REFS).

import { DISORDERS } from "./disorders.js";
import { AC_ANALYTES, AGE_RANGES, AGE_RANGES_AC, ANALYTE_DIST, ANALYTE_MAP, CAR_ANALYTES, COVARIATE_MODELS, DEFAULT_DIST, MISC_ANALYTES, PAA_ANALYTES, PANEL_ANALYTES, UAG_ANALYTES, UOA_ANALYTES } from "./analytes.js";
import { applyContextPrior, contextLogPrior, buildSuppressionMap, getDisorderWarnings } from "./modifiers.js";
import { detectPatterns } from "./patterns.js";
import REFERENCE_INTERVALS from "./reference-intervals.json" with { type: "json" };
import { markerEvidence, mustBeNormalEvidence, combineEvidence } from "./likelihood.js";

// ─── ENGINE STAMP ────────────────────────────────────────────
// ENGINE_HASH is substituted at build time from the engine source files (see
// vite.config.js); under plain node (scripts/) it reads "dev". A saved case
// records the hash it was scored under, so the app can tell a current result
// from one computed by an earlier engine or knowledge base.
export const ENGINE_VERSION = "2026.12";
export const ENGINE_HASH = typeof __ENGINE_HASH__ !== "undefined" ? __ENGINE_HASH__ : "dev";

// Derive age group from age in months.
export function getAgeGroup(ageMonths){
  if(ageMonths===null||ageMonths===undefined) return "adult";
  if(ageMonths<1)   return "neonate";
  if(ageMonths<12)  return "infant";
  if(ageMonths<216) return "child";
  return "adult";
}

// Parse ageMonths from demo object (uses dob+sampleDate or free-text age field).
// Returns null if age cannot be determined.
export function parseAgeMonths(demo, ageStr){
  // Prefer computed DOB-based age
  if(demo?.dob){
    const dob=new Date(demo.dob);
    const ref=demo?.sampleDate?new Date(demo.sampleDate):new Date();
    if(!isNaN(dob.getTime())&&!isNaN(ref.getTime())){
      let m=(ref.getFullYear()-dob.getFullYear())*12+(ref.getMonth()-dob.getMonth());
      if(ref.getDate()<dob.getDate()) m--;
      if(m>=0) return m;
    }
  }
  // Fall back to free-text age string (e.g. "3yr 4mo", "6mo", "2y", "28d")
  if(ageStr){
    const s=ageStr.toLowerCase().replace(/\s+/g,"");
    const yMatch=s.match(/(\d+(?:\.\d+)?)\s*y(?:r|ear)?/);
    const mMatch=s.match(/(\d+(?:\.\d+)?)\s*m(?:o|onth)?/);
    const dMatch=s.match(/(\d+(?:\.\d+)?)\s*d(?:ay)?/);
    const y=yMatch?parseFloat(yMatch[1]):0;
    const mo=mMatch?parseFloat(mMatch[1]):0;
    const d=dMatch?parseFloat(dMatch[1]):0;
    const total=y*12+mo+d/30;
    if(total>0) return total;
  }
  return null;
}

// ─── SOURCED REFERENCE INTERVALS ─────────────────────────────
// reference-intervals.json holds published intervals, each row quoted from its
// paper (scripts/import-reference-intervals.mjs). Only rows marked `adopted`
// are scored against; which rows those are, and why the others are not, is
// decided in that script. A sourced interval applies when the patient's age is
// known and falls inside the row's age band; otherwise the app's own
// laboratory-convention interval stands, exactly as before.
const SOURCED=new Map();
for(const r of REFERENCE_INTERVALS.intervals){
  if(!r.adopted||r.sex!=="both") continue;
  const k=`${r.panel}:${r.analyteId}`;
  if(!SOURCED.has(k)) SOURCED.set(k,[]);
  SOURCED.get(k).push(r);
}
// ─── ACYLCARNITINE SAMPLE TYPE ───────────────────────────────
// Acylcarnitine concentrations differ by matrix: long-chain species in plasma or
// serum run roughly ten-fold below their dried-blood-spot values. The app's own
// AC limits sit on the blood-spot scale, so they stay the default ("dbs").
// "plasma" (plasma or serum) scores against the published serum intervals
// where they cover the patient's age; a concentration with no published
// plasma interval for that age is NOT scored (`noInterval`), rather than
// judged against a blood-spot limit ten times too high. Ratios keep the app's
// limits in both sample types.
export const AC_MATRICES={
  dbs:{label:"Dried blood spot"},
  plasma:{label:"Plasma / serum"},
};
export const acMatrixOf=(covariates)=>covariates?.acMatrix==="plasma"?"plasma":"dbs";

/** The adopted published interval for this analyte at this age (and AC sample type), or null. */
export function sourcedInterval(panel, analyteId, ageMonths, matrix="dbs"){
  if(ageMonths===null||ageMonths===undefined) return null;
  return SOURCED.get(`${panel}:${analyteId}`)?.find(r=>(!r.forMatrix||r.forMatrix===matrix)&&ageMonths>=r.ageLoMonths&&ageMonths<r.ageHiMonths)??null;
}

// Get age-adjusted lo/hi for a given analyte and panel: a sourced interval for
// the patient's age where one is adopted, else the app's own age-band override,
// else the analyte's default lo/hi.
export function getAgeAdjustedLimits(analyte, panel, ageMonths, matrix="dbs"){
  const src=sourcedInterval(panel, analyte.id, ageMonths, matrix);
  if(src) return {...analyte, lo:src.lo, hi:src.hi, refSource:{pmid:src.pmid, ageBand:src.ageBand, ...(src.forMatrix?{matrix:src.forMatrix}:{})}};
  if(panel==="AC"&&matrix==="plasma"){
    if(analyte.unit==="ratio") return analyte;
    return {...analyte, noInterval:true};
  }
  const group=getAgeGroup(ageMonths);
  const overrides=panel==="AC"?AGE_RANGES_AC[group]:AGE_RANGES[group];
  if(overrides&&overrides[analyte.id]){
    return {...analyte, ...overrides[analyte.id]};
  }
  return analyte;
}

// COVARIATE_MODELS were fit on CLIR data covering the first year of life only
// (Gavrilov 2020 reports age range 1–8760 h). The linear log model extrapolates
// to nonsense beyond that — by adult ages it predicts C3 ≈ 0, generating
// extreme negative Z-scores for normal values. To prevent misleading display,
// we suppress the Z-score for ages outside the validation range.
export const COVARIATE_MAX_AGE_HOURS = 8760; // 1 year — CLIR-validated upper bound

export function computeCovariateZscore(analyteId, value, ageHours, birthWeightG){
  const model=COVARIATE_MODELS[analyteId];
  if(!model) return null;
  if(value<=0) return null;
  // Out of validated CLIR age range — discrete AGE_RANGES bins handle scoring at older ages
  if(ageHours!==null && ageHours > COVARIATE_MAX_AGE_HOURS) return null;
  // Compute expected log-median given covariates
  const ageOffset=ageHours!==null?(ageHours/100)*model.ageSlope:0;
  const wOffset=birthWeightG!==null?((birthWeightG-2500)/1000)*model.wSlope:0;
  const expectedLogMedian=model.base+ageOffset+wOffset;
  const logVal=Math.log(value);
  return (logVal-expectedLogMedian)/model.sd;
}

// ─── COVARIATE-ADJUSTED REFERENCE LIMITS (feeds the score) ──────────
// Converts the continuous covariate model into an age/weight-adjusted [lo,hi]
// so the SAME tail-rarity machinery used everywhere else can consume it. This
// is what wires COVARIATE_MODELS into scoreDisorder — previously the Z-score
// was computed for display only and never influenced the differential.
//
// VALIDITY WINDOW: the linear log-median model is fit on CLIR NBS data, whose
// sample density is concentrated in the first days of life. Extrapolated past
// the early neonatal period the linear age term drives the predicted median
// far too low (e.g. C3 median ≈ 0.07 µmol/L by 6 months), which would make
// normal infant values score as grossly abnormal and conflict with the broad
// clinical AGE_RANGES bins. We therefore apply it for scoring ONLY within the
// first 14 days, where (a) the model is best calibrated, (b) precise age-in-
// hours adds the most discrimination (a 12h-old vs a 5-day-old differ greatly),
// and (c) it does not contradict the discrete infant/child bins. Beyond 14 days
// scoring falls back to getAgeAdjustedLimits. The display Z-score keeps its own
// wider COVARIATE_MAX_AGE_HOURS cap — that path is informational, not scoring.
export const COVARIATE_SCORING_MAX_AGE_HOURS = 336; // 14 days

export function covariateAdjustedLimits(analyteId, ageHours, birthWeightG){
  const model=COVARIATE_MODELS[analyteId];
  if(!model) return null;
  // Requires a precise age in hours; birth weight alone is not enough to anchor the median.
  if(ageHours===null||ageHours===undefined) return null;
  if(ageHours>COVARIATE_SCORING_MAX_AGE_HOURS) return null;
  const ageOffset=(ageHours/100)*model.ageSlope;
  const wOffset=(birthWeightG!==null&&birthWeightG!==undefined)?((birthWeightG-2500)/1000)*model.wSlope:0;
  const med=model.base+ageOffset+wOffset; // expected log-median given covariates
  const z=1.96; // 95% reference-interval boundary (2.5th–97.5th percentile)
  return {lo:Math.exp(med-z*model.sd), hi:Math.exp(med+z*model.sd)};
}

// Resolve the reference limits the scorer should use for an analyte, in priority
// order: (1) continuous covariate adjustment inside the neonatal window,
// (2) discrete age-bin override, (3) the static adult range.
export function resolveAnalyteLimits(analyteBase, panel, ageMonths, covariates){
  const matrix=acMatrixOf(covariates);
  // The CLIR covariate models were fitted on newborn blood spots: never for plasma AC.
  if(panel==="AC"&&matrix==="plasma") return getAgeAdjustedLimits(analyteBase, panel, ageMonths, matrix);
  if(covariates){
    const cl=covariateAdjustedLimits(analyteBase.id, covariates.ageHours, covariates.birthWeightG);
    if(cl) return {...analyteBase, ...cl, covariateAdjusted:true};
  }
  if(ageMonths!==null&&ageMonths!==undefined) return getAgeAdjustedLimits(analyteBase, panel, ageMonths);
  return analyteBase;
}

/**
 * The limits a case is scored against, as one function of (analyte, panel).
 * Everything that flags a value — entry fields, report, abnormal counts, the
 * trend table — goes through this, so nothing on screen can call a value
 * normal that the scoring treated as abnormal, or the reverse.
 */
export function caseLimits(demo, ageStr){
  const cov=parseDemoForCovariates(demo, ageStr);
  return (analyte, panel)=>resolveAnalyteLimits(analyte, panel, cov.ageMonths, cov);
}

export function parseDemoForCovariates(demo, ageStr){
  const ageMonths=parseAgeMonths(demo, ageStr);
  let ageHours=null;
  if(ageMonths!==null&&ageMonths<1){
    // Try to compute hours from DOB + sample date
    if(demo?.dob&&demo?.sampleDate){
      const diffMs=new Date(demo.sampleDate)-new Date(demo.dob);
      if(diffMs>0) ageHours=diffMs/3600000;
    }
    if(ageHours===null) ageHours=ageMonths*30*24; // fallback: approximate from months
  } else if(ageMonths!==null){
    ageHours=ageMonths*30*24;
  }
  const birthWeightG=demo?.birthWeight?parseFloat(demo.birthWeight):null;
  return {ageHours, birthWeightG: isNaN(birthWeightG)?null:birthWeightG, ageMonths, acMatrix: demo?.acMatrix==="plasma"?"plasma":"dbs"};
}

// ─── EMPIRICAL SCALE ─────────────────────────────────────────────
// Derives a log-space spread from the published reference range [lo, hi].
// The interpretation of [lo, hi] is controlled by analyte.refPercentile:
//   95 (default)  → lo,hi = central 95% (2.5–97.5%, clinical 95% RI; z=1.96)
//   90            → lo,hi = central 90% (5–95%; z=1.645) — older CLIR/NBS publications
//   98            → lo,hi = central 98% (1–99%; z=2.326) — wide-interval publications
// 95% RI is the convention for clinical biochemistry references and the safe default.
// Calibration check (docs/IJNS-06-00033 Gavrilov 2020): with refPercentile=95, the
// implied P99 for C3 (lo=0.5, hi=3.5) is 4.20 µmol/L vs CLIR-published 3.59 (+17%);
// for C3/C2 (hi=0.15) is 0.20 vs published 0.19 (+4%). Substantially closer than
// the previous unconditional 5–95% assumption (which gave +46% / +47%).
//
// PROVENANCE AUDIT (completed): of ~150 total analytes, ANALYTE_DIST hand-tunes
// ~120; only 29 analytes reach this empirical fallback path (22 rare UOA, 7 AC).
// All 29 appear to be standard clinical 95% RI publications, so the default is
// correct and no per-analyte refPercentile tags are needed. AGE_RANGES overrides
// inherit the base analyte's refPercentile via the spread in getAgeAdjustedLimits.
// Edge cases (SAICAr, SSCys with lo=0/hi=0) fall through to scale=1.0 and would
// benefit from being promoted into ANALYTE_DIST with tight hand-tuned scales.
//
// Source: Marquardt et al., J Pediatr 2012 (CLIR); Schulze et al., Clin Chem 2003.
export const Z_DIVISORS = {90: 1.645, 95: 1.96, 98: 2.326};

export function empiricalLogScale(analyte){
  const lo=Math.max(analyte.lo>0?analyte.lo:analyte.hi*0.05, 1e-9);
  const hi=Math.max(analyte.hi, 1e-9);
  if(hi<=lo) return 1.0;
  const z = Z_DIVISORS[analyte.refPercentile] ?? Z_DIVISORS[95];
  return Math.max(0.05, (Math.log(hi)-Math.log(lo))/(2*z));
}

// ─── SCORING ENGINE ──────────────────────────────────────────
// Student-t tail-rarity scoring (replaces binary log10 approach).
// Implements the statistical framework from the Python scoring patch.
// Parameter values are independently calibrated for log-space rather than
// using the Python patch's illustrative raw-space values.

export function _logGamma(x){
  const c=[0.99999999999980993,676.5203681218851,-1259.1392167224028,
           771.32342877765313,-176.61502916214059,12.507343278686905,
           -0.13857109526572012,9.9843695780195716e-6,1.5056327351493116e-7];
  if(x<0.5) return Math.log(Math.PI/Math.sin(Math.PI*x))-_logGamma(1-x);
  x-=1; let a=c[0]; const t=x+7.5;
  for(let i=1;i<9;i++) a+=c[i]/(x+i);
  return 0.5*Math.log(2*Math.PI)+(x+0.5)*Math.log(t)-t+Math.log(a);
}

export function _regIncBeta(x,a,b){
  // Regularized incomplete beta I_x(a,b) via Lentz continued fraction
  if(x<=0) return 0; if(x>=1) return 1;
  if(x>(a+1)/(a+b+2)) return 1-_regIncBeta(1-x,b,a);
  const front=Math.exp(a*Math.log(x)+b*Math.log(1-x)-(_logGamma(a+b)-_logGamma(a)-_logGamma(b)))/a;
  const EPS=3e-7,FPMIN=1e-30; let c=1,d=1-(a+b)*x/(a+1);
  if(Math.abs(d)<FPMIN)d=FPMIN; d=1/d; let h=d;
  for(let m=1;m<=200;m++){
    let aa=m*(b-m)*x/((a+2*m-1)*(a+2*m));
    d=1+aa*d;if(Math.abs(d)<FPMIN)d=FPMIN; c=1+aa/c;if(Math.abs(c)<FPMIN)c=FPMIN;
    d=1/d; h*=d*c;
    aa=-(a+m)*(a+b+m)*x/((a+2*m)*(a+2*m+1));
    d=1+aa*d;if(Math.abs(d)<FPMIN)d=FPMIN; c=1+aa/c;if(Math.abs(c)<FPMIN)c=FPMIN;
    d=1/d; const del=d*c; h*=del;
    if(Math.abs(del-1)<EPS) break;
  }
  return front*h;
}

export function _tSF(t,df){
  // One-sided survival function P(T > t) for Student-t(df), t ≥ 0
  return 0.5*_regIncBeta(df/(df+t*t),df/2,0.5);
}

export function tailRarity(dist,scale,df){
  // Convert distance beyond reference limit → [0,1] rarity score
  // dist=0 → 0.0; dist=scale → ~0.50; dist=2×scale → ~0.85
  if(dist<=0) return 0;
  return Math.max(0,Math.min(1,1-2*_tSF(dist/Math.max(scale,1e-9),Math.max(df,1))));
}

export function analyteMatchScore(val,analyte,direction){
  // Returns [0,1] match score using analyte-specific asymmetric tail model.
  // For analytes in ANALYTE_DIST: uses hand-calibrated parameters.
  // For others: scale is data-derived from the published [lo,hi] reference range
  //   using the log-normal 5th–95th percentile assumption (Marquardt 2012, Schulze 2003).
  // Significance multiplier (hSig/lSig) can push above 1 for pathognomonic markers —
  // clamped to 1 in the caller via Math.min so score stays bounded.
  const configured=ANALYTE_DIST[analyte.id];
  const d=configured??DEFAULT_DIST;
  const empiricS=configured?null:empiricalLogScale(analyte);
  if(direction==="high"){
    if(!analyte.hi||val<=analyte.hi) return 0;
    const vt=d.log?Math.log(Math.max(val,1e-9)):val;
    const rt=d.log?Math.log(Math.max(analyte.hi,1e-9)):analyte.hi;
    const scale=empiricS??d.hS;
    return tailRarity(vt-rt,scale,d.hDf)*(d.hSig??1);
  } else {
    if(!analyte.lo||analyte.lo<=0||val>=analyte.lo) return 0;
    const vt=d.log?Math.log(Math.max(val,1e-9)):val;
    const rt=d.log?Math.log(Math.max(analyte.lo,1e-9)):analyte.lo;
    const scale=empiricS??d.lS;
    return tailRarity(rt-vt,scale,d.lDf)*(d.lSig??1);
  }
}

export function scoreDisorder(disorder, values, activePanels, suppressionMap, learnedWeights, ageMonths=null, covariates=null){
  let earned=0, maxPoss=0, enteredW=0, activeW=0;
  const supporting=[], missing=[], notRun=[], inert=[], noInterval=[];
  for(const sig of disorder.signature){
    const analyteBase=ANALYTE_MAP[sig.id]; if(!analyteBase) continue;
    // Apply covariate-adjusted (neonatal) or discrete age-adjusted reference limits if known
    const analyte=resolveAnalyteLimits(analyteBase,sig.panel,ageMonths,covariates);
    // A "low" marker on an analyte whose reference floor is 0 can never match
    // (analyteMatchScore returns 0 when lo<=0). Until 2026-11-13 it still counted
    // in maxPoss and, at weight >= 2, as automatic negative evidence against its
    // OWN disorder whenever the value was present — cblC and MTHFR were penalised
    // by their Met/Hcy ratio marker exactly when Met and Hcy had been measured.
    // Such markers are set aside here; data-integrity.test.js lists them so the
    // analyte gets a real lower limit (the data fix) and the list only shrinks.
    if(sig.direction==="low"&&!(analyte.lo>0)){inert.push({...sig,analyte});continue;}
    // No published interval for this sample type and age: the value cannot be judged.
    if(analyte.noInterval){if(activePanels.has(sig.panel))noInterval.push({...sig,analyte});continue;}
    if(!activePanels.has(sig.panel)){notRun.push({...sig,analyte});continue;}
    const lw=learnedWeights?.[disorder.id]?.[sig.id];
    const effectiveWeight=lw?lw.adjustedWeight:sig.weight;
    maxPoss+=effectiveWeight; activeW+=effectiveWeight;
    const raw=values[sig.panel]?.[sig.id];
    const val=(raw===""||raw==null)?null:parseFloat(raw);
    if(val===null||isNaN(val)){missing.push({...sig,analyte,effectiveWeight});continue;}
    enteredW+=effectiveWeight;
    const rawMs=Math.min(1,analyteMatchScore(val,analyte,sig.direction));
    // Apply suppression
    const suppKey=`${sig.panel}:${sig.id}`;
    const suppInfo=suppressionMap?.[suppKey];
    const suppFactor=suppInfo?suppInfo.factor:1;
    const ms=rawMs*suppFactor;
    earned+=effectiveWeight*ms;
    // Likelihood model (likelihood.js): this marker's LR. A modifier that explains
    // an abnormal value (suppFactor < 1) scales down the evidence FOR the disorder
    // only; a normal value still counts against it in full.
    const ev=markerEvidence({analyte,val,direction:sig.direction,weight:effectiveWeight,sens:sig.sens,spec:sig.spec,magnitude:sig.magnitude});
    const logLR=ev?(ev.logLR>0?ev.logLR*suppFactor:ev.logLR):0;
    const xl=sig.direction==="high"&&analyte.hi>0?val/analyte.hi:sig.direction==="low"&&analyte.lo>0?val/analyte.lo:null;
    supporting.push({...sig,analyte,val,matchScore:ms,rawMatchScore:rawMs,suppFactor,suppInfo:suppInfo??null,
      xLimit:xl,effectiveWeight,priorWeight:sig.weight,lrInfo:lw??null,
      logLR,lr:Math.exp(logLR),sens:ev?.sens??null,specClass:ev?.specClass??null});
  }
  if(maxPoss===0) return null;
  const rawScore=earned/maxPoss;
  const cov=activeW>0?enteredW/activeW:1;
  // === NEGATIVE EVIDENCE ===
  // Two sources: (A) per-disorder negativeEvidence array (explicit, e.g., SCOT/HMGCS2D)
  // (B) automatic: high-weight (≥2) signature markers that were entered but scored 0 (normal)
  //     — if a pathognomonic marker was measured and is normal, that argues against the dx
  let negEarned=0, negPoss=0;
  // (A) Explicit negativeEvidence entries
  for(const ne of (disorder.negativeEvidence||[])){
    if(!activePanels.has(ne.panel)) continue;
    negPoss+=ne.weight;
    const neBase=ANALYTE_MAP[ne.id]; if(!neBase) continue;
    const neAnalyte=resolveAnalyteLimits(neBase,ne.panel,ageMonths,covariates);
    if(neAnalyte.noInterval){negPoss-=ne.weight;continue;}
    const raw=values[ne.panel]?.[ne.id];
    const val=(raw===""||raw==null)?null:parseFloat(raw);
    if(val===null||isNaN(val)) continue;
    const inRange=val>=(neAnalyte.lo||0)&&val<=neAnalyte.hi;
    if(inRange) negEarned+=ne.weight;
  }
  // (B) Automatic: signature markers with weight ≥ 2 that were entered and scored 0
  for(const s of supporting){
    if(s.weight<2) continue; // only high-weight markers count as negative evidence
    if(s.rawMatchScore>0) continue; // marker IS abnormal — no negative evidence
    // Marker was entered (it's in supporting, not missing) and is normal → argues against
    const autoW=s.weight*0.3; // weaker than explicit negativeEvidence (30% of weight)
    negPoss+=autoW;
    negEarned+=autoW;
  }
  // negFactor: 1.0 when no negative evidence; down to 0.55 when all neg-evidence analytes normal
  const negFactor=negPoss>0?(1-0.45*(negEarned/negPoss)):1;
  // Complexity floor: disorders with very few signature analytes are penalised when
  // maxPoss is small (≤4 total weight), preventing single-analyte signatures from
  // trivially topping the ranking via full coverage. This corrects the PCD_DEF/DRD
  // coverage exploit where a weight-1 signature scores 1.0 on one analyte.
  const complexityPenalty=maxPoss<=3?0.65:maxPoss<=5?0.85:1.0;
  // Cross-panel concordance: reward disorders with positive evidence from multiple distinct panels
  const positivePanels=new Set(supporting.filter(m=>m.rawMatchScore>0).map(m=>m.panel));
  const concordanceBonus=positivePanels.size>=3?1.20:positivePanels.size===2?1.10:1.0;
  let finalScore=rawScore*(0.7+0.3*cov)*complexityPenalty*negFactor*concordanceBonus;
  // Analytical ceiling: cap score for disorders with known poor interlaboratory
  // performance (METHOD_REFS.analyticalCeiling — Oglesbee 2018, PMID 28661487;
  // online-first in 2017, which earlier comments here cited as the year)
  const ceiling=disorder.analyticalCeiling;
  const ceilingHit=ceiling&&finalScore>ceiling;
  if(ceilingHit) finalScore=ceiling;
  // === WEIGHT OF EVIDENCE (likelihood model) ===
  // Sum of log-LRs over the entered markers, correlated markers counted once,
  // plus analytes this disorder requires to be normal (negativeEvidence).
  const evItems=supporting.map(s=>({id:s.id,logLR:s.logLR}));
  const mustBeNormal=[];
  for(const ne of (disorder.negativeEvidence||[])){
    const neBase=ANALYTE_MAP[ne.id]; if(!neBase) continue;
    const raw=values[ne.panel]?.[ne.id];
    const val=(raw===""||raw==null)?null:parseFloat(raw);
    if(val===null||isNaN(val)) continue;
    const neLim=resolveAnalyteLimits(neBase,ne.panel,ageMonths,covariates);
    if(neLim.noInterval) continue;
    const e=mustBeNormalEvidence({analyte:neLim,val});
    if(e.logLR<0){mustBeNormal.push({panel:ne.panel,id:ne.id,val,logLR:e.logLR});evItems.push({id:"!"+ne.id,logLR:e.logLR});}
  }
  const comb=combineEvidence(evItems);
  for(const s of supporting) s.counted=comb.counted.has(s.id);
  const nInformative=supporting.length;
  return{...disorder,rawScore,legacyScore:finalScore,score:finalScore,intraCoverage:cov,
    logLR:comb.logLR,nInformative,mustBeNormal,
    negEarned,negPoss,concordantPanels:positivePanels.size,ceilingHit:!!ceilingHit,
    supporting:supporting.sort((a,b)=>b.rawMatchScore-a.rawMatchScore),missing,notRun,inert,noInterval};
}

export function computeAcRatios(ac){
  const g=id=>{const v=parseFloat(ac?.[id]);return isNaN(v)||v<=0?null:v;};
  const out={};
  const c8=g("C8"),c10=g("C10"); if(c8!==null&&c10!==null) out.C8C10=String(c8/c10);
  const c14_1=g("C14_1"),c16=g("C16"); if(c14_1!==null&&c16!==null) out.C14_1C16=String(c14_1/c16);
  const c3=g("C3"),c2=g("C2"); if(c3!==null&&c2!==null) out.C3C2=String(c3/c2);
  const c0=g("C0"),c16b=g("C16"),c18=g("C18"); if(c0!==null&&c16b!==null&&c18!==null&&(c16b+c18)>0) out.C0LC=String(c0/(c16b+c18));
  // New ratios
  const c16oh=g("C16OH"); if(c16oh!==null&&c16b!==null&&c16b>0) out.C16OHC16=String(c16oh/c16b);
  const c5dc=g("C5DC"); if(c5dc!==null&&c8!==null&&c8>0) out.C5DCC8=String(c5dc/c8);
  const c5=g("C5"); if(c5!==null&&c3!==null&&c3>0) out.C5C3=String(c5/c3);
  const c14=g("C14"),c14_1b=g("C14_1"); if(c14_1b!==null&&c14!==null&&c14>0) out.C14_1C14=String(c14_1b/c14);
  const c3b=g("C3"); if(c3b!==null&&c16b!==null&&c18!==null&&(c16b+c18)>0) out.C3C16=String(c3b/(c16b+c18));
  // Miller 2021 additions
  const c12=g("C12"); if(c14_1!==null&&c12!==null&&c12>0) out.C14_1C12=String(c14_1/c12);      // C14:1/C12
  // C14:1/C12:1 — need C12:1 which is not a standard analyte; skip for now
  const c18_1=g("C18_1"); if(c16b!==null&&c18_1!==null&&c2!==null&&c2>0) out.C16C18_1C2=String((c16b+c18_1)/c2); // (C16+C18:1)/C2
  const c4oh=g("C4OH"),c4=g("C4"); if(c4oh!==null&&c4!==null&&c4>0) out.C4OHC4=String(c4oh/c4);  // C4-OH/C4
  const c18_1oh=g("C18_1OH"); if(c16oh!==null&&c18_1oh!==null&&c18_1oh>0) out.C16OHC18_1OH=String(c16oh/c18_1oh); // C16-OH/C18:1-OH
  return out;
}

export function computePaaRatios(paa){
  const g=id=>{const v=parseFloat(paa?.[id]);return isNaN(v)||v<=0?null:v;};
  const out={};
  const phe=g("Phe"),tyr=g("Tyr"); if(phe!==null&&tyr!==null&&tyr>0) out.PheTyr=String(phe/tyr);
  const cit=g("Cit"),arg=g("Arg"); if(cit!==null&&arg!==null&&arg>0) out.CitArg=String(cit/arg);
  const orn=g("Orn"); if(orn!==null&&cit!==null&&cit>0) out.OrnCit=String(orn/cit);
  const gln=g("Gln"),ala=g("Ala"); if(gln!==null&&ala!==null&&ala>0) out.GlnAla=String(gln/ala);
  const gly=g("Gly"); if(gly!==null&&cit!==null&&cit>0) out.GlyCit=String(gly/cit);
  const ser=g("Ser"); if(gly!==null&&ser!==null&&ser>0) out.GlySer=String(gly/ser);
  const leu=g("Leu"),ile=g("Ile"),val=g("Val"); if(leu!==null&&ile!==null&&val!==null&&ala!==null&&ala>0) out.LeuAla=String((leu+ile+val)/ala);
  const met=g("Met"),hcy=g("Hcy"); if(met!==null&&hcy!==null&&hcy>0) out.MetHcy=String(met/hcy);
  return out;
}

export function computeUoaRatios(uoa){
  const g=id=>{const v=parseFloat(uoa?.[id]);return isNaN(v)||v<=0?null:v;};
  const out={};
  const lac=g("Lactic"),pyr=g("Pyruvic"); if(lac!==null&&pyr!==null&&pyr>0) out.LacPyr=String(lac/pyr);
  const ohga=g("3OHGA"),ga=g("GA"); if(ohga!==null&&ga!==null&&ga>0) out.OHGAtoGA=String(ohga/ga);
  const mma=g("MMA"),mca=g("MCA"); if(mma!==null&&mca!==null&&mca>0) out.MMAtoMCA=String(mma/mca);
  // Both succinylpurines must be detectable — g() already rejects <=0, so this
  // ratio simply does not exist for a sample without ADSL deficiency.
  const sado=g("SAdo"),saicar=g("SAICAr"); if(sado!==null&&saicar!==null&&saicar>0) out.SAdoSAICAr=String(sado/saicar);
  return out;
}

// ─── SEPARATION ──────────────────────────────────────────────
// What the badge on a result means. Disorders are ranked by weight of evidence
// (likelihood.js). The badge describes how far the leader is ahead of the next
// candidate: the ratio of their likelihoods, i.e. how many times better the
// leader explains the entered values. It is never a probability of disease.
//
// The bands were set from scripts/validate-engine.mjs (2026-12-06), on the
// textbook vignettes plus one profile per disorder generated from its own
// signature. The "N of M" in each note below is that internal check, and
// validation.test.js fails if a note and the measurement drift apart.
//
// Those profiles are built from the same signatures the engine scores, so the
// figures are a CEILING, not a calibration. On published patients, who usually
// have only a few values reported, a lead short of CLEAR was right far less
// often — the Methods & Validation page prints both tables side by side, and
// every note says so.
//
// Shared-biochemistry families. A subtype set that no plasma/urine profile on
// these panels can separate is treated as ONE candidate when measuring the
// lead: the runner-up is the first result OUTSIDE the leader's family, and the
// family peers are listed beside the leader rather than counted against it.
// Membership affects only this measurement, never the ranking itself. Keep the
// lists to sets that genuinely share every marker the engine can see — two
// disorders that a panel analyte separates (TYR1 vs TYR2 on succinylacetone,
// isolated vs combined MMA on homocysteine) do NOT belong in one family.
// separation.test.js enforces that rule against the live signatures.
export const DIFFERENTIAL_FAMILIES = {
  bh4_hyperphenylalaninaemia: ["PTPS","DHPR"],   // GTPCH1 and PCD_DEF lack the Phe/Tyr ratio marker, so the engine can tell them apart
  combined_mma_homocystinuria:["CBLC","CBLF","CBLJ"],   // TCN2 lacks the C3 marker these three share
  // Considered and rejected by the same rule: GSD1A/GSD3 (CK and transaminases mark GSD III),
  // MMA/MCEE (the ratio markers mark isolated MMA), and TCN2 (no propionylcarnitine marker).
};
export const FAMILY_OF = Object.fromEntries(
  Object.entries(DIFFERENTIAL_FAMILIES).flatMap(([fam,ids])=>ids.map(id=>[id,fam])));

// `min` is the likelihood ratio of the leader over the next candidate.
export const SEPARATION_LEVELS = [
  {min:100, label:"CLEAR LEAD",      cls:"text-emerald-800 bg-emerald-50 border-emerald-300",
   note:"Explains the entered values at least 100× better than the next candidate outside its family. In the internal check every such leader was the right disorder (43 of 43 profiles)."},
  {min:10,  label:"LEADS",           cls:"text-emerald-700 bg-emerald-50 border-emerald-200",
   note:"Explains the entered values 10–100× better than the next candidate (25 of 26 correct in the internal check). On published patients with few values reported, a lead of this size was often wrong — see Methods & Validation."},
  {min:2,   label:"NARROW LEAD",     cls:"text-amber-700 bg-amber-50 border-amber-300",
   note:"Explains the entered values 2–10× better than the next candidate (7 of 8 correct in the internal check, far fewer on published patients). Treat the runner-up as a live alternative."},
  {min:0,   label:"CO-DIFFERENTIAL", cls:"text-slate-700 bg-slate-100 border-slate-300",
   note:"Less than 2× ahead of the next candidate (22 of 43 correct in the internal check — a coin flip). The biochemistry entered does not separate them; both need to be pursued."},
];
export const SOLE_CANDIDATE = {label:"SOLE CANDIDATE", cls:"text-emerald-800 bg-emerald-50 border-emerald-300",
  note:"No other disorder is supported by the entered values."};
export const CO_DIFFERENTIAL_RATIO = 2;

export function separationLevel(ratio){
  if(ratio===null||ratio===undefined) return null;
  if(!Number.isFinite(ratio)) return SOLE_CANDIDATE;
  return SEPARATION_LEVELS.find(l=>ratio>=l.min);
}

/** "×" figure for display: 1.4×, 37×, ≥1000×. */
export function formatLeadRatio(ratio){
  if(ratio==null) return "";
  if(!Number.isFinite(ratio)) return "";
  if(ratio>=1000) return "≥1000×";
  if(ratio>=10) return `${Math.round(ratio)}×`;
  return `${ratio.toFixed(1)}×`;
}

/** A likelihood ratio for display: 3.2×, 38×, 10^6×. */
export function formatLR(lr){
  if(!(lr>0)||!Number.isFinite(lr)) return "";
  if(lr>=10000) return `10^${Math.round(Math.log10(lr))}×`;
  if(lr>=10) return `${Math.round(lr)}×`;
  return `${lr.toFixed(1)}×`;
}

// A result's weight on the natural-log scale. Results from runAnalysis carry
// logLR; a bare {score} (tests, old stored cases) is read as a likelihood.
const logWeight=r=>Number.isFinite(r.logLR)?r.logLR:(r.score>0?Math.log(r.score):-Infinity);

/**
 * Attach separation to a result list sorted best-first.
 *   leader: leadRatio (its likelihood over the runner-up outside its family), rivalId, separation
 *   all:    familyPeers (same-family ids that are also supported), coDifferential (within
 *           CO_DIFFERENTIAL_RATIO of the leader)
 */
export function annotateSeparation(results){
  if(!results.length) return results;
  const lead=results[0];
  const fam=FAMILY_OF[lead.id]??null;
  const rival=results.find((r,i)=>i>0&&r.score>0&&(fam===null||FAMILY_OF[r.id]!==fam))??null;
  const leadRatio=lead.score>0?(rival?Math.exp(logWeight(lead)-logWeight(rival)):Infinity):null;
  const scoring=results.filter(r=>r.score>0);
  return results.map((r,i)=>{
    const rf=FAMILY_OF[r.id]??null;
    const familyPeers=rf===null?[]:scoring.filter(x=>x.id!==r.id&&FAMILY_OF[x.id]===rf).map(x=>x.id);
    return {...r,
      familyPeers,
      coDifferential:i>0&&r.score>0&&Math.exp(logWeight(lead)-logWeight(r))<CO_DIFFERENTIAL_RATIO,
      leadRatio:i===0?leadRatio:null,
      rivalId:i===0?(rival?.id??null):null,
      separation:i===0?separationLevel(leadRatio):null};
  });
}

export function runAnalysis(values, activeModifiers=[], learnedWeights=null, clinicalContext=null, ageMonths=null, covariates=null){
  const suppMap=buildSuppressionMap(activeModifiers);
  // Compute cross-panel ratios (require data from multiple panels)
  const crossPanel={};
  const _c3=parseFloat(values.AC?.C3); const _gly=parseFloat(values.PAA?.Gly);
  if(!isNaN(_c3)&&_c3>0&&!isNaN(_gly)&&_gly>0) crossPanel.C3Gly=String(_c3/_gly);
  // Within-MISC derived ratios (creatine-deficiency axis)
  const miscDerived={};
  const _pgaa=parseFloat(values.MISC?.pGAA); const _pcreat=parseFloat(values.MISC?.pCreat);
  if(!isNaN(_pgaa)&&_pgaa>0&&!isNaN(_pcreat)&&_pcreat>0) miscDerived.pGAACr=String(_pgaa/_pcreat);
  const enrichedValues={
    ...values,
    AC: {...values.AC,...computeAcRatios(values.AC)},
    PAA:{...values.PAA,...computePaaRatios(values.PAA),...crossPanel},
    UOA:{...values.UOA,...computeUoaRatios(values.UOA)},
    MISC:{...values.MISC,...miscDerived},
  };
  const ap=new Set(Object.entries(enrichedValues).filter(([,p])=>Object.values(p).some(v=>v!=="")).map(([k])=>k));
  const raw=DISORDERS.map(d=>scoreDisorder(d,enrichedValues,ap,suppMap,learnedWeights,ageMonths,covariates)).filter(Boolean);
  // Rank by weight of evidence: the summed log-likelihood-ratios of the entered
  // markers (likelihood.js) plus the clinical context's shift to the log-odds.
  // A disorder with nothing entered, or with net evidence against it, is not a
  // candidate (score 0) and sorts last.
  const r=raw.map(d=>{
    const prior=contextLogPrior(d.id,clinicalContext);
    const logLR=d.nInformative>0?d.logLR+prior:-Infinity;
    return {...d,logLR,contextLogPrior:prior,
      legacyScore:applyContextPrior(d.legacyScore,d.id,clinicalContext)};
  }).sort((a,b)=>b.logLR-a.logLR);
  // The pattern library's acylcarnitine cut-offs are fixed blood-spot values
  // (patterns.js); a plasma long-chain species sits ~10x lower, so they would
  // under-call. For a plasma sample the patterns see no acylcarnitines at all;
  // their other criteria still apply.
  const plasmaAC=acMatrixOf(covariates)==="plasma";
  const patterns=plasmaAC
    ?detectPatterns({...enrichedValues,AC:{}},new Set([...ap].filter(p=>p!=="AC")))
    :detectPatterns(enrichedValues,ap);
  if(!r.length) return{results:[],patterns};
  const mx=r[0].logLR>0?r[0].logLR:0;
  const results=annotateSeparation(r.map(x=>{
    const supported=x.logLR>0&&mx>0;
    // score: this disorder's weight of evidence as a fraction of the leader's
    // (leader = 1). A display scale only — the ranking and the separation use logLR.
    const score=supported?x.logLR/mx:0;
    return {...x,score,
      evidence:Number.isFinite(x.logLR)?x.logLR/Math.LN10:null,   // log10 LR, "weight of evidence"
      warnings:getDisorderWarnings(activeModifiers,x.id),
      relativePct:score*100,
      ceilingHit:false,
      lrProduct:supported?{lrProduct:Math.exp(x.logLR),logLR:x.logLR,
        nAnalytes:x.supporting.filter(s=>s.counted).length}:null};
  }));
  return{results,patterns};
}

// ─── LR PRODUCT SCORER ───────────────────────────────────────
// Computes a naive-Bayes likelihood ratio product for a disorder.
// LR_i = P(x_i | disease) / P(x_i | healthy)
//   = (matchScore + ε) / (1 − matchScore + ε)   [bounded odds ratio proxy]
// This gives the score a direct statistical interpretation:
//   LR_product > 10  → strong evidence
//   LR_product > 100 → very strong evidence
// PROVENANCE (METHOD_REFS.lrProduct): the >10 / >100 interpretive bands are the
// standard diagnostic-test likelihood-ratio thresholds (Jaeschke 1994, PMID
// 8309035); treating post-analytical interpretation as likelihood-based rather
// than cutoff-based follows CLIR (Marquardt 2012, PMID 22766634). The product
// itself is THIS TOOL'S OWN construction — it is not a published algorithm and
// has not been externally validated. Earlier revisions of this file attributed
// it to "Norris et al., JIMD 2007" and "Turgeon et al., JIMD 2014"; neither
// paper exists in PubMed, so those attributions were removed.
// NOTE: LR is computed only for analytes that were entered AND are abnormal in the
// expected direction. Missing analytes are excluded (uninformative under naive Bayes).
// RETIRED 2026-12-06: runAnalysis no longer uses this proxy. A result's
// lrProduct is now the likelihood model's own product (likelihood.js). Kept so
// scripts/calibrate-scores.mjs can still report the old figure.
export function scoreLRProduct(disorderResult){
  const eps=0.02;
  let logLR=0; let n=0;
  for(const s of disorderResult.supporting){
    const ms=s.rawMatchScore??s.matchScore;
    if(ms<=0) continue; // analyte normal → LR_i ≈ 1, no information
    const lr=(ms+eps)/(1-ms+eps);
    logLR+=Math.log(lr);
    n++;
  }
  if(n===0) return null;
  return {lrProduct: Math.exp(logLR), logLR, nAnalytes:n};
}

// ─── LEARNING ENGINE ─────────────────────────────────────────
export function isAbnormalInDir(val,analyte,dir){
  if(dir==="high") return val>analyte.hi*0.8;
  if(dir==="low")  return analyte.lo>0&&val<analyte.lo*1.2;
  return false;
}

export function computeLearnedWeights(trainingExamples){
  const confirmed=trainingExamples.filter(ex=>ex.confirmedDxId);
  if(confirmed.length===0) return {};
  const result={};
  for(const disorder of DISORDERS){
    result[disorder.id]={};
    for(const sig of disorder.signature){
      const analyte=ANALYTE_MAP[sig.id]; if(!analyte) continue;
      const hasVal=ex=>{const v=ex.values?.[sig.panel]?.[sig.id];return v!==""&&v!=null&&v!==undefined&&!isNaN(parseFloat(v));};
      const posEx=confirmed.filter(ex=>ex.confirmedDxId===disorder.id&&hasVal(ex));
      const negEx=confirmed.filter(ex=>ex.confirmedDxId!==disorder.id&&hasVal(ex));
      const nPos=posEx.length,nNeg=negEx.length;
      if(nPos<2){result[disorder.id][sig.id]={adjustedWeight:sig.weight,lr:null,nPos,nNeg,alpha:0};continue;}
      const countAbn=arr=>arr.filter(ex=>{const v=parseFloat(ex.values[sig.panel][sig.id]);return !isNaN(v)&&isAbnormalInDir(v,analyte,sig.direction);}).length;
      const sens=(countAbn(posEx)+0.5)/(nPos+1);
      const fp=nNeg>0?(countAbn(negEx)+0.5)/(nNeg+1):0.5;
      const lr=Math.min(20,Math.max(0.05,sens/fp));
      const lrMult=Math.min(3.0,Math.max(0.2,Math.log2(lr)+1));
      const alpha=Math.min(1,(Math.min(nPos,8)/8)*(nNeg>0?Math.min(nNeg,4)/4:0.3));
      result[disorder.id][sig.id]={adjustedWeight:sig.weight*(1-alpha)+sig.weight*lrMult*alpha,lr,nPos,nNeg,alpha,sensitivity:sens,falsePos:fp};
    }
  }
  return result;
}

// ─── UTILS ───────────────────────────────────────────────────
export function initValues(){return{PAA:Object.fromEntries(PAA_ANALYTES.map(a=>[a.id,""])),UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),AC:Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),CAR:Object.fromEntries(CAR_ANALYTES.map(a=>[a.id,""])),UAG:Object.fromEntries(UAG_ANALYTES.map(a=>[a.id,""])),MISC:Object.fromEntries(MISC_ANALYTES.map(a=>[a.id,""]))}}

/**
 * Bring a stored case's values up to the full six-panel shape.
 *
 * A stored case is not guaranteed to carry every panel: the seeded demo cases
 * only ever held PAA, and a case saved by an older build (or imported from
 * anywhere else) can be missing panels too. Consumers index panels directly —
 * `Object.values(values[p.id])` in the CaseEditor panel tabs, for one — so a
 * missing panel was a TypeError that blanked the whole editor the moment such a
 * case was opened. Normalising on load is the fix: absent panels become empty,
 * absent analytes become "", and unknown ids are dropped rather than carried
 * into scoring.
 */
export function normalizeValues(stored){
  const out=initValues();
  for(const [panel,vals] of Object.entries(stored||{})){
    if(!out[panel]) continue;                       // panel this build does not know
    for(const [id,v] of Object.entries(vals||{})){
      if(!(id in out[panel])) continue;             // analyte this build does not know
      out[panel][id]=v==null?"":String(v);
    }
  }
  return out;
}

export function countEntered(v){return Object.values(v).reduce((s,p)=>s+Object.values(p||{}).filter(x=>x!=="").length,0);}

// limitsOf: caseLimits(demo, age) for the case's own limits; without it the
// general ranges are used. A value with no interval for the patient is not
// counted either way.
export function countAbnormal(v,limitsOf=(a)=>a){let n=0;for(const[p,pv]of Object.entries(v)){const al=PANEL_ANALYTES[p];if(!al)continue;for(const a0 of al){const x=parseFloat(pv[a0.id]);if(isNaN(x))continue;const a=limitsOf(a0,p);if(!a.noInterval&&(x>a.hi||(a.lo>0&&x<a.lo)))n++;}}return n;}

// ─── PREVALENCE WEIGHTING (optional) ─────────────────────────
// Prior odds from a disorder's sourced birth prevalence (disorders.js
// `incidence`, per 100,000 births) multiplied by the LR product. The LR product
// is this tool's own unvalidated construction (see scoreLRProduct), so the
// result is a PROXY for post-test odds, offered as an optional re-ordering and
// labelled as such in the UI — never as a probability of disease.
export function posteriorOdds(r){
  const inc=r.incidence, lr=r.lrProduct?.lrProduct;
  if(!inc||!(inc.per100k>0)||!(lr>0)) return null;
  const p=inc.per100k/100000;
  return (p/(1-p))*lr;
}
/** Candidates with a prevalence and an LR first, by posterior odds; the rest keep their biochemical order below. */
export function rankByPosterior(results){
  const withP=results.map(r=>({...r,posteriorOdds:posteriorOdds(r)}));
  const a=withP.filter(r=>r.posteriorOdds!=null).sort((x,y)=>y.posteriorOdds-x.posteriorOdds);
  const b=withP.filter(r=>r.posteriorOdds==null);
  return [...a,...b];
}

// DEPRECATED for display. These absolute bands were measured at 29% precision
// for "HIGH" (see SEPARATION above) and are no longer shown anywhere in the UI
// or on reports. Kept only so scripts/calibrate-scores.mjs can keep reporting
// the old metric alongside the new one.
export function confLevel(s){if(s>=0.4)return{label:"HIGH",cls:"text-red-700 bg-red-50 border-red-300"};if(s>=0.2)return{label:"MODERATE",cls:"text-amber-700 bg-amber-50 border-amber-300"};if(s>=0.08)return{label:"LOW",cls:"text-blue-700 bg-blue-50 border-blue-300"};return{label:"TRACE",cls:"text-slate-500 bg-slate-50 border-slate-200"};}
