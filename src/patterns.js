// Biochemical pattern library.
//
// Deterministic rule-based recognition of mechanistic axes (intoxication,
// energy deficiency, and so on), run in parallel with the probabilistic
// differential rather than feeding into it.
//
// WHERE THE NUMBERS COME FROM (2026-12-25). Every criterion is one of two kinds:
//   x.hi / x.lo  — above / below the reference limit for THIS patient, from the
//                  same caseLimits the scoring uses (age, sample type, newborn
//                  covariates). Its provenance is the analyte's own interval.
//   x.cut(key)   — a disease-level cut-off from PATTERN_CUTOFFS below, each with
//                  its paper and a verbatim quote. A cut-off the literature
//                  search could not source is not here, and its criterion was
//                  removed rather than kept on an invented number.
// The fixed cut-offs are blood-spot or plasma values; one on the AC panel is not
// applied to a plasma/serum acylcarnitine sample.
import { ANALYTE_MAP } from "./analytes.js";
import { REFERENCES } from "./references.js";

/** Disease-level cut-offs, each traced to the literature. */
export const PATTERN_CUTOFFS = {
  carFreePcd: { panel:"CAR", id:"CarFree", op:"<", value:5, unit:"µmol/L", ref:["magoulas-2012-pcd"],
    quote:"extremely reduced plasma free carnitine levels (<5 μM, normal 25-50 μM)" },
  hcyRemeth: { panel:"PAA", id:"Hcy", op:">", value:50, unit:"µmol/L", ref:["huemer-2017-remethylation"],
    quote:"THcy levels usually are >50 but mostly >100 μmol/L in untreated patients with remethylation disorders" },
  hcyCbs: { panel:"PAA", id:"Hcy", op:">", value:100, unit:"µmol/L", ref:["morris-2017-cbs"],
    quote:"In untreated patients with CBS deficiency, tHcy concentrations are usually above 100 μmol/L but they may be lower." },
  pheHigh: { panel:"PAA", id:"Phe", op:">", value:600, unit:"µmol/L", ref:["van-wegberg-2017-pku"],
    quote:"There is unanimity in the literature and among professionals that patients with untreated blood Phe concentrations >600 μmol/l should be treated." },
  /*@@MORE_CUTOFFS@@*/
};

const grade=(hit)=>hit.length>=2?{confidence:"definite",hits:hit}:hit.length>=1?{confidence:"probable",hits:hit}:null;


// ─── BIOCHEMICAL PATTERN LIBRARY ────────────────────────────
// Each pattern encodes a mechanistic axis used in biochemical genetics reasoning.
// Mirrors the diagnostic frameworks in ACMG/SIMD guidelines, Saudubray et al. (IEM 6th ed.),
// Cowan & Barton, and Prasun 2020 (GeneReviews MADD). Detection is deterministic rule-based,
// not probabilistic — patterns are shown when their analyte criteria are met.
// Confidence: "definite" (≥2 specific markers clearly above threshold), "probable" (1 specific + 1 supportive), "possible" (1 specific marker).

export const BIOCHEMICAL_PATTERNS = [

  // ── 1. INTOXICATION PATTERN ────────────────────────────────
  // Characteristic of organic acidemias: toxic metabolite accumulation causing
  // encephalopathy. Not a transport/energy defect — a substrate overflow problem.
  // Ref: Saudubray & Baumgartner, IEM 6th ed. 2022, Ch. 3 "Clinical approach".
  {
    id:"intoxication",
    name:"Organic acid intoxication",
    icon:"🧪",
    color:"#be123c",
    bgColor:"#fff1f2",
    borderColor:"#fecdd3",
    mechanism:"Accumulation of toxic organic acid intermediates proximal to an enzymatic block causes secondary inhibition of urea cycle enzymes (glycine elevation via ketotic hyperglycinemia mechanism), mitochondrial function, and gluconeogenesis. This is a substrate-overflow disorder, not an energy defect.",
    differentials:"Propionic acidemia (PA), Methylmalonic acidemia (MMA), Isovaleric acidemia (IVA), Multiple carboxylase deficiency (MCD)",
    detect(x){
      const hit=[];
      if(x.hi("UOA","MCA")) hit.push(x.H("Methylcitric acid ↑","high",["UOA","MCA"]));
      if(x.hi("UOA","MMA")&&x.hi("AC","C3")) hit.push(x.H("MMA↑ + C3↑","high",["UOA","MMA"],["AC","C3"]));
      if(x.hi("UOA","IVG")) hit.push(x.H("Isovalerylglycine ↑","high",["UOA","IVG"]));
      if(x.hi("AC","C3")) hit.push(x.H("C3 (propionylcarnitine) ↑","medium",["AC","C3"]));
      if(x.hi("PAA","Gly")&&(x.hi("UOA","MCA")||x.hi("AC","C3"))) hit.push(x.H("Secondary hyperglycinemia","medium",["PAA","Gly"]));
      if(x.hi("AC","C3C2")) hit.push(x.H("C3/C2 ratio ↑ (propionyl burden)","medium",["AC","C3C2"]));
      return grade(hit);
    }
  },

  // ── 2. PROXIMAL UREA-CYCLE PATTERN ────────────────────────
  // CPS1, OTC, NAGS, CA-VA: no citrulline synthesis → low Cit + NH3 accumulation
  // → Gln and Ala rise as nitrogen carriers. OTC specifically: orotic aciduria.
  // Ref: Häberle et al., J Inherit Metab Dis 2019.
  {
    id:"proximal_ucd",
    name:"Proximal urea-cycle block",
    icon:"↓",
    color:"#7c3aed",
    bgColor:"#f5f3ff",
    borderColor:"#ddd6fe",
    mechanism:"Block at or before carbamoyl phosphate synthesis (CPS1, NAGS, CA-VA) or carbamoylphosphate transfer to ornithine (OTC) prevents citrulline formation. Ammonia accumulates. Glutamine rises as the primary nitrogen buffer; alanine rises via transamination. Citrulline and arginine are depleted downstream. OTC block specifically diverts carbamoyl phosphate to pyrimidine synthesis → orotic aciduria (distinguishes OTC from CPS1/NAGS).",
    differentials:"OTC deficiency (X-linked), CPS1 deficiency, NAGS deficiency, CA-VA deficiency",
    detect(x){
      const hit=[];
      if(x.lo("PAA","Cit")) hit.push(x.H("Citrulline low","high",["PAA","Cit"]));
      if(x.hi("PAA","Gln")) hit.push(x.H("Glutamine ↑ (nitrogen buffering)","high",["PAA","Gln"]));
      if(x.hi("UOA","Orotic")&&x.lo("PAA","Cit")) hit.push(x.H("Orotic aciduria + low Cit → OTC","high",["UOA","Orotic"],["PAA","Cit"]));
      if(x.hi("PAA","Ala")&&x.hi("PAA","Gln")) hit.push(x.H("Ala↑ + Gln↑ (nitrogen overflow)","medium",["PAA","Ala"],["PAA","Gln"]));
      if(x.hi("PAA","GlnAla")) hit.push(x.H("Gln/Ala ratio ↑ (hyperammonemia axis)","medium",["PAA","GlnAla"]));
      if(x.lo("PAA","Arg")&&x.lo("PAA","Cit")) hit.push(x.H("Arg depleted (downstream of block)","medium",["PAA","Arg"],["PAA","Cit"]));
      return grade(hit);
    }
  },

  // ── 3. DISTAL UREA-CYCLE PATTERN ──────────────────────────
  // ASS1 (CITR1): Cit >> normal. ASL: ASA↑ + Cit↑. ARG1: Arg >> normal.
  // Key: orotic acid elevated (excess CP still diverted to pyrimidines).
  // Ref: Batshaw et al., Ann Neurol 1982; Summar & Tuchman 2001.
  {
    id:"distal_ucd",
    name:"Distal urea-cycle block",
    icon:"↑",
    color:"#0891b2",
    bgColor:"#ecfeff",
    borderColor:"#a5f3fc",
    mechanism:"Block distal to citrulline synthesis (ASS1, ASL, ARG1) causes accumulation of upstream intermediates: citrulline (ASS1/ASL), argininosuccinate (ASL), or arginine (ARG1). Citrulline:arginine ratio is markedly elevated in ASS1 deficiency (Cit/Arg >4, often >100). Orotic aciduria may be present (upstream CP overflow).",
    differentials:"Citrullinemia type I (ASS1), Argininosuccinic aciduria (ASL), Argininemia (ARG1)",
    detect(x){
      const hit=[];
      if(x.cut("citMarked")) hit.push(x.H(`Citrulline > ${x.val("citMarked")} µmol/L`,"high","citMarked"));
      if(x.hi("PAA","ASA")) hit.push(x.H("Argininosuccinate ↑ (pathognomonic for ASL)","high",["PAA","ASA"]));
      if(x.cut("argMarked")) hit.push(x.H(`Arginine > ${x.val("argMarked")} µmol/L (ARG1 deficiency)`,"high","argMarked"));
      if(x.cut("citArg")) hit.push(x.H(`Cit/Arg ratio > ${x.val("citArg")} (ASS1 deficiency)`,"high","citArg"));
      if(x.hi("UOA","Orotic")&&x.hi("PAA","Cit")) hit.push(x.H("Orotic aciduria + ↑Cit","medium",["UOA","Orotic"],["PAA","Cit"]));
      return grade(hit);
    }
  },

  // ── 4. FAO PATTERN — MEDIUM-CHAIN ─────────────────────────
  // MCAD prototype: C8 predominant elevation; C8/C10 > ULN; dicarboxylic aciduria.
  // Suppressed during active FAO (fasting/illness); typical presentation: hypoketotic hypoglycaemia.
  // Ref: Rinaldo et al., NEJM 1988; Waisbren et al., J Pediatr 2008 (NBS outcomes).
  {
    id:"fao_medium_chain",
    name:"Medium-chain FAO defect",
    icon:"⚡",
    color:"#d97706",
    bgColor:"#fffbeb",
    borderColor:"#fde68a",
    mechanism:"Defective β-oxidation of C8–C12 chain-length acylcarnitines. C8 accumulates disproportionately (MCAD: C8 >> C10). Medium-chain dicarboxylic acids appear in urine (overflow via ω-oxidation when mitochondrial β-oxidation is impaired). Hypoketotic hypoglycaemia is the metabolic consequence (failure to generate acetyl-CoA for ketogenesis). Urine acylglycines (hexanoylglycine, suberylglycine) are specific conjugation products.",
    differentials:"MCAD deficiency (ACADM)",
    detect(x){
      const hit=[];
      if(x.hi("AC","C8")) hit.push(x.H("C8 (octanoylcarnitine) ↑","high",["AC","C8"]));
      if(x.hi("AC","C8C10")) hit.push(x.H("C8/C10 ratio ↑ (MCAD-specific)","high",["AC","C8C10"]));
      if(x.hi("UAG","HG")) hit.push(x.H("Hexanoylglycine ↑ (MCAD-specific UAG)","high",["UAG","HG"]));
      if(x.hi("UAG","SG")) hit.push(x.H("Suberylglycine ↑ (MCAD-specific UAG)","high",["UAG","SG"]));
      if(x.hi("AC","C6")) hit.push(x.H("C6 ↑","medium",["AC","C6"]));
      if(x.hi("UOA","Adipic")&&x.hi("AC","C8")) hit.push(x.H("Dicarboxylic aciduria (Adipic) + C8↑","medium",["UOA","Adipic"],["AC","C8"]));
      if(x.hi("UOA","Suberic")&&x.hi("AC","C8")) hit.push(x.H("Suberic acid ↑ + C8↑","medium",["UOA","Suberic"],["AC","C8"]));
      return grade(hit);
    }
  },

  // ── 5. FAO PATTERN — LONG-CHAIN ───────────────────────────
  // VLCAD / LCHAD / TFP: C14:1, C14, C16, C16-OH, C18:1-OH elevated.
  // Cardiac risk (cardiomyopathy neonatal), rhabdomyolysis in older patients.
  // Ref: Strauss et al., J Inherit Metab Dis 2007 (VLCAD phenotypes).
  {
    id:"fao_long_chain",
    name:"Long-chain FAO defect",
    icon:"⚡",
    color:"#b45309",
    bgColor:"#fefce8",
    borderColor:"#fef08a",
    mechanism:"Defective mitochondrial β-oxidation of long-chain (C14–C20) acylcarnitines. VLCAD: C14:1 disproportionately elevated; C14:1/C16 ratio raised. LCHAD/TFP: 3-hydroxylated long-chain species (C16-OH, C18:1-OH, C18-OH) selectively accumulate due to the 3-hydroxyacyl-CoA dehydrogenase step being blocked within the trifunctional protein. The hydroxy-acylcarnitine profile is the discriminating feature between LCHAD and VLCAD.",
    differentials:"VLCAD deficiency (ACADVL), LCHAD/TFP deficiency (HADHA/HADHB)",
    detect(x){
      const hit=[];
      if(x.hi("AC","C14_1")) hit.push(x.H("C14:1 (tetradecenoylcarnitine) ↑","high",["AC","C14_1"]));
      if(x.hi("AC","C14_1C16")) hit.push(x.H("C14:1/C16 ratio ↑ (VLCAD-specific)","high",["AC","C14_1C16"]));
      // C14:1/C14 was dropped: no source gives it a cut-off; the literature ratio
      // is C14:1/C12:1 (Miller 2021).
      if(x.hi("AC","C16OH")) hit.push(x.H("C16-OH ↑ (LCHAD/TFP marker)","high",["AC","C16OH"]));
      if(x.hi("AC","C18_1OH")) hit.push(x.H("C18:1-OH ↑ (LCHAD/TFP marker)","high",["AC","C18_1OH"]));
      if(x.hi("AC","C16OHC16")) hit.push(x.H("C16-OH/C16 ratio ↑ (hydroxylation excess)","high",["AC","C16OHC16"]));
      if(x.hi("AC","C18OH")) hit.push(x.H("C18-OH ↑","medium",["AC","C18OH"]));
      return grade(hit);
    }
  },

  // ── 6. MULTIPLE ACYL-CoA DEHYDROGENATION PATTERN (MADD) ───
  // Prasun 2020 (GeneReviews): MADD defined by BROAD multi-chain acylcarnitine elevation
  // from C4–C16 SIMULTANEOUSLY + dicarboxylic acids (EMA is the most specific) + multi-chain UAG.
  // This is the defining differentiator from single-enzyme FAO disorders.
  {
    id:"madd_pattern",
    name:"Multiple acyl-CoA dehydrogenation (MADD)",
    icon:"⊕",
    color:"#dc2626",
    bgColor:"#fef2f2",
    borderColor:"#fecaca",
    mechanism:"Defective electron transfer from all FAD-linked acyl-CoA dehydrogenases (SCAD, MCAD, VLCAD, LCHAD, isovaleryl-CoA-DH, glutaryl-CoA-DH, sarcosine-DH) to the mitochondrial respiratory chain via ETF/ETFDH. Because ALL chain-lengths are affected simultaneously, acylcarnitines accumulate across short, medium, and long-chain species. This pan-acyl elevation is pathognomonic and distinguishes MADD from single-enzyme FAO disorders. Ethylmalonic acid (EMA) elevation is the most specific UOA marker. Late-onset riboflavin-responsive MADD (ETFDH mutations) responds dramatically to riboflavin 100–300 mg/day — this is both diagnostic and therapeutic. Ref: Prasun P, GeneReviews 2020.",
    differentials:"MADD / GA type II (ETFA, ETFB, ETFDH mutations); riboflavin-responsive late-onset MADD",
    detect(x){
      const hit=[];
      // Must have ≥3 different chain-length acylcarnitines above their limits
      const chains=["C4","C5","C6","C8","C10","C12"].filter(id=>x.hi("AC",id));
      const refs=chains.map(id=>["AC",id]);
      if(chains.length>=4) hit.push(x.H(`≥4 acylcarnitine chain-lengths ↑ (${chains.length} elevated)`,"high",...refs));
      else if(chains.length>=3) hit.push(x.H(`${chains.length} acylcarnitine chain-lengths ↑ (multi-chain pattern)`,"medium",...refs));
      if(x.hi("UOA","EMA")) hit.push(x.H("Ethylmalonic acid ↑ (most specific MADD marker)","high",["UOA","EMA"]));
      if(x.hi("UOA","Adipic")&&x.hi("UOA","Suberic")) hit.push(x.H("Dicarboxylic aciduria (adipic + suberic)","medium",["UOA","Adipic"],["UOA","Suberic"]));
      return grade(hit);
    }
  },

  // ── 7. SECONDARY CARNITINE DEPLETION PATTERN ─────────────
  // Seen in organic acidemias (PA, MMA, IVA) and FAO disorders where acyl-CoAs
  // exhaust the free carnitine pool. Distinguishable from primary carnitine deficiency
  // (PCD) where ALL acylcarnitines are low, not just free carnitine.
  {
    id:"secondary_carnitine_dep",
    name:"Secondary carnitine depletion",
    icon:"↓",
    color:"#059669",
    bgColor:"#f0fdf4",
    borderColor:"#bbf7d0",
    mechanism:"Acyl-CoA intermediates (especially propionyl-CoA in PA/MMA, or long-chain acyl-CoAs in FAO disorders) are conjugated to carnitine by carnitine acyltransferases. When the acyl-CoA load is high and sustained, free carnitine is consumed faster than it can be recycled, leading to secondary depletion. C0 (free carnitine) falls while specific acylcarnitine species are elevated. This is distinct from primary carnitine deficiency (OCTN2/SLC22A5 mutation) where free carnitine is depleted without proportional acylcarnitine elevation.",
    differentials:"Propionic acidemia, Methylmalonic acidemia, Isovaleric acidemia, MCAD, VLCAD — all can deplete carnitine secondarily",
    detect(x){
      const hit=[];
      // C0 low with elevated acylcarnitines = secondary depletion (not primary)
      const acyl=[["AC","C3"],["AC","C8"],["AC","C14_1"]].filter(([p,id])=>x.hi(p,id));
      if(acyl.length){
        if(x.lo("AC","C0")) hit.push(x.H("C0 (free carnitine) low with ↑acylcarnitines","high",["AC","C0"],...acyl));
        if(x.lo("CAR","CarFree")) hit.push(x.H("Plasma free carnitine low with ↑acylcarnitines","high",["CAR","CarFree"],...acyl));
        if(x.hi("CAR","CarRatio")) hit.push(x.H("Acyl/free ratio ↑ (esterification exceeds free pool)","high",["CAR","CarRatio"],...acyl));
        // A LOW C0/(C16+C18) as a depletion marker was dropped: no source gives it
        // (the ratio is used HIGH, for CPT1A). Literature search 2026-12-25.
      }
      return hit.length>=1?{confidence:hit.length>=2?"definite":"probable",hits:hit}:null;
    }
  },

  // ── 8. KETOLYSIS / KETOGENESIS IMPAIRMENT ─────────────────
  // BKT (ACAT1) and HSD17B10 share the same acylcarnitine + UOA signature.
  // TG and 2MAA are the discriminating markers vs general organic acid intoxication.
  {
    id:"ketolysis_impairment",
    name:"Ketolysis / terminal isoleucine catabolism block",
    icon:"🔑",
    color:"#7c3aed",
    bgColor:"#faf5ff",
    borderColor:"#e9d5ff",
    mechanism:"Impaired cleavage of acetoacetyl-CoA (beta-ketothiolase, BKT/ACAT1) or 2-methylacetoacetyl-CoA (HSD17B10) — the terminal step in ketone body utilisation and isoleucine catabolism respectively. Tiglylglycine (TG) and 2-methylacetoacetate (2MAA) are pathognomonic metabolites that do not accumulate in any other disorder. C5:1 (tiglylcarnitine) and C5-OH acylcarnitines provide the acylcarnitine correlate. Episodic ketoacidosis provoked by protein intake or illness.",
    differentials:"Beta-ketothiolase deficiency (ACAT1), 2-Methyl-3-hydroxybutyric aciduria (HSD17B10)",
    detect(x){
      const hit=[];
      if(x.hi("UOA","TG")) hit.push(x.H("Tiglylglycine ↑ (pathognomonic)","high",["UOA","TG"]));
      if(x.hi("UOA","2MAA")) hit.push(x.H("2-Methylacetoacetate ↑ (pathognomonic)","high",["UOA","2MAA"]));
      if(x.hi("AC","C5_1")) hit.push(x.H("C5:1 (tiglylcarnitine) ↑","high",["AC","C5_1"]));
      if(x.hi("AC","C5OH")&&(x.hi("UOA","TG")||x.hi("UOA","2MAA"))) hit.push(x.H("C5-OH ↑ with ketolysis markers","medium",["AC","C5OH"]));
      return grade(hit);
    }
  },

  // ── 9. MITOCHONDRIAL STRESS / ENERGY FAILURE PATTERN ──────
  // Lactic acid + pyruvate elevation; L/P ratio >25 indicates oxidative phosphorylation
  // or pyruvate dehydrogenase complex (PDHC) failure, not just secondary lactacidosis.
  // Ref: Brown & Squier, Curr Opin Neurol 2005 (L/P ratio interpretation).
  {
    id:"mito_stress",
    name:"Mitochondrial energy failure",
    icon:"⚠",
    color:"#0369a1",
    bgColor:"#eff6ff",
    borderColor:"#bfdbfe",
    mechanism:"Impaired mitochondrial oxidative phosphorylation (respiratory chain complexes I–V, PDHC, or Krebs cycle) causes pyruvate and lactate to accumulate. The lactate:pyruvate ratio (L/P) is the critical discriminator: L/P >25 suggests NADH/NAD+ imbalance from respiratory chain dysfunction or PDH deficiency; L/P <25 with elevated lactate is more consistent with secondary tissue hypoxia or non-mitochondrial causes. Succinate, fumarate elevation in urine can support a Krebs cycle enzyme defect. Amino acids (Ala elevation) reflect transamination from pyruvate accumulation.",
    differentials:"Respiratory chain disorders (Complex I–IV), PDHC deficiency, Fumarase deficiency, SSADH",
    detect(x){
      const hit=[];
      // The L/P > 25 criterion was dropped: the cut-off is published for BLOOD
      // (Debray 2007, PMID 17384007) and this ratio is computed from URINE
      // organic acids, for which no source gives one (Parikh 2015: urine lactate
      // "correlates less well" with mitochondrial disease).
      if(x.hi("UOA","Lactic")&&x.hi("UOA","Pyruvic")) hit.push(x.H("Lactic ↑ + Pyruvic ↑ (PDHC pattern)","high",["UOA","Lactic"],["UOA","Pyruvic"]));
      if(x.hi("UOA","Lactic")) hit.push(x.H("Lactic aciduria ↑","medium",["UOA","Lactic"]));
      if(x.hi("UOA","Succinic")&&x.hi("UOA","Fumaric")) hit.push(x.H("Succinate + Fumarate ↑ (Krebs cycle involvement)","medium",["UOA","Succinic"],["UOA","Fumaric"]));
      if(x.hi("PAA","Ala")&&x.hi("UOA","Lactic")) hit.push(x.H("Alanine ↑ (pyruvate-derived transamination) + lactic acid ↑","medium",["PAA","Ala"],["UOA","Lactic"]));
      return grade(hit);
    }
  },

  // ── 10. REMETHYLATION DEFECT PATTERN ──────────────────────
  // Hcy ↑ with Met LOW (or low-normal) = remethylation failure.
  // Distinguishes from CBS (transsulfuration block) where Met is HIGH.
  // Ref: Mudd et al., Am J Hum Genet 2001; Watkins & Rosenblatt, JIMD 2011.
  {
    id:"remethylation_defect",
    name:"Remethylation defect (Hcy↑, Met low)",
    icon:"↔",
    color:"#0891b2",
    bgColor:"#f0f9ff",
    borderColor:"#bae6fd",
    mechanism:"Impaired remethylation of homocysteine → methionine via the methionine synthase (MTR) or MTHFR pathways. Homocysteine accumulates while methionine is depleted or low-normal — this is the biochemical axis that distinguishes remethylation defects (MTHFR, cblC, cblE, cblG) from the transsulfuration block in CBS deficiency (where methionine is HIGH). The Met/Hcy ratio is low in remethylation defects. Methylmalonic acid is elevated in cblC/D (adenosylcobalamin also impaired); MMA is absent in MTHFR/cblE/cblG.",
    differentials:"MTHFR deficiency, cblC (MMACHC), cblD (MMADHC), cblE (MTRR), cblG (MTR)",
    detect(x){
      const hit=[];
      if(x.cut("hcyRemeth")&&x.lo("PAA","Met")) hit.push(x.H("Hcy↑ + Met low (remethylation impaired)","high","hcyRemeth",["PAA","Met"]));
      // A Met/Hcy ratio cut-off was dropped: no source gives one for plasma
      // (Huemer 2015 has newborn blood-spot centiles only).
      if(x.cut("hcyRemeth")&&x.hi("UOA","MMA")) hit.push(x.H("Hcy↑ + MMA↑ → cobalamin defect (cblC/D)","high","hcyRemeth",["UOA","MMA"]));
      if(x.cut("hcyRemeth")&&!x.hi("PAA","Met")&&!x.lo("PAA","Met")&&x.has("PAA","Met")) hit.push(x.H("Hcy ↑ with normal Met","medium","hcyRemeth",["PAA","Met"]));
      return grade(hit);
    }
  },

  // ── 11. TRANSSULFURATION BLOCK (CBS) PATTERN ─────────────
  // Classic homocystinuria: Hcy ↑↑ AND Met ↑. Both elevated = transsulfuration block.
  {
    id:"transsulfuration_block",
    name:"Transsulfuration block (Hcy↑, Met↑)",
    icon:"↑↑",
    color:"#9333ea",
    bgColor:"#fdf4ff",
    borderColor:"#f0abfc",
    mechanism:"Cystathionine beta-synthase (CBS) catalyses the first step of the transsulfuration pathway (condensation of homocysteine + serine → cystathionine). Deficiency causes both homocysteine and methionine to accumulate (methionine cannot be consumed forward via the CBS reaction, and the remethylation cycle feeds more methionine back from Hcy). This bidirectional accumulation — Hcy ↑↑ AND Met ↑↑ — is the specific biochemical signature distinguishing CBS deficiency from remethylation defects (where Met is LOW). Total Hcy >50 µmol/L in untreated classic CBS; often >100–200 µmol/L.",
    differentials:"CBS deficiency (classic homocystinuria)",
    detect(x){
      const hit=[];
      // Hcy and Met both above their limits. Morris 2017 gives no diagnostic tHcy
      // threshold ("usually above 100 … but they may be lower"), so the combination
      // uses the limits and 100 stands only as the typical untreated level.
      if(x.hi("PAA","Hcy")&&x.hi("PAA","Met")) hit.push(x.H("Hcy↑ + Met↑ (transsulfuration block)","high",["PAA","Hcy"],["PAA","Met"]));
      if(x.cut("hcyCbs")) hit.push(x.H(`Total Hcy > ${x.val("hcyCbs")} µmol/L (usual untreated CBS level)`,"medium","hcyCbs"));
      return grade(hit);
    }
  },

  // ── 12. LIVER-FAILURE MIMIC ────────────────────────────────
  // Liver disease causes secondary PAA pattern: Tyr+Phe+Met all elevated,
  // secondary UCD impairment (low Cit/Arg, elevated Gln), secondary MMA.
  // Risk: this mimics multiple genetic diagnoses simultaneously.
  {
    id:"liver_failure_mimic",
    name:"Liver-failure metabolic mimic",
    icon:"⚠",
    color:"#b45309",
    bgColor:"#fff7ed",
    borderColor:"#fed7aa",
    mechanism:"Hepatocellular dysfunction impairs the hepatic enzymes responsible for phenylalanine hydroxylation (PAH), tyrosine catabolism (TAT, HPD), methionine transsulfuration (CBS, MAT I/III), and urea cycle function. The result is simultaneous elevation of Tyr, Phe, Met — creating a pattern that superficially resembles TYR1, PKU, CBS, or UCD. CRITICAL: succinylacetone (SA) is pathognomonic for TYR1 (FAH deficiency) regardless of liver disease, and must be measured whenever this pattern is present.",
    differentials:"Acute liver failure, TYR1 (must exclude with SA), neonatal hepatitis, Wilson disease",
    detect(x){
      const hit=[];
      const tyr=x.hi("PAA","Tyr"), phe=x.hi("PAA","Phe"), met=x.hi("PAA","Met");
      if(tyr&&phe) hit.push(x.H("Tyr↑ + Phe↑ (hepatic PAH/TAT impairment)","high",["PAA","Tyr"],["PAA","Phe"]));
      if(tyr&&met) hit.push(x.H("Tyr↑ + Met↑ (hepatocellular pattern)","high",["PAA","Tyr"],["PAA","Met"]));
      if(tyr&&phe&&met) hit.push(x.H("Tyr+Phe+Met all ↑ (liver synthetic failure pattern)","high",["PAA","Tyr"],["PAA","Phe"],["PAA","Met"]));
      if(x.hi("PAA","Gln")&&tyr) hit.push(x.H("Gln↑ + Tyr↑ → secondary UCD + hepatic pattern","medium",["PAA","Gln"],["PAA","Tyr"]));
      if(x.hi("UOA","SA")) hit.push(x.H("⚠ Succinylacetone ↑ → TYR1 (not liver mimic!)","high",["UOA","SA"]));
      return grade(hit);
    }
  },

  // ── 13. PRIMARY CARNITINE DEFICIENCY PATTERN ─────────────
  // Distinct from secondary depletion: ALL carnitine species are very low
  // (no acylcarnitine accumulation because FAO is also limited by substrate delivery).
  {
    id:"primary_carnitine_def",
    name:"Primary carnitine deficiency (transport defect)",
    icon:"↓↓",
    color:"#065f46",
    bgColor:"#f0fdf4",
    borderColor:"#86efac",
    mechanism:"OCTN2 (SLC22A5) transporter deficiency prevents cellular carnitine uptake. Both free carnitine (C0) and total carnitine are depleted in plasma (<5 µmol/L in severe cases). Unlike secondary carnitine depletion, specific acylcarnitines are NOT disproportionately elevated — the absence of a specific acylcarnitine accumulation pattern alongside profound carnitine depletion is the key discriminating feature. Cardiomyopathy is the primary clinical presentation; responds dramatically to carnitine supplementation.",
    differentials:"Primary carnitine deficiency (OCTN2/SLC22A5 mutation)",
    detect(x){
      const hit=[];
      // No specific acylcarnitine above its limit (missing values do not count against).
      const noSpecificAccum=!x.hi("AC","C3")&&!x.hi("AC","C8")&&!x.hi("AC","C14_1");
      if(noSpecificAccum){
        if(x.cut("carFreePcd")) hit.push(x.H(`Free carnitine < ${x.val("carFreePcd")} µmol/L without specific acyl accumulation`,"high","carFreePcd"));
        // Total-carnitine and acylcarnitine-profile C0 cut-offs were dropped: the
        // sources give a number only for plasma FREE carnitine (Magoulas 2012,
        // Longo 2006). C0 on a profile below its own limit still counts.
        if(x.lo("AC","C0")) hit.push(x.H("C0 low without specific acyl accumulation","medium",["AC","C0"]));
      }
      return hit.length>=1?{confidence:hit.length>=2?"definite":"probable",hits:hit}:null;
    }
  },

  // ── 14. PHENYLALANINE HYDROXYLASE AXIS PATTERN ───────────
  // Phe/Tyr ratio: the fundamental BH4/PAH axis. Captures both PKU and BH4 disorders.
  {
    id:"phe_tyr_axis",
    name:"Phenylalanine hydroxylase axis disruption",
    icon:"↑",
    color:"#1d4ed8",
    bgColor:"#eff6ff",
    borderColor:"#bfdbfe",
    mechanism:"The Phe→Tyr conversion requires PAH enzyme + BH4 cofactor. Elevation of the Phe/Tyr ratio above 3 indicates impaired PAH function (whether due to PAH mutation or BH4 deficiency). Ratio >10 is characteristic of untreated classic PKU and most BH4 disorders. Important: a raised Phe/Tyr ratio alone cannot distinguish classic PKU from BH4 disorders — BH4 disorders cause identical PAA patterns but require urine pterin profiling and DHPR assay for differentiation.",
    differentials:"PKU (PAH), PTPS (PTS), DHPR (QDPR), GTPCH I (GCH1), SR deficiency (SPR)",
    detect(x){
      const hit=[];
      // The Phe/Tyr "> 10 = classic PKU" tier was dropped: no source gives it.
      if(x.hi("PAA","PheTyr")) hit.push(x.H("Phe/Tyr ratio ↑","medium",["PAA","PheTyr"]));
      if(x.cut("pheHigh")) hit.push(x.H(`Phe > ${x.val("pheHigh")} µmol/L (treatment threshold)`,"high","pheHigh"));
      if(x.hi("PAA","Phe")&&x.lo("PAA","Tyr")) hit.push(x.H("Phe↑ + Tyr↓ (PAH axis impaired)","medium",["PAA","Phe"],["PAA","Tyr"]));
      return grade(hit);
    }
  },

];

/** Where a hit's basis came from, for the tooltip on its chip. */
function basisText(b, limitsOf){
  if(typeof b==="string"){
    const c=PATTERN_CUTOFFS[b]; if(!c) return "";
    const r=REFERENCES[c.ref[0]];
    const who=r?`${(r.authors||"").split(/[ ,]/)[0]} ${r.year}${r.pmid?`, PMID ${r.pmid}`:""}`:c.ref[0];
    return `${ANALYTE_MAP[c.id]?.name||c.id} ${c.op} ${c.value}${c.unit?` ${c.unit}`:""} — ${who}: “${c.quote}”`;
  }
  const [panel,id]=b; const a=ANALYTE_MAP[id]; if(!a) return "";
  const l=limitsOf(a,panel);
  return `${a.name}: reference ${l.lo>0?`${l.lo}–`:"< "}${l.hi}${a.unit?` ${a.unit}`:""} for this patient`;
}

/**
 * limitsOf: caseLimits(demo, age) — the limits the scoring used. Defaults to the
 * general ranges. acMatrix "plasma" keeps fixed AC cut-offs from applying.
 */
export function detectPatterns(enrichedValues, activePanels, limitsOf=(a)=>a, {acMatrix="dbs"}={}){
  const ev=enrichedValues;
  const v=(panel,id)=>{const n=parseFloat(ev[panel]?.[id]);return isNaN(n)?null:n;};
  const lim=(panel,id)=>{const a=ANALYTE_MAP[id];return a?limitsOf(a,panel):null;};
  const x={
    has:(panel,id)=>v(panel,id)!==null,
    hi:(panel,id)=>{const n=v(panel,id),l=lim(panel,id);return n!==null&&!!l&&!l.noInterval&&l.hi>0&&n>l.hi;},
    lo:(panel,id)=>{const n=v(panel,id),l=lim(panel,id);return n!==null&&!!l&&!l.noInterval&&l.lo>0&&n<l.lo;},
    cut:(key)=>{
      const c=PATTERN_CUTOFFS[key]; if(!c) return false;
      if(c.panel==="AC"&&acMatrix==="plasma") return false;
      const n=v(c.panel,c.id); if(n===null) return false;
      return c.op===">"?n>c.value:n<c.value;
    },
    val:(key)=>PATTERN_CUTOFFS[key]?.value,
    H:(label,specificity,...basis)=>({label,specificity,basis:basis.map(b=>basisText(b,limitsOf)).filter(Boolean)}),
  };
  return BIOCHEMICAL_PATTERNS
    .map(p=>{
      try{
        const result=p.detect(x,activePanels);
        if(!result) return null;
        return {...p, confidence:result.confidence, hits:result.hits};
      }catch{ return null; }
    })
    .filter(Boolean);
}
