// The validation set and the figures the site shows from it.
//
// Three guarantees:
//   1. every published case is well-formed and every value is traceable — a
//      quote, the number inside the quote, a unit the app knows;
//   2. where the paper texts are on disk (they are gitignored, so not in CI),
//      every quote really is in its paper;
//   3. src/validation/results.json — the only source of the accuracy figures on
//      the Methods & Validation page and in the separation notes — matches what
//      the engine produces NOW. Change the engine or the knowledge base without
//      re-running `node scripts/validate-engine.mjs --write` and this fails.
//
// Run: npm test
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import published from "../validation/published-cases.json";
import results from "../validation/results.json";
import { caseToValues, parsePrintedAge } from "../validation/published.js";
import { runAnalysis, SEPARATION_LEVELS, ENGINE_VERSION } from "../scoring.js";
import { ANALYTE_MAP, DISORDER_MAP, PANEL_ANALYTES } from "../analytes.js";

const squash = (s) => String(s).replace(/\s+/g, " ").trim();

describe("published cases", () => {
  it("are well-formed and name real disorders and analytes", () => {
    expect(published.cases.length).toBeGreaterThan(0);
    for (const c of published.cases) {
      const tag = `PMID ${c.pmid} ${c.caseLabel}`;
      expect(c.pmid, tag).toMatch(/^\d{6,9}$/);
      expect(DISORDER_MAP[c.disorderId], `${tag}: disorder ${c.disorderId}`).toBeTruthy();
      expect(["molecular", "enzymatic", "both", "biochemical"], tag).toContain(c.confirmation.type);
      expect(c.confirmation.quote.length, tag).toBeGreaterThan(10);
      expect(c.treatedAtSampling, tag).not.toBe(true);
      expect(c.values.length, tag).toBeGreaterThan(0);
      for (const v of c.values) {
        const a = ANALYTE_MAP[v.analyteId];
        expect(PANEL_ANALYTES[v.panel]?.some((x) => x.id === v.analyteId), `${tag}: ${v.panel}.${v.analyteId}`).toBe(true);
        expect(v.unit, `${tag}: ${v.analyteId} unit`).toBe(a.unit);
        expect(Number.isFinite(v.value) && v.value >= 0, `${tag}: ${v.analyteId} value`).toBe(true);
        expect(v.quote.length, `${tag}: ${v.analyteId} quote`).toBeLessThanOrEqual(240);
        // The printed number must be inside the quote that vouches for it.
        expect(squash(v.quote).replace(/,/g, ""), `${tag}: ${v.analyteId}`).toContain(String(v.printedValue).replace(/,/g, ""));
      }
    }
  });

  it("carry no duplicate patient", () => {
    const keys = published.cases.map((c) => `${c.pmid}|${c.caseLabel}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // The paper texts are a local, gitignored cache (licences vary per article).
  const TEXT_DIR = process.env.MDX_CASE_TEXTS || "";
  const haveTexts = TEXT_DIR && existsSync(TEXT_DIR);
  it.skipIf(!haveTexts)("quote their papers verbatim (needs MDX_CASE_TEXTS=<folder of <pmid>.txt>)", () => {
    let checked = 0;
    for (const c of published.cases) {
      const f = resolve(TEXT_DIR, `${c.pmid}.txt`);
      if (!existsSync(f)) continue;
      const text = squash(readFileSync(f, "utf8"));
      expect(text.includes(squash(c.confirmation.quote)), `PMID ${c.pmid} ${c.caseLabel}: confirmation quote`).toBe(true);
      for (const v of c.values) { expect(text.includes(squash(v.quote)), `PMID ${c.pmid} ${c.caseLabel}: ${v.analyteId}`).toBe(true); checked++; }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("turn into engine input without loss", () => {
    for (const c of published.cases) expect(caseToValues(c).used).toBe(c.values.length);
  });
});

describe("printed ages", () => {
  it("are read in months", () => {
    expect(parsePrintedAge("3 years")).toBe(36);
    expect(parsePrintedAge("19-month-old")).toBe(19);
    expect(parsePrintedAge("5 days")).toBeCloseTo(5 / 30);
    expect(parsePrintedAge("2 yr 6 mo")).toBe(30);
    expect(parsePrintedAge("newborn")).toBe(0);
    expect(parsePrintedAge(null)).toBeNull();
    expect(parsePrintedAge("adult")).toBeNull();
  });
});

describe("the figures shown on the site", () => {
  it("were produced by this engine version", () => {
    expect(results.engineVersion).toBe(ENGINE_VERSION);
  });

  it("match what the engine does now on the published cases", () => {
    let first = 0, top3 = 0, n = 0;
    for (const c of published.cases) {
      const cv = caseToValues(c);
      if (!cv.used) continue;
      n++;
      const ranked = runAnalysis(cv.values, [], null, null, cv.ageMonths, cv.covariates).results.filter((r) => r.score > 0);
      const pos = ranked.findIndex((r) => r.id === c.disorderId);
      if (pos === 0) first++;
      if (pos >= 0 && pos < 3) top3++;
    }
    expect({ n, first, top3 }).toEqual({ n: results.sets.published.n, first: results.sets.published.likelihood.first, top3: results.sets.published.likelihood.top3 });
  });

  it("are the figures the separation notes quote", () => {
    // Each band's note states "N of M" from the internal check; it must be the measured pair.
    for (const l of SEPARATION_LEVELS) {
      const b = results.sets.internal.bands.find((x) => x.label === l.label);
      expect(b, l.label).toBeTruthy();
      expect(l.note, l.label).toContain(`${b.correct} of ${b.n}`);
    }
  });
});
