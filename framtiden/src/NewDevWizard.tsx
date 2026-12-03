/* The five New Development steps in the Framtiden design: a step bar on top,
   the step page, and a fixed bar with Back / Save for later / Continue. The
   steps' own rules (e.g. "draw a building to continue") come through the
   planner's wizardNav, exactly as in the main planner. */
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Save, Loader2, Check } from "lucide-react";
import { useT } from "@planner/i18n";
import { useWizardStore, NEW_DEV_STEPS } from "@planner/store/wizard";
import { wizardNav, useWizardCanNext, useWizardNextError } from "@planner/components/wizardNav";
import { saveProject, useProjectAutosave } from "@planner/utils/projectSave";
import NewDevSite from "./newdev/NewDevSite";
import NewDevDesign from "./newdev/NewDevDesign";
import NewDevEnergy from "./newdev/NewDevEnergy";
import NewDevCarbon from "./newdev/NewDevCarbon";
import NewDevReport from "./newdev/NewDevReport";
import { FRAMTIDEN_CITY } from "./Shell";
import { PROJECT_SWITCHED } from "./ProjectPicker";

const PAGES = [NewDevSite, NewDevDesign, NewDevEnergy, NewDevCarbon, NewDevReport];

export default function NewDevWizard() {
  const t = useT();
  const navigate = useNavigate();
  const { n } = useParams();
  const step = Math.max(1, Math.min(5, Number(n) || 1));
  const currentStep = useWizardStore((s) => s.currentStep);
  const setStep = useWizardStore((s) => s.setStep);
  const devType = useWizardStore((s) => s.project.buildingDevelopmentType);
  const canNext = useWizardCanNext();
  const nextError = useWizardNextError();
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  useProjectAutosave();
  // Re-mount the step page when the project is switched (ProjectPicker).
  const [pageKey, setPageKey] = useState(0);
  useEffect(() => {
    const bump = () => setPageKey((k) => k + 1);
    window.addEventListener(PROJECT_SWITCHED, bump);
    return () => window.removeEventListener(PROJECT_SWITCHED, bump);
  }, []);

  // Always a Gothenburg new development here: opening /new/N directly, or a
  // project saved elsewhere with another city, is pinned to it.
  const city = useWizardStore((s) => s.project.city);
  useEffect(() => {
    if (devType !== "new" || city !== FRAMTIDEN_CITY)
      useWizardStore.getState().setProject({ buildingDevelopmentType: "new", country: "Sweden", city: FRAMTIDEN_CITY });
  }, [devType, city]);
  useEffect(() => { if (step > currentStep) setStep(step); }, [step, currentStep, setStep]);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [step]);

  // Later steps stay locked until the earlier ones have been visited.
  if (step > Math.max(1, currentStep) + 1) return <Navigate to={`/new/${Math.max(1, currentStep)}`} replace />;

  const Page = PAGES[step - 1]!;
  const next = NEW_DEV_STEPS[step];
  const leave = async (to: string) => {
    setBusy(true); setSaveError(null);
    try { await saveProject(); navigate(to); }
    catch (e) { setSaveError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <nav className="ft-steps" aria-label="Steps">
        {NEW_DEV_STEPS.map((s) => {
          const state = s.number === step ? "is-active" : s.number < step || s.number <= currentStep ? "is-done" : s.number > currentStep + 1 ? "is-locked" : "";
          return (
            <Link key={s.number} to={`/new/${s.number}`} className={`ft-step ${state}`}>
              <span className="ft-step-no">{s.number < step ? <Check size={13} /> : s.number}</span>
              <span>{t(s.label)}</span>
            </Link>
          );
        })}
      </nav>

      <Page key={pageKey} />

      <div className="ft-wizbar">
        <div className="ft-wizbar-in">
          <button className="ft-btn" onClick={() => (step > 1 ? navigate(`/new/${step - 1}`) : navigate("/"))}>
            <ArrowLeft size={16} /> {t("Back")}
          </button>
          <div className={`ft-wizbar-msg${saveError || nextError ? " is-error" : ""}`}>
            {saveError ? t("Could not save: {error}", { error: saveError })
              : nextError ?? (next ? t("Next: {step}", { step: t(next.label) }) : "")}
          </div>
          {step < 5 && (
            <button className="ft-btn" onClick={() => void leave("/")} disabled={busy}>
              {busy ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} {t("Save for later")}
            </button>
          )}
          {step < 5 ? (
            <button className="ft-btn ft-btn-primary" disabled={!canNext}
              onClick={() => { if (canNext) (wizardNav.onNext ? wizardNav.onNext() : navigate(`/new/${step + 1}`)); }}>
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
