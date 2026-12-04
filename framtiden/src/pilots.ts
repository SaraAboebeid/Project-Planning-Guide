/* Pre-loaded planned projects (2026-12-02). The Jättesten pilot comes from the
   architect's Rhino model (Jattestensgatan_nya_byggnader_v6.3dm since 2026-12-03;
   v4 before), read once by backend/design_import.read_3dm into
   pilots/jattesten.json (+ jattesten_interior.json: walls, doors, stairs, lifts -
   loaded only when the 3D view needs it). It is saved as a project the first time
   Framtiden opens in a browser, unplaced: opening it starts "Move the model", and
   wherever the user leaves it is saved with it. */
import { useEffect, useMemo, useState } from "react";
import { api } from "@planner/api/client";
import { projectsBackend } from "@planner/utils/projectStore";
import { DEFAULT_NEW_DEV } from "@planner/store/wizard";
import type { NewDevBuilding, NewDevPlacement } from "@planner/utils/newDevCalc";
import type { NewDevState } from "@planner/store/wizard";
import type { DesignShape, DesignZone, DesignWindow, DesignInterior } from "@planner/api/client";
import { seCityId } from "@planner/config/countryNav";
import { applyPlacement } from "./placement";
import { FRAMTIDEN_CITY } from "./Shell";
import jattesten from "./pilots/jattesten.json";
import { ensureRenovationPilot } from "./renovation/jattesten";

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

/** Bumped when the bundled model changes: saved copies are refreshed from it. */
const PILOT_REV = 6;
/** Earlier file names of the same model (projects saved from them are the same project). */
const PILOT_SOURCES = new Set([PILOT.file_name, "Jattestensgatan_nya_byggnader_v4.3dm"]);
const isPilot = (b: NewDevBuilding) => !!b.model && PILOT_SOURCES.has(b.model.source);

/** A saved Jättesten from an older model version (2026-12-02: no roofs/apartments;
 *  v4: no corridors, no interior): refresh what comes from the model, keep the
 *  user's placement and choices. Null when nothing needs changing. */
export function upgradePilot(nd: Pick<NewDevState, "buildings" | "placements">): Pick<NewDevState, "buildings" | "placements"> | null {
  let changed = false;
  const placements = { ...(nd.placements ?? {}) };
  const buildings = nd.buildings.map((b) => {
    if (!isPilot(b) || b.model!.pilotRev === PILOT_REV) return b;
    const o = PILOT.outlines.find((x) => x.name === b.name);
    if (!o) return b;
    changed = true;
    const old = b.model!.source;
    if (old !== PILOT.file_name && placements[old] && !placements[PILOT.file_name]) {
      placements[PILOT.file_name] = placements[old]!;
      delete placements[old];
    }
    return { ...b, model: { ...b.model!, source: PILOT.file_name, pilotRev: PILOT_REV,
      heatedM2: o.heated_m2, atticM2: o.attic_m2, livingM2: o.living_m2, apartments: o.apartments ?? {},
      roof: o.roof, dormers: o.dormers, addons: o.addons, zones: o.zones, windows: o.windows, zref: o.zref } };
  });
  return changed ? { buildings, placements } : null;
}

type InteriorFile = { file_name: string; buildings: Record<string, DesignInterior[]> };
let interiorP: Promise<InteriorFile> | null = null;
/** The pilot buildings with their interior added (fetched once, ~0.5 MB, never saved
 *  into the project). Other buildings pass through unchanged. */
export function usePilotInterior(buildings: NewDevBuilding[]): NewDevBuilding[] {
  const wants = buildings.some((b) => isPilot(b) && !b.model!.interior);
  const [file, setFile] = useState<InteriorFile | null>(null);
  useEffect(() => {
    if (!wants || file) return;
    let alive = true;
    interiorP ??= import("./pilots/jattesten_interior.json").then((m) => (m.default ?? m) as unknown as InteriorFile);
    interiorP.then((f) => { if (alive) setFile(f); }).catch(() => { interiorP = null; });
    return () => { alive = false; };
  }, [wants, file]);
  return useMemo(() => (!file ? buildings : buildings.map((b) =>
    isPilot(b) && !b.model!.interior && file.buildings[b.name] ? { ...b, model: { ...b.model!, interior: file.buildings[b.name] } } : b)),
  [buildings, file]);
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
      source: src, pilotRev: PILOT_REV, heatedM2: o.heated_m2, atticM2: o.attic_m2, includeAttic: false, livingM2: o.living_m2,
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
  once ??= seed().catch(() => { /* a pilot that cannot be saved is not worth blocking the app */ })
    .then(() => ensureRenovationPilot()).catch(() => { /* same */ });
  return once;
}
