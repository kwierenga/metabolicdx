// Textbook profiles whose top differential is not in clinical doubt.
//
// golden.test.js pins six. These add the classic presentations of the common
// organic acidaemias, urea cycle defects, fatty-acid oxidation disorders and a
// few single-marker disorders, written as multiples of the reference limits so
// they survive a reference-interval edit. They are vignettes, not patients.
//
// Three kinds of expectation:
//   top          — the disorder must rank first
//   within       — it must rank inside the first N (shared biochemistry)
//   above        — disorder A must outrank disorder B (a known discriminator)
//
// `fails` marks a vignette the engine gets WRONG. It runs as it.fails: the suite
// stays green while the gap is on record, and the day the engine starts ranking
// it correctly the test fails loudly so the marker can be promoted.
// Six were recorded on 2026-11-13, all one mechanism: the weighted score
// rewarded a disorder for having two or three markers that were all entered,
// and nothing made a pathognomonic marker decisive. The likelihood model
// (likelihood.js, 2026-12-06) ranks all six correctly, so none is marked now.
//
// Run: npm test
import { describe, it, expect } from "vitest";
import { runAnalysis } from "../scoring.js";
import { CASES, profile, rankOf } from "../fixtures/textbook-profiles.js";

describe("textbook profiles rank as a clinician would expect", () => {
  for (const c of CASES) {
    const run = c.fails ? it.fails : it;
    run(c.fails ? `${c.name} — KNOWN GAP: ${c.fails}` : c.name, () => {
      const { results } = runAnalysis(profile(c.profile));
      const ids = results.slice(0, 5).map((r) => `${r.id}(${r.score.toFixed(2)})`).join(" > ");
      if (c.top) expect(results[0]?.id, `top 5: ${ids}`).toBe(c.top);
      if (c.within) {
        const k = rankOf(results, c.within.id);
        expect(k, `${c.within.id} not found`).toBeGreaterThanOrEqual(0);
        expect(k, `${c.within.id} ranked ${k + 1}; top 5: ${ids}`).toBeLessThan(c.within.rank);
      }
      if (c.above) {
        const [a, b] = c.above;
        const ka = rankOf(results, a), kb = rankOf(results, b);
        expect(ka, `${a} not found`).toBeGreaterThanOrEqual(0);
        expect(ka < kb || kb < 0, `${a} (rank ${ka + 1}) should outrank ${b} (rank ${kb + 1}); top 5: ${ids}`).toBe(true);
      }
    });
  }

  it("records the known gaps explicitly, so a fix is noticed", () => {
    expect(CASES.filter((c) => c.fails).length).toBe(0);
  });
});
