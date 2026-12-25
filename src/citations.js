// Verification state for the knowledge base's free-text literature references.
//
// The narratives carry ~1,150 citation strings that were largely bulk-generated,
// so a citation cannot be assumed to describe a real paper. scripts/check-citations.mjs
// resolves every one of them against PubMed; scripts/apply-citation-provenance.mjs
// writes the outcome back as:
//
//   - a "PMID nnnnnnnn." suffix on the reference string itself, for the ones that
//     resolved cleanly — so src/disorders.js is self-describing when read directly;
//   - an entry in the generated src/citation-provenance.js for every one that did
//     not, which is what this module surfaces to the UI.
//
// A citation with no entry and an inline PMID is verified. That asymmetry is
// deliberate: the common case costs no extra bytes in the bundle.
import { CITATION_PROVENANCE } from "./citation-provenance.js";
import { citationKey, citedPmid } from "./citation-key.js";

export { citationKey, citedPmid };

/**
 * How a reference should be presented. Four levels, because "PubMed has no such
 * paper" and "PubMed has this paper but the year is off by one" are different
 * claims and collapsing them would either cry wolf or hide a fabrication.
 *
 * `wrong` is not a warning label — it is a suppression. A citation that resolves
 * to no paper is withheld outright rather than shown with a badge, because a
 * fabricated citation on the page is one a clinician can still copy into a
 * letter or a referral, and a badge does not stop that. See isWithheld().
 */
export const CITATION_LEVELS = {
  verified: { label: "verified", tone: "text-emerald-600", title: "Resolved against PubMed; the cited title matches the paper." },
  check: { label: "check details", tone: "text-amber-600", title: "The paper exists, but a bibliographic detail does not match PubMed." },
  unverified: { label: "not verified", tone: "text-slate-400", title: "Not indexed by PubMed, so it could not be confirmed either way." },
  wrong: { label: "withheld", tone: "text-rose-600", title: "This citation matches no publication in PubMed, so it is not shown and is not used as a source." },
};

/**
 * Must this reference be withheld rather than displayed?
 *
 * The bibliographic details are deliberately not rendered anywhere for these.
 * They stay in src/disorders.js only because the narrative prose cites
 * references by ordinal — dropping an entry would renumber the list and
 * mis-attribute every later claim. Maintainers get the withheld details from
 * scripts/citation-report.json, not from the UI.
 */
export const isWithheld = (raw) => citationStatus(raw).level === "wrong";

/**
 * The reference as it should be shown: without the trailing "PMID nnnnnnnn."
 * stamp, which the UI renders as a link instead of as text. Leaves a PMID that
 * appears mid-string alone — those were in the corpus already and read as part
 * of the citation.
 */
export const citationText = (raw) => String(raw ?? "").replace(/\s*PMID:?\s*\d+\.?\s*$/i, "").trim();

/**
 * A PMID the resolver only GUESSED at is worse than no PMID.
 *
 * "closest PubMed match is only a partial title match" means the pipeline could
 * not identify the paper and recorded its nearest miss. Downstream that number
 * is indistinguishable from a resolved one: it links the reference to a PubMed
 * record, and it tells the claim judge which abstract and which full text to
 * read the sentence against. PCDEF is the case that proved it — Robinson's MMBID
 * chapter carried, as its guess, the PMID of Garcia-Cazorla's Ann Neurol paper,
 * which the same disorder already cites and verifies in the next slot but one.
 * Four claims were being judged against a paper their citation does not name.
 *
 * A date mismatch is different and the PMID there is kept: a GeneReviews record
 * carries the collection's 1993 PubDate, so citing a chapter by its contribution
 * year trips the year check while naming exactly the right document.
 */
const GUESSED = /partial title match/i;

/**
 * A printed textbook chapter (OMMBID, Saudubray and the like) is not in PubMed,
 * so any PMID the resolver attached to one belongs to some other paper. The
 * GeneReviews exception above does not stretch to these: a GeneReviews chapter
 * IS a PubMed record, an OMMBID chapter never is. UMPS is the case that proved
 * it: Webster's OMMBID pyrimidine chapter was matched, as a "date mismatch", to
 * Simmonds 1980 (PMID 6775961), a case report Webster co-authored, and was
 * listed as a paper to retrieve under that PMID.
 */
const BOOK_CHAPTER = /\bIn:|\beds?\.|OMMBID|Metabolic and Molecular Bases|\bScriver\b/i;
const isBookChapter = (raw) => BOOK_CHAPTER.test(String(raw ?? "")) && !/GeneReviews/i.test(String(raw ?? ""));
export const CHAPTER_NOTE = "book chapter, not indexed by PubMed";

/**
 * Verification state for one reference string.
 * Returns `{ level, pmid, note }` — never null, so callers can render uniformly.
 */
export function citationStatus(raw) {
  const entry = CITATION_PROVENANCE[citationKey(raw)];
  const pmid = citedPmid(raw);
  if (!entry) return { level: pmid ? "verified" : "unverified", pmid, note: null };
  // Suppressing the guess must not suppress a PMID stamped into the reference
  // itself. The stamp is the stronger evidence — someone resolved that citation
  // and wrote the answer down — and a stale provenance entry from an earlier
  // pass should not outvote it. Getting this backwards stamped three citations
  // twice: they were repaired, still read as unresolved, and were repaired again.
  if (isBookChapter(raw) && entry.l !== "verified") return { level: entry.l, pmid, note: CHAPTER_NOTE };
  const resolved = entry.n && GUESSED.test(entry.n) ? pmid : entry.p ?? pmid;
  return { level: entry.l, pmid: resolved, note: entry.n ?? null };
}
