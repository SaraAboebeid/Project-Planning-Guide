/* The buildings on the list (outline ids): picked on the Poseidon Map - in its
   own window or inside the Renovation Wizard's "Buildings & data" step - and
   shown in the wizard's table, which is ranked and planned in the later steps.
   One list for the whole Poseidon tool, saved in the Poseidon database
   (settings key "selection"), so every browser sees the same list and it
   survives closing the tab. Also: which building to show on the map ("focus",
   set by clicking a table row). */
import { useSyncExternalStore } from "react";
import { getSetting, putSetting } from "./stockStore";
import { activeScenario, scenarios, setScenarioList, subscribeScenarios } from "./scenarios";

/* 2026-12-17: a scenario can have its own building list. While one is open, the map and the Wizard's
   Buildings & data show and edit THAT list ("target"); the plan's list stays as it was (usePlanSelection). */

const KEY = "selection";
const CACHE = "poseidon-selection-cache-v1";   // instant start; the server's copy wins once loaded
let planSel: ReadonlySet<string> = new Set(readCache());
let sel: ReadonlySet<string> = planSel;
let target: string | null = null;     // the open scenario whose own list is edited; null = the plan
const subs = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function readCache(): string[] {
  try { return JSON.parse(localStorage.getItem(CACHE) ?? "[]") as string[]; } catch { return []; }
}
function emit() { subs.forEach((f) => f()); }
function set(next: Set<string>) {
  sel = next;
  if (target) { emit(); setScenarioList(target, [...next]); return; }
  planSel = next;
  try { localStorage.setItem(CACHE, JSON.stringify([...next])); } catch { /* full or blocked */ }
  emit();
  clearTimeout(timer);   // many quick clicks -> one save
  timer = setTimeout(() => { void putSetting(KEY, [...planSel]).catch(() => {}); }, 400);
}

// The saved list, once per page load.
void getSetting<string[]>(KEY).then((v) => {
  if (!Array.isArray(v) || timer) return;      // nothing saved yet, or the user already changed it
  planSel = new Set(v);
  if (!target) sel = planSel;
  try { localStorage.setItem(CACHE, JSON.stringify(v)); } catch { /* ignore */ }
  emit();
});

/** Follow the open scenario: its own list when it has one, else the plan's. */
function follow() {
  const sc = activeScenario();
  const want = sc?.list ? sc.id : null;
  if (want === target) return;
  target = want;
  sel = want ? new Set(scenarios().find((s) => s.id === want)?.list ?? []) : planSel;
  emit();
}
subscribeScenarios(follow);

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
/** The list being edited: the open scenario's own list, else the plan's. */
export const useSelection = () => useSyncExternalStore(subscribe, () => sel);
/** Always the plan's list (what the Wizard's plan, flags and report use). */
export const usePlanSelection = () => useSyncExternalStore(subscribe, () => planSel);
/** The scenario whose own list is being edited, or null for the plan. */
export const useSelectionTarget = () => useSyncExternalStore(subscribe, () => target);
/** Put buildings on the PLAN's list, whatever list is being edited (merging a scenario). */
export function addPlanSelected(ids: string[]) {
  const n = new Set(planSel);
  ids.forEach((i) => n.add(i));
  planSel = n;
  if (!target) sel = n;
  try { localStorage.setItem(CACHE, JSON.stringify([...n])); } catch { /* ignore */ }
  emit();
  clearTimeout(timer);
  timer = setTimeout(() => { void putSetting(KEY, [...planSel]).catch(() => {}); }, 400);
}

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
