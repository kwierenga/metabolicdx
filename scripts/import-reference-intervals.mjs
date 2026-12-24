// Build src/reference-intervals.json from published, quoted reference intervals.
//
// Input: a folder holding ri.json (sources + one row per analyte and age band,
// each with a verbatim quote of the table row) and ri-sources/<pmid>.txt (the
// retrieved text of each source). A row is kept only if its quote is an exact
// substring of its source text (whitespace runs aside), both limits occur in
// the quote, and the unit is the app's unit for that analyte.
//
// ADOPTION is decided here, in the open, not in the scorer. A row is `adopted`
// (used for scoring) only when the rule table below says so; every other row is
// kept as a published comparison with the reason it is not used. Changing what
// the engine scores against means changing ADOPT and re-running this script.
//
//   node scripts/import-reference-intervals.mjs <folder> [--write]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANALYTE_MAP, PANEL_ANALYTES } from "../src/analytes.js";
import { normalizeUnit } from "../src/units.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] || ".");
const squash = (s) => String(s).replace(/\s+/g, " ").trim();

// ── Adoption rules ───────────────────────────────────────────
// Wen 2025 (PMID 40469518): 2,901 healthy fasting children, LC-MS/MS, CLSI
// EP28-A3c non-parametric 2.5–97.5. Adopted from 28 days to 12 years, except:
//   • the neonatal band — arginine 1.1–17.6, methionine 4.2–17.8 and histidine
//     18–68 µmol/L sit far from other published neonatal ranges, and one source
//     is not enough to move neonatal limits on;
//   • Arg, Orn, Glu, Gln, Asp in every band — the protocol allowed up to 2 h
//     before centrifugation, and the pattern (low Arg and Gln, high Orn, Glu
//     and Asp) is what arginase and glutamine deamidation in a standing sample
//     produce.
// Serum acylcarnitines (Ueyanagi 2026) are adopted ONLY for a plasma/serum
// acylcarnitine panel (forMatrix "plasma", chosen by the user on the AC tab):
// one 0–6 y band from hospital outpatients, which is a weaker reference
// population than Wen's, but the only serum/plasma source read. Decided
// 2026-12-24 when the user asked for both blood-spot and plasma scoring.
// Nothing else is adopted: the dried-blood-spot source covers only a few
// analytes (the app's own AC limits already sit on the blood-spot scale),
// the ammonia source covers hospitalised neonates in their first week only, and
// the homocysteine source is an indirect immunoassay study.
const PREANALYTICAL = new Set(["Arg", "Orn", "Glu", "Gln", "Asp"]);
function adoption(row) {
  if (row.pmid === "40469518") {
    if (PREANALYTICAL.has(row.analyteId)) return { adopted: false, why: "pre-analytical doubt: up to 2 h before centrifugation; arginase and deamidation artefact likely" };
    if (row.ageHiMonths <= 1) return { adopted: false, why: "neonatal band not adopted on a single source" };
    return { adopted: true };
  }
  if (row.pmid === "41897644") return { adopted: true, forMatrix: "plasma" };
  if (row.pmid === "37841769") return { adopted: false, why: "dried blood spot, not plasma" };
  if (row.pmid === "32445380") return { adopted: false, why: "hospitalised neonates, first week of life only" };
  if (row.pmid === "18503765") return { adopted: false, why: "indirect study of hospital patients by immunoassay" };
  return { adopted: false, why: "no adoption rule" };
}

const j = JSON.parse(readFileSync(resolve(dir, "ri.json"), "utf8"));
const texts = {};
const textOf = (pmid) => (texts[pmid] ??= existsSync(resolve(dir, "ri-sources", `${pmid}.txt`)) ? squash(readFileSync(resolve(dir, "ri-sources", `${pmid}.txt`), "utf8")) : null);

const out = { generated: null, sources: [], intervals: [] };
const dropped = {};
for (const r of j.intervals) {
  const drop = (why) => { dropped[why] = (dropped[why] || 0) + 1; };
  const a = ANALYTE_MAP[r.analyteId];
  if (!a || !PANEL_ANALYTES[r.panel]?.some((x) => x.id === r.analyteId)) { drop("analyte not on that panel"); continue; }
  const text = textOf(r.pmid);
  const q = squash(r.quote || "");
  if (!text || !q || !text.includes(q)) { drop("quote not found in the source"); continue; }
  const lo = Number(r.lo), hi = Number(r.hi);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo) || lo < 0) { drop("limits not a valid pair"); continue; }
  if (!q.includes(String(r.lo)) || !q.includes(String(r.hi))) { drop("limits not in the quote"); continue; }
  if (normalizeUnit(r.unit) !== a.unit) { drop(`unit ${r.unit} is not the app's ${a.unit}`); continue; }
  if (!Number.isFinite(r.ageLoMonths) || !Number.isFinite(r.ageHiMonths) || !(r.ageHiMonths > r.ageLoMonths)) { drop("age band not usable"); continue; }
  const ad = adoption(r);
  out.intervals.push({ panel: r.panel, analyteId: r.analyteId, pmid: String(r.pmid), ageBand: r.ageBand,
    ageLoMonths: r.ageLoMonths, ageHiMonths: r.ageHiMonths, sex: r.sex ?? "both", lo, hi, unit: a.unit,
    matrix: r.matrix ?? null, n: r.n ?? null, adopted: ad.adopted, ...(ad.forMatrix ? { forMatrix: ad.forMatrix } : {}),
    ...(ad.adopted ? {} : { notAdopted: ad.why }), quote: r.quote });
}
const used = new Set(out.intervals.map((i) => i.pmid));
out.sources = j.sources.filter((s) => used.has(String(s.pmid))).map((s) => ({ pmid: String(s.pmid), citation: s.citation, doi: s.doi ?? null,
  matrix: s.matrix, method: s.method, population: s.population, n: s.n, percentiles: s.percentiles, fasting: s.fasting ?? null,
  license: s.license ?? null, table: s.table ?? null, notes: s.notes ?? null }));

const adopted = out.intervals.filter((i) => i.adopted);
console.log(`intervals kept ${out.intervals.length} of ${j.intervals.length}; adopted for scoring ${adopted.length} (${new Set(adopted.map((i) => i.analyteId)).size} analytes)`);
console.log("dropped:", JSON.stringify(dropped));
console.log("not adopted:", JSON.stringify(out.intervals.filter((i) => !i.adopted).reduce((m, i) => (m[i.notAdopted] = (m[i.notAdopted] || 0) + 1, m), {}), null, 1));
if (process.argv.includes("--write")) {
  out.generated = new Date().toISOString().slice(0, 10);
  const dest = resolve(HERE, "../src/reference-intervals.json");
  writeFileSync(dest, JSON.stringify(out, null, 1) + "\n");
  console.log("wrote", dest);
}
