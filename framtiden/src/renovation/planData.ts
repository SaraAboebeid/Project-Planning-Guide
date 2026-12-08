/* The renovation project's buildings with their data, shared by Step 1 (area view) and
   Step 2 (the data table) (2026-12-04): rows from the planner, the heating system and
   declaration dates, the energy colour scale, and the include / leave-out actions. */
import { useMemo } from "react";
import { useWizardStore, type RenovationAreaState } from "@planner/store/wizard";
import type { BuildingRecord } from "@planner/types";
import { planBuildings, useHeating, useRows, type PlanBuilding } from "./jattesten";

/* Energy use, kWh/m²·yr: a light-to-dark sequential scale (darker = more energy). */
export const RAMP = ["#fbe3c4", "#f6c088", "#ec9a52", "#d8702d", "#b04a1c"];

export function usePlanData() {
  const project = useWizardStore((s) => s.project);
  const setProject = useWizardStore((s) => s.setProject);
  const area = project.renovationArea!;
  const isPilot = area.pilot === "jattesten";
  const buildings = useMemo(() => planBuildings(area), [area]);
  const included = new Set(area.included);
  const { rows, error, loading: rowsFetching } = useRows(buildings);
  const rowOf = (b: PlanBuilding): BuildingRecord | undefined => rows?.[b.id];
  const energyOf = (b: PlanBuilding) => rowOf(b)?.energy_kwh_m2 ?? b.planner?.energy_kwh_m2 ?? null;
  const atempOf = (b: PlanBuilding) => rowOf(b)?.atemp ?? b.planner?.heated_m2 ?? null;
  const addressOf = (b: PlanBuilding) => rowOf(b)?.address ?? b.planner?.address ?? null;
  const heightOf = (b: PlanBuilding) => b.model?.height_m ?? rowOf(b)?.height_m ?? ((rowOf(b)?.floors ?? 3) * 3);
  const heating = useHeating(rows ? buildings.map(addressOf).filter((a): a is string => !!a) : []);
  const es = buildings.map(energyOf).filter((v): v is number => v != null);
  const e0 = es.length ? Math.min(...es) : 0, e1 = es.length ? Math.max(...es) : 1;
  const colorOf = (e: number | null) => (e == null ? "#c9c5ba" : RAMP[Math.min(RAMP.length - 1, Math.floor(((e - e0) / (e1 - e0 || 1)) * RAMP.length))]!);

  const writeArea = (patch: Partial<RenovationAreaState>) => setProject({ renovationArea: { ...useWizardStore.getState().project.renovationArea!, ...patch } });
  const toggle = (id: string) => {
    const a = useWizardStore.getState().project.renovationArea!;
    writeArea({ included: a.included.includes(id) ? a.included.filter((x) => x !== id) : [...a.included, id] });
  };
  const setAll = (on: boolean) => writeArea({ included: on ? buildings.map((b) => b.id) : [] });
  const removeBuilding = (id: string) => {
    const a = useWizardStore.getState().project.renovationArea!;
    writeArea({ buildings: (a.buildings ?? []).filter((b) => b.id !== id), included: a.included.filter((x) => x !== id) });
  };
  return { project, setProject, area, isPilot, buildings, included, rows, error, rowsFetching, heating, rowOf, energyOf, atempOf, addressOf, heightOf,
    e0, e1, colorOf, writeArea, toggle, setAll, removeBuilding };
}
