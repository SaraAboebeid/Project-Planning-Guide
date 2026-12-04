/* The renovation section's model (2026-12-04), shared by Steps 2-5: the project's included
   buildings as the engine's rows (engine/ = Poseidon's renovation wizard engine), their EPSM
   RC energy model (run in the background, cached on the server), the priority ranking and
   per-part verdicts, the building models for the life-cycle analysis, and the plan state the
   user sets (weights, flagged buildings, chosen measures, staged-plan settings) - kept in the
   project, so it is saved with it. */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useT } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { makeBuildingKeys } from "@planner/utils/retrofitPriority";
import { usePlanData } from "./planData";
import { rcCached, rcRun, type RcRes } from "./engine/rc";
import { bodyOf, type Row } from "./engine/row";
import { DEFAULT_WEIGHT_SETTINGS, rankRows, weightsFrom, type WeightSettings } from "./engine/ranking";
import { recommendComponents, type RecBuilding, type RecLevel } from "./engine/planner/renovationRecommendations";
import type { BuildingHistory, FacadeDefectSummary } from "./engine/planner/types";
import { buildingModel, type BuildingModel, type Prices, type StageSettings } from "./engine/analysis";
import { loadHvac, price as hvacPrice, useHvacVersion } from "./engine/hvacStore";
import { loadCatalogueState, useCatalogueVersion } from "./engine/catalogueStore";
import type { MeasureComponent } from "./engine/catalogue";

/* ── EPSM RC results: one store for every step, cached on the server ────────── */
type RcState = { res: Record<string, RcRes>; busy: { done: number; total: number } | null; error: string | null };
let rc: RcState = { res: {}, busy: null, error: null };
const listeners = new Set<() => void>();
const setRc = (p: Partial<RcState>) => { rc = { ...rc, ...p }; listeners.forEach((l) => l()); };
const asked = new Set<string>();   // body signatures already fetched or run this session
let queue: Promise<void> = Promise.resolve();

/** Make sure every row has an energy-model result: cached ones are read, the rest run (25 at a time). */
export function ensureRc(rows: Row[], force = false) {
  const bodies = rows.map(bodyOf).filter((b) => {
    const sig = JSON.stringify(b);
    if (!force && asked.has(sig)) return false;
    asked.add(sig);
    return true;
  });
  if (!bodies.length) return;
  queue = queue.then(async () => {
    try {
      const todo = force ? bodies : await rcCached(bodies).then((c) => {
        setRc({ res: { ...rc.res, ...c.results } });
        return bodies.filter((b) => c.missing.includes(b.id));
      });
      for (let i = 0; i < todo.length; i += 25) {
        setRc({ busy: { done: i, total: todo.length } });
        const part = await rcRun(todo.slice(i, i + 25), force);
        setRc({ res: { ...rc.res, ...part } });
      }
      setRc({ busy: null, error: null });
    } catch (e) {
      bodies.forEach((b) => asked.delete(JSON.stringify(b)));
      setRc({ busy: null, error: e instanceof Error ? e.message : String(e) });
    }
  });
}
export function useRc(): RcState {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => rc);
}

/* ── the plan the user sets (saved in the project) ─────────────────────────── */
export type ChoiceKey = MeasureComponent | "Heating";
export type Milestone = { id: string; year: number; kind: "building" | "portfolio"; value: number | null; enabled: boolean };
export type StageState = StageSettings & {
  urgentFirst: boolean; milestones: Milestone[]; done: Record<string, number>; scenario: string;
  /** Inflation (%/yr): added to the real cost growth when prices are escalated. */
  inflationPct: number;
  /** Yearly spending cap (SEK; null = only the period budget). */
  maxSpendPerYear: number | null;
};
export interface RenoPlan {
  weights?: WeightSettings;
  /** Buildings to plan measures for; absent = every building in the plan. */
  flagged?: string[];
  choices?: Record<string, Partial<Record<ChoiceKey, string>>>;
  stage?: Partial<StageState>;
  alpha?: number;
}
export const DEFAULT_MILESTONES: Milestone[] = [
  { id: "epbd2030", year: 2030, kind: "portfolio", value: 16, enabled: true },
  { id: "epbd2035", year: 2035, kind: "portfolio", value: 20, enabled: true },
  { id: "gbg2030", year: 2030, kind: "building", value: 84, enabled: false },
  { id: "zeb2050", year: 2050, kind: "building", value: null, enabled: false },
];
export const DEFAULT_STAGE: StageState = {
  startYear: new Date().getFullYear() + 1, years: 10, budget: 60_000_000, carbonPriceSekT: 0, costGrowthPct: 0, inflationPct: 2,
  maxBuildingsPerYear: 4, maxSpendPerYear: null, urgentFirst: true, milestones: DEFAULT_MILESTONES, done: {}, scenario: "base",
};

let loadedShared = false;
export function useRenovation() {
  const t = useT();
  // Shared assumptions: energy prices / heating systems and catalogue edits (backend, once).
  useEffect(() => { if (!loadedShared) { loadedShared = true; void loadHvac(); void loadCatalogueState(); } }, []);
  const hvacVer = useHvacVersion();
  const catVer = useCatalogueVersion();
  const prices: Prices = useMemo(() => ({ district_heating: hvacPrice("district_heating"), electricity: hvacPrice("electricity"), biomass: hvacPrice("biomass") }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hvacVer]);
  const pd = usePlanData();
  const history = (useWizardStore((s) => s.project.buildingHistory) ?? {}) as Record<string, BuildingHistory>;
  const facade = (useWizardStore((s) => s.project.facadeDefects) ?? {}) as Record<string, FacadeDefectSummary>;
  const plan = (useWizardStore((s) => s.project.renovationPlan) ?? {}) as RenoPlan;
  const setProject = useWizardStore((s) => s.setProject);
  const setPlan = (p: Partial<RenoPlan>) => setProject({ renovationPlan: { ...((useWizardStore.getState().project.renovationPlan ?? {}) as RenoPlan), ...p } });
  const { res, busy, error } = useRc();

  /** Engine rows: the included buildings, keyed like the planner (history, facade, RC cache). */
  const base = useMemo(() => {
    if (!pd.rows) return [] as Omit<Row, "rc" | "history" | "facade">[];
    return pd.buildings.filter((b) => pd.included.has(b.id)).map((b) => {
      const r = pd.rows![b.id];
      const id = r ? makeBuildingKeys([r])[0]! : b.id;
      return {
        id, planId: b.id, lat: b.centroid[1], lon: b.centroid[0], ids: [id],
        b: { addr: pd.isPilot ? b.name : (r?.address ?? b.name), addrs: r?.all_addresses ?? b.planner?.all_addresses ?? null,
          year: r?.year_built ?? b.planner?.year ?? null, eclass: r?.epc_class ?? b.planner?.energy_class ?? null,
          atemp: r?.atemp ?? b.planner?.heated_m2 ?? null, energy: r?.energy_kwh_m2 ?? b.planner?.energy_kwh_m2 ?? null },
        v: { floors: r?.floors ?? b.model?.floors ?? null, height_m: b.model?.height_m ?? r?.height_m ?? null, footprint_m2: r?.footprint_m2 ?? b.footprint_m2 ?? null },
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pd.rows, pd.buildings, pd.area.included]);
  const rows: Row[] = useMemo(() => base.map((r) => ({ ...r, rc: res[r.id] ?? null, history: history[r.id], facade: facade[r.id] })), [base, res, history, facade]);
  // The energy model for every building (recorded renovations' U-values go in; a new one re-runs).
  const bodiesSig = JSON.stringify(rows.map(bodyOf));
  useEffect(() => { if (rows.length) ensureRc(rows); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [bodiesSig]);

  const weightSettings = plan.weights ?? DEFAULT_WEIGHT_SETTINGS;
  const { weights, ahp } = useMemo(() => weightsFrom(weightSettings), [weightSettings]);

  const { ranked, recs } = useMemo(() => {
    const ranked = rankRows(rows.filter((r) => r.rc && !r.rc.error), weights, ` ${t("space heating (energy model)")}`);
    const recB: RecBuilding[] = rows.map((r) => {
      const real = (part: "wall" | "roof" | "win" | "floor") => {
        const s = r.rc?.u_source?.[part];
        return s && s !== "default" ? r.rc?.u_used?.[part] ?? null : null;
      };
      return { key: r.id, label: r.b.addr ?? r.id, yearBuilt: r.b.year ?? null, floors: Number(r.v.floors) || null,
        heightM: Number(r.v.height_m) || null, u: { Walls: real("wall"), Windows: real("win"), Roof: real("roof"), Floor: real("floor") } };
    });
    const comps = recommendComponents(recB, facade, history, { useBbrTargets: true });
    const recs = new Map<string, Record<string, { level: RecLevel; reasons: string[] }>>();
    for (const c of comps) for (const b of c.buildings) {
      const m = recs.get(b.key) ?? {};
      m[c.component] = { level: b.level, reasons: b.reasons.map((x) => t(x.msg, x.params)) };
      recs.set(b.key, m);
    }
    return { ranked, recs };
  }, [rows, weights, facade, history, t]);

  const models = useMemo(() => {
    const m = new Map<string, BuildingModel>();
    for (const r of rows) { const bm = buildingModel(r.id, r.b.addr ?? r.id, r.rc); if (bm) m.set(r.id, bm); }
    return m;
  }, [rows]);

  const flagged = useMemo(() => new Set(plan.flagged ?? rows.map((r) => r.id)), [plan.flagged, rows]);
  const stage: StageState = useMemo(() => {
    const s = plan.stage ?? {};
    const ms = DEFAULT_MILESTONES.map((d) => ({ ...d, ...(s.milestones ?? []).find((m) => m.id === d.id) }));
    return { ...DEFAULT_STAGE, ...s, milestones: ms, done: s.done ?? {} };
  }, [plan.stage]);

  return {
    ...pd, rows, rcBusy: busy, rcError: error, rowsLoading: !pd.rows,
    plan, setPlan, prices, hvacVer, catVer, weightSettings, weights, ahp, ranked, recs, models, flagged, stage,
    rerunRc: () => ensureRc(rows, true),
  };
}

/** Number formatting used across the steps. */
export const fmtN = (v: number, d = 0) => new Intl.NumberFormat("sv-SE", { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
export const sekShort = (v: number) => (Math.abs(v) >= 1e6 ? `${fmtN(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${fmtN(v / 1e3)} kSEK` : `${fmtN(v)} SEK`);
