/* The renovation section in the Framtiden design (2026-12-04): Jättesten's existing
   buildings, planned the way the main renovation planner does it - data and condition,
   the energy baseline, measures and packages, a 10-year staged plan and a report - for
   Framtiden's investment and project managers. Built step by step: Step 1 (the area and
   its buildings) first; the later steps say what they will hold. Same frame as the new-
   development wizard: step bar, the page, a fixed Back / Save / Continue bar. All five steps
   built (2026-12-04): Steps 2-5 run Poseidon's renovation engine (renovation/engine/). */
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Save, Loader2, Check } from "lucide-react";
import { useT } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { saveProject, useProjectAutosave } from "@planner/utils/projectSave";
import RenoArea from "./renovation/RenoArea";
import RenoScenarios from "./renovation/RenoScenarios";
import RenoEnergy from "./renovation/RenoEnergy";
import RenoMeasures from "./renovation/RenoMeasures";
import RenoReport from "./renovation/RenoReport";
import { PROJECT_SWITCHED } from "./ProjectPicker";
import { newRenovationProject } from "./renovation/jattesten";

export const RENOVATION_STEPS = [
  { number: 1, label: "Area & buildings" },
  { number: 2, label: "Energy baseline" },
  { number: 3, label: "Materials & scenarios" },
  { number: 4, label: "Measures & staged plan" },
  { number: 5, label: "Report" },
];
const LAST = RENOVATION_STEPS.length;
/** Steps built so far; the rest show what is coming. */
const BUILT = 5;

export default function RenovationWizard() {
  const t = useT();
  const navigate = useNavigate();
  const { n } = useParams();
  const step = Math.max(1, Math.min(LAST, Number(n) || 1));
  const currentStep = useWizardStore((s) => s.currentStep);
  const setStep = useWizardStore((s) => s.setStep);
  const area = useWizardStore((s) => s.project.renovationArea);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  useProjectAutosave();
  const [pageKey, setPageKey] = useState(0);
  useEffect(() => {
    const bump = () => setPageKey((k) => k + 1);
    window.addEventListener(PROJECT_SWITCHED, bump);
    return () => window.removeEventListener(PROJECT_SWITCHED, bump);
  }, []);
  // Opening /renovate/N without a renovation project: start the Jättesten one.
  useEffect(() => {
    if (!area) useWizardStore.getState().setProject(newRenovationProject());
  }, [area]);
  useEffect(() => { if (step > currentStep && step <= BUILT + 1) setStep(step); }, [step, currentStep, setStep]);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [step]);

  if (step > Math.max(1, currentStep) + 1) return <Navigate to={`/renovate/${Math.max(1, currentStep)}`} replace />;

  const included = area?.included.length ?? 0;
  const canNext = step === 1 ? included > 0 : step < LAST;
  const nextError = step === 1 && area && included === 0 ? t("Include at least one building to continue.") : null;
  const next = RENOVATION_STEPS[step];
  const leave = async (to: string) => {
    setBusy(true); setSaveError(null);
    try { await saveProject(); navigate(to); }
    catch (e) { setSaveError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <nav className="ft-steps" aria-label="Steps" style={{ gridTemplateColumns: `repeat(${LAST}, 1fr)` }}>
        {RENOVATION_STEPS.map((s) => {
          const state = s.number === step ? "is-active" : s.number < step || s.number <= currentStep ? "is-done" : s.number > currentStep + 1 ? "is-locked" : "";
          return (
            <Link key={s.number} to={`/renovate/${s.number}`} className={`ft-step ${state}`}>
              <span className="ft-step-no">{s.number < step ? <Check size={13} /> : s.number}</span>
              <span>{t(s.label)}</span>
            </Link>
          );
        })}
      </nav>

      {area ? (step === 1 ? <RenoArea key={pageKey} /> : step === 2 ? <RenoEnergy key={pageKey} /> : step === 3 ? <RenoScenarios key={pageKey} /> : step === 4 ? <RenoMeasures key={pageKey} /> : <RenoReport key={pageKey} />) : null}

      <div className="ft-wizbar">
        <div className="ft-wizbar-in">
          <button className="ft-btn" onClick={() => (step > 1 ? navigate(`/renovate/${step - 1}`) : navigate("/ab"))}>
            <ArrowLeft size={16} /> {t("Back")}
          </button>
          <div className={`ft-wizbar-msg${saveError || nextError ? " is-error" : ""}`}>
            {saveError ? t("Could not save: {error}", { error: saveError })
              : nextError ?? (next ? t("Next: {step}", { step: t(next.label) }) : "")}
          </div>
          {step < LAST && (
            <button className="ft-btn" onClick={() => void leave("/")} disabled={busy}>
              {busy ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} {t("Save for later")}
            </button>
          )}
          {step < LAST ? (
            <button className="ft-btn ft-btn-primary" disabled={!canNext} onClick={() => { if (canNext) navigate(`/renovate/${step + 1}`); }}>
              {t("Continue")} <ArrowRight size={16} />
            </button>
          ) : (
            <button className="ft-btn ft-btn-primary" onClick={() => void leave("/")} disabled={busy}>
              {busy ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} {t("Save and finish")}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
