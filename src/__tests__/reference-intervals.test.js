// Sourced reference intervals.
//
// reference-intervals.json is written by scripts/import-reference-intervals.mjs
// from quoted table rows. These tests keep the file honest (every row traceable,
// every adoption explained) and pin how the scorer uses it: a sourced interval
// applies only inside its own age band, and never without a known age.
//
// Run: npm test
import { describe, it, expect } from "vitest";
import RI from "../reference-intervals.json";
import { ANALYTE_MAP, PANEL_ANALYTES } from "../analytes.js";
import { getAgeAdjustedLimits, resolveAnalyteLimits, sourcedInterval, runAnalysis, initValues, caseLimits, countAbnormal } from "../scoring.js";

const squash = (s) => String(s).replace(/\s+/g, " ").trim();

describe("the interval table", () => {
  it("names real analytes, in the app's unit, with a quote that holds both limits", () => {
    expect(RI.intervals.length).toBeGreaterThan(0);
    const pmids = new Set(RI.sources.map((s) => s.pmid));
    for (const r of RI.intervals) {
      const tag = `${r.analyteId} ${r.ageBand} PMID ${r.pmid}`;
      expect(PANEL_ANALYTES[r.panel]?.some((a) => a.id === r.analyteId), tag).toBe(true);
      expect(r.unit, tag).toBe(ANALYTE_MAP[r.analyteId].unit);
      expect(pmids.has(r.pmid), `${tag}: source missing`).toBe(true);
      expect(r.hi, tag).toBeGreaterThan(r.lo);
      expect(r.lo, tag).toBeGreaterThanOrEqual(0);
      expect(r.ageHiMonths, tag).toBeGreaterThan(r.ageLoMonths);
      const q = squash(r.quote);
      expect(q.includes(String(r.lo)) && q.includes(String(r.hi)), `${tag}: limits not in quote "${q}"`).toBe(true);
    }
  });

  it("gives every source a citation, a population and a percentile definition", () => {
    for (const s of RI.sources) {
      expect(s.pmid).toMatch(/^\d{6,9}$/);
      for (const k of ["citation", "matrix", "population", "percentiles"]) expect(String(s[k] ?? "").length, `PMID ${s.pmid} ${k}`).toBeGreaterThan(3);
    }
  });

  it("explains every row it does not adopt", () => {
    for (const r of RI.intervals) if (!r.adopted) expect(String(r.notAdopted ?? "").length, `${r.analyteId} ${r.ageBand}`).toBeGreaterThan(10);
  });

  it("adopts only plasma intervals (serum only for the plasma/serum AC setting), and at most one per analyte and age", () => {
    const adopted = RI.intervals.filter((r) => r.adopted);
    for (const r of adopted) {
      const m = String(r.matrix).toLowerCase();
      if (r.forMatrix === "plasma") expect(m, `${r.analyteId} ${r.ageBand}`).toMatch(/plasma|serum/);
      else expect(m, `${r.analyteId} ${r.ageBand}`).toContain("plasma");
      expect(m).not.toContain("blood spot");
    }
    const by = {};
    for (const r of adopted) (by[`${r.panel}:${r.analyteId}`] ??= []).push(r);
    for (const [k, rows] of Object.entries(by)) {
      rows.sort((a, b) => a.ageLoMonths - b.ageLoMonths);
      for (let i = 1; i < rows.length; i++) expect(rows[i].ageLoMonths, `${k}: overlapping age bands`).toBeGreaterThanOrEqual(rows[i - 1].ageHiMonths);
    }
  });
});

describe("how the scorer uses it", () => {
  const anyAdopted = RI.intervals.find((r) => r.adopted);

  it("applies a sourced interval inside its age band and records where it came from", () => {
    const mid = (anyAdopted.ageLoMonths + anyAdopted.ageHiMonths) / 2;
    const a = getAgeAdjustedLimits(ANALYTE_MAP[anyAdopted.analyteId], anyAdopted.panel, mid);
    expect(a.lo).toBe(anyAdopted.lo);
    expect(a.hi).toBe(anyAdopted.hi);
    expect(a.refSource).toEqual({ pmid: anyAdopted.pmid, ageBand: anyAdopted.ageBand });
  });

  it("does not apply one when the age is unknown, or outside every adopted band", () => {
    const base = ANALYTE_MAP[anyAdopted.analyteId];
    expect(sourcedInterval(anyAdopted.panel, anyAdopted.analyteId, null)).toBeNull();
    expect(resolveAnalyteLimits(base, anyAdopted.panel, null, null)).toBe(base);
    const adult = getAgeAdjustedLimits(base, anyAdopted.panel, 40 * 12);
    expect(adult.refSource).toBeUndefined();
    expect(adult.hi).toBe(base.hi);
  });

  it("never applies a row that was not adopted", () => {
    for (const r of RI.intervals.filter((x) => !x.adopted)) {
      const mid = (r.ageLoMonths + r.ageHiMonths) / 2;
      const got = sourcedInterval(r.panel, r.analyteId, mid);
      if (got) expect(got.adopted, `${r.analyteId} ${r.ageBand}`).toBe(true);   // a different, adopted row may cover the same age
    }
  });
});

describe("acylcarnitine sample type", () => {
  const C16 = ANALYTE_MAP.C16;
  it("keeps the blood-spot limits unless plasma/serum is chosen", () => {
    expect(resolveAnalyteLimits(C16, "AC", 36, { acMatrix: "dbs" }).hi).toBe(C16.hi);
    expect(resolveAnalyteLimits(C16, "AC", 36, null).hi).toBe(C16.hi);
  });
  it("uses the published serum interval for plasma/serum inside its age band", () => {
    const lim = resolveAnalyteLimits(C16, "AC", 36, { acMatrix: "plasma" });
    expect(lim.hi).toBeLessThan(C16.hi / 5);
    expect(lim.refSource.pmid).toBe("41897644");
  });
  it("does not score a plasma concentration it has no interval for, rather than borrow a blood-spot limit", () => {
    expect(resolveAnalyteLimits(C16, "AC", 240, { acMatrix: "plasma" }).noInterval).toBe(true);
    expect(resolveAnalyteLimits(C16, "AC", null, { acMatrix: "plasma" }).noInterval).toBe(true);
    const v = initValues(); v.AC.C4 = "5";
    const scad = runAnalysis(v, [], null, null, 240, { acMatrix: "plasma" }).results.find((r) => r.id === "SCAD");
    expect(scad?.score ?? 0).toBe(0);
  });
  it("never applies the newborn blood-spot covariate model to plasma", () => {
    const lim = resolveAnalyteLimits(ANALYTE_MAP.C3, "AC", 0.1, { acMatrix: "plasma", ageHours: 48, birthWeightG: 3200 });
    expect(lim.covariateAdjusted).toBeUndefined();
  });
  it("counts abnormal values against the case's own limits, as the scoring does", () => {
    const v = initValues(); v.AC.C16 = "1";        // normal on a blood spot, ~10x a serum limit
    const plasma3y = caseLimits({ acMatrix: "plasma", ageYears: "3" }, "3 years");
    expect(countAbnormal(v)).toBe(0);
    expect(countAbnormal(v, plasma3y)).toBe(1);
    // No serum interval after age 6: shown, but neither normal nor abnormal.
    const plasma20y = caseLimits({ acMatrix: "plasma" }, "20 years");
    expect(plasma20y(ANALYTE_MAP.C16, "AC").noInterval).toBe(true);
    expect(countAbnormal(v, plasma20y)).toBe(0);
  });
  it("reads pattern criteria against the case's own limits, so plasma acylcarnitines need a serum interval", () => {
    const v = initValues(); v.AC.C3 = "8";   // C3 alone: ratios keep their limits in plasma, as in the scoring
    const ids = (age, cov) => runAnalysis(v, [], null, null, age, cov).patterns.map((p) => p.id);
    expect(ids(36, { acMatrix: "dbs" })).toContain("intoxication");
    expect(ids(36, { acMatrix: "plasma" })).toContain("intoxication");      // above the serum interval
    expect(ids(240, { acMatrix: "plasma" })).not.toContain("intoxication"); // no serum interval at 20 y
  });
});
