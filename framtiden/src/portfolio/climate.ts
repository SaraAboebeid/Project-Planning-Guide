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
   Strategy   Framtiden AB decides per building part, not per material: each option renews one part
              or a set of parts (windows, walls, roof, ground floor, ventilation with heat recovery) to
              Boverket's U-value for renovations (BBR 9:92, editable); the cheapest set of parts that
              brings each building to the goal is searched for. District heating only: the heat saved
              is district heating (electricity or other fuels only where the declaration has no
              district heating left to save).
   Weather    the plan is chosen with today's weather and then tested with future weather files
              (tools/framtiden/build_portfolio_climate.py: EPSM RC per building, today's typical year
              and 2050/2080 under moderate and high emissions): space heating and the saving scale
              with the model's change, and the cooling need (kWh to keep indoors at 25 °C - the homes
              have no cooling, so it is overheating) comes straight from the model, before and after.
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
  uWin: number; uWall: number; uRoof: number; uFloor: number;   // the U-value each part is renewed to
  bigSek: number;                                  // flag an investment above this (SEK)
}
export const DEFAULTS: Assumptions = {
  years: 50, rate: 0.03,
  priceDh: CARRIERS.district_heating.tariffSek, priceEl: CARRIERS.electricity.tariffSek,
  co2Dh: CARRIERS.district_heating.carbonKgPerKwh, co2El: CARRIERS.electricity.carbonKgPerKwh,
  goal: 84, fgeo: 0.8, wDh: 0.7, wEl: 1.8, degreeDays: 3300,
  ftxCostM2: 1200, ftxEff: 0.75,
  uWin: 1.2, uWall: 0.18, uRoof: 0.13, uFloor: 0.15, bigSek: 50e6,
};
/** Where each default comes from (shown beside the inputs). */
export const SOURCES: Record<keyof Assumptions, string> = {
  years: "The planner's study period for life-cycle figures.",
  rate: "Real discount rate, EU cost-optimal framework (Delegated Regulation 244/2012), as Boverket applies it.",
  priceDh: "Göteborg Energi district heating tariff 2024-25.",
  priceEl: "Electricity price area 3: spot + grid + energy tax + VAT, 2024-25. Used for the fans of heat-recovery ventilation.",
  co2Dh: "Göteborg Energi, environmental values 2025 (life cycle).",
  co2El: "Swedish electricity production mix (Energiföretagen / Naturvårdsverket); method-dependent.",
  goal: "Göteborg's environment and climate programme 2021-2030, as the city's housing companies apply it: at most 84 kWh/m² a year per building.",
  fgeo: "Boverket's geographic adjustment factor for Gothenburg (BBR 29). Checked: reproduces the declared figure of Poseidon's declarations made under the 2020 rules.",
  wDh: "Boverket's weighting factor for district heating (BBR 29).",
  wEl: "Boverket's weighting factor for electricity (BBR 29).",
  degreeDays: "Heating degree-days, Gothenburg (Eurostat), as the renovation wizard.",
  ftxCostM2: "Provisional: retrofitting balanced ventilation with heat recovery in an apartment building, incl. ducts and installation - replace with a quote. As the renovation wizard (Step 3).",
  ftxEff: "Typical temperature efficiency of a heat-recovery unit in a renovated apartment building.",
  uWin: "Boverket's U-value for a renovated window (BBR 9:92).",
  uWall: "Boverket's U-value for a renovated outer wall (BBR 9:92).",
  uRoof: "Boverket's U-value for a renovated roof or attic floor (BBR 9:92).",
  uFloor: "Boverket's U-value for a renovated ground floor (BBR 9:92).",
  bigSek: "Framtiden AB: a renovation above this is flagged for a separate decision.",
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

export function toBm(r: RawModel): Bm | null {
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
  const q0 = dhHeat + d.el_heat + d.fuel * 0.85;      // district heating only: heat as delivered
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

/** Windows: the cheapest Sektionsdata unit at or below U `target`. */
export function windowFor(target: number): PartMeasure | null {
  const w = CATALOGUE.filter((m) => m.component === "Windows" && m.u <= target + 1e-9).sort((x, y) => x.costPerM2 - y.costPerM2)[0];
  return w ? { part: "Windows", label: w.label, u: w.u, costM2: w.costPerM2, co2M2: w.co2PerM2, life: measureLifeYears("Windows", w.label).years } : null;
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

/** The measure that renews `part` of building `b` to the assumed U-value, or null when the part is already as good. */
export function partMeasure(b: Bm, part: Part, a: Assumptions, kit: Kit): PartMeasure | null {
  const u0 = b.u0[part];
  if (u0 == null || b.area[part] <= 0) return null;
  if (part === "Windows") { const w = windowFor(a.uWin); return w && w.u < u0 - 0.1 ? w : null; }
  const target = part === "Walls" ? a.uWall : part === "Roof" ? a.uRoof : a.uFloor;
  return layerChoice(part, u0, target, kit);
}

/* ── weather: today and future (EPSM RC per building) ── */
export type Variant = "base" | "win" | "wall" | "roof" | "floor" | "ftx" | "all";
export type Triple = [number, number, number];          // space heating kWh, cooling need kWh, peak heating kW
export type ClimDecl = { m2: number } & Record<string, Record<Variant, Triple> | number>;
export interface ClimateFile { climates: { key: string; label: string; file: string }[]; declarations: Record<string, ClimDecl>; t_out?: Record<string, number[]> }
const VKEY: Record<Part, Variant> = { Windows: "win", Walls: "wall", Roof: "roof", Floor: "floor" };

/** Median per-m² figures of the modelled buildings - used for a building with no model of its own. */
export function typicalClimate(cf: ClimateFile): ClimDecl {
  const ds = Object.values(cf.declarations).filter((d) => d.m2 > 0);
  const out: ClimDecl = { m2: 1 } as ClimDecl;
  const med = (xs: number[]) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  for (const { key } of cf.climates) {
    const row = {} as Record<Variant, Triple>;
    for (const v of ["base", "win", "wall", "roof", "floor", "ftx", "all"] as Variant[])
      row[v] = [0, 1, 2].map((i) => med(ds.map((d) => (d[key] as Record<Variant, Triple>)[v][i] / d.m2))) as Triple;
    out[key] = row;
  }
  return out;
}

/** What one weather file does to one building, relative to today's weather. */
export interface Weather {
  heat: number;            // space heating need × this (before renovation)
  saving: number;          // what a renovation saves × this
  peak: number;            // peak heating × this
  cool: (parts: Part[], ftx: boolean) => { today: number; before: number; after: number };   // cooling need, kWh/m² a year
}
export function weatherOf(cd: ClimDecl, key: string): Weather {
  const t = cd.today as Record<Variant, Triple>, c = cd[key] as Record<Variant, Triple>;
  const r = (x: number, y: number) => (y > 0 ? x / y : 1);
  const s = 1 / (cd.m2 || 1);
  return {
    heat: r(c.base[0], t.base[0]),
    saving: r(c.base[0] - c.all[0], t.base[0] - t.all[0]),
    peak: r(c.base[2], t.base[2]),
    cool: (parts, ftx) => {
      const all = parts.length === 4 && ftx;
      let after = all ? c.all[1] : c.base[1];
      if (!all) {
        for (const p of parts) after += c[VKEY[p]][1] - c.base[1];
        if (ftx) after += c.ftx[1] - c.base[1];
      }
      return { today: t.base[1] * s, before: c.base[1] * s, after: Math.max(0, after) * s };
    },
  };
}
const TODAY: Weather = { heat: 1, saving: 1, peak: 1, cool: () => ({ today: 0, before: 0, after: 0 }) };

/* ── one package on one building ── */
export interface Pkg { parts: Partial<Record<Part, PartMeasure>>; ftx: boolean }
export interface Result {
  pkg: Pkg; changed: boolean;
  invest: number; embodiedKg: number;            // initial + replacements within the period (carbon not discounted)
  savedKwh: number; savedHeatKwh: number; extraElKwh: number;  // delivered energy a year (net), space heat, fan electricity
  heatAfterKwh: number;                          // space heating left after the renovation, kWh a year (this weather)
  savedSek: number; savedCo2Kg: number;          // a year
  petBefore: number; petAfter: number; meets: boolean;
  payback: number | null; carbonPayback: number | null;
  npv: number;                                   // present value of savings − investment − replacements, SEK
  lifeCarbonKg: number;                          // embodied − operational saved over the period (negative = net saving)
  /** Peak space-heating demand, kW: today's from the energy model (× the weather's change); after = before × the
   *  heat-loss coefficient after / before (transmission + ventilation; heat recovery cuts the ventilation part). */
  peakBefore: number | null; peakAfter: number | null;
  /** Cooling need to keep indoors at 25 °C, kWh a year: today's weather before renovation; this weather before; after. */
  coolToday: number | null; coolBefore: number | null; coolAfter: number | null;
}

const annuity = (r: number, n: number) => (r <= 0 ? n : (1 - Math.pow(1 + r, -n)) / r);

export function evaluate(b: Bm, pkg: Pkg, a: Assumptions, w: Weather | null = null): Result {
  const W = w ?? TODAY;
  const fdd = (24 * a.degreeDays) / 1000;
  const hVent = 0.42 * b.atemp;                               // W/K: 0.35 l/s·m² × 1.2 kJ/m³K
  const ventNowEff = b.vent === "FTX" ? a.ftxEff : 0;
  const trans0 = PARTS.reduce((s, p) => s + b.area[p] * (b.u0[p] ?? 0), 0);
  const model0 = (trans0 + hVent * (1 - ventNowEff)) * fdd;
  const k = model0 > 0 ? Math.min(1, b.q0 / model0) : 0;      // calibrated on today's weather
  let dH = 0, invest = 0, embodied = 0, repl = 0;
  const h0 = trans0 + hVent * (1 - ventNowEff);
  const n = a.years;
  const done: Part[] = [];
  for (const p of PARTS) {
    const m = pkg.parts[p], u0 = b.u0[p];
    if (!m || u0 == null || b.area[p] <= 0) continue;
    done.push(p);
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
  // this weather: today's heat need and the saving scaled by the energy model's change
  const heat = { dh: b.dhHeat * W.heat, el: b.elHeat * W.heat, fuel: b.fuel * W.heat };
  const q = b.q0 * W.heat;
  const savedHeat = Math.min(q * 0.9, k * dH * fdd * W.saving);   // never more than 90 % of the space heat
  // district heating only: the heat saved is district heating; electricity / other fuels only beyond it
  const dDh = Math.min(heat.dh, savedHeat);
  const rest = savedHeat - dDh, other = heat.el + heat.fuel;
  const dEl = other > 0 ? rest * (heat.el / other) : 0, dFuel = other > 0 ? rest * (heat.fuel / other) : 0;
  const savedKwh = dDh + dEl + dFuel - extraEl;
  const savedSek = dDh * a.priceDh + (dEl - extraEl) * a.priceEl + dFuel * 0.6;
  const savedCo2 = dDh * a.co2Dh + (dEl - extraEl) * a.co2El + dFuel * 0.015;
  const petOf = (dh: number, el: number, fuel: number) =>
    ((dh / a.fgeo + b.dhDhw) * a.wDh + (el / a.fgeo + b.elDhw + b.propEl + extraEl) * a.wEl + (fuel / a.fgeo) * 0.6) / b.atemp;
  const petBefore = (((heat.dh / a.fgeo + b.dhDhw) * a.wDh + (heat.el / a.fgeo + b.elDhw + b.propEl) * a.wEl + (heat.fuel / a.fgeo) * 0.6) / b.atemp);
  const petAfter = petOf(heat.dh - dDh, heat.el - dEl, heat.fuel - dFuel);
  const changed = invest > 0;
  const hAfter = Math.max(0.05 * h0, h0 - dH);
  const peakBefore = b.peak0 && b.peak0 > 0 ? b.peak0 * W.peak : null;
  const cool = w ? W.cool(done, ftx) : null;
  return {
    peakBefore, peakAfter: peakBefore != null && h0 > 0 ? peakBefore * (hAfter / h0) : null,
    coolToday: cool ? cool.today * b.atemp : null, coolBefore: cool ? cool.before * b.atemp : null, coolAfter: cool ? cool.after * b.atemp : null,
    pkg, changed, invest, embodiedKg: embodied, savedKwh, savedHeatKwh: savedHeat, heatAfterKwh: q - savedHeat, extraElKwh: extraEl, savedSek, savedCo2Kg: savedCo2,
    petBefore, petAfter, meets: petAfter <= a.goal,
    payback: changed && savedSek > 0 ? invest / savedSek : null,
    carbonPayback: changed && savedCo2 > 0 ? embodied / savedCo2 : null,
    npv: annuity(a.rate, n) * savedSek - invest - repl,
    lifeCarbonKg: embodied - savedCo2 * n,
  };
}

/* ── the options: which parts of the buildings to renew ── */
export type OptionId = "win" | "wall" | "roof" | "floor" | "ftx" | "winwall" | "envelope" | "all" | "goal";
type Sel = { parts: Part[]; ftx: boolean };
export const OPTIONS: { id: OptionId; group: "one" | "more"; name: string; what: string; sel?: Sel }[] = [
  { id: "win", group: "one", name: "Windows", what: "New windows.", sel: { parts: ["Windows"], ftx: false } },
  { id: "wall", group: "one", name: "Walls", what: "Additional insulation on the outer walls.", sel: { parts: ["Walls"], ftx: false } },
  { id: "roof", group: "one", name: "Roof", what: "Additional insulation of the roof or attic floor.", sel: { parts: ["Roof"], ftx: false } },
  { id: "floor", group: "one", name: "Ground floor", what: "Additional insulation of the ground floor.", sel: { parts: ["Floor"], ftx: false } },
  { id: "ftx", group: "one", name: "Ventilation with heat recovery", what: "Balanced ventilation that recovers heat from the exhaust air, where the building doesn't have it.", sel: { parts: [], ftx: true } },
  { id: "winwall", group: "more", name: "Windows and walls", what: "New windows and additional insulation on the outer walls.", sel: { parts: ["Windows", "Walls"], ftx: false } },
  { id: "envelope", group: "more", name: "The whole envelope", what: "Windows, walls, roof and ground floor.", sel: { parts: ["Windows", "Walls", "Roof", "Floor"], ftx: false } },
  { id: "all", group: "more", name: "Envelope and ventilation", what: "Windows, walls, roof and ground floor, and ventilation with heat recovery.", sel: { parts: ["Windows", "Walls", "Roof", "Floor"], ftx: true } },
  { id: "goal", group: "more", name: "Cheapest set of parts to the goal", what: "For each building, the parts that bring it to the goal for the least investment; where nothing does, the set that gets closest." },
];

function pkgOf(b: Bm, s: Sel, a: Assumptions, kit: Kit): Pkg {
  const parts: Pkg["parts"] = {};
  for (const p of s.parts) { const m = partMeasure(b, p, a, kit); if (m) parts[p] = m; }
  return { parts, ftx: s.ftx && b.vent !== "FTX" };
}

/** Every set of parts (and heat recovery) one building can get, judged with today's weather (the plan), as the goal is. */
export type Cand = { pkg: Pkg; invest: number; npv: number; petBefore: number; petAfter: number; meets: boolean };
export function goalCands(b: Bm, a: Assumptions, kit: Kit): Cand[] {
  const avail = PARTS.filter((p) => partMeasure(b, p, a, kit));
  const ftxOk = b.vent !== "FTX";
  const out: Cand[] = [];
  for (let mask = 0; mask < 1 << (avail.length + 1); mask++) {
    if (!ftxOk && mask & (1 << avail.length)) continue;
    const r = evaluate(b, pkgOf(b, { parts: avail.filter((_, i) => mask & (1 << i)), ftx: !!(mask & (1 << avail.length)) }, a, kit), a);
    out.push({ pkg: r.pkg, invest: r.invest, npv: r.npv, petBefore: r.petBefore, petAfter: r.petAfter, meets: r.meets });
  }
  return out;
}

/** The cheapest set of parts that brings one building to the goal; where nothing does, the set that gets closest. */
function cheapestToGoal(cands: Cand[]): Pkg {
  let goal: Cand | null = null, closest: Cand | null = null;
  for (const r of cands) {
    if (r.meets && (!goal || r.invest < goal.invest - 1 || (Math.abs(r.invest - goal.invest) <= 1 && r.npv > goal.npv))) goal = r;
    if (!closest || r.petAfter < closest.petAfter - 1e-9 || (Math.abs(r.petAfter - closest.petAfter) < 1e-9 && r.invest < closest.invest)) closest = r;
  }
  return (goal ?? closest!).pkg;
}

/** A group of buildings reaching the goal TOGETHER: the area-weighted primary energy number at most the goal, for the
 *  least investment. Greedy over each building's efficient sets (most kWh/m² × m² saved per SEK first) - the standard
 *  way to solve this choose-one-per-building budget problem near-optimally. Where even every part is not enough, each
 *  building gets the set that brings it lowest. */
export function groupToGoal(items: { id: number; atemp: number; cands: Cand[] }[], goal: number): Map<number, Pkg> {
  const pick = new Map<number, Pkg>();
  let need = 0;
  type Step = { id: number; slope: number; gain: number; pkg: Pkg };
  const steps: Step[] = [];
  for (const { id, atemp, cands } of items) {
    const none = cands[0];                      // mask 0 = nothing done
    pick.set(id, none.pkg);
    need += atemp * (none.petBefore - goal);
    // efficient frontier: investment up, area × primary energy saved up, concave
    const pts = cands.map((c) => ({ x: c.invest, y: atemp * (none.petBefore - c.petAfter), pkg: c.pkg }))
      .filter((p) => p.y > 1e-9).sort((p, q) => p.x - q.x || q.y - p.y);
    const hull = [{ x: 0, y: 0, pkg: none.pkg }];
    for (const p of pts) {
      if (p.y <= hull[hull.length - 1].y) continue;
      while (hull.length >= 2) {
        const h1 = hull[hull.length - 2], h2 = hull[hull.length - 1];
        if ((h2.y - h1.y) * (p.x - h2.x) <= (p.y - h2.y) * (h2.x - h1.x)) hull.pop(); else break;
      }
      hull.push(p);
    }
    for (let i = 1; i < hull.length; i++) {
      const dx = hull[i].x - hull[i - 1].x, dy = hull[i].y - hull[i - 1].y;
      steps.push({ id, slope: dx > 0 ? dy / dx : Infinity, gain: dy, pkg: hull[i].pkg });
    }
  }
  if (need <= 0) return pick;
  steps.sort((p, q) => q.slope - p.slope);       // concave per building, so each building's steps stay in order
  let got = 0;
  for (const s of steps) {
    if (got >= need) break;
    pick.set(s.id, s.pkg);
    got += s.gain;
  }
  return pick;
}

/** Every option for one building: the parts are chosen with today's weather and the result is shown for weather `w`. */
export function allOptions(b: Bm, a: Assumptions, kit: Kit, w: Weather | null, cands: Cand[] = goalCands(b, a, kit)): Record<OptionId, Result> {
  const out = {} as Record<OptionId, Result>;
  for (const o of OPTIONS) out[o.id] = evaluate(b, o.sel ? pkgOf(b, o.sel, a, kit) : cheapestToGoal(cands), a, w);
  return out;
}

/** Sum of a set of results. */
export function total(rs: { b: Bm; r: Result }[], a: Assumptions) {
  const s = { n: rs.length, changed: 0, meetsBefore: 0, meetsAfter: 0, area: 0, invest: 0, embodiedKg: 0, savedKwh: 0, savedSek: 0, savedCo2Kg: 0, npv: 0, lifeCarbonKg: 0,
    petBeforeA: 0, petAfterA: 0, heatAfter: 0, peakBefore: 0, peakAfter: 0, coolToday: 0, coolBefore: 0, coolAfter: 0, big: 0, coolUp: 0 };
  for (const { b, r } of rs) {
    s.area += b.atemp; s.invest += r.invest; s.embodiedKg += r.embodiedKg; s.savedKwh += r.savedKwh; s.savedSek += r.savedSek;
    s.savedCo2Kg += r.savedCo2Kg; s.npv += r.npv; s.heatAfter += r.heatAfterKwh; s.lifeCarbonKg += r.lifeCarbonKg;
    s.petBeforeA += r.petBefore * b.atemp; s.petAfterA += r.petAfter * b.atemp;
    if (r.peakBefore != null && r.peakAfter != null) { s.peakBefore += r.peakBefore; s.peakAfter += r.peakAfter; }
    if (r.coolToday != null) { s.coolToday += r.coolToday; s.coolBefore += r.coolBefore!; s.coolAfter += r.coolAfter!; if (coolRises(r, b.atemp)) s.coolUp++; }
    if (r.changed) s.changed++;
    if (r.invest > a.bigSek) s.big++;
    if (r.petBefore <= a.goal) s.meetsBefore++;
    if (r.meets) s.meetsAfter++;
  }
  return {
    ...s, petBefore: s.area ? s.petBeforeA / s.area : 0, petAfter: s.area ? s.petAfterA / s.area : 0,
    payback: s.savedSek > 0 && s.invest > 0 ? s.invest / s.savedSek : null,
    carbonPayback: s.savedCo2Kg > 0 && s.embodiedKg > 0 ? s.embodiedKg / s.savedCo2Kg : null,
    sekPerKwh: s.savedKwh > 0 && s.invest > 0 ? s.invest / (s.savedKwh * a.years) : null,
  };
}

/** Cooling need "rises" when it is at least 2 kWh/m² a year and 25 % above today's weather before renovation. */
export const COOL_RISE = { kwhM2: 2, share: 0.25 };
export function coolRises(r: Result, area: number): boolean {
  if (r.coolToday == null || r.coolAfter == null) return false;
  const up = r.coolAfter - r.coolToday;
  return up > r.coolToday * COOL_RISE.share && up / Math.max(area, 1) >= COOL_RISE.kwhM2;
}
