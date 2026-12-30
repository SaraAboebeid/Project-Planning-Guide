/* Scenarios of the renovation plan (2026-12-10, user: "create my own scenario and save it and
   create another scenario and compare" - like a branch / pull request of the plan).

   - The PLAN is the Wizard's own choices (backend setting "measures", unchanged).
   - A scenario is a copy of the plan that stores only what it changes: building → part → measure
     code ("Heating" → system id). Every other choice follows the plan, also when the plan changes
     later. `buildings` = the buildings the scenario is about (the optimiser fills those; null = all
     flagged buildings).
   - The active scenario (per browser tab, sessionStorage) is what the whole Wizard shows and edits:
     Measures table and designer, climate goal, staged plan, report. "Plan" = no scenario.
   Saved in the backend setting "scenarios" (shared by everyone using this Poseidon install).

   2026-12-15 (user: "split the page by 2 … add more buildings … merge it back like a pull request"):
   - Only the Measures step shows a scenario, side by side with the plan; Steps 4–6 always use the plan.
   - `added`: buildings from the list (not flagged in the plan) that the scenario brings in.
   - `base`: the plan's measure for each part at the moment the scenario first changed it. If the
     plan has changed that part since, the merge shows it as a conflict and lets the user choose.
   - Merging copies the ticked changes into the plan (added buildings become flagged), removes them
     from the scenario and stamps it `merged`; the scenario itself is kept. */
/* 2026-12-17 (user: "create the scenario in step 1 … look at different buildings in the 2 scenarios and see
   what would cost me more or less"; "its own list … compare two different areas"):
   - `list`: the scenario's OWN building list (outline ids, like the plan's map selection). While such a
     scenario is open the Poseidon Map and the Wizard's Buildings & data edit this list, not the plan's.
   - Its measures are its own: a building starts with nothing chosen (not the plan's design). "Suggest"
     fills them on request.
   - Merging adds its buildings to the plan's list (flagged) and copies the ticked measures; where a
     building is in both with different measures, the merge window shows what would be overwritten.
   Scenarios without `list` work as before (a branch of the plan's flagged buildings). */
import { useEffect, useState } from "react";
import { getSetting, putSetting } from "./stockStore";

export type Choices = Record<string, Partial<Record<string, string>>>;
export interface Scenario {
  id: string;
  name: string;
  created: string;
  buildings: string[] | null;
  changes: Choices;
  added?: string[];
  base?: Choices;
  merged?: { at: string; parts: number; buildings: number } | null;
  /** Its own building list (outline ids); absent = the plan's flagged buildings (+ added). */
  list?: string[];
}

const KEY = "scenarios";
const ACTIVE_KEY = "poseidon-scenario";
let list: Scenario[] = [];
let loaded = false;
let active: string | null = sessionStorage.getItem(ACTIVE_KEY);
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
/** Called on every change of the scenarios or the open one (mapSelection.ts follows the open scenario's list). */
export function subscribeScenarios(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }

export async function loadScenarios(): Promise<void> {
  const v = await getSetting<Scenario[]>(KEY).catch(() => null);
  list = Array.isArray(v) ? v : [];
  // "Scenario 1, 2…" → "Option B, C…" (2026-12-29) → "Branch A, B…" (Main = the plan, 2026-12-30, user).
  const renamed = (n: string): string | null => {
    const m = /^(Option|Alternativ) ([B-Z])$/.exec(n);
    if (m) return `${m[1] === "Option" ? "Branch" : "Gren"} ${String.fromCharCode(m[2].charCodeAt(0) - 1)}`;
    return null;
  };
  let changed = false;
  for (const s of list) { const n = renamed(s.name); if (n && !list.some((x) => x.name === n)) { s.name = n; changed = true; } }
  if (list.some((s) => /^Scenario \d+$/.test(s.name))) {
    for (const s of list) if (/^Scenario \d+$/.test(s.name)) s.name = nextOptionName(list.map((x) => x.name));
    changed = true;
  }
  if (changed) void putSetting(KEY, list).catch(() => {});
  loaded = true;
  if (active && !list.some((s) => s.id === active)) setActiveScenario(null);
  emit();
}
const save = () => { void putSetting(KEY, list).catch(() => {}); emit(); };

export const scenarios = () => list;
/** The next free "Branch A", "Branch B"… (Main is the plan). Names are stored as shown, in the language in use. */
export function nextOptionName(taken: string[], t: (s: string, v?: Record<string, string | number>) => string = (s, v) => s.replace("{l}", String(v?.l))): string {
  for (let i = 0; i < 26; i++) {
    const l = String.fromCharCode(65 + i), n = t("Branch {l}", { l });
    if (!taken.includes(n) && !taken.includes(`Branch ${l}`) && !taken.includes(`Gren ${l}`)) return n;
  }
  return t("Branch {l}", { l: taken.length + 1 });
}
export const activeScenario = (): Scenario | null => (active ? list.find((s) => s.id === active) ?? null : null);
export function setActiveScenario(id: string | null) {
  active = id;
  if (id) sessionStorage.setItem(ACTIVE_KEY, id); else sessionStorage.removeItem(ACTIVE_KEY);
  emit();
}

export function createScenario(name: string, buildings: string[] | null, from?: Scenario | null, ownList?: string[]): Scenario {
  const s: Scenario = {
    id: `s${Date.now().toString(36)}`, name: name.trim() || "Scenario", created: new Date().toISOString(),
    buildings, changes: from ? JSON.parse(JSON.stringify(from.changes)) : {},
    ...(ownList ? { list: [...ownList] } : {}),
  };
  list = [...list, s];
  save();
  return s;
}
export function renameScenario(id: string, name: string) {
  list = list.map((s) => (s.id === id ? { ...s, name: name.trim() || s.name } : s));
  save();
}
export function deleteScenario(id: string) {
  list = list.filter((s) => s.id !== id);
  if (active === id) setActiveScenario(null);
  save();
}
/** Set parts of buildings in a scenario: rowId → part → code. `plan` = the plan's choices now,
 *  remembered per part the first time the scenario changes it (to spot merge conflicts). */
export function setScenarioChoices(id: string, byRow: Choices, plan: Choices = {}) {
  list = list.map((s) => {
    if (s.id !== id) return s;
    const changes = { ...s.changes };
    const base: Choices = { ...(s.base ?? {}) };
    for (const [rowId, parts] of Object.entries(byRow)) {
      changes[rowId] = { ...(changes[rowId] ?? {}), ...parts };
      const b = { ...(base[rowId] ?? {}) };
      for (const part of Object.keys(parts)) if (!(part in b)) b[part] = plan[rowId]?.[part] ?? "";
      base[rowId] = b;
    }
    return { ...s, changes, base };
  });
  save();
}
/** Replace a scenario's own building list (outline ids). */
export function setScenarioList(id: string, ids: string[]) {
  list = list.map((s) => (s.id !== id ? s : { ...s, list: [...ids] }));
  save();
}
/** Bring buildings from the list into a scenario (not flagged in the plan). */
export function addScenarioBuildings(id: string, rowIds: string[]) {
  list = list.map((s) => (s.id !== id ? s : { ...s, added: [...new Set([...(s.added ?? []), ...rowIds])] }));
  save();
}
/** Take an added building out of the scenario again (its changes go too). */
export function removeScenarioBuilding(id: string, rowId: string) {
  list = list.map((s) => {
    if (s.id !== id) return s;
    const changes = { ...s.changes }, base = { ...(s.base ?? {}) };
    delete changes[rowId]; delete base[rowId];
    return { ...s, changes, base, added: (s.added ?? []).filter((x) => x !== rowId) };
  });
  save();
}
/** After a merge: the merged parts and buildings are in the plan now, so the scenario drops them. */
export function markScenarioMerged(id: string, parts: { rowId: string; part: string }[], buildings: string[]) {
  list = list.map((s) => {
    if (s.id !== id) return s;
    if (s.list) return { ...s, merged: { at: new Date().toISOString(), parts: parts.length, buildings: buildings.length } };
    const changes: Choices = JSON.parse(JSON.stringify(s.changes));
    const base: Choices = JSON.parse(JSON.stringify(s.base ?? {}));
    for (const { rowId, part } of parts) {
      delete changes[rowId]?.[part]; delete base[rowId]?.[part];
      if (changes[rowId] && !Object.keys(changes[rowId]!).length) delete changes[rowId];
      if (base[rowId] && !Object.keys(base[rowId]!).length) delete base[rowId];
    }
    return { ...s, changes, base, added: (s.added ?? []).filter((x) => !buildings.includes(x)),
      merged: { at: new Date().toISOString(), parts: parts.length, buildings: buildings.length } };
  });
  save();
}
/** Back to the plan for a building (all its parts) in a scenario. */
export function resetScenarioBuilding(id: string, rowId: string) {
  list = list.map((s) => {
    if (s.id !== id) return s;
    const changes = { ...s.changes };
    delete changes[rowId];
    return { ...s, changes };
  });
  save();
}

/** Re-render on any change (and load once). */
export function useScenarios(): { list: Scenario[]; active: Scenario | null; loaded: boolean } {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    if (!loaded) void loadScenarios();
    return () => { listeners.delete(l); };
  }, []);
  return { list, active: activeScenario(), loaded };
}
