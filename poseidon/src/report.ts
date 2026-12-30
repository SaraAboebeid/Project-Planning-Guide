/* Renovation report: what the wizard saves (a snapshot, so a saved report
   never changes when the data does), and one HTML renderer used for the
   on-screen view, the Reports folder and printing. */
import { t, locale } from "./i18n";

export interface ReportRankRow {
  rank: number; address: string; area: string | null; year: number | null; eclass: string | null;
  P: number; E: number; F: number | null; C: number; confidence: number; why: string;
  parts: Record<string, string>;   // component → needed / consider / ok / unknown
  heating: number | null;          // EPSM RC kWh/m²·yr
  flagged: boolean;
}

export interface ReportMeasureRow {
  address: string;
  /** uAfter null = not an envelope part (the heating system). */
  parts: { component: string; measure: string; uBefore: number | null; uAfter: number | null; areaM2: number; cost: number }[];
  heatBeforeMWh: number; heatAfterMWh: number; savingMWh: number; savingPct: number;
  cost: number; annualSavingSEK: number; paybackYr: number | null;
  // Life-cycle figures (reports saved before these existed lack them)
  heating?: string;            // heating system after renovation
  embodiedT?: number;          // embodied carbon of the measures incl. replacements, t CO2e
  opCo2BeforeT?: number; opCo2AfterT?: number;   // operational carbon per year, t CO2e
  lccSavingSEK?: number;       // life-cycle cost of doing nothing − of this package
  petBefore?: number; petAfter?: number; cutPct?: number; meetsGoal?: boolean;
}

/** One material of the planned measures (2026-12-17, user: "quantities of materials needed").
 *  A layer of added insulation, a window type, or a complete part priced per m² (no layers known). */
export interface ReportMaterial {
  part: string; name: string; kind: "layer" | "window" | "part";
  thicknessMm: number | null;   // layer thickness
  areaM2: number;               // area it covers (for a window: window area)
  volumeM3: number | null;      // layer: area × thickness
  pieces: number | null;        // windows: number at the module size priced
  cost: number; co2Kg: number | null;
  buildings: string[];          // addresses it is used on
}

export interface ReportDecisionRow {
  label: string; invest: number; carbonT: number; meet: number; n: number;
  benefits: number[]; maxRegret: number; hurwicz: number; range: number; isBaseline?: boolean;
}

export interface ReportContent {
  createdAt: string;
  /** The project it was made in (2026-12-30). */
  project?: string;
  scope: { description: string; buildings: number; atempM2: number };
  weights: { E: number; F: number; C: number; how: string };
  method: string[];
  ranking: ReportRankRow[];
  measures: ReportMeasureRow[];
  totals: { cost: number; savingMWh: number; heatBeforeMWh: number; annualSavingSEK: number;
    embodiedT?: number; lccSavingSEK?: number; opCo2BeforeT?: number; opCo2AfterT?: number; meetGoal?: number } | null;
  heatPriceSEK: number;
  elPriceSEK?: number;
  studyPeriodYr?: number;
  climate?: { goal: string; basis: string; source: string; cutPct: number; stockPet: number | null; stockTarget: number | null; stockN: number };
  decision?: { scenarios: string[]; rows: ReportDecisionRow[]; picks: { minimaxRegret: string | null; hurwicz: string | null; mostRobust: string | null }; alpha: number };
  assumptions?: string[];
  staged?: {
    startYear: number; years: number; budget: number; carbonPriceSekT: number; costGrowthPct: number; maxBuildingsPerYear: number | null;
    planCost: number; fittedCost: number; measures: number; fitted: number; unscheduled: string[];
    milestones?: (string | { text: string; met: boolean })[]; done?: string[]; robustness?: string;
    /** A scenario timed by the same optimiser, for comparison (2026-12-16). */
    scenario?: { name: string; plan: ReportStageSum; scen: ReportStageSum; unscheduled: string[] };   // milestone string = reports saved before 2026-12-15
    rows: { year: number; spend: number; cum: number; budgetCum: number; done: string; bill: number; co2T: number; meet: number; n: number; final?: boolean }[];
  };
  /** Materials needed for the plan's measures, per building and in total (2026-12-17). */
  materials?: { total: ReportMaterial[]; byBuilding: { address: string; items: ReportMaterial[] }[] };
  /** Temporary housing for tenants while their building is renovated, typed in by Poseidon (2026-12-17). */
  tempHousing?: { rentPerMonth: number; movingPerHousehold: number; total: number; rows: { address: string; households: number; months: number; cost: number }[] };
  /** Solar panels on the roofs (2026-12-30): PVGIS production, own use, cost and saving per building. */
  solar?: { waiting: number; rows: { address: string; roofPct: number; areaM2: number; kwp: number; productionKwh: number; selfShare: number;
    investSek: number; saveSekYr: number; lccBenefitSek: number; paybackYr: number | null; co2AvoidKgYr: number }[] };
  /** Scenarios that still differ from the plan (2026-12-15): shown for comparison, the plan is what counts. */
  scenarios?: ReportScenario[];
  notes: string[];
}

export interface ReportStageSum { buildings: number; measures: number; fitted: number; cost: number; fittedCost: number; cutPct: number; milestonesMet: number; milestones: number }
export interface ReportScenarioTotals { cost: number; annualSavingSEK: number; lccSavingSEK: number; cutPct: number; meetGoal: number; n: number }
export interface ReportScenario {
  name: string;
  mergedAt: string | null;     // partly merged earlier: what is shown is what is left
  estimate: boolean;           // the energy model had not finished: quick estimate for the changed buildings
  plan: ReportScenarioTotals; scen: ReportScenarioTotals;
  buildings: { address: string; added: boolean; changes: { part: string; plan: string; scenario: string }[];
    planCost: number | null; scenCost: number; planCutPct: number | null; scenCutPct: number | null; planMeets: boolean | null; scenMeets: boolean | null }[];
}

export interface SavedReport { id: string; title: string; created_at: string; content: ReportContent }

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const num = (v: number | null | undefined, d = 0) =>
  v == null || !Number.isFinite(v) ? "–" : new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
const sek = (v: number) => (Math.abs(v) >= 1e6 ? `${num(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${num(v / 1e3)} kSEK` : `${num(v)} SEK`);
/** Part verdicts as in the wizard: plain text on a grey box; bold = needed, normal = consider, grey = OK, grey italic = no data. */
const LEVEL_STYLE: Record<string, string> = { needed: "font-weight:bold", consider: "", ok: "color:#707070", unknown: "color:#909090;font-style:italic" };

/** A complete, self-contained HTML document (for an iframe or a print window). */
export function reportHtml(title: string, c: ReportContent): string {
  const date = new Date(c.createdAt).toLocaleString(locale());
  const parts = (p: Record<string, string>) => Object.entries(p).map(([k, v]) =>
    `<span class="chip" style="${LEVEL_STYLE[v] ?? LEVEL_STYLE.unknown}" title="${esc(t(v))}">${esc(t(k))}</span>`).join(" ");
  const rank = c.ranking.map((r) => `<tr${r.flagged ? ' class="flag"' : ""}>
      <td class="n">${r.rank}</td><td>${r.flagged ? "⚑ " : ""}${esc(r.address)}</td><td>${esc(r.area ?? "–")}</td>
      <td class="n">${r.year ?? "–"}</td><td>${esc(r.eclass ?? "–")}</td><td class="n">${num(r.heating, 1)}</td>
      <td class="n"><b>${num(r.P)}</b></td><td class="n">${num(r.E)}</td><td class="n">${r.F == null ? "–" : num(r.F)}</td>
      <td class="n">${num(r.C)}</td><td class="n">${num(r.confidence * 100)} %</td>
      <td>${parts(r.parts)}</td><td class="why">${esc(r.why)}</td></tr>`).join("");
  const lcaCols = c.measures.some((m) => m.lccSavingSEK != null);
  const meas = c.measures.map((m) => `<tr>
      <td>${esc(m.address)}</td>
      <td>${m.parts.map((p) => p.uAfter == null
        ? `${esc(t(p.component))}: ${esc(t(p.measure))} <span class="muted">(${sek(p.cost)})</span>`
        : `${esc(t(p.component))}: ${esc(p.measure)} <span class="muted">(U ${p.uBefore == null ? "?" : num(p.uBefore, 2)} → ${num(p.uAfter, 2)}, ${num(p.areaM2)} m², ${sek(p.cost)})</span>`).join("<br>")}</td>
      <td class="n">${num(m.heatBeforeMWh, 1)}</td><td class="n">${num(m.heatAfterMWh, 1)}</td>
      <td class="n"><b>${num(m.savingMWh, 1)}</b> (${num(m.savingPct)} %)</td>
      <td class="n">${sek(m.cost)}</td><td class="n">${sek(m.annualSavingSEK)}</td>
      <td class="n">${m.paybackYr == null ? "–" : num(m.paybackYr)}</td>
      ${lcaCols ? `<td class="n">${m.lccSavingSEK == null ? "–" : sek(m.lccSavingSEK)}</td><td class="n">${num(m.embodiedT, 1)}</td>
      <td class="n">${num(m.opCo2BeforeT, 1)} → ${num(m.opCo2AfterT, 1)}</td>
      <td class="n">${num(m.petBefore)} → <b style="color:${m.meetsGoal ? "#1b7a3a" : "#a00000"}">${num(m.petAfter)} (−${num(Math.max(0, m.cutPct ?? 0))} %)</b></td>` : ""}</tr>`).join("");
  const pass = (ok: boolean | null, s: string) => ok == null ? s : `<span style="color:${ok ? "#1b7a3a" : "#a00000"}">${s}</span>`;
  const signed = (v: number, f: (x: number) => string) => (v > 0 ? "+" : v < 0 ? "−" : "±") + f(Math.abs(v));
  const scenarios = c.scenarios?.length ? `<h2>${esc(t("Branches not merged into Main"))} (${c.scenarios.length})</h2>
<div class="muted">${esc(t("Alternatives made in the Measures step. Everything else in this report (climate goal, price scenarios, staged plan) uses Main; the branches are shown so they can be compared with it."))}</div>
${c.scenarios.map((s) => {
    const row = (label: string, x: ReportScenarioTotals, cls = "") => `<tr${cls}><td>${label}</td><td class="n">${x.n}</td><td class="n">${sek(x.cost)}</td><td class="n">${sek(x.annualSavingSEK)}</td>
      <td class="n">${sek(x.lccSavingSEK)}</td><td class="n">−${num(Math.max(0, x.cutPct), 1)} %</td><td class="n">${x.meetGoal} / ${x.n}</td></tr>`;
    const d = { cost: s.scen.cost - s.plan.cost, bill: s.scen.annualSavingSEK - s.plan.annualSavingSEK, lcc: s.scen.lccSavingSEK - s.plan.lccSavingSEK,
      cut: s.scen.cutPct - s.plan.cutPct, meet: s.scen.meetGoal - s.plan.meetGoal };
    const bld = s.buildings.map((b) => `<tr><td>${esc(b.address)}${b.added ? ` <span class="muted">(${esc(t("added in the branch"))})</span>` : ""}</td>
      <td>${b.changes.map((ch) => `${esc(t(ch.part))}: ${esc(ch.plan)}`).join("<br>") || "–"}</td>
      <td>${b.changes.map((ch) => `${esc(t(ch.part))}: <b>${esc(ch.scenario)}</b>`).join("<br>") || "–"}</td>
      <td class="n">${b.planCost == null ? "–" : sek(b.planCost)} → ${sek(b.scenCost)}</td>
      <td class="n">${b.planCutPct == null ? "–" : pass(b.planMeets, `−${num(Math.max(0, b.planCutPct))} %`)} → ${b.scenCutPct == null ? "–" : pass(b.scenMeets, `−${num(Math.max(0, b.scenCutPct))} %`)}</td></tr>`).join("");
    return `<h3 style="font-size:13px;margin:12px 0 4px">${esc(t("Branch"))} "${esc(s.name)}"${s.mergedAt ? ` <span class="muted">(${esc(t("partly merged {d}; what is left", { d: new Date(s.mergedAt).toLocaleDateString(locale()) }))})</span>` : ""}</h3>
<table><thead><tr><th></th><th>${esc(t("Buildings"))}</th><th>${esc(t("Investment"))}</th><th>${esc(t("Saving per year"))}</th><th>${esc(t("Life-cycle saving ({n} yr)", { n: c.studyPeriodYr ?? 50 }))}</th><th>${esc(t("Primary energy cut"))}</th><th>${esc(t("Meet the climate goal"))}</th></tr></thead>
<tbody>${row(esc(t("Main")), s.plan)}${row(esc(s.name), s.scen)}
<tr class="totals"><td>${esc(t("Difference"))}</td><td class="n"></td><td class="n">${signed(d.cost, sek)}</td><td class="n">${signed(d.bill, sek)}</td><td class="n">${signed(d.lcc, sek)}</td>
<td class="n">${signed(d.cut, (x) => num(x, 1))} ${esc(t("points"))}</td><td class="n">${signed(d.meet, (x) => num(x))}</td></tr></tbody></table>
<table style="margin-top:4px"><thead><tr><th>${esc(t("Building"))}</th><th>${esc(t("Main"))}</th><th>${esc(t("Branch"))}</th><th>${esc(t("Investment"))}</th><th>${esc(t("Primary energy cut"))}</th></tr></thead>
<tbody>${bld}</tbody></table>
${s.estimate ? `<div class="muted">${esc(t("The energy model had not finished for the changed buildings; their figures are the quick estimate."))}</div>` : ""}`;
  }).join("")}` : "";
  const mat = c.materials;
  const matRow = (m: ReportMaterial, withB: boolean) => `<tr><td>${esc(t(m.part))}</td><td>${esc(m.name)}${m.kind === "part" ? ` <span class="muted">(${esc(t("complete part, no layers"))})</span>` : ""}</td>
      <td class="n">${m.thicknessMm == null ? "–" : `${num(m.thicknessMm)} mm`}</td><td class="n">${num(m.areaM2)} m²</td>
      <td class="n">${m.volumeM3 == null ? "–" : `${num(m.volumeM3, 1)} m³`}</td><td class="n">${m.pieces == null ? "–" : `≈ ${num(m.pieces)}`}</td>
      <td class="n">${sek(m.cost)}</td><td class="n">${m.co2Kg == null ? "–" : num(m.co2Kg / 1000, 1)}</td>${withB ? `<td class="n">${m.buildings.length}</td>` : ""}</tr>`;
  const matHead = (withB: boolean) => `<thead><tr><th>${esc(t("Part"))}</th><th>${esc(t("Material"))}</th><th>${esc(t("Thickness"))}</th><th>${esc(t("Area"))}</th><th>${esc(t("Volume"))}</th>
      <th>${esc(t("Windows (pieces)"))}</th><th>${esc(t("Cost"))}</th><th>${esc(t("Embodied carbon (t CO₂e)"))}</th>${withB ? `<th>${esc(t("Buildings"))}</th>` : ""}</tr></thead>`;
  const materials = mat?.total.length ? `<h2>${esc(t("Materials needed"))}</h2>
<div class="muted">${esc(t("Quantities for the planned measures, from the energy model's wall, roof, ground-floor and window areas. Volume = area × thickness. Windows: number at the module size priced. Cost includes Wikells' overheads; carbon A1–A3."))}</div>
<h3 style="font-size:13px;margin:8px 0 4px">${esc(t("All buildings together"))}</h3>
<table>${matHead(true)}<tbody>${mat.total.map((m) => matRow(m, true)).join("")}
<tr class="totals"><td colspan="6">${esc(t("Total"))}</td><td class="n">${sek(mat.total.reduce((a, m) => a + m.cost, 0))}</td><td class="n">${num(mat.total.reduce((a, m) => a + (m.co2Kg ?? 0), 0) / 1000, 1)}</td><td></td></tr></tbody></table>
<h3 style="font-size:13px;margin:10px 0 4px">${esc(t("Per building"))}</h3>
<table>${matHead(false)}<tbody>${mat.byBuilding.map((b) => `<tr class="totals"><td colspan="8">${esc(b.address)}</td></tr>${b.items.map((m) => matRow(m, false)).join("")}`).join("")}</tbody></table>` : "";
  const dec = c.decision;
  const decision = dec ? `<h2>${esc(t("Which alternative holds up if energy prices change?"))}</h2>
<div class="muted">${esc(t("Net benefit over {n} years (energy bills saved minus investment, replacements and upkeep, present value) in each price and climate future. Regret = how much worse than the best option for that future. Minimax regret picks the option whose worst regret is smallest.", { n: c.studyPeriodYr ?? 50 }))}</div>
<table><thead><tr><th>${esc(t("Branch"))}</th><th>${esc(t("Investment"))}</th><th>${esc(t("Life-cycle carbon (t CO₂e)"))}</th><th>${esc(t("Meets climate goal"))}</th>
${dec.scenarios.map((s) => `<th>${esc(t(s))}</th>`).join("")}<th>${esc(t("Max regret"))}</th><th>Hurwicz (α ${num(dec.alpha, 1)})</th></tr></thead>
<tbody>${dec.rows.map((r) => `<tr${dec.picks.minimaxRegret === r.label ? ' class="flag"' : ""}><td>${dec.picks.minimaxRegret === r.label ? "★ " : ""}${esc(t(r.label))}</td>
<td class="n">${sek(r.invest)}</td><td class="n">${num(r.carbonT)}</td><td class="n">${r.meet} / ${r.n}</td>
${r.benefits.map((b) => `<td class="n">${sek(b)}</td>`).join("")}<td class="n">${r.isBaseline ? "–" : sek(r.maxRegret)}</td><td class="n">${r.isBaseline ? "–" : sek(r.hurwicz)}</td></tr>`).join("")}</tbody></table>
<div>★ ${esc(t("Minimax regret"))}: <b>${esc(t(dec.picks.minimaxRegret ?? "–"))}</b> · ${esc(t("Hurwicz"))}: ${esc(t(dec.picks.hurwicz ?? "–"))} · ${esc(t("Smallest range"))}: ${esc(t(dec.picks.mostRobust ?? "–"))}</div>` : "";
  const cl = c.climate;
  const climate = cl ? `<h2>${esc(t(cl.goal))}</h2>
<div>${esc(t(cl.basis))} <span class="muted">(${esc(cl.source)})</span></div>
<div>${esc(t("Buildings in scope today ({n}): average primary energy (weighted by heated floor area) {pet} kWh/m²; the goal means about {target} kWh/m² on average.", { pet: num(cl.stockPet), target: num(cl.stockTarget), n: cl.stockN }))}</div>
${c.totals?.meetGoal != null ? `<div>${esc(t("With the planned measures: {ok} of {n} buildings cut their primary energy by at least {c} %.", { ok: c.totals.meetGoal, n: c.measures.length, c: cl.cutPct }))}</div>` : ""}` : "";
  return `<!doctype html><html lang="${locale().slice(0, 2)}"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font: 12px/1.45 Tahoma, "Segoe UI", Arial, sans-serif; color: #000; margin: 18px 22px; background: #fff; }
  h1 { font-size: 20px; margin: 0 0 2px; color: #00505a; } h2 { font-size: 14px; margin: 18px 0 6px; color: #00505a; border-bottom: 2px solid #00505a; }
  .meta { color: #444; margin-bottom: 10px; } .muted { color: #666; }
  table { border-collapse: collapse; width: 100%; } th, td { border: 1px solid #c8c8c8; padding: 3px 5px; vertical-align: top; text-align: left; }
  th { background: #e6eeef; font-weight: bold; } td.n { text-align: right; white-space: nowrap; } td.why { font-size: 11px; min-width: 220px; }
  tr.flag td { background: #fff6c8; } .chip { display: inline-block; color: #000; background: #c0c0c0; border: 1px solid; border-color: #fff #808080 #808080 #fff; font-size: 10px; padding: 0 3px; margin: 1px 0; }
  ul { margin: 4px 0 0 18px; padding: 0; } .totals td { font-weight: bold; background: #f2f2f2; }
  .logo { float: right; height: 46px; }
  @media print { body { margin: 10mm; } h2 { break-after: avoid; } tr { break-inside: avoid; } @page { size: A4 landscape; margin: 10mm; } }
</style></head><body>
<img class="logo" src="${esc(location.origin)}/logo-full.png" alt="Poseidon">
<h1>${esc(title)}</h1>
<div class="meta">${c.project ? `${esc(t("Project"))}: ${esc(c.project)} · ` : ""}${esc(t("Created"))} ${esc(date)} · ${esc(c.scope.description)} · ${c.scope.buildings} ${esc(t("buildings"))} · ${num(c.scope.atempM2)} m² Atemp</div>
<h2>${esc(t("How the buildings were ranked"))}</h2>
<div>${esc(t("Weights"))}: ${esc(t("Energy"))} ${num(c.weights.E * 100)} % · ${esc(t("Façade condition"))} ${num(c.weights.F * 100)} % · ${esc(t("Building characteristics"))} ${num(c.weights.C * 100)} % <span class="muted">(${esc(c.weights.how)})</span></div>
<ul>${c.method.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
<h2>${esc(t("Ranking"))} (${c.ranking.length})</h2>
<table><thead><tr><th>#</th><th>${esc(t("Address"))}</th><th>${esc(t("Area"))}</th><th>${esc(t("Year"))}</th><th>${esc(t("Energy class"))}</th>
<th>${esc(t("RC heating (kWh/m²·yr)"))}</th><th>${esc(t("Priority"))}</th><th>${esc(t("Energy"))}</th><th>${esc(t("Façade"))}</th><th>${esc(t("Building"))}</th><th>${esc(t("Data quality"))}</th><th>${esc(t("Parts"))}</th><th>${esc(t("Why"))}</th></tr></thead>
<tbody>${rank}</tbody></table>
<div class="muted">${esc(t("Parts"))}: <b>${esc(t("bold"))}</b> = ${esc(t("renovation needed"))} · ${esc(t("normal"))} = ${esc(t("worth considering"))} · <span style="color:#707070">${esc(t("grey"))}</span> = ${esc(t("OK"))} · <i style="color:#909090">${esc(t("grey italic"))}</i> = ${esc(t("no data"))}</div>
${c.measures.length ? `<h2>${esc(t("Recommended measures"))} (${c.measures.length})</h2>
<table><thead><tr><th>${esc(t("Building"))}</th><th>${esc(t("Measures"))}</th><th>${esc(t("Heating before (MWh/yr)"))}</th><th>${esc(t("Heating after (MWh/yr)"))}</th>
<th>${esc(t("Saving (MWh/yr)"))}</th><th>${esc(t("Cost"))}</th><th>${esc(t("Saving per year"))}</th><th>${esc(t("Payback (years)"))}</th>
${lcaCols ? `<th>${esc(t("Life-cycle saving ({n} yr)", { n: c.studyPeriodYr ?? 50 }))}</th><th>${esc(t("Embodied carbon (t CO₂e)"))}</th><th>${esc(t("Operational CO₂ (t/yr)"))}</th><th>${esc(t("Primary energy (kWh/m²)"))}</th>` : ""}</tr></thead>
<tbody>${meas}${c.totals ? `<tr class="totals"><td colspan="2">${esc(t("Total"))}</td><td class="n">${num(c.totals.heatBeforeMWh, 1)}</td><td class="n"></td>
<td class="n">${num(c.totals.savingMWh, 1)}</td><td class="n">${sek(c.totals.cost)}</td><td class="n">${sek(c.totals.annualSavingSEK)}</td>
<td class="n">${c.totals.annualSavingSEK > 0 ? num(c.totals.cost / c.totals.annualSavingSEK) : "–"}</td>
${lcaCols ? `<td class="n">${c.totals.lccSavingSEK == null ? "–" : sek(c.totals.lccSavingSEK)}</td><td class="n">${num(c.totals.embodiedT, 1)}</td>
<td class="n">${num(c.totals.opCo2BeforeT, 1)} → ${num(c.totals.opCo2AfterT, 1)}</td><td class="n">${c.totals.meetGoal ?? "–"}</td>` : ""}</tr>` : ""}</tbody></table>
<div class="muted">${esc(t("Heat price used:"))} ${num(c.heatPriceSEK, 2)} SEK/kWh${c.elPriceSEK != null ? ` · ${esc(t("Electricity"))} ${num(c.elPriceSEK, 2)} SEK/kWh` : ""}</div>` : ""}
${materials}
${c.tempHousing ? `<h2>${esc(t("Temporary housing"))}</h2>
<div class="muted">${esc(t("Households moved out while their building is renovated. Cost = households × (months × {rent} SEK rent + {move} SEK moving). Included in the investment, the life-cycle saving and the staged plan above.", { rent: num(c.tempHousing.rentPerMonth), move: num(c.tempHousing.movingPerHousehold) }))}</div>
<table><thead><tr><th>${esc(t("Building"))}</th><th>${esc(t("Households moved"))}</th><th>${esc(t("Months"))}</th><th>${esc(t("Cost"))}</th></tr></thead>
<tbody>${c.tempHousing.rows.map((r) => `<tr><td>${esc(r.address)}</td><td class="n">${num(r.households)}</td><td class="n">${num(r.months)}</td><td class="n">${sek(r.cost)}</td></tr>`).join("")}
<tr class="totals"><td>${esc(t("Total"))}</td><td class="n">${num(c.tempHousing.rows.reduce((a, r) => a + r.households, 0))}</td><td></td><td class="n">${sek(c.tempHousing.total)}</td></tr></tbody></table>` : ""}
${c.solar && (c.solar.rows.length || c.solar.waiting) ? `<h2>${esc(t("Solar panels"))}</h2>
<div class="muted">${esc(t("Production from PVGIS (European Commission), averaged over 2019–2023. Used in the building = the hour-by-hour overlap with its own electricity use; the rest is sold. Included in the investment, the yearly saving, the life-cycle saving and the staged plan above. Not counted in the climate goal, which is about heating and hot water. Embodied carbon of the panels: not available."))}</div>
${c.solar.waiting ? `<div style="color:#a00000">${esc(t("{n} buildings have solar panels but PVGIS has not answered yet: their production and cost are missing above.", { n: c.solar.waiting }))}</div>` : ""}
${c.solar.rows.length ? `<table><thead><tr><th>${esc(t("Building"))}</th><th>${esc(t("Roof covered"))}</th><th>${esc(t("Size"))}</th><th>${esc(t("Production a year"))}</th><th>${esc(t("Used in the building"))}</th><th>${esc(t("Investment"))}</th><th>${esc(t("Saving, first year"))}</th><th>${esc(t("Life-cycle result"))}</th><th>${esc(t("Payback"))}</th><th>${esc(t("CO₂ avoided a year"))}</th></tr></thead>
<tbody>${c.solar.rows.map((r) => `<tr><td>${esc(r.address)}</td><td class="n">${num(r.roofPct)} % (${num(r.areaM2)} m²)</td><td class="n">${num(r.kwp, 1)} kWp</td><td class="n">${num(r.productionKwh / 1000, 1)} MWh</td><td class="n">${num(r.selfShare * 100)} %</td><td class="n">${sek(r.investSek)}</td><td class="n">${sek(r.saveSekYr)}</td><td class="n">${sek(r.lccBenefitSek)}</td><td class="n">${r.paybackYr != null ? `${num(r.paybackYr, 1)} ${esc(t("years"))}` : "–"}</td><td class="n">${num(r.co2AvoidKgYr / 1000, 1)} t</td></tr>`).join("")}
<tr class="totals"><td>${esc(t("Total"))}</td><td class="n">${num(c.solar.rows.reduce((a, r) => a + r.areaM2, 0))} m²</td><td class="n">${num(c.solar.rows.reduce((a, r) => a + r.kwp, 0), 1)} kWp</td><td class="n">${num(c.solar.rows.reduce((a, r) => a + r.productionKwh, 0) / 1000, 1)} MWh</td><td></td><td class="n">${sek(c.solar.rows.reduce((a, r) => a + r.investSek, 0))}</td><td class="n">${sek(c.solar.rows.reduce((a, r) => a + r.saveSekYr, 0))}</td><td class="n">${sek(c.solar.rows.reduce((a, r) => a + r.lccBenefitSek, 0))}</td><td></td><td class="n">${num(c.solar.rows.reduce((a, r) => a + r.co2AvoidKgYr, 0) / 1000, 1)} t</td></tr></tbody></table>` : ""}` : ""}
${scenarios}
${climate}
${decision}
${c.staged ? `<h2>${esc(t("Staged plan"))} ${c.staged.startYear}–${c.staged.startYear + c.staged.years - 1}</h2>
<div>${esc(t("Budget"))} ${sek(c.staged.budget)} ${esc(t("over"))} ${c.staged.years} ${esc(t("years"))} · ${esc(t("CO₂ price (SEK/t)"))} ${num(c.staged.carbonPriceSekT)} · ${esc(t("Cost growth (%/yr)"))} ${num(c.staged.costGrowthPct, 1)}${c.staged.maxBuildingsPerYear ? ` · ${esc(t("Max buildings per year"))} ${c.staged.maxBuildingsPerYear}` : ""}</div>
<div>${esc(t("Fits in the budget"))}: <b>${c.staged.fitted} / ${c.staged.measures}</b> ${esc(t("measures"))} (${sek(c.staged.fittedCost)} ${esc(t("of"))} ${sek(c.staged.planCost)})</div>
${c.staged.unscheduled.length ? `<div style="color:#a00000">${esc(t("Does not fit"))}: ${esc(c.staged.unscheduled.join(" · "))}</div>` : ""}
${c.staged.milestones?.length ? `<ul>${c.staged.milestones.map((m) => typeof m === "string" ? `<li>${esc(m)}</li>` : `<li style="color:${m.met ? "#1b7a3a" : "#a00000"}">${esc(m.text)}</li>`).join("")}</ul>` : ""}
${c.staged.done?.length ? `<div>${esc(t("Already done (kept fixed)"))}: ${esc(c.staged.done.join(" · "))}</div>` : ""}
${c.staged.robustness ? `<div>${esc(c.staged.robustness)}</div>` : ""}
${c.staged.scenario ? (() => {
    const s = c.staged!.scenario!, end = c.staged!.startYear + c.staged!.years;
    const r = (label: string, x: ReportStageSum, cls = "") => `<tr${cls}><td>${label}</td><td class="n">${x.buildings}</td><td class="n">${x.measures}</td><td class="n">${sek(x.cost)}</td>
      <td class="n">${pass(x.fitted >= x.measures, `${x.fitted} / ${x.measures}`)} (${sek(x.fittedCost)})</td><td class="n">−${num(x.cutPct, 1)} %</td>
      <td class="n">${x.milestones ? pass(x.milestonesMet >= x.milestones, `${x.milestonesMet} / ${x.milestones}`) : "–"}</td></tr>`;
    return `<div style="margin-top:6px"><b>${esc(t("Compared with branch"))} "${esc(s.name)}"</b> <span class="muted">(${esc(t("same optimiser, budget, years and milestones; not merged into Main"))})</span></div>
<table><thead><tr><th></th><th>${esc(t("Buildings"))}</th><th>${esc(t("Measures"))}</th><th>${esc(t("Investment"))}</th><th>${esc(t("Fits in the budget"))}</th><th>${esc(t("Primary energy cut by {y}", { y: end }))}</th><th>${esc(t("Milestones met"))}</th></tr></thead>
<tbody>${r(esc(t("Main")), s.plan)}${r(esc(s.name), s.scen, ' class="totals"')}</tbody></table>
${s.unscheduled.length ? `<div style="color:#a00000">${esc(t("Does not fit in the branch:"))} ${esc(s.unscheduled.join(" · "))}</div>` : ""}`;
  })() : ""}
<table><thead><tr><th>${esc(t("Year"))}</th><th>${esc(t("Spend"))}</th><th>${esc(t("Spent so far / budget released"))}</th><th>${esc(t("Measures done this year"))}</th>
<th>${esc(t("Energy bills per year"))}</th><th>${esc(t("CO₂ per year (t)"))}</th><th>${esc(t("Buildings meeting the climate goal"))}</th></tr></thead>
<tbody>${c.staged.rows.map((r) => `<tr${r.final ? ' class="totals"' : ""}><td>${r.year}${r.final ? ` (${esc(t("after the plan"))})` : ""}</td><td class="n">${r.spend ? sek(r.spend) : "–"}</td>
<td class="n">${r.final ? "" : `${sek(r.cum)} / ${sek(r.budgetCum)}`}</td><td>${esc(r.done)}</td><td class="n">${sek(r.bill)}</td><td class="n">${num(r.co2T, 1)}</td><td class="n">${r.meet} / ${r.n}</td></tr>`).join("")}</tbody></table>` : ""}
${c.assumptions?.length ? `<h2>${esc(t("Assumptions"))}</h2><ul>${c.assumptions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
<h2>${esc(t("Notes and limitations"))}</h2>
<ul>${c.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
</body></html>`;
}

/** Open the report in its own browser window and bring up the print dialog. */
export function printReport(title: string, c: ReportContent) {
  const w = window.open("", "_blank", "width=1100,height=800");
  if (!w) return false;
  w.document.open();
  w.document.write(reportHtml(title, c));
  w.document.close();
  // Once, after the logo has loaded (or after a second if load never fires).
  let done = false;
  const go = () => { if (done) return; done = true; try { w.focus(); w.print(); } catch { /* window closed */ } };
  w.onload = go;
  setTimeout(go, 1200);
  return true;
}

export async function saveReport(title: string, content: ReportContent): Promise<SavedReport> {
  const r = await fetch("/api/poseidon/reports", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, content }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `save ${r.status}`);
  return r.json();
}
export async function listReports(): Promise<{ id: string; title: string; created_at: string; buildings: number; measures: number; project?: string | null }[]> {
  const r = await fetch("/api/poseidon/reports");
  if (!r.ok) throw new Error(`reports ${r.status}`);
  return r.json();
}
export async function getReport(id: string): Promise<SavedReport> {
  const r = await fetch(`/api/poseidon/reports/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(`report ${r.status}`);
  return r.json();
}
export async function deleteReport(id: string) {
  await fetch(`/api/poseidon/reports/${encodeURIComponent(id)}`, { method: "DELETE" });
}
