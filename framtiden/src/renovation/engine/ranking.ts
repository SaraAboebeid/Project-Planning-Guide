/* The renovation-priority ranking, shared by the Renovation Wizard and the 3D
   viewer's "Renovation priority" colouring so both always show the same score.
   Method: the planner's computePriorities (src/planner/retrofitPriority.ts),
   with E = EPSM RC space heating per m². */
import type { Row } from "./row";
import type { BuildingRecord } from "./planner/types";
import {
  DEFAULT_WEIGHTS, WEIGHT_PRESETS, ahpWeights, computePriorities, normalizeWeights,
  type AhpResult, type CriterionWeights, type EnergyScale, type PriorityResult,
} from "./planner/retrofitPriority";

/* (Framtiden copy of Poseidon's ranking.ts, 2026-12-04.)
   E: 40 kWh/m²·yr ≈ renovated to today's standard → 0; 140 ≈ the worst 5 % of
   the Poseidon stock (p95 = 131 after the floors/height check, 2026-11-19) → 100. */
export const E_LO = 40, E_HI = 140;

/* Walls, roof or windows on a national default. The floor is left out: no open
   data has floor U, so it is a default almost everywhere and would flag (and
   down-weight) every building alike. */
export const hasDefaultU = (r: Row) => (["wall", "roof", "win"] as const).some((p) => r.rc?.u_source?.[p] === "default");

export type WeightMode = "preset" | "manual" | "ahp";
export interface WeightSettings { mode: WeightMode; preset: string; manual: CriterionWeights; pairs: Record<string, number> }
/** Poseidon starts from equal weights (the user's choice, 2026-11-23); the user then adjusts them. */
export const EQUAL_WEIGHTS: CriterionWeights = { E: 1 / 3, F: 1 / 3, C: 1 / 3 };
export const DEFAULT_WEIGHT_SETTINGS: WeightSettings = {
  mode: "manual", preset: "Balanced (default)", manual: EQUAL_WEIGHTS, pairs: { "E>F": 1, "E>C": 1, "F>C": 1 },
};
/** Saved settings that still hold the old default — the "Balanced (default)"
 *  preset (45/35/20), or those values on the sliders — become equal weights. */
export function migrateWeights(ws: WeightSettings): WeightSettings {
  if (ws.mode === "preset" && ws.preset === "Balanced (default)") return { ...ws, mode: "manual", manual: EQUAL_WEIGHTS };
  const m = ws.manual, d = DEFAULT_WEIGHTS;
  const untouched = m && Math.abs(m.E - d.E) < 1e-9 && Math.abs(m.F - d.F) < 1e-9 && Math.abs(m.C - d.C) < 1e-9;
  return untouched ? { ...ws, manual: EQUAL_WEIGHTS } : ws;
}

/** The weights in use for saved settings (and the AHP result behind them). */
export function weightsFrom(ws: WeightSettings): { weights: CriterionWeights; ahp: AhpResult } {
  const ahp = ahpWeights(ws.pairs);
  const weights = ws.mode === "ahp" ? ahp.weights
    : ws.mode === "manual" ? normalizeWeights(ws.manual) : (WEIGHT_PRESETS[ws.preset] ?? DEFAULT_WEIGHTS);
  return { weights, ahp };
}

/** Rank table rows, highest priority first. `eSuffix` labels E in the reasons. */
export function rankRows(rows: Row[], weights: CriterionWeights, eSuffix: string): { p: PriorityResult; r: Row }[] {
  const conf = new WeakMap<BuildingRecord, number>();
  const rowOf = new Map<string, Row>();
  const items = rows.map((r) => {
    rowOf.set(r.id, r);
    const rec: BuildingRecord = {
      address: r.b.addr, lat: r.lat, lon: r.lon,
      year_built: r.b.year ?? null, floors: Number(r.v.floors) || null, atemp: r.b.atemp ?? null,
      footprint_m2: Number(r.v.footprint_m2) || null,
      // An outline that cannot be this building gives a meaningless kWh/m²: no E
      // (the planner's "no energy data" path) rather than a false top rank.
      // per m² HEATED area (declaration / the user's), like the declaration's own figure (Framtiden 2026-12-07)
      energy_kwh_m2: r.rc && !r.rc.error && r.rc.geometry !== "outline_mismatch" && r.rc.heating_kwh != null
        ? r.rc.heating_kwh / (r.b.atemp || r.rc.floor_area_m2 || 1) : null,
      epc_class: r.b.eclass ?? null,
    };
    // How far to trust the modelled heating: an outline that can't be this
    // building (Atemp mismatch) barely; floors/height rebuilt from Atemp, or
    // national default U-values, somewhat less than real data.
    const g = r.rc?.geometry ?? "ok";
    conf.set(rec, g === "outline_mismatch" ? 0.2 : Math.min(hasDefaultU(r) ? 0.6 : 1, g !== "ok" ? 0.8 : 1));
    return { key: r.id, label: r.b.addr ?? r.id, row: rec };
  });
  const facade = Object.fromEntries(rows.filter((r) => r.facade).map((r) => [r.id, r.facade!]));
  const scale: EnergyScale = { lo: E_LO, hi: E_HI, suffix: eSuffix, confidenceOf: (b) => conf.get(b) ?? 1 };
  return computePriorities(items, facade, weights, scale).map((p) => ({ p, r: rowOf.get(p.key)! }));
}
