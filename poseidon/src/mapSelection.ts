/* Buildings picked on the Poseidon Map (outline ids). "Continue" opens the
   Building Table for just these; the table reads the set live, so going back
   to the map and adding or unselecting buildings updates it. Kept for this
   browser session. */
import { useSyncExternalStore } from "react";

const KEY = "poseidon-map-selection-v1";
let sel: ReadonlySet<string> = load();
const subs = new Set<() => void>();

function load(): Set<string> {
  try { return new Set(JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[]); } catch { return new Set(); }
}
function set(next: Set<string>) {
  sel = next;
  try { sessionStorage.setItem(KEY, JSON.stringify([...next])); } catch { /* full or blocked: keep in memory */ }
  subs.forEach((f) => f());
}

export const useSelection = () =>
  useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => sel);

export function toggleSelected(id: string) {
  const n = new Set(sel);
  if (n.has(id)) n.delete(id); else n.add(id);
  set(n);
}
export function addSelected(ids: string[]) {
  const n = new Set(sel);
  ids.forEach((i) => n.add(i));
  set(n);
}
export function removeSelected(ids: string[]) {
  const n = new Set(sel);
  ids.forEach((i) => n.delete(i));
  set(n);
}
export const clearSelection = () => set(new Set());

/** Point-in-polygon (ray casting) on [lon, lat] / [lat, lng] pairs alike. */
export function inside(x: number, y: number, ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
