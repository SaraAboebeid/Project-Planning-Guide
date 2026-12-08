/* Step 3's renovation scenarios (2026-12-07): what to do to each building to reach a target.
     A0          Boverket's zero-emission class (BFS 2026:10, class A within BFS 2026:9 tabell 2,
                 no fossil fuel on site): the lowest life-cycle-cost package whose energy
                 performance number is at or below the A0 limit (apartment building in
                 Gothenburg: 39 + 29·Fgeo).
     Passive     the passive-house standard for renovations (EnerPHit, Passive House Institute,
                 cool-temperate climate, component method): walls and floor U ≤ 0.15, roof ≤ 0.12,
                 windows ≤ 0.85 W/m²K, balanced ventilation with heat recovery; target space
                 heating ≤ 25 kWh/m² a year.
     Own         the user's measures per part, heating system and ventilation.
   Energy performance number (energiprestandatal), as Framtiden's new-development rules
   (newDevCalc.bfsPerformance): bought energy for heating and hot water by carrier + building
   services electricity (7 kWh/m² excl. fans, plus the ventilation fans: SFP × 0.35 l/s·m²,
   all year) × Boverket's weighting factors ÷ heated area. */
import { BFS2026_WEIGHTS, bfsCategory, bfsClass, bfsFgeo, bfsZeroEmissionLimit, type BfsClass } from "@planner/config/bfs2026";
import { BUILDING_SERVICES_EXCL_FANS_KWH_M2 } from "@planner/config/newDevelopment";
import {
  BASE_SYSTEM, CARBON, baselineEval, evaluate, fanKwh, optimise, type BuildingModel, type Package, type PackageEval, type Prices,
} from "./engine/analysis";
import { CATALOGUE, MEASURE_BY_CODE, type Measure, type MeasureComponent } from "./engine/catalogue";
import { DEFAULT_SYSTEM, LAYER_PARTS, RENO_SYSTEMS, isLayerMeasure, layerMeasure, sizeSystem, uAfter, type LayerPart, type Layers } from "./layers";
import type { LayerPrices, WkProducts } from "../newdev/layerPrices";

export type ScenarioId = "a0" | "passive" | "own";
export const FGEO = bfsFgeo("Gothenburg")?.fgeo ?? 0.9;
/** EnerPHit component limits (cool-temperate), W/m²K. Floor: the wall value (EnerPHit sets floor
 *  insulation by climate; 0.15 is the usual cool-temperate figure). */
export const PASSIVE_U: Record<MeasureComponent, number> = { Walls: 0.15, Roof: 0.12, Floor: 0.15, Windows: 0.85 };
export const PASSIVE_HEAT_KWH_M2 = 25;

export interface Etal { etal: number; limitA0: number; cls: BfsClass; servicesKwh: number }
/** Energy performance number and class of a building with a package's result. */
export function etalOf(bm: BuildingModel, e: PackageEval, use: string | null, ventilation: string | null): Etal {
  const area = bm.areaM2;
  const services = (BUILDING_SERVICES_EXCL_FANS_KWH_M2[use ?? "bostad_flerfamilj"] ?? 7) * area + fanKwh(ventilation, area);
  const w = e.carrier === "district_heating" ? BFS2026_WEIGHTS.district_heating : e.carrier === "biomass" ? BFS2026_WEIGHTS.renewable_fuel : BFS2026_WEIGHTS.electricity;
  const etal = (e.deliveredKwh * w + services * BFS2026_WEIGHTS.electricity) / area;
  const cat = bfsCategory(use ?? "bostad_flerfamilj", area);
  const limitA0 = bfsZeroEmissionLimit(cat, FGEO);
  // Gothenburg's district heating and the planner's other systems burn no fossil fuel on site; an
  // existing building is assumed to get controls that respond to external signals with the renovation.
  const cls = bfsClass(cat, etal, FGEO, { fossilOnSite: false, respondsToSignals: true });
  return { etal, limitA0, cls, servicesKwh: services };
}

/* ── Scenarios as build-ups (2026-12-07): walls, roof and floor as Wikells material-register layers
   added to the existing construction (layers.ts), windows as complete Sektionsdata window units,
   a heating system and the ventilation. ── */
export interface RenoSpec { layers: Partial<Record<LayerPart, Layers>>; windows?: string; heating: string; ventilation?: "FTX" }
export interface OwnScenario { id: string; name: string; color: string; spec: RenoSpec }
export const SCENARIO_COLOR: Record<"a0" | "passive", string> = { a0: "#1e7a4f", passive: "#2a78d6" };
export const OWN_COLORS = ["#c96b2c", "#7a5195", "#b5654a", "#3d8a99", "#a07d1c", "#5f6b72"];
export interface Kit { p: WkProducts | null; lp: LayerPrices | null }

/** The engine's package for a building from a build-up spec (its layers become that building's measures). */
export function specPackage(bm: BuildingModel, spec: RenoSpec, kit: Kit): Package {
  const envelope: Package["envelope"] = {};
  for (const part of LAYER_PARTS) {
    const ls = spec.layers[part], u0 = bm.u0[part];
    if (!ls?.length || u0 == null || bm.partArea[part] <= 0) continue;
    const m = layerMeasure(part, ls, u0, kit.p, kit.lp);
    if (m && m.u < u0) envelope[part] = m.code;
  }
  if (spec.windows && MEASURE_BY_CODE.has(spec.windows)) envelope.Windows = spec.windows;
  return { envelope, heating: spec.heating || BASE_SYSTEM, ...(spec.ventilation === "FTX" ? { ventilation: "FTX" as const } : {}) };
}
/** Back from a package to its build-up spec. */
export function packageSpec(pkg: Package): RenoSpec {
  const layers: RenoSpec["layers"] = {};
  for (const part of LAYER_PARTS) { const m = pkg.envelope[part] ? MEASURE_BY_CODE.get(pkg.envelope[part]!) : undefined; if (isLayerMeasure(m)) layers[part] = m.layers; }
  return { layers, windows: pkg.envelope.Windows, heating: pkg.heating, ...(pkg.ventilation ? { ventilation: pkg.ventilation } : {}) };
}

/** U-values the optimiser may aim each part at (W/m²K), from a modest upgrade to passive-house level. */
const LEVELS: Record<LayerPart, number[]> = { Walls: [0.3, 0.22, 0.17, 0.13, 0.1], Roof: [0.15, 0.11, 0.08], Floor: [0.25, 0.18, 0.14] };
/** What the A0 search chooses from for one building: each renovation system sized to each level, + the windows. */
export function layerPool(bm: BuildingModel, kit: Kit): Measure[] {
  const out: Measure[] = [];
  for (const part of LAYER_PARTS) {
    const u0 = bm.u0[part];
    if (u0 == null || bm.partArea[part] <= 0) continue;
    for (const sys of RENO_SYSTEMS.filter((x) => x.part === part)) for (const lv of LEVELS[part]) {
      const ls = sizeSystem(sys, u0, lv, kit.p);
      const m = ls && layerMeasure(part, ls, u0, kit.p, kit.lp);
      if (m) out.push(m);
    }
  }
  return [...out, ...CATALOGUE.filter((m) => m.component === "Windows")];
}

/** The A0 scenario for one building: the lowest life-cycle cost among the optimiser's packages that
 *  reaches the A0 limit (5 % margin, as the optimiser's heat is an estimate until the energy model has
 *  run); none reaches it → the lowest energy performance number, flagged. */
export function a0Spec(bm: BuildingModel, prices: Prices, use: string | null, kit: Kit): { spec: RenoSpec; reaches: boolean } {
  const front = optimise(bm, prices, layerPool(bm, kit));
  const limit = etalOf(bm, baselineEval(bm, prices), use, bm.ventNow).limitA0;
  const scored = front.map((p) => ({ p, et: etalOf(bm, p.e, use, bm.ventNow).etal }));
  const ok = scored.filter((x) => x.et <= limit * 0.95).sort((a, b) => a.p.e.lcc - b.p.e.lcc)[0];
  if (ok) return { spec: packageSpec(ok.p.pkg), reaches: true };
  const best = scored.sort((a, b) => a.et - b.et)[0];
  return { spec: best ? packageSpec(best.p.pkg) : { layers: {}, heating: BASE_SYSTEM }, reaches: false };
}

/** The passive-house scenario: each part's usual renovation build-up sized to the EnerPHit limit,
 *  the cheapest catalogue window that meets it (else the best one - flagged), heat-recovery
 *  ventilation, district heating kept. */
export function passiveSpec(bm: BuildingModel, kit: Kit): { spec: RenoSpec; short: MeasureComponent[] } {
  const layers: RenoSpec["layers"] = {};
  const short: MeasureComponent[] = [];
  for (const part of LAYER_PARTS) {
    const u0 = bm.u0[part];
    if (u0 == null || bm.partArea[part] <= 0) continue;
    const sys = RENO_SYSTEMS.find((x) => x.id === DEFAULT_SYSTEM[part])!;
    const ls = sizeSystem(sys, u0, PASSIVE_U[part], kit.p);
    if (ls) layers[part] = ls;
    if (ls && uAfter(u0, ls, part) > PASSIVE_U[part] * 1.01) short.push(part);
  }
  const wins = CATALOGUE.filter((m) => m.component === "Windows");
  const win = wins.filter((m) => m.u <= PASSIVE_U.Windows + 1e-9).sort((a, b) => a.costPerM2 - b.costPerM2)[0]
    ?? [...wins].sort((a, b) => a.u - b.u || a.costPerM2 - b.costPerM2)[0];
  if (win && win.u > PASSIVE_U.Windows) short.push("Windows");
  return { spec: { layers, windows: win?.code, heating: BASE_SYSTEM, ventilation: "FTX" }, short };
}

/** Everything Step 3 shows for one building and package (heat from the energy model when given). */
export function scenarioResult(bm: BuildingModel, pkg: Package, prices: Prices, use: string | null, rcHeat: number | null) {
  const base = baselineEval(bm, prices);
  const ev = evaluate(bm, pkg, prices, rcHeat);
  const vent = pkg.ventilation === "FTX" ? "FTX" : bm.ventNow;
  const before = etalOf(bm, base, use, bm.ventNow);
  const after = etalOf(bm, ev, use, vent);
  const saved = base.opCostYr - ev.opCostYr;
  return {
    base, ev, before, after, saved,
    payback: saved > 0 && ev.invest > 0 ? ev.invest / saved : null,
    lccSaving: base.lcc - ev.lcc,
    co2SavedT: (base.opCarbonYr - ev.opCarbonYr) / 1000,
    heatBeforeM2: base.heatKwh / bm.areaM2, heatAfterM2: ev.heatKwh / bm.areaM2,
    estimate: rcHeat == null,
    carbonFactor: CARBON.district_heating,
  };
}
