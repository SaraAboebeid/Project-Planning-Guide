/* Framtiden AB → Climate goal (2026-12-08): renovation options for any set of Poseidon's buildings,
   compared on energy and cost saved, carbon saved, investment, embodied carbon and payback.

   One building = one energy declaration (that is how Boverket and the goal count buildings).

   Today      the declaration's delivered energy by use and carrier. Its primary energy number is
              recalculated with today's rules (Boverket BBR 29: geographic factor on space heating,
              weighting factors district heating 0.7 / electricity 1.8) - this reproduces the declared
              figure of the declarations made under the 2020 rules, and gives the comparable figure
              for the ones made before 2019 (which state specific energy use).
   Envelope   wall, window, roof and ground-floor areas and today's U-values from the EPSM RC model
              of the building (tools/framtiden/build_portfolio_models.py); a building the planner
              has no outline for gets a typical envelope for its decade (flagged).
   Savings    heat-loss model H·degree-days, calibrated so "change nothing" gives the declared space
              heating: transmission ΣA·U and ventilation 0.35 l/s·m² are scaled by
              k = min(1, declared / modelled) (free heat and real behaviour absorbed in k, never
              scaled up). A measure saves k·ΔH·degree-days; heat recovery saves k·η·H_vent·degree-days
              and adds fan electricity (specific fan power 1.5 vs today's system). The saving comes off
              each heating carrier in proportion to its share (a heat pump's electricity ÷ its
              seasonal performance factor).
   Measures   walls, roof and ground floor = the renovation wizard's Wikells material-register
              build-ups sized to a U-value (renovation/layers.ts: rendered external insulation,
              loose-fill on the attic floor, boards under the ground floor); windows = Wikells
              Sektionsdata window units; ventilation with heat recovery = a cost per m² (provisional,
              editable). Embodied carbon A1-A3 (Boverket's climate database via the register).
              Replacements within the study period from IVL service lives (windows 40 years, heat-
              recovery units 25 years; insulation outlasts 50 years).
   Money      investment = materials + installation; yearly saving at today's prices; payback =
              investment ÷ yearly saving; net present value over the study period at the discount
              rate (replacements included).
   Every assumption is in Assumptions and can be changed on the page. */
import { CATALOGUE } from "../renovation/engine/catalogue";
import { fanKwh } from "../renovation/engine/analysis";
import { CARRIERS } from "../renovation/engine/planner/hvacSystems";
import { measureLifeYears, replacementsWithin } from "../renovation/engine/planner/serviceLifeSE";
import { DEFAULT_SYSTEM, RENO_SYSTEMS, figuresOf, sizeSystem, type LayerPart } from "../renovation/layers";
import type { LayerPrices, WkProducts } from "../newdev/layerPrices";

export interface Assumptions {
  years: number; rate: number;                     // study period, real discount rate
  priceDh: number; priceEl: number;                // SEK per delivered kWh
  co2Dh: number; co2El: number;                    // kg CO2e per delivered kWh
  goal: number;                                    // primary energy number, kWh/m² a year, per building
  fgeo: number; wDh: number; wEl: number;          // primary energy number rules
  degreeDays: number;
  ftxCostM2: number; ftxEff: number;               // heat-recovery ventilation: SEK per m² heated area, recovery
  hpSpf: number;                                   // seasonal performance of today's heat pumps
}
export const DEFAULTS: Assumptions = {
  years: 50, rate: 0.03,
  priceDh: CARRIERS.district_heating.tariffSek, priceEl: CARRIERS.electricity.tariffSek,
  co2Dh: CARRIERS.district_heating.carbonKgPerKwh, co2El: CARRIERS.electricity.carbonKgPerKwh,
  goal: 84, fgeo: 0.8, wDh: 0.7, wEl: 1.8, degreeDays: 3300,
  ftxCostM2: 1200, ftxEff: 0.75, hpSpf: 3,
};
/** Where each default comes from (shown beside the inputs). */
export const SOURCES: Record<keyof Assumptions, string> = {
  years: "The planner's study period for life-cycle figures.",
  rate: "Real discount rate, EU cost-optimal framework (Delegated Regulation 244/2012), as Boverket applies it.",
  priceDh: "Göteborg Energi district heating tariff 2024-25.",
  priceEl: "Electricity price area 3: spot + grid + energy tax + VAT, 2024-25.",
  co2Dh: "Göteborg Energi, environmental values 2025 (life cycle).",
  co2El: "Swedish electricity production mix (Energiföretagen / Naturvårdsverket); method-dependent.",
  goal: "Göteborg's environment and climate programme 2021-2030, as the city's housing companies apply it: at most 84 kWh/m² a year per building.",
  fgeo: "Boverket's geographic adjustment factor for Gothenburg (BBR 29). Checked: reproduces the declared figure of Poseidon's declarations made under the 2020 rules.",
  wDh: "Boverket's weighting factor for district heating (BBR 29).",
  wEl: "Boverket's weighting factor for electricity (BBR 29).",
  degreeDays: "Heating degree-days, Gothenburg (Eurostat), as the renovation wizard.",
  ftxCostM2: "Provisional: retrofitting balanced ventilation with heat recovery in an apartment building, incl. ducts and installation - replace with a quote. As the renovation wizard (Step 3).",
  ftxEff: "Typical temperature efficiency of a heat-recovery unit in a renovated apartment building.",
  hpSpf: "Seasonal performance of the heat pumps some buildings have today (exhaust-air, ground source).",
};

/* ── the building model ── */
type Part = "Walls" | "Windows" | "Roof" | "Floor";
const PARTS: Part[] = ["Walls", "Windows", "Roof", "Floor"];
const UKEY: Record<Part, "wall" | "win" | "roof" | "floor"> = { Walls: "wall", Windows: "win", Roof: "roof", Floor: "floor" };
const AKEY: Record<Part, "wall" | "window" | "roof" | "floor"> = { Walls: "wall", Windows: "window", Roof: "roof", Floor: "floor" };

export interface RawModel {
  id: number; designation: string; built: number | null; atemp: number | null;
  declared: { version: number; atemp: number; dh_heat: number | null; dh_dhw: number | null; dh_total: number; el_heat: number; el_dhw: number;
    heat_pump: boolean; fuel: number; prop_el: number; pet2020: number | null; vent: string | null } | null;
  model: { source: "rc" | "rc_part" | "typical"; area: Record<"wall" | "window" | "roof" | "floor", number>;
    u: Record<"wall" | "win" | "roof" | "floor", number | null>; rc_dhw: number | null; model_m2: number | null; rc_peak?: number | null } | null;
}

export interface Bm {
  id: number; designation: string; built: number | null; atemp: number; vent: string | null; source: string;
  // delivered kWh a year today
  dhHeat: number; dhDhw: number; elHeat: number; elDhw: number; fuel: number; propEl: number; heatPump: boolean;
  q0: number;                                  // useful space heat today
  area: Record<Part, number>; u0: Record<Part, number | null>;
  declaredPet: number | null;                  // as declared under the 2020 rules (check)
  peak0: number | null;                        // peak space-heating demand today, kW (EPSM RC at the coldest hour)
  dhwSplit: "declared" | "estimated";
}

export function toBm(r: RawModel, a: Assumptions): Bm | null {
  const d = r.declared, m = r.model;
  const atemp = d?.atemp || r.atemp || 0;
  if (!d || !m || atemp <= 0) return null;
  let dhHeat = d.dh_heat ?? 0, dhDhw = d.dh_dhw ?? 0, split: Bm["dhwSplit"] = "declared";
  if (d.dh_heat == null && d.dh_dhw == null && d.dh_total > 0) {
    // before 2019 district heating is one figure: hot water from the energy model (per m²), the rest is space heating
    const dhwM2 = m.rc_dhw && m.model_m2 ? m.rc_dhw / m.model_m2 : m.rc_dhw ? m.rc_dhw / atemp : 25;
    dhDhw = Math.max(0, Math.min(dhwM2 * atemp - d.el_dhw, d.dh_total * 0.45));
    dhHeat = d.dh_total - dhDhw;
    split = "estimated";
  }
  const q0 = dhHeat + d.el_heat * (d.heat_pump ? a.hpSpf : 1) + d.fuel * 0.85;
  return {
    id: r.id, designation: r.designation, built: r.built, atemp, vent: d.vent, source: m.source,
    dhHeat, dhDhw, elHeat: d.el_heat, elDhw: d.el_dhw, fuel: d.fuel, propEl: d.prop_el, heatPump: d.heat_pump, q0,
    area: Object.fromEntries(PARTS.map((p) => [p, m.area[AKEY[p]] ?? 0])) as Record<Part, number>,
    u0: Object.fromEntries(PARTS.map((p) => [p, m.u[UKEY[p]] ?? null])) as Record<Part, number | null>,
    declaredPet: d.version >= 2020 ? d.pet2020 : null, dhwSplit: split, peak0: m.rc_peak ?? null,
  };
}

/** Primary energy number (kWh/m² a year) with space heating scaled by `heatShare` and `extraEl` kWh of building electricity. */
export function pet(b: Bm, a: Assumptions, heatShare = 1, extraEl = 0): number {
  const heatDh = b.dhHeat * heatShare, heatEl = b.elHeat * heatShare, fuel = b.fuel * heatShare;
  return ((heatDh / a.fgeo + b.dhDhw) * a.wDh + (heatEl / a.fgeo + b.elDhw + b.propEl + extraEl) * a.wEl + (fuel / a.fgeo) * 0.6) / b.atemp;
}

/* ── measures ── */
export interface Kit { p: WkProducts | null; lp: LayerPrices | null }
export interface PartMeasure { part: Part; label: string; u: number; costM2: number; co2M2: number | null; life: number | null }

/** U-values the options aim each layered part at (the renovation wizard's levels). */
export const LEVELS: Record<LayerPart, number[]> = { Walls: [0.3, 0.22, 0.17, 0.13], Roof: [0.15, 0.11, 0.08], Floor: [0.25, 0.18] };
export const PASSIVE_U: Record<Part, number> = { Walls: 0.15, Roof: 0.12, Floor: 0.15, Windows: 0.85 };

/** Windows: the cheapest Sektionsdata unit at each performance step. */
export function windowChoices(): PartMeasure[] {
  const ws = CATALOGUE.filter((m) => m.component === "Windows");
  const out: PartMeasure[] = [];
  for (const lim of [1.2, 1.0, 0.85]) {
    const w = ws.filter((m) => m.u <= lim + 1e-9).sort((x, y) => x.costPerM2 - y.costPerM2)[0];
    if (w && !out.some((o) => o.label === w.label)) out.push({ part: "Windows", label: w.label, u: w.u, costM2: w.costPerM2, co2M2: w.co2PerM2, life: measureLifeYears("Windows", w.label).years });
  }
  return out;
}

/** A layered part's measure for one building: the usual system sized to U `target` (null if already there). */
const layerCache = new Map<string, PartMeasure | null>();
export function layerChoice(part: LayerPart, u0: number, target: number, kit: Kit): PartMeasure | null {
  const key = `${part}|${u0.toFixed(3)}|${target}|${kit.p ? 1 : 0}${kit.lp ? 1 : 0}`;
  if (layerCache.has(key)) return layerCache.get(key)!;
  const sys = RENO_SYSTEMS.find((s) => s.id === DEFAULT_SYSTEM[part])!;
  const ls = u0 > target * 1.05 ? sizeSystem(sys, u0, target, kit.p) : null;
  let out: PartMeasure | null = null;
  if (ls?.length) {
    const f = figuresOf(u0, ls, part, kit.p, kit.lp);
    if (f.u < u0) out = { part, label: `${sys.label}, U ${f.u.toFixed(2)}`, u: f.u, costM2: f.costM2, co2M2: f.co2M2, life: null };
  }
  layerCache.set(key, out);
  return out;
}

/* ── one package on one building ── */
export interface Pkg { parts: Partial<Record<Part, PartMeasure>>; ftx: boolean }
export interface Result {
  pkg: Pkg; changed: boolean;
  invest: number; embodiedKg: number;            // initial + replacements within the period (carbon not discounted)
  savedKwh: number; savedHeatKwh: number; extraElKwh: number;  // delivered energy a year (net), space heat, fan electricity
  savedSek: number; savedCo2Kg: number;          // a year
  petBefore: number; petAfter: number; meets: boolean;
  payback: number | null; carbonPayback: number | null;
  npv: number;                                   // present value of savings − investment − replacements, SEK
  lifeCarbonKg: number;                          // embodied − operational saved over the period (negative = net saving)
  /** Peak space-heating demand, kW: today's from the energy model; after = today's × the heat-loss
   *  coefficient after / before (transmission + ventilation; heat recovery cuts the ventilation part). */
  peakBefore: number | null; peakAfter: number | null;
}

const annuity = (r: number, n: number) => (r <= 0 ? n : (1 - Math.pow(1 + r, -n)) / r);

export function evaluate(b: Bm, pkg: Pkg, a: Assumptions): Result {
  const fdd = (24 * a.degreeDays) / 1000;
  const hVent = 0.42 * b.atemp;                               // W/K: 0.35 l/s·m² × 1.2 kJ/m³K
  const ventNowEff = b.vent === "FTX" ? a.ftxEff : 0;
  const trans0 = PARTS.reduce((s, p) => s + b.area[p] * (b.u0[p] ?? 0), 0);
  const model0 = (trans0 + hVent * (1 - ventNowEff)) * fdd;
  const k = model0 > 0 ? Math.min(1, b.q0 / model0) : 0;
  let dH = 0, invest = 0, embodied = 0, repl = 0;
  const h0 = trans0 + hVent * (1 - ventNowEff);
  const n = a.years;
  for (const p of PARTS) {
    const m = pkg.parts[p], u0 = b.u0[p];
    if (!m || u0 == null || b.area[p] <= 0) continue;
    dH += b.area[p] * (u0 - m.u);
    const cost = m.costM2 * b.area[p], co2 = (m.co2M2 ?? 0) * b.area[p];
    const reps = replacementsWithin(n, m.life);
    invest += cost; embodied += co2 * (1 + reps.length);
    repl += reps.reduce((s, y) => s + cost / Math.pow(1 + a.rate, y), 0);
  }
  let extraEl = 0;
  const ftx = pkg.ftx && b.vent !== "FTX";
  if (ftx) {
    dH += hVent * a.ftxEff;
    extraEl = Math.max(0, fanKwh("FTX", b.atemp) - fanKwh(b.vent, b.atemp));
    const cost = a.ftxCostM2 * b.atemp;
    invest += cost;
    repl += replacementsWithin(n, 25).reduce((s, y) => s + cost / Math.pow(1 + a.rate, y), 0);
  }
  const savedHeat = Math.min(b.q0 * 0.9, k * dH * fdd);       // never more than 90 % of today's space heat
  const share = b.q0 > 0 ? 1 - savedHeat / b.q0 : 1;
  // delivered energy saved, by carrier, in proportion to today's space-heating mix
  const dDh = b.dhHeat * (1 - share), dEl = b.elHeat * (1 - share), dFuel = b.fuel * (1 - share);
  const savedKwh = dDh + dEl + dFuel - extraEl;
  const savedSek = dDh * a.priceDh + (dEl - extraEl) * a.priceEl + dFuel * 0.6;
  const savedCo2 = dDh * a.co2Dh + (dEl - extraEl) * a.co2El + dFuel * 0.015;
  const petBefore = pet(b, a), petAfter = pet(b, a, share, extraEl);
  const changed = invest > 0;
  const hAfter = Math.max(0.05 * h0, h0 - dH);
  const peakBefore = b.peak0 && b.peak0 > 0 ? b.peak0 : null;
  return {
    peakBefore, peakAfter: peakBefore != null && h0 > 0 ? peakBefore * (hAfter / h0) : null,
    pkg, changed, invest, embodiedKg: embodied, savedKwh, savedHeatKwh: savedHeat, extraElKwh: extraEl, savedSek, savedCo2Kg: savedCo2,
    petBefore, petAfter, meets: petAfter <= a.goal,
    payback: changed && savedSek > 0 ? invest / savedSek : null,
    carbonPayback: changed && savedCo2 > 0 ? embodied / savedCo2 : null,
    npv: annuity(a.rate, n) * savedSek - invest - repl,
    lifeCarbonKg: embodied - savedCo2 * n,
  };
}

/* ── the options ── */
export type OptionId = "ftx" | "light" | "goal" | "carbon" | "deep";
export const OPTIONS: { id: OptionId; name: string; what: string }[] = [
  { id: "ftx", name: "Heat-recovery ventilation", what: "Balanced ventilation with heat recovery where the building doesn't have it. Nothing else." },
  { id: "light", name: "Attic and windows", what: "Loose-fill insulation on the attic floor to U 0.11 and new windows (U 1.0) where today's are worse - the usual first steps." },
  { id: "goal", name: "Cheapest way to the goal", what: "For each building, the combination of measures with the best net present value that brings its primary energy number to the goal; where nothing reaches it, the combination that gets closest." },
  { id: "carbon", name: "Lowest life-cycle carbon", what: "For each building, the combination whose embodied carbon minus the operational carbon it saves over the study period is lowest - often little or nothing, as Gothenburg's district heating has a low carbon footprint." },
  { id: "deep", name: "Deep renovation (passive-house level)", what: "Every part to the passive-house standard for renovations (walls and floor U 0.15, roof 0.12, windows 0.85) and heat-recovery ventilation." },
];

/** Every combination the searching options choose from for one building. */
function combos(b: Bm, kit: Kit, wins: PartMeasure[]): Pkg[] {
  const lists: { part: Part; opts: (PartMeasure | null)[] }[] = PARTS.map((part) => {
    const u0 = b.u0[part];
    if (u0 == null || b.area[part] <= 0) return { part, opts: [null] };
    const opts: (PartMeasure | null)[] = [null];
    if (part === "Windows") opts.push(...wins.filter((w) => w.u < u0 - 0.1));
    else for (const lv of LEVELS[part]) { const m = layerChoice(part, u0, lv, kit); if (m) opts.push(m); }
    return { part, opts };
  });
  const out: Pkg[] = [];
  const rec = (i: number, parts: Pkg["parts"]) => {
    if (i === lists.length) {
      out.push({ parts, ftx: false });
      if (b.vent !== "FTX") out.push({ parts, ftx: true });
      return;
    }
    for (const o of lists[i].opts) rec(i + 1, o ? { ...parts, [lists[i].part]: o } : parts);
  };
  rec(0, {});
  return out;
}

export function optionFor(id: OptionId, b: Bm, a: Assumptions, kit: Kit, wins: PartMeasure[]): Result {
  if (id === "ftx") return evaluate(b, { parts: {}, ftx: true }, a);
  if (id === "light") {
    const parts: Pkg["parts"] = {};
    if (b.u0.Roof != null) { const m = layerChoice("Roof", b.u0.Roof, 0.11, kit); if (m) parts.Roof = m; }
    const w = wins.find((x) => x.u <= 1.0 + 1e-9);
    if (w && b.u0.Windows != null && b.u0.Windows > 1.3) parts.Windows = w;
    return evaluate(b, { parts, ftx: false }, a);
  }
  if (id === "deep") {
    const parts: Pkg["parts"] = {};
    for (const part of ["Walls", "Roof", "Floor"] as LayerPart[]) {
      const u0 = b.u0[part];
      if (u0 != null) { const m = layerChoice(part, u0, PASSIVE_U[part], kit); if (m) parts[part] = m; }
    }
    const w = wins.find((x) => x.u <= PASSIVE_U.Windows + 1e-9) ?? wins[wins.length - 1];
    if (w && b.u0.Windows != null && w.u < b.u0.Windows) parts.Windows = w;
    return evaluate(b, { parts, ftx: true }, a);
  }
  return searched(combos(b, kit, wins).map((p) => evaluate(b, p, a)))[id];
}

/** The two searching options from one set of evaluated combinations. */
function searched(all: Result[]): { goal: Result; carbon: Result } {
  let carbon = all[0], goal: Result | null = null, closest = all[0];
  const nothing = all.find((r) => !r.changed)!;
  for (const r of all) {
    if (r.lifeCarbonKg < carbon.lifeCarbonKg) carbon = r;
    if (r.meets && (!goal || r.npv > goal.npv)) goal = r;
    if (r.petAfter < closest.petAfter - 1e-9 || (Math.abs(r.petAfter - closest.petAfter) < 1e-9 && r.npv > closest.npv)) closest = r;
  }
  return { carbon, goal: nothing.meets ? nothing : goal ?? closest };   // already at the goal → nothing to do
}

/** All five options for one building (the combinations are evaluated once). */
export function allOptions(b: Bm, a: Assumptions, kit: Kit, wins: PartMeasure[]): Record<OptionId, Result> {
  const s = searched(combos(b, kit, wins).map((p) => evaluate(b, p, a)));
  return { ftx: optionFor("ftx", b, a, kit, wins), light: optionFor("light", b, a, kit, wins), goal: s.goal, carbon: s.carbon, deep: optionFor("deep", b, a, kit, wins) };
}

/** Sum of a set of results. */
export function total(rs: { b: Bm; r: Result }[], goal: number) {
  const s = { n: rs.length, changed: 0, meetsBefore: 0, meetsAfter: 0, area: 0, invest: 0, embodiedKg: 0, savedKwh: 0, savedSek: 0, savedCo2Kg: 0, npv: 0, lifeCarbonKg: 0, petBeforeA: 0, petAfterA: 0, peakBefore: 0, peakAfter: 0 };
  for (const { b, r } of rs) {
    s.area += b.atemp; s.invest += r.invest; s.embodiedKg += r.embodiedKg; s.savedKwh += r.savedKwh; s.savedSek += r.savedSek;
    s.savedCo2Kg += r.savedCo2Kg; s.npv += r.npv; s.lifeCarbonKg += r.lifeCarbonKg;
    s.petBeforeA += r.petBefore * b.atemp; s.petAfterA += r.petAfter * b.atemp;
    if (r.peakBefore != null && r.peakAfter != null) { s.peakBefore += r.peakBefore; s.peakAfter += r.peakAfter; }
    if (r.changed) s.changed++;
    if (r.petBefore <= goal) s.meetsBefore++;
    if (r.meets) s.meetsAfter++;
  }
  return {
    ...s, petBefore: s.area ? s.petBeforeA / s.area : 0, petAfter: s.area ? s.petAfterA / s.area : 0,
    payback: s.savedSek > 0 && s.invest > 0 ? s.invest / s.savedSek : null,
    carbonPayback: s.savedCo2Kg > 0 && s.embodiedKg > 0 ? s.embodiedKg / s.savedCo2Kg : null,
  };
}
