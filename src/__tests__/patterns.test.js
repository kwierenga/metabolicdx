// The pattern alerts' numbers. Every criterion is either "beyond this patient's
// reference limit" (caseLimits, as the scoring) or a disease-level cut-off in
// PATTERN_CUTOFFS that names its paper and quotes it. Sourced 2026-12-25.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PATTERN_CUTOFFS, detectPatterns } from "../patterns.js";
import { REFERENCES } from "../references.js";
import { ANALYTE_MAP } from "../analytes.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const squash = (s) => s.replace(/\s+/g, " ").replace(/ ([,/])/g, "$1").replace(/([/]) /g, "$1").trim();
const ids = (ev, ...rest) => detectPatterns(ev, null, ...rest).map((p) => p.id);

describe("pattern cut-offs are sourced", () => {
  for (const [key, c] of Object.entries(PATTERN_CUTOFFS)) {
    it(`${key} names a known analyte, a reference and a quote containing its number`, () => {
      expect(ANALYTE_MAP[c.id], `unknown analyte ${c.id}`).toBeTruthy();
      expect(c.ref?.length).toBeGreaterThan(0);
      for (const k of c.ref) expect(REFERENCES[k], `unknown ref ${k}`).toBeTruthy();
      expect(c.quote).toMatch(new RegExp(`\\b${String(c.value).replace(".", "\\.")}\\b`));
    });
    // The quote must be in the paper. Full texts are gitignored, so this runs
    // where they exist (the maintainer's machine) and is skipped elsewhere.
    const copy = REFERENCES[c.ref[0]]?.localCopy;
    const path = copy && resolve(ROOT, copy);
    it.skipIf(!path || !existsSync(path) || !/\.txt$/.test(path))(`${key}: quote is in ${copy}`, () => {
      expect(squash(readFileSync(path, "utf8"))).toContain(squash(c.quote));
    });
  }
});

describe("pattern criteria use the case's limits", () => {
  it("judges a value against the limits it is given, not a fixed number", () => {
    const ev = { PAA: { Gln: "750" } };                      // below the general 800
    expect(ids(ev)).not.toContain("proximal_ucd");
    const tight = (a) => (a.id === "Gln" ? { ...a, hi: 700 } : a);
    expect(ids(ev, tight)).toContain("proximal_ucd");
  });
  it("never counts a value with no interval for the patient", () => {
    const none = (a) => ({ ...a, noInterval: true });
    expect(ids({ UOA: { MCA: "50" } }, none)).not.toContain("intoxication");
  });
  it("keeps fixed AC cut-offs off a plasma sample but applies others", () => {
    expect(ids({ PAA: { Phe: "900" } }, undefined, { acMatrix: "plasma" })).toContain("phe_tyr_axis");
  });
  it("shows the source of a literature cut-off on the hit", () => {
    const p = detectPatterns({ PAA: { Phe: "900" } }, null).find((x) => x.id === "phe_tyr_axis");
    const hit = p.hits.find((h) => /600/.test(h.label));
    expect(hit.basis.join(" ")).toMatch(/PMID 29025426/);
  });
});
