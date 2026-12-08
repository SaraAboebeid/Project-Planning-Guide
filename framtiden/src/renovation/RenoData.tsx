/* Renovation Step 3 - facades and prioritisation (2026-12-04; 2026-12-07: the building data
   table moved to Step 1 and the energy baseline to Step 2, so this step ranks the buildings on
   the energy model's result). Which buildings to renovate first: the priority ranking with a
   verdict per part, and facade defect detection (its counts are the ranking's facade criterion). */
import { useT } from "@planner/i18n";
import { Notice } from "../newdev/shared";
import { useRenovation } from "./model";
import PrioritySection from "./PrioritySection";
import FacadeSection from "./FacadeSection";

export default function RenoData() {
  const t = useT();
  const m = useRenovation();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 3 })}</div>
        <h1 className="ft-h1">{t("Facades and prioritisation")}</h1>
        <p className="ft-lead">{t("Which buildings to renovate first: a ranking on each building's energy need (from the baseline), its facade condition and its age and size, with what each part needs. Inspect the facades from Street View or your own photos to add their condition to the ranking.")}</p>
      </header>
      {m.error && <Notice tone="warn">{t("The buildings' data could not be loaded from the server ({e}).", { e: m.error })}</Notice>}
      <PrioritySection m={m} />
      <FacadeSection rows={m.rows} order={m.ranked.map(({ r }) => r.id)} />
    </div>
  );
}
