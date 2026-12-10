/* The buildings on the list (outline ids): picked on the Poseidon Map - in its
   own window or inside the Renovation Wizard's "Buildings & data" step - and
   shown in the wizard's table, which is ranked and planned in the later steps.
   One list for the whole Poseidon tool, saved in the Poseidon database
   (settings key "selection"), so every browser sees the same list and it
   survives closing the tab. Also: which building to show on the map ("focus",
   set by clicking a table row). */
import { useSyncExternalStore } from "react";
import { getSetting, putSetting } from "./stockStore";

const KEY = "selection";
const CACHE = "poseidon-selection-cache-v1";   // instant start; the server's copy wins once loaded
let sel: ReadonlySet<string> = new Set(readCache());
const subs = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function readCache(): string[] {
  try { return JSON.parse(localStorage.getItem(CACHE) ?? "[]") as string[]; } catch { return []; }
}
function emit() { subs.forEach((f) => f()); }
function set(next: Set<string>) {
  sel = next;
  try { localStorage.setItem(CACHE, JSON.stringify([...next])); } catch { /* full or blocked */ }
  emit();
  clearTimeout(timer);   // many quick clicks -> one save
  timer = setTimeout(() => { void putSetting(KEY, [...sel]).catch(() => {}); }, 400);
}

// The saved list, once per page load.
void getSetting<string[]>(KEY).then((v) => {
  if (!Array.isArray(v) || timer) return;      // nothing saved yet, or the user already changed it
  sel = new Set(v);
  try { localStorage.setItem(CACHE, JSON.stringify(v)); } catch { /* ignore */ }
  emit();
});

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

/* ── the building to show on the map (a table row was clicked) ── */
let focus: { ids: string[]; at: number } | null = null;
const focusSubs = new Set<() => void>();
export function showOnMap(ids: string[]) {
  focus = { ids, at: Date.now() };
  focusSubs.forEach((f) => f());
}
export const useFocus = () =>
  useSyncExternalStore((f) => { focusSubs.add(f); return () => { focusSubs.delete(f); }; }, () => focus);

/** Point-in-polygon (ray casting) on [lon, lat] / [lat, lng] pairs alike. */
export function inside(x: number, y: number, ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
