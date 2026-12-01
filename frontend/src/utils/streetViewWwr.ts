/* Window share (glazed fraction) of each wall, read automatically for the
   buildings selected in Step 3 (2026-12-01): Google Street View first, then
   Google's photorealistic 3D city model (utils/cesiumFacade.ts) for walls Street
   View can't see, then the typical value for the building type.

   Before this, a wall only got a measured share when someone opened the Step 2
   façade panel, so most buildings ran on the typical value for their use
   (20 % for apartment blocks). Now Step 3 fetches the four sides of every
   selected building itself:

     /api/streetview/facade  → the whole wall, straightened, from the panoramas
                               that face it (backend/streetview_rectify.py)
     /api/estimate-wwr       → the vision model's glazed share of that photo

   Results land in project.facadeWwr exactly where the façade panel puts them,
   so the Step 3 baseline, the Step 4 packages and the window costs all use them.
   Walls with no clear view (back yards, trees, no Street View car) keep the
   typical value and are remembered in project.facadeWwrTried, so they are not
   fetched again on every visit. */

import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useWizardStore, FACADE_ORIENTATIONS, type FacadeOrientation } from "../store/wizard";
import { captureWallFrom3D } from "./cesiumFacade";

/** Coarser than this and the photo cannot show the windows, so the vision model
 *  would be guessing from the building type. Looser than the façade panel's
 *  35 mm/px, which is about seeing cracks: a 1.2 m window is still ~20 px wide
 *  at 60 mm/px (2026-12-01: 35 threw away most inner-city walls at 36-53 mm/px). */
const LOW_DETAIL_MM_PER_PX = 60;
/** Buildings read at once: each wall is several Google requests plus a vision call. */
const CONCURRENT_BUILDINGS = 3;

/** A vision reading worth more than the typical value: the model saw the
 *  windows (not "low" confidence, which is also what its building-type guess and
 *  the backend's no-model fallback report) and at least 40 % of the wall -
 *  façades repeat their windows floor by floor, so 40 % reads the whole wall
 *  (tested 2026-12-01: 45 %-visible Kungsgatan read 24 %, plausible). A 0 % or
 *  100 % share means it saw no facade at all. */
export function isUsableWwrReading(r: { wwr?: number; confidence?: string; facade_visible?: number | null } | null | undefined): boolean {
  const pct = Number(r?.wwr);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return false;
  if ((r?.confidence ?? "low") === "low") return false;
  return r?.facade_visible == null || r.facade_visible >= 40;
}

export interface WwrTarget { key: string; lat: number | null | undefined; lon: number | null | undefined; address?: string | null }

/** Compass side a wall faces, from its outward normal (degrees from north). */
function sideOf(normalDeg: number): FacadeOrientation {
  return FACADE_ORIENTATIONS[Math.floor((((normalDeg % 360) + 360 + 45) % 360) / 90)]!;
}

function walls(key: string) {
  const p = useWizardStore.getState().project;
  return { measured: p.facadeWwr?.[key] ?? {}, tried: p.facadeWwrTried?.[key] ?? {} };
}
function sidesToRead(key: string): FacadeOrientation[] {
  const { measured, tried } = walls(key);
  return FACADE_ORIENTATIONS.filter((d) => !measured[d] && !tried[d]);
}

function storeMeasured(key: string, side: FacadeOrientation, wwr: number, confidence: string, source?: string) {
  const s = useWizardStore.getState();
  const all = { ...(s.project.facadeWwr ?? {}) };
  if (all[key]?.[side]) return;                    // a façade-panel photo got there first
  all[key] = { ...(all[key] ?? {}), [side]: { wwr, confidence, source: source ?? "streetview", at: new Date().toISOString() } };
  s.setProject({ facadeWwr: all });
}
function storeTried(key: string, side: FacadeOrientation, why: string) {
  const s = useWizardStore.getState();
  const all = { ...(s.project.facadeWwrTried ?? {}) };
  all[key] = { ...(all[key] ?? {}), [side]: why };
  s.setProject({ facadeWwrTried: all });
}

const jpeg = (b64: string) => new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" });

/* Both sources hand back the wall they actually aimed at. Their wall finders
   accept walls up to 60° off the requested side, so "east" can come back as the
   north wall: the reading is filed under the side the wall REALLY faces (the
   energy model gives each wall the share for its own side). "measured" means
   the requested side itself got a value. */
type Outcome = "measured" | "miss";

async function fromStreetView(b: WwrTarget, side: FacadeOrientation, country: string): Promise<Outcome> {
  try {
    const res = await api.streetviewFacade(b.lat!, b.lon!, side, country);
    const facing = res.facade.aimed_at === "footprint_wall" ? sideOf(res.facade.normal_deg) : side;
    if ((res.mm_per_px ?? Infinity) > LOW_DETAIL_MM_PER_PX) return "miss";
    if (facing !== side && walls(b.key).measured[facing]) return "miss";
    const shot = res.images[0];
    if (!shot) return "miss";
    const est = await api.estimateWwr(jpeg(shot.b64), facing, { address: b.address ?? undefined });
    if (!isUsableWwrReading(est)) return "miss";
    storeMeasured(b.key, facing, Number(est.wwr) / 100, est.confidence ?? "unknown", "streetview");
    return facing === side ? "measured" : "miss";
  } catch {
    return "miss";   // no panorama near the wall, every view blocked, or Google said no
  }
}

async function from3DModel(b: WwrTarget, side: FacadeOrientation, country: string): Promise<Outcome> {
  try {
    const wall = await api.facadeWall(b.lat!, b.lon!, side, country);
    const facing = sideOf(wall.normal_deg);
    if (walls(b.key).measured[facing]) return "miss";
    const b64 = await captureWallFrom3D({ lat: wall.lat, lon: wall.lon, normalDeg: wall.normal_deg,
      widthM: wall.width_m, heightM: wall.height_m ?? 12 });
    if (!b64) return "miss";
    const est = await api.estimateWwr(jpeg(b64), facing, { address: b.address ?? undefined });
    if (!isUsableWwrReading(est)) return "miss";
    storeMeasured(b.key, facing, Number(est.wwr) / 100, est.confidence ?? "unknown", "3d_model");
    return facing === side ? "measured" : "miss";
  } catch {
    return "miss";   // no outline / no wall facing this side, or the 3D model is unavailable
  }
}

async function readBuilding(b: WwrTarget, country: string, stopped: () => boolean, onWall: () => void) {
  if (b.lat == null || b.lon == null) return;
  for (const side of sidesToRead(b.key)) {
    if (stopped()) return;
    // Street View first (sharpest), then the 3D city model (sees every side,
    // coarser); a side neither can read keeps the typical value. Another side's
    // capture may already have filled this one in.
    if (!walls(b.key).measured[side]
        && (await fromStreetView(b, side, country)) === "miss"
        && !stopped() && !walls(b.key).measured[side]
        && (await from3DModel(b, side, country)) === "miss"
        && !walls(b.key).measured[side]) {
      storeTried(b.key, side, "no_view");
    }
    onWall();
  }
}

/** Reads every not-yet-read wall of `targets` from Street View while `enabled`.
 *  Returns progress in walls, and stop / retry controls. */
export function useStreetViewWwr(targets: WwrTarget[], country: string, enabled: boolean) {
  const [state, setState] = useState<{ running: boolean; done: number; total: number }>({ running: false, done: 0, total: 0 });
  const stopRef = useRef(false);
  const [runId, setRunId] = useState(0);
  const sig = targets.map((t) => `${t.key}@${t.lat},${t.lon}`).join("|");

  useEffect(() => {
    if (!enabled) return;
    const todo = targets.filter((t) => t.lat != null && t.lon != null && sidesToRead(t.key).length > 0);
    const total = todo.reduce((n, t) => n + sidesToRead(t.key).length, 0);
    if (!total) { setState({ running: false, done: 0, total: 0 }); return; }
    let cancelled = false;
    stopRef.current = false;
    const stopped = () => cancelled || stopRef.current;
    let done = 0;
    setState({ running: true, done: 0, total });
    const queue = [...todo];
    const worker = async () => {
      while (queue.length && !stopped()) {
        const b = queue.shift()!;
        await readBuilding(b, country, stopped, () => { done += 1; if (!cancelled) setState({ running: true, done, total }); });
      }
    };
    void Promise.all(Array.from({ length: CONCURRENT_BUILDINGS }, worker))
      .finally(() => { if (!cancelled) setState({ running: false, done, total }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, country, enabled, runId]);

  return {
    ...state,
    stop: () => { stopRef.current = true; },
    /** Forget the walls that had no clear view and try them again. */
    retry: () => {
      const s = useWizardStore.getState();
      const tried = { ...(s.project.facadeWwrTried ?? {}) };
      for (const t of targets) delete tried[t.key];
      s.setProject({ facadeWwrTried: tried });
      setRunId((n) => n + 1);
    },
  };
}
