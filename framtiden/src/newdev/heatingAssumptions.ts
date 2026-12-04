/* The project's own heating-system values (Framtiden, 2026-12-04): efficiency, install cost,
   upkeep, service life and the energy prices and carbon factors can be changed in Step 2's
   Heating system panel. They are kept in the project (nd.heatingAssumptions) and laid over the
   planner's catalogue (HVAC_SYSTEMS, CARRIERS) before anything is calculated, so every step and
   the report use the same numbers. The catalogue's own values are kept here to reset to. */
import { CARRIERS, HVAC_SYSTEMS } from "@planner/config/hvacSystems";
import type { HeatingAssumptions } from "@planner/store/wizard";

export type { HeatingAssumptions };
export type SystemField = "spf" | "capexFixedSek" | "capexPerKwSek" | "groundLoopPerKwSek" | "omFractionYr" | "lifetimeYr";
export type CarrierKey = "district_heating" | "electricity";
export type CarrierField = "tariffSek" | "carbonKgPerKwh";

/** The catalogue's values, before any project changes. */
export const DEFAULT_SYSTEMS = Object.fromEntries(HVAC_SYSTEMS.map((s) => [s.id, {
  spf: s.spf.base, capexFixedSek: s.capexFixedSek, capexPerKwSek: s.capexPerKwSek,
  groundLoopPerKwSek: s.groundLoopPerKwSek ?? 0, omFractionYr: s.omFractionYr, lifetimeYr: s.lifetimeYr,
}])) as Record<string, Record<SystemField, number>>;
export const DEFAULT_CARRIERS: Record<CarrierKey, Record<CarrierField, number>> = {
  district_heating: { tariffSek: CARRIERS.district_heating.tariffSek, carbonKgPerKwh: CARRIERS.district_heating.carbonKgPerKwh },
  electricity: { tariffSek: CARRIERS.electricity.tariffSek, carbonKgPerKwh: CARRIERS.electricity.carbonKgPerKwh },
};

let applied = "";
/** Lay the project's values over the catalogue (from its defaults, so removing a change resets it).
 *  Returns a signature for memos that use the catalogue. */
export function applyHeatingAssumptions(a: HeatingAssumptions | undefined): string {
  const sig = JSON.stringify(a ?? {});
  if (sig === applied) return sig;
  for (const s of HVAC_SYSTEMS) {
    const d = DEFAULT_SYSTEMS[s.id]!, o = a?.systems?.[s.id] ?? {};
    s.spf.base = o.spf ?? d.spf;
    s.capexFixedSek = o.capexFixedSek ?? d.capexFixedSek;
    s.capexPerKwSek = o.capexPerKwSek ?? d.capexPerKwSek;
    if (s.groundLoopPerKwSek != null || o.groundLoopPerKwSek != null) s.groundLoopPerKwSek = o.groundLoopPerKwSek ?? d.groundLoopPerKwSek;
    s.omFractionYr = o.omFractionYr ?? d.omFractionYr;
    s.lifetimeYr = o.lifetimeYr ?? d.lifetimeYr;
  }
  for (const k of Object.keys(DEFAULT_CARRIERS) as CarrierKey[]) {
    const o = a?.carriers?.[k] ?? {};
    CARRIERS[k].tariffSek = o.tariffSek ?? DEFAULT_CARRIERS[k].tariffSek;
    CARRIERS[k].carbonKgPerKwh = o.carbonKgPerKwh ?? DEFAULT_CARRIERS[k].carbonKgPerKwh;
  }
  applied = sig;
  return sig;
}

/** Use in every step that calculates energy, cost or carbon: applies the project's values and
 *  returns their signature (add it to the deps of memos that call summarise/operational). */
export function useHeatingAssumptions(nd: { heatingAssumptions?: HeatingAssumptions }): string {
  return applyHeatingAssumptions(nd.heatingAssumptions);
}

/** One value changed (null = back to the catalogue's). */
export function withSystemValue(a: HeatingAssumptions | undefined, id: string, f: SystemField, v: number | null): HeatingAssumptions {
  const sys = { ...(a?.systems?.[id] ?? {}) };
  if (v == null || v === DEFAULT_SYSTEMS[id]?.[f]) delete sys[f]; else sys[f] = v;
  return { ...a, systems: { ...(a?.systems ?? {}), [id]: sys } };
}
export function withCarrierValue(a: HeatingAssumptions | undefined, k: CarrierKey, f: CarrierField, v: number | null): HeatingAssumptions {
  const c = { ...(a?.carriers?.[k] ?? {}) };
  if (v == null || v === DEFAULT_CARRIERS[k][f]) delete c[f]; else c[f] = v;
  return { ...a, carriers: { ...(a?.carriers ?? {}), [k]: c } };
}
