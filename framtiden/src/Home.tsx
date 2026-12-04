/* Home: start a new development (in this app) or a renovation (the main
   planner, until those steps are rebuilt here), and reopen saved projects. */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Building2, Hammer, FolderOpen, Loader2 } from "lucide-react";
import { useT, useLang } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { projectsBackend } from "@planner/utils/projectStore";
import { openProject } from "@planner/utils/projectSave";
import type { ProjectMeta } from "@planner/api/accounts";
import { FRAMTIDEN_CITY } from "./Shell";
import { ensurePilots } from "./pilots";
import { routeForProject } from "./renovation/route";
import { newRenovationProject } from "./renovation/jattesten";

export default function Home() {
  const t = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const reset = useWizardStore((s) => s.reset);
  const setProject = useWizardStore((s) => s.setProject);
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    ensurePilots().then(() => projectsBackend().list()).then((l) => { if (alive) setProjects(l); }).catch(() => { if (alive) setProjects([]); });
    return () => { alive = false; };
  }, []);

  const startNew = () => {
    reset();
    setProject({ country: "Sweden", city: FRAMTIDEN_CITY, projectType: "Renovation Planning", buildingDevelopmentType: "new" });
    navigate("/new/1");
  };

  /** A new renovation project: buildings are chosen on the map in Step 1 (saved ones, such
   *  as Jättesten with its area model, open from the list below). */
  const startRenovation = async () => {
    reset();
    setProject(newRenovationProject());
    navigate("/renovate/1");
  };

  const open = async (p: ProjectMeta) => {
    setOpening(p.id); setNote(null);
    try {
      const step = await openProject(p.id);
      const to = routeForProject(step);
      if (to) navigate(to);
      else setNote(t("This renovation project was made in the main planner - open it there."));
    } finally { setOpening(null); }
  };
  const date = (iso: string) => new Date(iso).toLocaleDateString(lang === "sv" ? "sv-SE" : "en-GB", { day: "numeric", month: "short", year: "numeric" });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 40 }}>
      <section className="ft-hero">
        <div>
          <div className="ft-eyebrow">Framtiden Byggutveckling</div>
          <h1 className="ft-hero-title">{t("Plan new homes and renovations on real data")}</h1>
          <p className="ft-lead">
            {t("Draw or upload the buildings, remove what they replace, and compare ways to build them by energy, carbon and cost - with Gothenburg's buildings, energy declarations, weather and Boverket's climate data behind every figure.")}
          </p>
        </div>
        <div className="ft-start">
          <button className="ft-start-card" onClick={startNew}>
            <Building2 size={26} color="var(--accent)" strokeWidth={1.6} />
            <h3>{t("Add a planned project")}</h3>
            <p>{t("Upload the architect's model (Rhino, IFC or DXF) or draw the buildings, then compare ways to build them: Wikells constructions and ventilation, energy against the building regulations, carbon and cost over 50 years, and a report.")}</p>
            <span className="ft-go">{t("Start")} <ArrowRight size={15} /></span>
          </button>
          <button className="ft-start-card" onClick={() => void startRenovation()}>
            <Hammer size={26} color="var(--accent)" strokeWidth={1.6} />
            <h3>{t("Plan a renovation")}</h3>
            <p>{t("Existing buildings anywhere in Gothenburg: building data and condition, the energy baseline, renovation measures and packages with Wikells prices, a 10-year staged plan and a report.")}</p>
            <span className="ft-go">{t("Start")} <ArrowRight size={15} /></span>
          </button>
        </div>
      </section>

      <section className="ft-card">
        <div style={{ display: "flex", alignItems: "center", marginBottom: 10 }}>
          <h2 className="ft-h2">{t("Saved projects")}</h2>
        </div>
        {note && <div className="ft-notice ft-notice-info" style={{ marginBottom: 10 }}>{note}</div>}
        {projects == null ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--muted)" }}><Loader2 size={14} className="animate-spin" /></div>
        ) : projects.length === 0 ? (
          <p style={{ margin: 0, color: "var(--muted)" }}>{t("No saved projects yet - start one above. Projects save themselves as you work.")}</p>
        ) : (
          <ul className="ft-list">
            {projects.map((p) => (
              <li key={p.id}>
                <FolderOpen size={17} color="var(--muted)" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{p.name || t("Untitled project")}</div>
                  <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                    {[p.summary?.city ? t(p.summary.city) : null, p.summary?.step ? t("Step {n}", { n: p.summary.step }) : null, date(p.updated_at)].filter(Boolean).join(" · ")}
                  </div>
                </div>
                <button className="ft-btn" onClick={() => void open(p)} disabled={!!opening}>
                  {opening === p.id ? <Loader2 size={14} className="animate-spin" /> : null} {t("Open")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
