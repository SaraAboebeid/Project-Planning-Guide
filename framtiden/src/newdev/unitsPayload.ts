/* What the per-apartment EnergyPlus simulation needs (backend/newdev_multizone.py),
   built from the project: the model's buildings with their rooms and windows,
   the surroundings turned into the model's own frame, and every design option's
   layer build-ups (2026-12-02). */
import { effectiveHeatRecovery, outlineGeometry, type NewDevBuilding, type NewDevPlacement, type NewDevVariant } from "@planner/utils/newDevCalc";
import { ASSEMBLY_PARTS, energyPlusLayers, groundBPrime, type AssemblyPart } from "@planner/utils/newDevAssemblies";
import type { DesignInterior } from "@planner/api/client";
import type { Surroundings } from "./Building3D";
import { optionLayers } from "./layerPrices";

/** Buildings that came from a design model with rooms (only those can be simulated per apartment). */
export const unitBuildings = (buildings: NewDevBuilding[]) =>
  buildings.filter((b) => (b.model?.zones?.length ?? 0) > 0 && (b.model?.local?.length ?? 0) >= 3);

export function buildUnitsPayload(buildings: NewDevBuilding[], variants: NewDevVariant[],
  placements: Record<string, NewDevPlacement> | undefined, surroundings: Surroundings | null, weather: string) {
  const mb = unitBuildings(buildings);
  if (!mb.length || !variants.length) return null;
  const pl = placements?.[mb[0]!.model!.source];
  const rot = pl?.rotation ?? 0;
  const a = (rot * Math.PI) / 180;
  // Map coordinates → the model's own metres (the inverse of placeLocal).
  const toLocal = (lon: number, lat: number): [number, number] => {
    if (!pl) return [0, 0];
    const mx = 111_320 * Math.cos((pl.lat * Math.PI) / 180), my = 110_540;
    const xr = (lon - pl.lon) * mx, yr = (lat - pl.lat) * my;
    return [Math.round((xr * Math.cos(a) - yr * Math.sin(a)) * 100) / 100, Math.round((xr * Math.sin(a) + yr * Math.cos(a)) * 100) / 100];
  };
  const bPrime = groundBPrime(buildings.map((b) => outlineGeometry(b.ring)));
  const coldAttic = buildings.some((b) => !!b.model?.roof && !b.model.includeAttic);
  const layersOf = (v: NewDevVariant, p: AssemblyPart) => optionLayers(v, p, bPrime, coldAttic);
  return {
    weather,
    north_deg: rot,
    buildings: mb.map((b) => ({
      id: b.id, name: b.name, zones: b.model!.zones, windows: b.model!.windows ?? [], outline: b.model!.local,
      addons: (b.model!.addons ?? []).filter((x) => x.kind !== "railing"), include_attic: !!b.model!.includeAttic,
      zref: b.model!.zref ?? 0, eave: b.model!.roof?.z0 ?? b.floors * b.floorHeightM,
    })),
    context: pl && surroundings ? {
      buildings: surroundings.buildings.map((c) => ({ ring: c.ring.map(([lon, lat]) => toLocal(lon, lat)), height: Math.round(c.heightM * 10) / 10 })),
      trees: surroundings.trees.map((t) => { const [x, y] = toLocal(t.lon, t.lat); return { x, y, h: t.h, crown: t.crown }; }),
    } : {},
    options: variants.map((v) => ({
      id: v.id, name: v.name, frame: v.frameId, u_win: v.u.win, u: { wall: v.u.wall, roof: v.u.roof, floor: v.u.floor },
      infiltration_ach: v.infiltrationAch,
      ventilation_ach: v.ventilationAch, heat_recovery: effectiveHeatRecovery(v),
      layers: Object.fromEntries(ASSEMBLY_PARTS.map((p) => [p, energyPlusLayers(layersOf(v, p), p)])),
    })),
  };
}

/** The model's interior standing on one floor (its own walls, fittings, stairs) plus the shafts
 *  and lifts that run through every storey. */
export function floorInterior(b: NewDevBuilding, fl: number): DesignInterior[] {
  return (b.model?.interior ?? []).filter((it) => it.floor === fl || (it.floor == null && !it.attic && ["lift", "liftcar", "shaft"].includes(it.k)));
}

/** The daylight request for one floor of one building, every option (Step 3 and the report
 *  build it the same way, so the report finds Step 3's cached results). `b` must carry its interior. */
export function buildDaylightPayload(buildings: NewDevBuilding[], variants: NewDevVariant[],
  placements: Record<string, NewDevPlacement> | undefined, surroundings: Surroundings | null, b: NewDevBuilding, fl: number,
  inside: DesignInterior[] = floorInterior(b, fl)) {
  if (!variants.length) return null;
  const base = buildUnitsPayload(buildings, variants, placements, surroundings, "");
  if (!base) return null;
  return { buildings: base.buildings, context: base.context, north_deg: base.north_deg,
    target: { building_id: b.id, floor: fl }, interior: inside,
    options: variants.map((v) => daylightOptionInputs(buildings, v)) };
}

/** What daylight needs from an option (2026-12-03): how deep the window reveals are (the
 *  external wall's thickness) and how much light the glass lets through. Visible
 *  transmittance from the window U-value - typical values for clear low-e units
 *  (provisional: triple ≈ 0.62-0.68, double ≈ 0.72-0.78, varies by product). */
export function daylightOptionInputs(buildings: NewDevBuilding[], v: NewDevVariant) {
  const bPrime = groundBPrime(buildings.map((b) => outlineGeometry(b.ring)));
  const coldAttic = buildings.some((b) => !!b.model?.roof && !b.model.includeAttic);
  const wall = optionLayers(v, "wall", bPrime, coldAttic);
  const wallT = wall.reduce((a, l) => a + (l.thicknessMm || 0), 0) / 1000;
  const u = v.u.win;
  const vt = u <= 0.8 ? 0.62 : u <= 1.0 ? 0.68 : u <= 1.3 ? 0.72 : 0.78;
  return { id: v.id, wall_t: Math.round(wallT * 1000) / 1000, vt };
}
