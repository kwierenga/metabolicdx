// The likelihood model's behaviour, pinned.
//
// These test the PROPERTIES the model is supposed to have (likelihood.js header),
// not particular numbers: the parameters are stated assumptions and may be
// replaced by sourced values, but these properties must survive that.
//
// Run: npm test
import { describe, it, expect } from "vitest";
import {
  markerEvidence, mustBeNormalEvidence, combineEvidence, evidenceGroup, sensitivityForWeight,
  specificityClass, referenceModel, LIKELIHOOD_ASSUMPTIONS, RATIO_BASE, SAME_ANALYTE,
} from "../likelihood.js";
import { runAnalysis, initValues } from "../scoring.js";
import { ANALYTE_MAP } from "../analytes.js";

const A = (id) => ANALYTE_MAP[id];
const ev = (id, mult, direction = "high", weight = 3) => {
  const a = A(id);
  return markerEvidence({ analyte: a, val: (direction === "high" ? a.hi : a.lo) * mult, direction, weight });
};

describe("one marker", () => {
  it("argues for the disorder when abnormal in the expected direction, more so the further out", () => {
    const at2 = ev("Phe", 2), at5 = ev("Phe", 5), at20 = ev("Phe", 20);
    expect(at2.lr).toBeGreaterThan(1);
    expect(at5.lr).toBeGreaterThan(at2.lr);
    expect(at20.lr).toBeGreaterThanOrEqual(at5.lr);   // plateau: more extreme is never less disease-like
  });

  it("argues against the disorder when measured and normal, bounded by the sensitivity", () => {
    const mid = markerEvidence({ analyte: A("Phe"), val: 55, direction: "high", weight: 3 });
    expect(mid.lr).toBeLessThan(1);
    expect(mid.lr).toBeGreaterThanOrEqual(1 - mid.sens);
    // A weight-1 marker being normal says much less than a weight-3 marker being normal.
    const weak = markerEvidence({ analyte: A("Phe"), val: 55, direction: "high", weight: 1 });
    expect(weak.lr).toBeGreaterThan(mid.lr);
  });

  it("is weak evidence either way at the reference limit itself", () => {
    // A value sitting on the limit is common without disease and unusually mild
    // with it, so it leans slightly against — never decisively.
    const at = ev("Phe", 1);
    expect(at.lr).toBeGreaterThan(0.2);
    expect(at.lr).toBeLessThan(5);
  });

  it("gives a pathognomonic analyte more weight than a non-specific one for the same elevation", () => {
    expect(specificityClass("SA", "high")).toBe("pathognomonic");
    expect(specificityClass("Lactic", "high")).toBe("nonspecific");
    expect(ev("SA", 10).lr).toBeGreaterThan(ev("Lactic", 10).lr * 5);
  });

  it("handles low markers, including an undetectable value", () => {
    const low = ev("Cit", 0.2, "low");
    expect(low.lr).toBeGreaterThan(1);
    const zero = markerEvidence({ analyte: A("Cit"), val: 0, direction: "low", weight: 3 });
    expect(zero.lr).toBeGreaterThan(1);
    expect(Number.isFinite(zero.logLR)).toBe(true);
  });

  it("returns null where there is no limit to be beyond", () => {
    expect(markerEvidence({ analyte: A("MMA"), val: 0.1, direction: "low", weight: 2 })).toBeNull();   // floor is 0
  });

  it("prefers a sourced sensitivity or specificity over the assumed tier, and says which it used", () => {
    const assumed = ev("Phe", 3);
    const sourced = markerEvidence({ analyte: A("Phe"), val: A("Phe").hi * 3, direction: "high", weight: 3,
      sens: { value: 0.6, ref: "some-ref" }, spec: { value: 0.9999, ref: "other-ref" } });
    expect(assumed.sensSource).toBe("assumed");
    expect(sourced.sens).toBe(0.6);
    expect(sourced.sensSource).toBe("some-ref");
    expect(sourced.floor).toBeCloseTo(0.0001);
    expect(sourced.specSource).toBe("other-ref");
  });

  it("stays finite for any positive value", () => {
    for (const v of [1e-6, 0.01, 1, 50, 1e4, 1e8]) {
      const e = markerEvidence({ analyte: A("C3"), val: v, direction: "high", weight: 2 });
      expect(Number.isFinite(e.logLR), `C3 = ${v}`).toBe(true);
    }
  });
});

describe("assumptions", () => {
  it("are monotone and declared as assumptions", () => {
    expect(sensitivityForWeight(3)).toBeGreaterThan(sensitivityForWeight(2));
    expect(sensitivityForWeight(2)).toBeGreaterThan(sensitivityForWeight(1));
    expect(sensitivityForWeight(2.5)).toBeGreaterThan(sensitivityForWeight(2));
    const f = LIKELIHOOD_ASSUMPTIONS.specificityFloor;
    expect(f.pathognomonic).toBeLessThan(f.specific);
    expect(f.specific).toBeLessThan(f.ordinary);
    expect(f.ordinary).toBeLessThan(f.nonspecific);
    for (const k of ["sensitivityByWeight", "specificityFloor", "disease"]) expect(LIKELIHOOD_ASSUMPTIONS[k].basis).toMatch(/assumed/);
  });

  it("derive the reference distribution from the interval, with the limits at the 2.5th and 97.5th centiles", () => {
    const r = referenceModel(A("Phe"));
    expect(Math.exp(r.mu)).toBeCloseTo(Math.sqrt(A("Phe").lo * A("Phe").hi), 6);
    expect(r.mu + 2.5706 * r.scale).toBeCloseTo(Math.log(A("Phe").hi), 6);
  });
});

describe("correlated markers are counted once", () => {
  it("groups a ratio with its numerator, and two assays of one analyte", () => {
    expect(evidenceGroup("C3C2")).toBe("C3");
    expect(evidenceGroup("C3Gly")).toBe("C3");
    expect(evidenceGroup("tHcy")).toBe("Hcy");
    expect(evidenceGroup("CarFree")).toBe("C0");
    expect(evidenceGroup("Phe")).toBe("Phe");
    for (const id of [...Object.keys(RATIO_BASE), ...Object.values(RATIO_BASE), ...Object.keys(SAME_ANALYTE), ...Object.values(SAME_ANALYTE)])
      if (id !== "C14_1C12_1") expect(ANALYTE_MAP[id], `unknown analyte ${id}`).toBeTruthy();
  });

  it("takes the strongest positive and the strongest negative member of a group", () => {
    const { logLR, counted } = combineEvidence([{ id: "C3", logLR: 5 }, { id: "C3C2", logLR: 4 }, { id: "C3Gly", logLR: -1 }, { id: "Gly", logLR: 2 }]);
    expect(logLR).toBeCloseTo(5 - 1 + 2);
    expect([...counted].sort()).toEqual(["C3", "C3Gly", "Gly"]);
  });
});

describe("an analyte a disorder requires to be normal", () => {
  it("is neutral when normal and counts against when abnormal, within a bound", () => {
    expect(mustBeNormalEvidence({ analyte: A("Orotic"), val: 2 }).lr).toBe(1);
    const e = mustBeNormalEvidence({ analyte: A("Orotic"), val: 500 });
    expect(e.lr).toBeLessThan(1);
    expect(e.lr).toBeGreaterThanOrEqual(0.05);
  });
});

describe("what the form of the model buys", () => {
  const run = (over) => { const v = initValues(); for (const [p, o] of Object.entries(over)) Object.assign(v[p], o); return runAnalysis(v).results; };

  it("does not reward a disorder for markers that were not measured", () => {
    // Same abnormal value; entering an unrelated NORMAL analyte must not change a disorder that does not list it.
    const a = run({ PAA: { Phe: "900" } }).find((r) => r.id === "PKU");
    const b = run({ PAA: { Phe: "900" }, AC: { C8: "0.1" } }).find((r) => r.id === "PKU");
    expect(b.logLR).toBeCloseTo(a.logLR, 9);
  });

  it("counts a measured, normal core marker against the disorder", () => {
    const without = run({ PAA: { Tyr: "400" } }).find((r) => r.id === "TYR1");
    const withNormalSA = run({ PAA: { Tyr: "400" }, UOA: { SA: "0.2" } }).find((r) => r.id === "TYR1");
    expect(withNormalSA.logLR).toBeLessThan(without.logLR);
  });

  it("lets a decisive marker decide: succinylacetone puts tyrosinaemia I ahead of types II and III", () => {
    const r = run({ PAA: { Tyr: "400" }, UOA: { SA: "20" } });
    expect(r[0].id).toBe("TYR1");
    expect(r[0].leadRatio).toBeGreaterThan(100);
  });

  it("records per-marker evidence on every entered marker", () => {
    const pku = run({ PAA: { Phe: "900", Tyr: "30" } }).find((r) => r.id === "PKU");
    for (const m of pku.supporting) {
      expect(Number.isFinite(m.logLR)).toBe(true);
      expect(typeof m.counted).toBe("boolean");
    }
    expect(pku.lrProduct.lrProduct).toBeCloseTo(Math.exp(pku.logLR), 6);
  });

  it("offers no candidate when nothing entered is abnormal", () => {
    const r = run({ PAA: { Phe: "55", Tyr: "70", Leu: "110" } });
    expect(r.filter((x) => x.score > 0)).toEqual([]);
  });
});

describe("sourced magnitude (mild vs gross)", () => {
  const tHcy = A("tHcy");
  const lr = (val, magnitude, weight = 1) => markerEvidence({ analyte: tHcy, val, direction: "high", weight, magnitude }).lr;
  const mild = { typical: 30, upper: 60, ref: ["test"] };
  const gross = { typical: 100, ref: ["test"] };

  it("a bounded marker favours values near its typical value and counts against values far beyond its bound", () => {
    expect(lr(30, mild)).toBeGreaterThan(lr(30, undefined));
    expect(lr(300, mild)).toBeLessThan(1);
  });

  it("an unbounded marker with a high typical value keeps the plateau but weighs mild values less", () => {
    expect(lr(25, gross, 3)).toBeLessThan(lr(25, undefined, 3));
    expect(lr(400, gross, 3)).toBeGreaterThanOrEqual(lr(150, gross, 3));
  });

  it("separates MAT I/III from CBS deficiency by how far homocysteine is raised", () => {
    const rank = (hcy) => {
      const v = initValues(); v.PAA.Met = "800"; v.MISC.tHcy = String(hcy);
      return runAnalysis(v, [], null, null, 120, null).results.filter((r) => r.score > 0).map((r) => r.disorder?.id ?? r.id);
    };
    const mildly = rank(25), grossly = rank(200);
    expect(mildly.indexOf("MAT1A")).toBeLessThan(mildly.indexOf("CBS"));
    expect(grossly.indexOf("CBS")).toBeLessThan(grossly.indexOf("MAT1A"));
  });
});
