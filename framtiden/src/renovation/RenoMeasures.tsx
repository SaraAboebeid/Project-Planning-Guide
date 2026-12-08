/* Renovation Step 4 - measures, targets and the 10-year staged plan (2026-12-04).
   Poseidon's renovation wizard engine (engine/analysis.ts, the main planner's methods) in
   the Framtiden look, for the buildings flagged in Step 2:
     Measures        a Wikells Sektionsdata measure per part + a heating system, chosen by
                     hand or by the optimiser (Pareto front over life-cycle cost, life-cycle
                     carbon and energy; pick lowest cost / lowest carbon / cheapest that
                     reaches the climate goal); EPSM RC recalculates the heat after renovation.
     Targets         the EU directive (EPBD 2024/1275) steps and Gothenburg's 84 kWh/m² goal;
                     which strategy holds up if energy prices change (minimax regret).
     Staged plan     the measures timed over 10 years within the budget (period + yearly cap,
                     with inflation), the capacity per year and the milestones - a MILP
                     solved on the server for each energy-price future.
     Catalogue       energy prices, heating systems and the measure catalogue. */
import { useEffect, useMemo, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Loader2, Wand2, ChevronsRight, RotateCcw } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Notice, Pill, NumField, th, td, tdNum } from "../newdev/shared";
import {
  ASSUMPTIONS, BASE_SYSTEM, CARBON, HEATING_SYSTEMS, PRICE_SCENARIOS, annuityFactor, baselineEval, climateCheck, evaluate,
  measureOptions, optimise, pickFromFront, regretMatrix, scaled, stageItems, stageTimeline, stageValue,
  type Envelope, type OptPoint, type OptRule, type Package, type Prices, type StageBuilding, type StageItem,
} from "./engine/analysis";
import { CATALOGUE, MEASURE_BY_CODE, MEASURE_COMPONENTS, U_FIELD, recommendedMeasure, type Measure, type MeasureComponent } from "./engine/catalogue";
import { BBR_RENOVATION_U } from "./engine/planner/serviceLifeSE";
import { defaultPrice, price as hvacPrice, setCarrier } from "./engine/hvacStore";
import { rcRun, type RcBody, type RcRes } from "./engine/rc";
import { bodyOf, type Row } from "./engine/row";
import { fmtN, sekShort, useRenovation, type ChoiceKey, type Milestone, type StageState } from "./model";

type Tab = "measures" | "targets" | "staged" | "catalogue";
const PART_LABEL: Record<MeasureComponent, string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Floor" };
export const MILESTONE_INFO: Record<string, { label: string; source: string }> = {
  epbd2030: { label: "EU 2030: average primary energy of the plan's buildings −{v} % vs today", source: "EU Energy Performance of Buildings Directive (2024/1275), Article 9: residential stock average primary energy −16 % by 2030 vs 2020 (today's level stands in for 2020)" },
  epbd2035: { label: "EU 2035: average primary energy −{v} % vs today", source: "EU Energy Performance of Buildings Directive (2024/1275), Article 9: −20 to 22 % by 2035 vs 2020" },
  gbg2030: { label: "Gothenburg 2030: every building's primary energy ≤ {v} kWh/m²", source: "Göteborgs Stad miljö- och klimatprogram 2021–2030: the city's housing companies translate the −30 % goal into 84 kWh/m² primary energy for homes" },
  zeb2050: { label: "2050: every building's primary energy ≤ {v} kWh/m²", source: "EU directive: a zero-emission building stock by 2050; Sweden has not set the threshold yet - enter your own level" },
};

/* ── one part's measure select: suggested / best value / dearer / misses BBR / no better ── */
export function MeasureSelect({ c, u0, value, onChange }: { c: MeasureComponent; u0: number | null; value: string; onChange: (code: string) => void }) {
  const t = useT();
  const g = measureOptions(c, u0, recommendedMeasure(c)?.code);
  const opt = (m: Measure, prefix = "", disabled = false) =>
    <option key={m.code} value={m.code} disabled={disabled}>{`${prefix}U ${m.u} · ${fmtN(m.costPerM2)} kr/m² · ${m.label}`}</option>;
  const target = BBR_RENOVATION_U[c];
  const cur = value ? MEASURE_BY_CODE.get(value) : undefined;
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} title={cur ? `U ${cur.u} · ${fmtN(cur.costPerM2)} kr/m² · ${cur.label}` : t("no measure")}
      style={{ width: 150, fontSize: 12, padding: "3px 4px", border: "1px solid var(--line-strong)", background: value ? "var(--accent-soft)" : "#fff" }}>
      <option value="">{t("no measure")}</option>
      {g.suggested && <optgroup label={t("★ Suggested: cheapest that meets Boverket's renovation requirement (U ≤ {u})", { u: target })}>{opt(g.suggested, "★ ")}</optgroup>}
      {g.recommended.length > 0 && <optgroup label={t("Recommended: meets the requirement, best value for its U")}>{g.recommended.map((m) => opt(m))}</optgroup>}
      {g.other.length > 0 && <optgroup label={t("Meets the requirement, but a cheaper option is as good")}>{g.other.map((m) => opt(m))}</optgroup>}
      {g.weak.length > 0 && <optgroup label={t("Not recommended: misses the requirement (U ≤ {u})", { u: target })}>{g.weak.map((m) => opt(m))}</optgroup>}
      {g.worse.length > 0 && <optgroup label={t("Not selectable: no better than today's U ({u})", { u: u0 ?? "?" })}>{g.worse.map((m) => opt(m, "", true))}</optgroup>}
      {cur && ![g.suggested, ...g.recommended, ...g.other, ...g.weak, ...g.worse].includes(cur) && opt(cur)}
    </select>
  );
}

const Kpi = ({ k, v, sub }: { k: string; v: string; sub?: string }) => (
  <div className="ft-card" style={{ padding: "12px 14px" }}>
    <div style={{ fontSize: 12, color: "var(--muted)" }}>{k}</div>
    <div style={{ fontSize: 20, fontWeight: 600, marginTop: 2 }}>{v}</div>
    {sub && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{sub}</div>}
  </div>
);

export function useMeasures(m: ReturnType<typeof useRenovation>, active: boolean) {
  const t = useT();
  const { ranked, recs, models, flagged, plan, setPlan, prices, catVer, stage } = m;
  const choices = plan.choices ?? {};
  const measureRows: Row[] = useMemo(() => ranked.filter(({ r }) => flagged.has(r.id)).map(({ r }) => r), [ranked, flagged]);

  const suggested = (rowId: string, c: ChoiceKey): string => {
    if (c === "Heating") return BASE_SYSTEM;
    const level = recs.get(rowId)?.[c]?.level;
    return level === "needed" || level === "consider" ? recommendedMeasure(c)?.code ?? "" : "";
  };
  const chosen = (rowId: string, c: ChoiceKey): string => choices[rowId]?.[c] ?? suggested(rowId, c);
  const setChoice = (rowId: string, c: ChoiceKey, code: string) => setPlan({ choices: { ...choices, [rowId]: { ...(choices[rowId] ?? {}), [c]: code } } });
  const applyPackages = (byRow: Record<string, Package>) => {
    const next = { ...choices };
    for (const [rowId, p] of Object.entries(byRow))
      next[rowId] = { ...Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, p.envelope[c] ?? ""])), Heating: p.heating };
    setPlan({ choices: next });
  };
  const packageOf = (rowId: string): Package => ({
    envelope: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, chosen(rowId, c)]).filter(([, v]) => v)) as Envelope,
    heating: chosen(rowId, "Heating") || BASE_SYSTEM,
    // heat-recovery ventilation chosen in Step 3 (2026-12-07)
    ...(plan.ventilation?.[rowId] === "FTX" ? { ventilation: "FTX" as const } : {}),
  });

  /* optimiser fronts, per building (computed on demand) */
  const [fronts, setFronts] = useState<Record<string, OptPoint[]>>({});
  const [optBusy, setOptBusy] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => { setFronts({}); }, [catVer, prices]);
  async function ensureFronts(ids: string[]): Promise<Record<string, OptPoint[]>> {
    const out = { ...fronts };
    const todo = ids.filter((id) => !out[id] && models.has(id));
    if (!todo.length) return fronts;
    for (let i = 0; i < todo.length; i++) {
      setOptBusy({ done: i, total: todo.length });
      await new Promise((res) => setTimeout(res, 0));
      out[todo[i]!] = optimise(models.get(todo[i]!)!, prices);
    }
    setOptBusy(null); setFronts(out);
    return out;
  }
  async function runOptimiser(rule: OptRule): Promise<string[]> {
    const ids = measureRows.map((r) => r.id);
    const fr = await ensureFronts(ids);
    const byRow: Record<string, Package> = {}; const none: string[] = [];
    for (const id of ids) { const p = fr[id] ? pickFromFront(fr[id]!, rule) : null; if (p) byRow[id] = p.pkg; else none.push(measureRows.find((r) => r.id === id)?.b.addr ?? id); }
    applyPackages(byRow);
    return none;
  }

  /* EPSM RC after the measures (debounced, cached on the server) */
  const [after, setAfter] = useState<Record<string, RcRes>>({});
  const [rcBusy, setRcBusy] = useState(false);
  const runKey = JSON.stringify([catVer, measureRows.map((r) => [r.id, MEASURE_COMPONENTS.map((c) => chosen(r.id, c))])]);
  useEffect(() => {
    if (!active) return;
    const bodies: RcBody[] = [];
    for (const r of measureRows) {
      const u: Record<string, number | string> = {};
      for (const c of MEASURE_COMPONENTS) { const ms = MEASURE_BY_CODE.get(chosen(r.id, c)); if (ms) u[U_FIELD[c]] = ms.u; }
      if (plan.ventilation?.[r.id] === "FTX") u.ventilation = "FTX";
      if (!Object.keys(u).length) continue;
      const b = bodyOf(r);
      bodies.push({ ...b, edits: { ...b.edits, ...u } });
    }
    if (!bodies.length) { setAfter({}); return; }
    let live = true;
    const h = setTimeout(async () => {
      setRcBusy(true);
      const res: Record<string, RcRes> = {};
      for (let i = 0; i < bodies.length; i += 25) { try { Object.assign(res, await rcRun(bodies.slice(i, i + 25))); } catch { /* shown as an estimate */ } }
      if (live) { setAfter(res); setRcBusy(false); }
    }, 600);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, active]);

  const table = useMemo(() => measureRows.map((r) => {
    const bm = models.get(r.id);
    const pkg = packageOf(r.id);
    const parts = MEASURE_COMPONENTS.flatMap((c) => {
      const ms = MEASURE_BY_CODE.get(chosen(r.id, c));
      return ms && bm ? [{ component: c as string, measure: `${ms.code} ${ms.label}`, uBefore: bm.u0[c], uAfter: ms.u as number | null, areaM2: Math.round(bm.partArea[c]), cost: bm.partArea[c] * ms.costPerM2 }] : [];
    });
    const before = r.rc?.heating_kwh ?? 0;
    const res = parts.length ? after[r.id] : null;
    const afterKwh = parts.length ? (res && !res.error ? res.heating_kwh ?? null : null) : before;
    const ev = bm ? evaluate(bm, pkg, prices, afterKwh) : null;
    const base = bm ? baselineEval(bm, prices) : null;
    const climate = bm && ev ? climateCheck(bm, ev) : null;
    const sys = HEATING_SYSTEMS.find((s) => s.id === pkg.heating);
    if (ev && sys && sys.id !== BASE_SYSTEM) parts.push({ component: "Heating system", measure: sys.name, uBefore: null, uAfter: null, areaM2: 0, cost: ev.investHeating });
    if (ev && ev.investVent > 0) parts.push({ component: "Ventilation", measure: "Balanced ventilation with heat recovery (FTX) - provisional cost", uBefore: null, uAfter: null, areaM2: Math.round(bm!.areaM2), cost: ev.investVent });
    const cost = parts.reduce((s, p) => s + p.cost, 0);
    const annual = ev && base ? base.opCostYr - ev.opCostYr : 0;
    return { r, bm, parts, cost, before, after: afterKwh, estimate: parts.length > 0 && afterKwh == null, payback: annual > 0 && cost > 0 ? cost / annual : null, annual, ev, base, climate, pkg };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [measureRows, after, prices, runKey, choices, models]);

  const totals = useMemo(() => ({
    cost: table.reduce((s, x) => s + x.cost, 0),
    heatBeforeMWh: table.reduce((s, x) => s + x.before / 1000, 0),
    heatAfterMWh: table.reduce((s, x) => s + (x.ev ? x.ev.heatKwh : x.before) / 1000, 0),
    annual: table.reduce((s, x) => s + x.annual, 0),
    embodiedT: table.reduce((s, x) => s + (x.ev?.embodiedKg ?? 0) / 1000, 0),
    lccSaving: table.reduce((s, x) => s + (x.base && x.ev ? x.base.lcc - x.ev.lcc : 0), 0),
    co2BeforeT: table.reduce((s, x) => s + (x.base?.opCarbonYr ?? 0) / 1000, 0),
    co2AfterT: table.reduce((s, x) => s + (x.ev?.opCarbonYr ?? 0) / 1000, 0),
    petBefore: (() => { const a = table.reduce((s, x) => s + (x.bm?.areaM2 ?? 0), 0); return a ? table.reduce((s, x) => s + (x.base?.petKwhM2 ?? 0) * (x.bm?.areaM2 ?? 0), 0) / a : null; })(),
    petAfter: (() => { const a = table.reduce((s, x) => s + (x.bm?.areaM2 ?? 0), 0); return a ? table.reduce((s, x) => s + (x.ev?.petKwhM2 ?? 0) * (x.bm?.areaM2 ?? 0), 0) / a : null; })(),
    meet: table.filter((x) => x.climate?.meetsPet).length,
  }), [table]);

  /* strategies under price futures (minimax regret) */
  const alpha = plan.alpha ?? 0.5;
  const strategies = useMemo(() => {
    const ids = measureRows.map((r) => r.id).filter((id) => models.has(id));
    const from = (f: (id: string) => Package | null) => { const out: Record<string, Package> = {}; for (const id of ids) { const p = f(id); if (!p) return null; out[id] = p; } return out; };
    const front = (rule: OptRule) => from((id) => (fronts[id] ? pickFromFront(fronts[id]!, rule)?.pkg ?? null : null));
    return [
      { id: "none", label: "Do nothing (reference)", byRow: from(() => ({ envelope: {}, heating: BASE_SYSTEM })), isBaseline: true },
      { id: "yours", label: "Your plan (Measures)", byRow: from(packageOf) },
      { id: "suggested", label: "Catalogue suggestion (meets Boverket's renovation requirement), keep district heating", byRow: from((id) => ({
        envelope: Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, suggested(id, c)]).filter(([, v]) => v)) as Envelope, heating: BASE_SYSTEM })) },
      { id: "hp", label: "Ground-source heat pump only, no envelope work", byRow: from(() => ({ envelope: {}, heating: "gshp" })) },
      { id: "lcc", label: "Optimiser: lowest life-cycle cost", byRow: front("lcc") },
      { id: "carbon", label: "Optimiser: lowest life-cycle carbon", byRow: front("carbon") },
      { id: "goal", label: "Optimiser: cheapest that meets 84 kWh/m²", byRow: front("goal") },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureRows, models, fronts, choices, recs, catVer]);
  const decision = useMemo(() => {
    const af = annuityFactor();
    const valid = strategies.filter((s) => s.byRow && Object.keys(s.byRow).length);
    if (valid.length < 2) return null;
    const rows = valid.map((s) => {
      let invest = 0, life = 0, carbon = 0, meet = 0;
      const benefits = PRICE_SCENARIOS.map(() => 0);
      for (const [id, pkg] of Object.entries(s.byRow!)) {
        const bm = models.get(id)!;
        const e0 = evaluate(bm, pkg, prices);
        invest += e0.invest; life += e0.invest + e0.replacementsPV + e0.omYr * af; carbon += e0.lifeCarbonKg;
        if (climateCheck(bm, e0).meetsPet) meet++;
        PRICE_SCENARIOS.forEach((sc, k) => { const p = scaled(prices, sc.mult); benefits[k]! += (baselineEval(bm, p).opCostYr - evaluate(bm, pkg, p).opCostYr) * af; });
      }
      return { id: s.id, label: s.label, isBaseline: s.isBaseline, invest, carbonT: carbon / 1000, meet, n: Object.keys(s.byRow!).length, benefits: benefits.map((b) => b - life) };
    });
    const rm = regretMatrix(rows, alpha);
    return { rows: rows.map((r) => ({ ...r, ...rm.rows.find((x) => x.id === r.id)! })), picks: rm.picks };
  }, [strategies, models, prices, alpha]);

  /* staged plan */
  const g = (1 + stage.costGrowthPct / 100) * (1 + stage.inflationPct / 100);
  const nominal = { ...stage, costGrowthPct: (g - 1) * 100 };
  const buildStages = (p: Prices) => table.flatMap((x) => {
    const bm = models.get(x.r.id);
    if (!bm) return [];
    const rec = recs.get(x.r.id) ?? {};
    const urgent = new Set(Object.entries(rec).filter(([, v]) => v.level === "needed").map(([k]) => k));
    const sb = stageItems(bm, x.pkg, p, x.after, urgent);
    return sb.items.length ? [sb] : [];
  });
  const scenarioStages = useMemo(() => Object.fromEntries(PRICE_SCENARIOS.map((sc) => [sc.key, buildStages(scaled(prices, sc.mult))])) as Record<string, StageBuilding[]>,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [table, models, prices, recs]);
  const stageBuildings = scenarioStages.base ?? [];
  const isDone = (id: string) => stage.done[id] != null;
  const milestonePlan = useMemo(() => {
    const rows: { id: string; by: number; need: number; coeffs: [string, number][] }[] = [];
    const info: { m: Milestone; by: number; unreachable: string[] }[] = [];
    for (const ms of stage.milestones) {
      if (!ms.enabled || ms.value == null || ms.year < stage.startYear) continue;
      const by = Math.min(stage.years, ms.year - stage.startYear + 1);
      const unreachable: string[] = [];
      if (ms.kind === "building") {
        for (const b of stageBuildings) {
          const total = (b.base.petKwhM2 - ms.value) * b.areaM2;
          if (total <= 0) continue;
          const doneSave = b.items.filter((i) => isDone(i.id)).reduce((s, i) => s + i.savePetKwh, 0);
          const open = b.items.filter((i) => !isDone(i.id));
          if (doneSave + open.reduce((s, i) => s + Math.max(0, i.savePetKwh), 0) < total - 1e-6) unreachable.push(b.address);
          rows.push({ id: `${ms.id}|${b.id}`, by, need: total - doneSave, coeffs: open.map((i) => [i.id, i.savePetKwh]) });
        }
      } else {
        const base = stageBuildings.reduce((s, b) => s + b.base.petKwhM2 * b.areaM2, 0);
        const total = (ms.value / 100) * base;
        const all = stageBuildings.flatMap((b) => b.items);
        const doneSave = all.filter((i) => isDone(i.id)).reduce((s, i) => s + i.savePetKwh, 0);
        if (all.reduce((s, i) => s + Math.max(0, i.savePetKwh), 0) < total - 1e-6) unreachable.push(t("the plan as a whole"));
        rows.push({ id: ms.id, by, need: total - doneSave, coeffs: all.filter((i) => !isDone(i.id)).map((i) => [i.id, i.savePetKwh]) });
      }
      info.push({ m: ms, by, unreachable });
    }
    return { rows, info };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.milestones, stage.startYear, stage.years, stage.done, stageBuildings]);

  type PlanResult = { schedule: Record<string, number | null>; status: string; covered: number; total: number; seconds: number; shortfall: Record<string, number> };
  const [plans, setPlans] = useState<Record<string, PlanResult>>({});
  const [planBusy, setPlanBusy] = useState(false);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const planKey = JSON.stringify([{ ...stage, scenario: undefined }, Object.entries(scenarioStages).map(([k, bs]) => [k, bs.map((b) => b.items.map((i) => [i.id, Math.round(i.cost), Math.round(i.saveSekYr)]))])]);
  useEffect(() => {
    if (!active || !stageBuildings.length || !(stage.years >= 1) || !(stage.budget >= 0)) return;
    let live = true;
    const h = setTimeout(async () => {
      setPlanBusy(true); setPlanErr(null);
      const after: [string, string][] = [];
      for (const b of stageBuildings) {
        const env = b.items.filter((i) => i.part !== "Heating");
        const heat = b.items.find((i) => i.part === "Heating");
        if (heat) for (const e of env) after.push([e.id, heat.id]);
        const wall = b.items.find((i) => i.part === "Walls"), win = b.items.find((i) => i.part === "Windows");
        if (wall && win) after.push([wall.id, win.id]);
      }
      const solveFor = async (key: string): Promise<[string, PlanResult]> => {
        const items = scenarioStages[key]!.flatMap((b) => b.items.filter((it) => !isDone(it.id)).map((it) => ({
          id: it.id, building: b.id, cost0: it.cost,
          costs: Array.from({ length: stage.years }, (_, y) => it.cost * Math.pow(g, y)),
          values: Array.from({ length: stage.years }, (_, y) => stageValue(it, y, stage) - (stage.urgentFirst && it.urgent ? 0.03 * it.cost * y : 0)),
        })));
        const open = after.filter(([a, b]) => !isDone(a) && !isDone(b));
        const r = await fetch("/api/renovation/staged-plan", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ years: stage.years, budget: stage.budget, items, after: open, max_buildings_per_year: stage.maxBuildingsPerYear || null,
            max_spend_per_year: stage.maxSpendPerYear || null, milestones: milestonePlan.rows }) });
        const j = await r.json();
        if (!r.ok) throw new Error(typeof j.detail === "string" ? j.detail : `HTTP ${r.status}`);
        return [key, j];
      };
      try { const res = await Promise.all(PRICE_SCENARIOS.map((sc) => solveFor(sc.key))); if (live) setPlans(Object.fromEntries(res)); }
      catch (e) { if (live) setPlanErr((e as Error).message); }
      finally { if (live) setPlanBusy(false); }
    }, 600);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey, active]);

  const plan2: PlanResult | null = plans[stage.scenario] ?? plans.base ?? null;
  const fullSchedule = useMemo(() => {
    if (!plan2) return null;
    const s: Record<string, number | null> = { ...plan2.schedule };
    for (const id of Object.keys(stage.done)) s[id] = -1;
    return s;
  }, [plan2, stage.done]);
  const timeline = useMemo(() => (fullSchedule ? stageTimeline(stageBuildings, fullSchedule, nominal) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fullSchedule, stageBuildings, stage]);
  const planCost = stageBuildings.reduce((s, b) => s + b.items.filter((i) => !isDone(i.id)).reduce((a, i) => a + i.cost, 0), 0);
  const unscheduled = plan2 ? stageBuildings.flatMap((b) => b.items.filter((i) => !isDone(i.id) && plan2.schedule[i.id] == null)) : [];
  const milestoneStatus = useMemo(() => {
    if (!fullSchedule) return [];
    return milestonePlan.info.map(({ m: ms, unreachable }) => {
      const doneBy = (i: StageItem) => { const y = fullSchedule[i.id]; return y != null && stage.startYear + y <= ms.year; };
      if (ms.kind === "building") {
        let ok = 0;
        for (const b of stageBuildings) { const pet = b.base.petKwhM2 * b.areaM2 - b.items.filter(doneBy).reduce((s, i) => s + i.savePetKwh, 0); if (pet / b.areaM2 <= (ms.value ?? 0) + 1e-9) ok++; }
        return { m: ms, unreachable, text: t("{ok} of {n} buildings meet it by {y}", { ok, n: stageBuildings.length, y: ms.year }), met: ok === stageBuildings.length };
      }
      const base = stageBuildings.reduce((s, b) => s + b.base.petKwhM2 * b.areaM2, 0);
      const saved = stageBuildings.flatMap((b) => b.items).filter(doneBy).reduce((s, i) => s + i.savePetKwh, 0);
      const pct = base ? (saved / base) * 100 : 0;
      return { m: ms, unreachable, text: t("−{p} % by {y} (goal −{g} %)", { p: Math.round(pct), y: ms.year, g: ms.value ?? 0 }), met: pct + 1e-9 >= (ms.value ?? 0) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullSchedule, milestonePlan, stageBuildings, stage.startYear]);
  const stageRegret = useMemo(() => {
    if (PRICE_SCENARIOS.some((sc) => !plans[sc.key])) return null;
    const valueIn = (sched: Record<string, number | null>, sk: string) => (scenarioStages[sk] ?? []).flatMap((b) => b.items).reduce((s, it) => {
      const y = sched[it.id]; return y == null || isDone(it.id) ? s : s + stageValue(it, y, stage);
    }, 0);
    const options = [
      { id: "none", label: "Nothing more done (reference)", isBaseline: true, benefits: PRICE_SCENARIOS.map(() => 0) },
      ...PRICE_SCENARIOS.map((p) => ({ id: p.key, label: p.label, benefits: PRICE_SCENARIOS.map((s) => valueIn(plans[p.key]!.schedule, s.key)) })),
    ];
    return regretMatrix(options, alpha);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plans, scenarioStages, stage, alpha]);
  const updateStage = (p: Partial<StageState>) => setPlan({ stage: { ...stage, ...p } });
  function advanceYear() {
    if (!plan2) return;
    const first = stageBuildings.flatMap((b) => b.items).filter((i) => !isDone(i.id) && plan2.schedule[i.id] === 0);
    const spent = first.reduce((s, i) => s + i.cost, 0);
    updateStage({ done: { ...stage.done, ...Object.fromEntries(first.map((i) => [i.id, stage.startYear])) },
      startYear: stage.startYear + 1, years: Math.max(1, stage.years - 1), budget: Math.max(0, stage.budget - spent) });
  }

  return { measureRows, chosen, setChoice, suggested, applyPackages, runOptimiser, optBusy, rcBusy, table, totals, decision, alpha, ensureFronts,
    stageBuildings, plan: plan2, plans, planBusy, planErr, timeline, planCost, unscheduled, milestoneStatus, stageRegret, updateStage, advanceYear, isDone };
}

/* ── the page ───────────────────────────────────────────────────────────────── */
export default function RenoMeasures() {
  const t = useT();
  const m = useRenovation();
  const [tab, setTab] = useState<Tab>("measures");
  const x = useMeasures(m, true);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (tab === "targets" || tab === "staged") void x.ensureFronts(x.measureRows.map((r) => r.id)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [tab, x.measureRows.length]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 4 })}</div>
        <h1 className="ft-h1">{t("Measures and the 10-year staged plan")}</h1>
        <p className="ft-lead">{t("What to do to each building and when. Pick a measure per part and a heating system - or let the optimiser find the lowest life-cycle cost, the lowest carbon or the cheapest that meets the climate goal - then spread the work over 10 years within the budget.")}</p>
      </header>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {([["measures", "Measures per building"], ["targets", "Targets and robustness"], ["staged", "10-year staged plan"], ["catalogue", "Catalogue and prices"]] as [Tab, string][]).map(([k, l]) => (
          <Pill key={k} active={tab === k} onClick={() => setTab(k)}>{t(l)}</Pill>
        ))}
      </div>
      {!x.measureRows.length && tab !== "catalogue" && <Notice tone="warn">{m.rowsLoading || m.rcBusy ? t("Loading the buildings and their energy model…") : t("No buildings to plan: tick buildings under \"Plan\" in Step 3's ranking.")}</Notice>}

      {tab === "measures" && x.measureRows.length > 0 && (<>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
          <Kpi k={t("Investment")} v={sekShort(x.totals.cost)} sub={t("{n} buildings", { n: x.measureRows.length })} />
          <Kpi k={t("Space heating")} v={`${fmtN(x.totals.heatBeforeMWh)} → ${fmtN(x.totals.heatAfterMWh)} MWh`} sub={x.totals.heatBeforeMWh ? `−${fmtN((1 - x.totals.heatAfterMWh / x.totals.heatBeforeMWh) * 100)} %` : undefined} />
          <Kpi k={t("Energy cost saved")} v={`${sekShort(x.totals.annual)}/yr`} sub={x.totals.annual > 0 ? t("simple payback {y} years", { y: fmtN(x.totals.cost / x.totals.annual) }) : undefined} />
          <Kpi k={t("Life-cycle cost saving (50 yr)")} v={sekShort(x.totals.lccSaving)} sub={t("negative = costs more than it saves")} />
          <Kpi k={t("Operational CO₂")} v={`${fmtN(x.totals.co2BeforeT, 1)} → ${fmtN(x.totals.co2AfterT, 1)} t/yr`} sub={t("embodied {e} t", { e: fmtN(x.totals.embodiedT, 1) })} />
          <Kpi k={t("Primary energy, average")} v={x.totals.petBefore != null ? `${fmtN(x.totals.petBefore)} → ${fmtN(x.totals.petAfter ?? 0)} kWh/m²` : "—"}
            sub={x.totals.petBefore ? t("−{p} % (EU 2030: −16 %)", { p: fmtN((1 - (x.totals.petAfter ?? 0) / x.totals.petBefore) * 100) }) : undefined} />
        </div>
        <Card>
          <SectionTitle right={
            <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              {x.optBusy && <span style={{ fontSize: 12.5, color: "var(--muted)" }}><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Optimising {d} of {n}…", { d: x.optBusy.done + 1, n: x.optBusy.total })}</span>}
              <span style={{ fontSize: 12.5, color: "var(--muted)" }}><Wand2 size={13} style={{ verticalAlign: "middle" }} /> {t("Optimiser, every building")}:</span>
              {([["lcc", "Lowest life-cycle cost"], ["carbon", "Lowest carbon"], ["goal", "Cheapest meeting 84 kWh/m²"]] as [OptRule, string][]).map(([rule, l]) => (
                <button key={rule} className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} disabled={!!x.optBusy}
                  onClick={async () => { const none = await x.runOptimiser(rule); setMsg(none.length ? t("No package reaches the goal for: {b} - left unchanged.", { b: none.join(", ") }) : null); }}>{t(l)}</button>
              ))}
              <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} onClick={() => m.setPlan({ choices: {} })} title={t("Back to the catalogue's suggestion for every building")}><RotateCcw size={12} /> {t("Suggestion")}</button>
            </span>}>
            {t("Measures per building")}
          </SectionTitle>
          {msg && <Notice tone="warn">{msg}</Notice>}
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>
                <th style={th}>{t("Building")}</th>
                {MEASURE_COMPONENTS.map((c) => <th key={c} style={th}>{t(PART_LABEL[c])}</th>)}
                <th style={th}>{t("Heating system")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Investment")}</th>
                <th style={{ ...th, textAlign: "right" }} title={t("Space heating before → after, kWh/m² (energy model)")}>{t("Heat, kWh/m²")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Saved, SEK/yr")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Payback, yr")}</th>
                <th style={{ ...th, textAlign: "right" }} title={t("Life-cycle cost saving over 50 years vs doing nothing (incl. replacements and upkeep, discounted 3 %)")}>{t("LCC saving")}</th>
                <th style={{ ...th, textAlign: "right" }} title={t("Primary energy number before → after")}>{t("Primary energy")}</th>
              </tr></thead>
              <tbody>
                {x.table.map((row) => {
                  const a = row.bm?.areaM2 ?? 1;
                  return (
                    <tr key={row.r.id} style={{ verticalAlign: "top" }}>
                      <td style={{ ...td, fontWeight: 600 }}>{row.r.b.addr}</td>
                      {MEASURE_COMPONENTS.map((c) => (
                        <td key={c} style={td}><MeasureSelect c={c} u0={row.bm?.u0[c] ?? null} value={x.chosen(row.r.id, c)} onChange={(code) => x.setChoice(row.r.id, c, code)} />
                          {row.bm && <div style={{ fontSize: 10.5, color: "var(--muted)" }}>U {row.bm.u0[c] ?? "?"} · {fmtN(row.bm.partArea[c])} m²</div>}</td>
                      ))}
                      <td style={td}>
                        <select value={x.chosen(row.r.id, "Heating") || BASE_SYSTEM} onChange={(e) => x.setChoice(row.r.id, "Heating", e.target.value)}
                          style={{ width: 150, fontSize: 12, padding: "3px 4px", border: "1px solid var(--line-strong)" }}>
                          {HEATING_SYSTEMS.map((s) => <option key={s.id} value={s.id}>{t(s.name)}</option>)}
                        </select>
                      </td>
                      <td style={tdNum}>{sekShort(row.cost)}</td>
                      <td style={tdNum}>{fmtN(row.before / a)} → {row.ev ? fmtN(row.ev.heatKwh / a) : "—"}{row.estimate && <span title={t("Estimate until the energy model has run")}> *</span>}</td>
                      <td style={tdNum}>{fmtN(row.annual)}</td>
                      <td style={tdNum}>{row.payback != null ? fmtN(row.payback) : "—"}</td>
                      <td style={{ ...tdNum, color: row.base && row.ev && row.base.lcc - row.ev.lcc < 0 ? "var(--bad)" : "var(--good)" }}>{row.base && row.ev ? sekShort(row.base.lcc - row.ev.lcc) : "—"}</td>
                      <td style={{ ...tdNum, color: row.climate?.meetsPet ? "var(--good)" : undefined }}>{row.climate ? `${fmtN(row.climate.petBase)} → ${fmtN(row.climate.pet)}` : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.6 }}>
            {x.rcBusy ? <><Loader2 size={11} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("The energy model is recalculating the buildings with these measures…")} </> : null}
            {t("Measures: Wikells Sektionsdata (new-build price of the complete part, per m², incl. overheads), costed on the envelope areas the energy model used; ★ = the cheapest that meets Boverket's renovation requirement (BBR 9:92). Heat after renovation from the energy model (EPSM); * = a degree-day estimate until it has run. Life-cycle cost and carbon over 50 years incl. replacements (IVL service lives), discounted 3 %.")}
          </p>
        </Card>
      </>)}

      {tab === "targets" && x.measureRows.length > 0 && <Targets m={m} x={x} />}
      {tab === "staged" && x.measureRows.length > 0 && <Staged m={m} x={x} />}
      {tab === "catalogue" && <Catalogue m={m} />}
    </div>
  );
}

function Targets({ m, x }: { m: ReturnType<typeof useRenovation>; x: ReturnType<typeof useMeasures> }) {
  const t = useT();
  const d = x.decision;
  const base = m.rows.map((r) => m.models.get(r.id)).filter(Boolean).map((bm) => ({ bm: bm!, b: baselineEval(bm!, m.prices) }));
  const a = base.reduce((s, z) => s + z.bm.areaM2, 0);
  const petToday = a ? base.reduce((s, z) => s + z.b.petKwhM2 * z.bm.areaM2, 0) / a : null;
  const petAfter = x.totals.petAfter;
  const cut = petToday && petAfter != null ? (1 - petAfter / (x.totals.petBefore ?? petToday)) * 100 : null;
  const pick = (id: string | null) => d?.rows.find((r) => r.id === id)?.label;
  return (<>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 12 }}>
      <Kpi k={t("Primary energy today (all buildings)")} v={petToday != null ? `${fmtN(petToday)} kWh/m²` : "—"} sub={t("{n} of {m} buildings at or below 84 kWh/m²", { n: base.filter((z) => z.b.petKwhM2 <= ASSUMPTIONS.petGoal.value).length, m: base.length })} />
      <Kpi k={t("With your measures")} v={petAfter != null ? `${fmtN(petAfter)} kWh/m²` : "—"} sub={cut != null ? t("−{p} % for the planned buildings", { p: fmtN(cut) }) : undefined} />
      <Kpi k={t("EU directive 2030 (−16 %)")} v={cut == null ? "—" : cut >= 16 ? t("Reached") : t("Not reached")} sub={t("residential stock average, vs 2020")} />
      <Kpi k={t("EU directive 2035 (−20 to 22 %)")} v={cut == null ? "—" : cut >= 20 ? t("Reached") : t("Not reached")} />
      <Kpi k={t("Gothenburg 2030 (≤ 84 kWh/m²)")} v={t("{n} of {m}", { n: x.totals.meet, m: x.table.length })} sub={t("planned buildings")} />
    </div>
    <Card>
      <SectionTitle>{t("Which strategy holds up if energy prices change?")}</SectionTitle>
      <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--ink-2)", lineHeight: 1.6 }}>
        {t("Each strategy's net benefit over 50 years (energy bills saved minus investment, replacements and upkeep) in four energy-price futures. Its regret in a future is how far it falls behind the best strategy there; the safest choice is the one whose worst regret is smallest (minimax regret).")}
      </p>
      {!d ? <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Comparing strategies…")}</Notice> : (<>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Strategy")}</th><th style={{ ...th, textAlign: "right" }}>{t("Investment")}</th><th style={{ ...th, textAlign: "right" }}>{t("Life-cycle CO₂, t")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("≤ 84 kWh/m²")}</th>
              {PRICE_SCENARIOS.map((s) => <th key={s.key} style={{ ...th, textAlign: "right" }}>{t(s.label)}</th>)}
              <th style={{ ...th, textAlign: "right" }}>{t("Worst regret")}</th>
            </tr></thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.id} style={{ background: r.id === d.picks.minimaxRegret ? "var(--accent-soft)" : undefined, color: r.isBaseline ? "var(--muted)" : undefined }}>
                  <td style={{ ...td, whiteSpace: "normal", fontWeight: r.id === d.picks.minimaxRegret ? 700 : 500 }}>{t(r.label)}{r.id === d.picks.minimaxRegret && " ★"}</td>
                  <td style={tdNum}>{sekShort(r.invest)}</td><td style={tdNum}>{fmtN(r.carbonT)}</td><td style={tdNum}>{r.meet} / {r.n}</td>
                  {r.benefits.map((b, k) => <td key={k} style={{ ...tdNum, color: b < 0 ? "var(--bad)" : undefined }}>{sekShort(b)}</td>)}
                  <td style={{ ...tdNum, fontWeight: 600 }}>{r.isBaseline ? "—" : sekShort(r.maxRegret)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p style={{ margin: "10px 0 0", fontSize: 13 }}>
          <b>{t("Safest choice (minimax regret)")}:</b> {t(pick(d.picks.minimaxRegret) ?? "—")} · <b>{t("Smallest spread")}:</b> {t(pick(d.picks.mostRobust) ?? "—")}
        </p>
      </>)}
    </Card>
  </>);
}

function Staged({ m, x }: { m: ReturnType<typeof useRenovation>; x: ReturnType<typeof useMeasures> }) {
  const t = useT();
  const s = m.stage;
  const tl = x.timeline;
  const chart = (tl ?? []).slice(0, s.years).map((r) => ({ year: r.year, [t("Spent this year")]: Math.round(r.spend / 1e6 * 10) / 10,
    [t("Spent, cumulative")]: Math.round(r.cum / 1e6 * 10) / 10, [t("Budget released, cumulative")]: Math.round(r.budgetCum / 1e6 * 10) / 10 }));
  const setMs = (id: string, p: Partial<Milestone>) => x.updateStage({ milestones: s.milestones.map((ms) => (ms.id === id ? { ...ms, ...p } : ms)) });
  return (<>
    <Card>
      <SectionTitle>{t("Plan settings")}</SectionTitle>
      <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-end" }}>
        <NumField label={t("Start year")} value={s.startYear} step={1} onChange={(v) => x.updateStage({ startYear: Math.round(v) })} width={90} />
        <NumField label={t("Years")} value={s.years} step={1} min={1} max={20} onChange={(v) => x.updateStage({ years: Math.max(1, Math.round(v)) })} width={70} />
        <NumField label={t("Budget for the period, MSEK")} value={s.budget / 1e6} step={1} min={0} onChange={(v) => x.updateStage({ budget: Math.max(0, v) * 1e6 })} width={160} />
        <NumField label={t("Most per year, MSEK (empty = no cap)")} value={s.maxSpendPerYear != null ? s.maxSpendPerYear / 1e6 : NaN} step={1} min={0}
          onChange={(v) => x.updateStage({ maxSpendPerYear: v > 0 ? v * 1e6 : null })} width={200} />
        <NumField label={t("Inflation, %/yr")} value={s.inflationPct} step={0.5} onChange={(v) => x.updateStage({ inflationPct: v })} width={110} />
        <NumField label={t("Real cost growth, %/yr")} value={s.costGrowthPct} step={0.5} onChange={(v) => x.updateStage({ costGrowthPct: v })} width={140} />
        <NumField label={t("Buildings under works per year")} value={s.maxBuildingsPerYear ?? NaN} step={1} min={1} onChange={(v) => x.updateStage({ maxBuildingsPerYear: v >= 1 ? Math.round(v) : null })} width={190} />
        <NumField label={t("Carbon price, SEK/t")} value={s.carbonPriceSekT} step={100} min={0} onChange={(v) => x.updateStage({ carbonPriceSekT: Math.max(0, v) })} width={130} />
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={s.urgentFirst} onChange={(e) => x.updateStage({ urgentFirst: e.target.checked })} />{t("Parts past their service life first")}
        </label>
      </div>
      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>{t("Targets the plan must reach")}</div>
        {s.milestones.map((ms) => (
          <div key={ms.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 4 }} title={MILESTONE_INFO[ms.id]?.source}>
            <input type="checkbox" checked={ms.enabled} onChange={(e) => setMs(ms.id, { enabled: e.target.checked })} />
            <input type="number" value={ms.value ?? ""} onChange={(e) => setMs(ms.id, { value: e.target.value === "" ? null : Number(e.target.value) })}
              style={{ width: 64, padding: "3px 6px", border: "1px solid var(--line-strong)" }} />
            <span>{t(MILESTONE_INFO[ms.id]!.label, { v: ms.value ?? "?" })}</span>
          </div>
        ))}
      </div>
    </Card>

    {x.planErr && <Notice tone="error">{t("The plan could not be solved: {e}", { e: x.planErr })}</Notice>}
    {x.planBusy && <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Optimising the timing for four energy-price futures…")}</Notice>}

    {x.plan && tl && (<>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
        <Kpi k={t("Measures in the plan")} v={`${x.stageBuildings.reduce((a, b) => a + b.items.length, 0) - x.unscheduled.length} / ${x.stageBuildings.reduce((a, b) => a + b.items.length, 0)}`} sub={t("{n} buildings", { n: x.stageBuildings.length })} />
        <Kpi k={t("Cost at today's prices")} v={sekShort(x.plan.covered)} sub={t("of {c} for everything", { c: sekShort(x.planCost) })} />
        <Kpi k={t("Spent over the period")} v={sekShort(tl[s.years - 1]?.cum ?? 0)} sub={t("with inflation and cost growth")} />
        <Kpi k={t("Energy cost, year 1 → after")} v={`${sekShort(tl[0]!.bill)} → ${sekShort(tl[s.years]!.bill)}`} sub={t("per year")} />
        <Kpi k={t("Operational CO₂, year 1 → after")} v={`${fmtN(tl[0]!.co2Kg / 1000)} → ${fmtN(tl[s.years]!.co2Kg / 1000)} t/yr`} />
      </div>
      <Card>
        <SectionTitle>{t("Targets")}</SectionTitle>
        {x.milestoneStatus.length ? x.milestoneStatus.map((st) => (
          <div key={st.m.id} style={{ fontSize: 13.5, marginBottom: 4, color: st.met ? "var(--good)" : "var(--bad)" }}>
            {st.met ? "✓" : "✗"} {t(MILESTONE_INFO[st.m.id]!.label, { v: st.m.value ?? "?" })}: {st.text}
            {st.unreachable.length > 0 && <span style={{ color: "var(--warn)" }}> - {t("the chosen measures cannot reach it for: {b}", { b: st.unreachable.join(", ") })}</span>}
          </div>
        )) : <span style={{ fontSize: 13, color: "var(--muted)" }}>{t("No targets switched on.")}</span>}
        {x.stageRegret?.picks.minimaxRegret && (
          <p style={{ fontSize: 13, margin: "8px 0 0" }}>
            {t("Timing shown: optimised for")}{" "}
            <select value={s.scenario} onChange={(e) => x.updateStage({ scenario: e.target.value })} style={{ padding: "2px 4px" }}>
              {PRICE_SCENARIOS.map((p) => <option key={p.key} value={p.key}>{t(p.label)}</option>)}
            </select>. {t("Most robust to energy prices (minimax regret): optimised for {r}.", { r: t(PRICE_SCENARIOS.find((p) => p.key === x.stageRegret!.picks.minimaxRegret)?.label ?? "–") })}
          </p>
        )}
      </Card>
      <Card>
        <SectionTitle right={<button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={x.advanceYear} title={t("Record year one as carried out and plan the remaining years again (rolling plan)")}><ChevronsRight size={14} /> {t("Year {y} done - re-plan", { y: s.startYear })}</button>}>
          {t("Spending, MSEK")}
        </SectionTitle>
        <div style={{ height: 300 }}>
          <ResponsiveContainer>
            <ComposedChart data={chart} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid stroke="rgba(22,33,31,0.06)" vertical={false} />
              <XAxis dataKey="year" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} />
              <YAxis tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} width={40} />
              <Tooltip contentStyle={{ background: "#fff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 }} />
              <Legend wrapperStyle={{ fontSize: 12 }} verticalAlign="top" height={26} />
              <Bar dataKey={t("Spent this year")} fill="#1f5c4b" />
              <Line dataKey={t("Spent, cumulative")} stroke="#d8702d" strokeWidth={2} dot={false} />
              <Line dataKey={t("Budget released, cumulative")} stroke="#8a857a" strokeDasharray="6 4" strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </Card>
      <Card>
        <SectionTitle>{t("Year by year")}</SectionTitle>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Year")}</th><th style={th}>{t("Works")}</th><th style={{ ...th, textAlign: "right" }}>{t("Spent")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Cumulative / budget")}</th><th style={{ ...th, textAlign: "right" }}>{t("Energy cost that year")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("CO₂, t")}</th><th style={{ ...th, textAlign: "right" }}>{t("≤ 84 kWh/m²")}</th>
            </tr></thead>
            <tbody>
              {tl.map((r, y) => (
                <tr key={r.year} style={{ verticalAlign: "top", background: y === s.years ? "var(--surface-2)" : undefined }}>
                  <td style={{ ...td, fontWeight: 600 }}>{y === s.years ? t("After") : r.year}</td>
                  <td style={{ ...td, whiteSpace: "normal" }}>{r.done.length ? r.done.map((i) => `${i.address}: ${t(i.part === "Heating" ? "Heating system" : i.part)}`).join(" · ") : y === s.years ? "" : "—"}</td>
                  <td style={tdNum}>{y === s.years ? "" : sekShort(r.spend)}</td>
                  <td style={tdNum}>{y === s.years ? "" : `${sekShort(r.cum)} / ${sekShort(r.budgetCum)}`}</td>
                  <td style={tdNum}>{sekShort(r.bill)}</td><td style={tdNum}>{fmtN(r.co2Kg / 1000)}</td><td style={tdNum}>{r.meet} / {x.stageBuildings.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {x.unscheduled.length > 0 && <Notice tone="warn">{t("Not within the budget or the period ({n}): {l}", { n: x.unscheduled.length, l: x.unscheduled.map((i) => `${i.address}: ${t(i.part === "Heating" ? "Heating system" : i.part)}`).join(", ") })}</Notice>}
        {Object.keys(s.done).length > 0 && <p style={{ fontSize: 12.5, color: "var(--muted)" }}>{t("Already carried out: {n} measures.", { n: Object.keys(s.done).length })} <button className="ft-btn" style={{ padding: "2px 8px", fontSize: 12 }} onClick={() => x.updateStage({ done: {} })}>{t("Reset")}</button></p>}
        <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.6 }}>
          {t("The timing is optimised (a mixed-integer programme, HiGHS) in this order: reach the targets as far as the budget allows; fit as much of the plan as possible; then the timing worth the most over 50 years. The budget is released evenly over the period and unspent money carries over; prices rise with inflation and real cost growth. A building's heating system is changed only after its envelope work, and windows go in with or after the walls. Solved for each of four energy-price futures.")}
        </p>
      </Card>
    </>)}
  </>);
}

export function Catalogue({ m }: { m: ReturnType<typeof useRenovation> }) {
  const t = useT();
  const [part, setPart] = useState<MeasureComponent>("Walls");
  const [q, setQ] = useState("");
  void m.hvacVer;
  const list = CATALOGUE.filter((x) => x.component === part && (!q || `${x.code} ${x.label} ${x.group}`.toLowerCase().includes(q.toLowerCase()))).sort((a, b) => a.u - b.u);
  return (<>
    <Card>
      <SectionTitle>{t("Energy prices")}</SectionTitle>
      <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
        {(["district_heating", "electricity", "biomass"] as const).map((k) => (
          <NumField key={k} label={`${t(k === "district_heating" ? "District heating" : k === "electricity" ? "Electricity" : "Biomass")}, SEK/kWh`} value={hvacPrice(k)} step={0.05}
            onChange={(v) => setCarrier("prices", k, v === defaultPrice(k) ? null : v)} width={190} />
        ))}
      </div>
      <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)" }}>{t("Defaults: Göteborg Energi district heating 2024–25 and SE3 retail electricity; CO₂ {dh} / {el} kg/kWh. Replace them with Framtiden's own tariffs - every step updates.", { dh: CARBON.district_heating, el: CARBON.electricity })}</p>
    </Card>
    <Card>
      <SectionTitle>{t("Heating systems")}</SectionTitle>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("System")}</th><th style={th}>{t("Energy")}</th><th style={{ ...th, textAlign: "right" }}>{t("Seasonal efficiency")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Fixed cost, SEK")}</th><th style={{ ...th, textAlign: "right" }}>{t("Per kW, SEK")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Upkeep, %/yr")}</th><th style={{ ...th, textAlign: "right" }}>{t("Life, yr")}</th>
          </tr></thead>
          <tbody>{HEATING_SYSTEMS.map((s) => (
            <tr key={s.id}><td style={{ ...td, fontWeight: 600, whiteSpace: "normal" }} title={s.note}>{t(s.name)}</td><td style={td}>{t(s.carrier === "district_heating" ? "District heating" : s.carrier === "electricity" ? "Electricity" : s.carrier)}</td>
              <td style={tdNum}>{s.spf.base}</td><td style={tdNum}>{fmtN(s.capexFixedSek)}</td><td style={tdNum}>{fmtN(s.capexPerKwSek + (s.groundLoopPerKwSek ?? 0))}</td>
              <td style={tdNum}>{fmtN(s.omFractionYr * 100, 1)}</td><td style={tdNum}>{s.lifetimeYr}</td></tr>
          ))}</tbody>
        </table>
      </div>
    </Card>
    <Card>
      <SectionTitle right={<input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search the catalogue")} style={{ padding: "5px 8px", border: "1px solid var(--line-strong)", width: 220 }} />}>
        {t("Measure catalogue (Wikells Sektionsdata)")}
      </SectionTitle>
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        {MEASURE_COMPONENTS.map((c) => <Pill key={c} active={part === c} onClick={() => setPart(c)}>{t(PART_LABEL[c])} ({CATALOGUE.filter((x) => x.component === c).length})</Pill>)}
      </div>
      <div style={{ overflowX: "auto", maxHeight: 520 }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Code")}</th><th style={th}>{t("Measure")}</th><th style={th}>{t("Group")}</th>
            <th style={{ ...th, textAlign: "right" }}>U</th><th style={{ ...th, textAlign: "right" }}>{t("SEK/m²")}</th><th style={{ ...th, textAlign: "right" }}>{t("kg CO₂e/m²")}</th>
            <th style={th}>{t("Boverket's requirement")}</th>
          </tr></thead>
          <tbody>{list.map((x) => (
            <tr key={x.code}><td style={{ ...td, color: "var(--muted)" }}>{x.code}</td><td style={{ ...td, whiteSpace: "normal" }}>{x.label}</td><td style={{ ...td, color: "var(--muted)", whiteSpace: "normal", fontSize: 12 }}>{x.group}</td>
              <td style={tdNum}>{x.u}</td><td style={tdNum}>{fmtN(x.costPerM2)}</td><td style={tdNum}>{x.co2PerM2 != null ? fmtN(x.co2PerM2, 1) : "—"}</td>
              <td style={{ ...td, color: x.meetsBbr ? "var(--good)" : "var(--warn)" }}>{x.meetsBbr ? t("meets (U ≤ {u})", { u: BBR_RENOVATION_U[part] }) : t("misses")}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)" }}>{t("Wikells Sektionsdata: price per m² of the complete part (new-build, incl. overheads) and kg CO₂e per m² (A1–A3). Boverket's renovation requirement: walls U ≤ 0.18, roof 0.13, floor 0.15, windows 1.2 W/m²K (BBR 9:92).")}</p>
    </Card>
  </>);
}
