/* Step 3's sun and climate analyses around one building (2026-12-07), from the planner's own
   environmental analyses (the 3D viewer's - backend/sun_hours.py, incident_radiation.py,
   thermal_comfort.py; clean-room, Gothenburg's typical-year weather):

     sun        direct sun hours on the ground for one day, and lit/shaded per half hour
     surfaces   solar radiation on roofs and façades (kWh/m², year and per season)
     ground     solar radiation on the ground
     comfort    outdoor thermal comfort (UTCI): share of daytime hours in the comfortable band

   Each is shaded by the surrounding buildings (and, for roofs and façades, the trees). */
import { useEffect, useState } from "react";
import { inside } from "./jattesten";

export type ClimateKind = "sun" | "surfaces" | "ground" | "comfort";
export type Season = "year" | "summer" | "equinox" | "winter";
export const SEASONS: Season[] = ["year", "summer", "equinox", "winter"];

export interface SunRes { points: [number, number, number][]; frames: { t: string; alt: number; az: number; lit: number[] }[]; max_hours: number; possible_hours: number; grid_m: number }
export interface Cell { c: [number, number, number][]; k: "roof" | "facade"; v: Record<Season, number> }
export interface SurfRes { cells: Cell[]; max: Record<Season, number>; grid_m: number }
export interface GroundRes { points: [number, number][]; radiation: Record<Season, number[]>; max: Record<Season, number>; grid_m: number }
export interface ComfortRes { points: [number, number][]; comfort_pct: Record<Season, number[]>; hours: Record<Season, number>; max: Record<Season, number>; grid_m: number }

const cache = new Map<string, Promise<unknown>>();
function post<T>(path: string, body: object): Promise<T> {
  const key = path + JSON.stringify(body);
  let p = cache.get(key) as Promise<T> | undefined;
  if (!p) {
    p = fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.detail ?? `HTTP ${r.status}`); return r.json() as Promise<T>; });
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

/** Centre and radius of the analysis around a building outline: the building plus ~40 m around it. */
export function areaOf(outline: [number, number][]) {
  const lon = outline.reduce((a, p) => a + p[0], 0) / outline.length, lat = outline.reduce((a, p) => a + p[1], 0) / outline.length;
  const mx = 111_320 * Math.cos((lat * Math.PI) / 180), my = 110_540;
  const r = Math.max(...outline.map((p) => Math.hypot((p[0] - lon) * mx, (p[1] - lat) * my)));
  return { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, radius: Math.min(150, Math.round(r + 40)) };
}

export function useClimate(kind: ClimateKind | null, outline: [number, number][] | null, date: string) {
  const [state, setState] = useState<{ key: string; data: unknown; error: string | null; busy: boolean }>({ key: "", data: null, error: null, busy: false });
  const a = outline && outline.length > 2 ? areaOf(outline) : null;
  const key = kind && a ? JSON.stringify([kind, a, kind === "sun" ? date : ""]) : "";
  useEffect(() => {
    if (!kind || !a) { setState({ key: "", data: null, error: null, busy: false }); return; }
    let alive = true;
    setState({ key, data: null, busy: true, error: null });
    const base = { lat: a.lat, lon: a.lon, country: "se", city_id: "gothenburg" };
    const p = kind === "sun" ? post("/api/analysis/sun-hours", { ...base, radius_m: a.radius, grid_m: 3, date })
      : kind === "surfaces" ? post("/api/analysis/incident-surfaces", { ...base, radius_m: Math.min(90, a.radius), grid_m: 2 })
      : kind === "ground" ? post("/api/analysis/incident-radiation", { ...base, radius_m: a.radius, grid_m: 3 })
      : post("/api/analysis/thermal-comfort", { ...base, radius_m: a.radius, grid_m: 4, mode: "seasonal" });
    p.then((d) => { if (alive) setState({ key, data: d, error: null, busy: false }); })
      .catch((e) => { if (alive) setState({ key, data: null, error: e instanceof Error ? e.message : String(e), busy: false }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { data: state.key === key ? state.data : null, error: state.error, busy: state.busy };
}

/* ── Colour ramps: low → high, readable with colour-vision deficiency ── */
const RAD_RAMP = ["#2c3e73", "#3d6fa8", "#5fa3a0", "#b9cf6f", "#f2c14e", "#e8743b", "#b8352a"];
const SUN_RAMP = ["#33416b", "#4f6fa3", "#7fa7c4", "#e9d58a", "#f2b443", "#e8862e"];
const COMFORT_RAMP = ["#7b3f8c", "#a77bb8", "#d9cde3", "#bfe0c4", "#5fb07a", "#1e7a4f"];
function rampOf(stops: string[], x: number): string {
  const t = Math.max(0, Math.min(1, x)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  const h = (s: string) => [1, 3, 5].map((k) => parseInt(s.slice(k, k + 2), 16));
  const a = h(stops[i]!), b = h(stops[i + 1]!);
  return `#${a.map((v, k) => Math.round(v + (b[k]! - v) * f).toString(16).padStart(2, "0")).join("")}`;
}
export const RAMPS = { rad: RAD_RAMP, sun: SUN_RAMP, comfort: COMFORT_RAMP };
export const colorOf = (ramp: keyof typeof RAMPS, x: number) => rampOf(RAMPS[ramp], x);

/* ── Figures for the building itself ── */
const M = (lat: number) => ({ mx: 111_320 * Math.cos((lat * Math.PI) / 180), my: 110_540 });
/** Area of a surface cell (m²) and its outward direction (façades: compass azimuth). */
export function cellArea(c: Cell): number {
  const [a, b, , d] = c.c; const { mx, my } = M(a![1]);
  const v = (p: [number, number, number], q: [number, number, number]) => [(q[0] - p[0]) * mx, (q[1] - p[1]) * my, q[2] - p[2]];
  const u = v(a!, b!), w = v(a!, d!);
  const cx = u[1]! * w[2]! - u[2]! * w[1]!, cy = u[2]! * w[0]! - u[0]! * w[2]!, cz = u[0]! * w[1]! - u[1]! * w[0]!;
  return Math.hypot(cx, cy, cz);
}
const centre = (c: Cell): [number, number] => [c.c.reduce((s, p) => s + p[0], 0) / c.c.length, c.c.reduce((s, p) => s + p[1], 0) / c.c.length];
/** Distance (m) from a point to a ring's edges. */
function edgeDist(pt: [number, number], ring: [number, number][]): number {
  const { mx, my } = M(pt[1]);
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    const ax = (a[0] - pt[0]) * mx, ay = (a[1] - pt[1]) * my, bx = (b[0] - pt[0]) * mx, by = (b[1] - pt[1]) * my;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
export const onBuilding = (c: Cell, ring: [number, number][]) =>
  c.k === "roof" ? inside(...centre(c), ring) : edgeDist(centre(c), ring) < 1.0;

/** Compass direction a façade cell faces: away from the building's centre. */
export function facing(c: Cell, ring: [number, number][]): "N" | "E" | "S" | "W" {
  const [a, b] = c.c; const { mx, my } = M(a![1]);
  const ex = (b![0] - a![0]) * mx, ey = (b![1] - a![1]) * my;
  let nx = ey, ny = -ex;                                   // a normal of the bottom edge
  const cen = centre(c), lon0 = ring.reduce((s, p) => s + p[0], 0) / ring.length, lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  if (nx * (cen[0] - lon0) * mx + ny * (cen[1] - lat0) * my < 0) { nx = -nx; ny = -ny; }
  const az = ((Math.atan2(nx, ny) * 180) / Math.PI + 360) % 360;
  return az < 45 || az >= 315 ? "N" : az < 135 ? "E" : az < 225 ? "S" : "W";
}

/** Solar panels on the roof (provisional, stated assumptions): the roof area receiving at least
 *  PV_MIN kWh/m² a year, PV_COVER of it covered, at module efficiency × system efficiency. */
export const PV = { min: 900, cover: 0.6, eff: 0.2, pr: 0.85 };
export function roofFigures(cells: Cell[], ring: [number, number][], season: Season) {
  const mine = cells.filter((c) => onBuilding(c, ring));
  const roof = mine.filter((c) => c.k === "roof"), fac = mine.filter((c) => c.k === "facade");
  const wavg = (cs: Cell[], s: Season) => { const a = cs.reduce((x, c) => x + cellArea(c), 0); return a ? cs.reduce((x, c) => x + c.v[s] * cellArea(c), 0) / a : null; };
  const good = roof.filter((c) => c.v.year >= PV.min);
  const goodArea = good.reduce((x, c) => x + cellArea(c), 0);
  const pvKwh = good.reduce((x, c) => x + c.v.year * cellArea(c), 0) * PV.cover * PV.eff * PV.pr;
  const dirs = (["N", "E", "S", "W"] as const).map((d) => ({ d, kwh: wavg(fac.filter((c) => facing(c, ring) === d), season) }));
  return { roofArea: roof.reduce((x, c) => x + cellArea(c), 0), roofMean: wavg(roof, season), goodArea, pvKwh, dirs };
}
