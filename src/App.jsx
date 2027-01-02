import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { supabase, STORAGE_MODE } from "./lib/supabase.js";
import AuthGate, { SignOutButton } from "./components/AuthGate.jsx";
import { DISORDERS, KB_VERSION, KB_DATE, KB_HASH } from "./disorders.js";
import { METHOD_REFS, getRef, refUrl, formatRef, shortRef, resolveRefs } from "./references.js";
import ReferenceList from "./components/ReferenceList.jsx";
import ValidationView from "./components/ValidationView.jsx";
import {
  StorageConflictError, StorageNotMigratedError, currentStamp, isStale,
  loadList, loadDeleted, loadFullCase, loadTraining, saveCase, deleteCase, restoreCase, seedOnce,
} from "./storage.js";
import { buildNarrativePrompt } from "./narrative.js";
import { EXTRACTION_SCHEMA, foldExtractedValues } from "./extraction.js";

// Reference data, scoring, storage, extraction, QC and patient matching live in
// their own modules — this file is the React layer only.
import {
  AC_ANALYTES, ANALYTE_DIST, ANALYTE_ID_REFERENCE, ANALYTE_MAP, CAR_ANALYTES,
  COVARIATE_MODELS, DEFAULT_DIST, DISORDER_MAP, MISC_ANALYTES, PAA_ANALYTES,
  PANEL_ANALYTES, UAG_ANALYTES, UOA_ANALYTES
} from "./analytes.js";
import { CLINICAL_CONTEXTS, MODIFIERS, MODIFIER_GROUPS, MODIFIER_MAP } from "./modifiers.js";
import {
  computeCovariateZscore, computeLearnedWeights, countAbnormal, countEntered,
  getAgeGroup, sourcedInterval, normalizeValues, AC_MATRICES, caseLimits, parseAgeMonths, parseDemoForCovariates, rankByPosterior, runAnalysis,
  formatLeadRatio, formatLR,
} from "./scoring.js";
import { detectArtifactSignals, diagnosticRatioFlags, runQcChecks } from "./qc.js";
import { TREND_KEY_ANALYTES, nearMissKeys, patientKey } from "./patient.js";


const FontLink = () => (
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;600&family=IBM+Plex+Sans:wght@300;400;500;600;700&display=swap" rel="stylesheet" />
);

// ─── PROVENANCE UI ───────────────────────────────────────────
// Every number this engine uses to move a differential should be able to name
// its source. These two components are how that source reaches the clinician:
// RefLink for inline prose, SourceChips for the marker/method rows on a result.

/** Inline "Author Year" citation linking out to PubMed. */
function RefLink({k}){
  const ref=getRef(k);
  if(!ref) return null;
  const url=refUrl(ref);
  return(
    <a href={url} target="_blank" rel="noopener noreferrer"
      title={formatRef(ref)}
      className="text-blue-600 hover:text-blue-800 underline decoration-dotted underline-offset-2">
      {shortRef(ref)}
    </a>
  );
}

/**
 * Provenance chips for a list of ref keys. `unsourced` renders an explicit
 * "no source" marker rather than rendering nothing — an unsourced number that
 * looks identical to a sourced one is the failure mode this whole layer exists
 * to prevent.
 */
function SourceChips({refs,unsourcedLabel="source not recorded",className=""}){
  const resolved=resolveRefs(refs);
  if(!resolved.length){
    return(
      <span className={`text-[9px] italic text-slate-400 ${className}`} title={`This value is not yet traced to a published source. See src/references.js.`}>
        ⚠ {unsourcedLabel}
      </span>
    );
  }
  return(
    <span className={`inline-flex flex-wrap gap-1 ${className}`}>
      {resolved.map((r,i)=>(
        <a key={i} href={refUrl(r)} target="_blank" rel="noopener noreferrer"
          title={formatRef(r)}
          className="text-[9px] px-1 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-700 hover:bg-blue-100 font-medium">
          {shortRef(r)}
        </a>
      ))}
    </span>
  );
}

/** "1 in N births" from a per-100,000 figure. */
function fmtOneIn(per100k){
  const n=Math.round(100000/per100k);
  return n>=1e6?`1 in ${(n/1e6).toFixed(1).replace(/\.0$/,"")} million`:`1 in ${n.toLocaleString("en-GB")}`;
}
/** Post-test odds as "1 : N" (or "N : 1" when above evens). */
function fmtOdds(o){
  if(!(o>0)) return "—";
  return o>=1?`${o>=10?o.toFixed(0):o.toFixed(1)} : 1`:`1 : ${Math.round(1/o).toLocaleString("en-GB")}`;
}
/**
 * Sourced birth prevalence for a disorder (disorders.js `incidence`). Shown so
 * the clinician can weigh a candidate's rarity, and used by the optional
 * prevalence weighting in the Results tab. `range` is [lo,hi] per 100,000.
 */
function IncidenceChip({inc}){
  const ref=getRef(inc.ref);
  const range=inc.range?` (${fmtOneIn(inc.range[1])} to ${fmtOneIn(inc.range[0])})`:"";
  return(
    <span className="text-[10px] text-slate-500 inline-flex items-center gap-1"
      title={`Birth prevalence ${inc.per100k} per 100,000${inc.range?`, range ${inc.range[0]}–${inc.range[1]} per 100,000`:""} — ${inc.scope}.${ref?` Source: ${formatRef(ref)}`:""}`}>
      ≈{fmtOneIn(inc.per100k)} births{range}
      {ref&&<a href={refUrl(ref)} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline decoration-dotted underline-offset-2">{shortRef(ref)}</a>}
    </span>
  );
}

function mergeExtracted(base,ext){const o={PAA:{...base.PAA},UOA:{...base.UOA},AC:{...base.AC},CAR:{...base.CAR},UAG:{...base.UAG},MISC:{...base.MISC}};for(const[p,vs]of Object.entries(ext||{})){if(!o[p])continue;for(const[id,v]of Object.entries(vs||{})){if(id in o[p]&&v!=null&&v!=="")o[p][id]=String(v);}}return o;}
const CAT_CLR={Aminoacidopathy:"#1d4ed8","Urea Cycle Disorder":"#7c3aed","Organic Acidemia":"#b45309","Fatty Acid Oxidation":"#065f46","Creatine Disorder":"#0e7490","BH4 Disorder":"#be185d","Mitochondrial Disorder":"#6d28d9","Carbohydrate Disorder":"#c2410c","Purine/Pyrimidine":"#4338ca"};
function uid(){return Date.now().toString(36)+Math.random().toString(36).slice(2,6);}
function fmtDate(iso){const d=new Date(iso);return d.toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"})+" "+d.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit"});}
function lrColor(lr){if(lr===null||lr===undefined)return"text-slate-400";if(lr>=5)return"text-emerald-700 font-bold";if(lr>=2)return"text-emerald-600";if(lr>=1)return"text-slate-500";if(lr>=0.5)return"text-amber-600";return"text-red-600 font-bold";}
function wtDelta(adj,prior){const d=(adj-prior)/prior;if(Math.abs(d)<0.05)return null;return{pct:Math.round(d*100),up:d>0};}

// ─── CLAUDE API CLIENT ───────────────────────────────────────
// Single call path for every AI feature. The *model* is chosen server-side by
// api/claude.js (which owns the allowlist and the max_tokens ceiling) — the
// client only names the task. This keeps the model in one place and stops a
// caller from asking the proxy for something the deployment does not permit.
//
// Note on max_tokens: current Claude models think by default, and max_tokens
// bounds thinking + visible text together. The budgets below are sized with
// that headroom; a low effort level keeps these mechanical tasks cheap.
async function callClaude({task,system,messages,maxTokens,effort="low",format=null}){
  // The proxy verifies the Supabase session before it touches the API key
  // (api/claude.js, verifyBearer). Send the current access token every time.
  const headers={"Content-Type":"application/json"};
  if(supabase){
    const {data}=await supabase.auth.getSession();
    if(data?.session?.access_token) headers.Authorization=`Bearer ${data.session.access_token}`;
  }
  let res;
  try{
    res=await fetch("/api/claude",{
      method:"POST",headers,
      body:JSON.stringify({task,system,messages,max_tokens:maxTokens,effort,format})});
  }catch{
    throw new Error("Could not reach the analysis service — check your connection.");
  }
  if(res.status===401) throw new Error("Your session has expired — sign in again to use the AI features.");
  if(res.status===413) throw new Error("File is too large to send. Use a smaller image or crop to the results table.");
  if(res.status===429) throw new Error("Rate limit reached — wait a minute and try again.");
  let data;
  try{ data=await res.json(); }
  catch{ throw new Error(`Analysis service returned an unreadable response (HTTP ${res.status}).`); }
  if(data.error) throw new Error(data.error.message||"Analysis service error.");
  if(!res.ok) throw new Error(`Analysis service error (HTTP ${res.status}).`);
  // Safety classifiers can decline a request outright; content is then empty or
  // partial. Surface it rather than failing on an undefined content array.
  if(data.stop_reason==="refusal")
    throw new Error("The model declined this request. Rephrase, or enter the values manually.");
  if(!Array.isArray(data.content)) throw new Error("Analysis service returned no content.");
  if(data.stop_reason==="max_tokens")
    throw new Error("Response was cut off before completing. Try a smaller report or fewer panels.");
  return data.content.filter(b=>b.type==="text").map(b=>b.text).join("").trim();
}

// ─── CLAUDE EXTRACTION ───────────────────────────────────────
// The output schema and the fold/convert step live in ./extraction.js; the
// unit arithmetic in ./units.js. This file only wires them to the API call.

async function extractWithClaude(content){
  const sys=`You are a metabolic laboratory data extractor. Extract every analyte that has an explicit numeric result in the source.
Report each value exactly as printed, and report the unit exactly as printed beside it (for example µmol/L, mg/dL, mmol/mol creatinine, µmol/mmol creatinine, U/L). Never convert units yourself — the application converts what it can and refuses what it cannot.
Do not infer, estimate, or carry values across analytes.
Ignore patient names, dates of birth, record numbers and any other identifier; extract analyte values only.
Do not return derived ratios (Phe/Tyr, C8/C10, lactate/pyruvate, etc.) — the application computes these itself.
Analyte identifier reference:\n${ANALYTE_ID_REFERENCE}`;
  const text=await callClaude({task:"extract",system:sys,
    messages:[{role:"user",content}],maxTokens:8000,effort:"low",
    format:{type:"json_schema",schema:EXTRACTION_SCHEMA}});
  let parsed;
  try{ parsed=JSON.parse(text); }
  catch{
    // The schema makes this near-impossible, but a truncated response is still
    // possible — fall back to locating the object rather than failing outright.
    const start=text.indexOf("{"), end=text.lastIndexOf("}");
    if(start<0||end<start) throw new Error("No values could be read from this file.");
    try{ parsed=JSON.parse(text.slice(start,end+1)); }
    catch{ throw new Error("Extracted data was incomplete — enter the values manually."); }
  }
  const folded=foldExtractedValues(parsed);
  if(!Object.keys(folded.values).length){
    const why=folded.skipped.length
      ?` ${folded.skipped.length} value(s) were read but could not be converted to the panel units: ${folded.skipped.slice(0,3).map(k=>`${k.name} in ${k.from} (${k.reason})`).join("; ")}.`
      :"";
    throw new Error("No usable analyte values were found in this file."+why);
  }
  return folded;
}
async function extractFromImage(b64,mt){return extractWithClaude([{type:"image",source:{type:"base64",media_type:mt,data:b64}},{type:"text",text:"Extract all metabolite values from this lab report image."}]);}
async function extractFromText(txt){return extractWithClaude([{type:"text",text:"Extract all metabolite values from this lab data:\n\n"+txt}]);}
async function xlsxToText(file){
  // SheetJS is ~330 KB and only needed here: load it on first use, not at startup.
  const XLSX=await import("xlsx");
  const buf=await file.arrayBuffer();
  const wb=XLSX.read(new Uint8Array(buf),{type:"array"});
  const ws=wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_csv(ws);
}
function toB64(file){return new Promise((res,rej)=>{const r=new FileReader();r.onload=e=>res(e.target.result.split(",")[1]);r.onerror=()=>rej(new Error("Read failed"));r.readAsDataURL(file);});}

// ─── STORAGE ─────────────────────────────────────────────────
// Lives in ./storage.js: one row per case, versioned saves that refuse to
// overwrite someone else's edit, soft delete with restore, a derived training
// set, and demo cases seeded once. See supabase/migrations/0003_case_records.sql.

// ─── UI PRIMITIVES ───────────────────────────────────────────
function Spinner({s=4}){return(<svg className={`w-${s} h-${s} animate-spin`} viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg>);}

// ─── MODIFIER PANEL ───────────────────────────────────────────
function ModifierPanel({active, onChange}){
  const [open, setOpen]=useState(active.length>0);
  const toggle=id=>onChange(active.includes(id)?active.filter(x=>x!==id):[...active,id]);
  const groups=Object.entries(MODIFIER_GROUPS);
  return(
    <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
      <button onClick={()=>setOpen(o=>!o)}
        className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-slate-50 transition-colors">
        <div className="flex items-center gap-2.5">
          <svg className="w-4 h-4 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/>
          </svg>
          <span className="text-sm font-semibold text-slate-700">Clinical context &amp; modifiers</span>
          {active.length>0&&(
            <div className="flex items-center gap-1">
              {active.map(id=>{
                const m=MODIFIER_MAP[id];
                return <span key={id} className="text-[10px] font-bold bg-orange-100 text-orange-700 border border-orange-200 px-1.5 py-0.5 rounded">{m?.icon??id}</span>;
              })}
            </div>
          )}
          {active.length===0&&<span className="text-xs text-slate-400">None active — scoring uses unadjusted priors</span>}
        </div>
        <svg className={`w-4 h-4 text-slate-400 transition-transform ${open?"rotate-180":""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7"/>
        </svg>
      </button>
      {open&&(
        <div className="border-t border-slate-100 px-4 py-3 space-y-4">
          {groups.map(([groupId,groupLabel])=>(
            <div key={groupId}>
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-2">{groupLabel}</div>
              <div className="flex flex-wrap gap-2">
                {MODIFIERS.filter(m=>m.group===groupId).map(m=>{
                  const on=active.includes(m.id);
                  return(
                    <button key={m.id} onClick={()=>toggle(m.id)}
                      title={m.detail}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-all
                        ${on?"bg-orange-600 border-orange-600 text-white shadow-sm":"bg-white border-slate-200 text-slate-600 hover:border-orange-300 hover:text-orange-700"}`}>
                      <span className="font-mono text-[10px] opacity-70">{m.icon}</span>
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {active.length>0&&(
            <div className="space-y-1.5">
              {active.map(id=>{
                const m=MODIFIER_MAP[id];
                return(
                  <div key={id} className="text-[11px] text-slate-500 bg-orange-50 border border-orange-100 rounded-lg px-3 py-1.5 leading-relaxed flex items-start gap-1.5">
                    <span className="text-orange-400 mt-0.5 flex-shrink-0">⚠</span>
                    <span><strong className="text-orange-700">{m.label}:</strong> {m.suppressed.length} analyte signal{m.suppressed.length!==1?"s":""} attenuated in scoring. Disorder-specific warnings shown in results.</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── DROP ZONE ───────────────────────────────────────────────
function DropZone({onFile,busy}){
  const [drag,setDrag]=useState(false);
  const ref=useRef();
  const go=f=>{if(f&&!busy)onFile(f);};
  return(
    <div onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)}
      onDrop={e=>{e.preventDefault();setDrag(false);go(e.dataTransfer.files[0]);}}
      onClick={()=>!busy&&ref.current.click()}
      role="button" tabIndex={0} aria-label="Upload a lab report image, Excel file or CSV"
      onKeyDown={e=>{if((e.key==="Enter"||e.key===" ")&&!busy){e.preventDefault();ref.current.click();}}}
      className={`flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed py-8 px-6 cursor-pointer select-none transition-all
        ${drag?"border-blue-400 bg-blue-50":"border-slate-200 bg-slate-50 hover:border-slate-300"}
        ${busy?"pointer-events-none opacity-60":""}`}>
      <input ref={ref} type="file" accept=".png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv" className="hidden" aria-hidden="true" tabIndex={-1} onChange={e=>go(e.target.files[0])}/>
      {busy?(
        <><Spinner s={7}/><span className="text-sm text-slate-400 font-medium">Extracting via Claude…</span></>
      ):(
        <>
          <div className="w-10 h-10 rounded-xl bg-white border border-slate-200 flex items-center justify-center shadow-sm">
            <svg className="w-5 h-5 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5"/>
            </svg>
          </div>
          <div className="text-center">
            <p className="text-sm font-semibold text-slate-700">Drop file or click to upload</p>
            <p className="text-xs text-slate-400 mt-0.5">Upload each report separately — PAA, UOA and/or AC · Screenshot · Excel · CSV</p>
            <p className="text-[10px] text-amber-700 mt-1.5 max-w-md leading-relaxed">The file is sent to an external AI service (Anthropic) to read the numbers. Crop or black out the patient&apos;s name, date of birth and record number first — only the results table is needed. Units are read as printed and converted; anything that cannot be converted is listed, not guessed.</p>
          </div>
        </>
      )}
    </div>
  );
}

// ─── VALUE CELL ──────────────────────────────────────────────
function ValueCell({analyte,value,onChange,highlighted}){
  const v=parseFloat(value);
  const none=!!analyte.noInterval;
  const hi=!none&&!isNaN(v)&&v>analyte.hi, lo=!none&&!isNaN(v)&&analyte.lo>0&&v<analyte.lo;
  const hasVal=!isNaN(v)&&value!=="";
  const inputId=`val-${analyte.id}`;
  return(
    <div className={`rounded-xl p-2.5 border transition-all ${highlighted?"ring-2 ring-blue-400 border-blue-300":hi?"border-rose-200":lo?"border-sky-200":"border-slate-200"}`}
      style={{background: hi?"#fff5f5":lo?"#f0f9ff":highlighted?"#eff6ff":"white", boxShadow:"0 1px 3px rgba(0,0,0,0.04)"}}>
      <label htmlFor={inputId} className="block text-[10px] font-bold text-slate-500 truncate mb-1.5 uppercase tracking-wide" title={analyte.name}>{analyte.name}</label>
      <input id={inputId} type="number" value={value} step="any" min="0" placeholder="—"
        aria-describedby={`${inputId}-ref`} aria-invalid={hi||lo?true:undefined}
        onChange={e=>onChange(analyte.id,e.target.value)}
        style={{fontFamily:"'IBM Plex Mono',monospace", fontWeight: hasVal?"700":"400"}}
        className={`w-full rounded-lg border px-2 py-1.5 text-sm outline-none transition-colors
          ${hi?"border-rose-300 bg-rose-50 text-rose-700":lo?"border-sky-300 bg-sky-50 text-sky-700":"border-slate-200 bg-slate-50 focus:border-blue-400 focus:bg-white text-slate-800"}`}/>
      <div id={`${inputId}-ref`} className="flex justify-between mt-1 text-[9px] text-slate-300">
        {none
          ?<span title="No published plasma/serum interval for this age: the value is shown but not scored">no plasma interval</span>
          :<span className="font-mono" title={analyte.refSource?`Published interval, ${analyte.refSource.ageBand} (PMID ${analyte.refSource.pmid})`:undefined}>{analyte.lo>0?`${analyte.lo}–${analyte.hi}`:`≤${analyte.hi}`} <span className="not-italic">{analyte.unit}</span>{analyte.refSource&&<span className="text-emerald-500"> ●</span>}</span>}
        {hi&&<span className="text-rose-500 font-black" aria-label={`high, ${(v/analyte.hi).toFixed(1)} times the upper limit`}>H ↑{(v/analyte.hi).toFixed(1)}×</span>}
        {lo&&<span className="text-sky-500 font-black" aria-label={`low, ${(v/analyte.lo).toFixed(2)} of the lower limit`}>L ↓{(v/analyte.lo).toFixed(2)}×</span>}
      </div>
    </div>
  );
}

// ─── RESULT CARD ─────────────────────────────────────────────
// ─── ANALYTE DISTRIBUTION STRIP ──────────────────────────────
// Renders a single analyte's log-scale distribution with:
//   • Student-t density curve derived from ANALYTE_DIST parameters
//   • Normal reference interval shaded
//   • Patient value marked as a vertical line
// No training data required — uses published [lo,hi] and ANALYTE_DIST tail params.
// Scientific basis: log-normal metabolite distributions (Schulze 2003, Marquardt 2012).
const STRIP_W=260, STRIP_H=52, STRIP_PAD=6;

function _studentTPDF(t,df){
  // Unnormalized Student-t PDF value at t given df
  return Math.pow(1+t*t/Math.max(df,1),-(df+1)/2);
}

function AnalyteDistributionStrip({analyte,value}){
  const d=ANALYTE_DIST[analyte.id]??DEFAULT_DIST;
  const lo=analyte.lo>0?analyte.lo:analyte.hi*0.05;
  const hi=analyte.hi;
  if(!hi||hi<=0) return null;

  // Log-space display bounds: 0.02×lo to 12×hi (clamped to sane values)
  const logMin=Math.log(Math.max(lo*0.05, hi*0.001, 1e-9));
  const logMax=Math.log(hi*12);
  const logRange=logMax-logMin;
  if(logRange<=0) return null;

  const toX=logV=>STRIP_PAD+(Math.log(Math.max(logV,1e-9))-logMin)/logRange*(STRIP_W-2*STRIP_PAD);
  const xLo=toX(lo), xHi=toX(hi);
  const xVal=toX(Math.max(value,1e-9));

  // Distribution center = geometric mean of reference interval in log-space
  const logCenter=(Math.log(lo)+Math.log(hi))/2;

  // Build PDF curve: 80 points across display range
  const pts=[];
  for(let i=0;i<=80;i++){
    const logX=logMin+logRange*i/80;
    const dist=logX-logCenter;
    const scale=dist>=0?(d.hS??1.0):(d.lS??0.8);
    const df=dist>=0?(d.hDf??4.0):(d.lDf??4.0);
    const density=_studentTPDF(dist/Math.max(scale,1e-9),df);
    pts.push([STRIP_PAD+i/80*(STRIP_W-2*STRIP_PAD), density]);
  }
  const maxD=Math.max(...pts.map(p=>p[1]),0.01);
  const curveTop=8, curveBot=STRIP_H-14;
  const svgPts=pts.map(([x,dn])=>`${x.toFixed(1)},${(curveBot-(dn/maxD)*(curveBot-curveTop)).toFixed(1)}`).join(' ');

  // Colour coding
  const isHigh=value>hi;
  const isLow=analyte.lo>0&&value<analyte.lo;
  const markColor=!isHigh&&!isLow?"#22c55e":
    isHigh?(value>hi*3?"#dc2626":value>hi*1.5?"#f59e0b":"#fbbf24"):
           (value<lo*0.3?"#dc2626":value<lo*0.6?"#f59e0b":"#fbbf24");

  // x-axis tick labels: lo, hi, value (if outside)
  const fmtV=v=>v>=100?v.toFixed(0):v>=10?v.toFixed(1):v.toFixed(2);

  return(
    <div className="flex items-center gap-2 py-1 group hover:bg-slate-50 rounded-lg px-1 -mx-1">
      {/* Analyte label */}
      <div className="w-36 flex-shrink-0 text-right">
        <div className={`text-xs font-semibold truncate ${isHigh||isLow?"text-slate-800":"text-slate-500"}`}
             title={analyte.name}>{analyte.name}</div>
        <div className={`text-[10px] font-mono font-bold`} style={{color:markColor}}>
          {fmtV(value)} <span className="font-normal text-slate-400">{analyte.unit}</span>
        </div>
      </div>

      {/* SVG strip */}
      <svg width={STRIP_W} height={STRIP_H} className="flex-shrink-0 overflow-visible">
        {/* Background */}
        <rect x={STRIP_PAD} y={curveTop} width={STRIP_W-2*STRIP_PAD} height={curveBot-curveTop} fill="#f8fafc" rx="2"/>

        {/* Normal range shading */}
        <rect x={Math.max(xLo,STRIP_PAD)} y={curveTop}
              width={Math.min(xHi,STRIP_W-STRIP_PAD)-Math.max(xLo,STRIP_PAD)}
              height={curveBot-curveTop} fill="#dcfce7" opacity="0.7"/>

        {/* Ref limit tick lines */}
        <line x1={xLo} y1={curveTop} x2={xLo} y2={curveBot} stroke="#86efac" strokeWidth="1" strokeDasharray="2,2"/>
        <line x1={xHi} y1={curveTop} x2={xHi} y2={curveBot} stroke="#86efac" strokeWidth="1" strokeDasharray="2,2"/>

        {/* Density curve */}
        <polyline points={svgPts} fill="none" stroke="#94a3b8" strokeWidth="1.5" strokeLinejoin="round"/>

        {/* Patient value */}
        <line x1={xVal} y1={curveTop-2} x2={xVal} y2={curveBot+2} stroke={markColor} strokeWidth="2"/>
        <circle cx={xVal} cy={curveBot+2} r="3" fill={markColor}/>

        {/* Axis labels */}
        <text x={xLo} y={STRIP_H-1} textAnchor="middle" fontSize="8" fill="#86efac">{fmtV(lo)}</text>
        <text x={xHi} y={STRIP_H-1} textAnchor="middle" fontSize="8" fill="#86efac">{fmtV(hi)}</text>
      </svg>

      {/* Fold-change annotation */}
      <div className="w-12 flex-shrink-0 text-left">
        {isHigh&&<span className="text-[10px] font-mono font-bold" style={{color:markColor}}>↑{(value/hi).toFixed(1)}×</span>}
        {isLow&&<span className="text-[10px] font-mono font-bold" style={{color:markColor}}>↓{(value/lo).toFixed(2)}×</span>}
      </div>
    </div>
  );
}

// ─── PROFILE TAB ─────────────────────────────────────────────
function ProfileTab({values}){
  const panelOrder=["PAA","UOA","AC","CAR","UAG","MISC"];
  const panelLabels={PAA:"Plasma Amino Acids",UOA:"Urine Organic Acids",AC:"Acylcarnitines",CAR:"Carnitine Panel",UAG:"Urine Acylglycines",MISC:"Miscellaneous"};

  // For each panel, collect analytes that have a numeric value entered
  const sections=panelOrder.map(p=>{
    const al=PANEL_ANALYTES[p]??[];
    const entered=al.filter(a=>{const v=parseFloat(values[p]?.[a.id]);return !isNaN(v)&&v>0;});
    return {panel:p, label:panelLabels[p], analytes:entered};
  }).filter(s=>s.analytes.length>0);

  if(sections.length===0){
    return <div className="flex items-center justify-center h-48 text-slate-400 text-sm">Enter analyte values to see distributions.</div>;
  }

  // Count abnormal for each panel
  const abnCount=p=>PANEL_ANALYTES[p]?.filter(a=>{
    const v=parseFloat(values[p]?.[a.id]);
    return !isNaN(v)&&(v>a.hi||(a.lo>0&&v<a.lo));
  }).length??0;

  return(
    <div className="max-w-screen-lg mx-auto px-5 py-4 space-y-6">
      <div className="flex items-center gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-700">Analyte Distribution Profile</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Each strip shows the log-normal reference distribution (Student-t tail model) with the normal range shaded green.
            Your value is the vertical line — colour indicates deviation.
            Scale parameters: Schulze 2003, Marquardt 2012.
          </p>
        </div>
      </div>

      {sections.map(({panel,label,analytes})=>(
        <div key={panel} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50 flex items-center gap-2">
            <span className="text-xs font-black uppercase tracking-wider text-slate-600">{label}</span>
            <span className="text-[10px] text-slate-400">{analytes.length} entered</span>
            {abnCount(panel)>0&&<span className="text-[10px] font-bold text-rose-600 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded">
              {abnCount(panel)} abnormal
            </span>}
            <span className="ml-auto text-[10px] text-slate-300 italic">log scale · green band = reference interval</span>
          </div>
          <div className="px-4 py-2 divide-y divide-slate-50">
            {analytes.map(a=>(
              <AnalyteDistributionStrip key={a.id} analyte={a} value={parseFloat(values[panel][a.id])}/>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function ResultCard({result,rank}){
  const [open,setOpen]=useState(rank<=3);
  // Separation (leader vs runner-up outside its family) replaces the absolute
  // HIGH/MODERATE/LOW band, which calibration showed was right 29% of the time.
  const sep=result.separation;
  const peers=result.familyPeers||[];
  const cc=CAT_CLR[result.category]??"#64748b";
  const hasLearnedAdjust=result.supporting.some(m=>m.lrInfo&&m.lrInfo.lr!==null);
  const hasSuppressed=result.supporting.some(m=>m.suppFactor<1);
  const warningCount=result.warnings?.length??0;
  const against=result.supporting.filter(m=>m.counted&&m.logLR<-0.1);
  const hasNegEvidence=against.length>0||(result.mustBeNormal?.length??0)>0;
  const hasConcordance=(result.concordantPanels||0)>=2;
  return(
    <div className={`border rounded-xl overflow-hidden bg-white ${warningCount>0?"border-orange-200":"border-slate-200"}`}>
      <button onClick={()=>setOpen(o=>!o)} aria-expanded={open} className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 transition-colors">
        <span className="text-sm font-black text-slate-200 w-5 flex-shrink-0 text-right">{rank}</span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-sm text-slate-800">{result.name}</span>
            {sep&&<span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${sep.cls}`} title={sep.note}>
              {sep.label}{Number.isFinite(result.leadRatio)?` · ${formatLeadRatio(result.leadRatio)} next`:""}
            </span>}
            {!sep&&result.coDifferential&&<span className="text-[10px] font-bold px-1.5 py-0.5 rounded border text-slate-700 bg-slate-100 border-slate-300" title="Less than 2× behind the leader. The biochemistry entered does not separate these; both need to be pursued.">CO-DIFFERENTIAL</span>}
            {peers.length>0&&<span className="text-[10px] px-1.5 py-0.5 rounded border text-indigo-700 bg-indigo-50 border-indigo-200" title={`Shares every scored marker with ${peers.join(", ")}. These cannot be separated on these panels; confirmatory testing decides.`}>family of {peers.length+1}</span>}
            {result.posteriorOdds!=null&&<span className="text-[10px] font-mono px-1.5 py-0.5 rounded border text-indigo-700 bg-white border-indigo-200" title="Prior odds from sourced birth prevalence × this result's likelihood ratio. The ratio rests on stated assumptions, not published per-marker values, so this is a proxy, not a probability.">post-test odds {fmtOdds(result.posteriorOdds)}</span>}
            {hasLearnedAdjust&&<span className="text-[10px] text-violet-600 bg-violet-50 border border-violet-200 px-1.5 py-0.5 rounded font-semibold">model-adjusted</span>}
            {hasSuppressed&&<span className="text-[10px] text-orange-600 bg-orange-50 border border-orange-200 px-1.5 py-0.5 rounded font-semibold">⚠ context-modified</span>}
            {hasNegEvidence&&<span className="text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded font-semibold" title={`Counts against this disorder: ${[...against.map(m=>`${m.analyte.name} measured and not abnormal`),...(result.mustBeNormal||[]).map(m=>`${ANALYTE_MAP[m.id]?.name??m.id} abnormal, which this disorder does not explain`)].join("; ")}`}>↓ neg-evidence</span>}
            {result.analyticalCeiling&&<span className="text-[10px] text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded font-semibold" title={`Proficiency-testing sensitivity for this disorder was about ${Math.round(result.analyticalCeiling*100)}% (Oglesbee 2018, PMID 28661487): laboratories miss it on a real profile more often than most. A weak or absent signal does not exclude it.`}>⚠ often missed by labs</span>}
            {warningCount>0&&<span className="text-[10px] text-orange-700 font-bold">· {warningCount} warning{warningCount>1?"s":""}</span>}
          </div>
          <div className="flex items-center gap-2 mt-0.5 flex-wrap">
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white" style={{background:cc}}>{result.category}</span>
            <span className="text-[10px] text-slate-400 font-mono">{result.gene}</span>
            {result.incidence&&<IncidenceChip inc={result.incidence}/>}
            {[...new Set(result.supporting.filter(m=>m.rawMatchScore>0).map(m=>m.panel))].map(p=>(
              <span key={p} className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">{p}</span>
            ))}
            {hasConcordance&&(
              <span className="text-[10px] font-semibold text-blue-600" title={`Abnormal markers on ${result.concordantPanels} different panels point to this disorder`}>✦ cross-panel ×{result.concordantPanels}</span>
            )}
          </div>
        </div>
        <div className="flex-shrink-0 w-24 text-right">
          <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full rounded-full transition-all" style={{width:`${result.relativePct}%`,background:cc}}/>
          </div>
          {result.lrProduct&&(
            <div className="text-right text-[10px] font-mono font-bold mt-0.5"
              style={{color:result.lrProduct.lrProduct>=100?"#15803d":result.lrProduct.lrProduct>=10?"#d97706":"#64748b"}}
              title={`Combined likelihood ratio over ${result.lrProduct.nAnalytes} marker(s): how much more probable the entered values are with this disorder than without it. Above 10 is strong evidence, above 100 very strong (Jaeschke 1994, PMID 8309035). The per-marker ratios come from stated assumptions, not published values — see Methods & Validation.`}>
              LR {formatLR(result.lrProduct.lrProduct)}
            </div>
          )}
        </div>
        <svg aria-hidden="true" className={`w-4 h-4 text-slate-300 flex-shrink-0 transition-transform ${open?"rotate-180":""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7"/>
        </svg>
      </button>

      {open&&(
        <div className="border-t border-slate-100 px-4 py-3 space-y-3">
          {/* Context warnings — shown first and prominently */}
          {result.warnings?.length>0&&(
            <div className="space-y-1.5">
              {result.warnings.map((w,i)=>(
                <div key={i} className="flex items-start gap-2 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
                  <span className="text-orange-500 flex-shrink-0 mt-0.5 text-sm">⚠</span>
                  <div className="text-xs leading-relaxed">
                    <span className="font-bold text-orange-700">{w.modifier}: </span>
                    <span className="text-orange-800">{w.text}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Supporting markers */}
          {result.supporting.length>0&&(
            <div>
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-2">Supporting Markers</div>
              <div className="flex flex-wrap gap-1.5">
                {result.supporting.map((m,i)=>{
                  const delta=wtDelta(m.effectiveWeight,m.priorWeight);
                  const suppressed=m.suppFactor<1;
                  const suppressedMuch=m.suppFactor<0.3;
                  return(
                    <div key={i}
                      title={suppressed?m.suppInfo?.reasons?.map(r=>`${r.modifier}: ${r.reason}`).join("\n"):""}
                      className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs border cursor-default
                        ${suppressedMuch?"bg-orange-50 border-orange-200 text-orange-700 opacity-70":
                          suppressed?"bg-orange-50 border-orange-200 text-orange-700":
                          m.rawMatchScore>0?"bg-emerald-50 border-emerald-200 text-emerald-800":
                          "bg-slate-50 border-slate-200 text-slate-500"}`}>
                      {suppressed&&<span className="text-orange-400 text-[10px]">⚠</span>}
                      <span className="text-[9px] font-bold opacity-50">{m.panel}</span>
                      <span className="font-semibold">{m.analyte.name}</span>
                      <span className="font-mono text-[10px]">{m.val}</span>
                      {m.xLimit&&<span className={`font-bold text-[10px] ${m.direction==="high"?"text-rose-600":"text-sky-600"}`}>{m.direction==="high"?"↑":"↓"}{m.xLimit.toFixed(1)}×</span>}
                      {m.analyte.refSource&&<span className="text-[9px] text-slate-400" title={`Scored against a published interval for this age: ${m.analyte.lo}–${m.analyte.hi} ${m.analyte.unit} (${m.analyte.refSource.ageBand}; PMID ${m.analyte.refSource.pmid})`}>§</span>}
                      {m.covariateZ!=null&&<span className={`font-mono text-[9px] px-1 rounded ${Math.abs(m.covariateZ)>2?"bg-violet-100 text-violet-700 font-bold":"text-violet-500"}`} title="CLIR-style covariate-adjusted Z-score (age/weight)">Z={m.covariateZ>0?"+":""}{m.covariateZ.toFixed(1)}</span>}
                      {m.lr!=null&&(m.lr>=1.5||m.lr<=0.67)&&<span className={`font-mono text-[9px] px-1 rounded ${m.counted===false?"opacity-40":""} ${m.lr>1?"bg-emerald-100 text-emerald-800":"bg-slate-200 text-slate-600"}`} title={`This marker's likelihood ratio: the value is ${m.lr>1?formatLR(m.lr)+" more":formatLR(1/m.lr)+" less"} probable with this disorder than without it (assumed sensitivity ${Math.round((m.sens??0)*100)}%, specificity class: ${m.specClass}).${m.counted===false?" Not counted separately — it shares its analyte with a stronger marker.":""}`}>{m.lr>1?`LR ${formatLR(m.lr)}`:`LR ÷${formatLR(1/m.lr).replace("×","")}`}</span>}
                      {suppressed&&<span className="text-[9px] text-orange-500">({Math.round(m.suppFactor*100)}%)</span>}
                      {delta&&<span className={`text-[9px] font-bold ${delta.up?"text-violet-600":"text-rose-500"}`}>{delta.up?"▲":"▼"}{Math.abs(delta.pct)}%</span>}
                    </div>
                  );
                })}
              </div>
              {hasSuppressed&&(
                <p className="text-[10px] text-orange-600 mt-1.5">⚠ Suppressed markers — hover for modifier reason. Percentage shows retained signal weight.</p>
              )}
            </div>
          )}

          {result.missing?.length>0&&(
            <div>
              <div className="text-[10px] uppercase tracking-widest font-bold text-amber-400 mb-1">Not Entered — Panel Was Run</div>
              <div className="flex flex-wrap gap-1">
                {result.missing.map((m,i)=><span key={i} className="text-[11px] px-1.5 py-0.5 bg-amber-50 border border-amber-200 rounded text-amber-700">{m.analyte.name}{m.weight===3&&<span className="ml-0.5 font-bold">★</span>}</span>)}
              </div>
            </div>
          )}
          {result.notRun?.length>0&&(
            <div>
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-300 mb-1">Panel Not Performed</div>
              <div className="flex flex-wrap gap-1">
                {result.notRun.map((m,i)=><span key={i} className="text-[11px] px-1.5 py-0.5 bg-slate-50 border border-slate-200 rounded text-slate-400">{m.analyte.name}<span className="text-[9px] ml-1 text-slate-300">({m.panel})</span>{m.weight===3&&<span className="ml-0.5 text-slate-300">★</span>}</span>)}
              </div>
            </div>
          )}
          {result.noInterval?.length>0&&(
            <div>
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-300 mb-1">Not scored — no published plasma interval for this age</div>
              <div className="flex flex-wrap gap-1">
                {result.noInterval.map((m,i)=><span key={i} className="text-[11px] px-1.5 py-0.5 bg-slate-50 border border-dashed border-slate-300 rounded text-slate-400">{m.analyte.name}</span>)}
              </div>
            </div>
          )}
          {/* Isobaric species resolution — structured decision trees (Miller 2021, Rinaldo 2008) */}
          {(()=>{
            const trees=[];
            const hasC4=result.supporting.some(m=>m.id==="C4"&&m.rawMatchScore>0);
            const hasC5=result.supporting.some(m=>m.id==="C5"&&m.rawMatchScore>0);
            const hasC5OH=result.supporting.some(m=>m.id==="C5OH"&&m.rawMatchScore>0);
            const hasC5DC=result.supporting.some(m=>m.id==="C5DC"&&m.rawMatchScore>0);
            const getUAG=id=>{const s=result.supporting.find(m=>m.panel==="UAG"&&m.id===id);return s?{val:s.val,abn:s.rawMatchScore>0}:null;};

            if(hasC5){
              const ivg=getUAG("IVG"), mbg=getUAG("2MBG");
              const steps=[];
              steps.push({q:"Is patient on pivalic acid drug (pivampicillin, pivmecillinam, cefditoren pivoxil)?",a:"Yes → C5 is pivaloylcarnitine ARTIFACT. No further workup needed.",status:"check"});
              if(ivg||mbg){
                if(ivg?.abn) steps.push({q:"UAG isovalerylglycine (IVG)",a:`${ivg.val} — ELEVATED → Isovaleric acidemia (IVA)`,status:"positive"});
                else if(ivg) steps.push({q:"UAG isovalerylglycine (IVG)",a:`${ivg.val} — normal → IVA excluded`,status:"negative"});
                if(mbg?.abn) steps.push({q:"UAG 2-methylbutyrylglycine (2MBG)",a:`${mbg.val} — ELEVATED → SBCAD (ACADSB deficiency)`,status:"positive"});
                else if(mbg) steps.push({q:"UAG 2-methylbutyrylglycine (2MBG)",a:`${mbg.val} — normal → SBCAD excluded`,status:"negative"});
                if(!ivg?.abn&&!mbg?.abn&&ivg&&mbg) steps.push({q:"Both IVG and 2MBG normal",a:"→ Pivalic acid artifact or transient finding. Consider repeat off medication.",status:"resolved"});
              } else {
                steps.push({q:"Urine acylglycines (UAG) not available",a:"ORDER UAG: isovalerylglycine (IVG) distinguishes IVA; 2-methylbutyrylglycine distinguishes SBCAD",status:"needed"});
              }
              trees.push({key:"c5",title:"C5 acylcarnitine — isobaric species resolution",species:"Isovalerylcarnitine (IVA) vs 2-methylbutyrylcarnitine (SBCAD) vs pivaloylcarnitine (drug artifact)",steps});
            }
            if(hasC4){
              const ibg=getUAG("IBG"), bg=getUAG("BG");
              const steps=[];
              if(ibg||bg){
                if(ibg?.abn) steps.push({q:"UAG isobutyrylglycine (IBG)",a:`${ibg.val} — ELEVATED → IBD (ACAD8 deficiency)`,status:"positive"});
                else if(ibg) steps.push({q:"UAG isobutyrylglycine (IBG)",a:`${ibg.val} — normal → IBD excluded`,status:"negative"});
                if(bg?.abn) steps.push({q:"UAG butyrylglycine (BG)",a:`${bg.val} — ELEVATED → SCAD (ACADS deficiency)`,status:"positive"});
                else if(bg) steps.push({q:"UAG butyrylglycine (BG)",a:`${bg.val} — normal → SCAD excluded`,status:"negative"});
              } else {
                steps.push({q:"Urine acylglycines (UAG) not available",a:"ORDER UAG: isobutyrylglycine distinguishes IBD; butyrylglycine distinguishes SCAD",status:"needed"});
              }
              steps.push({q:"Alternative: LC-MS/MS with chromatographic separation",a:"Resolves butyrylcarnitine from isobutyrylcarnitine directly",status:"check"});
              trees.push({key:"c4",title:"C4 acylcarnitine — isobaric species resolution",species:"Butyrylcarnitine (SCAD) vs isobutyrylcarnitine (IBD)",steps});
            }
            if(hasC5OH){
              const steps=[];
              steps.push({q:"Check biotinidase activity (serum/DBS)",a:"Low → Biotinidase deficiency / MCD. Normal → proceed below",status:"check"});
              steps.push({q:"UOA: 3-methylcrotonylglycine (MCG) and 3-OH-isovaleric acid (3OHIV)",a:"Both elevated → 3-MCC deficiency. Only 3OHIV → non-specific.",status:"check"});
              steps.push({q:"UOA: tiglylglycine (TG) + 2-methylacetoacetic acid (2MAA)",a:"Both elevated → BKT (beta-ketothiolase). TG alone → HSD10 disease (X-linked)",status:"check"});
              steps.push({q:"UOA: 3-OH-3-methylglutaric acid (HMG)",a:"Elevated → HMG-CoA lyase deficiency",status:"check"});
              trees.push({key:"c5oh",title:"C5-OH acylcarnitine — isobaric species resolution",species:"3-OH-isovalerylcarnitine (3-MCC/MCD) vs 3-OH-2-methylbutyrylcarnitine (BKT/HSD10) vs 3-methylglutarylcarnitine (HMG-CoA lyase)",steps});
            }
            if(hasC5DC){
              const steps=[];
              steps.push({q:"UOA: glutaric acid (GA) + 3-OH-glutaric acid (3OHGA)",a:"Both elevated → GA-I (glutaric aciduria type I). Note: ~25% are low excreters",status:"check"});
              steps.push({q:"C5DC may also be 3-OH-decanoylcarnitine (C10-OH)",a:"If GA/3OHGA normal → consider C10-OH assignment; not pathological in most cases",status:"check"});
              trees.push({key:"c5dc",title:"C5-DC acylcarnitine — isobaric species resolution",species:"Glutarylcarnitine (GA-I) vs 3-OH-decanoylcarnitine",steps});
            }
            if(!trees.length) return null;
            const statusColor={positive:"bg-rose-50 border-rose-200 text-rose-800",negative:"bg-emerald-50 border-emerald-200 text-emerald-800",needed:"bg-amber-50 border-amber-200 text-amber-800",check:"bg-blue-50 border-blue-200 text-blue-800",resolved:"bg-slate-50 border-slate-200 text-slate-700"};
            return(
              <div className="space-y-2">
                {trees.map(t=>(
                  <div key={t.key} className="rounded-lg border border-blue-200 bg-blue-50/50 px-3 py-2.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-blue-700 mb-1">{t.title}</div>
                    <div className="text-[10px] text-blue-600 mb-2 italic">{t.species}</div>
                    <div className="space-y-1">
                      {t.steps.map((s,i)=>(
                        <div key={i} className={`flex items-start gap-2 rounded px-2 py-1.5 border text-xs ${statusColor[s.status]||statusColor.check}`}>
                          <span className="font-bold flex-shrink-0">{s.status==="positive"?"⊕":s.status==="negative"?"⊖":s.status==="needed"?"▸":s.status==="resolved"?"✓":"→"}</span>
                          <div><span className="font-semibold">{s.q}</span> <span className="ml-1">{s.a}</span></div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            );
          })()}
          {result.flags?.length>0&&(
            <div className="space-y-1">
              {result.flags.map((f,i)=>(
                <div key={i} className="flex items-start gap-2 bg-amber-50 border border-amber-300 rounded-lg px-3 py-2">
                  <span className="text-amber-500 flex-shrink-0 mt-0.5 text-sm">⚠</span>
                  <p className="text-xs text-amber-900 leading-relaxed font-medium">{f.text}</p>
                </div>
              ))}
            </div>
          )}
          {hasNegEvidence&&(
            <div className="flex items-start gap-2 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
              <span className="text-emerald-600 flex-shrink-0 mt-0.5 text-sm">↓</span>
              <p className="text-xs text-emerald-900 leading-relaxed">
                <span className="font-semibold">Evidence against:</span> {[...against.map(m=>`${m.analyte.name} was measured and is not abnormal (LR ÷${formatLR(1/m.lr).replace("×","")})`),...(result.mustBeNormal||[]).map(m=>`${ANALYTE_MAP[m.id]?.name??m.id} is abnormal, which this disorder does not explain`)].join("; ")}.
              </p>
            </div>
          )}
          <div className="text-xs text-slate-600 bg-slate-50 rounded-lg px-3 py-2 leading-relaxed">{result.notes}</div>
          {(()=>{
            const ct=CONFIRMATORY[result.id];
            if(!ct||result.score<0.08) return null;
            return(
              <div className="rounded-lg border border-violet-200 bg-violet-50 px-3 py-2.5 space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-violet-700">Recommended confirmatory testing</div>
                {ct.molecular&&<div className="text-xs text-slate-700"><span className="font-semibold text-violet-800">Molecular:</span> {ct.molecular}</div>}
                {ct.enzyme&&<div className="text-xs text-slate-700"><span className="font-semibold text-violet-800">Enzyme:</span> {ct.enzyme}</div>}
                {ct.biochem&&<div className="text-xs text-slate-700"><span className="font-semibold text-violet-800">Biochemical:</span> {ct.biochem}</div>}
                {ct.specimen&&<div className="text-xs text-slate-500"><span className="font-semibold">Specimen:</span> {ct.specimen}</div>}
              </div>
            );
          })()}
          <ProvenanceBlock result={result}/>
        </div>
      )}
    </div>
  );
}

// ─── PROVENANCE BLOCK ────────────────────────────────────────
// Shows, for one result, where its evidence comes from: the source behind each
// supporting marker, and the source behind each scoring mechanism that actually
// fired on this result. Markers with no recorded source are listed explicitly
// as unsourced — a clinician should be able to see which parts of a ranking
// rest on published evidence and which rest on expert curation alone.
function ProvenanceBlock({result}){
  const [open,setOpen]=useState(false);

  const rows=result.supporting.map(m=>{
    const keys=[...new Set([...(m.ref||[]),...(m.analyte?.ref||[])])];
    const pending=m.refPending||m.analyte?.refPending||null;
    return {label:m.analyte?.name??m.id, panel:m.panel, keys, pending};
  });
  const sourced=rows.filter(r=>r.keys.length).length;

  // Only list mechanisms that actually affected THIS result.
  const methods=[];
  if(result.supporting.some(m=>m.covariateZ!=null)) methods.push("covariateModel");
  if(result.analyticalCeiling) methods.push("analyticalCeiling");
  methods.push("lrProduct");
  methods.push("tailModel");

  const allKeys=[...new Set([...rows.flatMap(r=>r.keys),...methods.flatMap(k=>METHOD_REFS[k]?.ref??[])])];

  return(
    <div className="border-t border-slate-100 pt-2.5">
      <button onClick={()=>setOpen(o=>!o)}
        className="w-full flex items-center gap-2 text-left group"
        aria-expanded={open}>
        <span className="text-[10px] uppercase tracking-widest font-bold text-slate-400 group-hover:text-slate-600">Evidence &amp; provenance</span>
        <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold ${sourced===rows.length&&rows.length>0?"bg-emerald-50 text-emerald-700 border border-emerald-200":sourced>0?"bg-amber-50 text-amber-700 border border-amber-200":"bg-slate-100 text-slate-500 border border-slate-200"}`}>
          {sourced}/{rows.length} markers sourced
        </span>
        <span className="text-[9px] text-slate-400">· {allKeys.length} reference{allKeys.length===1?"":"s"}</span>
        <svg className={`w-3 h-3 text-slate-300 ml-auto transition-transform ${open?"rotate-180":""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7"/>
        </svg>
      </button>

      {open&&(
        <div className="mt-2 space-y-3">
          {rows.length>0&&(
            <div>
              <div className="text-[9px] uppercase tracking-widest font-bold text-slate-300 mb-1">Marker sources</div>
              <div className="space-y-1">
                {rows.map((r,i)=>(
                  <div key={i} className="flex items-baseline gap-2 flex-wrap text-[11px]">
                    <span className="text-[9px] font-bold text-slate-300 w-7 flex-shrink-0">{r.panel}</span>
                    <span className="text-slate-600 flex-1 min-w-[7rem]">{r.label}</span>
                    <SourceChips refs={r.keys}/>
                    {r.pending&&(
                      <span className="text-[9px] italic text-amber-600" title="Attribution carried over from an earlier code comment; not yet resolved to a PMID or DOI.">
                        unverified: {r.pending}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="text-[9px] uppercase tracking-widest font-bold text-slate-300 mb-1">Method sources</div>
            <div className="space-y-1">
              {methods.map(k=>{
                const M=METHOD_REFS[k]; if(!M) return null;
                return(
                  <div key={k} className="flex items-baseline gap-2 flex-wrap text-[11px]">
                    <span className="text-slate-600 flex-1 min-w-[7rem]" title={M.claim}>{M.label}</span>
                    <SourceChips refs={M.ref}/>
                  </div>
                );
              })}
            </div>
          </div>

          <p className="text-[10px] text-slate-400 leading-relaxed">
            Reference intervals, signature weights and context priors are expert-curated for this tool and are
            <span className="font-semibold text-slate-500"> not individually traced to published values</span>. Chips link to PubMed. This is decision support, not a diagnosis.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── MODEL VIEW ──────────────────────────────────────────────
function ModelView({learnedWeights,trainingExamples}){
  const [filter,setFilter]=useState("all");
  const confirmed=trainingExamples.filter(ex=>ex.confirmedDxId);
  const dxCounts={};
  for(const ex of confirmed) dxCounts[ex.confirmedDxId]=(dxCounts[ex.confirmedDxId]||0)+1;
  const disorders=DISORDERS.filter(d=>{
    if(filter==="trained") return (dxCounts[d.id]||0)>=2;
    if(filter==="pending") return (dxCounts[d.id]||0)>0&&(dxCounts[d.id]||0)<2;
    return true;
  });
  return(
    <div className="max-w-screen-xl mx-auto px-5 py-5 space-y-5">
      <div className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-800">Model</h2>
          <p className="text-xs text-slate-400 mt-0.5">{confirmed.length} confirmed {confirmed.length===1?"case":"cases"} · {Object.keys(dxCounts).length} disorders with training data</p>
        </div>
        <div className="flex items-center gap-1 bg-slate-100 rounded-lg p-1">
          {[["all","All"],["trained","Active"],["pending","Pending"]].map(([v,l])=>(
            <button key={v} onClick={()=>setFilter(v)} className={`text-[11px] px-2.5 py-1 rounded-md font-medium transition-colors ${filter===v?"bg-white text-slate-800 shadow-sm":"text-slate-500 hover:text-slate-700"}`}>{l}</button>
          ))}
        </div>
      </div>
      {confirmed.length===0?(
        <div className="border border-dashed border-slate-200 rounded-xl py-12 text-center">
          <div className="text-sm font-semibold text-slate-500">No confirmed diagnoses yet</div>
          <p className="text-xs text-slate-400 mt-1 max-w-sm mx-auto">Open a case, analyze, and confirm the diagnosis in the Results tab.</p>
        </div>
      ):(
        <>
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 text-center">
              <div className="text-2xl font-black text-slate-800">{confirmed.length}</div>
              <div className="text-[10px] uppercase tracking-widest font-semibold text-slate-400 mt-0.5">Confirmed cases</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 text-center">
              <div className="text-2xl font-black text-violet-700">{Object.keys(dxCounts).length}</div>
              <div className="text-[10px] uppercase tracking-widest font-semibold text-slate-400 mt-0.5">Disorders trained</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 text-center">
              <div className="text-2xl font-black text-emerald-700">{DISORDERS.filter(d=>(dxCounts[d.id]||0)>=2).length}</div>
              <div className="text-[10px] uppercase tracking-widest font-semibold text-slate-400 mt-0.5">Active (n≥2)</div>
            </div>
          </div>
          <div className="space-y-2">
            {disorders.map(d=>{
              const n=dxCounts[d.id]||0, dLW=learnedWeights[d.id]||{}, cc=CAT_CLR[d.category]??"#64748b", isActive=n>=2;
              return(
                <div key={d.id} className={`bg-white border rounded-xl px-4 py-3 ${isActive?"border-slate-200":"border-slate-100"}`}>
                  <div className="flex items-center gap-3 mb-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-sm text-slate-800">{d.name}</span>
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-white" style={{background:cc}}>{d.category}</span>
                        {isActive&&<span className="text-[10px] text-violet-700 bg-violet-50 border border-violet-200 px-1.5 py-0.5 rounded font-semibold">active</span>}
                      </div>
                    </div>
                    <span className={`text-xs font-bold px-2 py-1 rounded-lg ${isActive?"bg-violet-100 text-violet-700":"bg-slate-100 text-slate-500"}`}>n={n}</span>
                  </div>
                  {isActive&&(
                    <div className="flex flex-wrap gap-1.5">
                      {d.signature.map(sig=>{
                        const analyte=ANALYTE_MAP[sig.id]; if(!analyte) return null;
                        const lw=dLW[sig.id], delta=lw?wtDelta(lw.adjustedWeight,sig.weight):null;
                        return(
                          <div key={sig.id} className={`text-[11px] px-2 py-1 rounded-lg border flex items-center gap-1.5 ${delta?.up?"bg-emerald-50 border-emerald-200":delta&&!delta.up?"bg-red-50 border-red-200":"bg-slate-50 border-slate-200"}`}>
                            <span className="font-semibold text-slate-600">{analyte.name}</span>
                            {lw?.lr!=null&&<span className={`font-mono text-[10px] ${lrColor(lw.lr)}`}>LR={lw.lr.toFixed(1)}</span>}
                            {delta&&<span className={`text-[10px] font-bold ${delta.up?"text-emerald-700":"text-red-600"}`}>{delta.up?"▲":"▼"}{Math.abs(delta.pct)}%</span>}
                            {lw?.nPos>0&&<span className="text-[9px] text-slate-300">({lw.nPos}+/{lw.nNeg}-)</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {!isActive&&n>0&&<p className="text-[11px] text-slate-400">{n} confirmation{n!==1?"s":""} recorded — needs ≥2 to activate weight adjustments.</p>}
                </div>
              );
            })}
          </div>
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500 leading-relaxed">
            <strong className="text-slate-700">How learning works:</strong> Each confirmed case contributes to an empirical LR⁺ per analyte-disorder pair (Laplace-smoothed). The blend between prior and empirical weights scales with evidence count: full empirical requires ≥8 positive and ≥4 negative examples. <strong className="text-slate-700">▲/▼</strong> shows weight shift from the literature prior.
          </div>
        </>
      )}
    </div>
  );
}

// ─── MONITORING GUIDANCE KB ──────────────────────────────────
// ─── CONFIRMATORY / SECOND-TIER TESTING RECOMMENDATIONS ─────
// Per-disorder recommended confirmatory tests when score reaches MODERATE or HIGH.
// Based on ACMG technical standards: Sharer 2018, Gallagher 2018, Miller 2021.
const CONFIRMATORY = {
  PKU:    {molecular:"PAH gene sequencing",enzyme:null,biochem:"BH4 loading test (sapropterin); urine pterins + DHPR activity to exclude BH4 disorders",specimen:"Plasma (fasting preferred)"},
  PTPS:   {molecular:"PTS gene sequencing",enzyme:"DHPR activity (dried blood spot)",biochem:"Urine pterins (biopterin, neopterin); prolactin + HVA/5-HIAA in CSF",specimen:"Urine + CSF + DBS"},
  DHPR:   {molecular:"QDPR gene sequencing",enzyme:"DHPR activity (dried blood spot)",biochem:"Urine pterins; CSF neurotransmitters (HVA, 5-HIAA, 3-O-methyldopa)",specimen:"DBS + urine + CSF"},
  MSUD:   {molecular:"BCKDHA, BCKDHB, DBT gene panel",enzyme:"BCKD activity (fibroblasts/lymphocytes)",biochem:"Alloisoleucine confirmation by LC-MS/MS or amino acid analyser",specimen:"Plasma + fibroblasts"},
  CBS:    {molecular:"CBS gene sequencing",enzyme:"CBS activity (fibroblasts/liver)",biochem:"Total homocysteine (reducing agent method); plasma Met, B12, folate",specimen:"Plasma (EDTA, on ice)"},
  TYR1:   {molecular:"FAH gene sequencing",enzyme:"FAH activity (DBS/lymphocytes)",biochem:"Urine succinylacetone (SA) — pathognomonic; plasma alpha-fetoprotein",specimen:"Urine + plasma"},
  NKH:    {molecular:"GLDC, AMT, GCSH gene panel",enzyme:"GCS activity (liver biopsy)",biochem:"CSF glycine + simultaneous plasma glycine → CSF:plasma ratio (>0.08 diagnostic)",specimen:"CSF (pre-valproate) + plasma"},
  CITR1:  {molecular:"ASS1 gene sequencing",enzyme:"ASS activity (fibroblasts)",biochem:"Plasma citrulline >100 µmol/L strongly supports; >1000 = classic",specimen:"Plasma"},
  ASA_AC: {molecular:"ASL gene sequencing",enzyme:"ASL activity (RBC)",biochem:"Urine ASA (argininosuccinic acid) — pathognomonic",specimen:"Plasma + urine"},
  OTC:    {molecular:"OTC gene sequencing (X-linked; carrier females may need functional testing)",enzyme:"OTC activity (liver biopsy — invasive, rarely done)",biochem:"Urine orotic acid (elevated in OTC, normal in CPS1/NAGS); allopurinol loading test in suspected female carriers",specimen:"Urine + plasma"},
  CPS1:   {molecular:"CPS1 gene sequencing",enzyme:"CPS1 activity (liver biopsy)",biochem:"Low/absent citrulline with normal orotic acid distinguishes from OTC",specimen:"Plasma + urine (orotic acid)"},
  PA:     {molecular:"PCCA, PCCB gene panel",enzyme:"PCC activity (fibroblasts/lymphocytes)",biochem:"Urine methylcitric acid + 3-OH-propionic acid; C3/glycine ratio; urine propionylglycine",specimen:"Urine OA + plasma AC + PAA"},
  MMA:    {molecular:"MMUT, MMAA, MMAB gene panel",enzyme:"MCM activity (fibroblasts) + cobalamin complementation studies",biochem:"Urine MMA (quantitative); plasma total Hcy to exclude cblC; vitamin B12 level",specimen:"Urine OA + plasma + serum B12"},
  CBLC:   {molecular:"MMACHC gene sequencing (cblC); MMADHC (cblD)",enzyme:"Cobalamin complementation (fibroblasts)",biochem:"Plasma total Hcy (elevated) + urine MMA (elevated) + low Met — triad diagnostic; ophthalmology exam urgently",specimen:"Plasma + urine + fibroblasts"},
  IVA:    {molecular:"IVD gene sequencing",enzyme:"IVD activity (fibroblasts)",biochem:"Urine isovalerylglycine (UAG) — specific; distinguish C5 isomers by LC-MS/MS",specimen:"Urine acylglycines + plasma AC"},
  GA1:    {molecular:"GCDH gene sequencing",enzyme:"GCDH activity (fibroblasts/leukocytes)",biochem:"Urine 3-OH-glutaric acid (more specific than GA); plasma C5DC; brain MRI (frontotemporal atrophy)",specimen:"Urine OA + plasma AC + MRI"},
  GA2:    {molecular:"ETFA, ETFB, ETFDH gene panel",enzyme:"ETF/ETFDH activity (fibroblasts)",biochem:"Riboflavin trial (100–300 mg/day) for late-onset MADD; urine EMA + multi-chain dicarboxylic acids",specimen:"Urine OA + plasma AC"},
  MCD:    {molecular:"BTD (biotinidase) + HLCS gene panel",enzyme:"Biotinidase activity (serum/DBS) — FIRST test",biochem:"Serum biotinidase activity (quantitative); urine 3-OH-isovaleric acid, 3-methylcrotonylglycine",specimen:"Serum + urine OA"},
  MCAD:   {molecular:"ACADM gene sequencing (c.985A>G accounts for ~80%)",enzyme:"MCAD activity (fibroblasts — rarely needed)",biochem:"Urine hexanoylglycine + suberylglycine (UAG); plasma C8/C10 ratio",specimen:"Urine acylglycines + plasma AC"},
  VLCAD:  {molecular:"ACADVL gene sequencing",enzyme:"VLCAD activity (fibroblasts/lymphocytes); acylcarnitine flux studies",biochem:"Plasma C14:1/C16 ratio; fasting study (supervised, AVOID in acute illness)",specimen:"Plasma AC + fibroblasts"},
  LCHAD:  {molecular:"HADHA gene sequencing (c.1528G>C common mutation)",enzyme:"LCHAD/TFP activity (fibroblasts)",biochem:"Plasma 3-OH-long-chain acylcarnitines; maternal history (AFLP/HELLP); eye exam (retinopathy)",specimen:"Plasma AC + fibroblasts + ophthalmology"},
  CPT1:   {molecular:"CPT1A gene sequencing",enzyme:"CPT1 activity (fibroblasts/lymphocytes)",biochem:"C0/(C16+C18) ratio markedly elevated (>100); fasting study contraindicated unless supervised",specimen:"Plasma AC + fibroblasts"},
  CPT2:   {molecular:"CPT2 gene sequencing",enzyme:"CPT2 activity (fibroblasts/muscle)",biochem:"Elevated long-chain AC (C16, C18:1, C18) with low C0; CK in myopathic form",specimen:"Plasma AC + fibroblasts + CK"},
  PCD:    {molecular:"SLC22A5 gene sequencing",enzyme:null,biochem:"Plasma free AND total carnitine (both profoundly low <5 µmol/L); exclude secondary causes first; fibroblast carnitine uptake study",specimen:"Plasma carnitine + fibroblasts"},
  SCAD:   {molecular:"ACADS gene sequencing (caution: common polymorphisms)",enzyme:"SCAD activity (fibroblasts)",biochem:"Urine EMA — non-specific; C4 on AC; clinical significance uncertain in most NBS-identified cases",specimen:"Urine OA + plasma AC"},
  BKT:    {molecular:"ACAT1 gene sequencing",enzyme:"T2 (mitochondrial thiolase) activity (fibroblasts)",biochem:"Urine tiglylglycine + 2-methylacetoacetic acid (pathognomonic pair); sample DURING or shortly after ketoacidotic episode",specimen:"Urine OA (acute sample) + fibroblasts"},
  HMGCL:  {molecular:"HMGCL gene sequencing",enzyme:"HMG-CoA lyase activity (fibroblasts/leukocytes)",biochem:"Urine 3-OH-3-methylglutaric acid; plasma C6DC (3-methylglutarylcarnitine)",specimen:"Urine OA + plasma AC"},
  SCOT:   {molecular:"OXCT1 gene sequencing",enzyme:"SCOT activity (fibroblasts/leukocytes)",biochem:"Persistent ketosis in fed state; NORMAL organic acids and NORMAL acylcarnitines — diagnosis of exclusion",specimen:"Plasma ketones + fibroblasts"},
  HMGCS2D:{molecular:"HMGCS2 gene sequencing",enzyme:"HMG-CoA synthase 2 activity (liver — rarely available)",biochem:"Hypoketotic hypoglycaemia with NORMAL acylcarnitines; mild dicarboxylic aciduria during crisis",specimen:"Plasma BHB + glucose + AC (during fasting episode)"},
  PDHD:   {molecular:"PDHA1, PDHB, DLAT, DLD, PDHX gene panel",enzyme:"PDH complex activity (fibroblasts/muscle/leukocytes)",biochem:"Blood lactate + pyruvate with L/P ratio; CSF lactate; thiamine trial",specimen:"Plasma (paired L/P) + fibroblasts + CSF"},
  PCDEF:  {molecular:"PC gene sequencing",enzyme:"Pyruvate carboxylase activity (fibroblasts/leukocytes)",biochem:"Plasma amino acids (Gln, Cit elevated in type B); blood lactate + L/P ratio; ammonia",specimen:"Plasma + fibroblasts"},
  ETHE1D: {molecular:"ETHE1 gene sequencing",enzyme:null,biochem:"Urine EMA (very high, 10–1000× ULN); urine thiosulfate (elevated); plasma C4; consider liver transplant evaluation",specimen:"Urine OA + plasma AC"},
  MLYCD:  {molecular:"MLYCD gene sequencing",enzyme:"Malonyl-CoA decarboxylase activity (fibroblasts)",biochem:"Urine malonic acid (markedly elevated); plasma C3-DC (malonylcarnitine); echocardiography (cardiomyopathy)",specimen:"Urine OA + plasma AC + echo"},
  GAMT:   {molecular:"GAMT gene sequencing",enzyme:null,biochem:"Urine guanidinoacetate (GAA) — markedly elevated; plasma GAA elevated; brain MRS (creatine peak absent/reduced)",specimen:"Urine + plasma GAA + brain MRS"},
  MTHFR:  {molecular:"MTHFR gene sequencing (severe deficiency, not common C677T polymorphism)",enzyme:"MTHFR activity (fibroblasts)",biochem:"Total homocysteine (elevated); Met (low); CSF 5-methylTHF (low)",specimen:"Plasma + CSF folate"},
  HHH:    {molecular:"SLC25A15 gene sequencing",enzyme:null,biochem:"Urine homocitrulline (elevated — pathognomonic); urine orotic acid; plasma ornithine markedly elevated",specimen:"Urine amino acids + plasma"},
};

// Per-disorder treatment context, monitoring targets, and analyte-specific
// clinical interpretation for the monitoring report.
const MONITORING_GUIDANCE = {
  PKU: {
    interventions:"Low-phenylalanine diet (Phe-free formula + controlled natural protein). Sapropterin (BH4) in responsive cases (≥30% Phe reduction on loading test). Large neutral amino acid supplementation in some protocols. IMPORTANT: rule out BH4 disorders before commencing PKU dietary management.",
    targets:"Phe target: 120–360 µmol/L (classic PKU, paediatric); 120–600 µmol/L (adults, some guidelines). Tyr should remain in range — low Tyr indicates under-supplementation of formula.",
    analytes:{
      Phe:{good:"Phe within target — dietary control adequate.",hi:"Phe above target — review Phe intake, formula compliance, and protein consumption from natural foods.",lo:"Phe below target — may indicate over-restriction; risk of essential amino acid deficiency."},
      Tyr:{good:"Tyr within range.",lo:"Low Tyr suggests insufficient Phe-free formula intake or inadequate Tyr supplementation — review formula dose.",hi:"Tyr elevated — assess for over-supplementation or secondary cause."},
    },
  },
  PTPS: {
    interventions:"BH4 (sapropterin) 1–10 mg/kg/day (lower dose than PKU BH4-responsiveness — full cofactor replacement). L-dopa/carbidopa (dopamine replacement — start low, titrate slowly). 5-hydroxytryptophan (serotonin precursor). Dietary Phe restriction if BH4 does not fully normalise Phe. Monitor neurotransmitters via CSF HVA/5-HIAA periodically; serum prolactin as surrogate for dopamine adequacy (elevated prolactin = dopamine under-replaced).",
    targets:"Phe: 120–360 µmol/L (paediatric). Tyr: within normal range. CSF HVA and 5-HIAA: within age-appropriate reference ranges. Serum prolactin: within normal range (marker of adequate dopamine replacement). Neurodevelopmental milestones.",
    analytes:{
      Phe:{good:"Phe within target — BH4 dose adequate for PAH activity.",hi:"Phe above target — review BH4 dose and dietary compliance.",lo:"Phe below normal — may indicate over-restriction."},
      Tyr:{good:"Tyr within range — dopamine precursor available.",lo:"Tyr low — review Tyr supplementation and BH4 dose.",hi:"Tyr elevated — review supplementation."},
    },
  },
  DHPR: {
    interventions:"BH4 (sapropterin) + L-dopa/carbidopa + 5-hydroxytryptophan (same as PTPS). FOLINIC ACID supplementation — ESSENTIAL and specific to DHPR deficiency: DHPR maintains folate in active tetrahydro form; its deficiency causes cerebral folate deficiency independent of dietary folate. Standard folic acid is NOT adequate (also needs DHPR for activation in brain). Selegiline (MAO-B inhibitor) may be added. Monitor for white matter changes and basal ganglia calcifications on brain MRI.",
    targets:"Phe: 120–360 µmol/L. CSF HVA/5-HIAA within range. Serum prolactin normal. CSF folate: within normal range (marker of folinic acid adequacy). Annual/biennial brain MRI for white matter and calcification surveillance.",
    analytes:{
      Phe:{good:"Phe within target.",hi:"Phe above target — review BH4 and dietary compliance.",lo:"Phe below normal."},
      Tyr:{good:"Tyr within range.",lo:"Tyr low — review supplementation and BH4.",},
    },
  },
  DRD: {
    interventions:"Levodopa/carbidopa at very low dose (1–3 mg/kg/day) — response is dramatic, sustained, and nearly pathognomonic. Start low to avoid dyskinesias. Lifelong treatment required. Higher doses or adding 5-HTP usually not needed. Clinical response and serum prolactin normalisation monitor adequacy.",
    targets:"Dystonia resolution. Normal gait and motor function. Serum prolactin within normal range. No dyskinesias (sign of over-dosing).",
    analytes:{
      Tyr:{lo:"Tyr mildly low — reflects impaired neuronal tyrosine hydroxylase (brain BH4 deficiency); should not be used alone as a diagnostic marker.",good:"Tyr within range."},
    },
  },
  SR_DEF: {
    interventions:"L-dopa/carbidopa + 5-hydroxytryptophan. BH4 supplementation generally not needed (peripheral Phe normal — hepatic PAH intact). Titrate neurotransmitter precursors against CSF HVA/5-HIAA and serum prolactin. Avoid under-dosing — this disease is frequently under-treated due to diagnostic delay.",
    targets:"Resolution of dystonia and motor symptoms. Diurnal fluctuation should improve with adequate dosing. CSF HVA/5-HIAA normalisation. Serum prolactin within normal range.",
    analytes:{
      Tyr:{lo:"Tyr mildly low — reflects impaired neuronal TH activity (brain-specific BH4 deficiency); standard PAA is a weak marker for this disorder.",good:"Tyr within range."},
    },
  },
  NKH: {
    interventions:"Sodium benzoate (primary — conjugates glycine to hippurate for urinary excretion, reducing plasma glycine; dose 250–750 mg/kg/day in 3–4 divided doses). NMDA receptor antagonists: dextromethorphan (5–35 mg/kg/day, widely used) or ketamine — reduce seizures and improve tone by blocking glycine-potentiated NMDA excitotoxicity; these target the neurological mechanism, not the metabolic defect. Pyridoxine (B6) trial (GCS requires PLP cofactor). Folinic acid considered in some patients (GCS block impairs methylene-THF generation, potentially affecting folate cycle). Standard antiepileptic drugs for seizures. IMPORTANT: sodium benzoate reduces plasma glycine effectively but has limited effect on CSF glycine — neurotransmitter effects persist despite plasma normalisation.",
    targets:"Plasma glycine target: <75–120 µmol/L (institutional variation; some centres target <75 µmol/L). CSF glycine monitoring — should decrease with treatment but often remains elevated. EEG: aim to suppress burst-suppression pattern. Seizure frequency reduction. Neurodevelopmental monitoring — primary outcome measure.",
    analytes:{
      Gly:{good:"Glycine within target on sodium benzoate — metabolic control adequate. Note: plasma control does not guarantee CSF normalisation.",hi:"Glycine above target — review sodium benzoate dose and compliance. Check for intercurrent illness (catabolic states release glycine from collagen/muscle). Correlate with seizure control.",lo:"Glycine below normal — possible sodium benzoate over-dosing; risk of glycine deficiency; review dose."},
      Ser:{lo:"Serine mildly low — may reflect reduced methylene-THF generation from impaired GCS; consider folinic acid supplementation.",good:"Serine within range."},
      Thr:{hi:"Threonine mildly elevated — minor secondary finding from impaired glycine catabolism (threonine→glycine pathway backup); not a primary treatment target.",good:"Threonine within range."},
    },
  },
  MSUD: {
    interventions:"BCAA-restricted diet with MSUD formula (Leu-free or low-BCAA). Isoleucine and valine supplementation commonly required. Thiamine trial in thiamine-responsive variant. Liver transplant curative.",
    targets:"Leu target: 75–200 µmol/L. Ile and Val should remain within normal range. AlloIle should be undetectable.",
    analytes:{
      Leu:{good:"Leucine within target range — BCAA restriction effective.",hi:"Leucine above target — risk of neurological decompensation; review diet, check for intercurrent illness triggering catabolism.",lo:"Leucine below target — risk of essential BCAA deficiency; may need to relax restriction."},
      Ile:{good:"Isoleucine within range.",lo:"Isoleucine low — commonly seen with aggressive Leu restriction; supplement Ile as needed.",hi:"Isoleucine elevated — adjust individual BCAA intake."},
      Val:{good:"Valine within range.",lo:"Valine low — supplement Val as needed.",hi:"Valine elevated — adjust intake."},
      AlloIle:{good:"Alloisoleucine undetectable — consistent with good metabolic control.",hi:"Alloisoleucine detectable — signals active BCKDC substrate accumulation; review control urgently."},
    },
  },
  CBS: {
    interventions:"Pyridoxine (B6) trial — ~50% are B6-responsive. B6-responsive: high-dose pyridoxine. B6-non-responsive: methionine-restricted diet + betaine (homocysteine remethylation), folate, B12.",
    targets:"Total homocysteine target: <50 µmol/L (ideally <30 µmol/L). Methionine should remain within normal range.",
    analytes:{
      Hcy:{good:"Homocysteine within target — treatment effective.",hi:"Homocysteine above target — increased thrombotic and lens dislocation risk; review B6/betaine dose and dietary compliance.",lo:"Homocysteine below normal — ensure Met not excessively restricted."},
      Met:{good:"Methionine within range.",hi:"Methionine elevated — review dietary Met intake and betaine dose (betaine remethylation raises Met).",lo:"Methionine low — may reflect over-restriction; risk of Met deficiency."},
    },
  },
  TYR1: {
    interventions:"Nitisinone (NTBC) — blocks 4-HPPD upstream of succinylacetone. Tyrosine- and phenylalanine-restricted diet required alongside NTBC (since 4-HPPD block accumulates Tyr). Liver transplant in refractory cases.",
    targets:"Succinylacetone (SA) should be undetectable on NTBC. Tyr target on NTBC: 200–500 µmol/L is typical (NTBC causes secondary Tyr elevation — excessive Tyr accumulation causes ocular/skin toxicity). AFP normalisation is a key treatment endpoint.",
    analytes:{
      SA:{good:"Succinylacetone undetectable — NTBC dose adequate, FAH pathway effectively blocked.",hi:"Succinylacetone detectable on NTBC — critically important finding; indicates NTBC under-dosing or compliance failure. Check NTBC levels and renal tubular function urgently."},
      Tyr:{good:"Tyrosine within expected on-treatment range (elevation is expected and required on NTBC).",hi:"Tyrosine markedly elevated on NTBC — risk of oculocutaneous toxicity (pseudodendritic keratitis, painful photophobia); review dietary Phe/Tyr restriction.",lo:"Tyrosine below expected — assess dietary restriction; very low Tyr on NTBC suggests over-restriction."},
      Met:{hi:"Methionine elevated — may reflect residual or recurrent liver disease on NTBC; check LFTs and AFP.",good:"Methionine within range — liver function appears stable."},
    },
  },
  ARG1: {
    interventions:"Protein restriction (natural protein limit based on tolerance) + arginine-free/low formula. Nitrogen scavengers: sodium benzoate and/or sodium phenylacetate/phenylbutyrate (reduces nitrogen load). Dietary management aims to prevent arginine accumulation while maintaining adequate nitrogen balance. Note: arginine is required for creatine biosynthesis (via GATM) — arginine restriction on treatment may reduce creatine availability; monitor serum creatinine as a surrogate for total body creatine stores.",
    targets:"Arginine target: 50–200 µmol/L (some centres target <150 µmol/L). Glutamine reflects ammonia burden — target within normal range. Alanine normalisation reflects overall nitrogen balance. BCAAs should remain within low-normal range (dietary restriction effects expected but deficiency should be avoided). Serum creatinine should remain within low-normal range.",
    analytes:{
      Arg:{good:"Arginine within target — nitrogen restriction effective.",hi:"Arginine above target — increased risk of neurological toxicity and progressive spastic diplegia; review protein restriction and scavenger dosing.",lo:"Arginine low — risk of arginine deficiency; titrate protein restriction carefully."},
      Gln:{good:"Glutamine within range — ammonia burden adequately controlled.",hi:"Glutamine elevated — marker of ongoing hyperammonemia; review nitrogen scavenger dose, protein intake, and check for intercurrent illness-driven catabolism.",lo:"Glutamine low — non-specific; monitor nutritional status."},
      Ala:{good:"Alanine within range — overall nitrogen balance adequate.",hi:"Alanine elevated — reflects nitrogen excess or catabolism; correlate with ammonia level and clinical status.",lo:"Alanine low — possible over-restriction or inadequate caloric intake."},
      Leu:{good:"Leucine within range.",lo:"Leucine below normal — consistent with protein restriction therapy; ensure not excessive. Monitor for BCAA deficiency syndrome.",hi:"Leucine elevated — review protein intake."},
      Ile:{lo:"Isoleucine below normal — protein restriction effect; monitor for deficiency.",good:"Within range.",hi:"Elevated — review intake."},
    },
  },
  GAMT: {
    interventions:"Creatine monohydrate supplementation (primary treatment — restores brain and muscle creatine). Ornithine supplementation (reduces GATM activity via product inhibition, decreasing GAA production and its neurotoxic accumulation). Arginine restriction (reduces GATM substrate, decreasing GAA production). All three in combination optimise biochemical control.",
    targets:"Guanidinoacetate (GAA) normalisation on urine testing. Brain creatine peak restoration on MRS. Seizure frequency reduction. Creatine/creatinine normalisation in plasma.",
    analytes:{
      Arg:{lo:"Arginine low — intentional on arginine-restricted diet to reduce GAA production; monitor for deficiency.",good:"Arginine within low-normal range — restriction appropriate."},
      Gly:{good:"Glycine within range.",hi:"Glycine elevated — non-specific; may reflect reduced consumption via GATM reaction."},
    },
  },
  GATM: {
    interventions:"Creatine monohydrate supplementation — highly effective; full neurological recovery possible with early treatment. No dietary restriction required (GAA does not accumulate in GATM deficiency).",
    targets:"Brain creatine restoration on MRS (primary endpoint). Developmental milestones. Plasma creatinine normalisation.",
    analytes:{
      Arg:{lo:"Arginine low — may reflect reduced GATM activity effect on arginine consumption; generally mild.",good:"Arginine within range."},
    },
  },
  OTC: {
    interventions:"Protein restriction + essential amino acid supplementation. Nitrogen scavengers: sodium benzoate, sodium phenylbutyrate, or glycerol phenylbutyrate. Citrulline or arginine supplementation (arginine essential downstream of the block). Liver transplant curative in severe cases.",
    targets:"Glutamine target: within normal range (primary ammonia marker). Orotic acid (UOA) should be suppressed on treatment. Citrulline should normalise with supplementation. Arginine should be maintained in normal range.",
    analytes:{
      Gln:{good:"Glutamine within range — ammonia load well-controlled.",hi:"Glutamine elevated — ongoing hyperammonemia; review scavenger dosing and protein intake. Urgent ammonia level if markedly elevated.",lo:"Glutamine low — monitor nutritional status."},
      Ala:{good:"Alanine within range.",hi:"Alanine elevated — nitrogen excess; review dietary management.",lo:"Alanine low — review caloric and protein intake."},
      Cit:{lo:"Citrulline low — ensure adequate citrulline supplementation (citrulline is the preferred nitrogen donor supplement in OTC deficiency).",good:"Citrulline within range — supplementation adequate.",hi:"Citrulline elevated — review supplementation dose."},
      Arg:{lo:"Arginine low — arginine is essential downstream of the OTC block; supplement as indicated.",good:"Arginine within range.",hi:"Arginine elevated — review supplementation."},
    },
  },
  CPS1: {
    interventions:"Protein restriction + essential amino acid supplementation. N-carbamylglutamate (NCG/carglumic acid) — specifically effective as NAGS activator in NAGS deficiency and sometimes useful in CPS1. Nitrogen scavengers. Citrulline supplementation (essential downstream of block).",
    targets:"Glutamine as ammonia marker — target within range. Citrulline target: low-normal to normal with supplementation. Arginine supplementation required.",
    analytes:{
      Gln:{good:"Glutamine within range.",hi:"Glutamine elevated — hyperammonemia; review management and check plasma ammonia.",lo:"Low — monitor nutritional status."},
      Cit:{lo:"Citrulline low — expected in CPS1 (no carbamyl phosphate for OTC); maintain supplementation.",good:"Citrulline within supplemented range.",hi:"Citrulline elevated — review supplementation."},
    },
  },
  PA: {
    interventions:"Protein restriction (especially odd-chain precursors: Ile, Val, Met, Thr) + propionic acid-free formula. Biotin supplementation (PCC requires biotin as cofactor). Metronidazole to reduce gut propionate production. Carnitine supplementation. Liver or liver+kidney transplant in severe cases.",
    targets:"C3 acylcarnitine target: <5 µmol/L ideally; <10 µmol/L acceptable. Methylcitric acid on UOA should be suppressed. Glycine within range. Carnitine (C0) should be maintained within normal range with supplementation.",
    analytes:{
      Gly:{good:"Glycine within range.",hi:"Glycine elevated — non-specific secondary finding in PA; monitor but less specific than C3/methylcitric for control assessment.",},
      Ala:{good:"Alanine within range.",hi:"Alanine elevated — may reflect intercurrent illness or excess nitrogen; correlate with clinical status.",},
    },
  },
  MMA: {
    interventions:"Protein restriction (Ile, Val, Met, Thr restriction) + MMA-free/low formula. B12 supplementation (high-dose hydroxocobalamin) — essential for cblA/cblB subtypes; minimal response in mut⁰. Carnitine supplementation. Metronidazole. Renal monitoring (MMA nephropathy). Liver or liver+kidney transplant.",
    targets:"MMA (urine) target: <500 mmol/mol Cr (ideally lower). C3 target: <5 µmol/L. Glycine within range. Renal function monitoring essential.",
    analytes:{
      Gly:{good:"Glycine within range.",hi:"Glycine elevated — non-specific; monitor.",},
    },
  },
  CBLC: {
    interventions:"Hydroxocobalamin (IM or SC) — high-dose, lifelong. Betaine (for homocysteine remethylation). Folate (5-methylTHF). Carnitine. Methionine supplementation if low. Early treatment critical for retinal and neurological outcomes.",
    targets:"Homocysteine target: <50 µmol/L (ideally <30 µmol/L). MMA (urine) should normalise with hydroxocobalamin. Methionine should be maintained within normal range.",
    analytes:{
      Hcy:{good:"Homocysteine within target — hydroxocobalamin dose effective.",hi:"Homocysteine above target — review hydroxocobalamin dose, frequency, and compliance. Check folate and B12 levels. Increased risk of retinopathy progression.",lo:"Homocysteine low — optimal or over-supplemented."},
      Met:{lo:"Methionine low — ensure methionine supplementation adequate; deficiency worsens neurological outcome.",good:"Methionine within range.",hi:"Methionine elevated — review betaine dose (betaine remethylation raises Met)."},
    },
  },
  GA1: {
    interventions:"Low-lysine AND low-tryptophan diet + lysine/tryptophan-free amino acid mixture (both lysine and tryptophan catabolise to glutaryl-CoA — both must be restricted). L-carnitine supplementation (secondary carnitine depletion from C5DC). EMERGENCY PROTOCOL at every febrile illness (temperature >38.5°C): immediately increase caloric intake as glucose, add emergency carnitine dose, seek medical review — preventing striatal injury during the vulnerable window (age 3–36 months) is the primary treatment goal. Diet compliance is the major risk factor for insidious-onset dystonia.",
    targets:"C5DC (glutarylcarnitine) target: <0.5 µmol/L. Glutaric acid (urine) suppressed (note: low-excreter variant may show minimal GA even untreated — C5DC is a more reliable monitoring marker). Carnitine (C0) within normal range with supplementation. Key endpoint: no striatal injury, normal neurodevelopment.",
    analytes:{},
  },
  PDE: {
    interventions:"Pyridoxine (B6) — primary therapy, controls seizures in ~90%. Dose: 15–30 mg/kg/day (neonates); 200 mg/day (older children). Triple therapy (better neurodevelopmental outcome): pyridoxine + dietary lysine restriction (reduces AASA/P6C production) + arginine supplementation (arginine competes with lysine at y+LAT cationic amino acid transport, reducing intestinal lysine absorption and brain lysine entry). Urinary AASA remains elevated after pyridoxine — useful as ongoing disease biomarker.",
    targets:"Seizure freedom. Plasma pipecolic acid normalisation. Urinary AASA reduction (does not fully normalise on pyridoxine alone; decreases with lysine restriction). Neurodevelopmental assessment — only 25% show normal development on pyridoxine monotherapy.",
    analytes:{
      Pip:{hi:"Pipecolic acid elevated — marker of impaired lysine catabolism via peroxisomal pathway; should decrease with triple therapy. Confirms ongoing enzymatic block.",good:"Pipecolic acid within range — catabolism adequate on treatment."},
      Lys:{hi:"Lysine mildly elevated — reduced saccharopine pathway catabolism; review dietary lysine restriction.",good:"Lysine within target range."},
      AAAdp:{hi:"α-Aminoadipic acid elevated — downstream of antiquitin block, proximal accumulation product.",good:"Within range."},
    },
  },
  LPI: {
    interventions:"Citrulline supplementation (preferred over arginine/ornithine — citrulline is not a dibasic amino acid and crosses the intestinal barrier normally; peripheral conversion to arginine bypasses the SLC7A7 defect). Separate L-lysine supplementation (dietary lysine not absorbed normally). Moderate protein restriction chronically; strict restriction + scavengers during acute hyperammonemia. Systemic monitoring: annual chest CT + pulmonary function for PAP; haematology for HLH; renal function and urine protein.",
    targets:"Plasma lysine within reference range with supplementation. Glutamine within normal range (ammonia surrogate). Arginine and ornithine normalisation with citrulline supplementation. No pulmonary, haematological, or renal complications.",
    analytes:{
      Lys:{lo:"Lysine low — impaired intestinal absorption; ensure adequate oral L-lysine supplementation. Lysine deficiency impairs protein synthesis and growth.",good:"Lysine within range — supplementation adequate.",hi:"Lysine elevated — review supplementation dose."},
      Arg:{lo:"Arginine low — downstream of dibasic transport defect; citrulline supplementation should correct via peripheral conversion.",good:"Arginine within range — citrulline conversion adequate."},
      Orn:{lo:"Ornithine low — reduced intestinal absorption; should normalise with adequate citrulline supplementation.",good:"Ornithine within range."},
      Gln:{hi:"Glutamine elevated — ongoing ammonia burden; review citrulline dose and dietary protein intake.",good:"Glutamine within range — urea cycle substrate adequate."},
    },
  },
  MCAD: {
    interventions:"Avoidance of fasting (primary intervention). Emergency regimen during illness (IV glucose if unable to feed). Carnitine supplementation in some centres (not universal). No ongoing dietary restriction when well. Genetic counselling.",
    targets:"C8 acylcarnitine should normalise when patient is well and fed. Carnitine (C0) within normal range. Key endpoint: no hypoglycaemic episodes.",
    analytes:{},
  },
  LCHAD: {
    interventions:"Long-chain fat restriction with MCT supplementation (MCT bypasses LCHAD). Essential fatty acid (DHA) supplementation — critical for retinopathy prevention. Carnitine supplementation. Avoidance of fasting.",
    targets:"C16-OH and C18:1-OH acylcarnitines should normalise on MCT diet. C0 within range with supplementation. Ophthalmology monitoring for retinopathy (independent of metabolic control).",
    analytes:{},
  },
  CPT1: {
    interventions:"Avoidance of prolonged fasting. High-carbohydrate diet. Medium-chain fat is tolerated (bypasses CPT1). Emergency glucose during illness. Carnitine supplementation not indicated (C0 already high).",
    targets:"Free carnitine (C0) expected to be elevated — this is the biochemical phenotype, not a treatment target. Long-chain acylcarnitines (C16, C18) should remain low. Key endpoint: no hypoglycaemic episodes.",
    analytes:{
      C0:{hi:"Free carnitine elevated — this is the expected biochemical phenotype in CPT1 deficiency (high C0 with low long-chain acylcarnitines). Not a target for treatment. Carnitine supplementation is contraindicated.",good:"C0 within range — verify CPT1 diagnosis and clinical context."},
    },
  },
  CPT2: {
    interventions:"Avoid fasting, prolonged exercise, fever, general anaesthesia. High-carbohydrate diet. MCT supplementation. Bezafibrate in some adult myopathic cases. Carnitine supplementation (secondary depletion).",
    targets:"Long-chain acylcarnitines (C16, C18, C18:1) should suppress on MCT diet. C0 should normalise with carnitine supplementation. Key endpoint: absence of rhabdomyolysis episodes.",
    analytes:{},
  },
  IVA: {
    interventions:"Leucine restriction (primary substrate). Glycine supplementation (conjugates isovaleryl-CoA → isovalerylglycine, accelerating excretion). Carnitine supplementation. Avoid prolonged fasting.",
    targets:"C5 acylcarnitine target: <1 µmol/L. Isovalerylglycine (urine) should be suppressed. Carnitine within normal range.",
    analytes:{},
  },
  VLCAD: {
    interventions:"Long-chain fat restriction with MCT supplementation. Avoidance of fasting. Emergency glucose protocol during illness. Carnitine supplementation in some centres.",
    targets:"C14:1 should normalise on MCT diet when well. C0 within range. Key endpoint: absence of cardiomyopathy (neonatal form) and hypoglycaemic episodes.",
    analytes:{},
  },
  HHH: {
    interventions:"Protein restriction + citrulline supplementation (citrulline bypasses the defective ornithine import). Sodium benzoate for nitrogen scavenging. Avoid arginine supplementation — may worsen spastic paraparesis. Emergency ammonia management as per UCD protocols during illness.",
    targets:"Ornithine target: suppress toward normal range (complete normalisation difficult). Glutamine as ammonia surrogate — target within normal range. Citrulline should normalise with supplementation.",
    analytes:{
      Orn:{hi:"Ornithine elevated — primary accumulating metabolite. Review protein restriction and citrulline dose.",good:"Ornithine controlled — metabolic management effective."},
      Gln:{hi:"Glutamine elevated — ongoing hyperammonemia. Review nitrogen scavenger dose and protein intake.",good:"Glutamine within range — ammonia burden controlled."},
    },
  },
  OAT: {
    interventions:"Arginine-restricted diet (arginine is dietary precursor of ornithine — nuts, seeds, meat are high). Semisynthetic essential amino acid supplement. Pyridoxine trial (300–500 mg/day for 2–4 weeks) in all newly diagnosed patients — ~10% B6-responsive, show ≥30% ornithine reduction. Creatine supplementation corrects muscle creatine deficiency. Annual ophthalmological review + ERG essential.",
    targets:"Ornithine target: <200 µmol/L to slow chorioretinal degeneration. Early treatment compliance is critical — delay associated with faster visual loss. Annual ERG and fundoscopy as primary treatment endpoints.",
    analytes:{
      Orn:{good:"Ornithine within target (<200 µmol/L) — arginine restriction effective. Chorioretinal progression likely slowed.",hi:"Ornithine above target — review arginine restriction and dietary compliance. Consider pyridoxine responsiveness if not yet tested.",lo:"Ornithine below normal — possible over-restriction; monitor for hypoargininaemia, poor growth, and skin rash."},
      Arg:{lo:"Arginine low — risk of hypoargininaemia with growth failure and skin rash. Arginine is essential in OAT deficiency — titrate restriction carefully.",good:"Arginine within low-normal range — restriction appropriate.",hi:"Arginine elevated — review dietary arginine intake."},
      Pro:{lo:"Proline low — may reflect over-restriction; ensure adequate essential amino acid supplementation.",good:"Proline within range."},
    },
  },
  CITR1: {
    interventions:"Protein restriction (natural protein limit) + arginine-free/low formula (citrulline-free diet). Arginine supplementation (arginine becomes essential downstream of the ASS1 block — 200–400 mg/kg/day). Nitrogen scavengers: sodium benzoate and/or sodium phenylbutyrate/phenylacetate. Hemodiafiltration for acute severe hyperammonemia (>500 µmol/L or symptomatic). Liver transplantation curative in severe cases.",
    targets:"Citrulline target: <100 µmol/L (ideally approaching normal). Arginine within normal range — supplementation required as arginine is not synthesised downstream of the block. Glutamine as ammonia surrogate — target within normal range. Ammonia normal.",
    analytes:{
      Cit:{good:"Citrulline within target range — protein restriction effective.",hi:"Citrulline significantly elevated — review dietary protein and formula compliance. Assess for intercurrent catabolic illness.",lo:"Citrulline very low — review protein restriction; risk of over-restriction."},
      Arg:{lo:"Arginine low — essential downstream of ASS1 block; ensure adequate arginine supplementation (200–400 mg/kg/day). Arginine deficiency causes poor growth, skin rash, and worsens hyperammonemia.",good:"Arginine within range — supplementation adequate.",hi:"Arginine elevated — review supplementation dose."},
      Gln:{good:"Glutamine within range — ammonia burden controlled.",hi:"Glutamine elevated — ongoing hyperammonemia; review nitrogen scavenger dose and protein intake. Measure plasma ammonia urgently.",lo:"Glutamine low — monitor nutritional status."},
    },
  },
  SLC6A8: {
    interventions:"Creatine monohydrate supplementation (high dose — limited benefit in males due to transport defect, but may help carrier females). Arginine + glycine supplementation (to boost intracellular de novo creatine synthesis via GATM/GAMT within neurons). Creatine analogues (cyclocreatine, not yet clinically available) under investigation. Symptomatic: antiepileptic treatment for seizures; behavioural/speech therapy.",
    targets:"Brain creatine on MRS (primary endpoint — may not normalise with current treatments in males). Urine creatine/creatinine ratio (elevated in SLC6A8 — monitor for compliance with supplementation). Developmental milestones and seizure frequency.",
    analytes:{
      Arg:{hi:"Arginine elevated — may reflect impaired creatine synthesis flux with substrate backup; correlate with clinical context.",good:"Arginine within range."},
      Gly:{hi:"Glycine elevated — may reflect impaired GATM flux; correlate with clinical context.",good:"Glycine within range."},
    },
  },
  CITR2: {
    interventions:"NICCD (neonatal form): lactose-free, low-carbohydrate formula — frequently resolves by age 1. Adult-onset Citrullinemia type II: high-protein, high-fat, low-carbohydrate diet (patients self-select this). Sodium pyruvate supplementation. Liver transplantation curative for severe adult cases. Avoid high-carbohydrate loads — worsen hyperammonemia in this disorder.",
    targets:"Citrulline toward normal range. Ammonia within normal. Avoid prolonged fasting and high-carbohydrate meals.",
    analytes:{
      Cit:{hi:"Citrulline elevated — review dietary carbohydrate content and formula/diet.",good:"Citrulline within range — metabolic management effective."},
      Gln:{hi:"Glutamine elevated — ongoing ammonia burden; review management.",good:"Glutamine within range."},
    },
  },
  NAGS: {
    interventions:"N-carbamylglutamate (NCG/carglumic acid, Carbaglu) — both primary treatment and diagnostic test. NAGS deficiency responds rapidly and dramatically to NCG (typically within hours to days). Protein restriction during acute hyperammonemia. Some patients maintained on NCG alone long-term without protein restriction.",
    targets:"Ammonia within normal range. Glutamine as ammonia surrogate — target within range. Citrulline should normalise with NCG treatment.",
    analytes:{
      Gln:{hi:"Glutamine elevated — ammonia burden ongoing. Ensure adequate NCG dose. Urgent ammonia level indicated.",good:"Glutamine within range — NCG dose adequate."},
      Cit:{lo:"Citrulline low — upstream block; should improve with NCG treatment.",good:"Citrulline normalising — NCG response confirmed."},
    },
  },
  CAVA: {
    interventions:"N-carbamylglutamate (NCG/carglumic acid) — similar response to NAGS deficiency. Bicarbonate supplementation may also be helpful. Acute hyperammonemia managed as per UCD protocols. Increasingly identified by NGS panels.",
    targets:"Ammonia within normal range. Glutamine within normal range. Lactate should normalise with treatment.",
    analytes:{
      Gln:{hi:"Glutamine elevated — ongoing hyperammonemia; review NCG dose.",good:"Glutamine within range — metabolic control achieved."},
      Cit:{lo:"Citrulline low — upstream block; should improve with NCG.",good:"Citrulline improving — treatment response."},
    },
  },
  PCD: {
    interventions:"L-carnitine oral supplementation — high dose, lifelong. Typical dose: 100–400 mg/kg/day in 3 divided doses (infants/children); 1–3 g/day (adults). Cardiac monitoring — cardiomyopathy reverses rapidly and completely with carnitine supplementation in most cases if started before irreversible damage. Dietary carnitine (red meat) encouraged but insufficient alone. Renal carnitine wasting may require higher doses. Maternal PCD: mother requires supplementation; infant usually unaffected but should be monitored.",
    targets:"Free carnitine target: >20 µmol/L (normal range). Total carnitine normal. Acyl/free ratio normal. Cardiac function — echocardiogram normalisation is the primary endpoint in cardiomyopathy cases. Muscle strength and exercise tolerance.",
    analytes:{
      CarFree:{lo:"Free carnitine below target — increase L-carnitine dose. Risk of cardiomyopathy and hypoglycaemia if persistently low.",good:"Free carnitine within normal range — supplementation adequate.",hi:"Free carnitine above normal — dose may be excessive; titrate if causing GI side effects."},
      CarTotal:{lo:"Total carnitine low — confirms inadequate supplementation or poor compliance. Review dose and formulation.",good:"Total carnitine within range — treatment effective."},
      CarRatio:{hi:"Acyl/free ratio elevated — suggests secondary carnitine esterification (intercurrent illness or organic acid accumulation); review clinical context.",good:"Acyl/free ratio normal — carnitine metabolism balanced."},
    },
  },
  SCAD: {
    interventions:"Avoidance of fasting (primary measure). Riboflavin (B2) supplementation — may benefit symptomatic patients. Clinical significance debated: many NBS-identified patients remain asymptomatic lifelong and require no active treatment. Carnitine supplementation if secondary depletion.",
    targets:"C4 acylcarnitine and EMA normalise when well and fed. Key endpoint: avoidance of hypoglycaemia and metabolic decompensation during illness. No treatment target established for asymptomatic patients.",
    analytes:{
      C4:{hi:"C4 elevated — primary marker; expected to normalise when well-fed and not in catabolic stress. If persistently elevated when clinically stable, review dietary fat intake.",good:"C4 within range — metabolic stability maintained."},
      EMA:{hi:"Ethylmalonic acid elevated — secondary SCAD metabolite; correlates with C4 elevation. Should suppress when clinically stable.",good:"EMA within range — good metabolic control."},
    },
  },
  GTPCH1: {
    interventions:"BH4 (sapropterin, Kuvan) if BH4-responsive phenylalanine hydroxylase activity present — phenylalanine loading test required. Neurotransmitter precursor replacement: L-DOPA + carbidopa (dopamine precursor) and 5-hydroxytryptophan (serotonin precursor) — essential for neurological form; these do not cross-correct via peripheral BH4. Low-phenylalanine diet if BH4 unresponsive.",
    targets:"Phenylalanine toward normal range. Adequacy of neurotransmitter synthesis assessed via CSF HVA and 5-HIAA (not plasma markers). Neurological monitoring — movement disorder, developmental progress.",
    analytes:{
      Phe:{hi:"Phenylalanine elevated — impaired PAH activity from reduced BH4 cofactor. Review BH4 dose and dietary phenylalanine. Neurological neurotransmitter status assessed separately via CSF.",good:"Phenylalanine within range — BH4 availability adequate for PAH activity."},
    },
  },
  PCD_DEF: {
    interventions:"Usually no treatment required — PCBD1 deficiency causes transient hyperphenylalaninemia that self-resolves in infancy. BH4 (sapropterin) normalises phenylalanine if supplementation is chosen. Low-phenylalanine diet is not required. Neurotransmitter precursors are not needed (BH4 regeneration is impaired only mildly; neurotransmitter synthesis is unaffected at clinically relevant levels).",
    targets:"Phenylalanine — monitor to confirm resolution. Most patients normalise spontaneously by 12–18 months without intervention.",
    analytes:{
      Phe:{hi:"Phenylalanine elevated — consistent with BH4 regeneration impairment. Usually transient; confirm resolution with serial monitoring. BH4 loading test if persistent.",good:"Phenylalanine normalised — consistent with expected natural history of PCBD1 deficiency."},
    },
  },
  HYPER_PRO: {
    interventions:"No specific treatment established or generally required for type I. Avoid excessive protein intake. Type II (PRODH2): associated with seizures — pyridoxine may reduce proline levels; antiepileptic treatment for seizures as needed. Dietary proline restriction has limited evidence.",
    targets:"Proline monitoring — no established treatment target. Neurological monitoring for seizures and neurodevelopmental issues.",
    analytes:{
      Pro:{hi:"Proline elevated — consistent with PRODH deficiency. Degree of elevation does not reliably predict neurological risk. Monitor neurological status; consider proline restriction if symptomatic.",good:"Proline within range — metabolic stability."},
    },
  },
  ASA_AC: {
    interventions:"Protein restriction + arginine supplementation (arginine becomes essential downstream of ASL block — 200–400 mg/kg/day). Sodium benzoate and/or sodium phenylbutyrate for nitrogen scavenging. Liver transplant reduces hyperammonemia burden but does NOT prevent systemic complications (neurocognitive impairment, systemic hypertension, hepatic fibrosis) — these appear to be due to nitric oxide cycle dysfunction independent of ammonia.",
    targets:"ASA may remain elevated even on treatment (it is the substrate of the defective enzyme — some residual accumulation is expected). Arginine within normal range with supplementation. Glutamine as ammonia surrogate — target within range. Monitor blood pressure (systemic hypertension common even with good ammonia control).",
    analytes:{
      ASA:{hi:"Argininosuccinic acid elevated — primary accumulating substrate. Some elevation expected even on treatment; trend over time more informative than absolute level. Markedly elevated ASA suggests poor dietary compliance or catabolic stress.",good:"ASA within/near range — enzymatic substrate suppression on treatment."},
      Arg:{lo:"Arginine low — essential downstream of ASL block; ensure adequate supplementation. Arginine deficiency worsens hyperammonemia and neurological outcome.",good:"Arginine within range — supplementation adequate.",hi:"Arginine elevated — review supplementation dose."},
      Gln:{hi:"Glutamine elevated — ongoing ammonia burden; review nitrogen scavenger dose and protein intake.",good:"Glutamine within range — ammonia load controlled."},
    },
  },
  P5CS: {
    interventions:"Proline supplementation — proline becomes conditionally essential when P5CS (de novo proline synthesis) is deficient. Citrulline or arginine supplementation if urea cycle function is compromised. Antiepileptic treatment for seizures. Very rare disorder — management is largely supportive and empirical.",
    targets:"Proline should be maintained within normal range with supplementation. Glutamine, ornithine, and arginine monitoring. Neurodevelopmental monitoring.",
    analytes:{
      Pro:{lo:"Proline low — impaired de novo synthesis; ensure adequate proline supplementation. Proline deficiency impairs connective tissue synthesis and neurological function.",good:"Proline within range — supplementation adequate."},
      Orn:{lo:"Ornithine low — P5CS is shared pathway for proline and ornithine synthesis; ornithine may also be reduced.",good:"Ornithine within range."},
      Gln:{hi:"Glutamine elevated — may indicate secondary urea cycle compromise; review management.",good:"Glutamine within range."},
    },
  },
  MCC: {
    interventions:"Leucine restriction (leucine catabolism via methylcrotonyl-CoA is the metabolic block). Carnitine supplementation (secondary carnitine depletion from C5-OH acylcarnitine accumulation). Biotin supplementation (MCC is biotin-dependent — always confirm it is isolated MCC deficiency and not biotinidase/holocarboxylase deficiency, which responds dramatically to biotin). Avoidance of fasting. Note: many NBS-identified patients — including maternal cases (elevated C5-OH in mother's DBS from affected fetus) — are asymptomatic.",
    targets:"C5-OH target: <0.5 µmol/L. 3-Methylcrotonylglycine (urine) suppressed. Carnitine (C0) within normal range with supplementation.",
    analytes:{
      C5OH:{hi:"C5-OH elevated — primary marker of 3-MCC deficiency. Review leucine intake and carnitine status. Confirm biotin responsiveness has been excluded.",good:"C5-OH within range — leucine restriction and carnitine supplementation effective."},
    },
  },
  HMGCL: {
    interventions:"Low-leucine AND low-fat diet (both leucine and fatty acids feed into the blocked HMG-CoA lyase step — impairs both ketogenesis and leucine catabolism). Avoidance of fasting (hypoketotic hypoglycemia). High-carbohydrate diet. Emergency IV glucose protocol during illness. Carnitine supplementation.",
    targets:"HMG in urine suppressed. C6DC (3-methylglutarylcarnitine) normalised. Glucose stability — primary clinical endpoint. No hypoglycaemic episodes.",
    analytes:{
      C6DC:{hi:"3-Methylglutarylcarnitine elevated — primary acylcarnitine marker of HMGCL deficiency; reflects substrate accumulation upstream of block. Review dietary fat and leucine intake.",good:"C6DC within range — dietary management effective."},
    },
  },
  BKT: {
    interventions:"Isoleucine restriction (2-methylacetoacetate and tiglylglycine accumulate from isoleucine catabolism via the beta-ketothiolase pathway). Carnitine supplementation. Avoidance of fasting and ketogenic states — episodes triggered by catabolic stress and ketosis. Excellent prognosis with dietary management — episodic ketoacidotic crises are largely preventable.",
    targets:"Tiglylglycine (UOA) suppressed. 2-Methylacetoacetic acid (UOA) suppressed. C5:1 (tiglylcarnitine) and C5-OH normalised. Carnitine within range.",
    analytes:{
      C5_1:{hi:"Tiglylcarnitine elevated — reflects tiglyl-CoA accumulation; primary acylcarnitine marker of BKT deficiency. Review isoleucine intake and ketotic state.",good:"C5:1 within range — good metabolic control."},
      C5OH:{hi:"C5-OH elevated — secondary marker; review isoleucine restriction and carnitine supplementation.",good:"C5-OH within range."},
    },
  },
  GA2: {
    interventions:"Riboflavin (B2) supplementation — late-onset/mild form (usually ETFDH mutations) is often riboflavin-responsive: 100–300 mg/day. Biochemical and clinical response within weeks. Low-fat diet + MCT substitution for long-chain fats. Carnitine supplementation (secondary depletion). CoQ10 supplementation in some cases. Neonatal-onset (ETF mutations) is severe and unresponsive to riboflavin.",
    targets:"Multiple acylcarnitines should normalise in riboflavin-responsive cases — C4, C5, C6, C8 normalisation is the primary biochemical endpoint. Dicarboxylic aciduria should suppress. Key test: riboflavin trial with pre/post acylcarnitine profile to confirm responsiveness.",
    analytes:{
      C8:{hi:"C8 elevated — medium-chain marker; should normalise with riboflavin in responsive cases. Persistent elevation suggests non-responsive form.",good:"C8 within range — riboflavin response confirmed or diet effective."},
      C4:{hi:"C4 elevated — short-chain marker of ETF/ETFDH deficiency; monitor response to riboflavin.",good:"C4 within range — metabolic control achieved."},
    },
  },
  MCD: {
    interventions:"Biotin supplementation — highly and rapidly effective in both biotinidase deficiency (BTD) and holocarboxylase synthetase deficiency (HLCS). Biotinidase deficiency: 5–10 mg/day. HLCS deficiency: 10–40 mg/day (higher doses required). Lifelong treatment mandatory. Excellent prognosis if treated before neurological symptoms; irreversible neurological damage if untreated. Alopecia and skin rash rapidly reverse with biotin treatment.",
    targets:"C5-OH should normalise rapidly (days to weeks) with biotin supplementation. 3-Methylcrotonylglycine and MCA (urine) suppressed. Lactate normalised. Hair regrowth and resolution of skin rash confirm clinical response.",
    analytes:{
      C5OH:{hi:"C5-OH elevated — reflects impaired 3-MCC activity (biotin-dependent); should normalise rapidly with biotin. If persistent despite biotin, confirm diagnosis and adequate dose.",good:"C5-OH within range — biotin supplementation effective."},
    },
  },
  SSADH: {
    interventions:"Vigabatrin (GABA transaminase inhibitor) — reduces GABA catabolism, partially normalises GABA pathway, but clinical benefit is debated and visual field restriction is a significant side effect. GABA-B antagonists (saclofen, SGS-742) investigational. Antiepileptic treatment for seizures. No established curative treatment — management is largely symptomatic.",
    targets:"GHB (4-OH-butyric acid, UOA) — serves as disease activity biomarker. No established GHB treatment target; correlation between GHB levels and clinical severity is variable. Neuropsychiatric monitoring (seizures, behaviour, cognition) is the primary clinical endpoint.",
    analytes:{
      "4OHbut":{hi:"GHB (4-OH-butyric acid) elevated — primary biomarker reflecting SSADH deficiency severity. Correlates imperfectly with clinical course; monitor trends alongside neurological status.",good:"GHB within range — disease activity relatively low; continue neurological monitoring."},
    },
  },
  L2HGA: {
    interventions:"Riboflavin supplementation — some evidence for modest biochemical benefit. Antioxidant therapy (CoQ10, ascorbic acid) used in some protocols. No proven effective treatment — management is supportive. Avoidance of metabolic stressors. Serial neuroimaging essential (progressive leukodystrophy).",
    targets:"2-OH-glutaric acid (urine) monitoring as disease biomarker and treatment response indicator. Serial MRI for leukodystrophy and cerebellar atrophy progression. Neurodevelopmental assessment.",
    analytes:{
      "2OHglut":{hi:"L-2-Hydroxyglutaric acid elevated — primary biomarker. Trends may reflect disease activity; reduction with riboflavin suggests partial biochemical response. Stereospecific analysis confirms L-form.",good:"2-OH-glutaric acid near normal — monitor with serial neuroimaging regardless of biochemistry."},
    },
  },
  FUMAR: {
    interventions:"No effective treatment established. Supportive and palliative care. Antiepileptic treatment for seizures. Most patients have severe neonatal-onset encephalopathy with malformations and short survival. Milder late-onset cases (some FH variants) have been described — prognosis more variable.",
    targets:"Fumaric acid (urine) as disease biomarker. Neurological monitoring. Brain MRI for malformations and progressive changes.",
    analytes:{
      Fumaric:{hi:"Fumaric acid elevated — primary biomarker reflecting fumarase deficiency. Level correlates poorly with severity. Serial neuroimaging and clinical status are primary monitoring endpoints.",good:"Fumaric acid within range — monitor neurological status."},
    },
  },
  SCHAD: {
    interventions:"Diazoxide (primary for hyperinsulinism; 5–15 mg/kg/day in 2–3 divided doses) — inhibits KATP channels less potently in SCHAD but effective due to different mechanism (SCHAD loss → GDH overactivation). Some SCHAD patients respond well. Frequent feeding (avoid fasting >3–4h in infancy). Fat supplementation (medium-chain triglycerides) if fatty acid oxidation impact is significant. Octreotide as second-line for diazoxide-refractory HI. Partial pancreatectomy rarely required (unlike KATP-HI where focal lesions occur).",
    targets:"Blood glucose: maintain >3.5 mmol/L. C4-OH acylcarnitine: normalisation expected on treatment. Insulin:glucose ratio normalisation. Avoid hypoglycaemia — primary clinical endpoint.",
    analytes:{
      C4OH:{hi:"C4-OH (3-OH-butyrylcarnitine) elevated — primary biochemical marker of SCHAD deficiency. Reflects HADH enzyme dysfunction. Monitor trend alongside glucose control.",good:"C4-OH within range — HADH activity reflected; continue glucose monitoring."},
    },
  },
  IBD: {
    interventions:"Largely benign — most NBS-identified IBD patients require no treatment. Avoid prolonged fasting. Carnitine supplementation if free carnitine low. Low-protein diet generally not required. Clinical surveillance for metabolic decompensation during severe catabolic illness (intercurrent fever, surgery) — in the rare symptomatic patient, provide emergency glucose infusion.",
    targets:"C4 acylcarnitine and isobutyrylglycine as biochemical markers. Clinical monitoring for hypoglycaemia during stress. Long-term neurological/developmental surveillance — evidence suggests most patients are developmentally normal.",
    analytes:{
      C4:{hi:"C4 (butyrylcarnitine) elevated — shared with SCAD deficiency; IBG on urine acylglycines is the distinguishing marker. Monitor trend; high C4 alone has low specificity.",good:"C4 within range — residual enzyme activity may be adequate; clinical surveillance sufficient."},
      IBG:{hi:"Isobutyrylglycine elevated — specific marker for IBD (ACAD8 deficiency). Confirms the diagnosis over SCAD. Severity generally correlates poorly with IBG levels.",good:"Isobutyrylglycine normal — ACAD8 pathway functioning adequately; low clinical risk."},
    },
  },
  MTHFR: {
    interventions:"Betaine (trimethylglycine) — primary and most effective treatment; provides an alternative remethylation pathway (betaine-homocysteine methyltransferase) independent of folate/B12. Dose: 3–6 g/day in adults, 100–200 mg/kg/day in children. Hydroxocobalamin (B12) supplementation. Folate (5-methyl-THF form — folinic acid or methylfolate preferred over folic acid in severe deficiency). Methionine supplementation (essential in severe deficiency — Hcy cannot be remethylated to Met). Pyridoxine trial (unlikely to help in MTHFR unlike CBS, but may be tried).",
    targets:"Total plasma homocysteine: target <30 µmol/L (ideally <15 µmol/L for secondary prevention of thrombosis/neurological events). Plasma methionine: maintain within reference range (supplement if low). Monitor betaine dose — high betaine can cause hypermethioninemia (Met↑) if pushed too hard.",
    analytes:{
      Hcy:{hi:"Homocysteine elevated — MTHFR remethylation inadequate. Increase betaine dose. Check B12, folate, and methionine levels. Hcy >100 µmol/L indicates high thrombotic and neurological risk.",good:"Homocysteine within target range — remethylation treatment effective. Maintain current dose."},
      Met:{lo:"Methionine low — confirms impaired remethylation. Increase betaine and/or add methionine supplementation.",good:"Methionine within range — remethylation sufficient to maintain methionine pool."},
    },
  },
  CBLE: {
    interventions:"Hydroxocobalamin (high-dose IM/SC, 1–2 mg/day initially, then 1 mg 1–3 times/week maintenance) — most important treatment; bypasses MTRR/MTR dysfunction by saturating the cobalamin cofactor. Betaine (alternative remethylation). Folate (5-methyl-THF). Methionine supplementation. Most patients respond dramatically to hydroxocobalamin.",
    targets:"Total homocysteine: target <30 µmol/L. Plasma methionine: maintain normal range. Megaloblastic anaemia: normalise MCV and haemoglobin.",
    analytes:{
      Hcy:{hi:"Homocysteine elevated — cobalamin treatment inadequate. Increase hydroxocobalamin dose/frequency. Check compliance with injections.",good:"Homocysteine within target range — treatment effective."},
      Met:{lo:"Methionine low — remethylation still deficient. Review B12 dose and add methionine supplementation.",good:"Methionine within range — remethylation restored."},
    },
  },
  MAT1A: {
    interventions:"For asymptomatic patients: no treatment required — dietary methionine restriction is NOT indicated and may cause harm (Met is an essential amino acid). Monitor for leukoencephalopathy with periodic brain MRI (every 2–5 years, or if neurological symptoms develop). For neurological/demyelinating form: S-adenosylmethionine (SAM) supplementation (30–45 mg/kg/day) — provides downstream SAM for transmethylation reactions in brain. Methionine restriction (mild, not strict — maintain plasma Met 100–300 µmol/L) for symptomatic patients.",
    targets:"Plasma methionine: for asymptomatic — observe; for symptomatic — mild reduction to 100–300 µmol/L without restricting below normal essential intake. Brain MRI surveillance for white matter changes. Neurological and cognitive follow-up.",
    analytes:{
      Met:{hi:"Methionine elevated — if asymptomatic, monitoring only; if neurological symptoms present, consider mild dietary restriction and SAM supplementation. Avoid over-restriction.",good:"Methionine at target level — continue surveillance."},
    },
  },
  PHGDH: {
    interventions:"L-Serine supplementation — high dose: 200–600 mg/kg/day in 3–5 divided doses (24h coverage essential). Glycine supplementation — 200–300 mg/kg/day (glycine co-agonism at NMDA receptors improves seizure control synergistically with serine). Start treatment as early as possible — outcome directly related to age at treatment start. For prenatal diagnosis in known family: maternal serine supplementation during pregnancy has been used to improve brain development in the fetus.",
    targets:"Plasma serine: target 100–200 µmol/L (within reference range). CSF serine: monitor where practical (>40 µmol/L target). Seizure frequency reduction. Developmental milestones — improvement expected but depends on age at treatment start. MRI: arrest of cortical atrophy with treatment.",
    analytes:{
      Ser:{lo:"Serine below target — increase supplementation dose. Ensure distribution across full 24h (night-time dose critical). Malabsorption, illness, or missed doses cause rapid relapse.",good:"Serine within target range — serine biosynthesis adequately supplemented. Maintain close monitoring."},
      Gly:{lo:"Glycine also low — ensure glycine co-supplementation is adequate; may reflect deficiency of serine precursor for glycine synthesis.",good:"Glycine within range — serine and glycine supplementation balanced."},
    },
  },
  HSD17B10D: {
    interventions:"Isoleucine restriction (limit primary substrate — reduce protein from isoleucine-rich foods). Avoid fasting (triggers catabolism). Emergency glucose/insulin infusion during intercurrent illness (suppress catabolism, prevent crisis). Low-fat diet may reduce branched-chain fatty acid substrate load. Riboflavin (cofactor support). Carnitine supplementation if secondary depletion. Note: prognosis is often poor due to the progressive neurodegeneration component — treatment aims to minimise metabolic crises but cannot reverse HSD17B10's non-metabolic cellular functions.",
    targets:"C5-OH acylcarnitine within reference range. TG and 2MAA suppressed or absent when clinically stable. Avoidance of metabolic acidosis/crisis. Neurological monitoring (MRI, ophthalmology, cardiac echo) — primary endpoints.",
    analytes:{
      C5OH:{hi:"C5-OH elevated — isoleucine catabolism blocked; indicates inadequate substrate restriction or catabolic stress. Review dietary compliance and intercurrent illness status.",good:"C5-OH within range — isoleucine catabolism relatively stable."},
      "2MAA":{hi:"2-Methylacetoacetate elevated — active metabolic stress. Ensure emergency protocol: glucose intake, IV glucose if unwell. Distinguish from BKT crisis (clinical context and genetics).",good:"2-MAA within range — metabolic stability maintained."},
      TG:{hi:"Tiglylglycine elevated — indicates active isoleucine catabolism with substrate backup.",good:"Tiglylglycine suppressed — good metabolic control."},
    },
  },
  "2MBD": {
    interventions:"Generally benign — most NBS-identified 2-MBD patients are asymptomatic and require no specific treatment. Avoid prolonged fasting. Carnitine supplementation if free carnitine low. Low isoleucine diet not generally indicated. Emergency glucose infusion for rare metabolic decompensation during severe catabolism.",
    targets:"C5 acylcarnitine and 2-methylbutyrylglycine as biochemical markers. Clinical monitoring for hypoglycaemia during stress. Developmental surveillance — outcome generally favourable.",
    analytes:{
      C5:{hi:"C5 (isovalerylcarnitine) elevated — shared with isovaleric acidemia (IVA); 2-MBG on urine acylglycines distinguishes 2-MBD from IVA. High C5 alone is non-specific.",good:"C5 within range — residual ACADSB activity may be adequate."},
      "2MBG":{hi:"2-Methylbutyrylglycine elevated — specific marker for 2-MBD (ACADSB deficiency). Confirms diagnosis over IVA. Levels do not reliably predict clinical severity.",good:"2-Methylbutyrylglycine normal — ACADSB pathway functioning adequately; low clinical risk."},
    },
  },
  SCOT: {
    interventions:"Avoidance of fasting and prolonged exercise (both states generate ketone bodies that cannot be cleared). Carbohydrate-rich diet to minimise endogenous ketogenesis. Emergency protocol: IV 10% glucose at fluid maintenance rates at onset of any ketoacidotic episode — oral glucose/sucrose at home if still alert. Avoid fat restriction between crises (not necessary). Monitor BHB and acid-base during illness. No specific dietary protein or fat restriction required outside of crises.",
    targets:"BHB and acetoacetate within normal range between crises. No acidosis. Resolution of symptoms during crises with glucose infusion. Normal growth and neurodevelopment on treatment.",
    analytes:{
      BHB:{hi:"Beta-hydroxybutyrate elevated — persistent ketosis without alternative explanation is the hallmark of SCOT deficiency. If acylcarnitines and UOA are normal, SCOT deficiency should be actively considered. Emergency glucose infusion indicated if symptomatic.",good:"BHB within normal range — adequate dietary control; no active ketosis."},
      AcAc:{hi:"Acetoacetate elevated — consistent with persistent ketosis. Confirm acid-base status urgently.",good:"Acetoacetate normal — metabolic stability maintained."},
    },
  },
  HMGCS2D: {
    interventions:"Prevention of fasting — key intervention. Uncooked cornstarch at bedtime to extend fasting tolerance (from age ~2 years). Continuous nasogastric feeds in infants during illness. High-carbohydrate, moderate-fat diet. Emergency IV glucose protocol: any illness with reduced oral intake requires immediate IV 10% glucose — do not wait for symptomatic hypoglycaemia. Avoid prolonged fasting for procedures — admit for IV glucose cover. No protein restriction required.",
    targets:"Fasting glucose ≥3.5 mmol/L. BHB should be detectable but low-normal during controlled fasting (not absent — some residual enzyme activity expected). No hypoglycaemic episodes. Normal growth and neurodevelopment.",
    analytes:{
      BHB:{hi:"BHB elevated — unexpected in HMGCS2 deficiency; consider concurrent illness-related ketosis or reassess diagnosis.",good:"BHB low-normal or trace — appropriate for HMGCS2 deficiency; confirms impaired but not absent ketogenesis. Monitor fasting glucose closely."},
      Glucose:{hi:"Glucose elevated — not typical; exclude diabetes.",good:"Glucose within range — adequate carbohydrate provision."},
    },
  },
};

// ─── MONITORING REPORT ───────────────────────────────────────
function MonitoringReport({disorder, values, activePanels}){
  const cc=CAT_CLR[disorder.category]??"#64748b";
  const guidance=MONITORING_GUIDANCE[disorder.id]??{
    interventions:"See disorder-specific management guidelines.",
    targets:"Interpret against disorder-specific treatment targets.",
    analytes:{},
  };

  // Score each signature analyte for adequacy
  const rows=disorder.signature.map(sig=>{
    const analyte=ANALYTE_MAP[sig.id]; if(!analyte) return null;
    const inPanel=activePanels.has(sig.panel);
    const raw=values[sig.panel]?.[sig.id];
    const val=(raw===""||raw==null)?null:parseFloat(raw);
    let status, valStr, foldStr="", interpretation="";

    if(!inPanel){
      status="not-run";
      valStr="panel not performed";
    } else if(val===null||isNaN(val)){
      status="not-entered";
      valStr="not entered";
    } else {
      const hi=val>analyte.hi, lo=analyte.lo>0&&val<analyte.lo;
      const xH=analyte.hi>0?val/analyte.hi:null;
      const xL=analyte.lo>0?val/analyte.lo:null;
      valStr=`${val} ${analyte.unit}`;

      // Grade severity of out-of-range
      if(sig.direction==="high"){
        if(!hi){ status="controlled"; foldStr=xH?`(${(xH*100).toFixed(0)}% of ULN)`:""; }
        else if(xH&&xH<1.5){ status="mild"; foldStr=`↑${xH.toFixed(1)}×`; }
        else if(xH&&xH<3)  { status="moderate"; foldStr=`↑${xH.toFixed(1)}×`; }
        else                { status="poor"; foldStr=xH?`↑${xH.toFixed(1)}×`:"↑"; }
      } else {
        if(!lo){ status="controlled"; foldStr=xL?`(${(xL*100).toFixed(0)}% of LLN)`:""; }
        else if(xL&&xL>0.5){ status="mild"; foldStr=`↓${xL.toFixed(2)}×`; }
        else                { status="poor"; foldStr=`↓${xL?.toFixed(2)}×`; }
      }

      // Get analyte-specific interpretation
      const ag=guidance.analytes?.[sig.id];
      if(ag){
        interpretation = status==="controlled"||status==="mild"
          ? (ag.good??"") 
          : sig.direction==="high"?(ag.hi??""):((ag.lo??""));
        if((status==="mild"||status==="moderate"||status==="poor")&&sig.direction==="high"&&ag.hi) interpretation=ag.hi;
        if((status==="mild"||status==="moderate"||status==="poor")&&sig.direction==="low"&&ag.lo) interpretation=ag.lo;
      }
    }

    const statusCfg={
      controlled: {cls:"bg-emerald-50 border-emerald-200 text-emerald-800", bar:"bg-emerald-400", label:"Controlled"},
      mild:       {cls:"bg-yellow-50 border-yellow-200 text-yellow-800",   bar:"bg-yellow-400", label:"Mildly off-target"},
      moderate:   {cls:"bg-orange-50 border-orange-200 text-orange-800",   bar:"bg-orange-400", label:"Suboptimal"},
      poor:       {cls:"bg-rose-50 border-rose-200 text-rose-800",         bar:"bg-rose-400",   label:"Poorly controlled"},
      "not-entered":{cls:"bg-slate-50 border-slate-200 text-slate-500",    bar:"bg-slate-200",  label:"Not entered"},
      "not-run":  {cls:"bg-slate-50 border-slate-200 text-slate-400",      bar:"bg-slate-100",  label:"Panel not performed"},
    }[status]??{cls:"bg-slate-50 border-slate-200 text-slate-400",bar:"bg-slate-100",label:status};

    return{sig,analyte,status,valStr,foldStr,interpretation,statusCfg};
  }).filter(Boolean);

  const enteredRows=rows.filter(r=>r.status!=="not-entered"&&r.status!=="not-run");
  const controlled=enteredRows.filter(r=>r.status==="controlled").length;
  const mild=enteredRows.filter(r=>r.status==="mild").length;
  const moderate=enteredRows.filter(r=>r.status==="moderate").length;
  const poor=enteredRows.filter(r=>r.status==="poor").length;
  const missing=rows.filter(r=>r.status==="not-entered"||r.status==="not-run").length;

  const overallStatus = poor>0?"Poorly controlled"
    :moderate>0?"Suboptimal control"
    :mild>0?"Mild residual abnormalities"
    :missing===rows.length?"Insufficient data"
    :"Well controlled";
  const overallCls = poor>0?"text-rose-700 bg-rose-50 border-rose-200"
    :moderate>0?"text-orange-700 bg-orange-50 border-orange-200"
    :mild>0?"text-yellow-700 bg-yellow-50 border-yellow-200"
    :missing===rows.length?"text-slate-500 bg-slate-50 border-slate-200"
    :"text-emerald-700 bg-emerald-50 border-emerald-200";

  return(
    <div className="rounded-xl border-2 overflow-hidden" style={{borderColor:cc+"55"}}>

      {/* Header */}
      <div className="px-5 py-4" style={{background:`linear-gradient(135deg, ${cc}18 0%, ${cc}08 100%)`}}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-widest mb-1" style={{color:cc}}>
              Established diagnosis · Treatment monitoring report
            </div>
            <div className="text-base font-bold text-slate-900">{disorder.name}</div>
            <div className="text-xs text-slate-500 mt-0.5 font-mono">{disorder.gene} · {disorder.category}</div>
          </div>
          <div className={`text-sm font-bold px-3 py-1.5 rounded-xl border ${overallCls} flex-shrink-0`}>
            {overallStatus}
          </div>
        </div>
        {/* Mini summary bar */}
        {enteredRows.length>0&&(
          <div className="mt-3 flex items-center gap-2 text-[10px] text-slate-500">
            <div className="flex h-2 rounded-full overflow-hidden flex-1 max-w-[160px] bg-slate-200">
              {controlled>0&&<div className="bg-emerald-400 h-full transition-all" style={{width:`${controlled/rows.length*100}%`}}/>}
              {mild>0&&      <div className="bg-yellow-400 h-full transition-all" style={{width:`${mild/rows.length*100}%`}}/>}
              {moderate>0&&  <div className="bg-orange-400 h-full transition-all" style={{width:`${moderate/rows.length*100}%`}}/>}
              {poor>0&&      <div className="bg-rose-400 h-full transition-all" style={{width:`${poor/rows.length*100}%`}}/>}
            </div>
            <span>{controlled} controlled</span>
            {mild>0&&<span className="text-yellow-600">{mild} mild</span>}
            {moderate>0&&<span className="text-orange-600">{moderate} suboptimal</span>}
            {poor>0&&<span className="text-rose-600 font-bold">{poor} poor</span>}
            {missing>0&&<span className="text-slate-400">{missing} missing</span>}
          </div>
        )}
      </div>

      {/* Intervention summary */}
      <div className="px-5 py-3 bg-white border-t border-slate-100 space-y-2">
        <div>
          <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-1">Standard interventions</div>
          <div className="text-xs text-slate-700 leading-relaxed">{guidance.interventions}</div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-1">Monitoring targets</div>
          <div className="text-xs text-slate-600 leading-relaxed">{guidance.targets}</div>
        </div>
      </div>

      {/* Per-analyte adequacy table */}
      <div className="border-t border-slate-100">
        <div className="px-5 py-2 bg-slate-50">
          <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400">Biochemical adequacy — signature analytes</div>
        </div>
        <div className="divide-y divide-slate-100">
          {rows.map((r,i)=>(
            <div key={i} className={`px-5 py-3 flex items-start gap-3 ${r.status==="not-run"||r.status==="not-entered"?"opacity-50":""}`}>
              {/* Status pill */}
              <div className={`flex-shrink-0 text-[10px] font-bold px-2 py-1 rounded-lg border mt-0.5 min-w-[90px] text-center ${r.statusCfg.cls}`}>
                {r.statusCfg.label}
              </div>
              {/* Analyte info */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-slate-800">{r.analyte.name}</span>
                  <span className="text-[10px] font-mono text-slate-500">{r.valStr}</span>
                  {r.foldStr&&<span className={`text-[10px] font-bold ${
                    r.status==="poor"?"text-rose-600":r.status==="moderate"?"text-orange-600":
                    r.status==="mild"?"text-yellow-600":"text-emerald-600"}`}>{r.foldStr}</span>}
                  <span className="text-[9px] text-slate-300">ref {r.analyte.lo>0?`${r.analyte.lo}–`:``}{r.analyte.hi} {r.analyte.unit}</span>
                  {r.sig.weight===3&&<span className="text-[9px] font-bold text-slate-400 bg-slate-100 px-1 rounded">primary marker</span>}
                </div>
                {r.interpretation&&(
                  <div className={`text-[11px] mt-0.5 leading-snug ${
                    r.status==="poor"||r.status==="moderate"?"text-rose-700 font-medium":
                    r.status==="mild"?"text-orange-700":"text-slate-500"}`}>
                    {r.interpretation}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── NARRATIVE GENERATION ────────────────────────────────────
// De-identified by construction — see src/narrative.js. The prompt carries age,
// sex, panels, values, modifiers and the ranked differential; never the case
// label (which is the patient identifier), date of birth, notes or reviewer.
async function generateNarrative({ageStr,sex,values,activeModifiers,knownDxId,results,activePanels,patterns=[]}){
  const prompt=buildNarrativePrompt({ageStr,sex,values,activeModifiers,knownDxId,results,activePanels,patterns});
  return callClaude({task:"narrative",messages:[{role:"user",content:prompt}],maxTokens:8000,effort:"medium"});
}

// ─── REVIEW TAB ──────────────────────────────────────────────
function ReviewTab({reviewer,setReviewer,narrative,onNarrativeChange,onGenerateNarrative,narrativeBusy,narrativeErr,onSign,signed,results,entered}){

  const canSign=reviewer.name.trim().length>0&&reviewer.role.trim().length>0&&narrative.length>0;
  return(
    <div className="max-w-screen-lg mx-auto px-5 py-5 space-y-5">
      <div>
        <h2 className="text-sm font-bold text-slate-800">Pre-report review</h2>
        <p className="text-xs text-slate-400 mt-0.5">Generate the narrative interpretation, review it, then sign out to produce the final report.</p>
      </div>

      {/* Reviewer identity */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400">Reviewing clinician</div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">Name</label>
            <input value={reviewer.name} onChange={e=>setReviewer(p=>({...p,name:e.target.value}))}
              placeholder="Dr. A. Smith" disabled={signed}
              className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm outline-none focus:border-slate-400 disabled:bg-slate-50 disabled:text-slate-500"/>
          </div>
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">Role / credentials</label>
            <input value={reviewer.role} onChange={e=>setReviewer(p=>({...p,role:e.target.value}))}
              placeholder="Clinical Biochemist, FACMG" disabled={signed}
              className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm outline-none focus:border-slate-400 disabled:bg-slate-50 disabled:text-slate-500"/>
          </div>
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-600 block mb-1">Additional comments (optional)</label>
          <textarea value={reviewer.comments} onChange={e=>setReviewer(p=>({...p,comments:e.target.value}))}
            placeholder="Any additional clinical notes for the report…" rows={2} disabled={signed}
            className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm outline-none focus:border-slate-400 resize-none disabled:bg-slate-50 disabled:text-slate-500"/>
        </div>
      </div>

      {/* Narrative */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400">Narrative interpretation</div>
            <div className="text-[11px] text-slate-400 mt-0.5">AI-generated draft — review and edit before signing</div>
          </div>
          {!signed&&(
            <button onClick={onGenerateNarrative} disabled={narrativeBusy||entered===0||!results}
              className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg font-semibold bg-blue-600 text-white hover:bg-blue-700 active:scale-95 transition-all disabled:opacity-40">
              {narrativeBusy?<><Spinner s={3}/> Generating…</>:"✦ Generate narrative"}
            </button>
          )}
        </div>
        {narrativeErr&&<div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{narrativeErr}</div>}
        {narrative?(
          <textarea value={narrative} onChange={e=>onNarrativeChange(e.target.value)}
            disabled={signed} rows={8}

            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm leading-relaxed outline-none focus:border-slate-400 resize-none font-serif disabled:bg-slate-50"
            style={{fontFamily:"Georgia, 'Times New Roman', serif"}}/>
        ):(
          <div className="border-2 border-dashed border-slate-200 rounded-lg p-6 text-center text-slate-400 text-sm">
            Click "Generate narrative" to draft the interpretation
          </div>
        )}
      </div>

      {/* Sign-out */}
      {!signed?(
        <button onClick={onSign} disabled={!canSign}
          className="w-full py-3 rounded-xl font-bold text-sm bg-slate-900 text-white hover:bg-slate-700 active:scale-[0.99] transition-all disabled:opacity-30 flex items-center justify-center gap-2">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
          </svg>
          Sign out report — {reviewer.name||"enter name above"}
        </button>
      ):(
        <div className="flex items-center gap-2 justify-center py-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 font-semibold text-sm">
          ✓ Report signed by {reviewer.name} · {reviewer.role}
        </div>
      )}
    </div>
  );
}

// ─── REPORT TAB ──────────────────────────────────────────────
function printReport(id){
  const el=document.getElementById(id);
  if(!el) return;
  const w=window.open("","_blank");
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>MetabolicDx Report</title>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;600&family=IBM+Plex+Sans:wght@300;400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'IBM Plex Sans',sans-serif;font-size:11pt;color:#000;background:#fff;padding:18mm 20mm}
h1{font-size:20pt;font-weight:900;margin-bottom:4px}
h2{font-size:13pt;font-weight:700;margin-bottom:8px;margin-top:18px;border-bottom:2px solid #000;padding-bottom:4px}
h3{font-size:11pt;font-weight:700;margin-bottom:4px;margin-top:12px}
p{margin-bottom:6px}
table{width:100%;border-collapse:collapse;margin-bottom:12px;page-break-inside:avoid}
th,td{border:1px solid #ccc;padding:4px 8px;font-size:9.5pt;vertical-align:top}
th{background:#f0f0f0;font-weight:700;color:#333;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.hi{color:#be123c;font-weight:700} .lo{color:#0369a1;font-weight:700}
.flag-hi{color:#be123c;font-weight:900} .flag-lo{color:#0369a1;font-weight:900}
.section{margin-bottom:18px;padding-bottom:18px;border-bottom:1px solid #ccc;page-break-inside:avoid}
.label{font-size:8pt;text-transform:uppercase;letter-spacing:.08em;font-weight:700;color:#555;margin-bottom:5px}
.narrative{font-family:Georgia,'Times New Roman',serif;font-size:11pt;line-height:1.8;white-space:pre-wrap}
.dx-row{display:flex;align-items:flex-start;gap:12px;padding:5px 0;border-bottom:1px solid #e8e8e8}
.dx-row:last-child{border:none}
.badge{font-size:8.5pt;font-weight:700;padding:2px 7px;border-radius:3px;color:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.conf{font-size:8.5pt;font-weight:700;padding:2px 7px;border-radius:3px;border:1px solid}
.footer{margin-top:20px;font-size:8.5pt;color:#555;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;border-top:1px solid #ccc;padding-top:8px}
.no-print{display:none}
@page{margin:12mm;size:A4}
@media print{
  body{padding:0}
  h2{page-break-before:auto}
  .section{page-break-inside:avoid}
  .dx-row{page-break-inside:avoid}
  table{page-break-inside:avoid}
}
</style></head><body>${el.innerHTML}</body></html>`);
  w.document.close();
  w.focus();
  setTimeout(()=>{w.print();},400);
}

function ReportTab({caseLabel, createdAt, values, activePanels, activeModifiers, knownDxId,
                    results, reviewer, narrative, confirmedDxId, demo, scoredWith, limitsFor=(a)=>a}){
  // The stamp names the catalogue and engine that PRODUCED these results, which
  // is not necessarily the running build — a case re-opened months later keeps
  // its original scores until re-analysed.
  const stamp=scoredWith
    ?`knowledge base v${scoredWith.kbVersion} (${scoredWith.kbDate}, ${scoredWith.kbHash}) · engine ${scoredWith.engineHash}`
    :`knowledge base v${KB_VERSION} (${KB_DATE}) — these results predate version stamping and may have been scored under an earlier catalogue`;
  const top=(results||[]).filter(r=>r.score>0.02).slice(0,10);
  const cc=knownDxId?CAT_CLR[DISORDER_MAP[knownDxId]?.category]??"#1d4ed8":"#1d4ed8";
  const now=new Date().toLocaleDateString("en-GB",{day:"2-digit",month:"long",year:"numeric"});
  const modLabels=activeModifiers.map(id=>MODIFIER_MAP[id]?.label||id);

  // All entered analytes grouped by panel
  const panelNames={PAA:"Plasma Amino Acids",UOA:"Urine Organic Acids (mmol/mol Cr)",AC:"Plasma Acylcarnitines",CAR:"Plasma Carnitine",UAG:"Urine Acylglycines (mmol/mol Cr)"};

  return(
    <div className="max-w-screen-lg mx-auto px-5 py-5">
      <div className="flex justify-end mb-3">
        <button onClick={()=>printReport("metabolicdx-report")}
          className="flex items-center gap-1.5 text-xs font-semibold px-3 py-2 rounded-xl border border-slate-300 text-slate-600 hover:bg-slate-100 active:scale-95 transition-all">
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z"/></svg>
          Print / PDF
        </button>
      </div>
      {/* Report document */}
      <div id="metabolicdx-report" className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">

        {/* Header */}
        <div className="px-8 py-6 border-b border-slate-100" style={{background:`linear-gradient(135deg,${cc}10,transparent)`}}>
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="grid grid-cols-3 gap-0.5 w-5 h-5 mb-2">
                {["bg-blue-400","bg-yellow-400","bg-green-400","bg-purple-400","bg-red-400","bg-cyan-400","bg-pink-400","bg-orange-400","bg-teal-400"].map((c,i)=><div key={i} className={`${c} rounded-[1px]`}/>)}
              </div>
              <div className="text-xs font-bold tracking-widest uppercase text-slate-400">MetabolicDx · Biochemical Genetics Report</div>
              <div className="text-xl font-black text-slate-900 mt-1">{caseLabel||"Unnamed case"}</div>
            </div>
            <div className="text-right text-xs text-slate-400 space-y-0.5 flex-shrink-0">
              <div>Report date: <span className="font-semibold text-slate-600">{now}</span></div>
              {demo?.sampleDate?<div>Sample date: <span className="font-semibold text-slate-600">{demo.sampleDate}</span></div>
               :createdAt&&<div>Sample date: <span className="font-semibold text-slate-600">{fmtDate(createdAt)}</span></div>}
              {demo?.dob&&<div>DOB: <span className="font-semibold text-slate-600">{demo.dob}</span></div>}
              {demo?.gender&&<div>Gender: <span className="font-semibold text-slate-600">{demo.gender}</span></div>}
              <div>Panels: <span className="font-semibold text-slate-600">{[...activePanels].map(p=>p).join(", ")}</span></div>
              <div>Scored with: <span className="font-semibold text-slate-600">{stamp}</span></div>
            </div>
          </div>
          {(knownDxId||modLabels.length>0)&&(
            <div className="mt-3 flex items-center gap-2 flex-wrap">
              {knownDxId&&<span className="text-[11px] font-semibold px-2 py-0.5 rounded-full text-white" style={{background:cc}}>
                Known diagnosis: {DISORDER_MAP[knownDxId]?.name}
              </span>}
              {modLabels.map(m=><span key={m} className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-orange-100 text-orange-700">⚠ {m}</span>)}
            </div>
          )}
        </div>

        {/* Clinical-safety disclaimer — inline-styled so it also renders in the print/PDF path (no Tailwind there) */}
        <div style={{margin:"0 32px",marginTop:16,marginBottom:4,padding:"8px 12px",border:"1px solid #fca5a5",background:"#fef2f2",borderRadius:6,fontSize:"9pt",lineHeight:1.5,color:"#7f1d1d"}}>
          <strong>Decision-support tool — not a diagnostic device.</strong> Output is a weighted
          ranking to aid biochemical-genetics interpretation and does not establish or exclude any
          diagnosis. All results require confirmation and review by a qualified metabolic specialist.
          Scored with {stamp}.
        </div>

        {/* Biochemical data table */}
        <div className="px-8 py-5 border-b border-slate-100">
          <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">Biochemical results</div>
          {["PAA","UOA","AC","CAR","UAG","MISC"].filter(p=>activePanels.has(p)).map(panelId=>{
            const analytes=PANEL_ANALYTES[panelId]??[];
            const entered=analytes.filter(a=>values[panelId]?.[a.id]!==""&&values[panelId]?.[a.id]!=null);
            if(!entered.length) return null;
            return(
              <div key={panelId} className="mb-4">
                <div className="text-xs font-bold text-slate-600 mb-1.5">{panelNames[panelId]}{panelId==="AC"&&<span className="font-normal text-slate-400"> — {AC_MATRICES[demo?.acMatrix==="plasma"?"plasma":"dbs"].label}</span>}</div>
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-50">
                      <th className="text-left px-2 py-1 font-semibold text-slate-500 border border-slate-100 w-1/2">Analyte</th>
                      <th className="text-right px-2 py-1 font-semibold text-slate-500 border border-slate-100">Result</th>
                      <th className="text-center px-2 py-1 font-semibold text-slate-500 border border-slate-100">Flag</th>
                      <th className="text-right px-2 py-1 font-semibold text-slate-500 border border-slate-100">Reference</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entered.map(a0=>{
                      const a=limitsFor(a0,panelId);
                      const v=parseFloat(values[panelId][a.id]);
                      const hi=!a.noInterval&&!isNaN(v)&&v>a.hi, lo=!a.noInterval&&!isNaN(v)&&a.lo>0&&v<a.lo;
                      return(
                        <tr key={a.id} className={hi||lo?"bg-rose-50":"even:bg-slate-50/50"}>
                          <td className="px-2 py-1 border border-slate-100 text-slate-700">{a.name}</td>
                          <td className={`px-2 py-1 border border-slate-100 text-right font-mono font-semibold ${hi?"text-rose-700":lo?"text-sky-700":"text-slate-700"}`}>
                            {values[panelId][a.id]}
                          </td>
                          <td className="px-2 py-1 border border-slate-100 text-center">
                            {hi&&<span className="text-[10px] font-black text-rose-600">H</span>}
                            {lo&&<span className="text-[10px] font-black text-sky-600">L</span>}
                          </td>
                          <td className="px-2 py-1 border border-slate-100 text-right text-slate-400 font-mono">
                            {a.noInterval?"no plasma interval":<>{a.lo>0?`${a.lo}–${a.hi}`:`≤${a.hi}`} {a.unit}</>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>

        {/* Monitoring report (if known dx) */}
        {knownDxId&&DISORDER_MAP[knownDxId]&&(
          <div className="px-8 py-5 border-b border-slate-100">
            <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">Treatment adequacy — {DISORDER_MAP[knownDxId]?.name}</div>
            <MonitoringReport disorder={DISORDER_MAP[knownDxId]} values={values} activePanels={activePanels}/>
          </div>
        )}

        {/* Differential (if no known dx, or secondary considerations) */}
        {top.length>0&&(
          <div className="px-8 py-5 border-b border-slate-100">
            <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">
              {knownDxId?"Secondary diagnostic considerations":"Differential diagnosis — ranked"}
            </div>
            <div className="space-y-1">
              {(()=>{
                const rows=top.filter(r=>r.id!==knownDxId).slice(0,5);
                const first=rows[0];
                return rows.map((r,i)=>{
                  const cc2=CAT_CLR[r.category]??"#64748b";
                  const sep=r.separation;
                  const rel=first&&first.score>0?r.score/first.score:0;
                  const tail=i===0
                    ?(r.leadRatio==null?"":Number.isFinite(r.leadRatio)?`${formatLeadRatio(r.leadRatio)} ahead of next candidate`:"only candidate")
                    :`${(rel*100).toFixed(0)}% of leader's evidence`;
                  return(
                    <div key={r.id} className="flex items-center gap-3 py-1.5 border-b border-slate-50 last:border-0">
                      <span className="text-xs font-black text-slate-200 w-4">{i+1}</span>
                      <div className="flex-1 min-w-0">
                        <span className="text-xs font-semibold text-slate-800">{r.name}</span>
                        <span className="ml-2 text-[10px] font-semibold px-1.5 py-0.5 rounded text-white" style={{background:cc2}}>{r.category}</span>
                        {r.familyPeers?.length>0&&<span className="ml-2 text-[10px] text-slate-500">not separable on these panels from {r.familyPeers.map(id=>DISORDER_MAP[id]?.name?.split("(")[0].trim()||id).join(", ")}</span>}
                      </div>
                      {sep&&<span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${sep.cls}`}>{sep.label}</span>}
                      <span className="text-[10px] font-mono text-slate-500 w-32 text-right">{tail}</span>
                    </div>
                  );
                });
              })()}
            </div>
            <p className="text-[10px] text-slate-400 mt-2 leading-relaxed">
              Ranking by biochemical pattern match. The badge describes how far the leader is ahead of the next candidate outside its family; it is not a probability of disease, and co-differentials within 10% of each other require confirmatory testing to separate.
            </p>
          </div>
        )}

        {/* Negative findings — disorders excluded */}
        {(()=>{
          // Identify high-prevalence disorders that were evaluated but scored very low
          const prevalentIds=["PKU","MSUD","PA","MMA","IVA","MCAD","VLCAD","LCHAD","GA1","CBS","OTC","TYR1","CITR1","NKH","PCD","CPT2","GA2","CBLC","PDHD"];
          const excluded=prevalentIds
            .filter(id=>{
              const d=DISORDER_MAP[id]; if(!d) return false;
              // Disorder's panels must have been run
              const panels=new Set(d.signature.map(s=>s.panel));
              const anyRun=[...panels].some(p=>activePanels.has(p));
              if(!anyRun) return false;
              // Score must be very low or absent
              const match=results?.find(r=>r.id===id);
              return !match||match.score<0.05;
            })
            .map(id=>{
              const d=DISORDER_MAP[id];
              // Find the key markers that were normal
              const keyMarkers=d.signature.filter(s=>s.weight>=2).slice(0,3).map(s=>{
                const a0=ANALYTE_MAP[s.id]; if(!a0) return null;
                // The same age- and sample-specific limits the scoring used. A
                // marker with no interval for this patient cannot be called
                // normal, so it is not offered as grounds for exclusion.
                const a=limitsFor(a0,s.panel);
                if(a.noInterval) return null;
                const raw=values[s.panel]?.[s.id];
                const v=parseFloat(raw);
                if(isNaN(v)) return null;
                const normal=v>=(a.lo||0)&&v<=a.hi;
                return normal?a.name:null;
              }).filter(Boolean);
              if(!keyMarkers.length) return null;
              return {name:d.name,markers:keyMarkers};
            }).filter(Boolean);
          if(!excluded.length) return null;
          return(
            <div className="px-8 py-5 border-b border-slate-100">
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">Negative findings — disorders excluded</div>
              <div className="space-y-1">
                {excluded.map((e,i)=>(
                  <div key={i} className="flex items-start gap-2 text-xs text-slate-600">
                    <span className="text-emerald-500 font-bold flex-shrink-0">✗</span>
                    <span><span className="font-semibold text-slate-800">{e.name}</span> — excluded: {e.markers.join(", ")} within reference range</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        {/* Narrative interpretation */}
        <div className="px-8 py-5 border-b border-slate-100">
          <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">Interpretation</div>
          <div className="text-sm leading-relaxed text-slate-700 whitespace-pre-wrap"
            style={{fontFamily:"Georgia,'Times New Roman',serif"}}>
            {narrative||"No narrative generated."}
          </div>
          {reviewer.comments&&(
            <div className="mt-3 pt-3 border-t border-slate-100">
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-1">Reviewer comments</div>
              <div className="text-sm text-slate-600 italic" style={{fontFamily:"Georgia,'Times New Roman',serif"}}>
                {reviewer.comments}
              </div>
            </div>
          )}
        </div>

        {/* Signature block */}
        <div className="px-8 py-5 bg-slate-50">
          <div className="flex items-end justify-between gap-4 flex-wrap">
            <div>
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-1">Reviewed and signed by</div>
              <div className="text-sm font-bold text-slate-900">{reviewer.name||"—"}</div>
              <div className="text-xs text-slate-500">{reviewer.role||""}</div>
              <div className="text-xs text-slate-400 mt-0.5">{now}</div>
            </div>
            {confirmedDxId&&(
              <div className="text-right">
                <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-1">Confirmed diagnosis</div>
                <div className="text-sm font-bold text-emerald-700">{DISORDER_MAP[confirmedDxId]?.name}</div>
              </div>
            )}
            <div className="text-right text-[10px] text-slate-300 leading-relaxed max-w-xs">
              This report was generated by MetabolicDx (prototype). Pattern-based probabilistic ranking only. Not a substitute for specialist clinical interpretation.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function fmtShort(iso){ if(!iso) return "—"; const d=new Date(iso); return isNaN(d.getTime())?"—":d.toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"2-digit"}); }
function TrendsTab({currentLabel,currentValues,currentResults,currentDate,currentId,allCases,currentLimits=(a)=>a}){
  const curKey=patientKey(currentLabel);
  const matchIds=useMemo(()=>(allCases||[])
    .filter(c=>c.id!==currentId&&curKey&&patientKey(c.label)===curKey)
    .map(c=>c.id),[allCases,curKey,currentId]);
  const nearMisses=useMemo(()=>nearMissKeys(currentLabel,(allCases||[]).filter(c=>c.id!==currentId)),
    [allCases,currentLabel,currentId]);
  // Prior cases are fetched for the current set of matched ids. `loaded.key`
  // records which set they belong to, so a stale fetch is ignored and "busy"
  // is derived rather than set from inside the effect.
  const [loaded,setLoaded]=useState({key:"",items:[]});
  const idsKey=matchIds.join(",");
  const priorItems=useMemo(()=>loaded.key===idsKey?loaded.items:[],[loaded,idsKey]);
  const busy=matchIds.length>0&&loaded.key!==idsKey;
  useEffect(()=>{
    if(!matchIds.length) return;
    let cancelled=false;
    (async()=>{
      const full=await Promise.all(matchIds.map(id=>loadFullCase(id).catch(()=>null)));
      if(cancelled) return;
      setLoaded({key:idsKey,items:full.filter(Boolean).map(c=>({
        id:c.id,date:c.demo?.sampleDate||c.createdAt,values:c.values,limits:caseLimits(c.demo,c.age),
        topDx:c.results?.[0]?.name||c.topDx||null,topScore:c.results?.[0]?.score??null}))});
    })();
    return ()=>{cancelled=true;};
  },[idsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const timeline=useMemo(()=>{
    const tl=[...priorItems,{id:currentId||"current",date:currentDate,values:currentValues,limits:currentLimits,
      topDx:currentResults?.[0]?.name||null,topScore:currentResults?.[0]?.score??null,isCurrent:true}]
      .filter(t=>t.values)
      .sort((a,b)=>new Date(a.date||0)-new Date(b.date||0));
    return tl;
  },[priorItems,currentValues,currentResults,currentDate,currentId,currentLimits]);

  // Build the rows: any key analyte that is entered in ≥1 timepoint
  const rows=useMemo(()=>{
    const r=[];
    for(const [panel,ids] of Object.entries(TREND_KEY_ANALYTES)){
      for(const id of ids){
        const meta=ANALYTE_MAP[id]; if(!meta) continue;
        const series=timeline.map(t=>{const raw=t.values?.[panel]?.[id];const v=(raw===""||raw==null)?null:parseFloat(raw);return v===null||isNaN(v)?null:v;});
        if(series.every(v=>v===null)) continue;
        // Each sample is judged by the limits for the patient's age at that
        // sample, so a value can be normal at one timepoint and high at another.
        const lims=timeline.map(t=>(t.limits||((a)=>a))(meta,panel));
        r.push({panel,id,meta,series,lims});
      }
    }
    return r;
  },[timeline]);

  const abn=(v,meta)=>v!==null&&meta&&((meta.hi>0&&v>meta.hi)||(meta.lo>0&&v<meta.lo));

  if(matchIds.length===0){
    return(
      <div className="max-w-screen-lg mx-auto px-5 py-10 text-center">
        <div className="text-4xl mb-3">📈</div>
        <div className="text-sm font-semibold text-slate-600 mb-1">No prior timepoints for this patient</div>
        <div className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
          Trends compares saved cases that share the same <span className="font-semibold">case label / patient ID</span>.
          {currentLabel?<> Save another case with the label <span className="font-mono text-slate-600">“{currentLabel.trim()}”</span> (a different sample date) to build a longitudinal view.</>:<> Give this case a label to enable patient-level tracking.</>}
        </div>
        {nearMisses.length>0&&
          <div className="mt-5 mx-auto max-w-md text-left bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
            <div className="text-xs font-bold text-amber-800 mb-1">
              …but {nearMisses.length} saved case{nearMisses.length>1?"s have":" has"} a nearly identical label
            </div>
            <div className="text-xs text-amber-700 leading-relaxed">
              If {nearMisses.length>1?"any of these are":"this is"} the same patient, the record is currently split in two.
              Make the labels match exactly to join them.
              <ul className="mt-2 space-y-0.5 font-mono text-[11px] text-amber-900">
                {nearMisses.map(l=><li key={l}>• {l}</li>)}
              </ul>
            </div>
          </div>}
      </div>
    );
  }
  return(
    <div className="max-w-screen-2xl mx-auto px-5 py-4 space-y-4">
      <div className="flex items-center gap-2">
        <span className="text-sm font-bold text-slate-700">Longitudinal trend</span>
        <span className="text-[11px] text-slate-400">patient “{currentLabel.trim()}” · {timeline.length} timepoint{timeline.length!==1?"s":""}{busy?" · loading…":""}</span>
        {nearMisses.length>0&&
          <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full font-semibold cursor-help"
            title={`These saved labels are nearly identical but did not join this trend — possibly the same patient under a typo:\n\n${nearMisses.map(l=>`• ${l}`).join("\n")}`}>
            ⚠ {nearMisses.length} near-miss label{nearMisses.length>1?"s":""} excluded
          </span>}
      </div>
      {/* Top differential over time */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-100 bg-slate-50">
              <th className="text-left px-3 py-2 font-bold text-slate-500 sticky left-0 bg-slate-50">Timepoint</th>
              {timeline.map(t=>(
                <th key={t.id} className="px-3 py-2 font-semibold text-slate-600 whitespace-nowrap">
                  {fmtShort(t.date)}{t.isCurrent&&<span className="ml-1 text-[9px] text-blue-600 font-bold">CURRENT</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-slate-100">
              <td className="px-3 py-2 font-semibold text-slate-500 sticky left-0 bg-white">Top differential</td>
              {timeline.map(t=>(
                <td key={t.id} className="px-3 py-2 text-slate-700">
                  {t.topDx?<span title={t.topDx}>{t.topDx.split("(")[0].trim()}{t.topScore!=null&&<span className="text-slate-400"> ({Math.round(t.topScore*100)})</span>}</span>:<span className="text-slate-300">—</span>}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {/* Analyte trends */}
      {rows.length===0?(
        <div className="text-center py-8 text-slate-400 text-sm">No key analytes recorded across these timepoints.</div>
      ):(
        <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-100 bg-slate-50">
                <th className="text-left px-3 py-2 font-bold text-slate-500 sticky left-0 bg-slate-50">Analyte</th>
                <th className="text-left px-2 py-2 font-semibold text-slate-400 whitespace-nowrap">Ref</th>
                {timeline.map(t=>(
                  <th key={t.id} className="px-3 py-2 font-semibold text-slate-600 whitespace-nowrap text-right">{fmtShort(t.date)}{t.isCurrent&&<span className="ml-1 text-[9px] text-blue-600 font-bold">NOW</span>}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(row=>(
                <tr key={row.panel+row.id} className="border-b border-slate-50 hover:bg-slate-50/60">
                  <td className="px-3 py-1.5 sticky left-0 bg-white"><span className="text-[9px] text-slate-300 font-mono mr-1">{row.panel}</span><span className="font-medium text-slate-700">{row.meta.name.split("(")[0].trim()}</span></td>
                  {(()=>{
                    // Ref shows the most recent sample's limits; an asterisk says they changed over time.
                    const fmt=l=>l.noInterval?"no interval":`${l.lo>0?`${l.lo}–`:"<"}${l.hi}`;
                    const last=row.lims[row.lims.length-1];
                    const varies=new Set(row.lims.map(fmt)).size>1;
                    return <td className="px-2 py-1.5 text-slate-400 whitespace-nowrap"
                      title={varies?`Limits for the patient's age at each sample:\n${row.lims.map((l,i)=>`${fmtShort(timeline[i].date)}: ${fmt(l)}`).join("\n")}`:undefined}>
                      {fmt(last)}{varies&&<span className="text-amber-600 cursor-help">*</span>}</td>;
                  })()}
                  {row.series.map((v,i)=>{
                    const prev=i>0?row.series[i-1]:null;
                    let arrow=null;
                    if(v!==null&&prev!==null&&prev!==0){
                      const ch=(v-prev)/prev;
                      if(ch>0.15) arrow=<span className="text-rose-400" title={`+${Math.round(ch*100)}%`}>▲</span>;
                      else if(ch<-0.15) arrow=<span className="text-emerald-500" title={`${Math.round(ch*100)}%`}>▼</span>;
                      else arrow=<span className="text-slate-300">▬</span>;
                    }
                    return(
                      <td key={i} className="px-3 py-1.5 text-right whitespace-nowrap">
                        {v===null?<span className="text-slate-200">—</span>:(
                          <span className={!row.lims[i].noInterval&&abn(v,row.lims[i])?"font-bold text-rose-600":"text-slate-600"}>
                            {v}{arrow&&<span className="ml-1 text-[10px]">{arrow}</span>}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="text-[11px] text-slate-400 leading-relaxed">
        Values flagged <span className="text-rose-600 font-bold">red</span> are outside the reference range for the patient's age at that sample (<span className="text-amber-600">*</span> marks limits that changed between samples; hover for each). Arrows compare each timepoint to the previous one
        (<span className="text-rose-400">▲</span> ≥15% rise, <span className="text-emerald-500">▼</span> ≥15% fall). Trends are matched by case label and ordered by sample collection date.
      </div>
    </div>
  );
}

// ─── CASE EDITOR ─────────────────────────────────────────────
const PANELS=[
  {id:"PAA",label:"Plasma Amino Acids",analytes:PAA_ANALYTES},
  {id:"UOA",label:"Urine Organic Acids",analytes:UOA_ANALYTES},
  {id:"AC", label:"Plasma Acylcarnitines",analytes:AC_ANALYTES},
  {id:"CAR",label:"Plasma Carnitine",analytes:CAR_ANALYTES},
  {id:"UAG",label:"Urine Acylglycines",analytes:UAG_ANALYTES},
  {id:"MISC",label:"Miscellaneous",analytes:MISC_ANALYTES},
];

function DxSelect({value, onChange, placeholder}){
  return(
    <select value={value||""} onChange={e=>onChange(e.target.value||null)}
      className="w-full text-xs border border-slate-200 rounded-lg px-2 py-1.5 outline-none focus:border-violet-400 bg-white text-slate-700"
      style={{fontFamily:"'IBM Plex Sans',sans-serif"}}>
      <option value="">{placeholder}</option>
      {Object.entries(DISORDERS.reduce((acc,d)=>{(acc[d.category]=acc[d.category]||[]).push(d);return acc;},{})).map(([cat,ds])=>(
        <optgroup key={cat} label={cat}>{ds.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</optgroup>
      ))}
    </select>
  );
}

function CaseEditor({init,onSave,onBack,learnedWeights,allCases=[]}){
  const [label,setLabel]=useState(init?.label??"");
  const [age,setAge]=useState(init?.age??"");
  const [clinicalNote,setClinicalNote]=useState(init?.clinicalNote??"");
  const [demo,setDemo]=useState(init?.demo??{dob:"",gender:"",sampleDate:"",notes:"",method:"",birthWeight:"",fasting:""});
  const sex=demo.gender||init?.sex||"";
  // Normalise on load: a stored case may be missing whole panels (every seeded
  // demo case carries only PAA), and the panel tabs below index values[panel]
  // directly, so a partial case used to throw and blank the editor.
  const [values,setValues]=useState(()=>normalizeValues(init?.values));
  const [activeModifiers,setActiveModifiers]=useState(init?.activeModifiers??[]);
  const [knownDxId,setKnownDxId]=useState(init?.knownDxId??null);
  const [clinicalContext,setClinicalContext]=useState(init?.clinicalContext??null);
  const [results,setResults]=useState(init?.results??null);
  const [patterns,setPatterns]=useState([]);
  const [confirmedDxId,setConfirmedDxId]=useState(init?.confirmedDxId??null);
  const [confirmSaved,setConfirmSaved]=useState(!!init?.confirmedDxId);
  const [hits,setHits]=useState(new Set());
  const [extractErr,setExtractErr]=useState(null);
  const [extractReport,setExtractReport]=useState(null);
  const [extractBusy,setExtractBusy]=useState(false);
  // Which knowledge base / engine produced `results` (storage.js currentStamp).
  const [scoredWith,setScoredWith]=useState(init?.scoredWith??null);
  const [weightByPrevalence,setWeightByPrevalence]=useState(false);
  const [tab,setTab]=useState(init?.results?"results":"data");
  const [panel,setPanel]=useState("PAA");
  const [saving,setSaving]=useState(false);
  // Review/report state
  const [reviewer,setReviewer]=useState(init?.reviewer??{name:"",role:"",comments:""});
  const [narrative,setNarrative]=useState(init?.narrative??"");
  const [narrativeBusy,setNarrativeBusy]=useState(false);
  const [narrativeErr,setNarrativeErr]=useState(null);
  const [reportSigned,setReportSigned]=useState(!!init?.reportSigned);

  // Derived demographics
  const ageStr=useMemo(()=>{
    if(!demo.dob) return "";
    const dob=new Date(demo.dob);
    const ref=demo.sampleDate?new Date(demo.sampleDate):new Date();
    if(isNaN(dob.getTime())) return "";
    let months=(ref.getFullYear()-dob.getFullYear())*12+(ref.getMonth()-dob.getMonth());
    if(ref.getDate()<dob.getDate()) months--;
    if(months<0) return "";
    if(months<24) return `${months}mo`;
    const yrs=Math.floor(months/12);
    const mo=months%12;
    return mo>0?`${yrs}yr ${mo}mo`:`${yrs}yr`;
  },[demo.dob,demo.sampleDate]);

  const onChange=useCallback((panelId,id,v)=>{
    setValues(p=>({...p,[panelId]:{...p[panelId],[id]:v}}));
    setResults(null); setNarrative(""); setReportSigned(false);
  },[]);

  const handleModifiers=useCallback((mods)=>{
    setActiveModifiers(mods); setResults(null); setNarrative(""); setReportSigned(false);
  },[]);

  const handleFile=async(file)=>{
    setExtractErr(null);setExtractBusy(true);
    try{
      const ext=file.type.startsWith("image/")
        ?await extractFromImage(await toB64(file),file.type)
        :await extractFromText(await xlsxToText(file));
      setValues(p=>mergeExtracted(p,ext.values));
      const ids=new Set();
      for(const[,vs]of Object.entries(ext.values||{}))for(const[id,v]of Object.entries(vs||{}))if(v!=null&&v!=="")ids.add(id);
      setHits(ids);setExtractReport({converted:ext.converted,skipped:ext.skipped});
      setResults(null);setNarrative("");setReportSigned(false);
    }catch(e){setExtractErr("Extraction failed: "+e.message);}
    finally{setExtractBusy(false);}
  };

  // The limits the engine scores against, for display: age- and sample-type-
  // specific (no neonatal covariate model — that one needs hours and weight).
  // The limits the scoring uses for this patient (age, sample type, newborn covariates).
  const limitsFor=useMemo(()=>caseLimits(demo,age),[demo,age]);
  const analyze=()=>{
    const am=parseAgeMonths(demo,age);
    const cov=parseDemoForCovariates(demo,age);
    const {results:r,patterns:p}=runAnalysis(values,activeModifiers,learnedWeights,clinicalContext,am,cov);
    // Compute covariate Z-scores for key analytes and attach to results
    if(cov.ageHours!==null||cov.birthWeightG!==null){
      const zScores={};
      for(const aid of Object.keys(COVARIATE_MODELS)){
        const panel=PAA_ANALYTES.find(a=>a.id===aid)?"PAA":AC_ANALYTES.find(a=>a.id===aid)?"AC":null;
        if(!panel) continue;
        const raw=values[panel]?.[aid];
        const v=parseFloat(raw);
        if(isNaN(v)||v<=0) continue;
        const z=computeCovariateZscore(aid,v,cov.ageHours,cov.birthWeightG);
        if(z!==null) zScores[aid]={z,panel};
      }
      // Attach Z-scores to supporting markers in each result
      for(const res of r){
        for(const s of res.supporting){
          if(zScores[s.id]) s.covariateZ=zScores[s.id].z;
        }
        res.covariateInfo=cov;
      }
    }
    setResults(r); setPatterns(p); setScoredWith(currentStamp()); setNarrative(""); setReportSigned(false); setTab("results");
  };

  const handleGenerateNarrative=async()=>{
    setNarrativeBusy(true); setNarrativeErr(null);
    try{
      const ap=new Set(Object.entries(values).filter(([,p])=>Object.values(p).some(v=>v!=="")).map(([k])=>k));
      const text=await generateNarrative({ageStr,sex,values,activeModifiers,knownDxId,results,activePanels:ap,patterns});
      setNarrative(text);
    }catch(e){setNarrativeErr("Narrative generation failed: "+e.message);}
    finally{setNarrativeBusy(false);}
  };

  const handleSign=()=>{
    setReportSigned(true); setTab("report");
  };

  const [saveError,setSaveError]=useState(null);

  const save=async()=>{
    setSaving(true); setSaveError(null);
    const caseObj={id:init?.id??uid(),label:label||"Untitled",
      age,sex,clinicalNote,
      createdAt:init?.createdAt??new Date().toISOString(),
      values,results,confirmedDxId,knownDxId,activeModifiers,reviewer,narrative,reportSigned,demo,scoredWith,
      panels:Object.entries(values).filter(([,p])=>Object.values(p).some(v=>v!=="")).map(([k])=>k),
      enteredCount:countEntered(values),abnormalCount:countAbnormal(values,limitsFor),
      version:init?.version};   // the version this case was opened at; storage.js refuses to overwrite a newer one
    try{
      await saveCase(caseObj);
      if(confirmedDxId) setConfirmSaved(true);   // the training set is derived from confirmed cases
      setSaving(false); onSave();
    }catch(e){
      setSaveError(e instanceof StorageConflictError?e.message:`Save failed: ${e.message}`);
      setSaving(false);
    }
  };

  const entered=countEntered(values),abnormal=countAbnormal(values,limitsFor);
  const top=results?.filter(r=>r.score>0.02).slice(0,15)??[];
  // Optional re-ordering by posterior odds (sourced prevalence × LR product).
  const shown=weightByPrevalence?rankByPosterior(top):top;
  const totalWarnings=top.reduce((s,r)=>s+(r.warnings?.length??0),0);
  const activePanels=new Set(Object.entries(values).filter(([,p])=>Object.values(p).some(v=>v!=="")).map(([k])=>k));
  // QC guardrails (Feature 4) — recomputed from raw values
  const qcIssues=useMemo(()=>runQcChecks(values),[values]);
  const qcErrors=qcIssues.filter(i=>i.severity==="error").length;
  // Trends (Feature 2) — prior saved cases sharing this label (patient ID)
  const trendMatchCount=useMemo(()=>{
    const key=patientKey(label);
    return key?(allCases||[]).filter(c=>c.id!==init?.id&&patientKey(c.label)===key).length:0;
  },[allCases,label,init?.id]);
  // Labels one or two characters away from this one — probably the same patient
  // under a typo, which would split the longitudinal record. Advisory only.
  const labelNearMisses=useMemo(()=>nearMissKeys(label,(allCases||[]).filter(c=>c.id!==init?.id)),
    [allCases,label,init?.id]);

  const TABS=[
    {id:"data",     label:"Data",     avail:true, warn:qcErrors>0},
    {id:"results",  label:"Results",  avail:!!results, badge:results?`(${top.length})`:"", warn:totalWarnings>0},
    {id:"profile",  label:"Profile",  avail:entered>0},
    {id:"trends",   label:"Trends",   avail:trendMatchCount>0, badge:trendMatchCount>0?`(${trendMatchCount+1})`:""},
    {id:"review",   label:"Review",   avail:!!results},
    {id:"report",   label:"Report",   avail:reportSigned},
  ];

  return(
    <div className="flex flex-col h-full">
      {/* Toolbar — row 1: identity + status + actions */}
      <div className="flex-shrink-0 bg-white border-b border-slate-100 px-4 pt-3 pb-0">
        <div className="flex items-center gap-3 pb-2 border-b border-slate-100">
          <button onClick={onBack} aria-label="Back to case list" title="Back to case list" className="text-slate-400 hover:text-slate-700 transition-colors flex-shrink-0 p-1 rounded-lg hover:bg-slate-100">
            <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7"/></svg>
          </button>
          <input value={label} onChange={e=>setLabel(e.target.value)} placeholder="Case label / patient ID…" aria-label="Case label or patient identifier"
            className="flex-1 text-base font-semibold text-slate-800 bg-transparent outline-none placeholder-slate-300 min-w-0"/>
          {/* Status chips */}
          <div className="flex items-center gap-2 flex-shrink-0 text-xs text-slate-400">
            {labelNearMisses.length>0&&
              <span className="text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full text-xs font-semibold cursor-help"
                title={`Trends match patients by this label. These saved labels are nearly identical, so they may be the same patient under a typo — which would split the longitudinal record:\n\n${labelNearMisses.map(l=>`• ${l}`).join("\n")}\n\nIf one of these is the same patient, make the labels match exactly.`}>
                ⚠ {labelNearMisses.length} similar label{labelNearMisses.length>1?"s":""}
              </span>}
            {ageStr&&<span className="font-medium text-slate-500">{ageStr}</span>}
            {demo.gender&&<span className="font-medium text-slate-500">{demo.gender}</span>}
            <span className="font-medium">{entered} values</span>
            {abnormal>0&&<span className="text-rose-500 font-semibold">{abnormal} abnormal</span>}
            {activeModifiers.length>0&&<span className="text-orange-600 font-semibold">⚠ {activeModifiers.length} modifier{activeModifiers.length>1?"s":""}</span>}
            {knownDxId&&<span className="text-teal-700 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded-full text-xs font-semibold">{DISORDER_MAP[knownDxId]?.name?.split("(")[0].trim()}</span>}
            {confirmedDxId&&<span className={`px-2 py-0.5 rounded-full border text-xs font-semibold ${confirmSaved?"text-emerald-700 bg-emerald-50 border-emerald-200":"text-violet-700 bg-violet-50 border-violet-200"}`}>
              {confirmSaved?"✓ confirmed":"unsaved"}
            </span>}
            {reportSigned&&<span className="text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full text-xs font-semibold">✓ signed</span>}
          </div>
          {/* Action buttons */}
          <div className="flex items-center gap-2 flex-shrink-0">
            <select value={clinicalContext??""} onChange={e=>setClinicalContext(e.target.value||null)}
              className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-700 max-w-[200px] truncate focus:outline-none focus:ring-1 focus:ring-blue-400"
              aria-label="Clinical context" title="Clinical context adjusts pre-test probability priors">
              <option value="">Context: none</option>
              {CLINICAL_CONTEXTS.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
            <button onClick={analyze} disabled={entered===0}
              className="px-4 py-1.5 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 active:scale-95 transition-all disabled:opacity-40">
              Analyze
            </button>
            <button onClick={save} disabled={saving||entered===0}
              className="px-4 py-1.5 rounded-lg text-sm font-semibold bg-emerald-600 text-white hover:bg-emerald-700 active:scale-95 transition-all disabled:opacity-40">
              {saving?<Spinner s={3}/>:"Save"}
            </button>
            {saveError&&<span className="text-xs text-red-500 font-semibold max-w-[160px] truncate" title={saveError}>✗ {saveError}</span>}
          </div>
        </div>
        {/* Row 2: tabs */}
        <div className="flex items-center gap-0.5 pt-1" role="tablist" aria-label="Case sections">
          {TABS.map(t=>(
            <button key={t.id} role="tab" aria-selected={tab===t.id} onClick={()=>t.avail&&setTab(t.id)} disabled={!t.avail}
              className={`text-sm px-4 py-2 font-medium transition-colors border-b-2 -mb-px
                ${tab===t.id?"border-slate-900 text-slate-900":t.avail?"border-transparent text-slate-400 hover:text-slate-700":"border-transparent text-slate-200 cursor-not-allowed"}`}>
              {t.label}{t.badge?" "+t.badge:""}
              {t.warn&&<span className="ml-1 text-orange-500">⚠</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {tab==="data"&&(
          <div className="max-w-screen-2xl mx-auto px-5 py-4 space-y-4">
            {/* Demographics */}
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="text-[10px] uppercase tracking-widest font-bold text-slate-400 mb-3">Patient demographics</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Date of birth</label>
                  <input type="date" value={demo.dob} onChange={e=>setDemo(p=>({...p,dob:e.target.value}))}
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Gender</label>
                  <select value={demo.gender} onChange={e=>setDemo(p=>({...p,gender:e.target.value}))}
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300 bg-white">
                    <option value="">—</option>
                    <option>Male</option>
                    <option>Female</option>
                    <option>Other</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Sample collection date</label>
                  <input type="date" value={demo.sampleDate} onChange={e=>setDemo(p=>({...p,sampleDate:e.target.value}))}
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Age at collection</label>
                  <div className="border border-slate-100 rounded-lg px-2.5 py-1.5 text-xs text-slate-500 bg-slate-50">
                    {ageStr||"—"}
                  </div>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Age (free text)</label>
                  <input value={age} onChange={e=>setAge(e.target.value)} placeholder="e.g. 3y 4m"
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Analytical method</label>
                  <select value={demo.method||""} onChange={e=>setDemo(p=>({...p,method:e.target.value}))}
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300 bg-white">
                    <option value="">— not specified —</option>
                    <option value="IEC">IEC (ion exchange chromatography)</option>
                    <option value="UPLC">UPLC / HPLC</option>
                    <option value="LCMSMS">LC-MS/MS</option>
                    <option value="GCMS">GC-MS (organic acids)</option>
                    <option value="MSMS_FIA">MS/MS flow injection (NBS)</option>
                    <option value="other">Other / unknown</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Birth weight (g)</label>
                  <input type="number" value={demo.birthWeight||""} onChange={e=>setDemo(p=>({...p,birthWeight:e.target.value}))}
                    placeholder="e.g. 3200" min="250" max="6000" step="10"
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Fasting state</label>
                  <select value={demo.fasting||""} onChange={e=>setDemo(p=>({...p,fasting:e.target.value}))}
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300 bg-white">
                    <option value="">— not specified —</option>
                    <option value="fasting">Fasting (≥4h infant / ≥8h child/adult)</option>
                    <option value="postprandial">Postprandial (&lt;4h since feed/meal)</option>
                    <option value="random">Random / unknown</option>
                  </select>
                </div>
              </div>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Clinical note (brief)</label>
                  <input value={clinicalNote} onChange={e=>setClinicalNote(e.target.value)} placeholder="e.g. hypoglycaemia, failure to thrive…"
                    className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1">Extended clinical notes</label>
                  <textarea value={demo.notes} onChange={e=>setDemo(p=>({...p,notes:e.target.value}))}
                    placeholder="Presenting symptoms, clinical context, relevant history…"
                    rows={2} className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-blue-300 resize-none"/>
                </div>
              </div>
            </div>

            <DropZone onFile={handleFile} busy={extractBusy}/>
            <div className="flex gap-2">
              {[["PAA","Plasma Amino Acids",PAA_ANALYTES],["UOA","Urine Organic Acids",UOA_ANALYTES],["AC","Acylcarnitines",AC_ANALYTES],["CAR","Plasma Carnitine",CAR_ANALYTES],["UAG","Urine Acylglycines",UAG_ANALYTES],["MISC","Miscellaneous",MISC_ANALYTES]].map(([key,label,analytes])=>{
                const loaded=analytes.some(a=>values[key]?.[a.id]!=="");
                return(
                  <div key={key} className={`flex-1 flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors
                    ${loaded?"border-emerald-300 bg-emerald-50 text-emerald-700":"border-slate-200 bg-slate-50 text-slate-400"}`}>
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${loaded?"bg-emerald-400":"bg-slate-300"}`}/>
                    <span>{key}</span>
                    <span className="font-normal hidden sm:inline truncate">{label}</span>
                    {loaded&&<span className="ml-auto">✓</span>}
                  </div>
                );
              })}
            </div>
            {extractErr&&<div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{extractErr}</div>}
            {hits.size>0&&!extractErr&&(
              <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400 flex-shrink-0"/>
                {hits.size} values extracted — blue cells. Review and correct before analyzing.
              </div>
            )}
            {extractReport&&!extractErr&&(extractReport.converted.length>0||extractReport.skipped.length>0)&&(
              <div className="text-xs rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 space-y-1.5">
                {extractReport.converted.length>0&&(
                  <div className="text-amber-900">
                    <span className="font-bold">Units converted ({extractReport.converted.length}):</span>{" "}
                    {extractReport.converted.map(c=>`${c.name} ${c.raw} ${c.from} → ${c.value} ${c.to}`).join("; ")}.
                    <span className="text-amber-700"> Check these against the report before analysing.</span>
                  </div>
                )}
                {extractReport.skipped.length>0&&(
                  <div className="text-red-800">
                    <span className="font-bold">Not entered ({extractReport.skipped.length}) — unit could not be converted:</span>{" "}
                    {extractReport.skipped.map(k=>`${k.name} ${k.raw} ${k.from} (${k.reason})`).join("; ")}.
                    <span className="text-red-700"> Enter these by hand in {extractReport.skipped[0].to}.</span>
                  </div>
                )}
              </div>
            )}
            {/* ── QC guardrails (Feature 4): value plausibility / consistency ── */}
            {qcIssues.length>0&&(()=>{
              const worst=qcIssues.some(i=>i.severity==="error")?"error":"warn";
              return(
                <div className={`rounded-xl border px-4 py-3 ${worst==="error"?"border-red-300 bg-red-50":"border-amber-300 bg-amber-50"}`}>
                  <div className={`text-[10px] font-bold uppercase tracking-wider mb-2 flex items-center gap-1.5 ${worst==="error"?"text-red-700":"text-amber-700"}`}>
                    <span>{worst==="error"?"⛔":"⚠"}</span> Data quality check — {qcIssues.length} issue{qcIssues.length>1?"s":""}
                    <span className="font-normal normal-case tracking-normal text-slate-400 ml-1">verify before relying on the analysis</span>
                  </div>
                  <div className="space-y-1">
                    {qcIssues.map((iss,i)=>(
                      <div key={i} className={`flex items-start gap-2 text-xs ${iss.severity==="error"?"text-red-800":"text-amber-800"}`}>
                        <span className="flex-shrink-0 mt-0.5">{iss.severity==="error"?"⛔":"⚠"}</span>
                        <span>{iss.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            <ModifierPanel active={activeModifiers} onChange={handleModifiers}/>

            {/* Known diagnosis */}
            <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
              <div className="px-4 py-3 flex items-center gap-3 flex-wrap">
                <div className="flex-shrink-0">
                  <div className="text-xs font-bold text-slate-700">Known diagnosis</div>
                  <div className="text-[11px] text-slate-400">If set, results show monitoring view + secondary considerations</div>
                </div>
                <div className="flex-1 min-w-[200px]">
                  <DxSelect value={knownDxId} onChange={id=>{setKnownDxId(id);setResults(null);}}
                    placeholder="— no known diagnosis (diagnostic mode) —"/>
                </div>
                {knownDxId&&(
                  <span className="text-[11px] text-teal-700 bg-teal-50 border border-teal-200 px-2 py-1 rounded-lg font-semibold flex-shrink-0">
                    📋 Monitoring: {DISORDER_MAP[knownDxId]?.name?.split("(")[0].trim()}
                  </span>
                )}
              </div>
            </div>
            <div className="flex gap-0.5 border-b border-slate-200" role="tablist" aria-label="Panels">
              {PANELS.map(p=>{
                const cnt=Object.values(values[p.id]).filter(v=>v!=="").length;
                const abn=p.analytes.filter(a0=>{const a=limitsFor(a0,p.id);const v=parseFloat(values[p.id][a0.id]);return !a.noInterval&&!isNaN(v)&&(v>a.hi||(a.lo>0&&v<a.lo));}).length;
                return(
                  <button key={p.id} role="tab" aria-selected={panel===p.id} onClick={()=>setPanel(p.id)}
                    className={`px-4 py-2 text-xs font-semibold transition-colors border-b-2 -mb-px
                      ${panel===p.id?"border-slate-800 text-slate-800":"border-transparent text-slate-400 hover:text-slate-600"}`}>
                    {p.label}{cnt>0&&<span className="ml-1.5 font-normal text-slate-400">({cnt}{abn>0&&<span className="text-rose-500"> · {abn}↑</span>})</span>}
                  </button>
                );
              })}
            </div>
            {panel==="AC"&&(
              <div className="flex flex-wrap items-center gap-2 text-xs" role="radiogroup" aria-label="Acylcarnitine sample type">
                <span className="font-semibold text-slate-600">Sample type:</span>
                {Object.entries(AC_MATRICES).map(([k,m])=>(
                  <label key={k} className={`px-2.5 py-1 rounded-lg border cursor-pointer ${(demo.acMatrix||"dbs")===k?"border-slate-700 bg-slate-800 text-white":"border-slate-200 text-slate-600 hover:bg-slate-50"}`}>
                    <input type="radio" name="acMatrix" className="sr-only" checked={(demo.acMatrix||"dbs")===k}
                      onChange={()=>{setDemo(p=>({...p,acMatrix:k}));setResults(null);}}/>{m.label}
                  </label>
                ))}
                <span className="text-[11px] text-slate-400">{(demo.acMatrix||"dbs")==="plasma"
                  ?"Scored against published serum intervals (0–6 years). Species without one for this age are shown but not scored."
                  :"Limits on the blood-spot scale (laboratory convention, not traced to a publication)."}</span>
              </div>
            )}
            {PANELS.filter(p=>p.id===panel).map(p=>(
              <div key={p.id} className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8 gap-3">
                {p.analytes.map(a=>(
                  <ValueCell key={a.id} analyte={limitsFor(a,p.id)} value={values[p.id][a.id]}
                    onChange={(id,v)=>onChange(p.id,id,v)} highlighted={hits.has(a.id)}/>
                ))}
              </div>
            ))}
          </div>
        )}

        {tab==="profile"&&(
          <div className="flex-1 overflow-y-auto">
            <ProfileTab values={values}/>
          </div>
        )}

        {tab==="trends"&&(
          <TrendsTab currentLabel={label} currentValues={values} currentResults={results}
            currentDate={demo?.sampleDate||init?.createdAt||new Date().toISOString()}
            currentId={init?.id} allCases={allCases} currentLimits={limitsFor}/>
        )}

        {tab==="results"&&results&&(
          <div className="max-w-screen-xl mx-auto px-5 py-4 space-y-4">

            {/* ── Stale results: scored under a different catalogue/engine than this build ── */}
            {isStale(scoredWith)&&(
              <div role="status" className="flex items-start gap-3 bg-amber-50 border border-amber-300 rounded-xl px-4 py-3">
                <span className="text-amber-500 flex-shrink-0 text-lg" aria-hidden="true">⟳</span>
                <div className="text-xs text-amber-900 leading-relaxed flex-1">
                  <span className="font-bold">These results were scored under {scoredWith?`knowledge base v${scoredWith.kbVersion} (${scoredWith.kbDate}, ${scoredWith.kbHash}) and engine ${scoredWith.engineHash}`:"an earlier knowledge base, before version stamping"}.</span>{" "}
                  This build is v{KB_VERSION} ({KB_DATE}, {KB_HASH}). Re-run Analyze to score against the current catalogue{reportSigned?" — the signed report keeps the results it was signed with until you do":""}.
                </div>
                <button onClick={analyze} className="flex-shrink-0 text-[11px] font-semibold text-amber-800 border border-amber-400 rounded px-2 py-1 hover:bg-amber-100">Re-run</button>
              </div>
            )}

            {/* ── NBS / FIA method warning ── */}
            {demo?.method==="MSMS_FIA"&&(
              <div className="flex items-start gap-3 bg-red-50 border border-red-300 rounded-xl px-4 py-3">
                <span className="text-red-500 flex-shrink-0 text-lg mt-0.5">⚠</span>
                <div className="text-xs text-red-900 leading-relaxed">
                  <span className="font-bold">Flow injection MS/MS (NBS platform) is not adequate for primary diagnosis.</span> The ACMG technical standard (Miller 2021; Sharer 2018) explicitly states that non-separatory FIA-MS/MS cannot resolve isobaric and isomeric species, making it unsuitable for diagnostic use. Results from NBS cards should be confirmed by separatory methods (LC-MS/MS, IEC, UPLC, or GC-MS) before any diagnosis is established.
                </div>
              </div>
            )}

            {/* ── Age-adjusted scoring notice ── */}
            {(()=>{const am=parseAgeMonths(demo,age); const grp=getAgeGroup(am); return am!==null&&grp!=="adult"?(
              <div className="flex items-center gap-2 bg-sky-50 border border-sky-200 rounded-xl px-4 py-2.5 text-xs text-sky-800">
                <span className="text-sky-500">ℹ</span>
                <span>Age-adjusted reference ranges applied for <strong>{grp}</strong> ({ageStr}) — reference limits for Phe, Tyr, Gly, Leu, Ile, Val, Cit, Orn{grp==="neonate"?" and selected acylcarnitines":""} adjusted to age-appropriate intervals (Applegarth 1979; ACMG 2018/2021).{sourcedInterval("PAA","Phe",am)?<> For this age, 26 plasma amino acids are scored against published intervals from healthy children (Wen 2025, PMID 40469518) — see Methods &amp; Validation. The ranges printed beside the entry fields are this tool's general ranges, not these.</>:null}</span>
              </div>
            ):null;})()}

            {/* ── CLIR covariate notice ── */}
            {(()=>{
              const cov=parseDemoForCovariates(demo,age);
              if(cov.ageHours===null&&cov.birthWeightG===null) return null;
              const parts=[];
              if(cov.ageHours!==null) parts.push(`age ${cov.ageHours<48?cov.ageHours.toFixed(0)+"h":cov.ageHours<720?(cov.ageHours/24).toFixed(0)+"d":(cov.ageHours/720).toFixed(0)+"mo"}`);
              if(cov.birthWeightG!==null) parts.push(`BW ${cov.birthWeightG}g`);
              return(
                <div className="flex items-center gap-2 bg-violet-50 border border-violet-200 rounded-xl px-4 py-2.5 text-xs text-violet-800">
                  <span className="text-violet-500">Z</span>
                  <span>Continuous covariate-adjusted Z-scores computed ({parts.join(", ")}) for key analytes (C3, C0, C8, C16, C5-OH, Phe, Tyr, Met, Gly) — approximating CLIR MoM methodology (Gavrilov 2020, Rowe 2021). Z-scores shown alongside standard x-fold values on result markers.</span>
                </div>
              );
            })()}

            {/* ── Specimen quality / data adequacy assessment ── */}
            {(()=>{
              const issues=[];
              // Check minimum panel completeness
              const panelCounts={};
              const panelTotals={PAA:PAA_ANALYTES.length,UOA:UOA_ANALYTES.length,AC:AC_ANALYTES.length,CAR:CAR_ANALYTES.length,UAG:UAG_ANALYTES.length,MISC:MISC_ANALYTES.length};
              const coreAC=["C0","C3","C5","C8","C14_1","C16","C16OH"]; // minimum for meaningful AC interpretation
              const corePAA=["Phe","Tyr","Met","Gly","Leu","Cit","Orn"]; // minimum for meaningful PAA interpretation
              const coreUOA=["MMA","EMA","GA","Lactic"]; // minimum for meaningful UOA interpretation
              for(const [p,analytes] of Object.entries(PANEL_ANALYTES)){
                const filled=analytes.filter(a=>values[p]?.[a.id]!==""&&values[p]?.[a.id]!=null).length;
                panelCounts[p]=filled;
              }
              // Check if panels were started but very incomplete
              if(panelCounts.AC>0&&panelCounts.AC<5) issues.push({level:"warn",text:`Acylcarnitine panel has only ${panelCounts.AC} of ${panelTotals.AC} analytes entered. Insufficient for reliable pattern recognition — at minimum enter ${coreAC.join(", ")}.`});
              if(panelCounts.PAA>0&&panelCounts.PAA<5) issues.push({level:"warn",text:`Amino acid panel has only ${panelCounts.PAA} of ${panelTotals.PAA} analytes entered. At minimum enter ${corePAA.join(", ")}.`});
              if(panelCounts.UOA>0&&panelCounts.UOA<3) issues.push({level:"warn",text:`Organic acid panel has only ${panelCounts.UOA} of ${panelTotals.UOA} analytes entered. At minimum enter ${coreUOA.join(", ")}.`});
              // Check if only one panel type was entered
              const activePanelCount=Object.values(panelCounts).filter(c=>c>0).length;
              if(activePanelCount===1) issues.push({level:"info",text:"Only a single panel has been entered. Multi-panel interpretation (amino acids + organic acids + acylcarnitines) provides substantially more diagnostic power. Sharer 2018, Miller 2021."});
              // Check if carnitine panel missing when AC entered
              if(panelCounts.AC>3&&panelCounts.CAR===0) issues.push({level:"info",text:"Acylcarnitine panel entered without free/total carnitine. Add carnitine data to distinguish primary from secondary carnitine depletion (Miller 2021, PMID 33071282)."});
              // Check fasting state not specified
              if(!demo?.fasting&&panelCounts.PAA>0) issues.push({level:"info",text:"Fasting state not specified. Amino acid levels (particularly BCAA, alanine, glycine) are significantly affected by postprandial status. Indicate fasting state in demographics for optimal interpretation."});
              // No issues
              if(!issues.length) return null;
              const worst=issues.some(i=>i.level==="warn")?"warn":"info";
              return(
                <div className={`rounded-xl border px-4 py-3 ${worst==="warn"?"border-amber-300 bg-amber-50":"border-slate-200 bg-slate-50"}`}>
                  <div className={`text-[10px] font-bold uppercase tracking-wider mb-2 ${worst==="warn"?"text-amber-700":"text-slate-500"}`}>
                    Data quality assessment
                  </div>
                  <div className="space-y-1">
                    {issues.map((iss,i)=>(
                      <div key={i} className={`flex items-start gap-2 text-xs ${iss.level==="warn"?"text-amber-800":"text-slate-600"}`}>
                        <span className="flex-shrink-0 mt-0.5">{iss.level==="warn"?"⚠":"ℹ"}</span>
                        <span>{iss.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* ── QC guardrails echo (Feature 4) ── */}
            {qcIssues.length>0&&(()=>{
              const worst=qcIssues.some(i=>i.severity==="error")?"error":"warn";
              return(
                <div className={`rounded-xl border px-4 py-3 ${worst==="error"?"border-red-300 bg-red-50":"border-amber-300 bg-amber-50"}`}>
                  <div className={`text-[10px] font-bold uppercase tracking-wider mb-2 flex items-center gap-1.5 ${worst==="error"?"text-red-700":"text-amber-700"}`}>
                    <span>{worst==="error"?"⛔":"⚠"}</span> Data quality check — {qcIssues.length} issue{qcIssues.length>1?"s":""}
                    <span className="font-normal normal-case tracking-normal text-slate-400 ml-1">these affect interpretation</span>
                  </div>
                  <div className="space-y-1">
                    {qcIssues.map((iss,i)=>(
                      <div key={i} className={`flex items-start gap-2 text-xs ${iss.severity==="error"?"text-red-800":"text-amber-800"}`}>
                        <span className="flex-shrink-0 mt-0.5">{iss.severity==="error"?"⛔":"⚠"}</span><span>{iss.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* ── Data-driven interference / artefact advisory (Feature 3) ── */}
            {(()=>{
              const signals=detectArtifactSignals(values,activeModifiers);
              if(!signals.length) return null;
              return(
                <div className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 space-y-2">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-orange-700 flex items-center gap-1.5">
                    <span>🧪</span> Possible pre-analytic / iatrogenic interference
                    <span className="font-normal normal-case tracking-normal text-orange-400 ml-1">detected from the data — not yet flagged as a modifier</span>
                  </div>
                  {signals.map((s,i)=>(
                    <div key={i} className="text-xs text-orange-900 leading-relaxed">
                      <span className="font-bold">{s.title}.</span> {s.detail}
                      {s.suggestModifier&&MODIFIER_MAP[s.suggestModifier]&&!activeModifiers.includes(s.suggestModifier)&&(
                        <button onClick={()=>handleModifiers([...activeModifiers,s.suggestModifier])}
                          className="ml-1 text-[11px] font-semibold text-orange-700 underline underline-offset-2 hover:text-orange-900">
                          apply “{MODIFIER_MAP[s.suggestModifier].label}” modifier
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}

            {/* ── Diagnostic ratio flags (Feature 1) ── */}
            {(()=>{
              const flags=diagnosticRatioFlags(values);
              if(!flags.length) return null;
              return(
                <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50 flex items-center gap-2">
                    <span className="text-xs font-black uppercase tracking-wider text-slate-600">Diagnostic ratio flags</span>
                    <span className="text-[10px] text-slate-400 ml-1">— derived ratios above their discriminating threshold</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {flags.map(f=>(
                      <div key={f.id} className="flex items-start gap-3 px-4 py-2.5">
                        <span className="text-[10px] font-black px-2 py-0.5 rounded-full border bg-rose-50 text-rose-700 border-rose-200 shrink-0 mt-0.5 whitespace-nowrap">
                          {f.fold>=2?`${f.fold.toFixed(1)}×`:"↑"} ULN
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-bold text-slate-800">{f.name} <span className="font-normal text-slate-500">= {f.value.toFixed(f.value<1?3:2)}</span> <span className="text-[11px] text-slate-400">(ref ≤ {f.hi})</span></div>
                          {f.interp&&<div className="text-[11.5px] text-slate-600 leading-snug">{f.interp}</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* ── Biochemical Pattern Panel ── */}
            {patterns&&patterns.length>0&&(
              <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50 flex items-center gap-2">
                  <span className="text-xs font-black uppercase tracking-wider text-slate-600">Biochemical patterns detected</span>
                  <span className="text-[10px] text-slate-400 ml-1">— mechanistic axes active in this profile</span>
                  {demo?.acMatrix==="plasma"&&activePanels.has("AC")&&
                    <span className="text-[10px] text-amber-700 ml-auto" title="Acylcarnitines are read against the published serum intervals (0–6 years); a species with no interval for this age is not used.">plasma acylcarnitines: serum intervals, 0–6 y only</span>}
                </div>
                <div className="divide-y divide-slate-100">
                  {patterns.map(p=>(
                    <details key={p.id} className="group">
                      <summary className="cursor-pointer select-none list-none flex items-start gap-3 px-4 py-3 hover:bg-slate-50 transition-colors">
                        <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                          {/* Confidence badge */}
                          <span className={`shrink-0 text-[10px] font-black px-2 py-0.5 rounded-full border ${
                            p.confidence==="definite"?"bg-red-50 text-red-700 border-red-200":
                            p.confidence==="probable"?"bg-amber-50 text-amber-700 border-amber-200":
                            "bg-blue-50 text-blue-700 border-blue-200"}`}>
                            {p.confidence==="definite"?"●●● DEFINITE":p.confidence==="probable"?"●● PROBABLE":"● POSSIBLE"}
                          </span>
                          <span className="text-sm font-bold text-slate-800">{p.name}</span>
                          {/* Hit chips */}
                          <div className="flex flex-wrap gap-1 ml-1">
                            {p.hits.map((h,i)=>(
                              <span key={i} style={{background:p.bgColor,borderColor:p.borderColor,color:p.color}}
                                title={h.basis?.length?h.basis.join("\n"):undefined}
                                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border${h.basis?.length?" cursor-help":""}`}>{h.label}</span>
                            ))}
                          </div>
                        </div>
                        <span className="text-slate-300 text-xs shrink-0 group-open:rotate-180 transition-transform mt-0.5">▼</span>
                      </summary>
                      <div className="px-4 pb-4 pt-1 space-y-2 text-[11.5px] text-slate-600 leading-relaxed border-t border-slate-100 bg-slate-50/40">
                        <div>
                          <span className="font-bold text-slate-700">Mechanism: </span>{p.mechanism}
                        </div>
                        <div>
                          <span className="font-bold text-slate-700">Differentials: </span>
                          <span style={{color:p.color}} className="font-semibold">{p.differentials}</span>
                        </div>
                      </div>
                    </details>
                  ))}
                </div>
              </div>
            )}

            {/* Scoring key */}
            <details className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-xs text-slate-500 group">
              <summary className="cursor-pointer font-semibold text-slate-600 select-none list-none flex items-center gap-2">
                <span className="text-slate-400">?</span> How scoring works
                <span className="ml-auto text-slate-300 group-open:rotate-180 transition-transform">▼</span>
              </summary>
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-4 text-[11px] leading-relaxed">
                <div>
                  <div className="font-bold text-slate-700 mb-1">Score (pts)</div>
                  Each disorder has signature analytes weighted 1–3.<br/>
                  <span className="font-semibold">Weight 3</span> = pathognomonic (e.g. succinylacetone in TYR1).<br/>
                  <span className="font-semibold">Weight 2</span> = highly specific.<br/>
                  <span className="font-semibold">Weight 1</span> = supportive.<br/>
                  Score = weighted match sum ÷ max possible × 100. The top result is always 100 pts; others are shown relative to it.
                </div>
                <div>
                  <div className="font-bold text-slate-700 mb-1">Separation, not confidence</div>
                  The leader&apos;s badge is its score divided by the next candidate outside its family. Measured against every disorder&apos;s own textbook profile:<br/>
                  <span className="font-bold text-emerald-800">CLEAR LEAD</span> ≥1.5× — right in 32 of 32<br/>
                  <span className="font-bold text-emerald-700">LEADS</span> 1.25–1.5× — 45 of 48<br/>
                  <span className="font-bold text-amber-700">NARROW LEAD</span> 1.1–1.25× — 59 of 70<br/>
                  <span className="font-bold text-slate-700">CO-DIFFERENTIAL</span> &lt;1.1× — pursue both<br/>
                  The old absolute HIGH/MODERATE/LOW band was dropped: it marked the right disorder only 29% of the time. A <span className="font-bold">family</span> chip means members share every marker these panels can measure. <span className="font-bold">↑x.x×</span> on a marker = fold beyond the reference limit.
                </div>
                <div>
                  <div className="font-bold text-slate-700 mb-1">Cross-panel synthesis</div>
                  All panels (PAA, UOA, AC, CAR, UAG) are scored together simultaneously. A disorder with markers across multiple panels will accumulate evidence from all of them in one combined score.<br/><br/>
                  <span className="font-bold text-blue-600">✦ cross-panel</span> on a result card means markers from more than one panel are contributing to that score.
                </div>
                <div>
                  <div className="font-bold text-slate-700 mb-1">LR product &amp; clinical context</div>
                  The <span className="font-bold">LR ×</span> figure is a naive Bayes likelihood ratio product across all abnormal analytes. The &gt;10 = strong / &gt;100 = very strong bands are the standard interpretive thresholds for diagnostic likelihood ratios (<RefLink k="jaeschke-1994-likelihood-ratios"/>); scoring by likelihood rather than by fixed cut-off follows CLIR (<RefLink k="marquardt-2012-clir"/>). The product itself is this tool&apos;s own construction — <span className="font-semibold text-slate-700">not a published, externally validated algorithm</span>.<br/><br/>
                  The <span className="font-bold">Context</span> dropdown applies a pre-test probability prior that shifts rankings based on the clinical presentation. This prior is expert-set and bounded to ±0.25; it is not derived from published prevalence data. Biochemical signal always dominates — context provides a tiebreaker when signals are similar.<br/><br/>
                  <span className="font-bold">Weight by birth prevalence</span> re-orders by posterior odds = prior odds (from a sourced birth prevalence, shown on each card) × the LR product. Only candidates with both take part; the rest keep their biochemical order below them.
                </div>
              </div>
            </details>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
              {Object.keys(CAT_CLR).map(cat=>{
                const best=top.find(r=>r.category===cat);
                const cc=CAT_CLR[cat];
                return(
                  <div key={cat} className="bg-white border border-slate-200 rounded-xl px-3 py-2.5">
                    <div className="text-[9px] font-bold uppercase tracking-wider mb-1" style={{color:cc}}>{cat}</div>
                    {best?(<><div className="text-xs font-semibold text-slate-700 leading-tight truncate" title={best.name}>{best.name.split("(")[0].trim()}</div>
                      <span className="text-[10px] font-mono text-slate-500 mt-1 inline-block">{Math.round(best.relativePct)}% of leader</span></>)
                      :<div className="text-xs text-slate-300">No signal</div>}
                  </div>
                );
              })}
            </div>

            {activeModifiers.length>0&&(
              <div className="flex items-center gap-2 flex-wrap text-xs bg-orange-50 border border-orange-200 rounded-xl px-3 py-2">
                <span className="text-orange-600 font-bold">⚠ Active modifiers:</span>
                {activeModifiers.map(id=>{
                  const m=MODIFIER_MAP[id];
                  return <span key={id} className="text-orange-700 bg-orange-100 border border-orange-200 px-1.5 py-0.5 rounded font-semibold">{m?.label}</span>;
                })}
                <span className="text-orange-500 ml-1">— affected analyte signals are attenuated. Warnings shown on individual cards.</span>
              </div>
            )}

            {/* Monitoring report — shown when known diagnosis is set */}
            {knownDxId&&DISORDER_MAP[knownDxId]&&(()=>{
              const ap=new Set(Object.entries(values).filter(([,p])=>Object.values(p).some(v=>v!=="")).map(([k])=>k));
              return(
                <MonitoringReport disorder={DISORDER_MAP[knownDxId]} values={values} activePanels={ap}/>
              );
            })()}

            {/* Prevalence weighting (optional) */}
            <div className="flex items-start gap-3 flex-wrap text-xs bg-white border border-slate-200 rounded-xl px-4 py-2.5">
              <label className="flex items-center gap-2 cursor-pointer select-none flex-shrink-0">
                <input type="checkbox" checked={weightByPrevalence} onChange={e=>setWeightByPrevalence(e.target.checked)} className="accent-indigo-600"/>
                <span className="font-semibold text-slate-700">Weight by birth prevalence</span>
              </label>
              <span className="text-slate-400 leading-snug flex-1 min-w-[16rem]">
                Posterior odds = prior odds (1 ÷ births per case, from the sourced prevalence on each card) × LR product. Only candidates with both take part; the others keep their biochemical rank below them. The LR product is this tool&apos;s own unvalidated construction, so treat the result as a proxy.
              </span>
            </div>

            {/* Confirm diagnosis panel */}
            <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
              <div className="flex items-center gap-3 flex-wrap">
                <div>
                  <div className="text-xs font-bold text-slate-700">Confirm diagnosis</div>
                  <div className="text-[11px] text-slate-400">Trains the model for future analyses</div>
                </div>
                <div className="flex-1 min-w-[180px]">
                  <DxSelect value={confirmedDxId} onChange={id=>{setConfirmedDxId(id);setConfirmSaved(false);}}
                    placeholder="— select confirmed diagnosis —"/>
                </div>
                {confirmedDxId&&<div className="flex items-center gap-2 text-xs">
                  <span className="text-violet-700 bg-violet-50 border border-violet-200 px-2 py-1 rounded-lg font-semibold">{DISORDER_MAP[confirmedDxId]?.name}</span>
                  <span className="text-slate-400">— save case to commit</span>
                </div>}
              </div>
            </div>

            {/* Differential — labelled differently depending on whether there's a known diagnosis */}
            {knownDxId?(
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <div className="text-xs font-bold text-slate-600">Secondary diagnostic considerations</div>
                  <div className="text-[11px] text-slate-400">— engine runs on full profile regardless of known diagnosis; review for co-existing or alternative conditions</div>
                </div>
                {shown.filter(r=>r.id!==knownDxId).length===0
                  ?<div className="text-center py-8 text-slate-400 text-sm">No secondary candidates above threshold.</div>
                  :shown.filter(r=>r.id!==knownDxId).map((r,i)=><ResultCard key={r.id} result={r} rank={i+1}/>)}
              </div>
            ):(
              <div className="space-y-2">
                {shown.length===0?<div className="text-center py-12 text-slate-400 text-sm">No disorders scored above threshold.</div>
                 :shown.map((r,i)=><ResultCard key={r.id} result={r} rank={i+1}/>)}
              </div>
            )}

            <div className="rounded-xl border border-amber-100 bg-amber-50 px-4 py-3 text-xs text-amber-800 leading-relaxed">
              <strong>Disclaimer:</strong> Pattern-based probabilistic ranking from published biochemical signatures. Not a clinical diagnosis. All findings require confirmatory testing and specialist interpretation.
            </div>
          </div>
        )}

        {tab==="review"&&(
          <ReviewTab
            reviewer={reviewer} setReviewer={v=>typeof v==="function"?setReviewer(v):setReviewer(v)}
            narrative={narrative}
            onNarrativeChange={setNarrative}
            onGenerateNarrative={handleGenerateNarrative}

            narrativeBusy={narrativeBusy}
            narrativeErr={narrativeErr}
            onSign={handleSign}
            signed={reportSigned}
            results={results}
            entered={entered}
          />
        )}

        {tab==="report"&&reportSigned&&(
          <ReportTab
            caseLabel={label}
            createdAt={init?.createdAt??new Date().toISOString()}
            values={values}
            activePanels={activePanels}
            activeModifiers={activeModifiers}
            knownDxId={knownDxId}
            results={results}
            reviewer={reviewer}
            narrative={narrative}
            confirmedDxId={confirmedDxId}
            demo={demo}
            scoredWith={scoredWith}
            limitsFor={limitsFor}
          />
        )}
      </div>
    </div>
  );
}

// ─── CASE LIST ───────────────────────────────────────────────
function CaseList({cases,loading,onOpen,onNew,onDelete,onRefresh,deletedCases=[],onRestore}){
  const [search,setSearch]=useState("");
  const sorted=[...cases].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  const filtered=search.trim()===""?sorted:sorted.filter(c=>{
    const q=search.toLowerCase();
    const confirmedName=c.confirmedDxId?DISORDER_MAP[c.confirmedDxId]?.name??"":"";
    return (c.label??"").toLowerCase().includes(q)||(c.topDx??"").toLowerCase().includes(q)||confirmedName.toLowerCase().includes(q)||(c.clinicalNote??"").toLowerCase().includes(q);
  });

  return(
    <div className="max-w-screen-xl mx-auto px-5 py-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-base font-bold text-slate-800">Case Library</h2>
          <p className="text-xs text-slate-400 mt-0.5">Shared · {cases.length} {cases.length===1?"case":"cases"} · newest first</p>
        </div>
        <div className="flex items-center gap-2">
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search cases…"
            className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 outline-none focus:border-blue-300 w-40"/>
          <button onClick={onRefresh} aria-label="Refresh case list" className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors" title="Refresh">
            <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
          </button>
          <button onClick={onNew} className="flex items-center gap-1.5 bg-slate-900 text-white text-xs font-semibold px-4 py-2 rounded-xl hover:bg-slate-700 active:scale-95 transition-all">
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4"/></svg>
            New Case
          </button>
        </div>
      </div>

      {loading?<div className="flex items-center justify-center py-20 text-slate-300"><Spinner s={6}/></div>
      :sorted.length===0?(
        <div className="text-center py-20">
          <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center mx-auto mb-3">
            <svg className="w-7 h-7 text-slate-300" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          </div>
          <p className="text-sm font-semibold text-slate-600">No cases yet</p>
          <p className="text-xs text-slate-400 mt-1">Cases are shared with all collaborators.</p>
          <button onClick={onNew} className="mt-4 bg-slate-900 text-white text-xs font-semibold px-5 py-2.5 rounded-xl hover:bg-slate-700 transition-colors">New Case</button>
        </div>
      ):(
        <div className="space-y-2">
          {filtered.length===0&&search.trim()!==""&&(
            <div className="text-center py-10 text-sm text-slate-400">No cases match "{search}"</div>
          )}
          {filtered.map((c,idx)=>{
            const cc=c.confirmedDxId?CAT_CLR[DISORDER_MAP[c.confirmedDxId]?.category]??null:null;
            const topDxShort=c.topDx?.split("(")[0].trim();
            const confirmedShort=c.confirmedDxId?DISORDER_MAP[c.confirmedDxId]?.name?.split("(")[0].trim():null;
            return(
              <div key={c.id} onClick={()=>onOpen(c.id)}
                className="bg-white border border-slate-200 rounded-xl overflow-hidden hover:border-slate-300 hover:shadow-sm cursor-pointer group transition-all">
                <div className="flex items-stretch">
                  {/* Colour left bar — green if confirmed, blue if analyzed, grey if not */}
                  <div className="w-1 flex-shrink-0 rounded-l-xl"
                    style={{background: cc?cc:c.topDx?"#94a3b8":"#e2e8f0"}}/>

                  <div className="flex-1 min-w-0 px-4 py-3">
                    {/* Top row — case number + label */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[10px] font-black text-slate-300">#{sorted.length-idx}</span>
                          <span className="font-semibold text-sm text-slate-800 truncate">{c.label}</span>
                          {c.isSeed&&<span className="text-[10px] text-slate-400 border border-slate-200 rounded px-1" title="Demonstration case shipped with the app">demo</span>}
                        </div>

                        {/* Demographics row */}
                        <div className="flex items-center gap-3 mt-1 flex-wrap">
                          {c.age&&<span className="text-xs text-slate-600 font-medium">{c.age}</span>}
                          {c.sex&&<span className="text-xs text-slate-500">{c.sex}</span>}
                          {c.clinicalNote&&<span className="text-xs text-slate-500 italic truncate max-w-[200px]" title={c.clinicalNote}>{c.clinicalNote}</span>}
                        </div>

                        {/* Middle row — panels + values + abnormals */}
                        <div className="flex items-center gap-3 mt-1 flex-wrap text-[10px] text-slate-400">
                          <span>{fmtDate(c.createdAt)}</span>
                          {c.panels?.length>0&&(
                            <span className="font-mono bg-slate-50 border border-slate-200 px-1.5 py-0.5 rounded">
                              {c.panels.join(" · ")}
                            </span>
                          )}
                          <span>{c.enteredCount} values</span>
                          {c.abnormalCount>0&&(
                            <span className="text-rose-500 font-semibold">{c.abnormalCount} abnormal</span>
                          )}
                          {(c.modifierCount||0)>0&&(
                            <span className="text-orange-500 font-semibold">⚠ {c.modifierCount} modifier{c.modifierCount>1?"s":""}</span>
                          )}
                          {c.reportSigned&&(
                            <span className="text-emerald-600 font-semibold">✓ signed</span>
                          )}
                        </div>
                      </div>

                      {/* Right side — diagnosis badge + arrow */}
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <div className="text-right">
                          {confirmedShort?(
                            <span className="text-[10px] font-bold px-2 py-1 rounded-lg text-white inline-block"
                              style={{background:cc??"#059669"}}>
                              ✓ {confirmedShort}
                            </span>
                          ):topDxShort?(
                            <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded inline-block max-w-[140px] truncate"
                              title={c.topDx}>
                              {topDxShort}
                            </span>
                          ):c.topDx===null&&c.enteredCount>0?(
                            <span className="text-[10px] text-slate-300">not analyzed</span>
                          ):null}
                        </div>
                        <svg className="w-4 h-4 text-slate-300 group-hover:text-slate-500 transition-colors"
                          fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7"/>
                        </svg>
                        <button onClick={e=>{e.stopPropagation();if(window.confirm("Delete this case? It can be restored from the deleted list."))onDelete(c.id);}}
                          aria-label={`Delete case ${c.label||"untitled"}`} title="Delete (restorable)"
                          className="text-slate-200 hover:text-red-500 transition-colors p-1 rounded">
                          <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/>
                          </svg>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {deletedCases.length>0&&(
        <details className="mt-6 text-xs text-slate-500">
          <summary className="cursor-pointer select-none font-semibold">Deleted cases ({deletedCases.length}) — kept with their history, restorable</summary>
          <div className="mt-2 space-y-1">
            {deletedCases.map(c=>(
              <div key={c.id} className="flex items-center gap-3 bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="flex-1 min-w-0 truncate text-slate-600">{c.label||"Untitled"}{c.isSeed&&<span className="ml-2 text-[10px] text-slate-400">demo</span>}</span>
                <span className="text-[10px] text-slate-400">{c.deletedAt?`deleted ${fmtDate(c.deletedAt)}`:""}</span>
                <button onClick={()=>onRestore?.(c.id)} className="text-[11px] font-semibold text-slate-700 border border-slate-300 rounded px-2 py-0.5 hover:bg-slate-100">Restore</button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// ─── SEED DATA ───────────────────────────────────────────────
// Case 1: Quest Diagnostics PAA, DOB 07/29/2020, collected 08/06/2020 (day-8 neonate)
// Sample noted slightly icteric. UOA and acylcarnitines not performed.
// Analytes not in current panel (reported but unmapped): Sarcosine 2, Beta-Alanine H12,
//   Taurine 68, Beta-Aminoisobutyric Acid 7, Cystathionine <1.
// Homocystine reported as <1 (disulfide dimer form) — distinct from total plasma Hcy;
//   Hcy field left blank as the two assays are not equivalent.
const SEED_CASE_1 = {
  id:"seed_case_1",
  label:"Case 1 — Quest PAA (DOB 29/07/2020, day-8 neonate)",
  createdAt:"2020-08-06T15:25:00.000Z",
  activeModifiers:["newborn"],
  panels:["PAA"],
  values:{
    PAA:{
      Ala:"304", Arg:"11",  Asn:"37",  Asp:"42",  Cit:"11",
      Gln:"608", Glu:"171", Gly:"380", His:"102", Ile:"82",
      Leu:"143", Lys:"149", Met:"18",  Orn:"242", Phe:"666",
      Pro:"183", Ser:"353", Thr:"100", Tyr:"63",  Val:"217",
      AlloIle:"", Hcy:"",   ASA:"",    Pip:"",
      Trp:"45",  AABA:"14", Etha:"21", "3MHis":"3",
      GABA:"0.5","1MHis":"0.5", AAAdp:"0.5", HyPro:"42",
      Sarc:"2",  BAla:"12",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  confirmedDxId:null,
  results:null,
  enteredCount:28,
  abnormalCount:4,  // Phe↑, Orn↑, Ser↑, Asp↑
  topDx:null,
};

// Case 2: 2-month-old male infant. PAA only.
// Notable unmapped analytes: Phosphoethanolamine 8 µmol/L (ref 0–2) — 4× ULN,
//   primary plasma marker for hypophosphatasia (ALPL deficiency).
//   Homocitrulline <2 (ref 0–2) — normal, argues against HHH syndrome.
// Note: app reference ranges are approximate adult values. Age-specific infant
//   ranges should supersede for interpretation — Citrulline and Met may have
//   wider normal intervals at 2 months; however lab-reported flags are used here.
// AlloIle <2 and ASA <2 entered as 1 (below detection).
// Data cuts off at Phenylalanine — remaining analytes left blank.
const SEED_CASE_2 = {
  id:"seed_case_2",
  label:"Case 2 — 2mo male · PAA · Cit↑ Met↑ Glu↑ PEA↑(unmapped)",
  createdAt:new Date().toISOString(),
  activeModifiers:[],   // past neonatal period; no specific modifier applies without more clinical info
  panels:["PAA"],
  values:{
    PAA:{
      Ala:"401", Arg:"101", Asn:"38",  Asp:"26",  Cit:"52",
      Gln:"471", Glu:"222", Gly:"397", His:"",    Ile:"44",
      Leu:"75",  Lys:"244", Met:"54",  Orn:"128", Phe:"54",
      Pro:"",    Ser:"",    Thr:"",    Tyr:"",    Val:"",
      AlloIle:"1", Hcy:"", ASA:"1",   Pip:"",
      Trp:"",  AABA:"8",  Etha:"",   "3MHis":"",
      GABA:"", "1MHis":"", AAAdp:"",  HyPro:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  confirmedDxId:null,
  results:null,
  enteredCount:16,
  abnormalCount:3,
  topDx:null,
};

// Case 3: 8-month-old male. Three serial PAA timepoints from UF Health Pathology.
// Pattern: Gln markedly elevated (hyperammonemia marker), Arg↑, Ala↑, Cit↑→normalising,
//   BCAAs persistently low (protein restriction), Phe↓ (protein restriction).
//   Phosphoethanolamine elevated at all three timepoints (hypophosphatasia — unmapped).
//   Homocitrulline <2 at all timepoints (argues against HHH).
//   AlloIle <2 at all timepoints (argues against MSUD).
// Data provided cuts off at Phenylalanine — Pro, Ser, Thr, Tyr, Val, Trp etc. left blank.
// <2 entered as 1. Citrulline T3 = 0 entered as 0.5 (below detection).

const _case3base = ()=>({
  activeModifiers:[],
  panels:["PAA"],
  confirmedDxId:null, results:null,
  UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
  AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
});
const SEED_CASE_3A = {
  id:"seed_case_3a",
  label:"Case 3a — T1 · 8mo male · Gln↑↑ Arg↑ Ala↑ Cit↑ BCAAs↓",
  createdAt:new Date().toISOString(),
  ..._case3base(),
  knownDxId:"ARG1",
  values:{
    PAA:{
      Ala:"841", Arg:"236", Asn:"63",  Asp:"6",   Cit:"83",
      Gln:"1439",Glu:"61",  Gly:"299", His:"",    Ile:"11",
      Leu:"20",  Lys:"95",  Met:"30",  Orn:"163", Phe:"30",
      Pro:"",    Ser:"",    Thr:"",    Tyr:"",    Val:"",
      AlloIle:"1", Hcy:"", ASA:"1",   Pip:"",
      Trp:"",  AABA:"7",  Etha:"",   "3MHis":"",
      GABA:"", "1MHis":"", AAAdp:"",  HyPro:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  enteredCount:16, abnormalCount:6, topDx:null,
};
const SEED_CASE_3B = {
  id:"seed_case_3b",
  label:"Case 3b — T2 · 8mo male · Gln↑ Arg↑ Ala↑ (improving)",
  createdAt:new Date().toISOString(),
  ..._case3base(),
  knownDxId:"ARG1",
  values:{
    PAA:{
      Ala:"747", Arg:"222", Asn:"42",  Asp:"11",  Cit:"40",
      Gln:"940", Glu:"99",  Gly:"189", His:"",    Ile:"6",
      Leu:"13",  Lys:"77",  Met:"22",  Orn:"129", Phe:"23",
      Pro:"",    Ser:"",    Thr:"",    Tyr:"",    Val:"",
      AlloIle:"1", Hcy:"", ASA:"1",   Pip:"",
      Trp:"",  AABA:"8",  Etha:"",   "3MHis":"",
      GABA:"", "1MHis":"", AAAdp:"",  HyPro:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  enteredCount:16, abnormalCount:5, topDx:null,
};
const SEED_CASE_3C = {
  id:"seed_case_3c",
  label:"Case 3c — T3 · 8mo male · Gln normalising · Arg↓ on treatment",
  createdAt:new Date().toISOString(),
  ..._case3base(),
  knownDxId:"ARG1",
  values:{
    PAA:{
      Ala:"333", Arg:"134", Asn:"27",  Asp:"7",   Cit:"0.5",
      Gln:"742", Glu:"69",  Gly:"131", His:"",    Ile:"8",
      Leu:"15",  Lys:"50",  Met:"21",  Orn:"79",  Phe:"21",
      Pro:"",    Ser:"",    Thr:"",    Tyr:"",    Val:"",
      AlloIle:"1", Hcy:"", ASA:"1",   Pip:"",
      Trp:"",  AABA:"7",  Etha:"",   "3MHis":"",
      GABA:"", "1MHis":"", AAAdp:"",  HyPro:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  enteredCount:16, abnormalCount:4, topDx:null,
};

// Case 4: 5-day-old male infant.
// Key abnormals: Orn 381 (2.4× ULN), Ser 707 (3.5× ULN), Gly 747 (1.7× ULN),
//   Asp 114 (2.85× ULN), Asn 110 (mild), PEA 27 (13.5× ULN — unmapped).
// Unmapped analytes: Phosphoethanolamine 27 High (ref 0–2) — primary plasma marker for
//   hypophosphatasia (ALPL deficiency); Sarcosine 2 (normal); Taurine 214 (unmapped, ref ~29–161);
//   Homocitrulline <2 (normal — argues against HHH syndrome despite Orn↑).
// AlloIle 2 within ref (0–3) — argues against MSUD.
// Clinical note: Orn↑ without homocitrullinuria in a neonate — consider P5CS deficiency
//   (pyrroline-5-carboxylate synthase), OAT deficiency (ornithine aminotransferase),
//   or artifact (erythrocytic arginase — see Case 1). Very high Ser: consider phosphoserine
//   phosphatase deficiency or phosphoglycerate dehydrogenase deficiency (though those
//   classically cause LOW serine — elevated Ser is less explained; neonatal physiology
//   and sample timing should be considered). PEA elevation warrants urgent ALP + X-ray.
// Newborn modifier active.
const SEED_CASE_4 = {
  id:"seed_case_4",
  label:"Case 4 — 5d male · Orn↑↑ Ser↑↑ Gly↑ Asp↑ · PEA 13×↑ (unmapped)",
  createdAt:new Date().toISOString(),
  activeModifiers:["newborn"],
  knownDxId:null,
  panels:["PAA"],
  values:{
    PAA:{
      Ala:"436", Arg:"27",  Asn:"110", Asp:"114", Cit:"35",
      Gln:"733", Glu:"166", Gly:"747", His:"",    Ile:"67",
      Leu:"147", Lys:"252", Met:"39",  Orn:"381", Phe:"59",
      Pro:"251", Ser:"707", Thr:"214", Tyr:"96",  Val:"240",
      AlloIle:"2", Hcy:"", ASA:"1",   Pip:"",
      Trp:"60",  AABA:"20", Etha:"",  "3MHis":"",
      GABA:"",   "1MHis":"", AAAdp:"", HyPro:"",
      Sarc:"2",  BAla:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  confirmedDxId:null, results:null,
  enteredCount:22, abnormalCount:5,
  topDx:null,
};

// Case 5: 7-year-old male with elevated ketones.
// Remarkably clean amino acid profile — only mild Gln↑ and Trp↑.
// AlloIle 3 is at the upper limit of the lab's reference range (0–3); borderline only.
// PEA <2 — normal (contrast with Cases 2, 3, 4).
// Key point: elevated ketones in a school-age male with an essentially normal PAA
//   strongly indicates the diagnostic yield lies in UOA (organic acidemias, HMGCL, BKT,
//   ketone utilisation defects) and acylcarnitines (FAO disorders) — neither was performed.
// Catabolic modifier considered: elevated ketones may reflect intercurrent illness or
//   fasting, which would non-specifically elevate Gln. Applied "catabolic" to reflect
//   the clinical context of ketosis.
// AlloIle at upper limit of normal: insufficient evidence for MSUD (intermittent forms
//   require clearly detectable AlloIle above range; borderline values warrant repeat
//   fasting sample and UOA for branched-chain keto acids).
const SEED_CASE_5 = {
  id:"seed_case_5",
  label:"Case 5 — 7yr male · elevated ketones · near-normal PAA · UOA+AC needed",
  createdAt:new Date().toISOString(),
  activeModifiers:["catabolic"],
  knownDxId:null,
  panels:["PAA"],
  values:{
    PAA:{
      Ala:"496", Arg:"101", Asn:"64",  Asp:"2",   Cit:"34",
      Gln:"832", Glu:"23",  Gly:"382", His:"",    Ile:"68",
      Leu:"121", Lys:"145", Met:"33",  Orn:"59",  Phe:"51",
      Pro:"339", Ser:"204", Thr:"168", Tyr:"68",  Val:"264",
      AlloIle:"3", Hcy:"", ASA:"1",   Pip:"",
      Trp:"88",  AABA:"15", Etha:"",  "3MHis":"",
      GABA:"",   "1MHis":"", AAAdp:"", HyPro:"",
    },
    UOA:Object.fromEntries(UOA_ANALYTES.map(a=>[a.id,""])),
    AC: Object.fromEntries(AC_ANALYTES.map(a=>[a.id,""])),
  },
  confirmedDxId:null, results:null,
  enteredCount:22, abnormalCount:2,
  topDx:null,
};

// Demo cases are inserted ONCE, into a table that has never held anything, and
// flagged is_seed. Deleting one no longer brings it back on the next load. A
// storage failure here is not swallowed: reload() shows it as an outage.
async function seedIfEmpty(){
  const seeds=[SEED_CASE_1,SEED_CASE_2,SEED_CASE_3A,SEED_CASE_3B,SEED_CASE_3C,SEED_CASE_4,SEED_CASE_5]
    .map(s=>{const v=normalizeValues(s.values);return {...s,enteredCount:s.enteredCount??countEntered(v),abnormalCount:s.abnormalCount??countAbnormal(v,caseLimits(s.demo,s.age))};});
  await seedOnce(seeds);
}

// ─── DISORDERS ENCYCLOPEDIA ──────────────────────────────────
const renderFollowUpBullet=(s)=>{
  const m=typeof s==="string"&&s.match(/^\*\*(.+?)\*\*\s*—\s*(.+)$/);
  if(m) return <><strong className="text-slate-700">{m[1]}</strong> — {m[2]}</>;
  return s;
};

function DisordersScreen({onBack}){
  const [search,setSearch]=useState("");
  const [expanded,setExpanded]=useState(null);

  const q=search.trim().toLowerCase();
  const filtered=q.length>1
    ?DISORDERS.filter(d=>{
      if(d.name.toLowerCase().includes(q)) return true;
      if(d.gene?.toLowerCase().includes(q)) return true;
      if(d.category?.toLowerCase().includes(q)) return true;
      if(d.notes?.toLowerCase().includes(q)) return true;
      const n=d.narrative;
      if(n&&Object.values(n).some(v=>typeof v==="string"?v.toLowerCase().includes(q):Array.isArray(v)?v.some(x=>String(x).toLowerCase().includes(q)):false)) return true;
      return false;
    })
    :DISORDERS;

  const byCat={};
  const catOrder=["Aminoacidopathy","Urea Cycle Disorder","Organic Acidemia","Fatty Acid Oxidation","Carbohydrate Disorder","Mitochondrial Disorder","Purine/Pyrimidine","BH4 Disorder","Creatine Disorder"];
  for(const d of filtered){const cat=d.category||"Other";if(!byCat[cat])byCat[cat]=[];byCat[cat].push(d);}
  const entries=catOrder.filter(c=>byCat[c]).map(c=>[c,byCat[c]]);
  Object.keys(byCat).filter(c=>!catOrder.includes(c)).forEach(c=>entries.push([c,byCat[c]]));

  return(
    <div className="h-full flex flex-col overflow-hidden">
      {/* Header */}
      <div className="flex-shrink-0 px-4 py-3 border-b border-slate-200 bg-white flex items-center gap-3">
        <button onClick={onBack} className="text-xs font-semibold text-slate-500 hover:text-slate-800 px-2 py-1 rounded-lg hover:bg-slate-100 transition-colors">← Back</button>
        <h2 className="font-bold text-slate-800 text-sm flex-1">Metabolic Disorders</h2>
        <input
          type="text" value={search} onChange={e=>setSearch(e.target.value)}
          placeholder="Search by name, gene or category…"
          className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 w-56 focus:outline-none focus:border-cyan-400"
        />
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-8" style={{background:"#f8fafc"}}>
        {entries.length===0&&<p className="text-sm text-slate-400 text-center py-8">No disorders match "{search}"</p>}
        {entries.map(([cat,disorders])=>{
          const cc=CAT_CLR[cat]??"#64748b";
          return(
            <div key={cat}>
              {/* Category header */}
              <div className="flex items-center gap-2 mb-3">
                <span className="text-[10px] font-bold uppercase tracking-widest px-2.5 py-0.5 rounded-full text-white" style={{background:cc}}>{cat}</span>
                <span className="text-[10px] text-slate-400">{disorders.length} disorder{disorders.length!==1?"s":""}</span>
              </div>
              <div className="space-y-2">
                {disorders.map(d=>{
                  const mg=MONITORING_GUIDANCE[d.id];
                  const isOpen=expanded===d.id;
                  return(
                    <div key={d.id} className="rounded-xl overflow-hidden bg-white"
                      style={{border:`1px solid ${isOpen?cc:"#e2e8f0"}`,boxShadow:isOpen?"0 2px 8px rgba(0,0,0,0.07)":"0 1px 2px rgba(0,0,0,0.04)",transition:"border-color 0.15s,box-shadow 0.15s"}}>
                      {/* Collapsed row */}
                      <button onClick={()=>setExpanded(isOpen?null:d.id)} aria-expanded={isOpen}
                        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 transition-colors">
                        {/* Color bar */}
                        <div className="w-1 self-stretch rounded-full flex-shrink-0" style={{background:cc,minHeight:"2rem"}}/>
                        <div className="flex flex-col gap-0.5 flex-1 min-w-0">
                          <span className="font-semibold text-sm text-slate-800 leading-tight">{d.name}</span>
                          <span className="text-[11px] text-slate-400 font-mono">{d.gene}</span>
                        </div>
                        <span className="text-slate-300 text-xs ml-2 flex-shrink-0" aria-hidden="true">{isOpen?"▲":"▼"}</span>
                      </button>
                      {/* Expanded detail — always same 3 sections */}
                      {isOpen&&(
                        <div className="border-t border-slate-100">
                          {/* Section 1: Key markers */}
                          <div className="px-5 py-3 border-b border-slate-100">
                            <p className="text-[10px] font-bold uppercase tracking-wider mb-2" style={{color:cc}}>Key diagnostic markers</p>
                            {d.incidence&&<div className="mb-2"><IncidenceChip inc={d.incidence}/></div>}
                            <div className="flex flex-wrap gap-1.5">
                              {d.signature.map((s,i)=>{
                                const aInfo=ANALYTE_MAP[s.id];
                                const label=aInfo?aInfo.name.replace(/ ratio$/i,""):s.id;
                                return(
                                <span key={i} className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold"
                                  style={{background:`${cc}15`,color:cc,border:`1px solid ${cc}30`}}>
                                  {s.panel==="MISC"?`${label}*`:label}
                                  <span>{s.direction==="high"?"↑":"↓"}</span>
                                  {s.weight>=3&&<span title="Pathognomonic / very high weight">★</span>}
                                </span>
                                );
                              })}
                            </div>
                            {d.signature.some(s=>s.panel==="MISC")&&
                              <p className="text-[10px] text-slate-400 mt-1.5">* Miscellaneous panel analyte</p>}
                          </div>
                          {/* Section 1.5: Follow-up & confirmation (action layer, parallel to Management) */}
                          {d.followUp&&(()=>{
                            const fu=d.followUp;
                            const ucol=fu.urgency==="critical"?"#dc2626":fu.urgency==="urgent"?"#d97706":"#475569";
                            const ulabel=(fu.urgency||"routine").toUpperCase();
                            return(
                              <div className="px-5 py-3 border-b border-slate-100" style={{background:`${ucol}08`,borderLeft:`3px solid ${ucol}`}}>
                                <div className="flex items-center gap-2 mb-2">
                                  <p className="text-[10px] font-bold uppercase tracking-wider" style={{color:ucol}}>Follow-up &amp; confirmation</p>
                                  <span className="text-[9px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded" style={{background:ucol,color:"white"}}>{ulabel}</span>
                                </div>
                                {fu.urgencyNote&&<p className="text-xs text-slate-700 leading-relaxed mb-2.5">{fu.urgencyNote}</p>}
                                {fu.confirmatory?.length>0&&(
                                  <div className="mb-2.5">
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">Confirmatory testing</p>
                                    <ul className="text-xs text-slate-600 leading-relaxed space-y-1 list-disc list-outside ml-4">
                                      {fu.confirmatory.map((s,i)=><li key={i}>{renderFollowUpBullet(s)}</li>)}
                                    </ul>
                                  </div>
                                )}
                                {fu.pitfalls?.length>0&&(
                                  <div>
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">Pitfalls &amp; false positives</p>
                                    <ul className="text-xs text-slate-600 leading-relaxed space-y-1 list-disc list-outside ml-4">
                                      {fu.pitfalls.map((s,i)=><li key={i}>{renderFollowUpBullet(s)}</li>)}
                                    </ul>
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                          {/* Section 2: Structured narrative (if present) or fallback to notes */}
                          {d.narrative?(
                            <div className="border-b border-slate-100">
                              {d.narrative.summary&&(
                                <div className="px-5 py-3 border-b border-slate-100" style={{background:`${cc}06`}}>
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Summary</p>
                                  <p className="text-xs text-slate-700 leading-relaxed italic">{d.narrative.summary}</p>
                                </div>
                              )}
                              {d.narrative.introduction&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Introduction</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.introduction}</p>
                                </div>
                              )}
                              {d.narrative.biochemistry&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Biochemistry</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.biochemistry}</p>
                                </div>
                              )}
                              {d.narrative.molecular&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Molecular basis</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.molecular}</p>
                                </div>
                              )}
                              {d.narrative.presentation&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Clinical presentation</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.presentation}</p>
                                </div>
                              )}
                              {d.narrative.treatment&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Treatment</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.treatment}</p>
                                </div>
                              )}
                              {d.narrative.prognosis&&(
                                <div className="px-5 py-3 border-b border-slate-100">
                                  <p className="text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{color:cc}}>Prognosis</p>
                                  <p className="text-xs text-slate-600 leading-relaxed">{d.narrative.prognosis}</p>
                                </div>
                              )}
                              {(()=>{
                                const merged=[...(d.narrative.references||[])];
                                for(const r of (d.followUp?.references||[])){
                                  if(!merged.includes(r)) merged.push(r);
                                }
                                if(merged.length===0) return null;
                                return <ReferenceList refs={merged} accent={cc}/>;
                              })()}
                            </div>
                          ):(
                            <div className="px-5 py-3 border-b border-slate-100">
                              <p className="text-[10px] font-bold uppercase tracking-wider mb-2" style={{color:cc}}>Mechanism &amp; clinical features</p>
                              <p className="text-xs text-slate-600 leading-relaxed">
                                {d.notes||"See disorder-specific literature for detailed mechanism and clinical phenotype."}
                              </p>
                            </div>
                          )}
                          {/* Section 3: Management */}
                          <div className="px-5 py-3">
                            <p className="text-[10px] font-bold uppercase tracking-wider mb-2" style={{color:cc}}>Management</p>
                            {mg?(
                              <div className="space-y-2 text-xs text-slate-600">
                                <p className="leading-relaxed">{mg.interventions}</p>
                                {mg.targets&&(
                                  <div className="rounded-lg px-3 py-2 text-xs" style={{background:`${cc}08`,border:`1px solid ${cc}20`}}>
                                    <span className="font-semibold" style={{color:cc}}>Treatment targets: </span>
                                    <span className="text-slate-600">{mg.targets}</span>
                                  </div>
                                )}
                              </div>
                            ):d.narrative?.treatment?(
                              <p className="text-xs text-slate-500 leading-relaxed">See <strong>Treatment</strong> section above for management details.</p>
                            ):(
                              <p className="text-xs text-slate-400 italic">Management details not yet included — consult disorder-specific guidelines.</p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── APP ─────────────────────────────────────────────────────
export default function App(){
  return <AuthGate>{session=><AppShell session={session}/>}</AuthGate>;
}

function AppShell({session}){
  const [screen,setScreen]=useState("home");
  const [cases,setCases]=useState([]);
  const [listLoading,setListLoading]=useState(true);
  const [editCase,setEditCase]=useState(null);
  const [trainingExamples,setTrainingExamples]=useState([]);
  const [loadError,setLoadError]=useState(null);
  const [deletedCases,setDeletedCases]=useState([]);
  const [notMigrated,setNotMigrated]=useState(false);

  const reload=async()=>{
    setListLoading(true); setLoadError(null);
    try{
      await seedIfEmpty();
      const [list,training,deleted]=await Promise.all([loadList(),loadTraining(),loadDeleted()]);
      setCases(list);setTrainingExamples(training);setDeletedCases(deleted);setNotMigrated(false);
    }catch(e){
      // Distinguish an outage from an empty caseload — see storage.js loadList().
      setNotMigrated(e instanceof StorageNotMigratedError);
      setLoadError(e.message||"Could not load saved cases.");
      setCases([]);setTrainingExamples([]);setDeletedCases([]);
    }finally{ setListLoading(false); }
  };
  // Deferred one tick so the initial fetch runs as a callback rather than a
  // synchronous setState inside the effect body; the cleanup also keeps
  // StrictMode's double invocation from issuing two loads.
  useEffect(()=>{ const t=setTimeout(reload,0); return ()=>clearTimeout(t); },[]);

  const learnedWeights=useMemo(()=>computeLearnedWeights(trainingExamples),[trainingExamples]);
  const confirmedCount=trainingExamples.filter(ex=>ex.confirmedDxId).length;

  const openCase=async(id)=>{
    try{ const c=await loadFullCase(id); if(c){setEditCase(c);setScreen("editor");} }
    catch(e){ setLoadError(`Could not open case: ${e.message}`); }
  };
  const removeCaseById=async(id)=>{
    const row=cases.find(c=>c.id===id);
    try{ await deleteCase(id,row?.version); }
    catch(e){ setLoadError(`Delete failed: ${e.message}`); }
    await reload();
  };
  const restoreCaseById=async(id)=>{
    const row=deletedCases.find(c=>c.id===id);
    try{ await restoreCase(id,row?.version); }
    catch(e){ setLoadError(`Restore failed: ${e.message}`); }
    await reload();
  };

  return(
    <div style={{fontFamily:"'IBM Plex Sans','Segoe UI',sans-serif",background:"#f0f4f8"}} className="h-screen flex flex-col">
      <FontLink/>
      <header className="flex-shrink-0 text-white px-5 py-0 flex items-center gap-4"
        style={{background:"linear-gradient(135deg,#0f172a 0%,#1e3a5f 60%,#1e4d6b 100%)",minHeight:"52px"}}>
        <button onClick={()=>setScreen("home")} className="flex items-center gap-3 hover:opacity-80 transition-opacity py-3">
          {/* Logo: 3×3 coloured squares */}
          <div className="grid grid-cols-3 gap-[3px] w-5 h-5 flex-shrink-0">
            {[["#60a5fa"],["#facc15"],["#34d399"],["#c084fc"],["#f87171"],["#22d3ee"],["#f472b6"],["#fb923c"],["#2dd4bf"]].map(([c],i)=>(
              <div key={i} style={{background:c,borderRadius:"1.5px"}}/>
            ))}
          </div>
          <div className="leading-none">
            <span className="text-lg font-black tracking-tight" style={{letterSpacing:"-0.03em"}}>Metabolic</span><span className="text-lg font-black tracking-tight text-cyan-400" style={{letterSpacing:"-0.03em"}}>Dx</span>
          </div>
        </button>
        <div className="w-px h-5 bg-white/10 flex-shrink-0"/>
        <div className="flex items-center gap-1">
          <button onClick={()=>setScreen("list")} aria-current={screen==="list"?"page":undefined} className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors ${screen==="list"?"bg-white/10 text-white":"text-white/50 hover:text-white/80 hover:bg-white/5"}`}>Cases</button>
          <button onClick={()=>setScreen("disorders")} aria-current={screen==="disorders"?"page":undefined} className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors ${screen==="disorders"?"bg-white/10 text-white":"text-white/50 hover:text-white/80 hover:bg-white/5"}`}>Disorders</button>
          <button onClick={()=>setScreen("model")} aria-current={screen==="model"?"page":undefined} className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors flex items-center gap-1.5 ${screen==="model"?"bg-white/10 text-white":"text-white/50 hover:text-white/80 hover:bg-white/5"}`}>
            Model
            {confirmedCount>0&&<span className="bg-cyan-500 text-white text-[9px] font-black px-1.5 py-0.5 rounded-full leading-none">{confirmedCount}</span>}
          </button>
          <button onClick={()=>setScreen("validation")} aria-current={screen==="validation"?"page":undefined} className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors ${screen==="validation"?"bg-white/10 text-white":"text-white/50 hover:text-white/80 hover:bg-white/5"}`}>Methods &amp; Validation</button>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-[10px] text-white/25 border border-white/10 rounded px-1.5 py-0.5 tracking-wide">PROTOTYPE · NOT FOR CLINICAL USE</span>
          {STORAGE_MODE==="memory"&&(
            <span className="text-[10px] font-bold text-amber-400 border border-amber-600/50 rounded px-1.5 py-0.5" title="Supabase env vars not set at build time — saves lost on reload">⚠ MEMORY ONLY</span>
          )}
          <SignOutButton email={session?.user?.email}/>
        </div>
      </header>

      {/* A storage outage must not look like an empty caseload. */}
      {loadError&&(
        <div role="alert" className="flex-shrink-0 flex items-center gap-3 px-5 py-2 bg-red-50 border-b border-red-200">
          <span className="text-red-500 text-sm">⚠</span>
          <div className="text-xs text-red-800 flex-1 min-w-0">
            <span className="font-bold">Saved cases could not be loaded.</span>{" "}
            <span className="text-red-700">{loadError}</span>{" "}
            <span className="text-red-600">Any cases shown may be incomplete — do not treat this list as empty.</span>
            {notMigrated&&<span className="block mt-1 text-red-800">To fix: open the Supabase dashboard → SQL Editor, paste the contents of <code>supabase/migrations/0003_case_records.sql</code>, click Run, then press Retry here. Existing cases are copied across automatically.</span>}
          </div>
          <button onClick={reload}
            className="flex-shrink-0 text-[11px] font-semibold text-red-700 border border-red-300 rounded px-2 py-1 hover:bg-red-100 transition-colors">
            Retry
          </button>
        </div>
      )}

      <div className="flex-1 overflow-hidden">
        {screen==="home"&&(
          <div className="h-full overflow-y-auto flex flex-col items-center justify-center px-6"
            style={{background:"linear-gradient(160deg,#e8f0fe 0%,#f0f4f8 40%,#e6f4f1 100%)"}}>
            <div className="max-w-lg w-full text-center space-y-8">
              {/* Logo + wordmark */}
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-[5px] w-16 h-16 mx-auto">
                  {[["#60a5fa"],["#facc15"],["#34d399"],["#c084fc"],["#f87171"],["#22d3ee"],["#f472b6"],["#fb923c"],["#2dd4bf"]].map(([c],i)=>(
                    <div key={i} style={{background:c,borderRadius:"4px",boxShadow:`0 2px 6px ${c}88`}}/>
                  ))}
                </div>
                <div>
                  <h1 className="font-black tracking-tight" style={{fontSize:"2.6rem",lineHeight:1.05,letterSpacing:"-0.04em",color:"#0f172a"}}>
                    Metabolic<span style={{color:"#0891b2"}}>Dx</span>
                  </h1>
                  <p className="text-sm text-slate-500 mt-2 font-light leading-relaxed">Analysis tool for laboratory data used for the diagnosis of inborn errors of metabolism — with insights in the various inborn errors of metabolism</p>
                </div>
              </div>

              {/* Action cards */}
              <div className="grid grid-cols-2 gap-3">
                <button onClick={()=>{setEditCase(null);setScreen("editor");}}
                  className="flex flex-col items-start gap-2 rounded-2xl px-5 py-5 text-left group transition-all hover:scale-[1.02] hover:shadow-lg"
                  style={{background:"white",border:"1px solid #e2e8f0",boxShadow:"0 1px 4px rgba(0,0,0,0.06)"}}>
                  <span className="text-2xl">＋</span>
                  <span className="font-bold text-slate-800 text-sm">New case</span>
                  <span className="text-xs text-slate-400 leading-relaxed">Enter lab values and run analysis</span>
                </button>
                <button onClick={()=>setScreen("list")}
                  className="flex flex-col items-start gap-2 rounded-2xl px-5 py-5 text-left group transition-all hover:scale-[1.02] hover:shadow-lg"
                  style={{background:"white",border:"1px solid #e2e8f0",boxShadow:"0 1px 4px rgba(0,0,0,0.06)"}}>
                  <span className="text-2xl">📁</span>
                  <span className="font-bold text-slate-800 text-sm">Cases</span>
                  <span className="text-xs text-slate-400 leading-relaxed">{listLoading?"Loading…":`${cases.length} saved case${cases.length!==1?"s":""}`}</span>
                </button>
                <button onClick={()=>setScreen("disorders")}
                  className="flex flex-col items-start gap-2 rounded-2xl px-5 py-5 text-left group transition-all hover:scale-[1.02] hover:shadow-lg"
                  style={{background:"white",border:"1px solid #e2e8f0",boxShadow:"0 1px 4px rgba(0,0,0,0.06)"}}>
                  <span className="text-2xl">🔬</span>
                  <span className="font-bold text-slate-800 text-sm">Metabolic disorders</span>
                  <span className="text-xs text-slate-400 leading-relaxed">{DISORDERS.length} disorders — mechanisms, markers &amp; management</span>
                </button>
                <button onClick={()=>setScreen("model")}
                  className="flex flex-col items-start gap-2 rounded-2xl px-5 py-5 text-left group transition-all hover:scale-[1.02] hover:shadow-lg"
                  style={{background:"white",border:"1px solid #e2e8f0",boxShadow:"0 1px 4px rgba(0,0,0,0.06)"}}>
                  <span className="text-2xl">🧠</span>
                  <span className="font-bold text-slate-800 text-sm">Model</span>
                  <span className="text-xs text-slate-400 leading-relaxed">{confirmedCount>0?`${confirmedCount} confirmed case${confirmedCount!==1?"s":""} in training set`:"No training data yet"}</span>
                </button>
              </div>

              <p className="text-[11px] text-slate-300 border border-slate-200 rounded-xl px-4 py-2.5 bg-white/50">
                PROTOTYPE · DECISION SUPPORT, NOT A DIAGNOSTIC DEVICE · Results require expert biochemical genetics interpretation · Knowledge base v{KB_VERSION} ({KB_DATE}) · build {KB_HASH}
              </p>
              <details className="text-left text-[11px] text-slate-500 border border-slate-200 rounded-xl px-4 py-2.5 bg-white/50">
                <summary className="cursor-pointer select-none font-semibold text-slate-600">Where case data goes</summary>
                <ul className="mt-2 space-y-1 list-disc list-outside ml-4 leading-relaxed">
                  <li><span className="font-semibold">Saved cases</span> are stored in this team&apos;s Supabase database (hosted on AWS in the United States). Every signed-in team member sees every case. Deleted cases are kept and restorable, and every change is recorded.</li>
                  <li><span className="font-semibold">AI extraction</span> sends a dropped report image or spreadsheet to Anthropic&apos;s API to read the numbers. Crop out identifiers first: the service is instructed to ignore them, but it still receives the image.</li>
                  <li><span className="font-semibold">AI narrative</span> sends age, sex, panel values, modifiers and the ranked differential only. The case label, date of birth, clinical notes and reviewer are never sent.</li>
                  <li>No analytics or tracking scripts are loaded. Fonts are fetched from Google Fonts.</li>
                </ul>
              </details>
            </div>
          </div>
        )}
        {screen==="list"&&<div className="h-full overflow-y-auto"><CaseList cases={cases} loading={listLoading} onOpen={openCase} onNew={()=>{setEditCase(null);setScreen("editor");}} onDelete={removeCaseById} onRefresh={reload} deletedCases={deletedCases} onRestore={restoreCaseById}/></div>}
        {screen==="model"&&<div className="h-full overflow-y-auto"><ModelView learnedWeights={learnedWeights} trainingExamples={trainingExamples}/></div>}
        {screen==="validation"&&<div className="h-full overflow-y-auto"><ValidationView/></div>}
        {screen==="disorders"&&<div className="h-full overflow-hidden"><DisordersScreen onBack={()=>setScreen("home")}/></div>}
        {screen==="editor"&&<div className="h-full flex flex-col overflow-hidden"><CaseEditor init={editCase} learnedWeights={learnedWeights} allCases={cases} onSave={async()=>{await reload();setScreen("list");}} onBack={()=>setScreen("list")}/></div>}
      </div>
    </div>
  );
}

// Named exports for the render smoke tests (src/__tests__/render.test.jsx).
export { AppShell, ResultCard, ReportTab, CaseEditor, CaseList, DisordersScreen, ValueCell, ModelView, TrendsTab };
