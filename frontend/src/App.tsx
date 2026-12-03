import { Routes, Route, useLocation, Navigate } from "react-router-dom";
import { useEffect } from "react";
import WizardLayout from "./components/WizardLayout";
import DataLayout from "./components/DataLayout";
import LandingPage from "./pages/LandingPage";
import { type ProjectType } from "./config/projectConfig";
import DefineProject from "./pages/DefineProject";
import DataCoverage from "./pages/DataCoverage";
import DataAssumptions from "./pages/DataAssumptions";
import BaselineSetup from "./pages/BaselineSetup";
import RenovationSimulator from "./pages/RenovationSimulator";
import Scenarios from "./pages/Scenarios";
import StepScenarios from "./pages/StepScenarios";
import ResultsBudget from "./pages/ResultsBudget";
import RenovationReport from "./pages/RenovationReport";
import DataExplorer from "./pages/DataExplorer";
import Budget from "./pages/Budget";
import AnalysisTools from "./pages/AnalysisTools";
import SampleReports from "./pages/SampleReports";
import ProjectTeam from "./pages/ProjectTeam";
import MapViewer from "./pages/MapViewer";
import UKMapViewer from "./pages/UKMapViewer";
import BEMapViewer from "./pages/BEMapViewer";
import UKDataExplorer from "./pages/UKDataExplorer";
import BEDataExplorer from "./pages/BEDataExplorer";
import { useWizardStore } from "./store/wizard";
import { useAuth } from "./store/auth";
import { RETURN_KEY } from "./pages/Login";
import { LoginPage, LoginVerifyPage } from "./pages/Login";
import Projects from "./pages/Projects";
import NewDevSite from "./pages/newdev/NewDevSite";
import NewDevDesign from "./pages/newdev/NewDevDesign";
import NewDevEnergy from "./pages/newdev/NewDevEnergy";
import NewDevCarbon from "./pages/newdev/NewDevCarbon";
import NewDevReport from "./pages/newdev/NewDevReport";

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

// Renovation is the default track (the only enabled project type for now), so
// the routers render the renovation pages unless an EC/RE type is EXPLICITLY set.
// This keeps the wizard on the renovation flow even before Step 1 is filled in,
// and still routes EC/RE to their own pages when those types are re-enabled.
const isEcOrRe = (t: ProjectType | null) =>
  t === "Energy Community Planning" || t === "Renewable Energy Planning";

function Step3Router() {
  const projectType = useWizardStore(s => s.project.projectType);
  return isEcOrRe(projectType) ? <DataAssumptions /> : <BaselineSetup />;
}

function Step4Router() {
  const projectType = useWizardStore(s => s.project.projectType);
  return isEcOrRe(projectType) ? <StepScenarios /> : <RenovationSimulator />;
}

function Step5Router() {
  const projectType = useWizardStore(s => s.project.projectType);
  return isEcOrRe(projectType) ? <ResultsBudget /> : <RenovationReport />;
}

/**
 * 5-step wizard — generic schema for all 3 project tracks:
 *  1 – Define Project        (type, KPIs, scope, systems)
 *  2 – Building & Site Data  (open data, EUBUCCO/EPC, select buildings)
 *  3 – Data Overview         (model confidence, sensitivity, reference DBs incl. Wikells)
 *  4 – Pathways              (Renovation: packages + cost/carbon | EC: community scenarios | RE: generation scenarios)
 *  5 – Results & Budget      (deliverables, timeline, CAPEX pre-filled from scenarios)
 */
export default function App() {
  const refreshAuth = useAuth((s) => s.refresh);
  useEffect(() => { refreshAuth(); }, [refreshAuth]);
  // Hosted with sign-in required (2026-12-03): only the sign-in pages until signed in; then
  // back to where the person was heading.
  const { loaded, required, email } = useAuth();
  const location = useLocation();
  const onLogin = location.pathname.startsWith("/login");
  if (required && !email && !onLogin) {
    if (!loaded) return null;
    try { sessionStorage.setItem(RETURN_KEY, location.pathname + location.search); } catch { /* storage blocked */ }
    return <Navigate to="/login" replace />;
  }
  return (
    <>
      <ScrollToTop />
      <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/login"        element={<DataLayout title="Sign in" accentColor="var(--brand)" accentBadge="Account"><LoginPage /></DataLayout>} />
      <Route path="/login/verify" element={<DataLayout title="Sign in" accentColor="var(--brand)" accentBadge="Account"><LoginVerifyPage /></DataLayout>} />
      <Route path="/projects"     element={<DataLayout title="My projects" accentColor="var(--brand)" accentBadge="Projects"><Projects /></DataLayout>} />
      {/* The workspace/toolbox selection now lives on the home page itself. */}
      <Route path="/workspace" element={<Navigate to="/" replace />} />
      <Route path="/data"      element={<DataLayout><DataExplorer /></DataLayout>} />
      <Route path="/data/uk"   element={<DataLayout title="Data Explorer" accentColor="#4A90E2" accentBadge="United Kingdom Data"><UKDataExplorer /></DataLayout>} />
      <Route path="/data/be"   element={<DataLayout title="Data Explorer" accentColor="#E8880C" accentBadge="Belgium Data"><BEDataExplorer /></DataLayout>} />
      <Route path="/pathways"  element={<DataLayout title="Workflow"       accentColor="var(--brand)" accentBadge="Tool Overview"><Scenarios /></DataLayout>} />
      <Route path="/analysis"  element={<DataLayout title="Analysis" accentColor="#8B6EAD" accentBadge="Tools"><AnalysisTools /></DataLayout>} />
      <Route path="/viewer"    element={<DataLayout title="" accentColor="#5FA5FF" accentBadge=""><MapViewer /></DataLayout>} />
      <Route path="/viewer/uk" element={<DataLayout title="" accentColor="#5FA5FF" accentBadge=""><UKMapViewer /></DataLayout>} />
      <Route path="/viewer/be" element={<DataLayout title="" accentColor="#5FA5FF" accentBadge=""><BEMapViewer /></DataLayout>} />
      <Route path="/map"       element={<Navigate to="/viewer" replace />} />
      <Route path="/budget"    element={<DataLayout title="Planning & Cost" accentColor="#E8880C" accentBadge="Cost Estimate"><Budget /></DataLayout>} />
      <Route path="/reports" element={<DataLayout title="Reports" accentColor="#2FB477" accentBadge="Examples"><SampleReports /></DataLayout>} />
      <Route path="/team"    element={<DataLayout title="Project Team" accentColor="#B8A3D0" accentBadge="About"><ProjectTeam /></DataLayout>} />
      <Route element={<WizardLayout />}>
        <Route path="/step/1" element={<DefineProject />} />
        <Route path="/step/2" element={<DataCoverage />} />
        <Route path="/step/3" element={<Step3Router />} />
        <Route path="/step/4" element={<Step4Router />} />
        <Route path="/step/5" element={<Step5Router />} />
        {/* New Development pipeline (planned buildings), chosen on the home page. */}
        <Route path="/new/1" element={<NewDevSite />} />
        <Route path="/new/2" element={<NewDevDesign />} />
        <Route path="/new/3" element={<NewDevEnergy />} />
        <Route path="/new/4" element={<NewDevCarbon />} />
        <Route path="/new/5" element={<NewDevReport />} />
      </Route>
      </Routes>
    </>
  );
}
