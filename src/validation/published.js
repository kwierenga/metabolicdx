// Published cases → engine input.
//
// published-cases.json holds patient values transcribed from case reports.
// Each value carries the number and unit as printed, a verbatim quote from the
// paper that contains it, and `value`: the number in this app's unit for that
// analyte (set by scripts/import-published-cases.mjs, which refuses a value it
// cannot convert). Nothing here is a vignette; nothing is inferred.
import { initValues } from "../scoring.js";

/** Age in months from the age string a paper printed, or null. */
export function parsePrintedAge(age) {
  if (!age) return null;
  const s = String(age).toLowerCase();
  if (/newborn|neonat|at birth/.test(s) && !/\d/.test(s)) return 0;
  const num = (re) => { const m = s.match(re); return m ? parseFloat(m[1]) : null; };
  const y = num(/(\d+(?:\.\d+)?)\s*-?\s*(?:y|yr|yrs|year|years)\b/);
  const mo = num(/(\d+(?:\.\d+)?)\s*-?\s*(?:mo|mos|month|months)\b/);
  const w = num(/(\d+(?:\.\d+)?)\s*-?\s*(?:w|wk|wks|week|weeks)\b/);
  const d = num(/(\d+(?:\.\d+)?)\s*-?\s*(?:d|day|days)\b/);
  const h = num(/(\d+(?:\.\d+)?)\s*-?\s*(?:h|hr|hrs|hour|hours)\b/);
  if (y == null && mo == null && w == null && d == null && h == null) return null;
  return (y ?? 0) * 12 + (mo ?? 0) + (w ?? 0) * 7 / 30 + (d ?? 0) / 30 + (h ?? 0) / 720;
}

/** Build the six-panel values object for one published case. */
export function caseToValues(c) {
  const values = initValues();
  let used = 0;
  for (const v of c.values || []) {
    if (v.value == null || !values[v.panel] || !(v.analyteId in values[v.panel])) continue;
    values[v.panel][v.analyteId] = String(v.value);
    used++;
  }
  return { values, used, ageMonths: c.ageMonths ?? parsePrintedAge(c.age) };
}
