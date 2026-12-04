/* Framtiden's stand-in for Poseidon's stockStore (2026-12-04): what the copied engine
   modules need from it. Facade summaries live in the project (project.facadeDefects, as the
   planner's Step 2 keeps them); shared settings (heating-system and price assumptions) on the
   backend's /api/renovation/settings. */
import { useWizardStore } from "@planner/store/wizard";
import type { FacadeDefectSummary } from "./planner/types";

export const getState = () => ({ facade: (useWizardStore.getState().project.facadeDefects ?? {}) as Record<string, FacadeDefectSummary> });

export async function saveFacade(rowId: string, summary: FacadeDefectSummary | null) {
  const { project, setProject } = useWizardStore.getState();
  const all = { ...(project.facadeDefects ?? {}) } as Record<string, FacadeDefectSummary>;
  if (summary) all[rowId] = summary; else delete all[rowId];
  setProject({ facadeDefects: all as typeof project.facadeDefects });
}

export async function getSetting<T>(key: string): Promise<T | null> {
  try {
    const r = await fetch(`/api/renovation/settings/${encodeURIComponent(key)}`);
    if (!r.ok) return null;
    return ((await r.json()) as { value: T | null }).value;
  } catch { return null; }
}
export async function putSetting(key: string, value: unknown) {
  await fetch(`/api/renovation/settings/${encodeURIComponent(key)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }),
  });
}
