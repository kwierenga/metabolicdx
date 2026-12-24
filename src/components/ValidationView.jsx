// Methods & Validation.
//
// Every figure on this page is read from src/validation/results.json, which
// scripts/validate-engine.mjs writes. Nothing here is typed by hand, so the page
// cannot claim an accuracy the engine did not measure. validation.test.js fails
// if the file is older than the engine that produced the current ranking.
import results from "../validation/results.json";
import RI from "../reference-intervals.json";
import { LIKELIHOOD_ASSUMPTIONS as A } from "../likelihood.js";
import { SEPARATION_LEVELS } from "../scoring.js";
import { REVISED_AFTER_REVIEW } from "../validation/published.js";

const REVISED = new Set(REVISED_AFTER_REVIEW.flatMap((r) => r.ids));

const pct = (a, n) => (n ? `${Math.round((100 * a) / n)}%` : "—");

function Row({ label, s, note }) {
  if (!s) return null;
  return (
    <tr className="border-t border-slate-100">
      <td className="py-2 pr-3 align-top">
        <div className="font-semibold text-slate-800">{label}</div>
        {note && <div className="text-[11px] text-slate-500 leading-snug">{note}</div>}
      </td>
      <td className="py-2 px-2 text-right font-mono align-top">{s.n}</td>
      <td className="py-2 px-2 text-right font-mono align-top">{s.likelihood.first} <span className="text-slate-400">({pct(s.likelihood.first, s.n)})</span></td>
      <td className="py-2 px-2 text-right font-mono align-top">{s.likelihood.top3} <span className="text-slate-400">({pct(s.likelihood.top3, s.n)})</span></td>
      <td className="py-2 px-2 text-right font-mono align-top text-slate-400">{s.legacy.first} ({pct(s.legacy.first, s.n)})</td>
      <td className="py-2 pl-2 text-right font-mono align-top text-slate-400">{s.legacy.top3} ({pct(s.legacy.top3, s.n)})</td>
    </tr>
  );
}

function Bands({ title, bands, note }) {
  if (!bands?.length) return null;
  return (
    <div className="flex-1 min-w-[260px]">
      <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">{title}</div>
      <table className="w-full text-xs">
        <thead><tr className="text-left text-slate-400"><th className="font-semibold py-1">Leader's lead</th><th className="font-semibold text-right">Profiles</th><th className="font-semibold text-right">Leader correct</th></tr></thead>
        <tbody>
          {bands.map((b) => (
            <tr key={b.label} className="border-t border-slate-100">
              <td className="py-1">{b.label}</td>
              <td className="py-1 text-right font-mono">{b.n}</td>
              <td className="py-1 text-right font-mono">{b.n ? `${b.correct} (${pct(b.correct, b.n)})` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {note && <p className="text-[11px] text-slate-500 mt-1 leading-snug">{note}</p>}
    </div>
  );
}

const Card = ({ title, children }) => (
  <section className="bg-white border border-slate-200 rounded-xl px-5 py-4">
    <h2 className="text-sm font-bold text-slate-800 mb-2">{title}</h2>
    <div className="text-xs text-slate-700 leading-relaxed space-y-2">{children}</div>
  </section>
);

export default function ValidationView() {
  const S = results.sets;
  const pub = S.published;
  const adopted = RI.intervals.filter((i) => i.adopted);
  const adoptedAnalytes = [...new Set(adopted.filter((i) => i.panel === "PAA").map((i) => i.analyteId))];
  const adoptedAC = [...new Set(adopted.filter((i) => i.panel === "AC").map((i) => i.analyteId))];
  const perSource = RI.sources.map((s) => {
    const rows = RI.intervals.filter((i) => i.pmid === s.pmid);
    const used = rows.filter((i) => i.adopted);
    return { ...s, rows: rows.length, used: used.length, bands: [...new Set(used.map((i) => i.ageBand))],
      reasons: [...new Set(rows.filter((i) => !i.adopted).map((i) => i.notAdopted))] };
  });
  return (
    <div className="max-w-screen-lg mx-auto px-5 py-5 space-y-4">
      <div>
        <h1 className="text-lg font-bold text-slate-800">Methods &amp; Validation</h1>
        <p className="text-xs text-slate-500">How the differential is ranked, what that rests on, and how often it is right. Measured {results.generated} on engine {results.engineVersion}, knowledge base {results.kbVersion}.</p>
      </div>

      <Card title="How the ranking works">
        <p>For each disorder the engine asks, of every value you entered: how much more probable is this value if the patient has the disorder than if they do not? That ratio is the marker's likelihood ratio (LR). The LRs multiply into the disorder's combined LR, and disorders are ranked by it.</p>
        <ul className="list-disc pl-5 space-y-1">
          <li>A marker that was <b>not measured</b> counts for nothing. A disorder gains no advantage from having few markers.</li>
          <li>A marker that was measured and is <b>normal</b> counts against the disorder, more strongly the more consistently the disorder shows it.</li>
          <li>An abnormal value is credited to the disorders that explain it, so a decisive marker (succinylacetone, orotic acid, alloisoleucine) decides.</li>
          <li>A ratio and its own numerator, or two assays of one analyte, are counted once.</li>
        </ul>
        <p>The badge on the leading disorder states how many times better it explains the entered values than the next candidate. It is not a probability of disease.</p>
      </Card>

      <Card title="What is sourced and what is assumed">
        <p>The method — combining likelihood ratios — is standard (Jaeschke 1994, PMID 8309035; Marquardt 2012, PMID 22766634). The numbers that go into it are <b>not published values</b>. No source gives a likelihood ratio for each of this tool's marker–disorder pairs, and none has been invented. These are the modelling assumptions, stated in full:</p>
        <table className="w-full text-xs">
          <tbody>
            <tr className="border-t border-slate-100"><td className="py-1.5 pr-3 font-semibold align-top w-48">Sensitivity</td><td className="py-1.5">How often a disorder shows a marker, taken from the marker's weight in the knowledge base: weight 3 → {A.sensitivityByWeight[3] * 100}%, weight 2 → {A.sensitivityByWeight[2] * 100}%, weight 1 → {A.sensitivityByWeight[1] * 100}%. Assumed.</td></tr>
            <tr className="border-t border-slate-100"><td className="py-1.5 pr-3 font-semibold align-top">Specificity</td><td className="py-1.5">The chance that someone without the disorder has a grossly abnormal value for another reason, by analyte class: pathognomonic {A.specificityFloor.pathognomonic * 100}%, specific {A.specificityFloor.specific * 100}%, ordinary {A.specificityFloor.ordinary * 100}%, non-specific {A.specificityFloor.nonspecific * 100}%. Assumed.</td></tr>
            <tr className="border-t border-slate-100"><td className="py-1.5 pr-3 font-semibold align-top">Values in disease</td><td className="py-1.5">One generic shape for every marker: typically about {A.disease.high.typicalFold}× the upper limit (or one-{A.disease.low.typicalFold === 3 ? "third" : `${A.disease.low.typicalFold}th`} of the lower limit), and never less disease-like for being more extreme. Assumed; not fitted to any disorder. The exception is a marker whose typical value in the disorder is published: it is scored against that value, and where the source gives an upper bound, a value far beyond it counts against the disorder. So far only homocysteine carries one (CBS: typically above 100 µmol/L; MAT I/III: mildly raised, at most about 60 µmol/L).</td></tr>
            <tr className="border-t border-slate-100"><td className="py-1.5 pr-3 font-semibold align-top">Values without disease</td><td className="py-1.5">Derived from the reference interval, with heavy tails. It is exactly as well sourced as the interval is — see below.</td></tr>
            <tr className="border-t border-slate-100"><td className="py-1.5 pr-3 font-semibold align-top">Birth prevalence</td><td className="py-1.5">Sourced for the disorders that show a prevalence chip; used only when "Weight by birth prevalence" is switched on.</td></tr>
          </tbody>
        </table>
        <p>Because the inputs are assumptions, the likelihood ratios themselves should not be quoted. What can be relied on is the measurement below.</p>
      </Card>

      <Card title="How often is the leading disorder the right one?">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-slate-400">
              <th className="font-semibold py-1">Test set</th><th className="font-semibold text-right px-2">Profiles</th>
              <th className="font-semibold text-right px-2">Ranked first</th><th className="font-semibold text-right px-2">In top 3</th>
              <th className="font-semibold text-right px-2">Previous engine: first</th><th className="font-semibold text-right pl-2">top 3</th>
            </tr>
          </thead>
          <tbody>
            <Row label="Published patients" s={pub} note={pub ? `Values transcribed from ${pub.papers} case reports and series; every value carries a verbatim quote from its paper. Covers ${pub.disorders} of the ${results.catalogue} disorders in the catalogue.` : null} />
            <Row label="Published patients in whom a core marker was reported" s={S.publishedCore} note="The subset in which at least one marker the knowledge base weights 2 or 3 for the confirmed disorder was actually printed. A case that reports only an ammonia cannot be ranked by anyone." />
            <Row label="Textbook vignettes" s={S.textbook} note="Hand-written classic presentations. They show the engine behaves as a clinician expects; they are not patients." />
            <Row label="One profile per disorder, from its own signature" s={S.signature} note="Internal consistency only — the engine marking its own homework. Disorders that share a signature cannot all rank first." />
          </tbody>
        </table>
        {pub && <p className="pt-1"><b>Read the first two rows as the real result.</b> On published patients the engine places the confirmed disorder first in {pct(pub.likelihood.first, pub.n)} of cases and within the first three in {pct(pub.likelihood.top3, pub.n)}. It is a list of candidates to consider, not a diagnosis.</p>}
        {REVISED_AFTER_REVIEW.length > 0 && <div className="pt-1 text-amber-800"><p><b>Not an independent test for every disorder.</b> The entries below were corrected after their published patients had been examined. Each correction comes from a different paper, but the published results for these disorders (marked * in the table by disorder) now flatter the engine:</p><ul className="list-disc pl-5">{REVISED_AFTER_REVIEW.map((r) => <li key={r.ids.join()}>{r.ids.join(", ")} ({r.date}): {r.change}. Source: {r.source}.</li>)}</ul></div>}
      </Card>

      <Card title="Can the leader's lead be trusted?">
        <p>The bands shown on a result ({SEPARATION_LEVELS.map((l) => l.label.toLowerCase()).join(", ")}) describe how far ahead the leader is. Whether a large lead means a correct leader was measured twice:</p>
        <div className="flex flex-wrap gap-6">
          <Bands title="Published patients" bands={pub?.bands} note="Real cases, usually with only a few values reported." />
          <Bands title="Internal profiles" bands={S.internal?.bands} note="Vignettes and signature profiles: a ceiling, not a calibration." />
        </div>
      </Card>

      {pub?.byDisorder && (
        <Card title={`Published patients by disorder (${pub.disorders} of ${results.catalogue} disorders)`}>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-slate-400"><th className="font-semibold py-1">Disorder</th><th className="font-semibold text-right px-2">Patients</th><th className="font-semibold text-right px-2">Core marker reported</th><th className="font-semibold text-right px-2">Ranked first</th><th className="font-semibold text-right pl-2">In top 3</th></tr></thead>
            <tbody>
              {pub.byDisorder.map((d) => (
                <tr key={d.id} className="border-t border-slate-100">
                  <td className="py-1">{d.name ?? d.id}{REVISED.has(d.id) ? " *" : ""}</td>
                  <td className="py-1 px-2 text-right font-mono">{d.n}</td>
                  <td className="py-1 px-2 text-right font-mono">{d.core}</td>
                  <td className="py-1 px-2 text-right font-mono">{d.first}</td>
                  <td className="py-1 pl-2 text-right font-mono">{d.top3}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>The remaining {results.catalogue - pub.disorders} disorders have no published patient in the set yet, so nothing on this page speaks for them.</p>
        </Card>
      )}

      <Card title="Reference intervals">
        <p>Most reference intervals in this tool are laboratory-convention values whose origin is not traced to a publication. {adopted.length > 0 && <>The exceptions: <b>{adoptedAnalytes.length} plasma amino acids</b> are scored against published intervals when the patient's age is known and falls in a covered band{adoptedAC.length > 0 && <>, and when the acylcarnitine sample type is set to plasma/serum, <b>{adoptedAC.length} acylcarnitines</b> are scored against published serum intervals for 0–6 years (from hospital outpatients, a weaker reference group). In that setting an acylcarnitine with no published interval for the patient's age is shown but not scored</>}. Every adopted limit is stored with the table row it was read from.</>}</p>
        <table className="w-full text-xs">
          <thead><tr className="text-left text-slate-400"><th className="font-semibold py-1">Source</th><th className="font-semibold text-right px-2">Intervals read</th><th className="font-semibold text-right px-2">Used for scoring</th></tr></thead>
          <tbody>
            {perSource.map((s) => (
              <tr key={s.pmid} className="border-t border-slate-100 align-top">
                <td className="py-1.5 pr-2">
                  <div>{s.citation}. PMID {s.pmid}.</div>
                  <div className="text-[11px] text-slate-500">{s.matrix}; {s.population}; {s.percentiles}.</div>
                  {s.used > 0 && <div className="text-[11px] text-emerald-700">Used for: {s.bands.join("; ")}.</div>}
                  {s.reasons.map((r) => <div key={r} className="text-[11px] text-amber-700">Not used: {r}.</div>)}
                </td>
                <td className="py-1.5 px-2 text-right font-mono">{s.rows}</td>
                <td className="py-1.5 px-2 text-right font-mono">{s.used}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p><b>Not sourced:</b> every urine organic acid and acylglycine, the carnitine fractions, guanidinoacetate and creatine, the blood-spot acylcarnitine limits, plasma acylcarnitines after age 6 or outside the {adoptedAC.length} species above, and every amino acid outside 28 days–12 years. The papers that hold age-banded values for these are not open access and were not read. Use your own laboratory's intervals where they differ.</p>
      </Card>
    </div>
  );
}
