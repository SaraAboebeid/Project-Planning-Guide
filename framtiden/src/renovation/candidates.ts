/* A building found on the map, before it joins a renovation project (2026-12-07): the outline
   service's building (/newdev/existing) as Step 1's picking, area, neighbourhood and CSV list
   all use it. */
import { api } from "@planner/api/client";
import { seCityId } from "@planner/config/countryNav";
import { FRAMTIDEN_CITY } from "../Shell";
import { inside } from "./jattesten";

export type Candidate = { id: string; name: string; outline: [number, number][]; centroid: [number, number]; use?: string | null };
export const toCandidate = (b: { key: string; address: string | null; ring: [number, number][]; use_cat?: string | null }): Candidate => {
  const c = b.ring.reduce((a, p) => [a[0] + p[0] / b.ring.length, a[1] + p[1] / b.ring.length], [0, 0]);
  return { id: b.key, name: b.address ?? `${c[1].toFixed(5)}, ${c[0].toFixed(5)}`, outline: b.ring, centroid: [c[0], c[1]], use: b.use_cat ?? null };
};

type Box = { north: number; south: number; east: number; west: number };
/** Outlines in a box; a box with too many buildings for one request is split in four. */
export async function outlinesIn(b: Box, depth = 0): Promise<Candidate[]> {
  const out = await api.newDevExisting(b, seCityId(FRAMTIDEN_CITY));
  if (!out.too_many) return out.buildings.filter((x) => x.ring?.length > 2).map(toCandidate);
  if (depth >= 4) throw new Error("too many buildings");
  const mLat = (b.north + b.south) / 2, mLon = (b.east + b.west) / 2;
  const parts = await Promise.all([
    { ...b, south: mLat, west: mLon }, { ...b, south: mLat, east: mLon }, { ...b, north: mLat, west: mLon }, { ...b, north: mLat, east: mLon },
  ].map((q) => outlinesIn(q, depth + 1)));
  const seen = new Set<string>();
  return parts.flat().filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

/** The building at a point: the outline containing it, else the nearest (not an outbuilding) within 30 m. */
export async function buildingAt(lon: number, lat: number): Promise<Candidate | null> {
  const d = 0.0006;
  const cs = await outlinesIn({ north: lat + d, south: lat - d, east: lon + d * 1.9, west: lon - d * 1.9 });
  const hit = cs.find((c) => inside(lon, lat, c.outline));
  if (hit) return hit;
  const m = (c: Candidate) => Math.hypot((c.centroid[0] - lon) * 111_320 * Math.cos((lat * Math.PI) / 180), (c.centroid[1] - lat) * 110_540);
  const near = cs.filter((c) => c.use !== "komplement").sort((a, b) => m(a) - m(b))[0];
  return near && m(near) < 30 ? near : null;
}
