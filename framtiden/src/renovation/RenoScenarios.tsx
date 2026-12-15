/* Renovation Step 3 - materials and scenarios (2026-12-07), laid out like the new-development
   section's "Design in 3D": scenario tabs (reach A0, passive house, the user's own + "Create your
   own"), the building in 3D on the left, and on the right the renovation built step by step -
   external walls, roof, ground floor, windows, heating system, ventilation.

   Walls, roof and floor are the existing construction plus layers of Wikells material-register
   products (2026 prices, Boverket carbon - layers.ts), edited in the same layer editor as a new
   building. Windows are Wikells Sektionsdata's complete window units (the register has none).
   A0 and passive house are computed per building (scenarios.ts); editing one and saving makes it
   the user's own scenario. Every building's package is run through the energy model (EPSM RC)
   and shown with its cost, energy, energy performance number and class, payback, life-cycle
   saving and CO₂; "Use" carries it to Step 4's measures and staged plan. */
import { useEffect, useMemo, useState } from "react";
import { Loader2, CheckCircle2, Circle, Box, Plus, Pencil, Trash2, Sun, SunMedium, Thermometer, Layers3 } from "lucide-react";
import { NEW_LAYER_BY_ID } from "@planner/utils/newDevAssemblies";
import { seCityId } from "@planner/config/countryNav";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import { FRAMTIDEN_CITY } from "../Shell";
import { useSurroundings } from "../newdev/surroundings";
import { PV, RAMPS, SEASONS, colorOf, roofFigures, useClimate, type ClimateKind, type ComfortRes, type GroundRes, type Season, type SunRes, type SurfRes } from "./climate";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Notice, NumField, th, td, tdNum } from "../newdev/shared";
import { BFS_CLASS_COLOR } from "@planner/config/bfs2026";
import { BASE_SYSTEM, CARBON, FTX, HEATING_SYSTEMS, evaluate, setFtxCost, type BuildingModel, type Package } from "./engine/analysis";
import { MEASURE_BY_CODE, MEASURE_COMPONENTS, U_FIELD, type MeasureComponent } from "./engine/catalogue";
import { defaultPrice, price as hvacPrice, setCarrier } from "./engine/hvacStore";
import { rcRun, type RcBody, type RcRes } from "./engine/rc";
import { bodyOf, type Row } from "./engine/row";
import { fmtN, sekShort, useRenovation, type RenoPlan } from "./model";
import {
  OWN_COLORS, PASSIVE_HEAT_KWH_M2, PASSIVE_U, SCENARIO_COLOR, a0Spec, passiveSpec, scenarioResult, specPackage,
  type OwnScenario, type RenoSpec,
} from "./scenarios";
import { ASM, DEFAULT_SYSTEM, LAYER_PARTS, RENO_SYSTEMS, figuresOf, isLayerMeasure, sizeSystem, systemLayers, uAfter, type LayerMeasure, type LayerPart, type Layers } from "./layers";
import { MeasureSelect } from "./RenoMeasures";
import InfoTip from "./InfoTip";
import BuildingBim3D, { type BimBuilding, type BimLayer, type BimOverlay, type BimPart } from "./BuildingBim3D";
import { BBR_RENOVATION_U } from "./engine/planner/serviceLifeSE";
import AssemblyEditor from "../newdev/AssemblyEditor";
import MaterialSources from "../newdev/MaterialSources";
import { useLayerPrices, useWikellsProducts } from "../newdev/layerPrices";

type StepId = LayerPart | "Windows" | "heating" | "vent";
const STEPS: StepId[] = ["Walls", "Roof", "Floor", "Windows", "vent"];   // no heating step: district heating only (2026-12-15)
const STEP_LABEL: Record<StepId, string> = { Walls: "External walls", Roof: "Roof", Floor: "Ground floor", Windows: "Windows", heating: "Heating system", vent: "Ventilation" };
const EXISTING_LABEL: Record<LayerPart, string> = { Walls: "Existing wall", Roof: "Existing roof / attic floor", Floor: "Existing ground floor" };
const PART: Record<MeasureComponent, string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Floor" };

/* 3D colours: a part with a measure / without; U-value against Boverket's renovation requirement;
   added carbon per m² on a good → poor ramp (readable with colour-vision deficiency). */
const MEASURE_COL: Record<BimPart, [string, string]> = {
  Walls: ["#c96b2c", "#e3e0d8"], Windows: ["#2a78d6", "#b9c6d3"], Roof: ["#7a5195", "#cfcbc2"], Floor: ["#1e7a4f", "#d9d5cc"],
};
const uColor = (u: number | null, c: MeasureComponent) => (u == null ? "#c9c5ba" : u <= BBR_RENOVATION_U[c]! + 1e-9 ? "#1e7a4f" : u <= 2 * BBR_RENOVATION_U[c]! ? "#e0a106" : "#b42318");
const RAMP = ["#2b7a78", "#8fb996", "#e9c46a", "#e07a3f", "#b2432f"];
const ramp = (x: number) => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.round(x * (RAMP.length - 1))))]!;

const CLS = ({ c }: { c: string }) => (
  <span style={{ display: "inline-block", minWidth: 24, textAlign: "center", padding: "0 4px", fontSize: 11.5, fontWeight: 700,
    background: (BFS_CLASS_COLOR as Record<string, string>)[c] ?? "#ccc", color: ["D", "C", "E"].includes(c) ? "#16211f" : "#fff" }}>{c}</span>
);

/* EPSM RC results for packages, shared across renders (keyed by the body sent). */
const rcCache = new Map<string, RcRes>();

export default function RenoScenarios() {
  const t = useT();
  const m = useRenovation();
  const { rows, models, prices, plan, setPlan, rowOf, buildings } = m;
  const products = useWikellsProducts();
  const layerPrices = useLayerPrices();
  const kit = useMemo(() => ({ p: products, lp: layerPrices }), [products, layerPrices]);
  const [scope, setScope] = useState<string>("all");
  const [scenario, setScenario] = useState<string>("a0");
  const [rcVer, setRcVer] = useState(0);
  const [rcBusy, setRcBusy] = useState(false);
  useEffect(() => { if (plan.ftxCost != null) setFtxCost(plan.ftxCost); }, [plan.ftxCost]);
  const owns = plan.ownScenarios ?? [];
  const own = owns.find((o) => o.id === scenario);
  useEffect(() => { if (scenario !== "a0" && scenario !== "passive" && !own) setScenario("a0"); }, [scenario, own]);
  const useOf = (r: Row) => rowOf(buildings.find((b) => b.id === r.planId) ?? ({} as never))?.building_use ?? "bostad_flerfamilj";
  const scenName = (id: string) => (id === "a0" ? t("Reach A0") : id === "passive" ? t("Passive house") : owns.find((o) => o.id === id)?.name ?? t("Your own"));

  const modelled = rows.filter((r) => models.has(r.id));
  const inScope = modelled.filter((r) => scope === "all" || r.id === scope);
  /** The scenario's build-up for each building in scope (A0 and passive house differ per building). */
  const specs = useMemo(() => {
    const out = new Map<string, { spec: RenoSpec; note: string | null }>();
    if (!products) return out;
    for (const r of inScope) {
      const bm = models.get(r.id)!;
      if (scenario === "a0") { const x = a0Spec(bm, prices, useOf(r), kit); out.set(r.id, { spec: x.spec, note: x.reaches ? null : t("No combination of the materials reaches A0 - the lowest energy performance number is shown.") }); }
      else if (scenario === "passive") { const x = passiveSpec(bm, kit); out.set(r.id, { spec: x.spec, note: x.short.length ? t("Best available, above the passive-house limit: {p}", { p: x.short.map((c) => t(PART[c])).join(", ") }) : null }); }
      else if (own) out.set(r.id, { spec: own.spec, note: null });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inScope.map((r) => r.id).join("|"), scenario, prices, kit, JSON.stringify(own?.spec), m.catVer, m.hvacVer, plan.ftxCost]);
  const packages = useMemo(() => {
    const out = new Map<string, Package>();
    for (const r of inScope) { const s = specs.get(r.id); if (s) out.set(r.id, specPackage(models.get(r.id)!, s.spec, kit)); }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specs]);

  /** The energy model for each package: the measures' U-values and the ventilation as model inputs. */
  const bodyFor = (r: Row, pkg: Package): RcBody | null => {
    const u: Record<string, number | string> = {};
    for (const c of MEASURE_COMPONENTS) { const ms = pkg.envelope[c] ? MEASURE_BY_CODE.get(pkg.envelope[c]!) : undefined; if (ms) u[U_FIELD[c]] = ms.u; }
    if (pkg.ventilation === "FTX") u.ventilation = "FTX";
    if (!Object.keys(u).length) return null;
    const b = bodyOf(r);
    // the backend caps ids at 40 characters: the building's key + a short hash of the scenario's inputs
    let h = 5381; for (const ch of JSON.stringify(u)) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
    return { ...b, id: `${b.id.slice(0, 30)}~${h.toString(36)}`, edits: { ...b.edits, ...u } };
  };
  const runKey = JSON.stringify([...packages.entries()]);
  useEffect(() => {
    const todo = inScope.filter((r) => packages.has(r.id)).map((r) => bodyFor(r, packages.get(r.id)!)).filter((b): b is RcBody => !!b && !rcCache.has(JSON.stringify(b)));
    if (!todo.length) return;
    let live = true;
    const h = setTimeout(async () => {
      setRcBusy(true);
      for (let i = 0; i < todo.length && live; i += 25) {
        try {
          const part = todo.slice(i, i + 25);
          const res = await rcRun(part);
          part.forEach((b) => { if (res[b.id]) rcCache.set(JSON.stringify(b), res[b.id]!); });
          setRcVer((v) => v + 1);
        } catch { /* shown as an estimate */ }
      }
      if (live) setRcBusy(false);
    }, 500);
    return () => { live = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey]);

  const results = useMemo(() => inScope.filter((r) => packages.has(r.id)).map((r) => {
    const bm = models.get(r.id)!;
    const pkg = packages.get(r.id)!;
    const note = specs.get(r.id)?.note ?? null;
    const body = bodyFor(r, pkg);
    const rc = body ? rcCache.get(JSON.stringify(body)) : null;
    const rcHeat = body ? (rc && !rc.error ? rc.heating_kwh ?? null : null) : bm.heat0;
    return { r, bm, pkg, note, res: scenarioResult(bm, pkg, prices, useOf(r), rcHeat) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [packages, rcVer, prices]);

  const chosen = plan.scenarioByRow ?? {};
  const useInPlan = (list: typeof results) => {
    const choices = { ...(plan.choices ?? {}) };
    const vent = { ...(plan.ventilation ?? {}) };
    const by = { ...chosen };
    for (const x of list) {
      choices[x.r.id] = { ...Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c, x.pkg.envelope[c] ?? ""])), Heating: x.pkg.heating };
      if (x.pkg.ventilation === "FTX") vent[x.r.id] = "FTX"; else delete vent[x.r.id];
      by[x.r.id] = scenario;
    }
    // Keep the layer build-ups the plan uses (only those), so Steps 4-5 find them after a reload.
    const used = new Set(Object.values(choices).flatMap((c) => Object.values(c ?? {})));
    const layerMeasures: Record<string, LayerMeasure> = {};
    for (const code of used) { const ms = code ? MEASURE_BY_CODE.get(code) : undefined; if (isLayerMeasure(ms)) layerMeasures[code!] = ms; }
    setPlan({ choices, ventilation: vent, scenarioByRow: by, layerMeasures });
  };
  const sum = (f: (x: (typeof results)[number]) => number) => results.reduce((s, x) => s + f(x), 0);
  const area = sum((x) => x.bm.areaM2);
  const avg = (f: (x: (typeof results)[number]) => number) => (area ? sum((x) => f(x) * x.bm.areaM2) / area : 0);

  /* ── own scenarios ── */
  const saveOwns = (list: OwnScenario[]) => setPlan({ ownScenarios: list } as Partial<RenoPlan>);
  const newOwn = (spec: RenoSpec, from: string): string => {
    const id = `own-${Date.now().toString(36)}`;
    const n = owns.length + 1;
    saveOwns([...owns, { id, name: t("Your own {n} (from {s})", { n, s: scenName(from) }), color: OWN_COLORS[(n - 1) % OWN_COLORS.length]!, spec }]);
    return id;
  };

  const intro: Record<string, string> = {
    a0: t("The combination with the lowest life-cycle cost that brings each building to Boverket's A0 class (zero-emission building): energy performance number at most {l} kWh/m² for an apartment building in Gothenburg, no fossil fuel on site. Searched among the Wikells materials sized to several U-values, the windows and the heating systems.", { l: fmtN(results[0]?.res.after.limitA0 ?? 65, 1) }),
    passive: t("The passive-house standard for renovations (EnerPHit, Passive House Institute): walls and floor U ≤ {w}, roof ≤ {r}, windows ≤ {wi} W/m²K, balanced ventilation with heat recovery; target space heating ≤ {h} kWh/m² a year. Each part's usual renovation build-up with the insulation sized to the limit.", { w: PASSIVE_U.Walls, r: PASSIVE_U.Roof, wi: PASSIVE_U.Windows, h: PASSIVE_HEAT_KWH_M2 }),
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 3 })}</div>
        <h1 className="ft-h1">{t("Materials and scenarios")}</h1>
      </header>
      {(m.rowsLoading || m.rcBusy || !products) && <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Loading the buildings, their energy baseline and the Wikells materials…")}</Notice>}
      {products && !products.available && <Notice tone="warn">{t("The Wikells material register is not installed on this server - the layers have no prices.")}</Notice>}

      <Designer m={m} kit={kit} results={results} scenario={scenario} setScenario={setScenario} owns={owns} saveOwns={saveOwns} newOwn={newOwn}
        scenName={scenName} intro={own ? null : intro[scenario] ?? null} />

      {results.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
          {([
            [t("Investment"), sekShort(sum((x) => x.res.ev.invest)), t("Wikells layers × the areas the energy model used, windows, the heating plant sized after the envelope work, and heat-recovery ventilation × heated area.")],
            [t("Space heating, kWh/m²"), `${fmtN(avg((x) => x.res.heatBeforeM2))} → ${fmtN(avg((x) => x.res.heatAfterM2))}`, t("From the energy model with the package's U-values and ventilation, per m² heated area (average weighted by area).")],
            [t("Energy performance number"), `${fmtN(avg((x) => x.res.before.etal))} → ${fmtN(avg((x) => x.res.after.etal))}`, t("Bought energy for heating and hot water by energy source, plus building-services electricity (7 kWh/m² + the ventilation fans), × Boverket's weighting factors (district heating 0.7, electricity 1.8) ÷ heated area - BFS 2026:9.")],
            [t("Reach A0"), `${results.filter((x) => x.res.after.cls === "A0").length} / ${results.length}`, t("Buildings in class A0 after the package (BFS 2026:10).")],
            [t("Energy cost saved"), `${sekShort(sum((x) => x.res.saved))}/yr`, t("Today's energy cost minus the cost after the package, incl. the fans of new ventilation.")],
            [t("Life-cycle saving (50 yr)"), sekShort(sum((x) => x.res.lccSaving)), t("Life-cycle cost of doing nothing minus the package's: investment, replacements and upkeep plus 50 years of energy, discounted 3 %. Negative = it costs more than it saves.")],
            [t("CO₂ saved"), `${fmtN(sum((x) => x.res.co2SavedT), 1)} t/yr`, t("Operational CO₂ of the energy bought, before minus after.")],
          ] as [string, string, string][]).map(([k, v, info], i, all) => (
            <div key={k} className="ft-card" style={{ padding: "7px 10px" }}>
              <div style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.3 }}>{k}<InfoTip align={i >= all.length - 2 ? "right" : "left"}>{info}</InfoTip></div>
              <div style={{ fontSize: 15, fontWeight: 600, marginTop: 1 }}>{v}</div>
            </div>
          ))}
        </div>
      )}

      <Card>
        <SectionTitle right={
          <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {rcBusy && <span style={{ fontSize: 12.5, color: "var(--muted)" }}><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Energy model running…")}</span>}
            <select value={scope} onChange={(e) => setScope(e.target.value)} style={{ padding: "4px 6px", border: "1px solid var(--line-strong)", fontSize: 13 }}>
              <option value="all">{t("All buildings ({n})", { n: modelled.length })}</option>
              {modelled.map((r) => <option key={r.id} value={r.id}>{r.b.addr}</option>)}
            </select>
            <button className="ft-btn ft-btn-primary" style={{ padding: "5px 12px", fontSize: 13 }} disabled={!results.length} onClick={() => useInPlan(results)}>
              {t("Use for all shown buildings")}</button>
          </span>}>
          {t("Per building · {s}", { s: scenName(scenario) })}
        </SectionTitle>
        <div style={{ overflowX: "auto", paddingBottom: 140, marginBottom: -140 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Building")}</th>
              <th style={th}>{t("Measures")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Investment")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Space heating, kWh/m²")}</th>
              <th style={th}>{t("Energy performance number · class")}<InfoTip align="right">{t("Bought energy for heating and hot water by energy source, plus building-services electricity (7 kWh/m² + the ventilation fans), × Boverket's weighting factors (district heating 0.7, electricity 1.8) ÷ heated area - BFS 2026:9.")}</InfoTip></th>
              <th style={{ ...th, textAlign: "right" }}>{t("Saved, SEK/yr")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Payback, yr")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Life-cycle saving")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("CO₂ saved, t/yr")}</th>
              <th style={th}>{t("In the plan")}</th>
            </tr></thead>
            <tbody>
              {results.map((x) => {
                const r = x.res;
                const inPlan = chosen[x.r.id];
                const sys = HEATING_SYSTEMS.find((s) => s.id === x.pkg.heating);
                return (
                  <tr key={x.r.id} style={{ verticalAlign: "top" }}>
                    <td style={{ ...td, fontWeight: 600 }}>{x.r.b.addr}</td>
                    <td style={{ ...td, whiteSpace: "normal", minWidth: 300, fontSize: 12 }}>
                      {MEASURE_COMPONENTS.filter((c) => x.pkg.envelope[c]).map((c) => {
                        const ms = MEASURE_BY_CODE.get(x.pkg.envelope[c]!)!;
                        return <div key={c}><b>{t(PART[c])}</b> U {x.bm.u0[c] ?? "?"} → {ms.u} · <span style={{ color: "var(--muted)" }} title={`${ms.label} · ${fmtN(ms.costPerM2)} kr/m² · ${ms.source}`}>{ms.label.slice(0, 60)}</span></div>;
                      })}
                      {sys && sys.id !== BASE_SYSTEM && <div><b>{t("Heating")}</b> {t(sys.name)}</div>}
                      {x.pkg.ventilation === "FTX" && x.bm.ventNow !== "FTX" && <div><b>{t("Ventilation")}</b> {t("with heat recovery (FTX)")} <span style={{ color: "var(--warn)" }}>({t("provisional cost")})</span></div>}
                      {!Object.keys(x.pkg.envelope).length && (!sys || sys.id === BASE_SYSTEM) && !x.pkg.ventilation && <span style={{ color: "var(--muted)" }}>{t("No measures")}</span>}
                      {x.note && <div style={{ color: "var(--warn)" }}>{x.note}</div>}
                    </td>
                    <td style={tdNum}>{sekShort(r.ev.invest)}</td>
                    <td style={tdNum}>{fmtN(r.heatBeforeM2)} → <b>{fmtN(r.heatAfterM2)}</b>{r.estimate && <span title={t("Estimate until the energy model has run")}> *</span>}
                      {scenario === "passive" && <div style={{ fontSize: 11, color: r.heatAfterM2 <= PASSIVE_HEAT_KWH_M2 ? "var(--good)" : "var(--warn)" }}>{r.heatAfterM2 <= PASSIVE_HEAT_KWH_M2 ? t("≤ {h}: passive-house level", { h: PASSIVE_HEAT_KWH_M2 }) : t("above {h}", { h: PASSIVE_HEAT_KWH_M2 })}</div>}</td>
                    <td style={td}>{fmtN(r.before.etal)} <CLS c={r.before.cls} /> → <b>{fmtN(r.after.etal)}</b> <CLS c={r.after.cls} /></td>
                    <td style={tdNum}>{fmtN(r.saved)}</td>
                    <td style={tdNum}>{r.payback != null ? fmtN(r.payback) : "—"}</td>
                    <td style={{ ...tdNum, color: r.lccSaving < 0 ? "var(--bad)" : "var(--good)" }}>{sekShort(r.lccSaving)}</td>
                    <td style={tdNum}>{fmtN(r.co2SavedT, 1)}</td>
                    <td style={td}>
                      <button onClick={() => useInPlan([x])} className="ft-btn" style={{ padding: "3px 9px", fontSize: 12, ...(inPlan === scenario ? { borderColor: "var(--accent)", color: "var(--accent)" } : {}) }}
                        title={inPlan ? t("In the plan: {s}", { s: scenName(inPlan) }) : undefined}>
                        {inPlan === scenario ? <CheckCircle2 size={13} /> : <Circle size={13} />} {inPlan === scenario ? t("In the plan") : t("Use")}</button>
                      {inPlan && inPlan !== scenario && <div style={{ fontSize: 11, color: "var(--muted)" }}>{t("now: {s}", { s: scenName(inPlan) })}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p style={{ margin: "10px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.6 }}>
          {t("Walls, roof and floor: Wikells material register 2026, construction cost per m² (material + labour, excl. site overheads and VAT) of each added layer, costed on the envelope areas the energy model used; carbon from Boverket's climate database. Windows: Wikells Sektionsdata complete window units incl. overheads. Space heating after the package from the energy model (* = estimate until it has run). Class: Boverket's energy classes (BFS 2026:10) for the building's category in Gothenburg. \"Use\" carries the building's package to Step 4 - measures, targets and the 10-year staged plan.")}
        </p>
      </Card>
    </div>
  );
}

/* ── The designer: scenario tabs, the building in 3D, and the renovation built step by step ── */
type Result = { r: Row; bm: BuildingModel; pkg: Package; note: string | null; res: ReturnType<typeof scenarioResult> };
function Designer({ m, kit, results, scenario, setScenario, owns, saveOwns, newOwn, scenName, intro }: {
  m: ReturnType<typeof useRenovation>; kit: { p: ReturnType<typeof useWikellsProducts>; lp: ReturnType<typeof useLayerPrices> };
  results: Result[]; scenario: string; setScenario: (s: string) => void;
  owns: OwnScenario[]; saveOwns: (l: OwnScenario[]) => void; newOwn: (spec: RenoSpec, from: string) => string;
  scenName: (id: string) => string; intro: string | null;
}) {
  const t = useT();
  const { buildings, prices, plan, setPlan } = m;
  const [bimId, setBimId] = useState<string | null>(null);
  const [step, setStep] = useState<StepId>("Walls");
  const colorMode = "measure" as "measure" | "u" | "carbon";
  const [when, setWhen] = useState<"after" | "today">("after");
  const [naming, setNaming] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ scen: string; row: string; spec: RenoSpec } | null>(null);
  const [sysOf, setSysOf] = useState<Record<LayerPart, string>>(DEFAULT_SYSTEM);
  // Exploded diagram, surroundings and the sun / climate analyses (2026-12-07).
  const [exploded, setExploded] = useState(false);
  const [showCtx, setShowCtx] = useState(true);
  const [analysis, setAnalysis] = useState<ClimateKind | null>(null);
  const [season, setSeason] = useState<Season>("year");
  const [sunDate, setSunDate] = useState("2026-03-20");
  const [sunFrame, setSunFrame] = useState(0);              // 0 = the whole day, else a half hour

  const shown = results.find((x) => x.r.id === bimId) ?? results[0];
  const outline = useMemo(() => (shown ? buildings.find((bb) => bb.id === shown.r.planId)?.outline ?? null : null), [shown, buildings]);
  const ctxIn = useMemo(() => (outline ? [{ ring: outline } as unknown as NewDevBuilding] : []), [outline]);
  const surround = useSurroundings(ctxIn, [], seCityId(FRAMTIDEN_CITY));
  const climate = useClimate(analysis, outline, sunDate);
  useEffect(() => { setSunFrame(0); }, [sunDate, analysis]);
  const mine = draft && shown && draft.scen === scenario && draft.row === shown.r.id ? draft : null;
  const saved: RenoSpec | null = useMemo(() => {
    if (!shown) return null;
    const layers: RenoSpec["layers"] = {};
    for (const p of LAYER_PARTS) { const ms = shown.pkg.envelope[p] ? MEASURE_BY_CODE.get(shown.pkg.envelope[p]!) : undefined; if (isLayerMeasure(ms)) layers[p] = ms.layers; }
    return { layers, windows: shown.pkg.envelope.Windows, heating: shown.pkg.heating, ...(shown.pkg.ventilation ? { ventilation: shown.pkg.ventilation } : {}) };
  }, [shown]);
  const spec = mine?.spec ?? saved;
  const edit = (p: Partial<RenoSpec>) => { if (shown && spec) setDraft({ scen: scenario, row: shown.r.id, spec: { ...spec, ...p } }); };
  const editLayers = (part: LayerPart, ls: Layers | undefined) => {
    if (!spec) return;
    const layers = { ...spec.layers }; if (ls?.length) layers[part] = ls; else delete layers[part];
    edit({ layers });
  };
  const changed = (s: StepId): boolean => {
    if (!mine || !saved) return false;
    if (s === "heating") return mine.spec.heating !== saved.heating;
    if (s === "vent") return (mine.spec.ventilation ?? "") !== (saved.ventilation ?? "");
    if (s === "Windows") return (mine.spec.windows ?? "") !== (saved.windows ?? "");
    return JSON.stringify(mine.spec.layers[s] ?? []) !== JSON.stringify(saved.layers[s] ?? []);
  };
  const dirty = STEPS.some(changed);
  const isRef = scenario === "a0" || scenario === "passive";
  const saveDraft = () => {
    if (!mine || !dirty) return;
    if (isRef) { const id = newOwn(mine.spec, scenario); setScenario(id); setNaming(id); }
    else saveOwns(owns.map((o) => (o.id === scenario ? { ...o, spec: mine.spec } : o)));
    setDraft(null);
  };

  if (!shown || !spec) {
    return (
      <Card>
        <SectionTitle><span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Box size={17} /> {t("Design the renovation in 3D")}</span></SectionTitle>
        <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>{t("Waiting for the buildings' energy baseline (Step 2)…")}</p>
      </Card>
    );
  }
  const bm = shown.bm;
  const stepIdx = STEPS.indexOf(step);
  const layerFig = (p: LayerPart) => {
    const u0 = bm.u0[p], ls = spec.layers[p];
    return u0 != null && ls?.length ? figuresOf(u0, ls, p, kit.p, kit.lp) : null;
  };
  const uNow = (c: MeasureComponent): number | null => {
    const u0 = bm.u0[c];
    if (when === "today" || u0 == null) return u0;
    if (c === "Windows") { const w = spec.windows ? MEASURE_BY_CODE.get(spec.windows) : undefined; return w && w.u < u0 ? w.u : u0; }
    const ls = spec.layers[c as LayerPart];
    return ls?.length ? uAfter(u0, ls, c as LayerPart) : u0;
  };
  const hasMeasure = (c: MeasureComponent) => (c === "Windows" ? !!spec.windows : !!spec.layers[c as LayerPart]?.length);
  const co2Of = (c: MeasureComponent) => (c === "Windows" ? (spec.windows ? MEASURE_BY_CODE.get(spec.windows)?.co2PerM2 ?? 0 : 0) : layerFig(c as LayerPart)?.co2M2 ?? 0);
  const color = Object.fromEntries(MEASURE_COMPONENTS.map((c) => [c,
    colorMode === "measure" ? MEASURE_COL[c][hasMeasure(c) && when === "after" ? 0 : 1]
      : colorMode === "u" ? uColor(uNow(c), c)
      : when === "today" || !hasMeasure(c) ? "#e3e0d8" : ramp(co2Of(c) / 40)])) as Record<BimPart, string>;
  const b = buildings.find((bb) => bb.id === shown.r.planId);
  const rc = shown.r.rc;
  const wall = rc?.wall_area_m2 ?? 0, win = rc?.window_area_m2 ?? 0;
  const bim: BimBuilding[] = b && b.outline.length > 2 ? [{
    id: shown.r.id, label: shown.r.b.addr ?? shown.r.id, outline: b.outline, color,
    heightM: rc?.height_used ?? shown.r.v.height_m ?? (rc?.floors_used ?? shown.r.v.floors ?? 3) * 3,
    floors: rc?.floors_used ?? shown.r.v.floors ?? 3, windowShare: wall + win > 0 ? win / (wall + win) : 0.2,
  }] : [];
  const lab = (k: BimPart) => t(PART[k]);
  const target = (p: MeasureComponent) => (scenario === "passive" ? PASSIVE_U[p] : BBR_RENOVATION_U[p]!);
  /** The added layers as shells for the exploded diagram (outside first). */
  const bimLayers: Partial<Record<LayerPart, BimLayer[]>> = Object.fromEntries(LAYER_PARTS.map((p) => [p, (spec.layers[p] ?? []).map((l) => ({
    color: NEW_LAYER_BY_ID[l.materialId]?.color ?? "#ccc", label: l.wikells?.name ?? `${l.thicknessMm} mm ${t(NEW_LAYER_BY_ID[l.materialId]?.label ?? l.materialId)}`,
  }))]));
  /** The analysis on the model: coloured ground cells or roof / façade cells. */
  const cd = climate.data;
  const overlay: BimOverlay | null = !analysis || !cd ? null
    : analysis === "sun" ? (() => {
        const d = cd as SunRes, f = sunFrame > 0 ? d.frames[sunFrame - 1] : null;
        return { ground: { pts: d.points.map((q) => [q[0], q[1]] as [number, number]), cell: d.grid_m,
          colors: d.points.map((q, i) => (f ? (f.lit[i] ? "#f2c14e" : "#3d4a6e") : colorOf("sun", q[2] / Math.max(1, d.possible_hours)))) } };
      })()
    : analysis === "surfaces" ? { quads: (cd as SurfRes).cells.map((c) => ({ c: c.c, color: colorOf("rad", c.v[season] / Math.max(1, (cd as SurfRes).max[season])) })) }
    : analysis === "ground" ? { ground: { pts: (cd as GroundRes).points, cell: (cd as GroundRes).grid_m,
        colors: (cd as GroundRes).radiation[season].map((v) => colorOf("rad", v / Math.max(1, (cd as GroundRes).max[season]))) } }
    : { ground: { pts: (cd as ComfortRes).points, cell: (cd as ComfortRes).grid_m,
        colors: (cd as ComfortRes).comfort_pct[season].map((v) => colorOf("comfort", v / 100)) } };

  const seg = (on: boolean) => ({
    padding: "5px 10px", fontSize: 12, fontWeight: 600, border: "1px solid var(--line-strong)", cursor: "pointer", borderRadius: 0,
    background: on ? "var(--accent)" : "#fff", color: on ? "#fff" : "var(--ink-2)",
  } as const);
  const tabs = [
    { id: "a0", name: t("Reach A0"), color: SCENARIO_COLOR.a0, ref: true },
    { id: "passive", name: t("Passive house"), color: SCENARIO_COLOR.passive, ref: true },
    ...owns.map((o) => ({ id: o.id, name: o.name, color: o.color, ref: false })),
  ];

  return (
    <Card>
      <SectionTitle right={<span style={{ fontSize: 11.5, color: "var(--muted)" }}>{t("Carbon factors: Boverket's climate database")}</span>}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Box size={17} /> {t("Design the renovation in 3D")}</span>
      </SectionTitle>

      {/* Scenario tabs (square, like the options in new development), colour and today/after */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center", marginBottom: 8 }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {tabs.map((x) => (
            <span key={x.id} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
              {naming === x.id ? (
                <span style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 6px", border: `1.5px solid ${x.color}`, background: `${x.color}1f` }}>
                  <span style={{ width: 9, height: 9, background: x.color }} />
                  <input autoFocus defaultValue={x.name} aria-label={t("Name of your scenario")} onFocus={(e) => e.currentTarget.select()}
                    onBlur={(e) => { const n = e.currentTarget.value.trim(); if (n && n !== x.name) saveOwns(owns.map((o) => (o.id === x.id ? { ...o, name: n } : o))); setNaming(null); }}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") setNaming(null); }}
                    style={{ border: 0, background: "transparent", fontSize: 12.5, fontWeight: 600, width: Math.max(160, x.name.length * 7), outline: "none" }} />
                </span>
              ) : (
                <button onClick={() => setScenario(x.id)} onDoubleClick={() => { if (!x.ref) setNaming(x.id); }} title={x.ref ? undefined : t("Double-click to rename")}
                  style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 11px", borderRadius: 0, fontSize: 12.5, fontWeight: 600, cursor: "pointer",
                    border: `1.5px solid ${x.id === scenario ? x.color : "var(--line-strong)"}`, background: x.id === scenario ? `${x.color}1f` : "#fff", color: "var(--ink)" }}>
                  <span style={{ width: 9, height: 9, background: x.color }} />{x.name}
                </button>
              )}
              {!x.ref && naming !== x.id && <>
                <button onClick={() => { setScenario(x.id); setNaming(x.id); }} title={t("Rename")} aria-label={t("Rename")}
                  style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "rgba(22,33,31,0.55)", display: "inline-flex" }}><Pencil size={13} /></button>
                <button onClick={() => { if (window.confirm(t("Delete the scenario \"{n}\"?", { n: x.name }))) { saveOwns(owns.filter((o) => o.id !== x.id)); if (scenario === x.id) setScenario("a0"); } }}
                  title={t("Delete this scenario")} aria-label={t("Delete this scenario")}
                  style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "rgba(22,33,31,0.55)", display: "inline-flex" }}><Trash2 size={13} /></button>
              </>}
            </span>
          ))}
          <button onClick={() => { const id = newOwn(spec, scenario); setScenario(id); setNaming(id); setDraft(null); }} disabled={owns.length >= 6}
            title={t("A copy of the selected scenario, as on this building, that you can change freely and apply to every building")}
            style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 11px", borderRadius: 0, fontSize: 12.5, fontWeight: 600,
              cursor: owns.length < 6 ? "pointer" : "not-allowed", border: "1.5px dashed var(--line-strong)", background: "#fff", color: "var(--accent)", opacity: owns.length < 6 ? 1 : 0.5 }}>
            <Plus size={14} /> {t("Create your own")}
          </button>
        </div>
        <div style={{ display: "flex" }}>
          {(["today", "after"] as const).map((w, i) => (
            <button key={w} onClick={() => setWhen(w)} style={{ ...seg(when === w), marginLeft: i ? -1 : 0 }}>{w === "today" ? t("Today") : t("After the renovation")}</button>
          ))}
        </div>
      </div>
      <p style={{ margin: "0 0 10px", fontSize: 12.5, color: "var(--ink-2)", lineHeight: 1.5 }}>
        {intro ?? t("Your own scenario: the same layers, windows and ventilation on every building (district heating kept) - each building keeps its own existing construction, so its U-values after differ.")}
      </p>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(360px, 1fr)", gap: 16, alignItems: "start" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("Building")}</span>
            <select value={shown.r.id} onChange={(e) => setBimId(e.target.value)} style={{ padding: "4px 6px", border: "1px solid var(--line-strong)", fontSize: 13, minWidth: 220 }}>
              {results.map((x) => <option key={x.r.id} value={x.r.id}>{x.r.b.addr}</option>)}
            </select>
            <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("{a} m² heated · built {y}", { a: fmtN(bm.areaM2), y: shown.r.b.year ?? "?" })}</span>
            {shown.note && <span style={{ fontSize: 12, color: "var(--warn)" }}>{shown.note}</span>}
          </div>
          {/* Model or exploded; the sun and climate analyses on the model. */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 6 }}>
            <div style={{ display: "flex" }}>
              {([[false, t("Model")], [true, t("Exploded")]] as const).map(([v, l], i) => (
                <button key={String(v)} onClick={() => { setExploded(v); if (v) setAnalysis(null); }} style={{ ...seg(exploded === v), marginLeft: i ? -1 : 0, display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {v && <Layers3 size={13} />}{l}</button>
              ))}
            </div>
            <div style={{ display: "flex" }}>
              {([[null, t("No analysis"), null], ["sun", t("Sun hours"), Sun], ["surfaces", t("Radiation on roofs and façades"), SunMedium],
                ["ground", t("Radiation on the ground"), SunMedium], ["comfort", t("Outdoor comfort"), Thermometer]] as const).map(([k, l, Icon], i) => (
                <button key={k ?? "none"} onClick={() => { setAnalysis(k); if (k) setExploded(false); }}
                  style={{ ...seg(analysis === k), marginLeft: i ? -1 : 0, display: "inline-flex", alignItems: "center", gap: 4, fontWeight: 500 }}>
                  {Icon && <Icon size={13} />}{l}</button>
              ))}
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--ink-2)", cursor: "pointer" }}>
              <input type="checkbox" checked={showCtx} onChange={(e) => setShowCtx(e.target.checked)} /> {t("Show surroundings")}
              {showCtx && surround.status === "loading" && <Loader2 size={12} className="animate-spin" />}
            </label>
          </div>
          {analysis && <ClimateControls kind={analysis} busy={climate.busy} error={climate.error} data={cd} season={season} setSeason={setSeason}
            sunDate={sunDate} setSunDate={setSunDate} sunFrame={sunFrame} setSunFrame={setSunFrame} outline={outline} />}
          <div style={{ border: "1px solid var(--line)", position: "relative" }}>
            <BuildingBim3D buildings={bim} height={520} partLabel={{ Walls: lab("Walls"), Windows: lab("Windows"), Roof: lab("Roof"), Floor: lab("Floor") }}
              picked={step === "heating" || step === "vent" ? null : { id: shown.r.id, part: step as BimPart }}
              onPick={(_, part) => setStep(part as StepId)}
              explode={exploded} layers={bimLayers} context={showCtx && !exploded ? surround.data : null} overlay={overlay} />
            {analysis && climate.busy && (
              <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: "rgba(246,245,241,0.55)", fontSize: 13 }}>
                <span><Loader2 size={15} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Running the analysis…")}</span>
              </div>
            )}
          </div>
          {exploded && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, marginTop: 8, fontSize: 11.5 }}>
              {LAYER_PARTS.map((p) => (
                <div key={p}>
                  <b>{t(STEP_LABEL[p])}</b> <span style={{ color: "var(--muted)" }}>({t("outside first")})</span>
                  {(bimLayers[p] ?? []).map((l, i) => (
                    <div key={i} style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 2 }}>
                      <span style={{ width: 10, height: 10, background: l.color, border: "1px solid rgba(0,0,0,0.2)", flex: "none" }} />{l.label}
                    </div>
                  ))}
                  <div style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 2, color: "var(--muted)" }}>
                    <span style={{ width: 10, height: 10, background: color[p], border: "1px solid rgba(0,0,0,0.2)", flex: "none" }} />{t(EXISTING_LABEL[p])}
                  </div>
                </div>
              ))}
            </div>
          )}
          {!analysis && <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 8, fontSize: 11.5, color: "var(--muted)" }}>
            {colorMode === "measure"
              ? <>{MEASURE_COMPONENTS.map((k) => <span key={k} style={{ display: "inline-flex", gap: 5, alignItems: "center" }}><span style={{ width: 10, height: 10, background: MEASURE_COL[k][0] }} />{lab(k)}</span>)}
                  <span style={{ display: "inline-flex", gap: 5, alignItems: "center" }}><span style={{ width: 10, height: 10, background: "#e3e0d8", border: "1px solid #c9c5ba" }} />{t("no measure")}</span></>
              : colorMode === "u"
              ? MEASURE_COMPONENTS.map((k) => <span key={k} style={{ display: "inline-flex", gap: 5, alignItems: "center" }}><span style={{ width: 10, height: 10, background: color[k] }} />{lab(k)}: U {uNow(k)?.toFixed(2) ?? "—"} <span style={{ opacity: 0.8 }}>({t("requirement")} {BBR_RENOVATION_U[k]})</span></span>)
              : MEASURE_COMPONENTS.map((k) => <span key={k} style={{ display: "inline-flex", gap: 5, alignItems: "center" }}><span style={{ width: 10, height: 10, background: color[k] }} />{lab(k)}: {hasMeasure(k) ? `${fmtN(co2Of(k), 1)} kg CO₂e/m²` : "—"}</span>)}
            {colorMode === "u" && <span>{t("green = meets Boverket's renovation requirement, amber = up to twice it, red = above")}</span>}
            {colorMode === "carbon" && <span>{t("embodied carbon of what is added; blue-green = low, brick red = high")}</span>}
          </div>}
          <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
            {t("Built from the building's outline, the energy model's floors, height and glazed share. Click a wall, window, roof or floor to work on it; drag to turn, scroll to zoom.")}
          </div>
        </div>

        <div>
          {/* The renovation step by step: walls → roof → floor → windows → heating → ventilation. */}
          <div style={{ display: "flex", marginBottom: 10 }}>
            {STEPS.map((id, i) => (
              <button key={id} onClick={() => setStep(id)} style={{ ...seg(step === id), flex: 1, marginLeft: i ? -1 : 0, padding: "5px 3px", fontSize: 11.5 }}>
                {i + 1} {t(STEP_LABEL[id])}{changed(id) ? " ●" : ""}
              </button>
            ))}
          </div>

          {(step === "Walls" || step === "Roof" || step === "Floor") && (() => {
            const p = step;
            const u0 = bm.u0[p];
            if (u0 == null || bm.partArea[p] <= 0) return <Notice tone="info">{t("The energy model has no {p} for this building.", { p: t(PART[p]).toLowerCase() })}</Notice>;
            const ls = spec.layers[p] ?? [];
            const f = ls.length ? figuresOf(u0, ls, p, kit.p, kit.lp) : null;
            const systems = RENO_SYSTEMS.filter((s) => s.part === p);
            const sys = systems.find((s) => s.id === sysOf[p]) ?? systems[0]!;
            const sizeTo = (u: number) => { const x = sizeSystem(sys, u0, u, kit.p); editLayers(p, x ?? []); };
            return <>
              <MaterialSources />
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", margin: "2px 0 8px", fontSize: 12 }}>
                <span style={{ color: "var(--muted)" }}>{t("Build-up")}</span>
                {systems.map((s) => (
                  <button key={s.id} onClick={() => { setSysOf({ ...sysOf, [p]: s.id }); editLayers(p, sizeSystem(s, u0, target(p), kit.p) ?? systemLayers(s, kit.p)); }} title={t(s.note)}
                    style={{ ...seg(sys.id === s.id && ls.length > 0), fontWeight: 500, padding: "4px 8px" }}>{t(s.label)}</button>
                ))}
                <button onClick={() => editLayers(p, [])} style={{ ...seg(!ls.length), fontWeight: 500, padding: "4px 8px" }}>{t("Leave as it is")}</button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 8, fontSize: 12 }}>
                <span style={{ color: "var(--muted)" }}>{t("Size the insulation to")}</span>
                <button className="ft-btn" style={{ padding: "3px 9px", fontSize: 12 }} onClick={() => sizeTo(BBR_RENOVATION_U[p]!)}>{t("Boverket's requirement (U {u})", { u: BBR_RENOVATION_U[p] })}</button>
                <button className="ft-btn" style={{ padding: "3px 9px", fontSize: 12 }} onClick={() => sizeTo(PASSIVE_U[p])}>{t("Passive house (U {u})", { u: PASSIVE_U[p] })}</button>
              </div>
              <AssemblyEditor key={`${scenario}-${shown.r.id}-${p}`} part={ASM[p]} layers={ls} isCustom={false} targetU={target(p)}
                targetLabel={scenario === "passive" ? t("passive house {u}", { u: PASSIVE_U[p] }) : t("requirement {u}", { u: BBR_RENOVATION_U[p] })}
                climateConcrete={false} frameId="concrete" existing={{ u: u0, label: t(EXISTING_LABEL[p]) }}
                onChange={(x) => editLayers(p, x)} onReset={() => {}} dirty={changed(p)} />
              <div style={{ fontSize: 12, color: "var(--ink-2)", marginTop: 8, padding: "6px 8px", background: "rgba(22,33,31,0.03)" }}>
                {f
                  ? t("On this building: {a} m² × {c} SEK/m² = {s} · embodied {co} t CO₂e · U {u0} → {u}", { a: fmtN(bm.partArea[p]), c: fmtN(f.costM2), s: sekShort(f.costM2 * bm.partArea[p]), co: fmtN((f.co2M2 * bm.partArea[p]) / 1000, 1), u0: u0.toFixed(2), u: f.u.toFixed(3) })
                  : t("Left as it is: U {u0} ({a} m²).", { u0: u0.toFixed(2), a: fmtN(bm.partArea[p]) })}
              </div>
            </>;
          })()}

          {step === "Windows" && (() => {
            const u0 = bm.u0.Windows;
            const w = spec.windows ? MEASURE_BY_CODE.get(spec.windows) : undefined;
            const a = bm.partArea.Windows;
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5 }}>
                <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{t("Windows: Wikells Sektionsdata - complete window units incl. installation and overheads (the material register has no windows).")}</div>
                <label style={{ display: "flex", alignItems: "center", gap: 8 }}>{t("New windows")}
                  <MeasureSelect c="Windows" u0={u0} value={spec.windows ?? ""} onChange={(code) => edit({ windows: code || undefined })} />
                </label>
                <div style={{ border: "1px solid var(--line)", padding: "8px 10px", lineHeight: 1.6 }}>
                  <div>{t("Today")}: U {u0?.toFixed(2) ?? "?"} W/m²K · {fmtN(a)} m² {t("of windows")}</div>
                  {w ? <>
                    <div><b>{w.label}</b> <span style={{ color: "var(--muted)" }}>({w.code})</span></div>
                    <div>U {w.u} W/m²K · {fmtN(w.costPerM2)} SEK/m² × {fmtN(a)} m² = <b>{sekShort(w.costPerM2 * a)}</b></div>
                    {w.co2PerM2 != null && <div>{t("Embodied carbon")}: {fmtN(w.co2PerM2, 1)} kg CO₂e/m² = {fmtN((w.co2PerM2 * a) / 1000, 1)} t</div>}
                    <div style={{ color: w.u <= target("Windows") ? "var(--good)" : "var(--warn)" }}>{w.u <= target("Windows") ? t("meets {u}", { u: target("Windows") }) : t("above {u}", { u: target("Windows") })}</div>
                  </> : <div style={{ color: "var(--muted)" }}>{t("The windows are kept.")}</div>}
                </div>
              </div>
            );
          })()}

          {step === "heating" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{t("Heating systems: the planner's Swedish catalogue (seasonal efficiency, cost per kW, upkeep, life). Cost on this building: sized after the envelope work.")}</div>
              {HEATING_SYSTEMS.map((s) => {
                const on = spec.heating === s.id;
                const ev = evaluate(bm, { ...shown.pkg, heating: s.id }, prices, shown.res.ev.heatSource === "rc" ? shown.res.ev.heatKwh : null);
                return (
                  <button key={s.id} onClick={() => edit({ heating: s.id })} title={s.note}
                    style={{ textAlign: "left", padding: "8px 10px", border: `1.5px solid ${on ? "var(--accent)" : "var(--line)"}`, background: on ? "var(--accent-soft)" : "#fff", cursor: "pointer", borderRadius: 0 }}>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                      <b style={{ fontSize: 13 }}>{t(s.name)}</b>{s.id === BASE_SYSTEM && <span style={{ fontSize: 11, color: "var(--muted)" }}>{t("today")}</span>}
                      <span style={{ marginLeft: "auto", fontSize: 12.5, fontWeight: 600 }}>{s.id === BASE_SYSTEM ? "—" : sekShort(ev.investHeating)}</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>
                      {t(s.carrier === "district_heating" ? "District heating" : s.carrier === "electricity" ? "Electricity" : s.carrier)} · {t("seasonal efficiency {v}", { v: s.spf.base })} · {t("bought {k} MWh/yr", { k: fmtN(ev.deliveredKwh / 1000) })} · {t("energy {c}/yr", { c: sekShort(ev.opCostYr) })} · {t("life {y} yr", { y: s.lifetimeYr })}
                    </div>
                  </button>
                );
              })}
              <details style={{ marginTop: 6, fontSize: 12 }}>
                <summary style={{ cursor: "pointer", color: "var(--accent)" }}>{t("Energy prices")}</summary>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
                  {(["district_heating", "electricity", "biomass"] as const).map((k) => (
                    <NumField key={k} label={`${t(k === "district_heating" ? "District heating" : k === "electricity" ? "Electricity" : "Biomass")}, SEK/kWh`} value={hvacPrice(k)} step={0.05}
                      onChange={(v) => setCarrier("prices", k, v === defaultPrice(k) ? null : v)} width={150} />
                  ))}
                </div>
                <p style={{ margin: "6px 0 0", fontSize: 11, color: "var(--muted)" }}>{t("Defaults: Göteborg Energi district heating 2024–25 and SE3 retail electricity; CO₂ {dh} / {el} kg/kWh.", { dh: CARBON.district_heating, el: CARBON.electricity })}</p>
              </details>
            </div>
          )}

          {step === "vent" && (() => {
            const cost = plan.ftxCost ?? FTX.costSekPerM2;
            const sfpNow = bm.ventNow === "FTX" || bm.ventNow === "FT" ? 1.5 : bm.ventNow === "S" ? 0 : 0.6;
            const fans = Math.max(0, (1.5 - sfpNow) * 0.35 * bm.areaM2 / 1000 * 8760);
            const opts: [string, string, string][] = [
              ["", t("Keep today's ventilation"), t("Today: {v}", { v: bm.ventNow ?? t("unknown") })],
              ["FTX", t("New balanced ventilation with heat recovery (FTX)"), t("{c} SEK/m² heated area × {a} m² = {s} · fans {k} kWh/yr more · life {y} yr", { c: fmtN(cost), a: fmtN(bm.areaM2), s: sekShort(cost * bm.areaM2), k: fmtN(fans), y: FTX.lifeYr })],
            ];
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {opts.map(([v, title, sub]) => {
                  const on = (spec.ventilation ?? "") === v;
                  return (
                    <button key={v || "keep"} onClick={() => edit({ ventilation: v === "FTX" ? "FTX" : undefined })}
                      style={{ textAlign: "left", padding: "8px 10px", border: `1.5px solid ${on ? "var(--accent)" : "var(--line)"}`, background: on ? "var(--accent-soft)" : "#fff", cursor: "pointer", borderRadius: 0 }}>
                      <b style={{ fontSize: 13 }}>{title}</b>
                      <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>{sub}</div>
                    </button>
                  );
                })}
                <div style={{ marginTop: 6 }}>
                  <NumField label={t("Heat-recovery ventilation, SEK/m² (provisional)")} value={cost} step={50} min={0} width={230}
                    title={t(FTX.source)} onChange={(v) => { setFtxCost(v); setPlan({ ftxCost: v }); }} />
                  <p style={{ margin: "6px 0 0", fontSize: 11, color: "var(--warn)" }}>{t("Provisional: neither Wikells register has ventilation units. Replace with a quote.")}</p>
                </div>
              </div>
            );
          })()}

          {/* Back / Next, and one Save for everything changed in the steps. */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
            <button className="ft-btn" disabled={stepIdx === 0} onClick={() => setStep(STEPS[stepIdx - 1]!)}
              style={{ padding: "5px 12px", fontSize: 12.5, opacity: stepIdx === 0 ? 0.4 : 1 }}>← {t("Back")}</button>
            {dirty && <span style={{ fontSize: 12, color: "#a86a00" }}>{t("Unsaved changes")}</span>}
            {dirty && <button className="ft-btn" onClick={() => setDraft(null)} style={{ padding: "5px 12px", fontSize: 12.5 }}>{t("Discard")}</button>}
            <span style={{ marginLeft: "auto" }} />
            {stepIdx < STEPS.length - 1 && (
              <button className="ft-btn" onClick={() => setStep(STEPS[stepIdx + 1]!)} style={{ padding: "5px 12px", fontSize: 12.5 }}>
                {t("Next")}: {t(STEP_LABEL[STEPS[stepIdx + 1]!])} →</button>
            )}
            <button className="ft-btn ft-btn-primary" disabled={!dirty} onClick={saveDraft}
              style={{ padding: "5px 14px", fontSize: 12.5, opacity: dirty ? 1 : 0.45 }}
              title={isRef ? t("Saves your changes as your own scenario (applied to every building)") : undefined}>{t("Save scenario")}</button>
          </div>
          {isRef && <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 6 }}>{t("{s} is worked out for each building. Changing it here and saving makes it your own scenario.", { s: scenName(scenario) })}</div>}
        </div>
      </div>
    </Card>
  );
}

/* ── The sun and climate analyses: their settings, colour scale and what they say about the building ── */
function ClimateControls({ kind, busy, error, data, season, setSeason, sunDate, setSunDate, sunFrame, setSunFrame, outline }: {
  kind: ClimateKind; busy: boolean; error: string | null; data: unknown; season: Season; setSeason: (s: Season) => void;
  sunDate: string; setSunDate: (d: string) => void; sunFrame: number; setSunFrame: (n: number) => void; outline: [number, number][] | null;
}) {
  const t = useT();
  const SEASON_LABEL: Record<Season, string> = { year: "Whole year", summer: "Summer", equinox: "Spring and autumn", winter: "Winter" };
  const pill = (on: boolean) => ({ padding: "3px 8px", fontSize: 11.5, border: "1px solid var(--line-strong)", cursor: "pointer", borderRadius: 0,
    background: on ? "var(--accent)" : "#fff", color: on ? "#fff" : "var(--ink-2)" } as const);
  const bar = (ramp: keyof typeof RAMPS, lo: string, hi: string, unit: string) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11 }}>
      {lo}<span style={{ width: 140, height: 9, background: `linear-gradient(90deg, ${RAMPS[ramp].join(",")})`, border: "1px solid rgba(0,0,0,0.15)" }} />{hi} {unit}
    </span>
  );
  const engine: Record<ClimateKind, string> = {
    sun: "Direct sun on the ground, every half hour of the chosen day (sun position after Michalsky), shaded by the surrounding buildings.",
    surfaces: "Solar radiation on every roof and façade around the building: a sky of 145 patches from Gothenburg's typical-year weather, shaded by the buildings and the trees.",
    ground: "Solar radiation on the ground: a sky of 145 patches from Gothenburg's typical-year weather, shaded by the surrounding buildings.",
    comfort: "Outdoor thermal comfort (UTCI) from Gothenburg's typical-year weather, the sun and the shade of the buildings: the share of daytime hours that feel comfortable (9-26 °C UTCI).",
  };
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  let figures: React.ReactNode = null;
  if (data && kind === "sun") {
    const d = data as SunRes;
    const f = sunFrame > 0 ? d.frames[sunFrame - 1] : null;
    figures = <>
      <span>{f ? t("{t}: sun {a}° high from {az}° · {p} % of the ground in sun", { t: f.t, a: fmtN(f.alt), az: fmtN(f.az), p: fmtN((100 * f.lit.reduce((x, y) => x + y, 0)) / Math.max(1, f.lit.length)) })
        : t("On average {h} of {p} possible hours of direct sun on the ground around the building", { h: fmtN(mean(d.points.map((q) => q[2])), 1), p: fmtN(d.possible_hours, 1) })}</span>
      {!f && bar("sun", "0", fmtN(d.possible_hours, 1), t("hours"))}
    </>;
  } else if (data && kind === "surfaces" && outline) {
    const d = data as SurfRes, r = roofFigures(d.cells, outline, season);
    figures = <>
      {bar("rad", "0", fmtN(d.max[season]), "kWh/m²")}
      <span>{t("This building's roof: {v} kWh/m² on average", { v: r.roofMean != null ? fmtN(r.roofMean) : "—" })} · {t("façades")}: {r.dirs.map((x) => `${t(x.d)} ${x.kwh != null ? fmtN(x.kwh) : "—"}`).join(" · ")} kWh/m²</span>
      {season === "year" && <span>{t("Solar panels: {a} m² of the roof gets at least {m} kWh/m² a year - covering {c} % of it gives about {e} MWh of electricity a year ({eff} % modules, {pr} % system efficiency).",
        { a: fmtN(r.goodArea), m: PV.min, c: PV.cover * 100, e: fmtN(r.pvKwh / 1000, 1), eff: PV.eff * 100, pr: PV.pr * 100 })}</span>}
    </>;
  } else if (data && kind === "ground") {
    const d = data as GroundRes;
    figures = <>{bar("rad", "0", fmtN(d.max[season]), "kWh/m²")}<span>{t("On average {v} kWh/m² on the ground around the building", { v: fmtN(mean(d.radiation[season])) })}</span></>;
  } else if (data && kind === "comfort") {
    const d = data as ComfortRes;
    figures = <>{bar("comfort", "0", "100", "%")}<span>{t("On average {v} % of the {h} daytime hours are comfortable outdoors around the building", { v: fmtN(mean(d.comfort_pct[season])), h: fmtN(d.hours[season]) })}</span></>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5, marginBottom: 6, padding: "6px 8px", background: "rgba(22,33,31,0.03)", fontSize: 12 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        {kind === "sun" ? <>
          {([["2026-03-20", t("20 March")], ["2026-06-21", t("21 June")], ["2026-12-21", t("21 December")]] as const).map(([d, l]) => (
            <button key={d} onClick={() => setSunDate(d)} style={pill(sunDate === d)}>{l}</button>
          ))}
          <input type="date" value={sunDate} onChange={(e) => e.target.value && setSunDate(e.target.value)} style={{ fontSize: 11.5, padding: "2px 4px", border: "1px solid var(--line-strong)" }} />
          {!!(data as SunRes | null)?.frames?.length && <>
            <span style={{ marginLeft: 8, color: "var(--muted)" }}>{t("Time")}</span>
            <input type="range" min={0} max={(data as SunRes).frames.length} value={sunFrame} onChange={(e) => setSunFrame(Number(e.target.value))} style={{ width: 160, accentColor: "#1f5c4b" }} />
            <span style={{ minWidth: 70 }}>{sunFrame > 0 ? (data as SunRes).frames[sunFrame - 1]!.t : t("whole day")}</span>
          </>}
        </> : SEASONS.map((s) => <button key={s} onClick={() => setSeason(s)} style={pill(season === s)}>{t(SEASON_LABEL[s])}</button>)}
        {busy && <span style={{ color: "var(--muted)" }}><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Running the analysis…")}</span>}
        {error && <span style={{ color: "var(--warn)" }}>{t("The analysis failed: {e}", { e: error })}</span>}
      </div>
      {figures && <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", alignItems: "center", color: "var(--ink-2)" }}>{figures}</div>}
      <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{t(engine[kind])}</div>
    </div>
  );
}
