/* Existing buildings and trees around a new development (2026-12-02): shown in
   the 3D designer (Step 2) and used as shading in the per-apartment
   simulation (Step 3). */
import { useEffect, useMemo, useState } from "react";
import { api, type NewDevContext } from "@planner/api/client";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import type { Surroundings } from "./Building3D";

/** Point in polygon (ring of [lon, lat]). */
function inside(pt: [number, number], ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!, [xj, yj] = ring[j]!;
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const centroid = (r: [number, number][]): [number, number] => [r.reduce((a, p) => a + p[0], 0) / r.length, r.reduce((a, p) => a + p[1], 0) / r.length];

/** Existing buildings and trees within ~150 m of the new buildings, minus what the
 *  development removes or stands on. */
export function useSurroundings(buildings: NewDevBuilding[], demolished: string[], cityId: string | null):
  { data: Surroundings | null; source: string | null; status: "loading" | "ok" | "error"; error: string | null; bbox: string; retry: () => void } {
  const [raw, setRaw] = useState<NewDevContext | null>(null);
  const [status, setStatus] = useState<"loading" | "ok" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const bbox = useMemo(() => {
    // Only real coordinates (a building not yet placed has an empty or partial ring).
    const pts = buildings.flatMap((b) => b.ring).filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]));
    if (!pts.length) return null;
    const lat = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    const pad = 150, dLat = pad / 110_540, dLon = pad / (111_320 * Math.cos((lat * Math.PI) / 180));
    const r4 = (x: number) => Math.round(x * 1e4) / 1e4;   // stable key: small edits don't refetch
    return { north: r4(Math.max(...pts.map((p) => p[1])) + dLat), south: r4(Math.min(...pts.map((p) => p[1])) - dLat),
             east: r4(Math.max(...pts.map((p) => p[0])) + dLon), west: r4(Math.min(...pts.map((p) => p[0])) - dLon) };
  }, [buildings]);
  const key = bbox ? JSON.stringify(bbox) : "";
  useEffect(() => {
    if (!bbox) { setRaw(null); return; }
    let alive = true, timer = 0;
    // Try a few times: the backend may be starting up (it loads the tree layer on first use).
    const go = (n: number) => {
      setStatus("loading");
      api.newDevContext(bbox, cityId)
        .then((r) => { if (alive) { setRaw(r); setStatus("ok"); } })
        .catch((e) => {
          if (!alive) return;
          console.warn("Surroundings request failed", bbox, e);
          setErrMsg(`${e instanceof Error ? e.message : String(e)}`.slice(0, 160));
          if (n < 3) timer = window.setTimeout(() => go(n + 1), 3000 * (n + 1));
          else setStatus("error");
        });
    };
    go(0);
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, cityId, attempt]);
  const data = useMemo(() => {
    if (!raw) return null;
    const gone = new Set(demolished);
    const onSite = (pt: [number, number]) => buildings.some((b) => inside(pt, b.ring));
    // An existing building that overlaps a new one at all is being replaced: any corner of either
    // inside the other (centre-only missed old blocks that the new ones only partly cover).
    const overlaps = (ring: [number, number][]) => onSite(centroid(ring)) || ring.some((p) => onSite(p))
      || buildings.some((b) => b.ring.some((p) => inside(p, ring)));
    return {
      buildings: raw.buildings.filter((e) => !gone.has(e.key) && e.ring.length >= 3 && !overlaps(e.ring))
        .map((e) => ({ ring: e.ring, heightM: e.height_m ?? (e.floors ? e.floors * 3 : 9) })),
      trees: raw.trees.filter((t) => !onSite([t.lon, t.lat])),
    };
  }, [raw, demolished, buildings]);
  return { data, source: raw?.tree_source ?? null, status, error: errMsg, bbox: key, retry: () => setAttempt((a) => a + 1) };
}
