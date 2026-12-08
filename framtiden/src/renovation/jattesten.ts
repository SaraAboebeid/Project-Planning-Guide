/* The renovation section's buildings (2026-12-04): Jättesten's bundled area model, or
   buildings chosen anywhere in Gothenburg on the map; each joined to the planner's row.

   Jättesten's existing buildings:

   The area model (Framtiden/Jattesten16022025.3dm) is read once by
   tools/framtiden/import_jattesten_existing.py into pilots/jattesten_existing.json:
   the 22 residential blocks (outline, the model's own data) and the rest of the site for
   the map. Here each block is joined to the planner's own row for that building (the same
   /buildings/bbox/list rows the planner's Step 2 uses: energy declaration, heated area,
   year, U-values), so the later renovation steps work on the data they already expect. */
import { useEffect, useState } from "react";
import { api } from "@planner/api/client";
import { projectsBackend } from "@planner/utils/projectStore";
import type { BuildingRecord } from "@planner/types";
import type { RenovationAreaState } from "@planner/store/wizard";
import { seCityId } from "@planner/config/countryNav";
import { FRAMTIDEN_CITY } from "../Shell";
import area from "../pilots/jattesten_existing.json";

export interface AreaBuilding {
  id: string; name: string;
  outline: [number, number][];          // [lon, lat]
  centroid: [number, number];
  footprint_m2: number;
  model: {
    floors: number | null; height_m: number | null; roof_pitch_deg: number | null;
    basement: boolean | null; basement_m2: number | null; length_m: number | null; width_m: number | null;
    wwr: Record<"north" | "east" | "south" | "west", number | null>; block: string | null;
  };
  planner: {
    address: string | null; all_addresses: string | null; year: number | null; floors: number | null;
    heated_m2: number | null; energy_kwh_m2: number | null; energy_class: string | null;
    footprint_m2: number | null; outline_iou: number | null;
  } | null;
}
export interface SiteShape { kind: "school" | "preschool" | "commercial" | "mixed_use" | "new_building" | "green"; name: string | null; height_m: number | null; outline: [number, number][] }
export const AREA = area as unknown as {
  source: string; placement: { median_error_m: number };
  buildings: AreaBuilding[]; site: SiteShape[];
};
export const AREA_NAME = "Jättesten";
export const RENOVATION_PROJECT_NAME = "Jättesten – renovation";

/** Is a point inside a ring ([lon, lat])? */
export function inside(lon: number, lat: number, ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!, [xj, yj] = ring[j]!;
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** A building of the renovation project: from the bundled area model (pilot), or chosen
 *  on the map (outline only; everything else from the planner's row). */
export type PlanBuilding = Pick<AreaBuilding, "id" | "name" | "outline" | "centroid"> & Partial<Pick<AreaBuilding, "model" | "planner" | "footprint_m2">>;

/** The project's buildings: the pilot's model, else the ones chosen on the map. */
export function planBuildings(area: RenovationAreaState | undefined): PlanBuilding[] {
  if (!area) return [];
  if (area.pilot === "jattesten") return AREA.buildings;
  return area.buildings ?? [];
}

export function bboxOf(rings: [number, number][][], pad = 0.0005) {
  const pts = rings.flat();
  return {
    north: Math.max(...pts.map((p) => p[1])) + pad, south: Math.min(...pts.map((p) => p[1])) - pad,
    east: Math.max(...pts.map((p) => p[0])) + pad, west: Math.min(...pts.map((p) => p[0])) - pad,
  };
}

const rowsCache = new Map<string, Promise<Record<string, BuildingRecord>>>();
/** The planner's row for each building: the largest building whose point lies inside its
 *  outline (addresses are shared with small outbuildings, so not matched by address). */
export function loadRows(buildings: PlanBuilding[]): Promise<Record<string, BuildingRecord>> {
  const sig = buildings.map((b) => b.id).sort().join("|");
  let p = rowsCache.get(sig);
  if (!p) {
    p = (async () => {
      if (!buildings.length) return {};
      const b = bboxOf(buildings.map((x) => x.outline));
      const rows = await api.buildingsBboxList(b.north, b.south, b.east, b.west, undefined, "Sweden");
      const out: Record<string, BuildingRecord> = {};
      const notOut = (r: BuildingRecord) => r.lat != null && r.lon != null && r.building_use !== "komplement";
      const dist = (r: BuildingRecord, c: [number, number]) =>
        Math.hypot((r.lon - c[0]) * 111_320 * Math.cos((c[1] * Math.PI) / 180), (r.lat - c[1]) * 110_540);
      for (const ab of buildings) {
        const hits = rows.filter((r) => r.lat != null && r.lon != null && inside(r.lon, r.lat, ab.outline));
        let best = hits.sort((x, y) => (y.footprint_m2 ?? 0) - (x.footprint_m2 ?? 0))[0];
        // An L- or U-shaped building's point can fall outside its own outline (2026-12-07): then the
        // record with the outline's address, else the nearest one within 30 m (no outbuildings).
        if (!best) best = rows.filter((r) => notOut(r) && r.address && r.address === ab.name).sort((x, y) => dist(x, ab.centroid) - dist(y, ab.centroid))[0];
        if (!best) best = rows.filter((r) => notOut(r) && dist(r, ab.centroid) < 30).sort((x, y) => dist(x, ab.centroid) - dist(y, ab.centroid))[0];
        if (best) out[ab.id] = best;
      }
      return out;
    })();
    p.catch(() => rowsCache.delete(sig));
    rowsCache.set(sig, p);
  }
  return p;
}

export function useRows(buildings: PlanBuilding[]): { rows: Record<string, BuildingRecord> | null; error: string | null; loading: boolean } {
  const [rows, setRows] = useState<Record<string, BuildingRecord> | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A fetch is running - also for a later change of the buildings, while the old rows stay shown. */
  const [loading, setLoading] = useState(true);
  const sig = buildings.map((b) => b.id).join("|");
  useEffect(() => {
    let alive = true;
    setError(null); setLoading(true);
    loadRows(buildings).then((r) => { if (alive) setRows(r); }).catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  return { rows, error, loading };
}

export interface HeatingInfo { system: string | null; issued?: string | null; expires?: string | null }
/** The current heating system per address, from the energy declarations (as the planner's Step 2). */
export function useHeating(addresses: string[]): Record<string, HeatingInfo | null> | null {
  const [h, setH] = useState<Record<string, HeatingInfo | null> | null>(null);
  const sig = [...new Set(addresses)].sort().join("|");
  useEffect(() => {
    const list = sig ? sig.split("|") : [];
    if (!list.length) { setH({}); return; }
    let alive = true;
    api.epcHeating(list, seCityId(FRAMTIDEN_CITY)).then((r) => { if (alive) setH(r.results ?? {}); }).catch(() => { if (alive) setH({}); });
    return () => { alive = false; };
  }, [sig]);
  return h;
}

const baseProject = {
  country: "Sweden", city: FRAMTIDEN_CITY, projectType: "Renovation Planning" as const,
  buildingDevelopmentType: "existing" as const,
};

/** A new renovation project: buildings are chosen on the map in Step 1. */
export function newRenovationProject() {
  return { ...baseProject, projectName: "", renovationArea: { included: [], buildings: [], district: null } };
}

/** The Jättesten renovation project: every block of the area model included. */
export function jattestenRenovationProject() {
  const c = AREA.buildings.map((b) => b.centroid);
  const lon = c.reduce((a, p) => a + p[0], 0) / c.length, lat = c.reduce((a, p) => a + p[1], 0) / c.length;
  return {
    ...baseProject, projectName: RENOVATION_PROJECT_NAME, scale: "Neighborhood", neighborhoodName: AREA_NAME,
    lat, lon, locationLabel: AREA_NAME,
    renovationArea: { pilot: "jattesten" as const, included: AREA.buildings.map((b) => b.id) },
  };
}

const SEEDED_FLAG = "ft-renovation-jattesten-v1";
/** Make sure the Jättesten renovation project exists (once; a deleted one is not brought back). */
export async function ensureRenovationPilot(): Promise<void> {
  try { if (localStorage.getItem(SEEDED_FLAG)) return; } catch { return; }
  const backend = projectsBackend();
  const list = await backend.list();
  if (!list.some((p) => p.name === RENOVATION_PROJECT_NAME)) {
    await backend.create(RENOVATION_PROJECT_NAME, { version: 1, project: jattestenRenovationProject(), currentStep: 1 },
      { country: "Sweden", city: FRAMTIDEN_CITY, buildings: AREA.buildings.length, step: 1 });
  }
  try { localStorage.setItem(SEEDED_FLAG, "1"); } catch { /* */ }
}
