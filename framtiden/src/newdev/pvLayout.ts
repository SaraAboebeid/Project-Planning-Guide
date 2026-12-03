/* Solar panels on the roofs of a new development (Framtiden Step 2, 2026-12-03).
   From the design model's gable roof: its two slopes (compass direction, tilt, area), and
   where panel modules fit on each - in rows from the eave up, with a maintenance corridor
   every few columns and around the dormers. The share of the roof covered is capped at
   80 % so there is room to walk. The same layout gives the kWp shown in the panel and
   the modules drawn in 3D, so the two always agree. Set per building, for every option. */
import type { NewDevBuilding } from "@planner/utils/newDevCalc";

/** One module: a typical 2024 monocrystalline panel, portrait. */
export const MODULE = { widthM: 1.0, lengthM: 1.7, kwp: 0.42 };
export const MAX_COVER_PCT = 80;
const EDGE_M = 0.5;          // clear of the eave, the ridge and the gable ends
const CORRIDOR_M = 0.6;      // a walkway after every CORRIDOR_EVERY columns
const CORRIDOR_EVERY = 6;

export type SlopeKey = "a" | "b";
/** A module on a slope: u along the ridge, v across it (horizontal, model metres, roof frame). */
export interface PvModule { u0: number; u1: number; v0: number; v1: number }
export interface RoofSlope {
  key: SlopeKey;
  /** Compass direction the slope faces (clockwise from north) and its tilt, degrees. */
  compassDeg: number; tiltDeg: number;
  /** Area along the slope, without the dormers, m². */
  areaM2: number;
  /** Every module position that fits, in filling order (eave first). */
  fit: PvModule[];
}
export interface RoofFrame { O: [number, number]; r: [number, number]; nv: [number, number]; vm: number }

export interface BuildingPv {
  coverPct?: number; slopes?: Partial<Record<SlopeKey, boolean>>; cover?: Partial<Record<SlopeKey, number>>;
  tilt?: Partial<Record<SlopeKey, number>>;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
export const facing = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]!;

function inside(p: [number, number], ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!, [xj, yj] = ring[j]!;
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const area = (r: [number, number][]) => Math.abs(r.reduce((a, p, i) => { const q = r[(i + 1) % r.length]!; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

/** The roof's frame in the model's own coordinates (u along the ridge, v across). */
export function roofFrame(b: NewDevBuilding): (RoofFrame & { u0: number; u1: number; v0: number; v1: number; tanp: number }) | null {
  const roof = b.model?.roof;
  if (!roof?.ridge || roof.hull.length < 3 || roof.z1 <= roof.z0 + 0.5) return null;
  const hull = roof.hull as [number, number][];
  const r: [number, number] = [roof.ridge[0], roof.ridge[1]], nv: [number, number] = [-r[1], r[0]];
  const O: [number, number] = [hull.reduce((s, q) => s + q[0], 0) / hull.length, hull.reduce((s, q) => s + q[1], 0) / hull.length];
  const us = hull.map((q) => (q[0] - O[0]) * r[0] + (q[1] - O[1]) * r[1]);
  const vs = hull.map((q) => (q[0] - O[0]) * nv[0] + (q[1] - O[1]) * nv[1]);
  const v0 = Math.min(...vs), v1 = Math.max(...vs);
  return { O, r, nv, vm: (v0 + v1) / 2, u0: Math.min(...us), u1: Math.max(...us), v0, v1, tanp: (roof.z1 - roof.z0) / Math.max(0.5, (v1 - v0) / 2) };
}

/** The two slopes of a building's gable roof, with every module position that fits.
 *  rotationDeg = the model's placement (its +y lies that far clockwise from north). */
export function roofSlopes(b: NewDevBuilding, rotationDeg: number): RoofSlope[] {
  const f = roofFrame(b);
  if (!f) return [];
  const a = (rotationDeg * Math.PI) / 180;
  const world = (v: [number, number]): [number, number] => [v[0] * Math.cos(a) + v[1] * Math.sin(a), -v[0] * Math.sin(a) + v[1] * Math.cos(a)];
  const tilt = Math.atan(f.tanp), cos = Math.cos(tilt);
  const half = (f.v1 - f.v0) / 2;
  const dormers = (b.model?.dormers ?? []).filter((d) => d.hull.length >= 3).map((d) => d.hull as [number, number][]);
  const toPlan = (u: number, v: number): [number, number] => [f.O[0] + u * f.r[0] + v * f.nv[0], f.O[1] + u * f.r[1] + v * f.nv[1]];
  const out: RoofSlope[] = [];
  for (const [key, side] of [["a", 1], ["b", -1]] as const) {
    const down = world([f.nv[0] * side, f.nv[1] * side]);
    const compass = ((Math.atan2(down[0], down[1]) * 180) / Math.PI + 360) % 360;
    // Dormers on this side (their centre beyond the ridge line on this side).
    const mine = dormers.filter((h) => {
      const c: [number, number] = [h.reduce((s, q) => s + q[0], 0) / h.length, h.reduce((s, q) => s + q[1], 0) / h.length];
      return ((c[0] - f.O[0]) * f.nv[0] + (c[1] - f.O[1]) * f.nv[1] - f.vm) * side > 0;
    });
    const slopeArea = ((f.u1 - f.u0) * half) / cos - mine.reduce((s, h) => s + area(h), 0) / cos;
    // Module grid: columns along the ridge with corridors, rows up the slope from the eave.
    const cols: [number, number][] = [];
    for (let u = f.u0 + EDGE_M, k = 0; u + MODULE.widthM <= f.u1 - EDGE_M + 1e-6; k++) {
      cols.push([u, u + MODULE.widthM]);
      u += MODULE.widthM + ((k + 1) % CORRIDOR_EVERY === 0 ? CORRIDOR_M : 0);
    }
    const dv = MODULE.lengthM * cos, edgeV = EDGE_M * cos;
    const eave = side > 0 ? f.v1 : f.v0;
    const fit: PvModule[] = [];
    for (let t = edgeV; t + dv <= half - edgeV + 1e-6; t += dv) {
      const va = side > 0 ? eave - t - dv : eave + t, vb = va + dv;
      for (const [ua, ub] of cols) {
        const corners: [number, number][] = [[ua, va], [ub, va], [ub, vb], [ua, vb], [(ua + ub) / 2, (va + vb) / 2]];
        if (mine.some((h) => corners.some(([u, v]) => inside(toPlan(u, v), h)))) continue;   // keep clear of dormers
        fit.push({ u0: ua, u1: ub, v0: va, v1: vb });
      }
    }
    out.push({ key, compassDeg: compass, tiltDeg: (tilt * 180) / Math.PI, areaM2: Math.max(0, slopeArea), fit });
  }
  return out;
}

/** Slopes used by default: not the ones facing north (north-west to north-east). */
export const defaultSlopeOn = (s: RoofSlope) => { const c = ((s.compassDeg % 360) + 360) % 360; return c > 67.5 && c < 292.5; };
export const slopeOn = (pv: BuildingPv | undefined, s: RoofSlope) => pv?.slopes?.[s.key] ?? defaultSlopeOn(s);
/** Panel tilt on this slope, degrees: its own setting, else flush with the roof. */
export const slopeTilt = (pv: BuildingPv | undefined, s: RoofSlope) => pv?.tilt?.[s.key] ?? Math.round(s.tiltDeg);

/** Share of this slope covered, %: its own setting, else (older saves) the one share on the used slopes. */
export const slopeCover = (pv: BuildingPv | undefined, s: RoofSlope) =>
  pv?.cover?.[s.key] ?? (pv && slopeOn(pv, s) ? pv.coverPct ?? 0 : 0);

/** The modules placed on one slope for a cover share (of the slope's area). */
export function placed(s: RoofSlope, coverPct: number): PvModule[] {
  const want = Math.floor(((Math.min(MAX_COVER_PCT, Math.max(0, coverPct)) / 100) * s.areaM2) / (MODULE.widthM * MODULE.lengthM));
  return s.fit.slice(0, Math.min(want, s.fit.length));
}
