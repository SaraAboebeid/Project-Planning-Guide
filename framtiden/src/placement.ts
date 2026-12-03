/* Placing a design model (Rhino etc.) on the map by hand: its buildings are
   kept in the model's own metres, so the whole model can be moved or turned
   again at any time and every building and façade direction follows. */
import type { NewDevBuilding, NewDevPlacement } from "@planner/utils/newDevCalc";

/** Local metres (x east, y north) placed at a point, rotated `deg` clockwise. */
export function placeLocal(lat: number, lon: number, pts: [number, number][], deg: number): [number, number][] {
  const mx = 111_320 * Math.cos((lat * Math.PI) / 180), my = 110_540;
  const a = (deg * Math.PI) / 180;
  return pts.map(([x, y]) => {
    const xr = x * Math.cos(a) + y * Math.sin(a), yr = -x * Math.sin(a) + y * Math.cos(a);
    return [lon + xr / mx, lat + yr / my];
  });
}

const norm = (d: number) => ((d % 360) + 360) % 360;

/** The buildings with every building of model `source` re-placed at `pl`. */
export function applyPlacement(buildings: NewDevBuilding[], source: string, pl: NewDevPlacement): NewDevBuilding[] {
  return buildings.map((b) => {
    const m = b.model;
    if (!m || m.source !== source || !m.local?.length) return b;
    return {
      ...b,
      ring: placeLocal(pl.lat, pl.lon, m.local, pl.rotation),
      model: { ...m, sides: m.sides.map((s) => (s.normalDeg == null ? s : { ...s, compassDeg: norm(s.normalDeg + pl.rotation) })) },
    };
  });
}

/** Move a placement by metres east / north. */
export function nudge(pl: NewDevPlacement, eastM: number, northM: number): NewDevPlacement {
  return { ...pl, lat: pl.lat + northM / 110_540, lon: pl.lon + eastM / (111_320 * Math.cos((pl.lat * Math.PI) / 180)) };
}
