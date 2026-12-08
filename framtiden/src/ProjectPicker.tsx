/* Switch project from inside the wizard: a dropdown of saved projects and a
   "+ New project" button (2026-12-02, next to the project name in Step 1).
   The current project is saved before switching, so nothing is lost. */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, Loader2 } from "lucide-react";
import { useT, useLang } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { projectsBackend } from "@planner/utils/projectStore";
import { openProject, saveProject } from "@planner/utils/projectSave";
import type { ProjectMeta } from "@planner/api/accounts";
import { FRAMTIDEN_CITY } from "./Shell";
import { ensurePilots } from "./pilots";
import { routeForProject } from "./renovation/route";
import { newRenovationProject } from "./renovation/jattesten";

/** The wizard re-mounts its step page on this event, so no half-done upload
 *  or selection from the previous project lingers. */
export const PROJECT_SWITCHED = "ft-project-switched";

/** kind: which wizard "+ New project" starts (new development or renovation). */
export default function ProjectPicker({ kind = "new" }: { kind?: "new" | "renovation" }) {
  const t = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const savedId = useWizardStore((s) => s.savedProject?.id ?? "");
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = () => ensurePilots().then(() => projectsBackend().list()).then(setProjects).catch(() => setProjects([]));
  useEffect(() => { void refresh(); }, [savedId]);

  /** Keep the current work: save it when it is a real project (has a name). */
  const keepCurrent = async () => {
    if (useWizardStore.getState().project.projectName?.trim()) await saveProject();
  };
  const switched = () => window.dispatchEvent(new Event(PROJECT_SWITCHED));

  const open = async (id: string) => {
    if (!id || id === savedId) return;
    setBusy(true); setNote(null);
    try {
      await keepCurrent();
      const step = await openProject(id);
      const to = routeForProject(step);
      if (!to) {
        setNote(t("This renovation project was made in the main planner - open it there."));
        return;
      }
      switched();
      navigate(to);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  const startNew = async () => {
    setBusy(true); setNote(null);
    try {
      await keepCurrent();
      const s = useWizardStore.getState();
      s.reset();
      if (kind === "renovation") s.setProject(newRenovationProject());
      else s.setProject({ country: "Sweden", city: FRAMTIDEN_CITY, projectType: "Renovation Planning", buildingDevelopmentType: "new" });
      switched();
      navigate(kind === "renovation" ? "/renovate/1" : "/new/1");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  const date = (iso: string) => new Date(iso).toLocaleDateString(lang === "sv" ? "sv-SE" : "en-GB", { day: "numeric", month: "short" });
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 8, flexWrap: "wrap" }}>
      <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12, color: "var(--muted)", minWidth: 260 }}>
        {t("Saved projects")}
        <select value={savedId} disabled={busy || !projects.length} onChange={(e) => void open(e.target.value)}
          style={{ padding: "7px 10px", borderRadius: 6, border: "1px solid var(--line-strong)", background: "#fff", fontSize: 13.5 }}>
          <option value="">{projects.length ? t("Open a saved project…") : t("No saved projects yet")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{`${p.name || t("Untitled project")} · ${date(p.updated_at)}`}</option>
          ))}
        </select>
      </label>
      <button className="ft-btn" onClick={() => void startNew()} disabled={busy} style={{ padding: "7px 14px" }}>
        {busy ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />} {t("New project")}
      </button>
      {note && <span style={{ fontSize: 12.5, color: "var(--warn)", alignSelf: "center" }}>{note}</span>}
    </div>
  );
}
