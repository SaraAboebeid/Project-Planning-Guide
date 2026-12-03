/* Pre-loaded planned projects (2026-12-02). The Jättesten pilot comes from the
   architect's Rhino model (Jattestensgatan_nya_byggnader_v4.3dm), read once by
   backend/design_import.read_3dm into pilots/jattesten.json. It is saved as a
   project the first time Framtiden opens in a browser, unplaced: opening it
   starts "Move the model", and wherever the user leaves it is saved with it. */
import { api } from "@planner/api/client";
import { projectsBackend } from "@planner/utils/projectStore";
import { DEFAULT_NEW_DEV } from "@planner/store/wizard";
import type { NewDevBuilding, NewDevPlacement } from "@planner/utils/newDevCalc";
import type { DesignShape, DesignZone, DesignWindow } from "@planner/api/client";
import { seCityId } from "@planner/config/countryNav";
import { applyPlacement } from "./placement";
import { FRAMTIDEN_CITY } from "./Shell";
import jattesten from "./pilots/jattesten.json";

const PILOT_NAME = "Jättesten";
/** Set once seeded, so a pilot the user deletes is not brought back. */
const SEEDED_FLAG = "ft-pilot-jattesten-v1";
/** Roughly Jättestensgatan, Biskopsgården - only a start; the user places it. */
const FALLBACK = { lat: 57.7246, lon: 11.9052 };

interface PilotOutline {
  id: string; name: string; local: [number, number][]; floors: number | null; floor_height_m: number | null;
  heated_m2: number | null; attic_m2: number | null; living_m2: number | null; apartments: Record<string, number> | null;
  roof_pitch_deg: number | null;
  sides: { normal_deg: number; length_m: number; wall_m2: number; window_m2: number; door_m2: number }[] | null;
  roof: DesignShape | null; dormers: DesignShape[]; addons: (DesignShape & { kind: "balcony" | "railing" | "deck" | "canopy" })[];
  zones: DesignZone[]; windows: DesignWindow[]; zref: number;
}
const PILOT = jattesten as unknown as { file_name: string; outlines: PilotOutline[]; context: [number, number][][] };

/** Jättesten saved before roofs, balconies, apartments and windows were read
 *  (2026-12-02): add them from the bundled model. Null when nothing needs adding. */
export function upgradePilotBuildings(buildings: NewDevBuilding[]): NewDevBuilding[] | null {
  let changed = false;
  const out = buildings.map((b) => {
    if (b.model?.source !== PILOT.file_name || (b.model.roof !== undefined && b.model.zones !== undefined)) return b;
    const o = PILOT.outlines.find((x) => x.name === b.name);
    if (!o) return b;
    changed = true;
    return { ...b, model: { ...b.model, roof: o.roof, dormers: o.dormers, addons: o.addons, zones: o.zones, windows: o.windows, zref: o.zref } };
  });
  return changed ? out : null;
}

async function startPoint(): Promise<{ lat: number; lon: number }> {
  try {
    const m = (await api.matchAddresses(["Jättestensgatan 9"], seCityId(FRAMTIDEN_CITY))).results[0];
    if (m?.lat != null && m.lon != null) return { lat: m.lat, lon: m.lon };
  } catch { /* fall back */ }
  return FALLBACK;
}

async function seed(): Promise<void> {
  try { if (localStorage.getItem(SEEDED_FLAG)) return; } catch { return; }
  const backend = projectsBackend();
  const list = await backend.list();
  if (list.some((p) => p.name === PILOT_NAME)) { try { localStorage.setItem(SEEDED_FLAG, "1"); } catch { /* */ } return; }

  const src = PILOT.file_name;
  const at = await startPoint();
  const placement: NewDevPlacement = { ...at, rotation: 0, context: PILOT.context, placed: false };
  const raw: NewDevBuilding[] = PILOT.outlines.map((o, i) => ({
    id: `pilot-jattesten-${i}`, name: o.name, ring: [], floors: o.floors ?? 5, floorHeightM: o.floor_height_m ?? 3.0,
    use: "bostad_flerfamilj",
    model: {
      source: src, heatedM2: o.heated_m2, atticM2: o.attic_m2, includeAttic: false, livingM2: o.living_m2,
      apartments: o.apartments ?? {}, roofPitchDeg: o.roof_pitch_deg, local: o.local,
      roof: o.roof, dormers: o.dormers, addons: o.addons, zones: o.zones, windows: o.windows, zref: o.zref,
      sides: (o.sides ?? []).map((s) => ({ compassDeg: s.normal_deg, normalDeg: s.normal_deg, lengthM: s.length_m,
        wallM2: s.wall_m2, windowM2: s.window_m2, doorM2: s.door_m2 })),
    },
  }));
  const buildings = applyPlacement(raw, src, placement);
  const project = {
    projectName: PILOT_NAME, country: "Sweden", city: FRAMTIDEN_CITY, projectType: "Renovation Planning",
    buildingDevelopmentType: "new", lat: at.lat, lon: at.lon,
    newDev: { ...DEFAULT_NEW_DEV, buildings, placements: { [src]: placement } },
  };
  await backend.create(PILOT_NAME, { version: 1, project, currentStep: 1 },
    { country: "Sweden", city: FRAMTIDEN_CITY, buildings: buildings.length, step: 1 });
  try { localStorage.setItem(SEEDED_FLAG, "1"); } catch { /* */ }
}

let once: Promise<void> | null = null;
/** Make sure the pilot projects exist (once per page load; never throws). */
export function ensurePilots(): Promise<void> {
  once ??= seed().catch(() => { /* a pilot that cannot be saved is not worth blocking the app */ });
  return once;
}
