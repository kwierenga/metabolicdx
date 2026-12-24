// How often is the leader the right disorder?
//
// Runs both rankings — the likelihood model (src/likelihood.js, the live one)
// and the legacy weighted score it replaced — over three sets and reports the
// same figures for each:
//
//   textbook    hand-written vignettes (src/fixtures/textbook-profiles.js)
//   signature   one profile per disorder, generated from its own signature —
//               internal consistency only: the engine marking its own homework
//   published   patient values transcribed from case reports, each carrying a
//               verbatim quote from the paper (src/validation/published-cases.json)
//               — the only set that says anything about real patients
//
// The published set is also reported for the subset "core marker measured":
// cases in which at least one marker the knowledge base weights 2 or 3 for the
// confirmed disorder was actually reported. A case that prints only an ammonia
// cannot be ranked by anyone; the subset asks the fairer question.
//
//   node scripts/validate-engine.mjs            # print
//   node scripts/validate-engine.mjs --detail   # plus every profile not ranked first
//   node scripts/validate-engine.mjs --write    # also write src/validation/results.json (shown on the site)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAnalysis, initValues, FAMILY_OF, SEPARATION_LEVELS, ENGINE_VERSION } from "../src/scoring.js";
import { DISORDERS, KB_VERSION } from "../src/disorders.js";
import { ANALYTE_MAP, DISORDER_MAP } from "../src/analytes.js";
import { CASES as TEXTBOOK, profile } from "../src/fixtures/textbook-profiles.js";
import { caseToValues } from "../src/validation/published.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const detail = process.argv.includes("--detail");

function signatureProfile(d) {
  const v = initValues(); let n = 0;
  for (const m of d.signature ?? []) {
    if (!v[m.panel] || !(m.id in v[m.panel])) continue;
    const a = ANALYTE_MAP[m.id] ?? {};
    // A marker with a sourced typical magnitude is entered at that value, not at 5×.
    if (m.magnitude?.typical > 0) { v[m.panel][m.id] = String(m.magnitude.typical); n++; }
    else if (m.direction === "high" && a.hi > 0) { v[m.panel][m.id] = String(a.hi * 5); n++; }
    else if (m.direction === "low" && a.lo > 0) { v[m.panel][m.id] = String(a.lo * 0.1); n++; }
  }
  return n ? v : null;
}

const sameAnswer = (lead, truth) => lead === truth || (FAMILY_OF[lead] && FAMILY_OF[lead] === FAMILY_OF[truth]);

function evaluate(it) {
  const { results } = runAnalysis(it.values, [], null, null, it.ageMonths ?? null, it.covariates ?? null);
  const lik = results.filter((r) => r.score > 0);
  const legacy = [...results].filter((r) => r.legacyScore > 0).sort((a, b) => b.legacyScore - a.legacyScore);
  const pos = (list) => list.findIndex((r) => r.id === it.truth) + 1;
  const lead = lik[0];
  return {
    label: it.label, truth: it.truth, core: it.core ?? null,
    likelihood: pos(lik), legacy: pos(legacy),
    likelihoodTop: lik.slice(0, 3).map((r) => r.id), legacyTop: legacy.slice(0, 3).map((r) => r.id),
    leadRatio: lead ? lead.leadRatio : null,
    leadCorrect: lead ? sameAnswer(lead.id, it.truth) : false,
  };
}

function summarise(rows) {
  const n = rows.length;
  const t = (k) => ({ first: rows.filter((r) => r[k] === 1).length, top3: rows.filter((r) => r[k] >= 1 && r[k] <= 3).length,
    mrr: n ? +(rows.reduce((s, r) => s + (r[k] ? 1 / r[k] : 0), 0) / n).toFixed(3) : 0 });
  return { n, likelihood: t("likelihood"), legacy: t("legacy") };
}

/** Is the leader right, by how far ahead it is? Uses the bands the UI shows. */
function bands(rows) {
  const out = [];
  const withLead = rows.filter((r) => r.leadRatio != null);
  const sole = withLead.filter((r) => !Number.isFinite(r.leadRatio));
  if (sole.length) out.push({ label: "SOLE CANDIDATE", n: sole.length, correct: sole.filter((r) => r.leadCorrect).length });
  let upper = Infinity;
  for (const l of SEPARATION_LEVELS) {
    const sel = withLead.filter((r) => Number.isFinite(r.leadRatio) && r.leadRatio >= l.min && r.leadRatio < upper);
    out.push({ label: l.label, min: l.min, n: sel.length, correct: sel.filter((r) => r.leadCorrect).length });
    upper = l.min;
  }
  const none = rows.filter((r) => r.leadRatio == null).length;
  if (none) out.push({ label: "no candidate", n: none, correct: 0 });
  return out;
}

const sets = {};
sets.textbook = TEXTBOOK.filter((c) => c.top || c.within).map((c) => ({ label: c.name, truth: c.top ?? c.within.id, values: profile(c.profile) }));
sets.signature = DISORDERS.map((d) => ({ label: d.id, truth: d.id, values: signatureProfile(d) })).filter((x) => x.values);
const pubFile = resolve(HERE, "../src/validation/published-cases.json");
if (existsSync(pubFile)) {
  const pub = JSON.parse(readFileSync(pubFile, "utf8"));
  sets.published = pub.cases.map((c) => {
    const cv = caseToValues(c);
    const sig = DISORDER_MAP[c.disorderId]?.signature ?? [];
    const core = c.values.some((v) => sig.some((s) => s.weight >= 2 && s.panel === v.panel && s.id === v.analyteId));
    return { label: `${c.disorderId} · PMID ${c.pmid} · ${c.caseLabel}`, truth: c.disorderId, pmid: c.pmid, values: cv.values, ageMonths: cv.ageMonths, covariates: cv.covariates, n: cv.used, core };
  }).filter((x) => x.n > 0);
}

const report = { generated: new Date().toISOString().slice(0, 10), engineVersion: ENGINE_VERSION, kbVersion: KB_VERSION, sets: {} };
const print = (name, s) => {
  console.log(`\n${name}: ${s.n} profiles`);
  console.log("  ranking      first        in top 3     mean reciprocal rank");
  for (const k of ["likelihood", "legacy"]) {
    const t = s[k]; const pc = (x) => (s.n ? (100 * x / s.n).toFixed(0) : "0").padStart(3) + "%";
    console.log(`  ${k.padEnd(11)} ${String(t.first).padStart(3)}/${s.n} ${pc(t.first)}   ${String(t.top3).padStart(3)}/${s.n} ${pc(t.top3)}   ${t.mrr.toFixed(3)}`);
  }
};
for (const [name, items] of Object.entries(sets)) {
  const rows = items.map(evaluate);
  const s = summarise(rows);
  report.sets[name] = { ...s, bands: bands(rows) };
  print(name, s);
  if (name === "published") {
    const core = rows.filter((r) => r.core);
    const sc = summarise(core);
    report.sets.publishedCore = { ...sc, bands: bands(core) };
    print("published, core marker measured", sc);
    const by = {};
    for (const r of rows) { const b = (by[r.truth] ??= { id: r.truth, name: DISORDER_MAP[r.truth]?.name, n: 0, first: 0, top3: 0, core: 0 }); b.n++; if (r.core) b.core++; if (r.likelihood === 1) b.first++; if (r.likelihood >= 1 && r.likelihood <= 3) b.top3++; }
    report.sets.published.byDisorder = Object.values(by).sort((a, b) => a.id.localeCompare(b.id));
    report.sets.published.disorders = Object.keys(by).length;
    report.sets.published.papers = new Set(items.map((i) => i.pmid)).size;
    report.sets.published.rows = rows.map((r) => ({ label: r.label, truth: r.truth, core: r.core, rank: r.likelihood, top: r.likelihoodTop }));
  }
  console.log("  leader's lead    profiles   leader correct");
  for (const b of report.sets[name].bands) console.log(`  ${b.label.padEnd(16)} ${String(b.n).padStart(6)} ${String(b.correct).padStart(12)}`);
  if (detail) for (const r of rows) if (r.likelihood !== 1)
    console.log(`    ${r.label.slice(0, 64).padEnd(64)} likelihood #${r.likelihood || "-"} (${r.likelihoodTop.join(">")})  legacy #${r.legacy || "-"} (${r.legacyTop.join(">")})`);
}
// The internal check the separation bands in scoring.js quote: textbook + signature together.
const internal = [...sets.textbook, ...sets.signature].map(evaluate);
report.sets.internal = { ...summarise(internal), bands: bands(internal) };
console.log(`\ninternal (textbook + signature), ${internal.length} profiles — the figures quoted in scoring.js SEPARATION_LEVELS:`);
for (const b of report.sets.internal.bands) console.log(`  ${b.label.padEnd(16)} ${String(b.n).padStart(6)} ${String(b.correct).padStart(12)}`);
report.catalogue = DISORDERS.length;

if (process.argv.includes("--write")) {
  const dest = resolve(HERE, "../src/validation/results.json");
  writeFileSync(dest, JSON.stringify(report, null, 1) + "\n");
  console.log("\nwrote", dest);
}
