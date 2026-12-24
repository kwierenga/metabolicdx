// Build src/validation/published-cases.json from extracted case reports.
//
// Input: a folder holding cases-*.json (one patient per entry, each value with
// the number and unit as printed and a verbatim quote) and txt/<pmid>.txt (the
// paper's text). Nothing is taken on trust:
//
//   • a value is kept only if its quote is an exact substring of the paper's
//     text (whitespace runs aside) AND the printed number occurs in that quote;
//   • a unit is converted only by src/units.js, which refuses what it cannot do;
//   • a unit whose micro sign was lost in text extraction ("mol/L", "lM") is
//     repaired to µmol/L only for an analyte this app reports in µmol/L, and the
//     value is marked `unitRepaired` so the repair is visible;
//   • samples taken on treatment, post mortem, or from dried blood spots (a
//     different matrix from the plasma intervals the engine uses) are listed
//     under `excluded` with the reason, not silently dropped.
//
//   node scripts/import-published-cases.mjs <folder> [--write]
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANALYTE_MAP, DISORDER_MAP, PANEL_ANALYTES } from "../src/analytes.js";
import { convertToPanelUnit, roundConverted, UNITS } from "../src/units.js";
import { parsePrintedAge } from "../src/validation/published.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] || ".");
const write = process.argv.includes("--write");
const squash = (s) => String(s).replace(/\s+/g, " ").trim();

const textCache = {};
const textOf = (pmid) => {
  if (!(pmid in textCache)) { const f = resolve(dir, "txt", `${pmid}.txt`); textCache[pmid] = existsSync(f) ? squash(readFileSync(f, "utf8")) : null; }
  return textCache[pmid];
};

/** The printed unit, with a lost micro sign restored where that is the only reading. */
function readUnit(printedUnit, analyte) {
  const raw = String(printedUnit ?? "").replace(/\(.*?\)/g, "").trim();
  const microLost = /^(�|l)?mol\/l$/i.test(raw) || /^lM$/.test(raw) || /^FLM$/i.test(raw);
  if (microLost) return analyte.unit === UNITS.UMOL_L ? { unit: UNITS.UMOL_L, repaired: true } : { unit: null, why: `unit "${raw}" lost its prefix and ${analyte.id} is not a µmol/L analyte` };
  if (/^�mol\/mmol crea/i.test(raw)) return analyte.unit === UNITS.MMOL_MOL_CR ? { unit: UNITS.UMOL_MMOL_CR, repaired: true } : { unit: null, why: `unit "${raw}" unreadable` };
  if (/^mg\/100\s*ml$/i.test(raw)) return { unit: "mg/dL" };
  return { unit: raw };
}

const SAMPLE_EXCLUDE = [/blood spot/i, /newborn screen/i, /post.?mortem/i, /\bcsf\b/i];
const out = { cases: [], excluded: [], generated: null };
let nValues = 0, nKept = 0;
const why = {};
const bump = (k) => { why[k] = (why[k] || 0) + 1; };

for (const f of readdirSync(dir).filter((x) => /^cases-.*\.json$/.test(x)).sort()) {
  const j = JSON.parse(readFileSync(resolve(dir, f), "utf8"));
  for (const c of j.cases) {
    const text = textOf(c.pmid);
    const base = { pmid: String(c.pmid), disorderId: c.disorderId, caseLabel: c.caseLabel };
    if (!c.disorderId || !DISORDER_MAP[c.disorderId]) { out.excluded.push({ ...base, reason: "disorder not in the catalogue" }); continue; }
    if (!text) { out.excluded.push({ ...base, reason: "paper text not on disk" }); continue; }
    if (c.treatedAtSampling === true) { out.excluded.push({ ...base, reason: "sample taken on treatment" }); continue; }
    const conf = c.confirmation || {};
    if (!conf.quote || !text.includes(squash(conf.quote))) { out.excluded.push({ ...base, reason: "confirmation quote not found in the paper" }); continue; }

    const values = [], dropped = [];
    for (const v of c.values || []) {
      nValues++;
      const drop = (reason) => { dropped.push({ analyteId: v.analyteId, printed: `${v.printedValue} ${v.printedUnit}`, reason }); bump(reason.split(":")[0]); };
      const analyte = ANALYTE_MAP[v.analyteId];
      if (!analyte || !PANEL_ANALYTES[v.panel]?.some((a) => a.id === v.analyteId)) { drop("analyte not on that panel"); continue; }
      const where = `${v.matrix ?? ""} ${v.sample ?? ""}`;
      if (SAMPLE_EXCLUDE.some((re) => re.test(where))) { drop("matrix: dried blood spot, screening or post-mortem sample"); continue; }
      const q = squash(v.quote || "");
      if (!q || !text.includes(q)) { drop("quote not found in the paper"); continue; }
      const numStr = String(v.printedValue).replace(/,/g, "").replace(/^[<>≤≥~]\s*/, "");
      const num = Number(numStr);
      if (!Number.isFinite(num) || /^[<>≤≥]/.test(String(v.printedValue).trim())) { drop("not a plain number"); continue; }
      if (!q.replace(/,/g, "").includes(numStr)) { drop("number not in its quote"); continue; }
      const u = readUnit(v.printedUnit, analyte);
      if (!u.unit) { drop("unit: " + u.why); continue; }
      const conv = convertToPanelUnit(analyte, num, u.unit);
      if (!conv.ok) { drop("unit: " + conv.reason); continue; }
      values.push({ panel: v.panel, analyteId: v.analyteId, matrix: v.matrix ?? null,
        printedValue: String(v.printedValue), printedUnit: String(v.printedUnit), refPrinted: v.refPrinted ?? null,
        value: roundConverted(conv.value), unit: analyte.unit,
        ...(conv.converted ? { converted: `×${Number(conv.factor.toPrecision(5))} from ${conv.from}` } : {}),
        ...(u.repaired ? { unitRepaired: true } : {}),
        quote: v.quote });
      nKept++;
    }
    if (!values.length) { out.excluded.push({ ...base, reason: "no usable value", dropped }); continue; }
    out.cases.push({ ...base, diseaseAsPrinted: c.diseaseAsPrinted ?? null, age: c.age ?? null, ageMonths: parsePrintedAge(c.age),
      sex: c.sex ?? null, confirmation: { type: conf.type, quote: conf.quote },
      treatedAtSampling: c.treatedAtSampling ?? "unknown", values, ...(dropped.length ? { dropped } : {}), notes: c.notes ?? null });
  }
}
out.cases.sort((a, b) => a.disorderId.localeCompare(b.disorderId) || a.pmid.localeCompare(b.pmid) || String(a.caseLabel).localeCompare(String(b.caseLabel)));
const disorders = new Set(out.cases.map((c) => c.disorderId));
console.log(`cases kept ${out.cases.length} (excluded ${out.excluded.length}); values kept ${nKept} of ${nValues}; disorders ${disorders.size}`);
console.log("dropped values by reason:", JSON.stringify(why, null, 1));
console.log("excluded cases by reason:", JSON.stringify(out.excluded.reduce((m, e) => (m[e.reason] = (m[e.reason] || 0) + 1, m), {})));
if (write) {
  const dest = resolve(HERE, "../src/validation/published-cases.json");
  mkdirSync(dirname(dest), { recursive: true });
  out.generated = new Date().toISOString().slice(0, 10);
  writeFileSync(dest, JSON.stringify(out, null, 1) + "\n");
  console.log("wrote", dest);
}
