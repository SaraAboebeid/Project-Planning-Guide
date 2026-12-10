/* Scenarios of the renovation plan (2026-12-10, user: "create my own scenario and save it and
   create another scenario and compare" - like a branch / pull request of the plan).

   - The PLAN is the Wizard's own choices (backend setting "measures", unchanged).
   - A scenario is a copy of the plan that stores only what it changes: building → part → measure
     code ("Heating" → system id). Every other choice follows the plan, also when the plan changes
     later. `buildings` = the buildings the scenario is about (the optimiser fills those; null = all
     flagged buildings).
   - The active scenario (per browser tab, sessionStorage) is what the whole Wizard shows and edits:
     Measures table and designer, climate goal, staged plan, report. "Plan" = no scenario.
   Saved in the backend setting "scenarios" (shared by everyone using this Poseidon install). */
import { useEffect, useState } from "react";
import { getSetting, putSetting } from "./stockStore";

export type Choices = Record<string, Partial<Record<string, string>>>;
export interface Scenario {
  id: string;
  name: string;
  created: string;
  buildings: string[] | null;
  changes: Choices;
}

const KEY = "scenarios";
const ACTIVE_KEY = "poseidon-scenario";
let list: Scenario[] = [];
let loaded = false;
let active: string | null = sessionStorage.getItem(ACTIVE_KEY);
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export async function loadScenarios(): Promise<void> {
  const v = await getSetting<Scenario[]>(KEY).catch(() => null);
  list = Array.isArray(v) ? v : [];
  loaded = true;
  if (active && !list.some((s) => s.id === active)) setActiveScenario(null);
  emit();
}
const save = () => { void putSetting(KEY, list).catch(() => {}); emit(); };

export const scenarios = () => list;
export const activeScenario = (): Scenario | null => (active ? list.find((s) => s.id === active) ?? null : null);
export function setActiveScenario(id: string | null) {
  active = id;
  if (id) sessionStorage.setItem(ACTIVE_KEY, id); else sessionStorage.removeItem(ACTIVE_KEY);
  emit();
}

export function createScenario(name: string, buildings: string[] | null, from?: Scenario | null): Scenario {
  const s: Scenario = {
    id: `s${Date.now().toString(36)}`, name: name.trim() || "Scenario", created: new Date().toISOString(),
    buildings, changes: from ? JSON.parse(JSON.stringify(from.changes)) : {},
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
/** Set parts of buildings in a scenario: rowId → part → code. */
export function setScenarioChoices(id: string, byRow: Choices) {
  list = list.map((s) => {
    if (s.id !== id) return s;
    const changes = { ...s.changes };
    for (const [rowId, parts] of Object.entries(byRow)) changes[rowId] = { ...(changes[rowId] ?? {}), ...parts };
    return { ...s, changes };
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
