/* "Renovation Wizard": which of Poseidon's buildings to renovate first.

   The same method as the main planner (frontend/src/utils/retrofitPriority.ts,
   copied to src/planner/): every building gets a 0–100 priority
     P = wE·E + wF·F + wC·C
   E  energy        — EPSM RC space heating per m² (40 → 0, 140 → 100), so a
                      recorded renovation or an edited U-value changes it
   F  façade        — ML + AI defect load from the façade inspection; left out
                      (weights re-normalised) until a building is inspected
   C  characteristics — age + heated size
   Weights: presets, sliders, or AHP pairwise judgements (with consistency ratio).
   Plus the planner's per-component verdict (renovationRecommendations.ts):
   service life (IVL), façade defects, U-value vs BBR.

   Everything recomputes live: new history, photos, edits or weights. */
import { ProjectStart, WizardMenuBar } from "./ProjectsApps";
import { currentProject, useProject } from "../projects";
import { requestTour } from "../desktop/Tour";
import { centreOf, pvAvgSaving, pvOf, pvResult, seriesFor, usePvRetry, usePvSeriesMany, type PvResult } from "../pv";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { useWM, type Win } from "../desktop/wm";
import { useSelection, usePlanSelection, addSelected, addPlanSelected, removeSelected, clearSelection, showOnMap } from "../mapSelection";
import StockMap from "./StockMap";
import StockTable, { type TableEmbed } from "./StockTable";
import { useLang, buildingUse, locale } from "../i18n";
import { PixelIcon } from "../icons/PixelIcon";
import { EpcChip } from "../ui";
import { openApp, openFacade, openHistory } from "./launch";
import { onChoicesSaved } from "../designer/designStore";
import { DesignerBody } from "./MeasuresDesigner";
import { OptimiserPanel } from "./OptimiserPanel";
import { addScenarioBuildings, createScenario, deleteScenario, loadScenarios, markScenarioMerged, nextOptionName, removeScenarioBuilding, renameScenario, resetScenarioBuilding, setActiveScenario, setScenarioChoices, setScenarioList, useScenarios, type Scenario } from "../scenarios";
import { useStock, entrances, type Row } from "../useStock";
import { getSetting, putSetting, setRcPriority } from "../stockStore";
import { inspectStreetView } from "../facadeRun";
import { download, xlsxBlob } from "../xlsx";
import { CRITERION_COLORS, WEIGHT_PRESETS, type CriterionKey, type PriorityResult } from "../planner/retrofitPriority";
import { ASSESSED_COMPONENTS, recommendComponents, type RecBuilding, type RecLevel } from "../planner/renovationRecommendations";
import {
  DEFAULT_WEIGHT_SETTINGS, EQUAL_WEIGHTS, E_HI, E_LO, hasDefaultU, migrateWeights, rankRows, weightsFrom, type WeightMode, type WeightSettings,
} from "../ranking";
import { rcRun, rowResult, type RcBody, type RcRes, type USource } from "../rc";
import { MEASURE_BY_CODE, MEASURE_COMPONENTS, U_FIELD, recommendedMeasure, uAfter, type Measure, type MeasureComponent } from "../catalogue";
import { BBR_RENOVATION_U, COMPONENT_LIFE } from "../planner/serviceLifeSE";
import { useCatalogueVersion } from "../catalogueStore";
import { carbon as hvacCarbon, price as hvacPrice, setCarrier, useHvacVersion } from "../hvacStore";
import { AssumptionsDialog, assumptionRows, type AssumptionValues } from "./AssumptionsDialog";
import {
  ASSUMPTIONS, BASE_SYSTEM, CARBON, assumptionVersion, setAssumptions, subscribeAssumptions, type EditableAssumptions, CLIMATE_FUTURES, CLIMATE_SOURCE, DEFAULT_PRICES, FUTURES, HEATING_SYSTEMS, PRICE_SCENARIOS, withClimate, annuityFactor, baselineEval, buildingModel, climateCheck, goalPet,
  evaluate, measureOptions, optimise, pickFromFront, bestPackage, GOAL_MARGIN, type Objective, stageItems, stageTimeline, stageValue, type StageBuilding, type StageItem, type StageSettings, regretMatrix, scaled, type BuildingModel, type Envelope, type OptPoint, type OptRule, type Package, type Prices,
} from "../analysis";
import { printReport, reportHtml, saveReport, type ReportContent, type ReportMaterial, type ReportMeasureRow, type ReportScenario } from "../report";
import { openReport, reportsChanged } from "./ReportsApps";


const STEPS = [
  { id: "data", title: "Buildings & data", blurb: "Which buildings to work on. Click Poseidon buildings on the map, or draw an area, to add them to the list; the table shows the list with all its data. Press Rank to see which to renovate first, why, and which parts of each; priority buildings come first in Measures. This list is Main; Branch A, B… can each have their own list, so you can compare other buildings or another area." },
  { id: "measures", title: "Measures", blurb: "Design your own package for each building in 3D - choose only the parts you want to renovate and press the save button - or press Optimise to let the tool pick the package that best meets your goal and the climate goal. This is Main. Add Branch A to try an alternative next to it, compare the two, and combine what you like into Main. Every building stays on district heating; the energy model (EPSM) recalculates the heating after renovation." },
  { id: "goal", title: "Robustness & future climate", blurb: "Which alternative holds up best if energy prices change and the climate gets warmer? Main and the branches are each valued in three district-heating price futures and three climates; the standard packages below them are for reference. Whether each building meets the climate goal is shown in Measures." },
  { id: "staged", title: "Staged plan", blurb: "Spread Main over the years within a budget. Enter the number of years and the budget; the optimiser decides which measure is done in which year and recalculates the timeline." },
  { id: "report", title: "Report", blurb: "Save the ranking and measures as a report in the Reports folder, or print it." },
] as const;
type StepId = (typeof STEPS)[number]["id"];
const STEP_AT = (id: StepId) => STEPS.findIndex((s) => s.id === id);

const C_LABEL: Record<CriterionKey, string> = { E: "Energy (heating need, energy model)", F: "Façade condition", C: "Building characteristics" };
/* Part status: red / yellow / green, checked for colour-blind readers (the old
   red and orange were almost the same). Yellow is light, so its letters are black. */
/** Part verdicts in plain Windows style (2026-12-15, user: the coloured chips were not "Windows 80s"):
 *  grey raised box; bold = renovation needed, normal = worth considering, grey = OK, grey italic = no data. */
const LEVEL_STYLE: Record<RecLevel, CSSProperties> = {
  needed: { fontWeight: "bold" }, consider: {}, ok: { color: "#707070" }, unknown: { color: "#909090", fontStyle: "italic" },
};
const COMP_SHORT: Record<string, string> = { Walls: "W", Windows: "Wi", Roof: "R", Floor: "F" };

/** Filters for the table in "Buildings & data": they only HIDE rows; the list itself
    is the selection (src/mapSelection.ts). Saved, shared ("wizard-scope"). */
interface ScopeSettings {
  q: string; area: string; yearFrom: string; yearTo: string; classes: string[];
}
const DEFAULT_SCOPE: ScopeSettings = { q: "", area: "", yearFrom: "", yearTo: "", classes: [] };
type Pane = "both" | "map" | "table";
/** Temporary housing while a building is renovated, typed in by Poseidon (2026-12-17). */
interface TempHousing {
  rentPerMonth: number | null;          // SEK per household and month
  movingPerHousehold: number | null;    // SEK per household, out and back
  byRow: Record<string, { households?: number | null; months?: number | null }>;
}
const TEMP_DEFAULT: TempHousing = { rentPerMonth: null, movingPerHousehold: null, byRow: {} };

/** Saaty slider: −8…8 ↦ 1/9…9 (0 = equally important). */
const toSaaty = (s: number) => (s >= 0 ? s + 1 : 1 / (1 - s));
const fromSaaty = (v: number) => (v >= 1 ? Math.round(v - 1) : -Math.round(1 / v - 1));

/** Study period, discount rate and climate goal are read all over the Wizard: when they change in the
    Assumptions window the whole Wizard re-mounts, so every figure is worked out again (2026-12-29). */
let assumptionsLoad: Promise<void> | null = null;
export default function Wizard({ win }: { win?: Win }) {
  const ver = useSyncExternalStore(subscribeAssumptions, assumptionVersion);
  useEffect(() => {
    assumptionsLoad ??= getSetting<EditableAssumptions>("assumptions").then((v) => { if (v) setAssumptions(v); }).catch(() => {});
  }, []);
  // The open project's name in the title bar: "Renovation Wizard – <project>".
  const wm = useWM(), proj = useProject();
  useEffect(() => { if (proj && win) wm.patch(win.id, { titleArg: `– ${proj.name}` }); }, [proj?.name]);   // eslint-disable-line react-hooks/exhaustive-deps
  // Opened from the desktop or Start menu: the project page first (continue / open a previous one / new).
  const setStart = (on: boolean) => { if (win) wm.patch(win.id, { props: { ...(win.props ?? {}), start: on } }); };
  if (win?.props?.start === true) return <ProjectStart onContinue={() => { setStart(false); if (win) requestTour("wizard", win.id); }} />;
  return <WizardInner key={ver} win={win} onStart={() => setStart(true)} />;
}

function WizardInner({ win, onStart }: { win?: Win; onStart: () => void }) {
  const wm = useWM();
  const [, t] = useLang();
  const { data, rows, allBodies, st } = useStock();
  // the step survives a page refresh (with the window itself, see desktop/wm.tsx)
  const [step, setStep] = useState(() => Math.min(STEPS.length - 1, Number(sessionStorage.getItem("poseidon-wizard-step")) || 0));
  useEffect(() => { sessionStorage.setItem("poseidon-wizard-step", String(step)); }, [step]);
  const cur: StepId = STEPS[step].id;

  /* ── the list: buildings picked on the map (here or in the Poseidon Map window).
     Every later step works on exactly these. "Continue" on the Poseidon Map opens step 1. ── */
  const picked = useSelection();
  const openedAt = win?.props?.at;
  // "Continue" on the map opens step 1 - but not when the window is merely restored after a refresh
  const firstAt = useRef(openedAt);
  useEffect(() => {
    const fresh = openedAt !== firstAt.current || Date.now() - Number(openedAt ?? 0) < 5000;
    if (fresh && win?.props?.scope === "selection") setStep(0);
  }, [openedAt]);  // eslint-disable-line react-hooks/exhaustive-deps
  /* 2026-12-17: `picked` is the list being edited - the open scenario's own list when it has one, else the
     plan's. The plan (ranking, flags, measures, report) always uses the plan's list. */
  const planPicked = usePlanSelection();
  const listRows = useMemo(() => rows.filter((r) => r.ids.some((id) => planPicked.has(id))), [rows, planPicked]);
  /** What Step 1 shows: the list being edited. */
  const stepRows = useMemo(() => rows.filter((r) => r.ids.some((id) => picked.has(id))), [rows, picked]);
  const rowsById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  /** Each scenario's own list as rows (scenarios with a list only). */
  const scnLists = useScenarios().list;
  const scenListRows = useMemo(() => {
    const m = new Map<string, Row[]>();
    for (const sc of scnLists) if (sc.list) { const ids = new Set(sc.list); m.set(sc.id, rows.filter((r) => r.ids.some((id) => ids.has(id)))); }
    return m;
  }, [rows, scnLists]);
  /** Step 1 always shows the map and the table side by side (2026-12-30, user). */
  const pane = "both" as Pane;
  /* Step 1 (2026-12-17, user): the ranking is folded into Buildings & data, shown when Rank is pressed. */
  const [rankOn, setRankOn] = useState(() => sessionStorage.getItem("poseidon-rank-on") === "1");
  useEffect(() => { sessionStorage.setItem("poseidon-rank-on", rankOn ? "1" : "0"); }, [rankOn]);
  /** Step 1 opened from Measures to choose a scenario's buildings: show "Done - back to Measures" (2026-12-29). */
  const [backToMeasures, setBackToMeasures] = useState(false);
  const allIds = useMemo(() => rows.flatMap((r) => r.ids), [rows]);

  /* ── scope: filters + buildings ticked off by hand (saved, shared) ── */
  const [sc, setSc] = useState<ScopeSettings>(DEFAULT_SCOPE);
  useEffect(() => { getSetting<ScopeSettings>("wizard-scope").then((v) => v && setSc({ ...DEFAULT_SCOPE, ...v })); }, []);
  const updateSc = (patch: Partial<ScopeSettings>) => setSc((s) => {
    const next = { ...s, ...patch };
    void putSetting("wizard-scope", next).catch(() => {});
    return next;
  });
  const classes = useMemo(() => new Set(sc.classes), [sc.classes]);
  const filtersOn = !!(sc.q.trim() || sc.area || sc.yearFrom || sc.yearTo || sc.classes.length);
  const matches = (r: Row) => {
    const ql = sc.q.trim().toLowerCase();
    if (ql && !(`${r.b.addrs ?? r.b.addr ?? ""} ${r.epc.property ?? ""} ${r.b.area ?? ""}`.toLowerCase().includes(ql))) return false;
    if (sc.area && (r.b.area ?? "") !== sc.area) return false;
    if (sc.yearFrom && (r.b.year ?? 0) < Number(sc.yearFrom)) return false;
    if (sc.yearTo && (r.b.year ?? 9999) > Number(sc.yearTo)) return false;
    if (classes.size && !classes.has(r.b.eclass ?? "–")) return false;
    return true;
  };
  /** Rows of the list the filters leave visible in the table (display only). */
  const filtered = useMemo(() => stepRows.filter(matches), [stepRows, sc, classes]);  // eslint-disable-line react-hooks/exhaustive-deps
  /** Every Poseidon building matching the filters - "Add all that match". */
  const stockMatches = useMemo(() => filtersOn ? rows.filter(matches) : [], [rows, sc, classes, filtersOn]);  // eslint-disable-line react-hooks/exhaustive-deps
  const toAdd = stockMatches.filter((r) => !r.ids.some((id) => picked.has(id)));
  /** What the ranking, measures, plans and report use: the whole list. */
  const scoped = listRows;
  const tableEmbed = useMemo<TableEmbed>(() => {
    const ids = new Set(filtered.map((r) => r.id));
    const byId = new Map(stepRows.map((r) => [r.id, r]));
    return {
      only: (r) => ids.has(r.id),
      isOn: () => true,                       // every row shown is on the list
      setOn: (list, on) => { if (!on) removeSelected(list.flatMap((id) => byId.get(id)?.ids ?? [id])); },
      onRowClick: (r) => showOnMap(r.ids),
      // Rank sits in the table's toolbar, next to Download Excel / Re-run RC / Add column (2026-12-17, user)
      toolbar: <button className="btn default" onClick={() => setRankOn(true)}
        title={t("Rank the buildings on the list: which to renovate first, why, and which parts of each")}>{t("Rank")}</button>,
    };
  }, [filtered, stepRows, t]);
  /** Areas and streets in the whole stock, for the drop-downs. */
  const areas = useMemo(() => {
    const c = new Map<string, number>();
    rows.forEach((r) => { if (r.b.area) c.set(r.b.area, (c.get(r.b.area) ?? 0) + 1); });
    return [...c].sort((a, b) => a[0].localeCompare(b[0], "sv"));
  }, [rows]);
  const streets = useMemo(() => [...new Set(rows.flatMap((r) => entrances(r.b).map((a) => a.replace(/\s+\d.*$/, ""))))]
    .sort((a, b) => a.localeCompare(b, "sv")), [rows]);

  /* ── weights (shared, saved on the backend) ── */
  const [ws, setWs] = useState<WeightSettings>(DEFAULT_WEIGHT_SETTINGS);
  useEffect(() => { getSetting<WeightSettings>("priority-weights").then((v) => v && setWs(migrateWeights({ ...DEFAULT_WEIGHT_SETTINGS, ...v }))); }, []);
  const updateWs = (next: WeightSettings) => { setWs(next); void putSetting("priority-weights", next).catch(() => {}); };
  const { weights, ahp } = useMemo(() => weightsFrom(ws), [ws]);

  /* ── flagged for renovation (shared) ── */
  const [flagged, setFlagged] = useState<Set<string>>(new Set());
  useEffect(() => { getSetting<string[]>("flagged").then((v) => v && setFlagged(new Set(v))); }, []);
  const saveFlags = (next: Set<string>) => { setFlagged(next); void putSetting("flagged", [...next]).catch(() => {}); };

  /* ── ranking (the planner's computePriorities, via src/ranking.ts) ── */
  /** Buildings outside the plan's list that a scenario or Step 1 works on: they need verdicts and models too. */
  const extraRows = useMemo(() => {
    const on = new Set(scoped.map((r) => r.id)), out = new Map<string, Row>();
    for (const r of [...stepRows, ...[...scenListRows.values()].flat()]) if (!on.has(r.id)) out.set(r.id, r);
    return [...out.values()];
  }, [scoped, stepRows, scenListRows]);
  const { ranked, recs } = useMemo(() => {
    const ranked = rankRows(scoped, weights, ` ${t("space heating (energy model)")}`);
    const all = [...scoped, ...extraRows];
    const facade = Object.fromEntries(all.filter((r) => r.facade).map((r) => [r.id, r.facade!]));

    // Per-component verdicts. U-values only where they are real data (not a national default).
    const recB: RecBuilding[] = all.map((r) => {
      const real = (part: "wall" | "roof" | "win" | "floor") => {
        const s = r.rc?.u_source?.[part] as USource | undefined;
        return s && s !== "default" ? r.rc?.u_used?.[part] ?? null : null;
      };
      return { key: r.id, label: r.b.addr ?? r.id, yearBuilt: r.b.year ?? null, floors: Number(r.v.floors) || null,
        heightM: Number(r.v.height_m) || null, u: { Walls: real("wall"), Windows: real("win"), Roof: real("roof"), Floor: real("floor") } };
    });
    const history = Object.fromEntries(all.filter((r) => r.history).map((r) => [r.id, r.history!]));
    const comps = recommendComponents(recB, facade, history, { useBbrTargets: true });
    const recs = new Map<string, Record<string, { level: RecLevel; reasons: string[] }>>();
    for (const c of comps) for (const b of c.buildings) {
      const m = recs.get(b.key) ?? {};
      m[c.component] = { level: b.level, reasons: b.reasons.map((x) => t(x.msg, x.params)) };
      recs.set(b.key, m);
    }
    return { ranked, recs };
  }, [scoped, extraRows, weights, t]);
  /** Step 1's ranking: the plan's, or the open scenario's own list ranked on its own. */
  const editingPlan = picked === planPicked;
  const stepRanked = useMemo(() => (editingPlan ? ranked : rankRows(stepRows, weights, ` ${t("space heating (energy model)")}`)),
    [editingPlan, ranked, stepRows, weights, t]);

  /* ── batch façade inspection ── */
  const [topN, setTopN] = useState(10);
  const [batch, setBatch] = useState<{ done: number; total: number; current: string } | null>(null);
  const stopBatch = useRef(false);
  async function inspectTop(all = false) {
    const uninspected = ranked.filter(({ r }) => !r.facade);
    const todo = all ? uninspected : uninspected.slice(0, topN);
    if (!todo.length) return;
    const ok = await wm.msg({ title: "Façade inspection", icon: "warning", buttons: ["Yes", "No"],
      text: all
        ? t("Capture all four façades of ALL {n} uninspected buildings in the list from Street View and run defect detection? That is roughly {a}–{b} Street View images, billed per image, and takes a while. You can stop at any time; finished buildings are kept.", { n: todo.length, a: todo.length * 4, b: todo.length * 12 })
        : t("Capture all four façades of the top {n} uninspected buildings from Street View and run defect detection? Street View is billed per image (roughly 4–12 images per building).", { n: todo.length }) });
    if (ok !== "Yes") return;
    stopBatch.current = false;
    setBatch({ done: 0, total: todo.length, current: "" });
    for (let i = 0; i < todo.length; i++) {
      if (stopBatch.current) break;
      const { r } = todo[i];
      setBatch({ done: i, total: todo.length, current: r.b.addr ?? r.id });
      const [lat, lon] = r.id.split(",").map(Number);
      await inspectStreetView(r.id, r.b.addr ?? r.id, lat, lon);
    }
    setBatch(null);
  }

  function exportRanking() {
    const head = [t("Rank"), t("Address"), t("Priority (0–100)"), t("Energy"), t("Façade"), t("Building"), t("Data quality"), t("Why"),
      ...ASSESSED_COMPONENTS.map((c) => t(c)), t("RC heating (kWh/m²·yr)"), t("Year"), t("Energy class"),
      t("Past renovations"), t("Façade inspection"), t("Priority")];
    const body = ranked.map(({ p, r }, i) => [
      i + 1, r.b.addr, Math.round(p.P), Math.round(p.scores.E.value),
      p.scores.F.available ? Math.round(p.scores.F.value) : null, Math.round(p.scores.C.value),
      Math.round(p.confidence * 100) / 100, p.drivers.join(" · "),
      ...ASSESSED_COMPONENTS.map((c) => { const v = recs.get(r.id)?.[c]; return v ? `${t(v.level)}: ${v.reasons.join(" ")}` : null; }),
      r.rc?.heating_kwh_m2_yr ?? null, r.b.year ?? null, r.b.eclass ?? null,
      (r.history?.renovations ?? []).map((x) => `${x.component} ${x.year}${x.uValue != null ? ` U${x.uValue}` : ""}`).join("; ") || null,
      r.facade ? `${r.facade.defectCount} / ${r.facade.imageCount}` : null, flagged.has(r.id) ? t("Yes") : null,
    ]);
    download(xlsxBlob(t("Renovation priority"), head, body, [6, 26, 12, 6, 6, 6, 10, 60, 30, 30, 30, 30, 30, 14, 8, 10, 30, 14, 12]),
      `poseidon_renovation_priority_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  const stepStats = useMemo(() => ({
    rc: stepRows.filter((r) => r.rc && !r.rc.error).length,
    defU: stepRows.filter(hasDefaultU).length,
    hist: stepRows.filter((r) => r.history?.renovations.length).length,
    fac: stepRows.filter((r) => r.facade).length,
  }), [stepRows]);
  /* ── stats for the Data step ── */
  const stats = useMemo(() => ({
    rc: scoped.filter((r) => r.rc && !r.rc.error).length,
    defU: scoped.filter(hasDefaultU).length,
    hist: scoped.filter((r) => r.history?.renovations.length).length,
    fac: scoped.filter((r) => r.facade).length,
  }), [scoped]);

  /* ── measures for the flagged buildings ─────────────────────────────────── */
  // Energy prices: district heating (the old "heat-price" setting) and electricity.
  // Energy prices and heating-system assumptions: shared with the Catalogue window (hvacStore.ts).
  const hvacVer = useHvacVersion();
  const heatPrice = hvacPrice("district_heating"), elPrice = hvacPrice("electricity");
  const setHeatPrice = (v: number) => setCarrier("prices", "district_heating", v);
  type ChoiceKey = MeasureComponent | "Heating" | "PV";
  /** Choices that are not catalogue measures: the heating system id, the solar-panel settings (JSON). */
  const freeKey = (c: ChoiceKey) => c === "Heating" || c === "PV";
  const fmtN = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const stagePartName = (p: string) => t(p === "Heating" ? "Heating system" : p === "PV" ? "Solar panels" : p);
  /** The parts a design can differ in (heating swaps are compared separately). */
  const DESIGN_PARTS: (MeasureComponent | "PV")[] = [...MEASURE_COMPONENTS, "PV"];
  /* Scenarios (2026-12-10): the open one is what the whole Wizard shows and edits; Plan = none. */
  const scn = useScenarios();
  const scen = scn.active;
  const [choices, setChoices] = useState<Record<string, Partial<Record<ChoiceKey, string>>>>({});
  useEffect(() => {
    getSetting<typeof choices>("measures").then((v) => v && setChoices(v));
    // the saved choices may have changed elsewhere (another tab, the server): re-read them when this
    // tab gets focus again, so a stale page neither shows nor saves old choices
    const reload = () => {
      if (document.visibilityState !== "visible") return;
      getSetting<typeof choices>("measures").then((v) => v && setChoices(v), () => {});
      void loadScenarios();
    };
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", reload);
    // the Measures designer (its own window) saved a building's design: take the saved choices
    const off = onChoicesSaved((c) => setChoices(c as typeof choices));
    return () => { off(); window.removeEventListener("focus", reload); document.removeEventListener("visibilitychange", reload); };
  }, []);
  const prices: Prices = useMemo(() => ({ district_heating: heatPrice, electricity: elPrice, biomass: hvacPrice("biomass") }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [heatPrice, elPrice, hvacVer]);
  /** Every building on the plan's list (2026-12-29: no flagging needed); flagged ones first, then rank order. */
  const measureRows = useMemo(() => [...ranked.filter(({ r }) => flagged.has(r.id)), ...ranked.filter(({ r }) => !flagged.has(r.id))].map(({ r }) => r), [ranked, flagged]);
  /** Flagged buildings that are no longer on the list (e.g. re-cut into entrances): the steps skip them, so say so. */
  const flaggedOffList = useMemo(() => {
    const on = new Set(measureRows.map((r) => r.id));
    return rows.filter((r) => flagged.has(r.id) && !on.has(r.id));
  }, [rows, flagged, measureRows]);
  const offListNote = flaggedOffList.length > 0 && (
    <div className="small" style={{ color: "#a00000", margin: "4px 0" }}>
      {t("Priority buildings that are not on the list, so the steps leave them out:")}{" "}
      {flaggedOffList.map((r, i) => <span key={r.id}>{i > 0 && "; "}<b>{r.b.addr ?? r.id}</b></span>)}{" "}
      <button className="btn mini" onClick={() => addSelected(flaggedOffList.flatMap((r) => r.ids))}>{t("Add to the list")}</button>{" "}
      <button className="btn mini" onClick={() => saveFlags(new Set([...flagged].filter((id) => !flaggedOffList.some((r) => r.id === id))))}>{t("Remove the priority")}</button>
    </div>
  );
  /* Measures step (2026-12-14): the building list + the Measures designer embedded for the chosen
     building; the "Table" and "Compare" views were removed (user: too much). */
  const [designId, setDesignId] = useState<string | null>(() => sessionStorage.getItem("poseidon-design-building"));
  const [tempOpen, setTempOpen] = useState(false);
  /** The plan building open on the left when a scenario with its own list is open (2026-12-17). */
  const [planDesignId, setPlanDesignId] = useState<string | null>(null);
  /** With an option open, the ONE designer edits Option A's or the open option's design (2026-12-29, user). */
  const [editSide, setEditSide] = useState<"plan" | "scen">("scen");
  useEffect(() => { if (designId) sessionStorage.setItem("poseidon-design-building", designId); }, [designId]);
  const catVer = useCatalogueVersion();
  /** A building's U-value today for a part (what EPSM RC used) - added insulation builds on it. */
  const U_KEY: Record<MeasureComponent, "wall" | "win" | "roof" | "floor"> = { Walls: "wall", Windows: "win", Roof: "roof", Floor: "floor" };
  const rowOf = rowsById;   // every Poseidon building: a scenario's own list can be anywhere
  const u0Of = (rowId: string, c: MeasureComponent): number | null => rowOf.get(rowId)?.rc?.u_used?.[U_KEY[c]] ?? null;
  /** The catalogue's cheapest measure meeting the building regulations, for parts that need work; heating kept. */
  const bbrSuggested = (rowId: string, c: ChoiceKey): string => {
    if (c === "Heating") return BASE_SYSTEM;
    if (c === "PV") return "";
    const level = recs.get(rowId)?.[c]?.level;
    return level === "needed" || level === "consider" ? recommendedMeasure(c, u0Of(rowId, c))?.code ?? "" : "";
  };
  /** The choice in a scenario: its own change, else the plan's. */
  const chosenIn = (sc: Scenario | null, rowId: string, c: ChoiceKey): string => {
    const v = sc?.changes[rowId]?.[c];
    // a scenario with its own list: its own design only - a building starts with nothing (2026-12-17)
    if (sc?.list) return v && (freeKey(c) || MEASURE_BY_CODE.get(v)) ? v : "";
    if (v !== undefined && (!v || freeKey(c) || MEASURE_BY_CODE.get(v))) return v;
    return planChosen(rowId, c);
  };
  /** What Steps 3–6 compute with: always the plan (2026-12-15: a scenario is only shown, side by side,
      in the Measures step until it is merged). */
  const chosen = (rowId: string, c: ChoiceKey): string => planChosen(rowId, c);
  /** The open scenario's choice (its own change, else the plan's). */
  const scenChosen = (rowId: string, c: ChoiceKey): string => chosenIn(scen, rowId, c);
  /** Does the open scenario change this part of this building (compared with the plan)? */
  const changedHere = (rowId: string, c: ChoiceKey): boolean => !!scen && scenChosen(rowId, c) !== planChosen(rowId, c);
  /** The plan: what the user saved for the building (2026-12-14: nothing until they design it -
      no automatic suggestion; a part left alone is not renovated). */
  const planChosen = (rowId: string, c: ChoiceKey): string => {
    const v = choices[rowId]?.[c];
    // a saved measure that is no longer in the catalogue counts as none
    return v && (freeKey(c) || MEASURE_BY_CODE.get(v)) ? v : "";
  };
  const saveChoices = (next: typeof choices) => { void putSetting("measures", next).catch(() => {}); return next; };
  /* Temporary housing while a building is renovated (2026-12-17, user: "can be added manually by Poseidon, and
     added to the cost, also to the report"). Typed in per building; counted only for buildings with measures.
     cost = households × (months × rent per household and month + moving per household). Shared setting. */
  const [temp, setTemp] = useState<TempHousing>(TEMP_DEFAULT);
  useEffect(() => { getSetting<TempHousing>("temp-housing").then((v) => v && setTemp({ ...TEMP_DEFAULT, ...v, byRow: v.byRow ?? {} })); }, []);
  /** Temporary housing for one building, in the designer's "This building with the design" box (2026-12-29, user). */
  const tempLine = (id: string) => {
    const x = temp.byRow[id], c = tempOf(id).cost, atemp = rowOf.get(id)?.b.atemp;
    const est = atemp ? Math.round(atemp / 70) : null;
    const num = (v: string) => (v.trim() === "" ? null : Math.max(0, Number(v) || 0));
    const setRow = (patch: { households?: number | null; months?: number | null }) =>
      saveTemp({ ...temp, byRow: { ...temp.byRow, [id]: { ...temp.byRow[id], ...patch } } });
    return (
      <div className="row small" style={{ gap: 4, flexWrap: "wrap", marginTop: 6 }}
        title={t("Temporary housing while the building is renovated. Added to its investment, life-cycle cost and the staged plan when the building has measures.")}>
        <span>{t("Tenants move out:")}</span>
        <input className="field" type="number" min={0} style={{ width: 54 }} value={x?.households ?? ""} placeholder={est ? `≈ ${est}` : ""}
          title={est ? t("About {n} apartments (heated area ÷ 70 m²) - type the real number", { n: est }) : undefined} onChange={(e) => setRow({ households: num(e.target.value) })} />
        <span>{t("households ×")}</span>
        <input className="field" type="number" min={0} style={{ width: 44 }} value={x?.months ?? ""} onChange={(e) => setRow({ months: num(e.target.value) })} />
        <span>{t("months")} =</span>
        <b>{c > 0 ? sekShort(c) : "–"}</b>
        {(temp.rentPerMonth == null || temp.movingPerHousehold == null)
          ? <button className="btn mini" onClick={() => setAssOpen(true)}>{t("Set rent and moving cost…")}</button>
          : <span className="muted">({t("{r} SEK/month, moving {m} SEK", { r: fmtN(temp.rentPerMonth), m: fmtN(temp.movingPerHousehold) })})</span>}
      </div>
    );
  };
  const saveTemp = (next: TempHousing) => { setTemp(next); void putSetting("temp-housing", next).catch(() => {}); };
  const tempOf = (rowId: string) => {
    const x = temp.byRow[rowId], h = x?.households ?? 0, mo = x?.months ?? 0;
    return { households: h, months: mo, cost: h > 0 ? h * (mo * (temp.rentPerMonth ?? 0) + (temp.movingPerHousehold ?? 0)) : 0 };
  };
  /** Set a whole package (all parts + heating) on several buildings at once - always in the PLAN
      (2026-12-15, user: the optimiser works on the plan; scenarios are the alternatives you compare it with). */
  const applyPackages = (byRow: Record<string, Package>) => applyPlanPackages(byRow);
  const applyPlanPackages = (byRow: Record<string, Package>) => setChoices((s) => {
    const next = { ...s };
    for (const [rowId, p] of Object.entries(byRow))
      next[rowId] = { ...Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, p.envelope[c] ?? ""])), Heating: p.heating };
    return saveChoices(next);
  });
  const packageWith = (choose: (rowId: string, c: ChoiceKey) => string) => (rowId: string): Package => ({
    envelope: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, choose(rowId, c)]).filter(([, v]) => v)) as Envelope,
    heating: BASE_SYSTEM,   // district heating only (2026-12-15); a heat pump saved earlier is ignored
  });
  const packageOf = packageWith(chosen);

  /* Building models for the analysis (RC baseline, areas, U today). */
  const models = useMemo(() => {
    const m = new Map<string, BuildingModel>();
    for (const r of [...scoped, ...extraRows]) { const bm = buildingModel(r.id, r.b.addr ?? r.id, r.rc); if (bm) m.set(r.id, bm); }
    return m;
  }, [scoped, extraRows]);

  /* Optimiser: Pareto fronts per flagged building (computed on demand, cached per catalogue/prices). */
  const [fronts, setFronts] = useState<Record<string, OptPoint[]>>({});
  const [optBusy, setOptBusy] = useState<{ done: number; total: number } | null>(null);
  /* Multi-objective optimiser (2026-12-14): its packages are SUGGESTIONS per building, shown
     unsaved in the designer until the user saves them (one by one, or all at once). */
  const [optOpen, setOptOpen] = useState(false);
  const [optMulti, setOptMulti] = useState(false);
  /** Optimise, inside the designer (2026-12-29, user): the plan's side optimises the plan (unsaved
      suggestions), a scenario's side fills the scenario. "this building" or every building on that side. */
  const optLine = (side: "plan" | "scen", id: string) => {
    const plan = side === "plan", multi = plan && optMulti;
    return (
      <div className="row small" style={{ gap: 4, flexWrap: "wrap", marginBottom: 4 }}>
        <b>{t("Optimise for")}</b>
        <select className="field" value={multi ? "multi" : cheapBy} onChange={(e) => {
          if (e.target.value === "multi") setOptMulti(true); else { setOptMulti(false); setOptOpen(false); setCheapBy(e.target.value as Objective); }
        }}>
          <option value="lcc">{t("lowest life-cycle cost")}</option>
          <option value="invest">{t("lowest investment today")}</option>
          <option value="embodied">{t("lowest carbon from materials")}</option>
          <option value="lifeCarbon">{t("lowest total carbon (materials + energy use)")}</option>
          {plan && <option value="multi">{t("several goals at once…")}</option>}
        </select>
        {!multi && <select className="field" value={cheapWhich} onChange={(e) => setCheapWhich(e.target.value as "scope" | "one")}>
          <option value="one">{t("this building")}</option>
          <option value="scope">{plan ? t("all {n} buildings on the list", { n: measureRows.length }) : t("the branch's buildings without measures")}</option>
        </select>}
        <button className={`btn default${optOpen && multi ? " pressed" : ""}`} disabled={!!cheapBusy}
          title={multi ? t("Weigh more goals at once - embodied carbon, carbon from energy use, primary energy, disruption - and compare the best trade-offs")
            : t("Only packages that meet the climate goal: primary energy −{c} % from today", { c: ASSUMPTIONS.cityCutPct.value })}
          onClick={() => {
            if (multi) { setOptOpen(!optOpen); return; }
            if (plan) void suggestCheapest(cheapWhich === "one" ? [id] : scopeIds(null));
            else void suggestForScenario(cheapWhich === "one" ? [id] : undefined);
          }}>{multi && optOpen ? t("Close the optimiser") : t("Optimise")}</button>
        {cheapBusy ? <span>{t("Searching {d} / {n}…", { d: cheapBusy.done + 1, n: cheapBusy.total })}</span>
          : !multi && <span className="muted">{t("meets the climate goal (−{c} %) - or build your own below", { c: ASSUMPTIONS.cityCutPct.value })}</span>}
      </div>
    );
  };
  const [addForm, setAddForm] = useState<{ name: string; same: boolean } | null>(null);
  const [proposals, setProposals] = useState<Record<string, Package>>({});
  /** Buildings the open scenario brings in from the list (not flagged in the plan). */
  const planIds = useMemo(() => new Set(measureRows.map((r) => r.id)), [measureRows]);
  const scenAdded = useMemo(() => (scen?.list
    ? (scenListRows.get(scen.id) ?? []).map((r) => r.id).filter((id) => !planIds.has(id))
    : (scen?.added ?? []).filter((id) => rowOf.has(id) && !planIds.has(id))), [scen, scenListRows, planIds, rowOf]);
  /** The scenario's buildings: the flagged ones plus those it added. */
  const scenRows = useMemo(() => (!scen ? [] : scen.list ? scenListRows.get(scen.id) ?? []
    : [...measureRows, ...scenAdded.map((id) => rowOf.get(id)!)]), [scen, scenListRows, measureRows, scenAdded, rowOf]);
  const scopeIds = (sc: Scenario | null) => {
    if (sc?.list) return scenRows.map((r) => r.id);
    const ids = measureRows.map((r) => r.id);
    const own = sc?.buildings ? ids.filter((id) => sc.buildings!.includes(id)) : ids;
    return sc ? [...own, ...scenAdded] : own;
  };
  const partsOf = (p: Package): Record<string, string> =>
    ({ ...Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, p.envelope[c] ?? ""])), Heating: p.heating });
  const dropProposal = (id: string) => setProposals((x) => { const n = { ...x }; delete n[id]; return n; });
  /* The default (2026-12-14): Framtiden's drivers - the cheapest package that meets the climate goal.
     The multi-goal optimiser is the extra for weighing carbon, primary energy or disruption too. */
  const [cheapBy, setCheapBy] = useState<Objective>("lcc");
  const OBJ_LABEL: Record<Objective, string> = { lcc: "life-cycle cost", invest: "investment today", embodied: "carbon from materials", lifeCarbon: "total carbon (materials + energy use)" };
  const [cheapWhich, setCheapWhich] = useState<"scope" | "one">("one");
  const [cheapBusy, setCheapBusy] = useState<{ done: number; total: number } | null>(null);
  async function suggestCheapest(ids: string[]) {
    const byRow: Record<string, Package> = {};
    const none: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      setCheapBusy({ done: i, total: ids.length });
      await new Promise((res) => setTimeout(res, 0));          // keep the window responsive
      const bm = models.get(ids[i]!);
      const p = bm ? bestPackage(bm, prices, cheapBy, true) : null;
      if (p) byRow[ids[i]!] = p.pkg; else none.push(rowOf.get(ids[i]!)?.b.addr ?? ids[i]!);
    }
    setCheapBusy(null);
    setProposals((x) => ({ ...x, ...byRow }));
    // with a scenario open the plan's side keeps its own selection; designId is the scenario side's
    if (ids.length === 1 && byRow[ids[0]!] && !scen) setDesignId(ids[0]!);
    if (none.length) await wm.msg({ title: t("Suggest packages"), icon: "info", text: <>{t("No package in the Material Bank cuts these buildings' primary energy by {c} % from today, or their energy model is not ready; nothing was suggested for them:", { c: ASSUMPTIONS.cityCutPct.value })}<br /><span className="small">{none.join(", ")}</span></> });
  }
  /** Cheapest goal-meeting package for every scenario building with nothing chosen, saved IN the scenario
      (2026-12-17, user: a scenario starts with nothing; a button fills it). */
  async function suggestForScenario(only?: string[]) {
    if (!scen) return;
    const ids = only ?? scenRows.map((r) => r.id).filter((id) => !MEASURE_COMPONENTS.some((c) => scenChosen(id, c)));
    const byRow: Record<string, Partial<Record<string, string>>> = {};
    const none: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      setCheapBusy({ done: i, total: ids.length });
      await new Promise((res) => setTimeout(res, 0));
      const bm = models.get(ids[i]!);
      const p = bm ? bestPackage(bm, prices, cheapBy, true) : null;
      if (p) byRow[ids[i]!] = Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, p.pkg.envelope[c] ?? ""]));
      else none.push(rowOf.get(ids[i]!)?.b.addr ?? ids[i]!);
    }
    setCheapBusy(null);
    if (Object.keys(byRow).length) setScenarioChoices(scen.id, byRow, choices);
    await wm.msg({ title: t("Optimise the branch"), icon: "info", text: <>
      {only?.length === 1
        ? (Object.keys(byRow).length ? t("Saved in the branch for {a}: the package with the lowest {o} that meets the climate goal.", { a: rowOf.get(only[0]!)?.b.addr ?? only[0]!, o: t(OBJ_LABEL[cheapBy]) }) : null)
        : !ids.length ? t("Every building in the branch already has measures. Pick a building and choose \"this building\" to optimise it again.")
        : t("Saved in the branch for {n} of its buildings without measures.", { n: Object.keys(byRow).length })}
      {none.length > 0 && <><br />{t("No package meets the climate goal, or the energy model is not ready, for:")} <span className="small">{none.join(", ")}</span></>}</> });
  }
  /** An older scenario (measures on the plan's flagged buildings) gets a list of its own (2026-12-17, user):
      its buildings now and their measures as they are now (the plan's where it changed nothing). */
  function giveOwnList() {
    if (!scen || scen.list) return;
    const byRow: Record<string, Partial<Record<string, string>>> = {};
    for (const r of scenRows) byRow[r.id] = Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, scenChosen(r.id, c)]));
    setScenarioChoices(scen.id, byRow, choices);
    // the plan's whole list plus any buildings the scenario added, so the map shows something to edit
    setScenarioList(scen.id, [...new Set([...planPicked, ...scenRows.flatMap((r) => r.ids)])]);
  }
  useEffect(() => { if (scen && !scen.list && measureRows.length) giveOwnList(); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scen?.id, scen?.list, measureRows.length]);
  /* New scenario form */
  const [newScen, setNewScen] = useState<{ name: string; scope: "all" | "pick"; pick: Set<string>; copy: boolean } | null>(null);
  /* Add buildings from the list to the open scenario, and the merge window (2026-12-15) */
  const [addScen, setAddScen] = useState<{ q: string; pick: Set<string> } | null>(null);
  const [mergeTicks, setMergeTicks] = useState<Set<string> | null>(null);
  useEffect(() => { setFronts({}); }, [catVer, prices]);
  /* Optimise every flagged building in the background once its energy model is there, for the
     optimiser's plans in the robustness step (fronts are cached until prices/catalogue change). */
  const frontsBusy = useRef(false);
  useEffect(() => {
    if (step < STEP_AT("measures") || frontsBusy.current || optBusy) return;
    const todo = measureRows.map((r) => r.id).filter((id) => !fronts[id] && models.has(id));
    if (!todo.length) return;
    frontsBusy.current = true;
    void ensureFronts(todo).finally(() => { frontsBusy.current = false; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, measureRows, models, fronts]);
  async function ensureFronts(rowIds: string[]): Promise<Record<string, OptPoint[]>> {
    const out: Record<string, OptPoint[]> = { ...fronts };
    const todo = rowIds.filter((id) => !out[id] && models.has(id));
    if (!todo.length) return fronts;               // nothing new: no state change (the step-5 effect depends on fronts)
    for (let i = 0; i < todo.length; i++) {
      setOptBusy({ done: i, total: todo.length });
      await new Promise((res) => setTimeout(res, 0));          // keep the window responsive
      out[todo[i]!] = optimise(models.get(todo[i]!)!, prices);
    }
    setOptBusy(null);
    setFronts(out);
    return out;
  }
  /* Compare window for one building: your plan, the suggestion and the optimiser's three picks.
     (No button opens it since the Measures table was removed, 2026-12-14; kept for the robustness step.) */
  const [compare, setCompare] = useState<{ row: Row; initial: Variant[] } | null>(null);
  async function openCompare(r: Row) {
    const fr = await ensureFronts([r.id]);
    const init: Variant[] = [
      { id: "v0", name: t("Main"), pkg: packageOf(r.id) },
      { id: "v1", name: t("Material Bank suggestion"), pkg: {
        envelope: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, bbrSuggested(r.id, c)]).filter(([, v]) => v)) as Envelope, heating: BASE_SYSTEM } },
    ];
    const names: Record<OptRule, string> = { lcc: "Optimiser: lowest life-cycle cost", carbon: "Optimiser: lowest life-cycle carbon", goal: "Optimiser: cheapest that meets the climate goal" };
    (["lcc", "carbon", "goal"] as OptRule[]).forEach((rule, i) => {
      const p = fr[r.id] ? pickFromFront(fr[r.id]!, rule) : null;
      if (p) init.push({ id: `v${2 + i}`, name: t(names[rule]), pkg: p.pkg });
    });
    setCompare({ row: r, initial: init });
  }

  // EPSM RC with the measures' U-values, recalculated automatically (debounced).
  const [after, setAfter] = useState<Record<string, RcRes>>({});
  const [measureBusy, setMeasureBusy] = useState(false);
  /** The energy-model inputs for some buildings with their chosen measures (buildings with none are left out). */
  const rcBodies = (rs: Row[], choose: (rowId: string, c: ChoiceKey) => string): RcBody[] => {
    const bodies: RcBody[] = [];
    for (const r of rs) {
      const u: Partial<Record<string, number>> = {};
      for (const c of MEASURE_COMPONENTS) { const m = MEASURE_BY_CODE.get(choose(r.id, c)); if (m) u[U_FIELD[c]] = uAfter(m, u0Of(r.id, c)); }
      if (!Object.keys(u).length) continue;
      for (const b of allBodies.filter((x) => r.ids.includes(x.id))) bodies.push({ ...b, edits: { ...b.edits, ...u } });
    }
    return bodies;
  };
  const runBodies = async (bodies: RcBody[]) => {
    const res: Record<string, RcRes> = {};
    for (let i = 0; i < bodies.length; i += 25) {
      try { Object.assign(res, await rcRun(bodies.slice(i, i + 25))); } catch { /* shown as "…" */ }
    }
    return res;
  };
  // catVer: an edited price/U in the catalogue re-costs and re-simulates the measures.
  const runKey = JSON.stringify([catVer, measureRows.map((r) => [r.id, MEASURE_COMPONENTS.map((c) => chosen(r.id, c))])]);
  useEffect(() => {
    if (step < STEP_AT("measures")) return;
    const bodies = rcBodies(measureRows, chosen);
    if (!bodies.length) { setAfter({}); return; }
    let live = true;
    const h = setTimeout(async () => {
      setMeasureBusy(true);
      const res = await runBodies(bodies);
      if (live) { setAfter(res); setMeasureBusy(false); }
    }, 500);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, step, allBodies]);
  /* The open scenario: only its buildings that differ from the plan (or that it added) are run again. */
  const scenDiffers = (rowId: string) => scenAdded.includes(rowId) || MEASURE_COMPONENTS.some((c) => changedHere(rowId, c));
  /** …or only its solar panels differ (no new energy-model run needed for that). */
  const scenDiffersAny = (rowId: string) => scenDiffers(rowId) || changedHere(rowId, "PV");
  const [afterScen, setAfterScen] = useState<Record<string, RcRes>>({});
  const scenRunKey = JSON.stringify([catVer, scen?.id ?? null, scenRows.filter((r) => scenDiffers(r.id)).map((r) => [r.id, MEASURE_COMPONENTS.map((c) => scenChosen(r.id, c))])]);
  useEffect(() => {
    if (step !== STEP_AT("measures") || !scen) return;
    const bodies = rcBodies(scenRows.filter((r) => scenDiffers(r.id)), scenChosen);
    if (!bodies.length) { setAfterScen({}); return; }
    let live = true;
    const h = setTimeout(async () => {
      setMeasureBusy(true);
      const res = await runBodies(bodies);
      if (live) { setAfterScen(res); setMeasureBusy(false); }
    }, 500);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenRunKey, step, allBodies]);

  /** Per building: its measures, cost, heating before/after, life-cycle figures and climate check. */
  const tableFor = (rs: Row[], choose: (rowId: string, c: ChoiceKey) => string, afterRes: Record<string, RcRes>) => rs.map((r) => {
    const area: Record<MeasureComponent, number> = {
      Walls: r.rc?.wall_area_m2 ?? 0, Windows: r.rc?.window_area_m2 ?? 0, Roof: r.rc?.roof_area_m2 ?? 0, Floor: r.rc?.roof_area_m2 ?? 0,
    };
    const partKey: Record<MeasureComponent, "wall" | "win" | "roof" | "floor"> = { Walls: "wall", Windows: "win", Roof: "roof", Floor: "floor" };
    const parts: ReportMeasureRow["parts"] = MEASURE_COMPONENTS.flatMap((c) => {
      const m = MEASURE_BY_CODE.get(choose(r.id, c));
      return m ? [{ component: c, measure: m.code.includes(":") ? m.label : `${m.code} ${m.label}`, uBefore: r.rc?.u_used?.[partKey[c]] ?? null, uAfter: uAfter(m, r.rc?.u_used?.[partKey[c]]),
        areaM2: Math.round(area[c]), cost: area[c] * m.costPerM2 }] : [];
    });
    const before = r.rc?.heating_kwh ?? 0;
    const res = parts.length ? rowResult(r.ids, afterRes) : null;
    const afterKwh = parts.length ? (res && !res.error ? res.heating_kwh ?? null : null) : before;
    // Life-cycle view of the whole package (envelope + heating system). The heat
    // after renovation is RC's once it has run; until then the anchored estimate.
    const bm = models.get(r.id);
    const pkg = packageWith(choose)(r.id);
    const ev = bm ? evaluate(bm, pkg, prices, afterKwh) : null;
    const base = bm ? baselineEval(bm, prices) : null;
    const climate = bm && ev ? climateCheck(bm, ev) : null;
    const sys = HEATING_SYSTEMS.find((s) => s.id === pkg.heating);
    if (ev && sys && sys.id !== BASE_SYSTEM)
      parts.push({ component: "Heating system", measure: sys.name, uBefore: null, uAfter: null, areaM2: 0, cost: ev.investHeating });
    const th = tempOf(r.id);
    const tempCost = parts.length ? th.cost : 0;
    if (tempCost > 0) parts.push({ component: "Temporary housing", measure: t("{h} households × {m} months", { h: th.households, m: th.months }), uBefore: null, uAfter: null, areaM2: 0, cost: tempCost });
    // Solar panels (2026-12-30, user): PVGIS production, priced like the envelope works; not in the climate goal.
    const pvSpec = pvOf(choose(r.id, "PV"));
    let pv: PvResult | null = null;
    if (pvSpec && bm) {
      const c = centreOf(r.b.poly);
      const e = c ? seriesFor(c.lat, c.lon, pvSpec) : undefined;
      if (e?.state === "ok") pv = pvResult(pvSpec, bm.partArea.Roof, bm.areaM2, e.series, ASSUMPTIONS.studyPeriodYr.value, ASSUMPTIONS.discountRate.value,
        CARBON.electricity, prices.electricity / DEFAULT_PRICES.electricity);
      parts.push({ component: "Solar panels", measure: pv ? t("{k} kWp, {m} MWh a year", { k: fmtN(pv.kwp, 1), m: fmtN(pv.productionKwh / 1000, 1) })
        : t("{p} % of the roof - production not known yet", { p: pvSpec.roofPct }), uBefore: null, uAfter: null,
        areaM2: Math.round((bm.partArea.Roof * pvSpec.roofPct) / 100), cost: pv?.investSek ?? 0 });
    }
    const cost = parts.reduce((s, p) => s + p.cost, 0);
    const annual = (ev && base ? base.opCostYr - ev.opCostYr : 0) + (pv?.saveSekYr ?? 0);
    return { r, parts, cost, before, after: afterKwh, payback: annual > 0 && cost > 0 ? cost / annual : null, annual, ev, base, climate, pkg, temp: tempCost,
      pv, pvWaiting: !!pvSpec && !pv, pvLcc: pv?.lccBenefitSek ?? 0 };
  });
  /** The materials each building's measures need (2026-12-17): every layer of added insulation with its
      thickness, area and volume; windows with their area and number at the priced module; a complete
      Sektionsdata part (no layers known) by its area. Same areas as tableFor. */
  const materialsOf = (tb: { r: Row; parts: unknown[] }[], choose: (rowId: string, c: ChoiceKey) => string) => {
    const byBuilding: { address: string; items: ReportMaterial[] }[] = [];
    const total = new Map<string, ReportMaterial>();
    for (const { r, parts } of tb) {
      if (!parts.length) continue;
      const addr = r.b.addr ?? r.id;
      const area: Record<MeasureComponent, number> = { Walls: r.rc?.wall_area_m2 ?? 0, Windows: r.rc?.window_area_m2 ?? 0, Roof: r.rc?.roof_area_m2 ?? 0, Floor: r.rc?.roof_area_m2 ?? 0 };
      const items: ReportMaterial[] = [];
      for (const c of MEASURE_COMPONENTS) {
        const m = MEASURE_BY_CODE.get(choose(r.id, c));
        const a = area[c];
        if (!m || !(a > 0)) continue;
        if (m.layers?.length) {
          for (const l of m.layers) {
            if (!(l.t > 0) || (!l.cost && !l.co2 && !l.name)) continue;   // an air gap
            items.push({ part: c, name: l.name, kind: "layer", thicknessMm: l.t, areaM2: a, volumeM3: (a * l.t) / 1000, pieces: null,
              cost: l.cost * a, co2Kg: l.co2 == null ? null : l.co2 * a, buildings: [addr] });
          }
        } else if (m.window) {
          const piece = m.costPerM2 > 0 ? m.window.costPerPiece / m.costPerM2 : 0;
          items.push({ part: c, name: m.label, kind: "window", thicknessMm: null, areaM2: a, volumeM3: null, pieces: piece > 0 ? Math.ceil(a / piece) : null,
            cost: m.costPerM2 * a, co2Kg: m.co2PerM2 == null ? null : m.co2PerM2 * a, buildings: [addr] });
        } else {
          items.push({ part: c, name: m.code.includes(":") ? m.label : `${m.code} ${m.label}`, kind: "part", thicknessMm: null, areaM2: a, volumeM3: null, pieces: null,
            cost: m.costPerM2 * a, co2Kg: m.co2PerM2 == null ? null : m.co2PerM2 * a, buildings: [addr] });
        }
      }
      if (!items.length) continue;
      byBuilding.push({ address: addr, items });
      for (const it of items) {
        const k = `${it.part}|${it.name}|${it.thicknessMm ?? ""}`;
        const x = total.get(k);
        if (!x) { total.set(k, { ...it, buildings: [...it.buildings] }); continue; }
        x.areaM2 += it.areaM2; x.cost += it.cost;
        x.volumeM3 = x.volumeM3 == null || it.volumeM3 == null ? x.volumeM3 ?? it.volumeM3 : x.volumeM3 + it.volumeM3;
        x.pieces = x.pieces == null || it.pieces == null ? x.pieces ?? it.pieces : x.pieces + it.pieces;
        x.co2Kg = x.co2Kg == null && it.co2Kg == null ? null : (x.co2Kg ?? 0) + (it.co2Kg ?? 0);
        if (!x.buildings.includes(it.buildings[0]!)) x.buildings.push(it.buildings[0]!);
      }
    }
    const order = (m: ReportMaterial) => MEASURE_COMPONENTS.indexOf(m.part as MeasureComponent);
    return { total: [...total.values()].sort((a, b) => order(a) - order(b) || b.cost - a.cost), byBuilding };
  };
  // the energy model runs the buildings on the list (and the open branch's) before the rest of the stock
  useEffect(() => { setRcPriority([...measureRows, ...scenRows].flatMap((r) => r.ids)); }, [measureRows, scenRows]);
  /* Solar production per building and settings (PVGIS, cached); a new answer re-computes the tables. */
  const pvWanted = useMemo(() => {
    const out: { lat: number; lon: number; s: NonNullable<ReturnType<typeof pvOf>> }[] = [];
    const add = (ch: Record<string, Record<string, string>> | undefined) => {
      for (const [rowId, parts] of Object.entries(ch ?? {})) {
        const s = pvOf(parts?.PV); const c = s ? centreOf(rowOf.get(rowId)?.b.poly) : null;
        if (s && c) out.push({ lat: c.lat, lon: c.lon, s });
      }
    };
    add(choices as Record<string, Record<string, string>>);
    for (const sc of scn.list) add(sc.changes as Record<string, Record<string, string>>);
    return out;
  }, [choices, scn.list, rowOf]);
  const pvVer = usePvSeriesMany(pvWanted);
  usePvRetry(pvWanted.length > 0);
  const measureTable = useMemo(() => tableFor(measureRows, chosen, after),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [measureRows, after, prices, runKey, choices, models, temp, pvVer]);
  /** The open scenario's table: buildings it does not change keep the plan's energy-model result. */
  const scenTable = useMemo(() => {
    if (!scen) return null;
    const res: Record<string, RcRes> = { ...after };
    for (const r of scenRows) if (scenDiffers(r.id)) for (const id of r.ids) delete res[id];
    Object.assign(res, afterScen);
    return tableFor(scenRows, scenChosen, res);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scen, scenRows, after, afterScen, prices, choices, models, catVer, temp, pvVer]);
  type MTable = typeof measureTable;
  /** What merging the open scenario would change in the plan: added buildings, then each changed part.
      A conflict = the plan changed that part after the scenario first changed it. */
  type MergeItem = { key: string; rowId: string; addr: string; part?: MeasureComponent | "PV"; from?: string; to?: string; baseWas?: string; conflict?: boolean; added?: boolean; overwrite?: boolean };
  const mergeItems: MergeItem[] = useMemo(() => {
    if (!scen) return [];
    const out: MergeItem[] = [];
    for (const id of scenAdded) out.push({ key: `+${id}`, rowId: id, addr: rowOf.get(id)?.b.addr ?? id, added: true });
    for (const r of scenRows) for (const c of DESIGN_PARTS) {
      if (!changedHere(r.id, c)) continue;
      // own list: a part the scenario left empty is "nothing chosen", not "remove the plan's measure"
      if (scen.list && !scenChosen(r.id, c) && planIds.has(r.id)) continue;
      const bw = scen.base?.[r.id]?.[c];
      const overwrite = !!scen.list && planIds.has(r.id) && !!planChosen(r.id, c);
      out.push({ key: `${r.id}|${c}`, rowId: r.id, addr: r.b.addr ?? r.id, part: c, from: planChosen(r.id, c), to: scenChosen(r.id, c), baseWas: bw,
        conflict: !scen.list && bw !== undefined && bw !== planChosen(r.id, c) && !scenAdded.includes(r.id), overwrite });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scen, scenRows, scenAdded, choices, catVer]);
  function doMerge(ticks: Set<string>) {
    if (!scen) return;
    // a part of an added building only goes in with the building
    const items = mergeItems.filter((i) => ticks.has(i.key) && (i.added || !scenAdded.includes(i.rowId) || ticks.has(`+${i.rowId}`)));
    const next = { ...choices };
    for (const i of items) if (i.part) next[i.rowId] = { ...(next[i.rowId] ?? {}), [i.part]: i.to ?? "" };
    setChoices(saveChoices(next));
    const addedB = items.filter((i) => i.added).map((i) => i.rowId);
    if (addedB.length) { saveFlags(new Set([...flagged, ...addedB])); addPlanSelected(addedB.flatMap((id) => rowOf.get(id)?.ids ?? [id])); }
    const parts = items.filter((i) => i.part).map((i) => ({ rowId: i.rowId, part: i.part! }));
    markScenarioMerged(scen.id, parts, addedB);
    const name = scen.name;
    setMergeTicks(null); setActiveScenario(null);
    void wm.msg({ title: t("Review and merge"), icon: "info", text: t("Merged \"{name}\" into Main: {p} part changes and {b} added buildings. The branch is kept, marked as merged; anything you did not tick stays in it.", { name, p: parts.length, b: addedB.length }) });
  }
  const totalsOf = (tb: MTable) => {
    const area = (m: MTable[number]) => models.get(m.r.id)?.areaM2 ?? 0;
    const petBefore = tb.reduce((s, m) => s + (m.base?.petKwhM2 ?? 0) * area(m), 0);
    const petAfter = tb.reduce((s, m) => s + (m.ev?.petKwhM2 ?? m.base?.petKwhM2 ?? 0) * area(m), 0);
    return {
      cost: tb.reduce((s, m) => s + m.cost, 0),
      annualSavingSEK: tb.reduce((s, m) => s + m.annual, 0),
      lccSavingSEK: tb.reduce((s, m) => s + (m.base && m.ev ? m.base.lcc - m.ev.lcc - m.temp + m.pvLcc : 0), 0),
      cutPct: petBefore > 0 ? ((petBefore - petAfter) / petBefore) * 100 : 0,
      meetGoal: tb.filter((m) => m.parts.length && m.climate?.meets).length,
      n: tb.length,
      areaM2: tb.reduce((s, m) => s + area(m), 0),
      savingMWh: tb.reduce((s, m) => s + (m.after == null ? 0 : (m.before - m.after) / 1000), 0),
      embodiedT: tb.reduce((s, m) => s + (m.ev?.embodiedKg ?? 0) / 1000, 0),
      opCo2BeforeT: tb.reduce((s, m) => s + (m.base?.opCarbonYr ?? 0) / 1000, 0),
      opCo2AfterT: tb.reduce((s, m) => s + ((m.parts.length ? m.ev?.opCarbonYr : m.base?.opCarbonYr) ?? 0) / 1000, 0),
    };
  };
  const measureTotals = useMemo(() => ({
    cost: measureTable.reduce((s, m) => s + m.cost, 0),
    savingMWh: measureTable.reduce((s, m) => s + (m.after == null ? 0 : (m.before - m.after) / 1000), 0),
    heatBeforeMWh: measureTable.reduce((s, m) => s + m.before / 1000, 0),
    annualSavingSEK: measureTable.reduce((s, m) => s + m.annual, 0),
    embodiedT: measureTable.reduce((s, m) => s + (m.ev?.embodiedKg ?? 0) / 1000, 0),
    lccSavingSEK: measureTable.reduce((s, m) => s + (m.base && m.ev ? m.base.lcc - m.ev.lcc - m.temp + m.pvLcc : 0), 0),
    opCo2BeforeT: measureTable.reduce((s, m) => s + (m.base?.opCarbonYr ?? 0) / 1000, 0),
    opCo2AfterT: measureTable.reduce((s, m) => s + (m.ev?.opCarbonYr ?? 0) / 1000, 0),
    meetGoal: measureTable.filter((m) => m.parts.length && m.climate?.meets).length,
    designed: measureTable.filter((m) => m.parts.length).length,
  }), [measureTable]);

  /* Report (2026-12-15, user: "if there is additional scenario then to be shown at the report"): every
     scenario that still differs from the plan is compared with it there. Its changed buildings get their
     own energy-model run while the report step is open. */
  const addedOf = (sc: Scenario) => (sc.added ?? []).filter((id) => rowOf.has(id) && !planIds.has(id));
  const differsIn = (sc: Scenario, rowId: string) => DESIGN_PARTS.some((c) => chosenIn(sc, rowId, c) !== planChosen(rowId, c));
  const reportScens = useMemo(() => scn.list.map((sc) => {
    const own = sc.list ? scenListRows.get(sc.id) ?? [] : null;
    const added = own ? own.map((r) => r.id).filter((id) => !planIds.has(id)) : addedOf(sc);
    const rows = own ?? [...measureRows, ...added.map((id) => rowOf.get(id)!)];
    return { sc, added, rows, diff: rows.filter((r) => added.includes(r.id) || differsIn(sc, r.id)) };
  }).filter((x) => x.diff.length),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [scn.list, scenListRows, planIds, measureRows, rowOf, flagged, choices, catVer]);
  const [afterByScen, setAfterByScen] = useState<Record<string, Record<string, RcRes>>>({});
  const reportScenKey = JSON.stringify([catVer, reportScens.map((x) => [x.sc.id, x.diff.map((r) => [r.id, MEASURE_COMPONENTS.map((c) => chosenIn(x.sc, r.id, c))])])]);
  useEffect(() => {
    if ((cur !== "report" && cur !== "staged") || !reportScens.length) return;
    let live = true;
    const h = setTimeout(async () => {
      const out: Record<string, Record<string, RcRes>> = {};
      for (const x of reportScens) {
        const bodies = rcBodies(x.diff, (rowId, c) => chosenIn(x.sc, rowId, c));
        out[x.sc.id] = bodies.length ? await runBodies(bodies) : {};
      }
      if (live) setAfterByScen(out);
    }, 300);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportScenKey, cur, allBodies]);
  const measureName = (code: string) => { const m = MEASURE_BY_CODE.get(code); return m ? (m.code.includes(":") ? m.label : `${m.code} ${m.label}`) : t("No measure"); };   // "wk:…" codes are internal
  /** Each differing scenario's per-building table (its changed buildings with their own energy-model run). */
  const scenTables = useMemo(() => reportScens.map(({ sc, added, rows, diff }) => {
    const own = afterByScen[sc.id];
    const res: Record<string, RcRes> = { ...after };
    for (const r of diff) for (const id of r.ids) delete res[id];
    Object.assign(res, own ?? {});
    return { sc, added, diff, own, table: tableFor(rows, (rowId, c) => chosenIn(sc, rowId, c), res) };
  }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [reportScens, afterByScen, after, prices, models, temp, pvVer]);
  const scenarioReport: ReportScenario[] = useMemo(() => scenTables.map(({ sc, added, diff, own, table }) => {
    const planRow = new Map(measureTable.map((m) => [m.r.id, m]));
    const tot = (tb: MTable) => { const x = totalsOf(tb); return { cost: x.cost, annualSavingSEK: x.annualSavingSEK, lccSavingSEK: x.lccSavingSEK, cutPct: x.cutPct, meetGoal: x.meetGoal, n: x.n }; };
    return {
      name: sc.name, mergedAt: sc.merged?.at ?? null, estimate: !own,
      plan: tot(measureTable), scen: tot(table),
      buildings: diff.map((r) => {
        const p = planRow.get(r.id), s = table.find((m) => m.r.id === r.id);
        return {
          address: r.b.addr ?? r.id, added: added.includes(r.id),
          changes: MEASURE_COMPONENTS.filter((c) => chosenIn(sc, r.id, c) !== planChosen(r.id, c))
            .map((c) => ({ part: c, plan: added.includes(r.id) ? t("Not in Main") : measureName(planChosen(r.id, c)), scenario: measureName(chosenIn(sc, r.id, c)) })),
          planCost: p ? p.cost : null, scenCost: s?.cost ?? 0,
          planCutPct: p?.parts.length ? p.climate?.cutPct ?? null : null, scenCutPct: s?.parts.length ? s.climate?.cutPct ?? null : null,
          planMeets: p?.parts.length ? p.climate?.meets ?? null : null, scenMeets: s?.parts.length ? s.climate?.meets ?? null : null,
        };
      }),
    };
  }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [scenTables, measureTable, t]);

  /* ── climate goal & robustness ──────────────────────────────────────────── */
  // Today's stock in scope against the goal (Atemp-weighted PET).
  const stockClimate = useMemo(() => {
    let a = 0, pet = 0, n = 0;
    for (const bm of models.values()) { const b = baselineEval(bm, prices); a += bm.areaM2; pet += b.petKwhM2 * bm.areaM2; n++; }
    return { n, pet: a ? pet / a : null, target: a ? goalPet(pet / a) : null };
  }, [models, prices]);

  // Portfolio strategies for the regret analysis, all on the same anchored
  // estimate so they compare like with like (your plan's RC figures are in Measures).
  const [alpha, setAlpha] = useState(0.5);
  const [showAdvanced, setShowAdvanced] = useState(false);   // Hurwicz optimism: an advanced setting, hidden by default
  type Strategy = { id: string; label: string; byRow: Record<string, Package> | null; isBaseline?: boolean; isScenario?: boolean };
  const strategies: Strategy[] = useMemo(() => {
    const ids = measureRows.map((r) => r.id).filter((id) => models.has(id));
    const from = (f: (id: string) => Package | null) => {
      const out: Record<string, Package> = {};
      for (const id of ids) { const p = f(id); if (!p) return null; out[id] = p; }
      return out;
    };
    const front = (rule: OptRule) => from((id) => (fronts[id] ? pickFromFront(fronts[id]!, rule)?.pkg ?? null : null));
    return [
      { id: "none", label: "Do nothing (reference)", byRow: from(() => ({ envelope: {}, heating: BASE_SYSTEM })), isBaseline: true },
      { id: "yours", label: "Main", byRow: from(packageOf) },
      { id: "suggested", label: "Catalogue suggestion (meets the building regulations), keep district heating", byRow: from((id) => ({
          envelope: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, bbrSuggested(id, c)]).filter(([, v]) => v)) as Envelope, heating: BASE_SYSTEM })) },
      { id: "lcc", label: "Optimiser: lowest life-cycle cost", byRow: front("lcc") },
      { id: "carbon", label: "Optimiser: lowest life-cycle carbon", byRow: front("carbon") },
      { id: "goal", label: "Optimiser: cheapest that meets the climate goal", byRow: front("goal") },
      // every scenario, tested next to the plan (2026-12-29, user): its own buildings and its own measures
      ...scn.list.flatMap((sc): Strategy[] => {
        const sIds = (sc.list ? (scenListRows.get(sc.id) ?? []).map((r) => r.id) : [...ids, ...addedOf(sc)]).filter((id) => models.has(id));
        const pk = packageWith((id, c) => chosenIn(sc, id, c));
        const byRow = Object.fromEntries(sIds.map((id) => [id, pk(id)]));
        if (!Object.values(byRow).some((p) => Object.keys(p.envelope).length)) return [];   // nothing designed yet
        return [{ id: `scen:${sc.id}`, label: sc.name, byRow, isScenario: true }];
      }),
    ];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureRows, models, fronts, choices, recs, catVer, scen, scn.list, scenListRows]);
  useEffect(() => { if (cur === "goal") void ensureFronts(measureRows.map((r) => r.id)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [step, measureRows, fronts]);

  /** Robustness rows: your plan, then the scenarios, then the standard packages for reference (2026-12-29). */
  const rankOf = (r: { id: string; isScenario?: boolean }) => (r.id === "yours" ? 0 : r.isScenario ? 1 : 2);
  const decision = useMemo(() => {
    const af = annuityFactor();
    const valid = strategies.filter((s) => s.byRow && Object.keys(s.byRow).length);
    if (valid.length < 2) return null;
    const rows = valid.map((s) => {
      let invest = 0, life = 0, carbon = 0, meet = 0;
      const benefits = FUTURES.map(() => 0);
      for (const [id, pkg] of Object.entries(s.byRow!)) {
        const bm = models.get(id)!;
        const e0 = evaluate(bm, pkg, prices);
        invest += e0.invest; life += e0.invest + e0.replacementsPV + e0.omYr * af; carbon += e0.lifeCarbonKg;
        if (climateCheck(bm, e0).meets) meet++;
        FUTURES.forEach((f, k) => {
          const p = scaled(prices, f.price.mult), bf = withClimate(bm, f.climate.heatMult);
          benefits[k]! += (baselineEval(bf, p).opCostYr - evaluate(bf, pkg, p).opCostYr) * af;
        });
      }
      const n = Object.keys(s.byRow!).length;
      // the climate goal is a requirement: only plans where every building meets it can be picked
      return { id: s.id, label: s.label, isBaseline: s.isBaseline, isScenario: s.isScenario, invest, carbonT: carbon / 1000, meet, n, eligible: !s.isBaseline && meet === n,
        benefits: benefits.map((b) => b - life) };
    });
    const rm = regretMatrix(rows, alpha);
    return { rows: rows.map((r) => ({ ...r, ...rm.rows.find((x) => x.id === r.id)! })), picks: rm.picks, bestPer: rm.bestPer };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strategies, models, prices, alpha]);

  const sekShort = (v: number) => {
    const a = Math.abs(v), s = a >= 1e6 ? `${fmtN(a / 1e6, 1)} MSEK` : a >= 1e4 ? `${fmtN(a / 1e3)} kSEK` : `${fmtN(a)} SEK`;
    return v < 0 && s !== "0 SEK" ? `−${s}` : s;
  };

  /* ── staged plan: the measures of every flagged building, timed within a budget ──
     Milestones (climate goals by a year) come first, then as much of the plan as
     fits, then the best timing. The plan is solved for each energy-price future;
     minimax regret says which timing holds up best. Steps already carried out are
     kept fixed ("Advance one year" = a rolling-horizon re-plan). */
  /* kinds: building = every building ≤ value kWh/m²; buildingCut = every building −value % vs today;
     portfolio = the plan's buildings together −value % vs today */
  type Milestone = { id: string; year: number; kind: "building" | "buildingCut" | "portfolio"; value: number | null; enabled: boolean };
  const MILESTONE_INFO: Record<string, { label: string; source: string }> = {
    gbg2030: { label: "Gothenburg 2030: every building's primary energy −{v} % vs today", source: "Göteborgs Stad miljö- och klimatprogram 2021–2030: primary energy use in homes and premises −30 % by 2030, applied to each building against its use today" },
    epbd2030: { label: "EU 2030: average primary energy of Main's buildings −{v} % vs today", source: "EU Energy Performance of Buildings Directive (2024/1275), Article 9: residential stock average primary energy −16 % by 2030 vs 2020 (today's level stands in for 2020)" },
    epbd2035: { label: "EU 2035: average primary energy −{v} % vs today", source: "EU Energy Performance of Buildings Directive (2024/1275), Article 9: −20 to 22 % by 2035 vs 2020" },
    zeb2050: { label: "2050: every building's primary energy ≤ {v} kWh/m²", source: "EU Energy Performance of Buildings Directive: a zero-emission building stock by 2050. Sweden has not set its zero-emission threshold yet and no Gothenburg 2050 target was found — enter Poseidon's own level" },
  };
  const DEFAULT_MILESTONES: Milestone[] = [
    { id: "gbg2030", year: 2030, kind: "buildingCut", value: ASSUMPTIONS.cityCutPct.value, enabled: true },
    { id: "epbd2030", year: 2030, kind: "portfolio", value: 16, enabled: false },
    { id: "epbd2035", year: 2035, kind: "portfolio", value: 20, enabled: false },
    { id: "zeb2050", year: 2050, kind: "building", value: null, enabled: false },
  ];
  type StageState = StageSettings & { urgentFirst: boolean; priorityFirst?: boolean; milestones: Milestone[]; done: Record<string, number>; scenario: string; v?: number;
    /** measures the user dragged to a year themselves: item id → calendar year (the optimiser plans the rest around them) */
    fixed?: Record<string, number> };
  // Default (2026-12-15, user): stage the measures over the years left before Gothenburg's 2030 goal
  // (from next year to 2029), so the plan is done in time; the user can change it.
  const START = new Date().getFullYear() + 1;
  const DEFAULT_STAGE: StageState = {
    startYear: START, years: Math.max(1, 2030 - START), budget: 20_000_000, carbonPriceSekT: 0, costGrowthPct: 0,
    maxBuildingsPerYear: null, urgentFirst: true, priorityFirst: true, milestones: DEFAULT_MILESTONES, done: {}, scenario: "base", v: 3, fixed: {},
  };
  const [stage, setStage] = useState<StageState>(DEFAULT_STAGE);
  useEffect(() => {
    getSetting<Partial<StageState>>("staged-settings").then((v) => {
      if (!v) return;
      // a saved milestone of another kind (the 84 kWh/m² Gothenburg goal before 2026-12-14) keeps only its on/off and year
      const ms = DEFAULT_MILESTONES.map((d) => {
        const sv = (v.milestones ?? []).find((m) => m.id === d.id);
        return !sv ? d : sv.kind === d.kind ? { ...d, ...sv } : { ...d, enabled: sv.enabled, year: sv.year };
      });
      // settings saved before v2 still carry the old 10-year default: move them to "until 2030"
      const period = (v.v ?? 1) < 2 ? { startYear: DEFAULT_STAGE.startYear, years: DEFAULT_STAGE.years } : {};
      // The "year done → re-plan" button was removed (2026-12-15, user: it is early 2027, nothing is built yet).
      // Settings it touched (steps marked done, start year/years/budget moved on) go back to the defaults.
      const undone = (v.v ?? 1) < 3 && Object.keys(v.done ?? {}).length
        ? { startYear: DEFAULT_STAGE.startYear, years: DEFAULT_STAGE.years, budget: DEFAULT_STAGE.budget } : {};
      const next = { ...DEFAULT_STAGE, ...v, ...period, ...undone, v: 3, milestones: ms, done: {} };
      setStage(next);
      if ((v.v ?? 1) < 3) void putSetting("staged-settings", next).catch(() => {});
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const updateStage = (p: Partial<StageState>) => setStage((s) => { const n = { ...s, ...p }; void putSetting("staged-settings", n).catch(() => {}); return n; });
  const [assOpen, setAssOpen] = useState(false);
  const assValues: AssumptionValues = {
    heatPrice, heatCarbon: hvacCarbon("district_heating"),
    studyPeriodYr: ASSUMPTIONS.studyPeriodYr.value, discountPct: ASSUMPTIONS.discountRate.value * 100, cityCutPct: ASSUMPTIONS.cityCutPct.value,
    carbonPriceSekT: stage.carbonPriceSekT, costGrowthPct: stage.costGrowthPct, tempRent: temp.rentPerMonth, tempMoving: temp.movingPerHousehold,
  };
  async function saveAssumptions(v: AssumptionValues) {
    setAssOpen(false);
    if (v.heatPrice !== heatPrice) setCarrier("prices", "district_heating", v.heatPrice);
    if (v.heatCarbon !== assValues.heatCarbon) setCarrier("carbon", "district_heating", v.heatCarbon);
    const nTemp = { ...temp, rentPerMonth: v.tempRent, movingPerHousehold: v.tempMoving };
    const nStage = { ...stage, carbonPriceSekT: Math.max(0, v.carbonPriceSekT), costGrowthPct: v.costGrowthPct };
    setTemp(nTemp); setStage(nStage);
    const core: EditableAssumptions = { studyPeriodYr: v.studyPeriodYr, discountRate: v.discountPct / 100, cityCutPct: v.cityCutPct };
    const coreChanged = core.studyPeriodYr !== ASSUMPTIONS.studyPeriodYr.value || core.discountRate !== ASSUMPTIONS.discountRate.value || core.cityCutPct !== ASSUMPTIONS.cityCutPct.value;
    // saved before a re-mount reads them back
    await Promise.all([putSetting("temp-housing", nTemp), putSetting("staged-settings", nStage), coreChanged ? putSetting("assumptions", core) : null].map((x) => x?.catch(() => {})));
    if (coreChanged) setAssumptions(core);
  }
  const setMilestone = (id: string, p: Partial<Milestone>) => updateStage({ milestones: stage.milestones.map((m) => (m.id === id ? { ...m, ...p } : m)) });

  /** The plan's steps, priced at one set of energy prices. */
  /* A flagged building with no saved measures is staged with the default suggestion - the
     cheapest package (life-cycle cost) that meets the climate goal - so every building gets a
     timeline (2026-12-15). Marked "suggested" until measures are saved in the Measures step. */
  const defaultsFor = (tb: MTable) => {
    const out: Record<string, Package> = {};
    for (const m of tb) {
      if (Object.keys(m.pkg.envelope).length) continue;
      const bm = models.get(m.r.id);
      const best = bm ? bestPackage(bm, prices, "lcc", true) : null;
      if (best) out[m.r.id] = best.pkg;
    }
    return out;
  };
  const stagedDefaults = useMemo(() => defaultsFor(measureTable),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [measureTable, models, prices]);
  const buildStagesFor = (tb: MTable, defaults: Record<string, Package>, p: Prices) => tb.flatMap((m) => {
    const bm = models.get(m.r.id);
    if (!bm) return [];
    const rec = recs.get(m.r.id) ?? {};
    const urgent = new Set(Object.entries(rec).filter(([, v]) => v.level === "needed").map(([k]) => k));
    const dflt = defaults[m.r.id];
    const sb = stageItems(bm, dflt ?? m.pkg, p, dflt ? null : m.after, urgent);
    // temporary housing goes with the building's envelope works, shared by their cost
    const tc = tempOf(m.r.id).cost, env = sb.items.filter((i) => i.part !== "Heating" && i.part !== "PV");
    const envCost = env.reduce((a, i) => a + i.cost, 0);
    if (tc > 0) for (const i of env) i.cost += envCost > 0 ? (tc * i.cost) / envCost : tc / env.length;
    // Solar panels (2026-12-30): their own step - bill saving at this price future, no heat or primary-energy change.
    if (m.pv && m.pv.kwp > 0) {
      const f = prices.electricity > 0 ? p.electricity / prices.electricity : 1;
      sb.items.push({ id: `${m.r.id}|PV`, building: sb.id, address: sb.address, part: "PV", label: t("Solar panels {k} kWp", { k: fmtN(m.pv.kwp, 1) }),
        cost: m.pv.investSek, embodiedKg: 0, lifeYr: m.pv.lifeYr, omYr: m.pv.omSekYr * f,
        saveSekYr: pvAvgSaving(m.pv, ASSUMPTIONS.studyPeriodYr.value) * f, saveCo2Yr: m.pv.co2AvoidKgYr, saveDelivered: 0, savePetKwh: 0, urgent: false });
    }
    return sb.items.length ? [sb] : [];
  });
  const scenarioStages = useMemo(() => Object.fromEntries(PRICE_SCENARIOS.map((sc) => [sc.key, buildStagesFor(measureTable, stagedDefaults, scaled(prices, sc.mult))])) as Record<string, StageBuilding[]>,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [measureTable, models, prices, recs, stagedDefaults, temp]);
  const stageBuildings = scenarioStages.base ?? [];
  const isDone = (id: string) => stage.done[id] != null;

  /** Milestone rows for the solver (need already reduced by finished steps), and what each asks. */
  const milestonesFor = (stageBuildings: StageBuilding[]) => {
    const rows: { id: string; by: number; need: number; coeffs: [string, number][] }[] = [];
    const info: { m: Milestone; by: number; unreachable: string[] }[] = [];
    for (const m of stage.milestones) {
      if (!m.enabled || m.value == null || m.year < stage.startYear) continue;
      const by = Math.min(stage.years, m.year - stage.startYear + 1);
      const unreachable: string[] = [];
      if (m.kind === "building" || m.kind === "buildingCut") {
        for (const b of stageBuildings) {
          const tgt = m.kind === "building" ? m.value : b.base.petKwhM2 * (1 - m.value / 100);
          const total = (b.base.petKwhM2 - tgt) * b.areaM2;
          if (total <= 0) continue;
          const doneSave = b.items.filter((i) => isDone(i.id)).reduce((s, i) => s + i.savePetKwh, 0);
          const open = b.items.filter((i) => !isDone(i.id));
          if (doneSave + open.reduce((s, i) => s + Math.max(0, i.savePetKwh), 0) < total - 1e-6) unreachable.push(b.address);
          rows.push({ id: `${m.id}|${b.id}`, by, need: total - doneSave, coeffs: open.map((i) => [i.id, i.savePetKwh]) });
        }
      } else {
        const base = stageBuildings.reduce((s, b) => s + b.base.petKwhM2 * b.areaM2, 0);
        const total = (m.value / 100) * base;
        const all = stageBuildings.flatMap((b) => b.items);
        const doneSave = all.filter((i) => isDone(i.id)).reduce((s, i) => s + i.savePetKwh, 0);
        if (all.reduce((s, i) => s + Math.max(0, i.savePetKwh), 0) < total - 1e-6) unreachable.push(t("Main as a whole"));
        rows.push({ id: m.id, by, need: total - doneSave, coeffs: all.filter((i) => !isDone(i.id)).map((i) => [i.id, i.savePetKwh]) });
      }
      info.push({ m, by, unreachable });
    }
    return { rows, info };
  };
  const milestonePlan = useMemo(() => milestonesFor(stageBuildings),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [stage.milestones, stage.startYear, stage.years, stage.done, stageBuildings]);

  /** Time some buildings' measures with the staged optimiser (backend MILP). useMoves: honour the user's placements. */
  const solveStaged = async (bs: StageBuilding[], msRows: ReturnType<typeof milestonesFor>["rows"], useMoves: boolean): Promise<PlanResult> => {
    const g = 1 + stage.costGrowthPct / 100;
    const after: [string, string][] = [];
    for (const b of bs) {
      const env = b.items.filter((i) => i.part !== "Heating" && i.part !== "PV");
      const heat = b.items.find((i) => i.part === "Heating");
      if (heat) for (const e of env) after.push([e.id, heat.id]);
      // solar panels go on with or after a new roof, never before it
      const roof = b.items.find((i) => i.part === "Roof"), pv = b.items.find((i) => i.part === "PV");
      if (roof && pv) after.push([roof.id, pv.id]);
      const wall = b.items.find((i) => i.part === "Walls"), win = b.items.find((i) => i.part === "Windows");
      if (wall && win) after.push([wall.id, win.id]);
    }
    const ids = new Set(bs.flatMap((b) => b.items.map((i) => i.id)));
    // the user's placements, as plan-year indexes (a placement outside the current period is ignored)
    const fixedNow = useMoves ? Object.fromEntries(Object.entries(stage.fixed ?? {})
      .map(([id, yr]) => [id, yr - stage.startYear] as const).filter(([id, y]) => ids.has(id) && y >= 0 && y < stage.years)) : {};
    const items = bs.flatMap((b) => b.items.filter((it) => !isDone(it.id)).map((it) => ({
      id: it.id, building: b.id, cost0: it.cost,
      costs: Array.from({ length: stage.years }, (_, y) => it.cost * Math.pow(g, y)),
      // Deferring a part that is past its service life is charged 3 % of its cost a year (risk of failure, emergency repair).
      // Priority buildings (2026-12-29, user): deferring them is charged 5 % of the cost a year, so they come first.
      values: Array.from({ length: stage.years }, (_, y) => stageValue(it, y, stage) - (stage.urgentFirst && it.urgent ? 0.03 * it.cost * y : 0)
        - (stage.priorityFirst !== false && flagged.has(b.id) ? 0.05 * it.cost * y : 0)),
    })));
    // A finished step no longer constrains the order: drop rules that involve it.
    const open = after.filter(([a, b]) => !isDone(a) && !isDone(b));
    const r = await fetch("/api/poseidon/staged-plan", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ years: stage.years, budget: stage.budget, items, after: open, max_buildings_per_year: stage.maxBuildingsPerYear || null,
        milestones: msRows, fixed: fixedNow }) });
    const j = await r.json();
    if (!r.ok) {
      const e = new Error(j.detail === "moved_measures_do_not_fit"
        ? t("Your moves do not fit: by then not enough budget has been released, or windows were placed before the walls. Move something back or raise the budget.")
        : typeof j.detail === "string" ? j.detail : `HTTP ${r.status}`);
      (e as Error & { moves?: boolean }).moves = j.detail === "moved_measures_do_not_fit";
      throw e;
    }
    return j;
  };
  type PlanResult = { schedule: Record<string, number | null>; status: string; covered: number; total: number; seconds: number; shortfall: Record<string, number> };
  const [plans, setPlans] = useState<Record<string, PlanResult>>({});
  const [planBusy, setPlanBusy] = useState(false);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const planKey = JSON.stringify([[...flagged].sort(), { ...stage, scenario: undefined }, Object.entries(scenarioStages).map(([k, bs]) => [k, bs.map((b) => b.items.map((i) => [i.id, Math.round(i.cost), Math.round(i.saveSekYr)]))])]);
  useEffect(() => {
    if (step !== STEP_AT("staged") || !stageBuildings.length || !(stage.years >= 1) || !(stage.budget >= 0)) return;
    let live = true;
    const h = setTimeout(async () => {
      setPlanBusy(true); setPlanErr(null);
      const solveFor = async (key: string): Promise<[string, PlanResult]> => [key, await solveStaged(scenarioStages[key]!, milestonePlan.rows, true)];
      try {
        const res = await Promise.all(PRICE_SCENARIOS.map((sc) => solveFor(sc.key)));
        if (live) setPlans(Object.fromEntries(res));
      } catch (e) { if (live) setPlanErr((e as Error).message); }
      finally { if (live) setPlanBusy(false); }
    }, 600);
    return () => { live = false; clearTimeout(h); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey, step]);

  const plan: PlanResult | null = plans[stage.scenario] ?? plans.base ?? null;
  /** The schedule with finished steps placed before the start (they count from year one). */
  const fullSchedule = useMemo(() => {
    if (!plan) return null;
    const s: Record<string, number | null> = { ...plan.schedule };
    for (const id of Object.keys(stage.done)) s[id] = -1;
    return s;
  }, [plan, stage.done]);
  const timeline = useMemo(() => (fullSchedule ? stageTimeline(stageBuildings, fullSchedule, stage) : null), [fullSchedule, stageBuildings, stage]);
  const planCost = stageBuildings.reduce((s, b) => s + b.items.filter((i) => !isDone(i.id)).reduce((a, i) => a + i.cost, 0), 0);
  const doneItems = stageBuildings.flatMap((b) => b.items.filter((i) => isDone(i.id)));
  const unscheduled = plan ? stageBuildings.flatMap((b) => b.items.filter((i) => !isDone(i.id) && plan.schedule[i.id] == null)) : [];

  /** Where each milestone stands with the shown plan. */
  const milestoneStatusFor = (stageBuildings: StageBuilding[], fullSchedule: Record<string, number | null> | null, milestonePlan: ReturnType<typeof milestonesFor>) => {
    if (!fullSchedule) return [];
    return milestonePlan.info.map(({ m, unreachable }) => {
      const doneBy = (i: StageItem) => { const y = fullSchedule[i.id]; return y != null && stage.startYear + y <= m.year; };
      if (m.kind === "building" || m.kind === "buildingCut") {
        let ok = 0;
        for (const b of stageBuildings) {
          const pet = b.base.petKwhM2 * b.areaM2 - b.items.filter(doneBy).reduce((s, i) => s + i.savePetKwh, 0);
          const tgt = m.kind === "building" ? (m.value ?? 0) : b.base.petKwhM2 * (1 - (m.value ?? 0) / 100);
          if (pet / b.areaM2 <= tgt + 1e-9) ok++;
        }
        return { m, unreachable, text: t("{ok} of {n} buildings meet it by {y}", { ok, n: stageBuildings.length, y: m.year }), met: ok === stageBuildings.length };
      }
      const base = stageBuildings.reduce((s, b) => s + b.base.petKwhM2 * b.areaM2, 0);
      const saved = stageBuildings.flatMap((b) => b.items).filter(doneBy).reduce((s, i) => s + i.savePetKwh, 0);
      const pct = base ? (saved / base) * 100 : 0;
      return { m, unreachable, text: t("−{p} % by {y} (goal −{g} %)", { p: Math.round(pct), y: m.year, g: m.value ?? 0 }), met: pct + 1e-9 >= (m.value ?? 0) };
    });
  };
  const milestoneStatus = useMemo(() => milestoneStatusFor(stageBuildings, fullSchedule, milestonePlan),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [fullSchedule, milestonePlan, stageBuildings, stage.startYear]);

  /* Scenarios in the staged plan (2026-12-16, user: "show the scenarios in the staged plan too"): a scenario
     that differs from the plan is timed by the same optimiser (same budget, years, milestones, base prices) and
     shown read-only under the plan's timeline. The user's moves apply where the scenario has the same part. */
  const [stageScenId, setStageScenId] = useState<string | null | undefined>(undefined);   // undefined = the first one
  const stageScen = stageScenId === null ? null : scenTables.find((x) => x.sc.id === stageScenId) ?? scenTables[0] ?? null;
  const scenDefaults = useMemo(() => (stageScen ? defaultsFor(stageScen.table) : {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stageScen, models, prices]);
  const scenStageBuildings = useMemo(() => (stageScen ? buildStagesFor(stageScen.table, scenDefaults, prices) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stageScen, scenDefaults, prices, models, recs]);
  const scenMilestones = useMemo(() => milestonesFor(scenStageBuildings),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scenStageBuildings, stage.milestones, stage.startYear, stage.years]);
  const scenPlanKey = JSON.stringify([stageScen?.sc.id ?? null, { ...stage, scenario: undefined }, scenStageBuildings.map((b) => b.items.map((i) => [i.id, Math.round(i.cost), Math.round(i.saveSekYr)]))]);
  const [scenPlan, setScenPlan] = useState<{ key: string; res: PlanResult; movesDropped: boolean } | null>(null);
  useEffect(() => {
    if (step !== STEP_AT("staged") || !scenStageBuildings.length || !(stage.years >= 1) || !(stage.budget >= 0)) return;
    let live = true;
    const h = setTimeout(async () => {
      let res: PlanResult, dropped = false;
      try { res = await solveStaged(scenStageBuildings, scenMilestones.rows, true); }
      catch (e) {
        if (!(e as Error & { moves?: boolean }).moves) return;
        // the user's moves were made for the plan; if they do not fit the scenario, time it freely
        try { res = await solveStaged(scenStageBuildings, scenMilestones.rows, false); dropped = true; } catch { return; }
      }
      if (live) setScenPlan({ key: scenPlanKey, res, movesDropped: dropped });
    }, 700);
    return () => { live = false; clearTimeout(h); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenPlanKey, step]);
  const scenPlanNow = scenPlan?.key === scenPlanKey ? scenPlan : null;
  const scenMilestoneStatus = useMemo(() => milestoneStatusFor(scenStageBuildings, scenPlanNow?.res.schedule ?? null, scenMilestones),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scenPlanNow, scenStageBuildings, scenMilestones]);
  /** Plan vs scenario, side by side: measures, investment, what fits, primary energy cut at the end, milestones. */
  const stageSummary = (bs: StageBuilding[], schedule: Record<string, number | null>, ms: { met: boolean }[]) => {
    const all = bs.flatMap((b) => b.items);
    const fit = all.filter((i) => schedule[i.id] != null);
    const pet0 = bs.reduce((s2, b) => s2 + b.base.petKwhM2 * b.areaM2, 0);
    return { measures: all.length, fitted: fit.length, cost: all.reduce((s2, i) => s2 + i.cost, 0), fittedCost: fit.reduce((s2, i) => s2 + i.cost, 0),
      cutPct: pet0 > 0 ? (fit.reduce((s2, i) => s2 + i.savePetKwh, 0) / pet0) * 100 : 0, milestonesMet: ms.filter((m) => m.met).length, milestones: ms.length, buildings: bs.length };
  };
  /** One timeline row per building: per year the parts, investment, that year's improvement and the cut so far. */
  const timelineRowsFor = (bs: StageBuilding[], schedule: Record<string, number | null>, defaults: Record<string, Package>): TimelineRow[] => bs.map((b) => {
    const pet0 = b.base.petKwhM2 * b.areaM2;
    // primary energy cut once the measures scheduled up to and including year y are in place
    const cutAfter = (y: number) => {
      const saved = b.items.reduce((s2, i) => { const at = schedule[i.id]; return at != null && at <= y ? s2 + i.savePetKwh : s2; }, 0);
      return pet0 > 0 ? (saved / pet0) * 100 : 0;
    };
    return {
      id: b.id, name: b.address, suggested: !!defaults[b.id], pet0,
      cost: b.items.filter((i) => schedule[i.id] != null).reduce((s2, i) => s2 + i.cost, 0),
      end: cutAfter(stage.years - 1),
      years: Array.from({ length: stage.years }, (_, y) => {
        const items = b.items.filter((i) => schedule[i.id] === y);
        return { items, cut: cutAfter(y), gain: cutAfter(y) - (y > 0 ? cutAfter(y - 1) : 0),
          cost: items.reduce((s2, i) => s2 + i.cost, 0), savedPet: items.reduce((s2, i) => s2 + i.savePetKwh, 0) };
      }),
    };
  });

  /** Minimax regret over the price futures: each future's optimal timing, judged in every future. */
  const stageRegret = useMemo(() => {
    if (PRICE_SCENARIOS.some((sc) => !plans[sc.key])) return null;
    const valueIn = (sched: Record<string, number | null>, sk: string) =>
      (scenarioStages[sk] ?? []).flatMap((b) => b.items).reduce((s, it) => {
        const y = sched[it.id];
        return y == null || isDone(it.id) ? s : s + stageValue(it, y, stage);
      }, 0);
    const options = [
      { id: "none", label: "Nothing more done (reference)", isBaseline: true, benefits: PRICE_SCENARIOS.map(() => 0) },
      ...PRICE_SCENARIOS.map((p) => ({ id: p.key, label: p.label, benefits: PRICE_SCENARIOS.map((s) => valueIn(plans[p.key]!.schedule, s.key)) })),
    ];
    return regretMatrix(options, alpha);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plans, scenarioStages, stage, alpha]);


  /* ── report ─────────────────────────────────────────────────────────────── */
  const [reportTitle, setReportTitle] = useState(() => `${t("Renovation priorities")} ${new Date().toISOString().slice(0, 10)}`);
  const [savingReport, setSavingReport] = useState(false);
  const reportContent: ReportContent = useMemo(() => {
    const rankRows = ranked.map(({ p, r }, i) => ({ p, r, i }))
      .filter(({ r, i }) => flagged.has(r.id) || i < 20);
    const geoFixed = scoped.filter((r) => r.rc?.geometry && r.rc.geometry !== "ok" && r.rc.geometry !== "outline_mismatch").length;
    const geoBad = scoped.filter((r) => r.rc?.geometry === "outline_mismatch").length;
    // the list's areas, most buildings first
    const areaCount = new Map<string, number>();
    scoped.forEach((r) => { const a = r.b.area ?? "–"; areaCount.set(a, (areaCount.get(a) ?? 0) + 1); });
    const topAreas = [...areaCount].sort((a, b) => b[1] - a[1]);
    const scopeBits = `${t("{n} buildings picked on the Poseidon Map", { n: scoped.length })}: ${topAreas.slice(0, 4).map(([a]) => a).join(", ")}${topAreas.length > 4 ? ` ${t("and {n} more areas", { n: topAreas.length - 4 })}` : ""}`;
    return {
      createdAt: new Date().toISOString(),
      scope: { description: scopeBits, buildings: scoped.length, atempM2: Math.round(scoped.reduce((s, r) => s + (r.b.atemp ?? 0), 0)) },
      weights: { ...weights, how: ws.mode === "ahp" ? `AHP, CR ${ahp.CR.toFixed(2)}` : ws.mode === "manual" ? t("Set weights") : t(ws.preset) },
      method: [
        `${t(C_LABEL.E)}: ${t("How much heat the building needs per m² a year, from the energy model (EPSM). {lo} kWh or less gives 0 points, {hi} or more gives 100.", { lo: E_LO, hi: E_HI })}`,
        `${t(C_LABEL.F)}: ${t("Damage found on façade photos. Cracks and bulging count most; damage only the AI model saw counts half. Buildings without photos are ranked without this criterion.")}`,
        `${t(C_LABEL.C)}: ${t("Older and bigger buildings get more points (age 60 %, size 40 %).")}`,
        t("Parts (walls, windows, roof, floor) are judged on age against typical service lives (IVL Swedish Environmental Research Institute), façade defects and U-value against the renovation requirement in the Swedish building regulations."),
      ],
      ranking: rankRows.map(({ p, r, i }) => ({
        rank: i + 1, address: r.b.addr ?? r.id, area: r.b.area ?? null, year: r.b.year ?? null, eclass: r.b.eclass ?? null,
        P: p.P, E: p.scores.E.value, F: p.scores.F.available ? p.scores.F.value : null, C: p.scores.C.value,
        confidence: p.confidence, why: p.drivers.join(" · "), heating: r.rc?.heating_kwh_m2_yr ?? null, flagged: flagged.has(r.id),
        parts: Object.fromEntries(ASSESSED_COMPONENTS.map((c) => [c, recs.get(r.id)?.[c]?.level ?? "unknown"])),
      })),
      measures: measureTable.filter((m) => m.parts.length && m.after != null).map((m) => ({
        address: m.r.b.addr ?? m.r.id, parts: m.parts,
        heatBeforeMWh: m.before / 1000, heatAfterMWh: (m.after ?? m.before) / 1000, savingMWh: (m.before - (m.after ?? m.before)) / 1000,
        savingPct: m.before ? ((m.before - (m.after ?? m.before)) / m.before) * 100 : 0,
        cost: m.cost, annualSavingSEK: m.annual, paybackYr: m.payback,
        heating: m.ev?.system.name, embodiedT: m.ev ? m.ev.embodiedKg / 1000 : undefined,
        opCo2BeforeT: m.base ? m.base.opCarbonYr / 1000 : undefined, opCo2AfterT: m.ev ? m.ev.opCarbonYr / 1000 : undefined,
        lccSavingSEK: m.base && m.ev ? m.base.lcc - m.ev.lcc - m.temp + m.pvLcc : undefined,
        petBefore: m.climate?.petBase, petAfter: m.climate?.pet, cutPct: m.climate?.cutPct, meetsGoal: m.climate?.meets,
      })),
      totals: measureTable.some((m) => m.parts.length) ? measureTotals : null,
      materials: materialsOf(measureTable.filter((m) => m.parts.length && m.after != null), chosen),
      tempHousing: (() => {
        const rows = measureTable.filter((m) => m.temp > 0).map((m) => {
          const x = tempOf(m.r.id);
          return { address: m.r.b.addr ?? m.r.id, households: x.households, months: x.months, cost: x.cost };
        });
        return rows.length ? { rentPerMonth: temp.rentPerMonth ?? 0, movingPerHousehold: temp.movingPerHousehold ?? 0, rows, total: rows.reduce((a, r) => a + r.cost, 0) } : undefined;
      })(),
      solar: (() => {
        const rows = measureTable.filter((m) => m.pv && m.pv.kwp > 0).map((m) => {
          const pv = m.pv!, spec = pvOf(chosen(m.r.id, "PV"));
          return { address: m.r.b.addr ?? m.r.id, roofPct: spec?.roofPct ?? 0, areaM2: pv.areaM2, kwp: pv.kwp, productionKwh: pv.productionKwh, selfShare: pv.selfShare,
            investSek: pv.investSek, saveSekYr: pv.saveSekYr, lccBenefitSek: pv.lccBenefitSek, paybackYr: pv.paybackYr, co2AvoidKgYr: pv.co2AvoidKgYr };
        });
        const waiting = measureTable.filter((m) => m.pvWaiting).length;
        return rows.length || waiting ? { rows, waiting } : undefined;
      })(),
      scenarios: scenarioReport.length ? scenarioReport : undefined,
      heatPriceSEK: heatPrice,
      studyPeriodYr: ASSUMPTIONS.studyPeriodYr.value,
      climate: {
        goal: "Gothenburg's climate goal", basis: "Each building's primary energy number of heating and hot water (weighted by energy source) cut by at least 30 % from today - the city's −30 % primary energy goal for 2030.",
        source: ASSUMPTIONS.cityCutPct.source, cutPct: ASSUMPTIONS.cityCutPct.value, stockPet: stockClimate.pet, stockTarget: stockClimate.target, stockN: stockClimate.n,
      },
      decision: decision ? {
        scenarios: FUTURES.map((f) => `${t(f.price.label)}, ${t(f.climate.label)}`),
        rows: decision.rows.map((r) => ({ label: r.label, invest: r.invest, carbonT: r.carbonT, meet: r.meet, n: r.n, benefits: r.benefits,
          maxRegret: r.maxRegret, hurwicz: r.hurwicz, range: r.range, isBaseline: r.isBaseline })),
        picks: Object.fromEntries(Object.entries(decision.picks).map(([k, id]) => [k, decision.rows.find((r) => r.id === id)?.label ?? null])) as
          { minimaxRegret: string | null; hurwicz: string | null; mostRobust: string | null },
        alpha,
      } : undefined,
      staged: plan && timeline ? {
        startYear: stage.startYear, years: stage.years, budget: stage.budget, carbonPriceSekT: stage.carbonPriceSekT, costGrowthPct: stage.costGrowthPct,
        maxBuildingsPerYear: stage.maxBuildingsPerYear, planCost, fittedCost: plan.covered,
        measures: stageBuildings.reduce((s, b) => s + b.items.length, 0), fitted: stageBuildings.reduce((s, b) => s + b.items.length, 0) - unscheduled.length,
        unscheduled: unscheduled.map((i) => `${i.address}: ${stagePartName(i.part)}`),
        milestones: milestoneStatus.map((s) => ({ met: s.met, text: `${t(MILESTONE_INFO[s.m.id]!.label, { v: s.m.value ?? "?" })}: ${s.text}${s.unreachable.length ? ` — ${t("Main cannot reach it for: {b}", { b: s.unreachable.join(", ") })}` : ""}` })),
        done: doneItems.map((i) => `${i.address}: ${stagePartName(i.part)} (${stage.done[i.id]})`),
        robustness: stageRegret?.picks.minimaxRegret
          ? t("Timing shown: optimised for {s}. Most robust to energy prices (minimax regret): optimised for {r}.", {
              s: t(PRICE_SCENARIOS.find((p) => p.key === (plans[stage.scenario] ? stage.scenario : "base"))!.label),
              r: t(PRICE_SCENARIOS.find((p) => p.key === stageRegret.picks.minimaxRegret)?.label ?? "–") })
          : undefined,
        scenario: stageScen && scenPlanNow ? {
          name: stageScen.sc.name,
          plan: (({ buildings, measures, fitted, cost, fittedCost, cutPct, milestonesMet, milestones }) => ({ buildings, measures, fitted, cost, fittedCost, cutPct, milestonesMet, milestones }))(stageSummary(stageBuildings, plan.schedule, milestoneStatus)),
          scen: stageSummary(scenStageBuildings, scenPlanNow.res.schedule, scenMilestoneStatus),
          unscheduled: scenStageBuildings.flatMap((x) => x.items.filter((i) => scenPlanNow.res.schedule[i.id] == null)).map((i) => `${i.address}: ${stagePartName(i.part)}`),
        } : undefined,
        rows: timeline.map((r, y) => ({ year: r.year, spend: r.spend, cum: r.cum, budgetCum: r.budgetCum, bill: r.bill, co2T: r.co2Kg / 1000, meet: r.meet, n: stageBuildings.length,
          final: y === stage.years, done: r.done.map((i) => `${i.address}: ${stagePartName(i.part)}`).join(" · ") })),
      } : undefined,
      assumptions: [
        // the Assumptions window's list, values as used (2026-12-29); "changed" = not the default
        ...assumptionRows(assValues, t).map((a) => `${a.label}: ${a.value}${a.edited ? ` (${t("changed from the default")})` : ""} — ${a.source}`),
        t("Heating: every building stays on district heating; no heat pumps or other systems are considered."),
        t("Embodied carbon: Wikells Sektionsdata kg CO₂e per item (producing the materials, weight × typical factor), plus replacements within the study period, using typical service lives (IVL Swedish Environmental Research Institute)."),
      ],
      notes: [
        t("Energy figures are from the energy model (EPSM) with a typical weather year — not metered use. Hot water is included in delivered energy and primary energy; property electricity (fans, pumps, lighting) is not, so primary energy is somewhat understated."),
        t("Optimiser and price-scenario figures use the degree-day estimate anchored on each building's own energy-model result (the main planner's method); the Measures table shows the energy model's own result once it has run."),
        t("{n} buildings use national default U-values for walls, roof or windows because no data exists for them.", { n: stats.defU }),
        t("{a} buildings had floors or height corrected from the energy certificate's heated area (Atemp); {b} have an outline that does not match their certificate and get no energy score.", { a: geoFixed, b: geoBad }),
        t("{n} buildings have façade photos analysed. Street imagery cannot show hairline cracks.", { n: stats.fac }),
        t("Walls, roof and ground floor: insulation added to the existing part, priced material by material from the Wikells material register 2026 (construction cost + Wikells' overheads, excl. VAT); the U-value after is worked out from each building's own U-value. Scaffolding, removing old render or cladding and moisture repairs are not included. Windows: complete new windows from the same register (price per window + the same overheads, per m² of window; Sektionsdata only if the register is missing). Build-ups and windows chosen in the Measures designer are priced the same way."),
        t("Energy prices are today's list prices (Göteborg Energi district heating 2024–25, SE3 retail electricity) — replace them with Poseidon's own tariffs."),
        t("The climate goal is city-wide and per inhabitant; scoring it per building with primary energy is the housing companies' translation, not the city's own rule."),
      ],
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ranked, flagged, scoped, sc, weights, ws, ahp, recs, measureTable, measureTotals, heatPrice, elPrice, stats, stockClimate, decision, alpha, plan, plans, timeline, stage, stageBuildings, milestoneStatus, stageRegret, doneItems, scenarioReport, stageScen, scenPlanNow, scenStageBuildings, scenMilestoneStatus, temp, hvacVer, t]);
  const reportPreview = useMemo(() => (cur === "report" ? reportHtml(reportTitle, reportContent) : ""), [step, reportTitle, reportContent]);

  /** review: save, then open the saved report with the "send to Framtiden" note showing. */
  async function doSaveReport(review = false) {
    setSavingReport(true);
    try {
      const saved = await saveReport(reportTitle.trim() || t("Renovation priorities"), { ...reportContent, project: currentProject()?.name });
      reportsChanged();
      if (review) { openReport(wm, saved.id, saved.title, true); return; }
      const r = await wm.msg({ title: "Report saved", icon: "info", buttons: ["Open", "OK"],
        text: t("\"{name}\" is saved in the Reports folder.", { name: saved.title }) });
      if (r === "Open") openReport(wm, saved.id, saved.title);
    } catch (e) {
      await wm.msg({ title: "Error", icon: "error", text: <>{t("Could not save the report.")}<br /><span className="small muted">{String((e as Error).message)}</span></> });
    } finally { setSavingReport(false); }
  }

  const bar = (v: number, color: string, w = 60) => (
    <span className="mini-bar" style={{ width: w }}><span style={{ width: `${Math.max(0, Math.min(100, v))}%`, background: color }} /></span>
  );
  const pct = (n: number) => `${Math.round((n / Math.max(1, scoped.length)) * 100)} %`;
  const loading = !data || !st.rowEdits || !st.history;

  return (
    <div className="window-body flush" style={{ margin: 3 }}>
      <WizardMenuBar onStart={onStart} />
      <div className="wizard">
        <div className="wizard-side">
          <div style={{ fontFamily: "var(--pixel)", fontSize: 17, marginBottom: 8, lineHeight: 1.1, whiteSpace: "pre-line" }}>{t("Renovation\nWizard")}</div>
          {STEPS.map((s, i) => (
            <button key={s.title} className={`step step-btn${i === step ? " on" : ""}${i < step ? " done" : ""}`} onClick={() => setStep(i)}>
              <span style={{ width: 12 }}>{i === step ? "►" : `${i + 1}`}</span><span>{t(s.title)}</span>
            </button>
          ))}
          <div className="small" style={{ marginTop: 12, opacity: 0.9 }}>
            {t(scoped.length === 1 ? "{n} building on the list" : "{n} buildings on the list", { n: scoped.length })}<br />{stats.fac} {t("façades inspected")}<br />{measureRows.filter((r) => flagged.has(r.id)).length} {t("priority")}
          </div>
          <div style={{ marginTop: "auto", alignSelf: "center" }}><PixelIcon name="wizard" size={64} /></div>
        </div>

        <div className="wizard-main col" style={{ gap: 8 }}>
          {assOpen && <AssumptionsDialog values={assValues} onSave={(v) => void saveAssumptions(v)} onClose={() => setAssOpen(false)} />}
          <div>
            <h2 className="pixel-heading">{t("Step")} {step + 1}: {t(STEPS[step].title)}</h2>
            <p style={{ margin: 0 }}>{t(STEPS[step].blurb)}</p>
          </div>
          {loading && <div className="muted">{t("Loading…")}</div>}

          {!loading && cur === "data" && (
            <>
              {/* Step 1 edits Option A's list (2026-12-30, user: the "List:" box was confusing). Only while an option is
                   open - "Change its buildings (map)…" in Measures - does it edit that option's list, and says so. */}
              {scen?.list && (
                <div className="row notice-bar">
                  <PixelIcon name="info" size={16} />
                  <b>{t("Choose the buildings of \"{name}\": click them on the map, draw an area, or use the table.", { name: scen.name })}</b>
                  <span className="small">{t("{n} chosen", { n: stepRows.length })}</span>
                  <span className="grow" />
                  <button className="btn" onClick={() => { setActiveScenario(null); setBackToMeasures(false); }}>{t("Edit Main's list instead")}</button>
                  <button className="btn default" onClick={() => { setBackToMeasures(false); setStep(STEP_AT("measures")); }}>{t("Done - back to Measures")} →</button>
                </div>
              )}
              <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
                <span><b>{t(stepRows.length === 1 ? "{n} building on the list" : "{n} buildings on the list", { n: stepRows.length })}</b></span>
                <button className="btn" disabled={picked.size >= allIds.length} onClick={() => addSelected(allIds)}>{t("Select all Poseidon buildings")}</button>
                <button className="btn" disabled={!picked.size} onClick={() => { if (confirm(t("Take every building off the list?"))) clearSelection(); }}>{t("Clear list")}</button>
                <span className="grow" />
              </div>
              <div className="row grow" style={{ gap: 6, minHeight: 0, alignItems: "stretch" }}>
              {pane !== "table" && (
                <div className="col" style={{ flex: pane === "map" ? "1 1 auto" : "0 0 42%", minWidth: 0, minHeight: 360, border: "1px solid #808080", position: "relative" }}>
                  <StockMap embedded />
                </div>
              )}
              {pane !== "map" && (
              <div className="col grow" style={{ gap: 6, minWidth: 0, minHeight: 0 }}>
              {rankOn ? (
                <>
                  <div className="row" style={{ flexWrap: "wrap" }}>
                    <button className="btn pressed" aria-pressed onClick={() => setRankOn(false)}>{t("Back to the building data")}</button>
                    {editingPlan && <>
                      <button className="btn" onClick={exportRanking}>
                        <span className="row" style={{ gap: 6 }}><PixelIcon name="report" size={16} />{t("Download Excel…")}</span>
                      </button>
                      <button className="btn" onClick={() => saveFlags(new Set(ranked.slice(0, topN).map(({ r }) => r.id)))}>{t("Mark the top {n} as priority", { n: topN })}</button>
                      <button className="btn" disabled={!flagged.size} onClick={() => saveFlags(new Set())}>{t("Clear priorities")}</button>
                    </>}
                    {!editingPlan && <span className="small muted">{t("Every building on a branch's list is in the branch; priorities belong to Main.")}</span>}
                  </div>
                  {editingPlan && offListNote}
                  <PartsLegend />
                  <div className="small muted">
                    {t("Ranked by energy need {e}%, façade condition {f}% and building characteristics {c}%. Buildings without a façade inspection are ranked on the other two.",
                      { e: Math.round(weights.E * 100), f: Math.round(weights.F * 100), c: Math.round(weights.C * 100) })}
                  </div>
                  <div className="sunken-panel grow" style={{ padding: 0, minHeight: 0 }}>
                    <table className="list sheet">
                      <thead><tr>
                        <th className="num">#</th><th title={t("Priority")}>⚑</th><th>{t("Address")}</th>
                        <th>{t("Priority")}</th><th title={t(C_LABEL.E)}>{t("Energy")}</th><th title={t(C_LABEL.F)}>{t("Façade")}</th><th title={t(C_LABEL.C)}>{t("Building")}</th>
                        <th title={t("How much of the score rests on real data rather than defaults")}>{t("Data quality")}</th>
                        <th title={t("Walls, windows, roof, floor, heating: red = renovation needed, yellow = worth considering, green = OK")}>{t("Parts")}</th><th>{t("Why")}</th>
                      </tr></thead>
                      <tbody>
                        {stepRanked.map(({ p, r }, i) => (
                          <RankRow key={r.id} i={i} p={p} r={r} flagged={editingPlan && flagged.has(r.id)} rec={recs.get(r.id)} bar={bar}
                            onFlag={editingPlan ? () => { const n = new Set(flagged); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); saveFlags(n); } : undefined}
                            onHistory={() => openHistory(wm, r.id, r.b.addr ?? r.id)} onFacade={() => openFacade(wm, r.id, r.b.addr ?? r.id)} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
              <>
              <fieldset className="group" style={{ marginTop: 0 }}>
                <legend>{t("Filter")}</legend>
                <div className="row" style={{ flexWrap: "wrap" }}>
                  <label>{t("Area:")}</label>
                  <select className="field" value={sc.area} onChange={(e) => updateSc({ area: e.target.value })}>
                    <option value="">{t("All areas")} ({rows.length})</option>
                    {areas.map(([a, n]) => <option key={a} value={a}>{a} ({n})</option>)}
                  </select>
                  <label>{t("Address:")}</label>
                  <input className="field" list="wiz-streets" style={{ width: 220 }} value={sc.q}
                    onChange={(e) => updateSc({ q: e.target.value })} placeholder={t("street, address or property")} />
                  <datalist id="wiz-streets">{streets.map((s) => <option key={s} value={s} />)}</datalist>
                  <label>{t("Built from")}</label>
                  <input className="field" style={{ width: 64 }} type="number" value={sc.yearFrom} onChange={(e) => updateSc({ yearFrom: e.target.value })} />
                  <label>{t("to")}</label>
                  <input className="field" style={{ width: 64 }} type="number" value={sc.yearTo} onChange={(e) => updateSc({ yearTo: e.target.value })} />
                </div>
                <div className="row" style={{ marginTop: 6, flexWrap: "wrap" }}>
                  <label>{t("Energy class:")}</label>
                  {["A", "B", "C", "D", "E", "F", "G"].map((c) => (
                    <label key={c} className="row" style={{ gap: 2 }}>
                      <input type="checkbox" checked={classes.has(c)}
                        onChange={() => updateSc({ classes: classes.has(c) ? sc.classes.filter((x) => x !== c) : [...sc.classes, c] })} />
                      <EpcChip cls={c} />
                    </label>
                  ))}
                  <span className="muted small">{t("(none ticked = all)")}</span>
                  <span className="grow" />
                  <button className="btn" onClick={() => updateSc({ ...DEFAULT_SCOPE })}>{t("Reset")}</button>
                </div>
              </fieldset>
              <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
                {filtersOn && (
                  <button className="btn" disabled={!toAdd.length} onClick={() => addSelected(toAdd.flatMap((r) => r.ids))}
                    title={t("Adds every Poseidon building that matches the filters, also ones not on the list yet")}>
                    {t("Select all that match the filters ({n})", { n: toAdd.length })}
                  </button>
                )}
                {filtersOn && stepRows.length > filtered.length && (
                  <span className="muted">{t("{n} on the list hidden by the filters", { n: stepRows.length - filtered.length })}</span>
                )}
              </div>
              <div className="row" style={{ gap: 14, flexWrap: "wrap" }}>
                <span>{new Intl.NumberFormat(locale()).format(Math.round(stepRows.reduce((s, r) => s + (r.b.atemp ?? 0), 0)))} m² Atemp</span>
                <span>{t("Energy model result:")} <b>{stepStats.rc}</b></span>
                <span className="u-default">{t("National default U-values:")} <b>{stepStats.defU}</b></span>
                <span>{t("Renovations recorded:")} <b>{stepStats.hist}</b></span>
                <span>{t("Façades inspected:")} <b>{stepStats.fac}</b></span>
              </div>
              {/* the full Building Table (every column, editing, Excel), limited to the list;
                  unticking a row takes it off the list, clicking a row shows it on the map */}
              <div className="col grow" style={{ minHeight: 0, border: "1px solid #808080" }}>
                {stepRows.length ? <StockTable embed={tableEmbed} />
                  : <div className="muted" style={{ padding: 12 }}>{t("The list is empty. Click Poseidon buildings on the map or draw an area around them, or use Select all Poseidon buildings.")}</div>}
              </div>
              </>
              )}
              </div>
              )}
              </div>
            </>
          )}

          {!loading && cur === "measures" && (
            <>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <span>{t("{n} buildings on the list", { n: measureRows.length })}{flagged.size ? <span className="small muted"> · {t("{n} priority, shown first", { n: flagged.size })}</span> : null}</span>
                {scen && <>
                  <button className="btn" onClick={() => { setActiveScenario(null); setAddScen(null); }}>← {t("Back to Main")}</button>
                  <select className="field" value={scen.id} onChange={(e) => { setActiveScenario(e.target.value || null); setAddScen(null); }} style={{ minWidth: 140 }} title={t("The branch open next to Main")}>
                    {scn.list.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </select>
                  <button className="btn" onClick={() => { setBackToMeasures(true); setStep(STEP_AT("data")); }} title={t("Add or remove buildings on the map in Step 1")}>{t("Change its buildings (map)…")}</button>
                  <button className="btn" onClick={async () => { const n = window.prompt(t("New name for the branch"), scen.name); if (n) renameScenario(scen.id, n); }}>{t("Rename…")}</button>
                  <button className="btn" onClick={async () => {
                    const r = await wm.msg({ title: t("Delete branch"), icon: "warning", buttons: ["Yes", "No"], text: t("Delete \"{name}\"? Main is not changed.", { name: scen.name }) });
                    if (r === "Yes") deleteScenario(scen.id);
                  }}>{t("Delete…")}</button>
                  <button className="btn default" disabled={!mergeItems.length} title={t("Pick which of this branch's designs and buildings go into Main")}
                    onClick={() => setMergeTicks(new Set(mergeItems.filter((i) => !i.conflict && !i.overwrite).map((i) => i.key)))}>{t("Combine into Main → ({n})", { n: mergeItems.length })}</button>
                  {mergeTicks && (() => {
                    const mName = (part: MeasureComponent | "PV" | undefined, code?: string) => {
                      if (part === "PV") { const pv = pvOf(code); return pv ? t("solar panels on {p} % of the roof", { p: pv.roofPct }) : t("no solar panels"); }
                      const m = code ? MEASURE_BY_CODE.get(code) : undefined; return m ? m.label : t("not renovated");
                    };
                    const toggle = (k: string, on: boolean) => { const n = new Set(mergeTicks); if (on) n.add(k); else n.delete(k); setMergeTicks(n); };
                    const PART_LABEL: Record<MeasureComponent | "PV", string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Ground floor", PV: "Solar panels" };
                    const conflicts = mergeItems.filter((i) => i.conflict).length;
                    return (
                      <div className="modal-shade">
                        <div className="window active" role="dialog" aria-label={t("Combine into Main")}
                          style={{ left: "50%", top: "48%", transform: "translate(-50%,-50%)", width: "min(900px, 94vw)", maxHeight: "86vh", minHeight: 0, display: "flex", flexDirection: "column" }}>
                          <div className="title-bar"><span className="title">{t("Combine \"{name}\" into Main", { name: scen.name })}</span>
                            <div className="title-btns"><button className="title-btn close" aria-label={t("Close")} onClick={() => setMergeTicks(null)}>×</button></div>
                          </div>
                          <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
                            <div>{t("Tick what should go into Main. Unticked changes stay in the branch. After combining, the robustness step, the staged plan and the report use the new Main.")}</div>
                            {conflicts > 0 && <div style={{ color: "#a00000" }}>{t("{n} parts were changed in Main after this branch changed them (marked \"Main changed\"). They are not ticked: tick them to replace Main's newer choice.", { n: conflicts })}</div>}
                            <div className="sunken-panel" style={{ padding: 0, overflow: "auto", minHeight: 0, flex: 1 }}>
                              <table className="list sheet">
                                <thead><tr><th /><th>{t("Building")}</th><th>{t("Part")}</th><th>{t("Main now")}</th><th>{scen.name}</th><th /></tr></thead>
                                <tbody>
                                  {mergeItems.map((i) => {
                                    const blocked = !i.added && scenAdded.includes(i.rowId) && !mergeTicks.has(`+${i.rowId}`);
                                    return (
                                      <tr key={i.key} style={blocked ? { color: "#808080" } : undefined}>
                                        <td><input type="checkbox" disabled={blocked} checked={mergeTicks.has(i.key) && !blocked} onChange={(e) => toggle(i.key, e.target.checked)} /></td>
                                        <td>{i.addr}</td>
                                        {i.added
                                          ? <td colSpan={3}><b>{t("Add the building to Main (flagged)")}</b></td>
                                          : <>
                                              <td>{t(PART_LABEL[i.part!])}</td>
                                              <td>{scenAdded.includes(i.rowId) ? <span className="muted">–</span> : mName(i.part, i.from)}</td>
                                              <td><b>{mName(i.part, i.to)}</b></td>
                                            </>}
                                        <td className="small" style={{ whiteSpace: "normal" }}>
                                          {i.conflict && <span style={{ color: "#a00000" }} title={t("When this branch changed the part, Main had: {m}", { m: mName(i.part, i.baseWas) })}>{t("Main changed")}</span>}
                                          {i.overwrite && <span style={{ color: "#a00000" }} title={t("Combining replaces Main's choice for this part")}>{t("replaces Main's")}</span>}
                                          {blocked && t("add the building first")}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                            <div className="row" style={{ gap: 6 }}>
                              <button className="btn" onClick={() => setMergeTicks(new Set(mergeItems.map((i) => i.key)))}>{t("Tick all")}</button>
                              <button className="btn" onClick={() => setMergeTicks(new Set())}>{t("Untick all")}</button>
                              <span className="grow" />
                              <button className="btn default" disabled={!mergeTicks.size} onClick={() => doMerge(mergeTicks)}>{t("Combine {n} into Main", { n: mergeTicks.size })}</button>
                              <button className="btn" onClick={() => setMergeTicks(null)}>{t("Cancel")}</button>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </>}
                {!scen && <button className={`btn${addForm ? " pressed" : ""}`} onClick={() => setAddForm(addForm ? null : { name: nextOptionName(scn.list.map((x) => x.name), t), same: true })}>{t("+ Add branch…")}</button>}
                {!scen && scn.list.length > 0 && (
                  <select className="field" value="" onChange={(e) => e.target.value && setActiveScenario(e.target.value)} title={t("Open a branch next to Main")}>
                    <option value="">{t("Open a branch…")}</option>
                    {scn.list.map((x) => <option key={x.id} value={x.id}>{x.name}{x.merged ? ` (${t("merged {d}", { d: new Date(x.merged.at).toLocaleDateString(locale()) })})` : ""}</option>)}
                  </select>)}
                <span className="grow" />
                <span className="small">{t("District heating {p} SEK/kWh · study period {n} years", { p: fmtN(heatPrice, 2), n: ASSUMPTIONS.studyPeriodYr.value })}</span>
                <button className="btn mini" onClick={() => setAssOpen(true)}>{t("Assumptions…")}</button>
              </div>
              {offListNote}
              {!scen && addForm && (
                <fieldset className="group" style={{ marginTop: 0 }}>
                  <legend>{t("New branch")}</legend>
                  <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                    <label>{t("Name:")} <input className="field" autoFocus value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} style={{ width: 200 }} /></label>
                    <span>{t("Buildings:")}</span>
                    <label><input type="radio" checked={addForm.same} onChange={() => setAddForm({ ...addForm, same: true })} /> {t("the same as Main ({n})", { n: measureRows.length })}</label>
                    <label><input type="radio" checked={!addForm.same} onChange={() => setAddForm({ ...addForm, same: false })} /> {t("other buildings - choose them on the map")}</label>
                    <span className="grow" />
                    <button className="btn default" disabled={!addForm.name.trim()} onClick={() => {
                      const s2 = createScenario(addForm.name, null, null, addForm.same ? [...planPicked] : []);
                      setActiveScenario(s2.id); setAddForm(null);
                      if (!addForm.same) { setBackToMeasures(true); setStep(STEP_AT("data")); }
                    }}>{addForm.same ? t("Create") : t("Create and choose buildings →")}</button>
                    <button className="btn" onClick={() => setAddForm(null)}>{t("Cancel")}</button>
                  </div>
                  <div className="small muted">{t("Branch A, B… are alternatives next to Main, each with its own buildings and measures. A new branch starts with no measures: design them, or press Optimise. Then compare it with Main and combine what you like.")}</div>
                </fieldset>
              )}
              {scen && addScen && (() => {
                const q = addScen.q.trim().toLowerCase();
                const cand = rows.filter((r) => !planIds.has(r.id) && !scenAdded.includes(r.id)
                  && (!q || `${r.b.addrs ?? r.b.addr ?? ""} ${r.b.area ?? ""}`.toLowerCase().includes(q)));
                return (
                  <fieldset className="group" style={{ marginTop: 0 }}>
                    <legend>{t("Add buildings to \"{name}\"", { name: scen.name })}</legend>
                    <div className="row" style={{ gap: 8 }}>
                      <label>{t("Search address or area:")} <input className="field" autoFocus value={addScen.q} onChange={(e) => setAddScen({ ...addScen, q: e.target.value })} style={{ width: 220 }} /></label>
                      <span className="small muted">{t("{n} buildings on the list are not in Main; ordered by rank.", { n: cand.length })}</span>
                      <span className="grow" />
                      <button className="btn default" disabled={!addScen.pick.size} onClick={() => { addScenarioBuildings(scen.id, [...addScen.pick]); setAddScen(null); }}>{t("Add {n}", { n: addScen.pick.size })}</button>
                      <button className="btn" onClick={() => setAddScen(null)}>{t("Cancel")}</button>
                    </div>
                    <div className="sunken-panel" style={{ maxHeight: 140, overflow: "auto", marginTop: 4, padding: "2px 6px", background: "#fff" }}>
                      {cand.slice(0, 60).map((r) => (
                        <label key={r.id} style={{ display: "inline-block", width: 260 }}><input type="checkbox" checked={addScen.pick.has(r.id)} onChange={(e) => {
                          const pick = new Set(addScen.pick); if (e.target.checked) pick.add(r.id); else pick.delete(r.id); setAddScen({ ...addScen, pick });
                        }} /> {r.b.addr ?? r.id} <span className="small muted">{r.b.area ?? ""}</span></label>
                      ))}
                      {cand.length > 60 && <div className="small muted">{t("…and {n} more - narrow the search.", { n: cand.length - 60 })}</div>}
                    </div>
                  </fieldset>
                );
              })()}
              {Object.keys(proposals).length > 0 && !scen?.list && (
                <div className="row notice-bar" style={{ flexWrap: "wrap" }}>
                  <PixelIcon name="warning" size={16} />
                  <b>{t(Object.keys(proposals).length === 1 ? "1 suggested package is not saved yet" : "{n} suggested packages are not saved yet", { n: Object.keys(proposals).length })}</b>
                  <span className="small">{t("They are marked ◇ in the table and open in the designer.")}{scen && <> {t("They go into Main (left), so you can compare them with the branch.")}</>}</span>
                  <span className="grow" />
                  <button className="btn default" onClick={() => { applyPackages(proposals); setProposals({}); }}>{t("Save all in Main")}</button>
                  <button className="btn" onClick={() => setProposals({})}>{t("Drop them")}</button>
                </div>
              )}
              {measureBusy && <div className="small">{t("Energy model: calculating the effect of the measures…")}</div>}
              {scen && scenTable ? (() => {
                const planBy = new Map(measureTable.map((m) => [m.r.id, m]));
                const selId = scenTable.some((m) => m.r.id === designId) ? designId! : scenTable[0]?.r.id ?? null;
                const initial = selId ? Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, scenChosen(selId, c)])) : undefined;
                const pT = totalsOf(measureTable), sT = totalsOf(scenTable);
                const delta = (a: number, b: number, f: (v: number) => string) => {
                  const d = b - a;
                  return Math.abs(d) < 1e-6 ? <span className="muted"> ({t("same")})</span> : <b> ({d > 0 ? "+" : "−"}{f(Math.abs(d))})</b>;
                };
                const PART_LABEL: Record<MeasureComponent, string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Ground floor" };
                const cells = (m: MTable[number] | undefined, choose: (rowId: string, c: ChoiceKey) => string, mark: boolean, first: boolean, selected = false, empty = t("not in Main"), sug?: Package) => {
                  if (!m) return <td colSpan={6} className="muted" style={{ borderLeft: first ? "3px double #000" : undefined }}>{empty}</td>;
                  // an unsaved Optimise suggestion on the plan's side (2026-12-29): shown ◇ like in the plan-only view
                  if (sug) return <>
                    {MEASURE_COMPONENTS.map((c, k) => {
                      const meas = sug.envelope[c] ? MEASURE_BY_CODE.get(sug.envelope[c]!) : undefined;
                      return <td key={c} title={t("Optimiser suggestion - not saved yet")} style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontStyle: "italic", color: selected ? undefined : "#8a5a00", borderLeft: first && k === 0 ? "3px double #000" : undefined }}>
                        {meas ? <>◇ {meas.label}</> : <span className="muted">–</span>}</td>;
                    })}
                    <td className="num" colSpan={2} style={{ fontStyle: "italic", color: selected ? undefined : "#8a5a00" }}>{t("not saved")}</td>
                  </>;
                  return <>
                    {MEASURE_COMPONENTS.map((c, k) => {
                      const meas = MEASURE_BY_CODE.get(choose(m.r.id, c));
                      const ch = mark && changedHere(m.r.id, c);
                      return <td key={c} title={meas ? `${meas.code} ${meas.label}` : t("not renovated")}
                        style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: ch ? "bold" : undefined, borderLeft: first && k === 0 ? "3px double #000" : undefined }}>
                        {ch && "● "}{meas ? meas.label : <span className="muted">–</span>}</td>;
                    })}
                    <td className="num">{m.parts.length ? sekShort(m.cost) : <span className="muted">–</span>}</td>
                    <td className="num" style={{ fontWeight: "bold", color: !selected && m.parts.length && m.climate ? (m.climate.meets ? "var(--good)" : "#a00000") : undefined }}>
                      {m.parts.length && m.climate ? `−${fmtN(Math.max(0, m.climate.cutPct))} %` : <span className="muted" style={{ fontWeight: "normal" }}>–</span>}</td>
                  </>;
                };
                const compareBar = (
                    <div className="row small" style={{ flexWrap: "wrap", gap: "2px 16px", padding: "3px 6px", background: "#fff", border: "1px solid var(--shadow)" }}>
                      <b>{t("Main → branch")}:</b>
                      <span>{t("Investment")} {sekShort(pT.cost)} → {sekShort(sT.cost)}{delta(pT.cost, sT.cost, sekShort)}</span>
                      <span title={t("All buildings together, area-weighted, compared with today")}>{t("Primary energy")} −{fmtN(pT.cutPct)} % → −{fmtN(sT.cutPct)} %{delta(pT.cutPct, sT.cutPct, (v) => `${fmtN(v)} ${t("points")}`)}</span>
                      <span>{t("Energy bills saved")} {sekShort(pT.annualSavingSEK)} → {sekShort(sT.annualSavingSEK)}/{t("yr")}</span>
                      <span>{t("Life-cycle saving")} {sekShort(pT.lccSavingSEK)} → {sekShort(sT.lccSavingSEK)}</span>
                      <span>{t("Climate goal")} {pT.meetGoal}/{pT.n} → {sT.meetGoal}/{sT.n}</span>
                      <span title={t("Investment ÷ heated floor area of the buildings in each")}>{t("Per m²")} {pT.areaM2 ? `${fmtN(pT.cost / pT.areaM2)} SEK` : "–"} → {sT.areaM2 ? `${fmtN(sT.cost / sT.areaM2)} SEK` : "–"}</span>
                      <span title={t("Investment ÷ heat saved a year")}>{t("Per MWh saved a year")} {pT.savingMWh > 0 ? sekShort(pT.cost / pT.savingMWh) : "–"} → {sT.savingMWh > 0 ? sekShort(sT.cost / sT.savingMWh) : "–"}</span>
                      <span>{t("Embodied carbon")} {fmtN(pT.embodiedT)} → {fmtN(sT.embodiedT)} t</span>
                      <span>{t("CO₂ from energy use after")} {fmtN(pT.opCo2AfterT, 1)} → {fmtN(sT.opCo2AfterT, 1)} t/{t("yr")}</span>
                      {scen.list && (() => {
                        const sIds = new Set(scenTable.map((m) => m.r.id));
                        const both = measureTable.filter((m) => sIds.has(m.r.id)).length;
                        return <span>{t("Buildings: only in Main {a} · only in the branch {b} · in both {c}", { a: measureTable.length - both, b: scenTable.length - both, c: both })}</span>;
                      })()}
                    </div>
                );
                if (scen.list) {
                  /* One designer (2026-12-29, user): Option A's buildings and the open option's side by side in slim
                     tables, a comparison box next to them, and ONE full designer below for the building picked. */
                  const planSel = measureTable.some((m) => m.r.id === planDesignId) ? planDesignId! : measureTable[0]?.r.id ?? null;
                  const scenSel = selId;
                  const sIds = new Set(scenTable.map((m) => m.r.id));
                  const bothIds = new Set(measureTable.filter((m) => sIds.has(m.r.id)).map((m) => m.r.id));
                  const side = editSide === "plan" && planSel ? "plan" : scenSel ? "scen" : "plan";
                  const editId = side === "plan" ? planSel : scenSel;
                  const editM = (side === "plan" ? measureTable : scenTable).find((m) => m.r.id === editId);
                  const unsaved = Object.keys(proposals).filter((id) => planIds.has(id));
                  const marks = (m: MTable[number], choose: (rowId: string, c: ChoiceKey) => string, sug?: Package) => MEASURE_COMPONENTS.map((c) => {
                    const code = sug ? sug.envelope[c] : choose(m.r.id, c);
                    const meas = code ? MEASURE_BY_CODE.get(code) : undefined;
                    return <td key={c} title={meas ? `${t(PART_LABEL[c])}: ${meas.label}${sug ? ` (${t("suggestion, not saved")})` : ""}` : `${t(PART_LABEL[c])}: ${t("not renovated")}`}
                      style={{ textAlign: "center", color: sug && meas ? "#8a5a00" : undefined }}>{meas ? (sug ? "◇" : "■") : <span className="muted">·</span>}</td>;
                  });
                  const tableOf = (which: "plan" | "scen") => {
                    const tb = which === "plan" ? measureTable : scenTable;
                    const sel = which === "plan" ? planSel : scenSel;
                    const choose = which === "plan" ? chosen : scenChosen;
                    return (
                      <div className="sunken-panel" style={{ padding: 0, overflow: "auto", flex: "1 1 0", minWidth: 0 }}>
                        <table className="list sheet">
                          <thead>
                            <tr><th colSpan={7}>
                              <div className="row" style={{ gap: 6 }}>
                                <b>{which === "plan" ? t("Main") : scen.name}</b><span className="small">{t("{n} buildings", { n: tb.length })}</span>
                                <span className="grow" />
                                {which === "plan" && unsaved.length > 0 && <>
                                  <span className="small" style={{ color: "#8a5a00" }}>◇ {t("{n} suggestions not saved", { n: unsaved.length })}</span>
                                  <button className="btn mini" onClick={() => { applyPackages(Object.fromEntries(unsaved.map((id) => [id, proposals[id]!]))); setProposals((x) => Object.fromEntries(Object.entries(x).filter(([id]) => !planIds.has(id)))); }}>{t("Save all")}</button>
                                  <button className="btn mini" onClick={() => setProposals((x) => Object.fromEntries(Object.entries(x).filter(([id]) => !planIds.has(id))))}>{t("Drop")}</button>
                                </>}
                              </div>
                            </th></tr>
                            <tr><th>{t("Building")}</th>{MEASURE_COMPONENTS.map((c) => <th key={c} className="small" style={{ textAlign: "center", fontWeight: "normal" }}>{t(PART_LABEL[c])}</th>)}
                              <th className="num">{t("Investment")}</th>
                              <th className="num" title={t("Cut in primary energy (heating and hot water) from today. Green = at least {c} %, Gothenburg's goal; red = less.", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Cut")}</th></tr>
                          </thead>
                          <tbody>
                            {tb.length ? tb.map((x) => {
                              const on = x.r.id === sel && side === which, sug = which === "plan" ? proposals[x.r.id] : undefined;
                              return (
                                <tr key={x.r.id} className={on ? "sel" : undefined} style={{ cursor: "pointer", fontWeight: x.r.id === sel && !on ? "bold" : undefined }}
                                  onClick={() => { if (which === "plan") setPlanDesignId(x.r.id); else setDesignId(x.r.id); setEditSide(which); }}>
                                  <td style={{ whiteSpace: "nowrap" }}>{x.r.b.addr}
                                    {bothIds.has(x.r.id) && <span className="small muted" title={t("This building is in both branches")}> ({t("in both")})</span>}
                                    {which === "scen" && <> <button className="btn mini" style={{ padding: "0 4px" }} title={t("Take this building out of {name}", { name: scen.name })}
                                      onClick={(e) => { e.stopPropagation(); setScenarioList(scen.id, scen.list!.filter((id) => !x.r.ids.includes(id))); }}>×</button></>}</td>
                                  {marks(x, choose, sug)}
                                  {sug ? <td className="num" colSpan={2} style={{ fontStyle: "italic", color: on ? undefined : "#8a5a00" }}>{t("not saved")}</td> : <>
                                    <td className="num">{x.parts.length ? sekShort(x.cost) : <span className="muted">–</span>}</td>
                                    <td className="num" style={{ fontWeight: "bold", color: !on && x.parts.length && x.climate ? (x.climate.meets ? "var(--good)" : "#a00000") : undefined }}>
                                      {x.parts.length && x.climate ? `−${fmtN(Math.max(0, x.climate.cutPct))} %` : <span className="muted" style={{ fontWeight: "normal" }}>–</span>}</td>
                                  </>}
                                </tr>
                              );
                            }) : <tr><td colSpan={7} className="muted" style={{ whiteSpace: "normal", padding: 8 }}>{which === "plan"
                              ? t("Main's list is empty. Choose Main in Step 1 and add buildings on the map.")
                              : t("This branch's list is empty. Press \"Change its buildings (map)…\".")}</td></tr>}
                          </tbody>
                        </table>
                      </div>
                    );
                  };
                  const both = bothIds.size;
                  const diff = (a: number, b: number, f: (v: number) => string) => {
                    const d = b - a;
                    return Math.abs(d) < 1e-6 ? <span className="muted">{t("same")}</span> : <b>{d > 0 ? "+" : "−"}{f(Math.abs(d))}</b>;
                  };
                  const rowsCmp: [string, number, number, (v: number) => string, string?][] = [
                    [t("Buildings"), pT.n, sT.n, (v) => fmtN(v)],
                    [t("Investment"), pT.cost, sT.cost, sekShort],
                    [t("Cut in primary energy"), pT.cutPct, sT.cutPct, (v) => `${fmtN(v)} %`, t("All buildings together, area-weighted, compared with today")],
                    [t("Energy bills saved a year"), pT.annualSavingSEK, sT.annualSavingSEK, sekShort],
                    [t("Life-cycle saving"), pT.lccSavingSEK, sT.lccSavingSEK, sekShort],
                    [t("Investment per m²"), pT.areaM2 ? pT.cost / pT.areaM2 : 0, sT.areaM2 ? sT.cost / sT.areaM2 : 0, (v) => `${fmtN(v)} SEK`, t("Investment ÷ heated floor area of the buildings in each")],
                    [t("Embodied carbon (t)"), pT.embodiedT, sT.embodiedT, (v) => fmtN(v)],
                    [t("CO₂ from energy use after (t/yr)"), pT.opCo2AfterT, sT.opCo2AfterT, (v) => fmtN(v, 1)],
                  ];
                  const compareBox = (
                    <div className="sunken-panel" style={{ width: 430, flex: "none", padding: 0, overflow: "auto", background: "#fff", display: "flex", flexDirection: "column" }}>
                      <table className="list sheet small">
                        <thead><tr><th>{t("Compare")}</th><th className="num">{t("Main")}</th><th className="num">{scen.name}</th><th className="num">{t("Difference")}</th></tr></thead>
                        <tbody>
                          {rowsCmp.map(([label, a, b, f, tip]) => (
                            <tr key={label} title={tip}><td>{label}</td><td className="num">{f(a)}</td><td className="num">{f(b)}</td><td className="num">{diff(a, b, f)}</td></tr>
                          ))}
                          <tr><td>{t("Climate goal met")}</td><td className="num">{pT.meetGoal} / {pT.n}</td><td className="num">{sT.meetGoal} / {sT.n}</td><td /></tr>
                        </tbody>
                      </table>
                      <div className="small muted" style={{ padding: "2px 4px" }}>{t("In both {c} · only in Main {a} · only in {name} {b}", { c: both, a: measureTable.length - both, b: scenTable.length - both, name: scen.name })}</div>
                    </div>
                  );
                  const takeIntoA = () => {
                    if (!editId) return;
                    const isAdded = !planIds.has(editId);
                    setChoices(saveChoices({ ...choices, [editId]: { ...(choices[editId] ?? {}), ...Object.fromEntries(DESIGN_PARTS.map((c) => [c, scenChosen(editId, c)])) } }));
                    if (isAdded) { saveFlags(new Set([...flagged, editId])); addPlanSelected(rowOf.get(editId)?.ids ?? [editId]); }
                    markScenarioMerged(scen.id, DESIGN_PARTS.map((c) => ({ rowId: editId, part: c })), isAdded ? [editId] : []);
                  };
                  const heading = editId && (
                    <div className="row" style={{ gap: 8, padding: "3px 6px", border: "2px solid #000", background: side === "scen" ? "#fff" : "var(--face)", flexWrap: "wrap" }}>
                      <b>{t("Editing")}: {side === "plan" ? t("Main") : scen.name} · {rowOf.get(editId)?.b.addr ?? editId}</b>
                      {bothIds.has(editId) && (
                        <span className="row" style={{ gap: 0 }} title={t("This building is in both branches: switch between their designs")}>
                          <button className={`btn mini${side === "plan" ? " pressed" : ""}`} onClick={() => { setPlanDesignId(editId); setEditSide("plan"); }}>{t("Main")}</button>
                          <button className={`btn mini${side === "scen" ? " pressed" : ""}`} onClick={() => { setDesignId(editId); setEditSide("scen"); }}>{scen.name}</button>
                        </span>
                      )}
                      <span className="small muted">{side === "plan" ? t("Saving changes Main.") : t("Saving changes {name} only.", { name: scen.name })}</span>
                      <span className="grow" />
                      {editM && side === "scen" && scenDiffersAny(editId) && editM.parts.length > 0 && (
                        <button className="btn" onClick={takeIntoA} title={t("Copy this design into Main")}>
                          {planIds.has(editId) ? t("Use this design in Main →") : t("Add to Main with this design →")}</button>
                      )}
                    </div>
                  );
                  const init = editId ? Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, (side === "plan" ? chosen : scenChosen)(editId, c)])) : undefined;
                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0 }}>
                      <div className="row" style={{ gap: 6, alignItems: "stretch", flex: "none", height: 200 }}>
                        {tableOf("plan")}
                        {tableOf("scen")}
                        {compareBox}
                      </div>
                      {optOpen ? (
                        <OptimiserPanel rows={scopeIds(null).map((id) => ({ id, addr: rowOf.get(id)?.b.addr ?? id }))} models={models} prices={prices} selId={planSel}
                          onOpen={(id, pkg) => { setProposals((x) => ({ ...x, [id]: pkg })); setPlanDesignId(id); setEditSide("plan"); setOptOpen(false); }}
                          onProposeAll={(byRow, none) => {
                            setProposals((x) => ({ ...x, ...byRow })); setOptOpen(false);
                            if (none.length) void wm.msg({ title: t("Optimiser"), icon: "info", text: <>{t("No package meets the requirements for these buildings; nothing was suggested for them:")}<br /><span className="small">{none.join(", ")}</span></> });
                          }}
                          onClose={() => setOptOpen(false)} />
                      ) : !editId ? <div className="hint grow">{t("Pick a building in one of the tables to design it.")}</div>
                        : <>
                          {heading}
                          <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
                            {!models.has(editId) ? <div className="hint grow">{t("Waiting for the energy model of this building (EPSM RC) - it gives today's U-values and areas.")}</div>
                              : side === "plan"
                                ? <DesignerBody key={`plan|${editId}|${JSON.stringify(init)}|${JSON.stringify(proposals[editId] ?? null)}`} rowId={editId} initial={init} embedded noHeader
                                    extra={tempLine(editId)} top={optLine("plan", editId)}
                                    proposal={proposals[editId] ? partsOf(proposals[editId]!) : undefined} onProposalEnd={() => dropProposal(editId)}
                                    others={measureRows.map((y) => ({ id: y.id, addr: y.b.addr ?? y.id,
                                      chosen: Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, chosen(y.id, c)])) }))} />
                                : <DesignerBody key={`${scen.id}|${editId}|${JSON.stringify(init)}`} rowId={editId} initial={init} embedded noHeader scenarioName={scen.name}
                                    extra={planIds.has(editId) ? undefined : tempLine(editId)} top={optLine("scen", editId)}
                                    others={scenRows.map((y) => ({ id: y.id, addr: y.b.addr ?? y.id,
                                      chosen: Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, scenChosen(y.id, c)])) }))} />}
                          </div>
                        </>}
                    </div>
                  );
                }
                return (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0 }}>
                    {compareBar}
                    <div className="sunken-panel" style={{ padding: 0, overflow: "auto", flex: "0 1 auto", maxHeight: "28%", minHeight: 90 }}>
                      <table className="list sheet">
                        <thead>
                          <tr>
                            <th rowSpan={2}>{t("Building")}</th>
                            <th colSpan={6} style={{ textAlign: "center" }}>{t("MAIN - edit it on the left below")}</th>
                            <th colSpan={6} style={{ textAlign: "center", borderLeft: "3px double #000" }}><b>{t("\"{name}\" - edit it on the right below", { name: scen.name })}</b></th>
                          </tr>
                          <tr>
                            {[0, 1].map((k) => <Fragment key={k}>
                              {MEASURE_COMPONENTS.map((c, j) => <th key={c} style={k === 1 && j === 0 ? { borderLeft: "3px double #000" } : undefined}>{t(PART_LABEL[c])}</th>)}
                              <th className="num">{t("Investment")}</th>
                              <th className="num" title={t("Cut in primary energy (heating and hot water) from today. Green = at least {c} %, Gothenburg's goal; red = less.", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Cut")}</th>
                            </Fragment>)}
                          </tr>
                        </thead>
                        <tbody>
                          {scen.list && measureTable.filter((m) => !scenTable.some((x) => x.r.id === m.r.id)).map((pm) => (
                            <tr key={`p|${pm.r.id}`}>
                              <td style={{ whiteSpace: "nowrap" }}>{pm.r.b.addr} <span className="small muted">{t("Main only")}</span></td>
                              {cells(pm, chosen, false, false, false, undefined, pm ? proposals[pm.r.id] : undefined)}
                              {cells(undefined, scenChosen, true, true, false, t("not in the branch"))}
                            </tr>
                          ))}
                          {scenTable.map((sm) => {
                            const added = scenAdded.includes(sm.r.id);
                            return (
                              <tr key={sm.r.id} className={sm.r.id === selId ? "sel" : undefined} style={{ cursor: "pointer" }} onClick={() => setDesignId(sm.r.id)}>
                                <td style={{ whiteSpace: "nowrap" }}>{sm.r.b.addr}
                                  {proposals[sm.r.id] && <span title={t("Optimiser suggestion - not saved yet")} style={{ fontWeight: "bold" }}> ◇</span>}
                                  {added && <> <span className="small">{t("+ new")}</span> <button className="btn mini" style={{ padding: "0 4px" }} title={t("Take this building out of the branch")}
                                    onClick={(e) => { e.stopPropagation(); if (scen.list) setScenarioList(scen.id, scen.list.filter((id) => !sm.r.ids.includes(id))); else removeScenarioBuilding(scen.id, sm.r.id); }}>×</button></>}</td>
                                {cells(added ? undefined : planBy.get(sm.r.id), chosen, false, false, sm.r.id === selId, undefined, proposals[sm.r.id])}
                                {cells(sm, scenChosen, true, true, sm.r.id === selId)}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="row grow" style={{ minHeight: 0, alignItems: "stretch", gap: 6 }}>
                      {optOpen ? (
                        <OptimiserPanel rows={scopeIds(null).map((id) => ({ id, addr: rowOf.get(id)?.b.addr ?? id }))} models={models} prices={prices} selId={selId}
                          onOpen={(id, pkg) => { setProposals((x) => ({ ...x, [id]: pkg })); setDesignId(id); setOptOpen(false); }}
                          onProposeAll={(byRow, none) => {
                            setProposals((x) => ({ ...x, ...byRow })); setOptOpen(false);
                            if (none.length) void wm.msg({ title: t("Optimiser"), icon: "info", text: <>{t("No package meets the requirements for these buildings; nothing was suggested for them:")}<br /><span className="small">{none.join(", ")}</span></> });
                          }}
                          onClose={() => setOptOpen(false)} />
                      ) : selId && (models.has(selId) ? (() => {
                        /* Plan and scenario side by side for the chosen building, no 3D (2026-12-15, user):
                           design both, compare, then keep the plan's or take the scenario's. */
                        const isAdded = scenAdded.includes(selId);
                        const planInit = Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, chosen(selId, c)]));
                        const pm = isAdded ? undefined : planBy.get(selId), sm = scenTable.find((m) => m.r.id === selId);
                        const differs = scenDiffers(selId);
                        const fig = (m: MTable[number] | undefined) => !m ? <span className="muted">{t("not in Main")}</span> : !m.parts.length ? <span className="muted">{t("nothing chosen")}</span> : <>
                          {t("Investment")} <b>{sekShort(m.cost)}</b> · {t("primary energy")} <b style={{ color: m.climate ? (m.climate.meets ? "var(--good)" : "#a00000") : undefined }}>−{fmtN(Math.max(0, m.climate?.cutPct ?? 0))} %</b>
                          {m.base && m.ev && <> · {t("life-cycle cost")} <b>{sekShort(m.ev.lcc)}</b></>}</>;
                        const takeScenario = () => {
                          const next = { ...choices, [selId]: { ...(choices[selId] ?? {}), ...Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, scenChosen(selId, c)])) } };
                          setChoices(saveChoices(next));
                          if (isAdded) { saveFlags(new Set([...flagged, selId])); addPlanSelected(rowOf.get(selId)?.ids ?? [selId]); }
                          markScenarioMerged(scen.id, MEASURE_COMPONENTS.map((c) => ({ rowId: selId, part: c })), isAdded ? [selId] : []);
                        };
                        return (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minHeight: 0, minWidth: 0 }}>
                            <div className="row" style={{ flex: 1, minHeight: 0, alignItems: "stretch", gap: 6 }}>
                              <div style={{ flex: "1 1 0", minWidth: 0, display: "flex" }}>
                                {isAdded
                                  ? <div className="hint grow">{t("This building is not in Main yet - it comes in with the branch. Design it on the right; \"Take the branch's design\" adds it to Main.")}</div>
                                  : <DesignerBody key={`plan|${selId}|${JSON.stringify(planInit)}|${JSON.stringify(proposals[selId] ?? null)}`} rowId={selId} initial={planInit} embedded no3d extra={tempLine(selId)} top={optLine("plan", selId)}
                                      proposal={proposals[selId] ? partsOf(proposals[selId]!) : undefined} onProposalEnd={() => dropProposal(selId)} />}
                              </div>
                              <div style={{ flex: "1 1 0", minWidth: 0, display: "flex" }}>
                                <DesignerBody key={`${scen.id}|${selId}|${JSON.stringify(initial)}`} rowId={selId} initial={initial} embedded no3d scenarioName={scen.name} extra={planIds.has(selId) ? undefined : tempLine(selId)} top={optLine("scen", selId)}
                                  others={scenRows.map((x) => ({ id: x.id, addr: x.b.addr ?? x.id,
                                    chosen: Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, scenChosen(x.id, c)])) }))} />
                              </div>
                            </div>
                            <div className="row small" style={{ flexWrap: "wrap", gap: "2px 12px", padding: "4px 6px", border: "2px solid #000", background: "#fff" }}>
                              <b>{t("Compare {a}", { a: sm?.r.b.addr ?? selId })}:</b>
                              <span>{t("Main")}: {fig(pm)}</span>
                              <span>{t("Branch")}: {fig(sm)}</span>
                              <span className="grow" />
                              {differs ? <>
                                {!isAdded && <button className="btn" onClick={() => scen.list
                                  ? setScenarioChoices(scen.id, { [selId]: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, planChosen(selId, c)])) }, choices)
                                  : resetScenarioBuilding(scen.id, selId)}
                                  title={t("The branch goes back to Main's design for this building")}>{t("Keep Main's design")}</button>}
                                <button className="btn default" onClick={takeScenario}
                                  title={t("Copy the branch's design of this building into Main")}>{t("Take the branch's design →")}</button>
                              </> : <span className="muted">{t("Same design in Main and the branch.")}</span>}
                            </div>
                          </div>
                        );
                      })()
                        : <div className="hint grow">{t("Waiting for the energy model of this building (EPSM RC) - it gives today's U-values and areas.")}</div>)}
                    </div>
                  </div>
                );
              })() : (
              (() => {
                const selId = measureTable.some((m) => m.r.id === designId) ? designId! : measureTable[0]?.r.id ?? null;
                const sel = measureTable.find((m) => m.r.id === selId);
                const initial = sel ? Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, chosen(sel.r.id, c)])) : undefined;
                return (
                  <div className="row grow" style={{ minHeight: 0, alignItems: "stretch", gap: 6 }}>
                    <div className="sunken-panel" style={{ width: 300, flex: "none", padding: 0, overflow: "auto" }}>
                      <table className="list sheet">
                        <thead><tr><th>{t("Building")}</th><th className="num">{t("Investment")}</th><th className="num" title={t("Cut in primary energy (heating and hot water) from today. Green = at least {c} %, Gothenburg's goal; red = less.", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Climate goal")}</th></tr></thead>
                        <tbody>
                          {measureTable.map((m) => (
                            <tr key={m.r.id} className={m.r.id === selId ? "sel" : undefined} style={{ cursor: "pointer" }} onClick={() => setDesignId(m.r.id)}>
                              <td>{m.r.b.addr}{proposals[m.r.id] && <span title={t("Optimiser suggestion - not saved yet")} style={{ color: "#8a5a00", fontWeight: "bold" }}> ◇</span>}{scen && ([...MEASURE_COMPONENTS, "Heating"] as ChoiceKey[]).some((c) => changedHere(m.r.id, c)) && (
                                <span title={t("Changed in this branch")} style={{ color: "#8a5a00", fontWeight: "bold" }}> ●</span>)}</td>
                              {(() => {
                                // an unsaved suggestion: its own figures, in italics (quick estimate)
                                const pp = proposals[m.r.id], pbm = pp ? models.get(m.r.id) : undefined;
                                if (pp && pbm) {
                                  const pe = evaluate(pbm, pp, prices), pc = climateCheck(pbm, pe), ok = pc.meets;
                                  return <>
                                    <td className="num" style={{ fontStyle: "italic", color: m.r.id === selId ? undefined : "#8a5a00" }} title={t("Optimiser suggestion - not saved yet")}>{sekShort(pe.invest)}</td>
                                    <td className="num" style={{ fontStyle: "italic", color: m.r.id === selId ? undefined : ok ? "var(--good)" : "#a00000" }} title={t("Optimiser suggestion - not saved yet")}>−{fmtN(Math.max(0, pc.cutPct))} %</td>
                                  </>;
                                }
                                return <>
                              <td className="num">{m.parts.length ? sekShort(m.cost) : <span className="muted">–</span>}</td>
                              <td className="num" style={{ color: m.parts.length && m.climate ? (m.climate.meets ? "var(--good)" : "#a00000") : undefined, fontWeight: "bold" }}>
                                {m.parts.length && m.climate ? `−${fmtN(Math.max(0, m.climate.cutPct))} %` : <span className="muted" style={{ fontWeight: "normal" }}>–</span>}
                              </td>
                                </>;
                              })()}
                            </tr>
                          ))}
                          {!measureTable.length && <tr><td colSpan={3} className="muted" style={{ padding: 8, whiteSpace: "normal" }}>{t("Main's list is empty. Add buildings on the map in Step 1.")}</td></tr>}
                        </tbody>
                      </table>
                    </div>
                    {optOpen ? (
                      <OptimiserPanel rows={scopeIds(null).map((id) => ({ id, addr: rowOf.get(id)?.b.addr ?? id }))} models={models} prices={prices} selId={selId}
                        onOpen={(id, pkg) => { setProposals((x) => ({ ...x, [id]: pkg })); setDesignId(id); setOptOpen(false); }}
                        onProposeAll={(byRow, none) => {
                          setProposals((x) => ({ ...x, ...byRow })); setOptOpen(false);
                          if (none.length) void wm.msg({ title: t("Optimiser"), icon: "info", text: <>{t("No package meets the requirements for these buildings; nothing was suggested for them:")}<br /><span className="small">{none.join(", ")}</span></> });
                        }}
                        onClose={() => setOptOpen(false)} />
                    ) : sel && (models.has(sel.r.id)
                      ? <DesignerBody key={`${sel.r.id}|${JSON.stringify(initial)}|${JSON.stringify(proposals[sel.r.id] ?? null)}`} rowId={sel.r.id} initial={initial} embedded extra={tempLine(sel.r.id)} top={optLine("plan", sel.r.id)}
                          proposal={proposals[sel.r.id] ? partsOf(proposals[sel.r.id]!) : undefined} onProposalEnd={() => dropProposal(sel.r.id)}
                          others={measureRows.map((x) => ({ id: x.id, addr: x.b.addr ?? x.id,
                            chosen: Object.fromEntries([...MEASURE_COMPONENTS, "Heating" as const, "PV" as const].map((c) => [c, chosen(x.id, c)])) }))} />
                      : <div className="hint grow">{t("Waiting for the energy model of this building (EPSM RC) - it gives today's U-values and areas.")}</div>)}
                  </div>
                );
              })()
              )}
              {!scen && measureTable.length > 0 && (
                <div className="row" style={{ gap: 16 }}>
                  <b>{t("Total")}:</b>
                  <span>{t("{n} of {m} buildings designed", { n: measureTotals.designed, m: measureTable.length })}</span>
                  <span>{t("Investment")} {sekShort(measureTotals.cost)}</span>
                  <span>{t("Heating saved")} {fmtN(measureTotals.savingMWh, 1)} MWh/{t("yr")}</span>
                  <span>{t("Energy bills")} −{sekShort(measureTotals.annualSavingSEK)}/{t("yr")}</span>
                  <span>{t("Life-cycle saving")} {sekShort(measureTotals.lccSavingSEK)}</span>
                  <span>CO₂ {fmtN(measureTotals.opCo2BeforeT, 1)} → {fmtN(measureTotals.opCo2AfterT, 1)} t/{t("yr")} + {fmtN(measureTotals.embodiedT, 1)} t {t("embodied")}</span>
                  <span>{t("Climate goal")} {measureTotals.meetGoal} / {measureTotals.designed}</span>
                </div>
              )}
            </>
          )}

          {!loading && cur === "goal" && (
            <>
              <fieldset className="group grow" style={{ marginTop: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
                <legend>{t("How the branches are compared")}</legend>
                <div className="small">{t("Net benefit = energy bills saved over {n} years minus investment, replacements and upkeep (present value), worked out for each future. A warmer climate means less heating, so every measure saves less. Regret = how much worse an option is than the best option for that future; minimax regret picks the option whose worst regret is smallest. Only options where every building meets the climate goal can be picked; the others are greyed out. Doing nothing is shown for reference only.", { n: ASSUMPTIONS.studyPeriodYr.value })}</div>
                <div className="row" style={{ margin: "4px 0", flexWrap: "wrap" }}>
                  <button className="btn mini" style={{ padding: "0 6px" }} aria-expanded={showAdvanced} onClick={() => setShowAdvanced((v) => !v)}>
                    {showAdvanced ? "▾" : "▸"} {t("Advanced settings")}</button>
                  {showAdvanced && <>
                    <label title={t("Hurwicz rule: how optimistic to be. 0 = judge each option only by its worst future, 1 = only by its best future. It only changes the 'best Hurwicz' pick, not minimax regret.")}>{t("Optimism (Hurwicz rule):")}</label>
                    <input type="range" min={0} max={1} step={0.1} value={alpha} onChange={(e) => setAlpha(Number(e.target.value))} style={{ width: 120 }} />
                    <span>{fmtN(alpha, 1)}</span>
                    <span className="small muted">{t("0 = only the worst future counts · 1 = only the best")}</span>
                  </>}
                  {optBusy && <span className="small">{t("Optimising {d} / {n}…", { d: optBusy.done + 1, n: optBusy.total })}</span>}
                </div>
                {!measureRows.length ? <div className="muted">{t("Main's list is empty. Add buildings on the map in Step 1.")}</div>
                  : !decision ? <div className="muted">{t("Waiting for the energy model results of the buildings on the list…")}</div> : (
                  <div className="sunken-panel grow" style={{ padding: 0, minHeight: 0 }}>
                    <table className="list sheet wrap-head">
                      <thead>
                        <tr>
                          <th rowSpan={2}>{t("Branch")}</th><th rowSpan={2} className="num">{t("Investment")}</th><th rowSpan={2} className="num" title={t("Life-cycle carbon over {n} years: embodied + operational", { n: ASSUMPTIONS.studyPeriodYr.value })}>{t("t CO₂e ({n} yr)", { n: ASSUMPTIONS.studyPeriodYr.value })}</th>
                          <th rowSpan={2} className="num" title={t("Buildings whose primary energy is cut by at least {c} % from today (today's climate)", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Climate goal")}</th>
                          {CLIMATE_FUTURES.map((c) => <th key={c.key} colSpan={PRICE_SCENARIOS.length} style={{ textAlign: "center", borderLeft: "2px solid #808080" }}
                            title={c.heatMult === 1 ? undefined : t("Heating demand {p} % compared with today", { p: Math.round((c.heatMult - 1) * 100) })}>{t(c.label)} · {t("net benefit, MSEK")}</th>)}
                          <th rowSpan={2} className="num">{t("Max regret")}</th>{showAdvanced && <th rowSpan={2} className="num">{t("Hurwicz rule")}</th>}<th rowSpan={2} />
                        </tr>
                        <tr>{FUTURES.map((f, k) => <th key={f.key} className="num" style={k % PRICE_SCENARIOS.length === 0 ? { borderLeft: "2px solid #808080" } : undefined}>{t(f.price.label)}</th>)}</tr>
                      </thead>
                      <tbody>
                        {[...decision.rows].sort((a, b) => rankOf(a) - rankOf(b)).map((r, i, all) => {
                          const strat = strategies.find((s) => s.id === r.id);
                          const firstRef = rankOf(r) === 2 && (i === 0 || rankOf(all[i - 1]!) < 2);
                          const tags = [decision.picks.minimaxRegret === r.id && t("★ minimax regret"), showAdvanced && decision.picks.hurwicz === r.id && t("best Hurwicz"),
                            decision.picks.mostRobust === r.id && t("smallest range")].filter(Boolean).join(" · ");
                          return (<Fragment key={r.id}>
                            {firstRef && <tr><td colSpan={99} className="small" style={{ background: "#e8e8e8", fontWeight: "bold" }}>{t("For reference: standard packages on Main's buildings")}</td></tr>}
                            <tr style={decision.picks.minimaxRegret === r.id ? { background: "#fff6c8" } : r.isBaseline || !r.eligible ? { color: "#808080" } : undefined}>
                              <td style={{ whiteSpace: "normal", minWidth: 160, maxWidth: 230 }}>{t(r.label)}{tags && <div className="small" style={{ color: "#00505a" }}>{tags}</div>}
                                {!r.isBaseline && !r.eligible && <div className="small">{t("Not every building meets the climate goal - not picked")}</div>}</td>
                              <td className="num">{sekShort(r.invest)}</td>
                              <td className="num">{fmtN(r.carbonT)}</td>
                              <td className="num" style={{ fontWeight: "bold", color: r.isBaseline ? undefined : r.meet === r.n ? "var(--good)" : "#a00000" }}>{r.meet} / {r.n}</td>
                              {r.benefits.map((b, k) => <td key={k} className="num" title={sekShort(b)} style={{ color: b <= -5e4 ? "#a00000" : undefined, ...(k % PRICE_SCENARIOS.length === 0 ? { borderLeft: "2px solid #808080" } : {}) }}>{b <= -5e4 ? "−" : ""}{fmtN(Math.abs(b) / 1e6, 1)}</td>)}
                              <td className="num"><b>{r.isBaseline || !r.eligible ? "–" : sekShort(r.maxRegret)}</b></td>
                              {showAdvanced && <td className="num">{r.isBaseline ? "–" : sekShort(r.hurwicz)}</td>}
                              <td>{strat?.isScenario
                                ? <button className="btn mini" onClick={() => { setActiveScenario(r.id.slice(5)); setStep(STEP_AT("measures")); }} title={t("Open the branch next to Main in Measures and pick what to combine")}>{t("Combine…")}</button>
                                : !r.isBaseline && r.id !== "yours" && strat?.byRow &&
                                <button className="btn mini" onClick={() => applyPackages(strat.byRow!)} title={t("Copy these packages into Main in the Measures step")}>{t("Use this")}</button>}</td>
                            </tr>
                          </Fragment>);
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {decision && !decision.picks.minimaxRegret && <div style={{ color: "#a00000" }}>{t("No option meets the climate goal on every building on the list, so none is picked. Use the Measures step to reach the goal first.")}</div>}
                <div className="small muted">{t("All plans here use the degree-day estimate anchored on each building's energy-model result, so they compare like with like. Price futures: today's prices ×0.5, ×1, and ×2 on the district-heating price.")} {t("Climate futures: heating demand −3 % at +1.5 °C and −7 % at +2 °C global warming.")} {CLIMATE_SOURCE}.</div>
              </fieldset>
            </>
          )}

          {!loading && cur === "staged" && (
            <>
              <fieldset className="group" style={{ marginTop: 0 }}>
                <legend>{t("Plan settings")}</legend>
                <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                  <label>{t("Start year")} <input className="field" type="number" style={{ width: 64 }} value={stage.startYear}
                    onChange={(e) => updateStage({ startYear: Number(e.target.value) || stage.startYear })} /></label>
                  <label>{t("Number of years")} <input className="field" type="number" min={1} max={40} style={{ width: 52 }} value={stage.years}
                    onChange={(e) => updateStage({ years: Math.max(1, Math.min(40, Number(e.target.value) || 1)) })} /></label>
                  <label>{t("Budget (SEK, whole period)")} <input className="field" type="number" min={0} step={1000000} style={{ width: 120 }} value={stage.budget}
                    onChange={(e) => updateStage({ budget: Math.max(0, Number(e.target.value) || 0) })} /></label>
                  <span className="small muted">= {sekShort(stage.budget)} · {sekShort(stage.budget / Math.max(1, stage.years))}/{t("yr")}</span>
                  <span>{t("Price on carbon {c} SEK/t · cost growth {g} %/yr", { c: fmtN(stage.carbonPriceSekT), g: fmtN(stage.costGrowthPct, 1) })}</span>
                  <button className="btn mini" onClick={() => setAssOpen(true)}>{t("Assumptions…")}</button>
                  <label title={t("Contractor capacity / tenant disruption: at most this many buildings under works in one year; empty = no limit")}>{t("Max buildings per year")} <input className="field" type="number" min={1} style={{ width: 48 }} value={stage.maxBuildingsPerYear ?? ""}
                    onChange={(e) => updateStage({ maxBuildingsPerYear: e.target.value ? Math.max(1, Number(e.target.value)) : null })} /></label>
                  <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={stage.urgentFirst} onChange={(e) => updateStage({ urgentFirst: e.target.checked })} />{t("Parts past their service life first")}</label>
                  <label className="row" style={{ gap: 4 }} title={t("Buildings marked Priority in Step 1 are scheduled first; you can still move any measure to another year")}><input type="checkbox" checked={stage.priorityFirst !== false} onChange={(e) => updateStage({ priorityFirst: e.target.checked })} />{t("Priority buildings first")}</label>
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>
                  {t("The measures are the ones designed in Main (Measures step). Rules: the budget is released evenly over the years and unspent money carries over; windows with or after the walls; solar panels with or after the roof. The optimiser first fits as much of Main as the budget allows, then picks the timing that saves the most money over {n} years (plus CO₂ at your CO₂ price).", { n: ASSUMPTIONS.studyPeriodYr.value })}
                </div>
              </fieldset>
              <fieldset className="group" style={{ marginTop: 0 }}>
                <legend>{t("Climate milestones")}</legend>
                <table style={{ borderSpacing: "0 2px" }}>
                  <tbody>
                    {stage.milestones.map((m) => {
                      const st = milestoneStatus.find((x) => x.m.id === m.id);
                      const info = MILESTONE_INFO[m.id]!;
                      return (
                        <tr key={m.id}>
                          <td><input type="checkbox" checked={m.enabled} onChange={(e) => setMilestone(m.id, { enabled: e.target.checked })} /></td>
                          <td><input className="field" type="number" style={{ width: 58 }} value={m.year} onChange={(e) => setMilestone(m.id, { year: Number(e.target.value) || m.year })} /></td>
                          <td title={info.source}>{t(info.label).split("{v}")[0]}
                            <input className="field" type="number" style={{ width: 52, margin: "0 3px" }} value={m.value ?? ""} placeholder="?"
                              onChange={(e) => setMilestone(m.id, { value: e.target.value === "" ? null : Number(e.target.value) })} />
                            {t(info.label).split("{v}")[1] ?? ""}
                            <span className="small muted" style={{ marginLeft: 6 }}>ⓘ</span>
                          </td>
                          <td className="small" style={{ paddingLeft: 10 }}>
                            {!m.enabled ? <span className="muted">{t("off")}</span>
                              : m.value == null ? <span className="muted">{t("enter a level to use it")}</span>
                              : m.year < stage.startYear ? <span className="muted">{t("before the plan starts")}</span>
                              : st ? <b style={{ color: st.met ? "var(--good)" : "#a00000" }}>{st.text}</b> : "…"}
                            {st && st.unreachable.length > 0 && <span style={{ color: "#a00000" }}> — {t("Main cannot reach it for: {b}", { b: st.unreachable.join(", ") })}</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="small muted">{t("Milestones come first: the optimiser times the measures so that each ticked milestone is reached by its year as far as the budget allows, then fits the rest of the plan. Hover a milestone for its source. A milestone after the last plan year counts everything in the plan.")}</div>
              </fieldset>
              {!stageBuildings.length ? <div className="muted">{t("Plan measures for the buildings in the Measures step first.")}</div> : (
                <>
                  <div className="row" style={{ flexWrap: "wrap", gap: 16 }}>
                    <span>{t("Main")}: <b>{stageBuildings.reduce((s, b) => s + b.items.length, 0)}</b> {t("measures")} · <b>{sekShort(planCost)}</b></span>
                    {plan && <span>{t("Fits in the budget")}: <b style={{ color: unscheduled.length ? "#a00000" : "var(--good)" }}>{stageBuildings.reduce((s, b) => s + b.items.length, 0) - unscheduled.length} / {stageBuildings.reduce((s, b) => s + b.items.length, 0)}</b> ({sekShort(plan.covered)})</span>}
                    {planBusy && <span className="small">{t("Optimising the timeline…")}</span>}
                    {planErr && <span className="small" style={{ color: "#a00000" }}>{planErr}</span>}
                    {plan && !planBusy && <span className="small muted">{t("solved in {s} s", { s: plan.seconds })}{plan.status !== "optimal" ? ` (${plan.status})` : ""}</span>}
                  </div>
                  {unscheduled.length > 0 && (
                    <div className="hint small" style={{ color: "#a00000" }}>
                      {t("Does not fit within {y} years and {b}: {n} measures for {c} — raise the budget or the number of years:", { y: stage.years, b: sekShort(stage.budget), n: unscheduled.length, c: sekShort(unscheduled.reduce((s, i) => s + i.cost, 0)) })}{" "}
                      {unscheduled.map((i) => `${i.address}: ${stagePartName(i.part)}`).join(" · ")}
                    </div>
                  )}
                  {plan && (
                    <fieldset className="group" style={{ marginTop: 0 }}>
                      <legend>{t("Timeline per building")}</legend>
                      <div className="row small" style={{ margin: "0 0 4px" }}>
                        <span><b>{t("Key")}:</b> <span style={{ display: "inline-block", width: 7, height: 7, transform: "rotate(45deg)", border: "2px solid #000", background: "#000", margin: "0 3px 1px 2px" }} /> {t("work that year")} · <span style={{ display: "inline-block", width: 7, height: 7, transform: "rotate(45deg)", border: "2px solid #000", background: "#fff", margin: "0 3px 1px 2px" }} /> {t("includes a part past its service life")} · <b>{t("bold")}</b> = {t("past its service life")} · <span style={{ borderBottom: "2px solid #000" }}>{t("underlined")}</span> = {t("placed by you")}</span>
                        <span className="muted" style={{ marginLeft: 12 }}>{t("Drag a part to another year in its row to place it yourself; the optimiser then plans the rest around it.")}</span>
                        <span className="grow" />
                        {Object.keys(stage.fixed ?? {}).length > 0 && (
                          <button className="btn mini" onClick={() => updateStage({ fixed: {} })}>{t("Undo my moves ({n})", { n: Object.keys(stage.fixed ?? {}).length })}</button>
                        )}
                      </div>
                      {offListNote}
                      <TimelineChart
                        startYear={stage.startYear} years={stage.years} goalPct={ASSUMPTIONS.cityCutPct.value} fmtN={fmtN} sekShort={sekShort}
                        fixed={stage.fixed ?? {}}
                        onMove={(id, y) => updateStage({ fixed: { ...(stage.fixed ?? {}), [id]: stage.startYear + y } })}
                        rows={timelineRowsFor(stageBuildings, plan.schedule, stagedDefaults)} />
                      <div className="small muted">{t("One row per building, one diamond per year with work: the parts done that year, the investment, that year's improvement and the building's total primary energy cut from today. Hover a part for the measure and its price. Gothenburg's goal is −{c} % by 2030.", { c: ASSUMPTIONS.cityCutPct.value })}</div>
                      {(() => {
                        const inPlan = new Set(stageBuildings.map((b) => b.id));
                        const out = measureTable.filter((m) => !inPlan.has(m.r.id));
                        if (!out.length) return null;
                        return (
                          <div className="small" style={{ marginTop: 6, color: "#a00000" }}>
                            {t("Not in the timeline:")}{" "}
                            {out.map((m, i) => (
                              <span key={m.r.id}>{i > 0 && "; "}<b>{m.r.b.addr ?? m.r.id}</b> — {
                                !models.get(m.r.id) ? t("its energy model is not ready yet")
                                : Object.keys(m.pkg.envelope).length ? t("its saved measures leave nothing to do")
                                : t("no combination of measures reaches the climate goal; save measures for it in the Measures step")
                              }</span>
                            ))}
                          </div>
                        );
                      })()}
                    </fieldset>
                  )}
                  {plan && scenTables.length > 0 && (
                    <fieldset className="group" style={{ marginTop: 0 }}>
                      <legend>{t("Compare with a branch")}</legend>
                      <div className="row small" style={{ margin: "0 0 4px", gap: 8 }}>
                        <label>{t("Branch")}:{" "}
                          <select value={stageScen?.sc.id ?? ""} onChange={(e) => setStageScenId(e.target.value || null)}>
                            <option value="">{t("None")}</option>
                            {scenTables.map((x) => <option key={x.sc.id} value={x.sc.id}>{x.sc.name}</option>)}
                          </select>
                        </label>
                        <span className="muted">{t("A branch's measures timed by the same optimiser, budget, years and milestones as Main. For comparison only: to use it, merge it into Main in the Measures step.")}</span>
                      </div>
                      {stageScen && !scenStageBuildings.length && <div className="small muted">{t("This branch has no measures to time.")}</div>}
                      {stageScen && scenStageBuildings.length > 0 && !scenPlanNow && <div className="small">{t("Optimising the timeline…")}</div>}
                      {stageScen && scenPlanNow && (() => {
                        const a = stageSummary(stageBuildings, plan.schedule, milestoneStatus);
                        const b = stageSummary(scenStageBuildings, scenPlanNow.res.schedule, scenMilestoneStatus);
                        const scenUnsched = scenStageBuildings.flatMap((x) => x.items.filter((i) => scenPlanNow.res.schedule[i.id] == null));
                        const line = (label: ReactNode, x: typeof a, bold = false) => (
                          <tr style={bold ? { fontWeight: "bold" } : undefined}>
                            <td>{label}</td><td className="num">{x.buildings}</td><td className="num">{x.measures}</td><td className="num">{sekShort(x.cost)}</td>
                            <td className="num" style={{ color: x.fitted < x.measures ? "#a00000" : "var(--good)" }}>{x.fitted} / {x.measures} ({sekShort(x.fittedCost)})</td>
                            <td className="num">−{fmtN(x.cutPct, 1)} %</td>
                            <td className="num" style={{ color: x.milestones ? (x.milestonesMet < x.milestones ? "#a00000" : "var(--good)") : undefined }}>{x.milestones ? `${x.milestonesMet} / ${x.milestones}` : "–"}</td>
                          </tr>
                        );
                        return (
                          <>
                            <table className="list sheet wrap-head" style={{ marginBottom: 6 }}>
                              <thead><tr><th></th><th className="num">{t("Buildings")}</th><th className="num">{t("Measures")}</th><th className="num">{t("Investment")}</th>
                                <th className="num">{t("Fits in the budget")}</th><th className="num">{t("Primary energy cut by {y}", { y: stage.startYear + stage.years })}</th><th className="num">{t("Milestones met")}</th></tr></thead>
                              <tbody>
                                {line(t("Main"), a)}
                                {line(<>{t("Branch")} "{stageScen.sc.name}"</>, b, true)}
                              </tbody>
                            </table>
                            {scenUnsched.length > 0 && (
                              <div className="hint small" style={{ color: "#a00000" }}>{t("Does not fit in the branch:")} {scenUnsched.map((i) => `${i.address}: ${stagePartName(i.part)}`).join(" · ")}</div>
                            )}
                            <div className="small" style={{ margin: "2px 0 4px" }}><b>{t("Branch")} "{stageScen.sc.name}"</b> — {t("timeline (read-only)")}</div>
                            <TimelineChart startYear={stage.startYear} years={stage.years} goalPct={ASSUMPTIONS.cityCutPct.value} fmtN={fmtN} sekShort={sekShort}
                              fixed={scenPlanNow.movesDropped ? {} : stage.fixed ?? {}}
                              rows={timelineRowsFor(scenStageBuildings, scenPlanNow.res.schedule, scenDefaults)} />
                            <div className="small muted">
                              {scenPlanNow.movesDropped ? t("Your moves in Main's timeline do not fit this branch, so the optimiser timed it freely.") : t("Your moves in Main's timeline are used where the branch has the same part.")}
                              {!stageScen.own && ` ${t("The energy model had not finished for the changed buildings; their figures are the quick estimate.")}`}
                            </div>
                          </>
                        );
                      })()}
                    </fieldset>
                  )}
                  {stageRegret && (
                    <fieldset className="group" style={{ marginTop: 0 }}>
                      <legend>{t("Which timing holds up if energy prices change? (minimax regret)")}</legend>
                      <table className="list sheet wrap-head">
                        <thead><tr>
                          <th>{t("Branch")}</th>
                          {PRICE_SCENARIOS.map((s) => <th key={s.key} className="num">{t("Value if prices turn out")}: {t(s.label)}</th>)}
                          <th className="num">{t("Max regret")}</th><th />
                        </tr></thead>
                        <tbody>
                          {stageRegret.rows.filter((r) => !r.isBaseline).map((r) => (
                            <tr key={r.id} style={stageRegret.picks.minimaxRegret === r.id ? { background: "#fff6c8" } : undefined}>
                              <td>{t(r.label)}{stageRegret.picks.minimaxRegret === r.id && <span className="small" style={{ color: "#00505a" }}> ★ {t("minimax regret")}</span>}
                                {(stage.scenario === r.id || (!plans[stage.scenario] && r.id === "base")) && <b> ◄ {t("shown")}</b>}</td>
                              {r.benefits.map((b, k) => <td key={k} className="num" title={sekShort(b)} style={{ color: b <= -5e4 ? "#a00000" : undefined, ...(k % PRICE_SCENARIOS.length === 0 ? { borderLeft: "2px solid #808080" } : {}) }}>{b <= -5e4 ? "−" : ""}{fmtN(Math.abs(b) / 1e6, 1)}</td>)}
                              <td className="num"><b>{sekShort(r.maxRegret)}</b></td>
                              <td><button className="btn mini" disabled={stage.scenario === r.id} onClick={() => updateStage({ scenario: r.id })}>{t("Show this branch")}</button></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div className="small muted">{t("The same measures and milestones, timed for each price future. Value = present value over {n} years of what remains to be done (bills saved minus investment and upkeep). Regret = how much less a timing gives than the best timing for the future that actually happens.", { n: ASSUMPTIONS.studyPeriodYr.value })}</div>
                    </fieldset>
                  )}
                  {timeline && plan && (
                    <div className="row grow" style={{ gap: 8, alignItems: "stretch", minHeight: 0 }}>
                      <div className="sunken-panel" style={{ padding: 0, minHeight: 0, flex: 3 }}>
                        <table className="list sheet wrap-head">
                          <thead><tr>
                            <th>{t("Year")}</th><th className="num">{t("Spend")}</th><th className="num">{t("Spent so far / budget released")}</th>
                            <th>{t("Measures done this year")}</th><th className="num">{t("Energy bills per year")}</th><th className="num">{t("CO₂ per year (t)")}</th>
                            <th className="num">{t("Buildings meeting the climate goal")}</th>
                          </tr></thead>
                          <tbody>
                            {timeline.map((r, y) => (
                              <tr key={r.year} style={y === stage.years ? { fontWeight: "bold", background: "#eef6f7" } : undefined}>
                                <td>{y === stage.years ? `${r.year} (${t("after the plan")})` : r.year}</td>
                                <td className="num">{r.spend ? sekShort(r.spend) : "–"}</td>
                                <td className="num">{y < stage.years ? `${sekShort(r.cum)} / ${sekShort(r.budgetCum)}` : ""}</td>
                                <td style={{ whiteSpace: "normal" }}>{r.done.map((i) => `${i.address}: ${stagePartName(i.part)}`).join(" · ") || ""}</td>
                                <td className="num">{sekShort(r.bill)}</td>
                                <td className="num">{fmtN(r.co2Kg / 1000, 1)}</td>
                                <td className="num">{r.meet} / {stageBuildings.length}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {!loading && cur === "report" && (
            <>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <label>{t("Title:")}</label>
                <input className="field" style={{ width: 340 }} value={reportTitle} onChange={(e) => setReportTitle(e.target.value)} />
                <span className="grow" />
                <button className="btn default" disabled={savingReport} onClick={() => doSaveReport()}>{savingReport ? t("Saving…") : t("Save report")}</button>
                <button className="btn" disabled={savingReport} onClick={() => doSaveReport(true)}
                  title={t("Saves the report in the Reports folder and opens it, ready to send to Framtiden with a note.")}>{t("Save and send to Framtiden…")}</button>
                <button className="btn" onClick={() => !printReport(reportTitle, reportContent)
                  && wm.msg({ title: "Print", icon: "warning", text: t("The browser blocked the print window. Allow pop-ups for this site and try again.") })}>{t("Print…")}</button>
                <button className="btn" onClick={() => openApp(wm, "reports")}>{t("Open Reports")}</button>
              </div>
              <div className="sunken-panel grow" style={{ padding: 0, minHeight: 0 }}>
                <iframe title="report preview" srcDoc={reportPreview} style={{ border: 0, width: "100%", height: "100%", background: "#fff" }} />
              </div>
            </>
          )}
        </div>
      </div>
      {compare && models.get(compare.row.id) && (
        <CompareDialog row={compare.row} bm={models.get(compare.row.id)!} bodies={allBodies.filter((x) => compare.row.ids.includes(x.id))}
          prices={prices} initial={compare.initial} onUse={(p) => applyPackages({ [compare.row.id]: p })} onClose={() => setCompare(null)} />
      )}
      <div className="hr" style={{ margin: "0 0 2px" }} />
      <div className="wizard-foot">
        <button className="btn" disabled={cur === "data"} onClick={() => setStep((s) => s - 1)}>{t("< Back")}</button>
        <button className="btn default" disabled={step === STEPS.length - 1} onClick={() => setStep((s) => s + 1)}>{t("Next >")}</button>
      </div>
    </div>
  );
}

/** A part's measure dropdown: catalogue options grouped by suggested / best value /
 *  meets BBR but dearer / misses BBR / no improvement (disabled). */
function MeasureSelect({ c, u0, value, onChange, width = 92 }: { c: MeasureComponent; u0: number | null; value: string; onChange: (code: string) => void; width?: number }) {
  const [, t] = useLang();
  const g = measureOptions(c, u0, recommendedMeasure(c, u0)?.code);
  const nf = (v: number) => new Intl.NumberFormat(locale(), { maximumFractionDigits: 0 }).format(v);
  const opt = (m: Measure, prefix = "", disabled = false) =>
    <option key={m.code} value={m.code} disabled={disabled}>{`${prefix}U ${uAfter(m, u0)} · ${nf(m.costPerM2)} kr/m² · ${m.label}`}</option>;
  const target = BBR_RENOVATION_U[c];
  const cur = value ? MEASURE_BY_CODE.get(value) : undefined;
  return (
    <select className="field" style={{ width, minHeight: 18 }} value={value} onChange={(e) => onChange(e.target.value)}
      title={cur ? `U ${uAfter(cur, u0)} · ${nf(cur.costPerM2)} kr/m² · ${cur.label}${cur.layers ? ` — ${cur.layers.map((l) => l.name).join(" + ")}` : ""}` : t("no measure")}>
      <option value="">{t("no measure")}</option>
      {g.suggested && <optgroup label={t("★ Suggested: cheapest that meets the building regulations (U ≤ {u})", { u: target })}>{opt(g.suggested, "★ ")}</optgroup>}
      {g.recommended.length > 0 && <optgroup label={t("Recommended: meets the building regulations, best value for its U")}>{g.recommended.map((m) => opt(m))}</optgroup>}
      {g.other.length > 0 && <optgroup label={t("Meets the building regulations, but a cheaper option is as good")}>{g.other.map((m) => opt(m))}</optgroup>}
      {g.weak.length > 0 && <optgroup label={t("Not recommended: misses the building regulations' requirement (U ≤ {u})", { u: target })}>{g.weak.map((m) => opt(m))}</optgroup>}
      {g.worse.length > 0 && <optgroup label={t("Not selectable: no better than today's U ({u})", { u: u0 ?? "?" })}>{g.worse.map((m) => opt(m, "", true))}</optgroup>}
      {cur && ![g.suggested, ...g.recommended, ...g.other, ...g.weak].includes(cur) && !g.worse.includes(cur) && opt(cur)}
    </select>
  );
}


/* ── compare several packages for one building ──────────────────────────────── */
interface Variant { id: string; name: string; pkg: Package }
const envKey = (e: Envelope) => JSON.stringify(MEASURE_COMPONENTS.map((c) => e[c] ?? ""));

function CompareDialog({ row, bm, bodies, prices, initial, onUse, onClose }: {
  row: Row; bm: BuildingModel; bodies: RcBody[]; prices: Prices; initial: Variant[];
  onUse: (p: Package) => void; onClose: () => void;
}) {
  const [, t] = useLang();
  const [variants, setVariants] = useState<Variant[]>(initial);
  const [rc, setRc] = useState<Record<string, number | "busy" | "error">>({});   // envelope key → RC space heat
  const [tryPart, setTryPart] = useState<MeasureComponent>("Walls");
  const seq = useRef(initial.length);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const sek = (v: number) => (Math.abs(v) >= 1e6 ? `${nf(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${nf(v / 1e3)} kSEK` : `${nf(v)} SEK`);
  const base = baselineEval(bm, prices);
  const add = (name: string, pkg: Package) => setVariants((vs) => [...vs, { id: `v${++seq.current}`, name, pkg }]);
  const patch = (id: string, f: (v: Variant) => Variant) => setVariants((vs) => vs.map((v) => (v.id === id ? f(v) : v)));

  async function simulate() {
    const todo = [...new Set(variants.map((v) => envKey(v.pkg.envelope)))].filter((k) => rc[k] == null || rc[k] === "error");
    for (const k of todo) {
      const v = variants.find((x) => envKey(x.pkg.envelope) === k)!;
      const u: Partial<Record<string, number>> = {};
      for (const c of MEASURE_COMPONENTS) { const m = v.pkg.envelope[c] ? MEASURE_BY_CODE.get(v.pkg.envelope[c]!) : undefined; if (m) u[U_FIELD[c]] = uAfter(m, bm.u0[c]); }
      if (!Object.keys(u).length) { setRc((s) => ({ ...s, [k]: bm.heat0 })); continue; }
      setRc((s) => ({ ...s, [k]: "busy" }));
      try {
        const res = await rcRun(bodies.map((b) => ({ ...b, edits: { ...b.edits, ...u } })));
        const r = rowResult(row.ids, res);
        setRc((s) => ({ ...s, [k]: r && !r.error && r.heating_kwh != null ? r.heating_kwh : "error" }));
      } catch { setRc((s) => ({ ...s, [k]: "error" })); }
    }
  }

  const evals = variants.map((v) => {
    const sim = rc[envKey(v.pkg.envelope)];
    const e = evaluate(bm, v.pkg, prices, typeof sim === "number" ? sim : null);
    return { v, e, sim, climate: climateCheck(bm, e), money: base.lcc - e.lcc, co2: (base.lifeCarbonKg - e.lifeCarbonKg) / 1000 };
  });
  const best = {
    invest: Math.min(...evals.map((x) => x.e.invest)), money: Math.max(...evals.map((x) => x.money)),
    co2: Math.max(...evals.map((x) => x.co2)), pet: Math.min(...evals.map((x) => x.climate.pet)),
  };
  const B = (on: boolean) => (on && evals.length > 1 ? { fontWeight: "bold" as const, background: "#e6f4e6" } : undefined);
  const first = variants[0]?.pkg ?? { envelope: {}, heating: BASE_SYSTEM };
  // Options browser: every catalogue option for one part, with what it gives on this building
  // (combined with the other parts of the first row), ticked → compared as variants.
  const [browse, setBrowse] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState<"group" | "u" | "price" | "money" | "co2" | "heat">("group");
  const g = measureOptions(tryPart, bm.u0[tryPart], recommendedMeasure(tryPart, bm.u0[tryPart])?.code);
  const uT = (m: Measure) => uAfter(m, bm.u0[tryPart]);
  const GROUPS: [string, Measure[], boolean][] = [
    [t("★ Suggested"), g.suggested ? [g.suggested] : [], false],
    [t("Recommended"), g.recommended, false],
    [t("Meets the building regulations, but a cheaper option is as good"), g.other, false],
    [t("Not recommended: misses the building regulations' requirement"), g.weak, false],
    [t("Not selectable: no better than today's U-value"), g.worse, true],
  ];
  const optionRows = GROUPS.flatMap(([group, ms, disabled], gi) => ms.map((m) => {
    const e = evaluate(bm, { envelope: { ...first.envelope, [tryPart]: m.code }, heating: first.heating }, prices);
    return { m, group, gi, disabled, partCost: m.costPerM2 * bm.partArea[tryPart], heat: (bm.heat0 - e.heatKwh) / 1000,
      money: base.lcc - e.lcc, co2: (base.lifeCarbonKg - e.lifeCarbonKg) / 1000, climate: climateCheck(bm, e) };
  }));
  const sorted = [...optionRows].sort((a, b) => sortKey === "group" ? a.gi - b.gi || uT(a.m) - uT(b.m)
    : sortKey === "u" ? uT(a.m) - uT(b.m) : sortKey === "price" ? a.partCost - b.partCost
    : sortKey === "money" ? b.money - a.money : sortKey === "co2" ? b.co2 - a.co2 : b.heat - a.heat);
  const togglePick = (code: string) => setPicked((s) => { const n = new Set(s); if (n.has(code)) n.delete(code); else n.add(code); return n; });
  const comparePicked = () => {
    for (const r of optionRows.filter((x) => picked.has(x.m.code)))
      add(`${t(tryPart)}: U ${uT(r.m)} · ${r.m.label.slice(0, 28)}`, { envelope: { ...first.envelope, [tryPart]: r.m.code }, heating: first.heating });
    setPicked(new Set()); setBrowse(false);
  };
  const SortTh = ({ k, children, num = true }: { k: typeof sortKey; children: ReactNode; num?: boolean }) =>
    <th className={num ? "num" : undefined} style={{ cursor: "pointer", fontWeight: sortKey === k ? "bold" : undefined }} onClick={() => setSortKey(k)}
      title={t("Sort by this column")}>{children}{sortKey === k ? " ▼" : ""}</th>;

  return (
    <div className="modal-shade">
      <div className="window active" role="dialog" aria-label={t("Compare packages")}
        style={{ left: "50%", top: "48%", transform: "translate(-50%,-50%)", width: "min(1360px, 96vw)", maxHeight: "90vh", minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div className="title-bar"><span className="title">{t("Compare packages")} – {row.b.addr}</span>
          <div className="title-btns"><button className="title-btn close" aria-label={t("Close")} onClick={onClose}>×</button></div>
        </div>
        <div style={{ padding: 8, display: "flex", flexDirection: "column", gap: 6, minHeight: 0, overflow: "auto" }}>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <button className="btn" onClick={() => add(`${t("Variant")} ${variants.length + 1}`, { envelope: { ...first.envelope }, heating: first.heating })}>{t("Add variant")}</button>
            <span className="task-sep" style={{ height: 20 }} />
            <span>{t("Browse options for")}</span>
            <select className="field" value={tryPart} onChange={(e) => { setTryPart(e.target.value as MeasureComponent); setPicked(new Set()); }}>
              {MEASURE_COMPONENTS.map((c) => <option key={c} value={c}>{t(c)}</option>)}
            </select>
            <button className={`btn${browse ? " pressed" : ""}`} onClick={() => setBrowse((b) => !b)}>{browse ? t("Hide options") : t("Show all options")}</button>
            <span className="small muted">{t("(the other parts as in the first row)")}</span>
            <span className="grow" />
            <button className="btn default" onClick={simulate}>{t("Simulate all with the energy model")}</button>
          </div>
          {browse && (
            <fieldset className="group" style={{ marginTop: 0 }}>
              <legend>{t("All options for {p} on this building", { p: t(tryPart) })} ({optionRows.length})</legend>
              <div className="row" style={{ marginBottom: 4, flexWrap: "wrap" }}>
                <button className="btn mini" style={{ padding: "0 6px" }} onClick={() => setPicked(new Set(optionRows.filter((r) => r.gi <= 1).map((r) => r.m.code)))}>{t("Tick suggested + recommended")}</button>
                <button className="btn mini" style={{ padding: "0 6px" }} disabled={!picked.size} onClick={() => setPicked(new Set())}>{t("Clear ticks")}</button>
                <span className="grow" />
                <span className="small muted">{t("Figures: this option together with the other parts of the first row, against doing nothing (estimate; simulate after comparing). Click a column title to sort.")}</span>
                <button className="btn default" disabled={!picked.size} onClick={comparePicked}>{t("Compare selected ({n})", { n: picked.size })}</button>
              </div>
              <div className="sunken-panel" style={{ padding: 0, maxHeight: 260, overflow: "auto" }}>
                <table className="list sheet wrap-head">
                  <thead><tr>
                    <th />
                    <SortTh k="group" num={false}>{t("Group")}</SortTh>
                    <th>{t("Description")}</th>
                    <SortTh k="u">{t("U-value after")}</SortTh>
                    <th className="num">{t("Price (SEK/m²)")}</th>
                    <SortTh k="price">{t("This part's cost")}</SortTh>
                    <SortTh k="heat">{t("Heat saved per year")}</SortTh>
                    <SortTh k="money">{t("Money saved vs doing nothing ({n} yr)", { n: ASSUMPTIONS.studyPeriodYr.value })}</SortTh>
                    <SortTh k="co2">{t("CO₂ saved vs doing nothing (t, {n} yr)", { n: ASSUMPTIONS.studyPeriodYr.value })}</SortTh>
                    <th className="num">{t("Climate goal: primary energy −{c} % from today", { c: ASSUMPTIONS.cityCutPct.value })}</th>
                  </tr></thead>
                  <tbody>
                    {sorted.map((r) => (
                      <tr key={r.m.code} style={r.disabled ? { color: "#888" } : picked.has(r.m.code) ? { background: "#e6f2f3" } : undefined}
                        onClick={() => !r.disabled && togglePick(r.m.code)}>
                        <td><input type="checkbox" disabled={r.disabled} checked={picked.has(r.m.code)} onChange={() => togglePick(r.m.code)} onClick={(e) => e.stopPropagation()} /></td>
                        <td className="small" style={{ whiteSpace: "normal", maxWidth: 170 }}>{r.group}</td>
                        <td style={{ whiteSpace: "normal", minWidth: 220 }}>{r.m.code} {r.m.label}</td>
                        <td className="num">{nf(uT(r.m), 2)}</td>
                        <td className="num">{nf(r.m.costPerM2)}</td>
                        <td className="num">{sek(r.partCost)}</td>
                        <td className="num">{nf(r.heat, 1)} MWh</td>
                        <td className="num" style={{ color: r.money < 0 ? "#a00000" : undefined }}>{sek(r.money)}</td>
                        <td className="num">{nf(r.co2)}</td>
                        <td className="num" style={{ color: r.climate.meets ? "var(--good)" : "#a00000" }}>{nf(r.climate.pet)} (−{nf(Math.max(0, r.climate.cutPct))} %)</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </fieldset>
          )}
          <div className="sunken-panel" style={{ padding: 0, minHeight: 0, overflow: "auto" }}>
            <table className="list sheet wrap-head">
              <thead><tr>
                <th>{t("Variant")}</th>{MEASURE_COMPONENTS.map((c) => <th key={c}>{t(c)}</th>)}
                <th className="num">{t("Heat saved per year")}</th><th className="num">{t("Investment")}</th>
                <th className="num">{t("Money saved vs doing nothing ({n} yr)", { n: ASSUMPTIONS.studyPeriodYr.value })}</th>
                <th className="num">{t("CO₂ saved vs doing nothing (t, {n} yr)", { n: ASSUMPTIONS.studyPeriodYr.value })}</th>
                <th className="num">{t("Climate goal: primary energy −{c} % from today", { c: ASSUMPTIONS.cityCutPct.value })}</th><th />
              </tr></thead>
              <tbody>
                {evals.map(({ v, e, sim, climate, money, co2 }) => (
                  <tr key={v.id}>
                    <td><input className="field" style={{ width: 120 }} value={v.name} onChange={(ev) => patch(v.id, (x) => ({ ...x, name: ev.target.value }))} /></td>
                    {MEASURE_COMPONENTS.map((c) => (
                      <td key={c}><MeasureSelect c={c} u0={bm.u0[c]} width={112} value={v.pkg.envelope[c] ?? ""}
                        onChange={(code) => patch(v.id, (x) => ({ ...x, pkg: { ...x.pkg, envelope: { ...x.pkg.envelope, [c]: code || undefined } } }))} /></td>
                    ))}
                    <td className="num" title={typeof sim === "number" ? t("energy model") : t("Estimate until the energy model has run")}>
                      {sim === "busy" ? "…" : `${typeof sim === "number" ? "" : "≈"}${nf((bm.heat0 - e.heatKwh) / 1000, 1)} MWh`}
                      {sim === "error" && <span style={{ color: "#a00000" }}> !</span>}
                    </td>
                    <td className="num" style={B(e.invest === best.invest)}>{sek(e.invest)}</td>
                    <td className="num" style={{ ...B(money === best.money), color: money < 0 ? "#a00000" : undefined }}>{sek(money)}</td>
                    <td className="num" style={B(co2 === best.co2)}>{nf(co2)}</td>
                    <td className="num" style={{ ...B(climate.pet === best.pet), color: climate.meets ? "var(--good)" : "#a00000" }}>
                      {nf(climate.pet)} (−{nf(Math.max(0, climate.cutPct))} %)</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button className="btn mini" title={t("Make this the building's plan in the Measures step")} onClick={() => { onUse(v.pkg); onClose(); }}>{t("Use this")}</button>
                      <button className="btn mini" title={t("Remove")} disabled={variants.length < 2} onClick={() => setVariants((vs) => vs.filter((x) => x.id !== v.id))}>×</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="small muted">{t("Green bold = best in its column. ≈ = degree-day estimate anchored on this building's energy-model result; press Simulate to get the energy model's own figure (results are cached, so repeating is instant). Savings are against doing nothing over {n} years.", { n: ASSUMPTIONS.studyPeriodYr.value })}</div>
        </div>
      </div>
    </div>
  );
}

/** "How are parts judged?" — the rules of renovationRecommendations.ts in plain words,
 *  with the service lives and U-value targets read from the same tables the rules use. */
function PartsLogicDialog({ onClose }: { onClose: () => void }) {
  const [, t] = useLang();
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const chip = (txt: string, level: RecLevel) => <span className="part-chip" style={LEVEL_STYLE[level]}>{txt}</span>;
  const lifeText = (c: string) => {
    const l = COMPONENT_LIFE[c];
    if (!l || l.minYears == null) return [t("more than 50 years"), t("50 years or older → worth considering (have it inspected)")];
    const max = l.maxYears ?? l.minYears;
    return l.minYears === max
      ? [t("{n} years", { n: max }), t("past {n} years → renovation needed", { n: max })]
      : [t("{a}–{b} years", { a: l.minYears, b: max }), t("{a}–{b} years → worth considering; past {b} → renovation needed", { a: l.minYears, b: max })];
  };
  return (
    <div className="modal-shade">
      <div className="window active" role="dialog" aria-label={t("How the parts are judged")}
        style={{ left: "50%", top: "48%", transform: "translate(-50%,-50%)", width: "min(820px, 94vw)", maxHeight: "90vh", minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div className="title-bar"><span className="title">{t("How the parts are judged")}</span>
          <div className="title-btns"><button className="title-btn close" aria-label={t("Close")} onClick={onClose}>×</button></div>
        </div>
        <div style={{ padding: 10, overflow: "auto", lineHeight: 1.5 }}>
          <p style={{ marginTop: 0 }}>{t("Each part of each building — walls, windows, roof and floor — gets its own verdict:")}{" "}
            {chip(t("renovation needed"), "needed")} · {chip(t("worth considering"), "consider")} · {chip(t("OK"), "ok")} · {chip(t("no data"), "unknown")}.{" "}
            {t("Up to three kinds of evidence are looked at, and the part gets the worst verdict among them.")}</p>
          <b>1. {t("Age against expected service life")}</b>
          <p style={{ margin: "2px 0 6px" }}>{t("Age counts from the last renovation recorded for that part (Renovation history window), otherwise from the construction year. Expected service lives come from the IVL Swedish Environmental Research Institute.")}</p>
          <table className="list sheet" style={{ marginBottom: 8 }}>
            <thead><tr><th>{t("Part")}</th><th>{t("Expected service life")}</th><th>{t("Verdict")}</th></tr></thead>
            <tbody>
              {(["Windows", "Roof", "Walls", "Floor"] as const).map((c) => {
                const [life, rule] = lifeText(c);
                return <tr key={c}><td>{t(c)}</td><td>{life}</td><td style={{ whiteSpace: "normal" }}>{rule}</td></tr>;
              })}
            </tbody>
          </table>
          <b>2. {t("Façade defects (walls only)")}</b>
          <p style={{ margin: "2px 0 6px" }}>{t("Cracks or other damage found on the façade photos make the walls 'renovation needed'. Damage that only the AI saw counts as 'worth considering' — check it on site.")}</p>
          <b>3. {t("Energy: U-value against the Swedish building regulations")}</b>
          <p style={{ margin: "2px 0 2px" }}>{t("The U-value says how easily heat passes through a part (lower is better). It is compared with the renovation requirement in the Swedish building regulations:")}{" "}
            {(["Walls", "Roof", "Floor", "Windows"] as const).map((c) => `${t(c)} ${BBR_RENOVATION_U[c]}`).join(" · ")} W/m²K.</p>
          <ul style={{ margin: "2px 0 6px 18px", padding: 0 }}>
            <li>{t("Twice the requirement or more → worth considering (a large energy saving is possible).")}</li>
            <li>{t("1.3 to 2 times the requirement → worth considering (some saving possible).")}</li>
            <li>{t("Below that → OK.")}</li>
          </ul>
          <p style={{ margin: "2px 0 6px" }}>{t("Only real U-values count — from the energy certificate or a renovation you recorded with its U-value — never national default values. A poor U-value alone never makes a part 'needed': it is a chance to save energy, not damage.")}</p>
          <b>{t("What the verdict is used for")}</b>
          <ul style={{ margin: "2px 0 6px 18px", padding: 0 }}>
            <li>{t("Measures step: each building starts with the cheapest package (life-cycle cost over the study period) that meets the climate goal (every building stays on district heating). If no package reaches the goal, parts marked 'needed' or 'worth considering' get the cheapest branch that meets the building regulations. You, the designer or the optimiser can change any of them.")}</li>
            <li>{t("Staged plan: 'needed' parts are done first when 'Parts past their service life first' is ticked.")}</li>
            <li>{t("The building ranking (which buildings first) is separate: it uses energy need, façade condition and building characteristics with your weights.")}</li>
          </ul>
          <div className="hint small">
            <b>{t("Good to know")}:</b>{" "}
            {t("Without recorded renovations, most older buildings flag almost every part, because age alone puts them past their service life. Recording past renovations (with year and, if known, U-value) and inspecting façades is what separates one building from another. Every building stays on district heating; renewing an old substation is not yet priced.")}
          </div>
        </div>
      </div>
    </div>
  );
}

/** What the W / Wi / R / F / H chips and their colours mean (Ranking and Measures). */
function PartsLegend() {
  const [, t] = useLang();
  const [info, setInfo] = useState(false);
  const chip = (txt: string, level: RecLevel) => <span className="part-chip" style={LEVEL_STYLE[level]}>{txt}</span>;
  return (
    <div className="hint small row" style={{ flexWrap: "wrap", gap: 10 }}>
      <button className="btn mini" style={{ padding: "0 6px" }} onClick={() => setInfo(true)} title={t("How the parts are judged")}>ⓘ {t("How are parts judged?")}</button>
      {info && <PartsLogicDialog onClose={() => setInfo(false)} />}
      <span><b>{t("Parts")}:</b> {chip("W", "consider")} {t("walls")} {chip("Wi", "consider")} {t("windows")} {chip("R", "consider")} {t("roof")} {chip("F", "consider")} {t("floor")}</span>
      <span><b>{t("Verdict")}:</b> {chip(t("renovation needed"), "needed")} {chip(t("worth considering"), "consider")} {chip(t("OK"), "ok")} {chip(t("no data"), "unknown")}</span>
      <span className="muted">{t("Judged on age against typical service lives (IVL Swedish Environmental Research Institute), façade defects and U-value against the Swedish building regulations. Hover a chip for the reasons.")}</span>
    </div>
  );
}

function RankRow({ i, p, r, flagged, rec, bar, onFlag, onHistory, onFacade }: {
  i: number; p: PriorityResult; r: Row; flagged: boolean;
  rec: Record<string, { level: RecLevel; reasons: string[] }> | undefined;
  bar: (v: number, color: string, w?: number) => ReactElement;
  onFlag?: () => void; onHistory: () => void; onFacade: () => void;
}) {
  const [, t] = useLang();
  const sc = (k: CriterionKey) => p.scores[k].available
    ? <span title={p.scores[k].note} style={{ whiteSpace: "nowrap" }}>{bar(p.scores[k].value, CRITERION_COLORS[k], 34)} <span className="small">{Math.round(p.scores[k].value)}</span></span>
    : <span className="muted" title={p.scores[k].note}>—</span>;
  return (
    <tr className={flagged ? "flagged" : undefined}>
      <td className="num">{i + 1}</td>
      <td><input type="checkbox" checked={flagged} disabled={!onFlag} onChange={onFlag} /></td>
      <td title={`${buildingUse(r.b.use)} · ${r.b.year ?? "?"}`}>{r.b.addr}</td>
      <td style={{ whiteSpace: "nowrap" }}>{bar(p.P, "var(--brand)", 70)} <b>{Math.round(p.P)}</b></td>
      <td>{sc("E")}</td>
      <td className="link-cell" onClick={onFacade}>{sc("F")}</td>
      <td>{sc("C")}</td>
      <td className="num" title={t("How much of the score rests on real data rather than defaults")}>{Math.round(p.confidence * 100)} %</td>
      <td style={{ whiteSpace: "nowrap" }} className="link-cell" onClick={onHistory} title={t("Click to record past renovations")}>
        {ASSESSED_COMPONENTS.map((c) => {
          const v = rec?.[c];
          return <span key={c} className="part-chip" style={LEVEL_STYLE[v?.level ?? "unknown"]}
            title={`${t(c)}: ${t(v?.level ?? "unknown")}\n${(v?.reasons ?? []).join("\n")}`}>{COMP_SHORT[c]}</span>;
        })}
      </td>
      <td className="small" style={{ whiteSpace: "normal", minWidth: 280 }}>{p.drivers.join(" · ")}</td>
    </tr>
  );
}

/* ── staged plan: Windows-style timeline (2026-12-15, user: "like the Microsoft Windows timeline, but one
   colour"). Dark year bar, a label box per building, alternating bands, a diamond per year with work. ── */
type TimelineRow = {
  id: string; name: string; suggested: boolean; cost: number; end: number; pet0: number;
  /** per plan year: the measures, cut from today after it, this year's improvement (points), investment, primary energy saved */
  years: { items: StageItem[]; cut: number; gain: number; cost: number; savedPet: number }[];
};
function TimelineChart({ startYear, years, goalPct, rows, fmtN, sekShort, fixed, onMove }: {
  startYear: number; years: number; goalPct: number; rows: TimelineRow[];
  fmtN: (v: number, d?: number) => string; sekShort: (v: number) => string;
  fixed: Record<string, number>; onMove?: (itemId: string, planYear: number) => void;   // none = read-only (a scenario's timeline)
}) {
  const [, t] = useLang();
  // drag a part within its own row (building) to another year
  const [drag, setDrag] = useState<{ id: string; building: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // grey like the rest of the page (2026-12-15, user: "no colours"): raised grey bars, white/light-grey bands, black marks
  const INK = "#000", SOFT = "#404040", BAND = ["#ffffff", "#ececec"];
  const bar: CSSProperties = { background: "var(--face)", color: INK, boxShadow: "var(--raised)", padding: "3px 6px" };
  const cols = `200px repeat(${years}, minmax(150px, 1fr)) 84px`;
  const partName = (p: string) => t(p === "Floor" ? "Ground floor" : p === "PV" ? "Solar panels" : p);
  const cell: CSSProperties = { borderLeft: "1px dotted #a0a0a0", position: "relative", padding: "5px 6px" };
  return (
    <div className="sunken-panel" style={{ padding: 0, maxHeight: 360, overflow: "auto", background: "#fff" }}>
      <div style={{ display: "grid", gridTemplateColumns: cols, minWidth: 200 + years * 150 + 84 }}>
        {/* year bar */}
        <div style={{ ...bar, fontWeight: "bold", position: "sticky", top: 0, zIndex: 1 }}>{t("Building")}</div>
        {Array.from({ length: years }, (_, y) => (
          <div key={y} style={{ ...bar, fontWeight: "bold", position: "sticky", top: 0, zIndex: 1 }}>{startYear + y}</div>
        ))}
        <div style={{ ...bar, textAlign: "right", position: "sticky", top: 0, zIndex: 1 }}
          title={t("Primary energy cut from today once every scheduled measure is done; green = at least {c} %, Gothenburg's goal", { c: goalPct })}>{t("By {y}", { y: startYear + years })}</div>
        {rows.map((r, ri) => {
          const band = BAND[ri % 2];
          return (
            <Fragment key={r.id}>
              <div style={{ background: band, padding: 3 }}>
                <div style={{ ...bar, height: "100%", boxSizing: "border-box" }}>
                  <div style={{ fontWeight: "bold" }}>{r.name}</div>
                  <div className="small" style={{ color: SOFT }}>{sekShort(r.cost)}{r.suggested && <span title={t("No measures saved for this building yet: staged with the cheapest package that meets the climate goal. Save measures in the Measures step to stage your own.")}> · {t("suggested")}</span>}</div>
                </div>
              </div>
              {r.years.map((yr, y) => {
                const urgent = yr.items.some((i) => i.urgent);
                const key = `${r.id}|${y}`;
                const canDrop = !!onMove && drag?.building === r.id;
                return (
                  <div key={y} style={{ ...cell, background: canDrop && over === key ? "#d4d4d4" : band, outline: canDrop ? "1px dashed #000" : undefined, outlineOffset: -2, minHeight: 34 }}
                    onDragOver={(e) => { if (canDrop) { e.preventDefault(); setOver(key); } }}
                    onDragLeave={() => setOver((o) => (o === key ? null : o))}
                    onDrop={(e) => { e.preventDefault(); if (drag && canDrop) onMove?.(drag.id, y); setDrag(null); setOver(null); }}>
                    {yr.items.length > 0 && (
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>
                        <span style={{ flex: "none", width: 9, height: 9, marginTop: 3, transform: "rotate(45deg)", border: `2px solid ${INK}`, background: urgent ? "#fff" : INK }} />
                        <div style={{ lineHeight: 1.25 }}>
                          <div style={{ color: INK }}>{yr.items.map((i, k) => (
                            <span key={i.id}>{k > 0 && " · "}<span draggable={!!onMove}
                              onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", i.id); setDrag({ id: i.id, building: r.id }); }}
                              onDragEnd={() => { setDrag(null); setOver(null); }}
                              title={`${i.label} · ${sekShort(i.cost)}${fixed[i.id] != null ? ` · ${t("placed by you")}` : ""}${onMove ? ` — ${t("drag to another year")}` : ""}`}
                              style={{ fontWeight: i.urgent ? "bold" : undefined, cursor: onMove ? "grab" : "default", borderBottom: fixed[i.id] != null ? `2px solid ${INK}` : "1px dotted #a0a0a0" }}>{partName(i.part)}</span></span>
                          ))}</div>
                          <div className="small" style={{ color: SOFT }}>{sekShort(yr.cost)} · {t("−{g} % this year", { g: fmtN(yr.gain) })} <span style={{ opacity: 0.8 }}>({t("−{c} % in total", { c: fmtN(yr.cut) })})</span></div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              <div style={{ ...cell, background: band, textAlign: "right", fontWeight: "bold", color: r.end >= goalPct - 1e-9 ? "var(--good)" : "#a00000" }}>−{fmtN(r.end)} %</div>
            </Fragment>
          );
        })}
        {/* totals per year, all buildings */}
        {(() => {
          const pet0 = rows.reduce((s, r) => s + r.pet0, 0);
          const tot: CSSProperties = { ...bar, padding: "4px 6px", position: "sticky", bottom: 0 };
          let cum = 0;
          return (
            <>
              <div style={{ ...tot, borderLeft: "none", fontWeight: "bold" }}>{t("All buildings")}<div className="small" style={{ fontWeight: "normal" }}>{sekShort(rows.reduce((s, r) => s + r.cost, 0))}</div></div>
              {Array.from({ length: years }, (_, y) => {
                const cost = rows.reduce((s, r) => s + r.years[y].cost, 0);
                const saved = rows.reduce((s, r) => s + r.years[y].savedPet, 0);
                cum += saved;
                return (
                  <div key={y} style={tot}>
                    <div style={{ fontWeight: "bold" }}>{sekShort(cost)}</div>
                    <div className="small">{t("−{g} % this year", { g: fmtN(pet0 > 0 ? (saved / pet0) * 100 : 0) })} ({t("−{c} % in total", { c: fmtN(pet0 > 0 ? (cum / pet0) * 100 : 0) })})</div>
                  </div>
                );
              })}
              <div style={{ ...tot, textAlign: "right", fontWeight: "bold" }}>−{fmtN(pet0 > 0 ? (cum / pet0) * 100 : 0)} %</div>
            </>
          );
        })()}
      </div>
    </div>
  );
}
