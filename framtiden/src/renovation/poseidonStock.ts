/* Poseidon's buildings on the Framtiden AB map (2026-12-08): from Poseidon's property register
   (Årsredovisning 2025, Fastighetsförteckning), placed by tools/framtiden/build_poseidon_register.py
   - the buildings standing on each property's plot (Lantmäteriet's property map), drawn with the
   planner's outline where it has one; a plot with no building is drawn as the plot (dashed).
   Loaded only when the map shows it (~290 kB). */
import { useEffect, useState } from "react";
import { inside } from "./jattesten";

export const POSEIDON_COLOR = "#00505A";

export interface RegisterProperty {
  designation: string; address: string | null; apartments: number | null;
  residential_m2: number | null; commercial_m2: number | null; value_year: number | null;
  city_area: string | null; tax_value_ksek: number | null;
  buildings: { address: string | null; ring: [number, number][]; how: string }[];
}
/** One outline on the map, with every property it stands on (a building across a boundary can give two). */
export interface PoseidonBuilding { key: string; address: string | null; ring: [number, number][]; props: RegisterProperty[];
  /** "plot": no building registered on the property - its boundary is drawn instead. */
  plot: boolean;
  box: [number, number, number, number] }
export interface PoseidonStock { source: string; properties: RegisterProperty[]; buildings: PoseidonBuilding[]; unplaced: RegisterProperty[]; plotOnly: RegisterProperty[] }

let loading: Promise<PoseidonStock> | null = null;
function load(): Promise<PoseidonStock> {
  loading ??= import("./poseidonRegister.json").then((m) => {
    const raw = (m.default ?? m) as unknown as { source: string; properties: RegisterProperty[] };
    const byKey = new Map<string, PoseidonBuilding>();
    for (const p of raw.properties) for (const b of p.buildings) {
      const key = b.ring.slice(0, 3).map((q) => q.join(",")).join(";");
      const cur = byKey.get(key);
      if (cur) { if (!cur.props.includes(p)) cur.props.push(p); continue; }
      const xs = b.ring.map((q) => q[0]), ys = b.ring.map((q) => q[1]);
      byKey.set(key, { key, address: b.address, ring: b.ring, props: [p], plot: b.how === "plot", box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
    }
    return { source: raw.source, properties: raw.properties, buildings: [...byKey.values()], unplaced: raw.properties.filter((p) => !p.buildings.length),
      plotOnly: raw.properties.filter((p) => p.buildings.length > 0 && p.buildings.every((b) => b.how === "plot")) };
  });
  loading.catch(() => { loading = null; });
  return loading;
}

export function usePoseidonStock(on: boolean): PoseidonStock | null {
  const [s, setS] = useState<PoseidonStock | null>(null);
  useEffect(() => { if (on && !s) { let alive = true; void load().then((x) => { if (alive) setS(x); }); return () => { alive = false; }; } }, [on, s]);
  return on ? s : null;
}

/** The Poseidon building at a point (a candidate's centre), if any. */
export function poseidonAt(stock: PoseidonStock | null, lon: number, lat: number): PoseidonBuilding | null {
  if (!stock) return null;
  return stock.buildings.find((b) => !b.plot && lon >= b.box[0] && lon <= b.box[2] && lat >= b.box[1] && lat <= b.box[3] && inside(lon, lat, b.ring)) ?? null;
}
