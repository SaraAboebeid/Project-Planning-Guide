/* Projects (2026-12-30, user): a named piece of work - the building list (Option A), Options B, C…,
   saved designs, priorities, temporary housing, assumptions, staged-plan settings and prices.
   Projects are shared by everyone using this Poseidon install; which one is OPEN is per browser.
   The server keeps the project's settings under "p:<id>:<key>" and one version a day (the state
   before that day's first change), so a bad day can be undone. Building facts (Building Table,
   renovation history, façade inspections) and the Material Bank are shared by all projects. */
import { useSyncExternalStore } from "react";

export interface Project {
  id: string; name: string; created_at: string; updated_at: string; archived: boolean;
  buildings: number; options: number; designed: number;
}
export interface ProjectVersion { label: string; created_at: string; buildings: number; options: number; designed: number }

/** Settings keys that belong to the open project (the rest are shared). Must match PROJECT_KEYS on the server. */
export const PROJECT_KEYS = new Set(["selection", "scenarios", "measures", "flagged", "wizard-scope", "designer-builds",
  "temp-housing", "staged-settings", "assumptions", "priority-weights", "hvac-assumptions", "heat-price", "el-price"]);

const LS = "poseidon-project";
const API = "/api/poseidon/projects";

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init ? { ...init, headers: { "Content-Type": "application/json" } } : undefined);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`);
  return r.json() as Promise<T>;
}
export const listProjects = () => call<Project[]>(API);
export const createProject = (name: string, copyFrom?: string) =>
  call<Project>(API, { method: "POST", body: JSON.stringify({ name, copy_from: copyFrom ?? null }) });
export const patchProject = (id: string, p: { name?: string; archived?: boolean }) =>
  call<Project>(`${API}/${id}`, { method: "PATCH", body: JSON.stringify(p) });
export const deleteProject = (id: string) => call<{ deleted: string }>(`${API}/${id}`, { method: "DELETE" });
export const projectVersions = (id: string) => call<ProjectVersion[]>(`${API}/${id}/versions`);
export const restoreVersion = (id: string, label: string) =>
  call<Project>(`${API}/${id}/restore`, { method: "POST", body: JSON.stringify({ label }) });

let current: Project | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

/** The open project: the one this browser had open, else the most recently changed one, else a new one. */
export const projectReady: Promise<Project> = (async () => {
  let want: string | null = null;
  try { want = localStorage.getItem(LS); } catch { /* storage blocked */ }
  const list = await listProjects().catch(() => [] as Project[]);
  let p = list.find((x) => x.id === want && !x.archived) ?? list.find((x) => !x.archived);
  if (!p) p = await createProject("My first project");
  try { localStorage.setItem(LS, p.id); } catch { /* ignore */ }
  current = p; emit();
  return p;
})();

export const currentProject = () => current;
export const useProject = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => current);
/** Call after renaming the open project, so titles follow. */
export function projectRenamed(p: Project) { if (current?.id === p.id) { current = p; emit(); } }

/** The settings key on the server: project keys go into the open project. */
export async function scopedKey(key: string): Promise<string> {
  return PROJECT_KEYS.has(key) ? `p:${(await projectReady).id}:${key}` : key;
}

/** Open another project: the page reloads so every list, option and design comes from that project. */
export function openProject(id: string) {
  try {
    localStorage.setItem(LS, id);
    localStorage.removeItem("poseidon-selection-cache-v1");   // the instant-start copy belongs to the old project
    for (const k of ["poseidon-scenario", "poseidon-wizard-step", "poseidon-design-building"]) sessionStorage.removeItem(k);
    sessionStorage.setItem("poseidon-open-wizard", "1");    // Desktop opens the Wizard after the reload
  } catch { /* ignore */ }
  setTimeout(() => location.reload(), 600);   // lets the last quick saves (0.4 s) reach the server first
}
