/* Where an opened project belongs in Framtiden (2026-12-04): a renovation project of the
   Framtiden renovation section, or a new development. The main planner's own renovation
   projects (no area model) still open there. */
import { useWizardStore } from "@planner/store/wizard";

export function routeForProject(step: number): string | null {
  const p = useWizardStore.getState().project;
  if (p.renovationArea) return `/renovate/${step || 1}`;
  if (p.buildingDevelopmentType === "new") return `/new/${step || 1}`;
  return null;
}
