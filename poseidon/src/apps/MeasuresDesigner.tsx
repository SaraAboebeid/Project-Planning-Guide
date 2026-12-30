/* "Measures designer": one building's renovation designed BIM style (2026-12-10), laid out like
   Framtiden's renovation step "Materials and scenarios / Design in 3D"
   (framtiden/src/renovation/RenoScenarios.tsx): the building in 3D on the left (renovated parts in colour),
   on the right the renovation part by part - Walls · Roof · Ground floor · Windows · Heating.

   Walls, roof and ground floor: the existing construction (U today from the energy model, EPSM RC)
   plus added layers of Wikells material-register products (designer/layers.ts). Windows: complete
   window units from the same register (BSAB NSC.11x), any family and module size. Heating: the
   Wizard's heating systems, compared on the designed envelope.

   "Use for this building" saves the parts as measures (designer/designStore.ts) and writes them
   into the Wizard's choices for this building, so the Measures table, the energy model run, the
   optimiser's comparison, the staged plan and the report all use them. */
import { PvTab } from "./PvTab";
import { PV_KEY, centreOf, pvCode, pvOf, pvResult, seriesFor, usePvVersion, type PvSpec } from "../pv";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { PixelIcon } from "../icons/PixelIcon";
import type { Win } from "../desktop/wm";
import { useLang, locale } from "../i18n";
import { useStock } from "../useStock";
import { getSetting } from "../stockStore";
import { MEASURE_BY_CODE, type Measure, type MeasureComponent } from "../catalogue";
import { useCatalogueVersion } from "../catalogueStore";
import { price as hvacPrice, useHvacVersion } from "../hvacStore";
import { ASSUMPTIONS, BASE_SYSTEM, CARBON, DEFAULT_PRICES, HEATING_SYSTEMS, baselineEval, buildingModel, climateCheck, ddHeat, evaluate, type Prices } from "../analysis";
import { BBR_RENOVATION_U } from "../planner/serviceLifeSE";
import {
  referenceOption, registerInfo, registerLabourRate, registerProducts, registerWindows, windowMeasure,
  type WkWindowFamily, type WkWindowOption,
} from "../wikellsRegister";
import { type LayerPart, type LayerSpec } from "../designer/layerLib";
import { DEFAULT_SYSTEM, LAYER_PARTS, RENO_SYSTEMS, famIndex, figuresOf, layerMeasure, layersOfMeasure, sizeSystem, systemLayers, uAfterLayers } from "../designer/layers";
import { applyDesign, applyDesigns, type Choices } from "../designer/designStore";
import AssemblyEditor from "../designer/AssemblyEditor";
import BuildingBim3D, { type BimBuilding, type BimPart } from "../designer/BuildingBim3D";

type StepId = LayerPart | "Windows" | "Heating" | "PV";
// no Heating tab: district heating only (2026-12-15); solar panels on the roof (2026-12-30, user)
const STEPS: StepId[] = ["Walls", "Roof", "Floor", "Windows", "PV"];
const STEP_LABEL: Record<StepId, string> = { Walls: "Walls", Roof: "Roof", Floor: "Ground floor", Windows: "Windows", Heating: "Heating", PV: "Solar panels" };
const EXISTING_LABEL: Record<LayerPart, string> = { Walls: "Existing wall", Roof: "Existing roof / attic floor", Floor: "Existing ground floor" };
/* 3D colours: a part with a measure / without. */
const MEASURE_COL: Record<BimPart, [string, string]> = {
  Walls: ["#c96b2c", "#dcd9d0"], Windows: ["#2a78d6", "#aebdcc"], Roof: ["#7a5195", "#c9c5bc"], Floor: ["#1e7a4f", "#d2cec5"],
};

interface WinPick { family: string; module: string }
interface Draft { layers: Record<LayerPart, LayerSpec[]>; window: WinPick | null; heating: string; pv: PvSpec | null }

export default function MeasuresDesigner({ win }: { win: Win }) {
  return <DesignerBody rowId={String(win.props?.rowId ?? "")} initial={win.props?.initial as Partial<Record<string, string>> | undefined} />;
}

/** The designer itself: in its own window, or embedded in the Wizard's Measures step (embedded). */
/** Another building the saved design can be copied to, with what it has now (part → code). */
export interface CopyTarget { id: string; addr: string; chosen: Partial<Record<string, string>> }

export function DesignerBody({ rowId, initial: initialProp, embedded = false, others, proposal, onProposalEnd, scenarioName, no3d = false, extra, top, noHeader = false }: {
  rowId: string; initial?: Partial<Record<string, string>>; embedded?: boolean;
  /** Shown under the building's design summary - the Wizard's temporary-housing line (2026-12-29). */
  extra?: ReactNode;
  /** Above the part tabs - the Wizard's Optimise line (2026-12-29, user). */
  top?: ReactNode;
  /** The Wizard shows its own "Editing: …" line above (2026-12-29). */
  noHeader?: boolean;
  /** "Copy to other buildings…" (2026-12-14): the buildings the saved design can be copied to. */
  others?: CopyTarget[];
  /** The optimiser's package (part → code, "" = keep; Heating), shown as an UNSAVED design (2026-12-14). */
  proposal?: Partial<Record<string, string>>;
  /** Called when the proposal is saved or dropped. */
  onProposalEnd?: () => void;
  /** Where "Save" goes (2026-12-15, user: "don't know what I am adding to which scenario"):
      a scenario's name, or null/undefined = the plan. Shown above the building and on the button. */
  scenarioName?: string | null;
  /** Only the part editor, no 3D (the plan's and a scenario's editors side by side, 2026-12-15).
      With no3d and no scenarioName the design is saved in the PLAN even while a scenario is open. */
  no3d?: boolean;
}) {
  const saveTo = no3d && !scenarioName ? "plan" as const : "open" as const;
  const [, t] = useLang();
  const { data, rows, st } = useStock();
  const catVer = useCatalogueVersion();
  const hvacVer = useHvacVersion();
  const r = rows.find((x) => x.id === rowId) ?? null;
  const bm = useMemo(() => (r ? buildingModel(r.id, r.b.addr ?? r.id, r.rc) : null), [r]);
  const reg = registerInfo();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const products = useMemo(() => registerProducts(), [catVer]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const windows = useMemo(() => registerWindows(), [catVer]);
  const idx = useMemo(() => famIndex(products), [products]);
  const rate = registerLabourRate();
  const prices: Prices = useMemo(() => ({ district_heating: hvacPrice("district_heating"), electricity: hvacPrice("electricity"), biomass: hvacPrice("biomass") }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hvacVer]);

  /* What the building has now in the Wizard: the window's props (the Wizard's choice incl. its
     suggestion), else the saved choices. */
  const [saved, setSaved] = useState<Partial<Record<string, string>> | null>(initialProp ?? null);
  useEffect(() => {
    if (initialProp) return;
    void getSetting<Choices>("measures").then((c) => setSaved(c?.[rowId] ?? {}));
  }, [rowId, initialProp]);

  /** The Wizard's choice for each part as a draft (layers, a window family + module). */
  /* What the design starts from: the optimiser's proposal when there is one, else the saved choices. */
  const basis = proposal ?? saved;
  // the optimiser's proposals do not cover solar panels: keep the saved ones
  const savedPv = proposal && proposal[PV_KEY] !== undefined ? proposal[PV_KEY] : saved?.[PV_KEY];
  usePvVersion();   // re-render when a PVGIS result arrives
  const fromChoices = useMemo((): (Draft & { notes: string[] }) | null => {
    if (!basis || !reg.loaded) return null;
    const saved = basis;
    const notes: string[] = [];
    const layers = {} as Record<LayerPart, LayerSpec[]>;
    for (const p of LAYER_PARTS) {
      const code = saved[p];
      const m = code ? MEASURE_BY_CODE.get(code) : undefined;
      const ls = layersOfMeasure(m, p, products);
      if (m && !ls) notes.push(t("{p}: the Wizard's choice \"{m}\" is a complete new part, not layers - design layers here to replace it.", { p: t(STEP_LABEL[p]), m: m.label }));
      layers[p] = ls ?? [];
    }
    let window: WinPick | null = null;
    const wc = saved.Windows ? MEASURE_BY_CODE.get(saved.Windows) : undefined;
    if (wc?.window) window = { family: wc.window.family, module: wc.window.module };
    else if (wc) notes.push(t("Windows: the Wizard's choice \"{m}\" is not from the Wikells register.", { m: wc.label }));
    return { layers, window, heating: saved.Heating || BASE_SYSTEM, pv: pvOf(savedPv), notes };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [basis, savedPv, reg.loaded, products]);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [touched, setTouched] = useState<Set<StepId>>(new Set());
  useEffect(() => { if (fromChoices && !draft) setDraft({ layers: fromChoices.layers, window: fromChoices.window, heating: fromChoices.heating, pv: fromChoices.pv }); }, [fromChoices, draft]);
  const [step, setStep] = useState<StepId>("Walls");
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyPick, setCopyPick] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [sysOf, setSysOf] = useState<Record<LayerPart, string>>(DEFAULT_SYSTEM);
  const [ownU, setOwnU] = useState<Record<LayerPart, string>>({ Walls: "", Roof: "", Floor: "" });
  const [winFilter, setWinFilter] = useState<{ frame: string; maxU: string }>({ frame: "", maxU: "" });

  const edit = (s: StepId, p: Partial<Draft>) => {
    if (!draft) return;
    setDraft({ ...draft, ...p });
    setTouched((x) => new Set(x).add(s));
    setStatus(null);
  };
  const editLayers = (p: LayerPart, ls: LayerSpec[]) => edit(p, { layers: { ...draft!.layers, [p]: ls } });

  /* ── the window measure of the draft ── */
  const winFam = (w: WinPick | null): { f: WkWindowFamily; o: WkWindowOption } | null => {
    if (!w || !windows) return null;
    const f = windows.families.find((x) => x.family === w.family);
    const o = f?.options.find((x) => x.module === w.module) ?? (f ? referenceOption(f) : undefined);
    return f && o ? { f, o } : null;
  };
  const winMeasure = (w: WinPick | null): Measure | null => {
    const x = winFam(w); if (!x) return null;
    const wm = windowMeasure(x.f, x.o, rate);
    return MEASURE_BY_CODE.get(wm.code) ?? {
      code: wm.code, component: "Windows", group: "Your designs (Measures designer)", label: wm.label, u: wm.u,
      costPerM2: wm.costPerM2, co2PerM2: wm.co2PerM2, unit: "SEK/m² of window", meetsBbr: wm.u <= (BBR_RENOVATION_U.Windows ?? 0),
      source: "Wikells material register 2026",
      window: { family: x.f.family, module: x.o.module, w: x.o.w, h: x.o.h, costPerPiece: wm.costPerPiece, row: x.o.row },
    };
  };

  /** Each part's measure as it would be saved (untouched parts keep the Wizard's own code). */
  const partMeasures = useMemo(() => {
    const out: Partial<Record<MeasureComponent, Measure | null>> = {};
    if (!draft || !bm) return out;
    for (const p of LAYER_PARTS) {
      if (!touched.has(p) && basis?.[p] !== undefined) { out[p] = basis[p] ? MEASURE_BY_CODE.get(basis[p]!) ?? null : null; continue; }
      const u0 = bm.u0[p];
      out[p] = u0 != null ? layerMeasure(p, draft.layers[p], u0, idx, rate) : null;
    }
    out.Windows = !touched.has("Windows") && basis?.Windows !== undefined ? (basis.Windows ? MEASURE_BY_CODE.get(basis.Windows) ?? null : null) : winMeasure(draft.window);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, bm, touched, basis, idx, rate, catVer]);

  if (!r) return <div className="window-body"><div className="hint">{rows.length ? t("This building is no longer on the list.") : t("Loading…")}</div></div>;
  if (!bm) return <div className="window-body"><div className="hint">{t("Waiting for the energy model of this building (EPSM RC) - it gives today's U-values and areas.")}</div></div>;
  if (!draft) return <div className="window-body"><div className="hint">{t("Loading the Wikells register…")}</div></div>;

  const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const sek = (v: number) => (Math.abs(v) >= 1e6 ? `${nf(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${nf(v / 1e3)} kSEK` : `${nf(v)} SEK`);
  const uAfterOf = (c: MeasureComponent): number | null => {
    const u0 = bm.u0[c];
    if (u0 == null) return null;
    if (c === "Windows") { const w = partMeasures.Windows; return w ? Math.min(u0, w.u) : u0; }
    return touched.has(c) ? (draft.layers[c as LayerPart].length ? uAfterLayers(u0, draft.layers[c as LayerPart], c as LayerPart) : u0)
      : partMeasures[c] ? 1 / (1 / u0 + (partMeasures[c]!.addR ?? 0)) : u0;
  };
  const hasMeasure = (c: MeasureComponent) => !!partMeasures[c];

  /* ── the 3D model ── */
  const rc = r.rc!;
  const wallA = rc.wall_area_m2 ?? 0, winA = rc.window_area_m2 ?? 0;
  const color = Object.fromEntries((["Walls", "Windows", "Roof", "Floor"] as BimPart[]).map((c) => [c,
    MEASURE_COL[c][hasMeasure(c) ? 0 : 1]])) as Record<BimPart, string>;
  const outlines = (data?.buildings ?? []).filter((b) => r.ids.includes(b.id) && b.poly?.length > 2);
  const floors = rc.floors_used ?? Number(r.v.floors) ?? 3;
  // each outline with its own energy-model height and floors (a row can join several blocks)
  const bim: BimBuilding[] = outlines.map((b) => {
    const own = st.rc?.[b.id];
    const fl = own?.floors_used ?? (floors || 3);
    return {
      id: b.id, label: r.b.addr ?? r.id, outline: b.poly, color,
      heightM: own?.height_used ?? rc.height_used ?? (Number(r.v.height_m) || fl * 3),
      floors: fl, windowShare: wallA + winA > 0 ? winA / (wallA + winA) : 0.2,
      shared: own?.party_walls ?? undefined,
    };
  });
  const partName = (c: BimPart) => t(c === "Floor" ? "Ground floor" : c);

  /* ── the building's figures with the design ── */
  const uNew: Partial<Record<MeasureComponent, number>> = {};
  let invEnv = 0, co2Env = 0;
  for (const c of ["Walls", "Roof", "Floor", "Windows"] as MeasureComponent[]) {
    const m = partMeasures[c];
    if (!m) continue;
    const u = uAfterOf(c); if (u != null) uNew[c] = u;
    invEnv += m.costPerM2 * bm.partArea[c]; co2Env += (m.co2PerM2 ?? 0) * bm.partArea[c];
  }
  const heatAfter = ddHeat(bm, uNew);
  const base = baselineEval(bm, prices);
  const evalSys = (id: string) => evaluate(bm, { envelope: {}, heating: id }, prices, heatAfter);
  const ev = evalSys(draft.heating);
  const invest = invEnv + ev.investHeating;   // + solar panels below, once their size is known
  /** A part the proposal changes compared with what is saved (shown as unsaved). */
  const proposed = (s: StepId) => !!proposal && s !== "PV" && (s === "Heating"
    ? (proposal.Heating || BASE_SYSTEM) !== (saved?.Heating || BASE_SYSTEM)
    : (proposal[s] || "") !== (saved?.[s] || ""));
  const changed = (s: StepId) => touched.has(s) || proposed(s);
  const unsaved = touched.size > 0 || !!proposal;
  /** Has the design anything in it (a part with a measure, or a new heating system)? */
  const anything = (["Walls", "Roof", "Floor", "Windows"] as MeasureComponent[]).some((c) => partMeasures[c]) || draft.heating !== BASE_SYSTEM || !!draft.pv;
  /* ── solar panels: the system's figures once PVGIS has answered ── */
  const centre = centreOf(outlines[0]?.poly);
  const pvEntry = draft.pv && centre ? seriesFor(centre.lat, centre.lon, draft.pv) : undefined;
  const pvRes = draft.pv && pvEntry?.state === "ok"
    ? pvResult(draft.pv, bm.partArea.Roof, bm.areaM2, pvEntry.series, ASSUMPTIONS.studyPeriodYr.value, ASSUMPTIONS.discountRate.value, CARBON.electricity, prices.electricity / DEFAULT_PRICES.electricity)
    : null;

  async function use() {
    if (!draft || !r) return;
    setBusy(true);
    try {
      const parts: Record<string, string> = { Heating: draft.heating, [PV_KEY]: pvCode(draft.pv) };
      const made: Measure[] = [];
      for (const c of ["Walls", "Roof", "Floor", "Windows"] as MeasureComponent[]) {
        const m = partMeasures[c] ?? null;
        parts[c] = m?.code ?? "";
        if (m && (m.code.startsWith("ds:") || !MEASURE_BY_CODE.get(m.code))) made.push(m);
      }
      const next = await applyDesign(r.id, parts, made, saveTo);
      setSaved(next[r.id] ?? parts);
      setTouched(new Set());
      onProposalEnd?.();
      setStatus({ ok: true, text: scenarioName
        ? t("Saved in \"{name}\" for {a}. Main is unchanged.", { name: scenarioName, a: r.b.addr ?? r.id })
        : t("Saved in Main for {a}.", { a: r.b.addr ?? r.id }) });
    } catch (e) {
      setStatus({ ok: false, text: t("Could not save: {e}", { e: String((e as Error).message ?? e) }) });
    } finally { setBusy(false); }
  }
  const reset = () => { if (proposal) { onProposalEnd?.(); return; } if (fromChoices) { setDraft({ layers: fromChoices.layers, window: fromChoices.window, heating: fromChoices.heating, pv: fromChoices.pv }); setTouched(new Set()); setStatus(null); } };

  /* ── copy the SAVED design to other buildings: only the parts it renovates ── */
  const PART_NAME: Record<string, string> = { Walls: "walls", Roof: "roof", Floor: "ground floor", Windows: "windows", Heating: "heating system", PV: "solar panels" };
  const copyParts: Record<string, string> = {};
  for (const c of ["Walls", "Roof", "Floor", "Windows"]) if (saved?.[c] && MEASURE_BY_CODE.get(saved[c]!)) copyParts[c] = saved[c]!;
  if (saved?.Heating && saved.Heating !== BASE_SYSTEM) copyParts.Heating = saved.Heating;
  if (saved?.[PV_KEY]) copyParts[PV_KEY] = saved[PV_KEY]!;   // the same roof share and settings, sized to each roof
  const canCopy = !!Object.keys(copyParts).length && !unsaved;
  const copyRows = !copyOpen ? [] : (others ?? []).filter((o) => o.id !== rowId).map((o) => {
    const orow = rows.find((x) => x.id === o.id);
    const obm = orow ? buildingModel(o.id, o.addr, orow.rc) : null;
    const parts: Record<string, string> = {};
    const notes: { text: string; warn: boolean }[] = [];
    for (const [c, code] of Object.entries(copyParts)) {
      if (c !== "Heating" && c !== PV_KEY && obm && (obm.u0[c as MeasureComponent] == null || obm.partArea[c as MeasureComponent] <= 0)) {
        notes.push({ text: t("no {p} in the energy model - not copied", { p: t(PART_NAME[c]!) }), warn: false });
        continue;
      }
      parts[c] = code;
      if (o.chosen[c] && o.chosen[c] !== code) notes.push({ text: t("replaces its own {p}", { p: t(PART_NAME[c]!) }), warn: true });
    }
    let goal: { cut: number; ok: boolean } | null = null;
    if (obm) {
      const merged: Partial<Record<string, string>> = { ...o.chosen, ...parts };
      const envelope = Object.fromEntries((["Walls", "Roof", "Floor", "Windows"] as MeasureComponent[])
        .filter((c) => merged[c] && MEASURE_BY_CODE.get(merged[c]!)).map((c) => [c, merged[c]!]));
      const e = evaluate(obm, { envelope, heating: merged.Heating || BASE_SYSTEM }, prices);
      const cc = climateCheck(obm, e);
      goal = { cut: cc.cutPct, ok: cc.meets };
    }
    return { o, parts, notes, goal, waiting: !obm };
  });
  async function copyNow() {
    setBusy(true);
    try {
      const todo = copyRows.filter((x) => copyPick.has(x.o.id) && Object.keys(x.parts).length);
      await applyDesigns(Object.fromEntries(todo.map((x) => [x.o.id, x.parts])), [], saveTo);
      setStatus({ ok: true, text: t("Copied to {n} buildings.", { n: todo.length }) });
      setCopyOpen(false); setCopyPick(new Set());
    } catch (e) {
      setStatus({ ok: false, text: t("Could not save: {e}", { e: String((e as Error).message ?? e) }) });
    } finally { setBusy(false); }
  }

  return (
    <div className={embedded ? undefined : "window-body"} style={{ display: "flex", flexDirection: "row", gap: 6, overflow: "hidden", ...(embedded ? { flex: 1, minHeight: 0, minWidth: 0 } : {}) }}>
      {/* ── left: the building in 3D ── */}
      {!no3d && <div className="col" style={{ flex: "1.15 1 0", minWidth: 320, gap: 4 }}>
        {embedded && !noHeader && (
          <div style={{ padding: "3px 6px", border: "2px solid #000", background: scenarioName ? "#fff" : "var(--face)", fontWeight: "bold" }}>
            {scenarioName
              ? t("You are designing in \"{name}\". Saving changes the branch only - Main stays as it is.", { name: scenarioName })
              : t("You are designing in Main. Saving changes Main.")}
          </div>
        )}
        <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
          <b>{r.b.addr ?? r.id}</b>
          <span className="small muted">{t("{a} m² heated · built {y}", { a: nf(bm.areaM2), y: r.b.year ?? "?" })}</span>
        </div>
        <div className="sunken-panel grow" style={{ padding: 0, minHeight: 260, overflow: "hidden", position: "relative" }}>
          {bim.length ? (
            <BuildingBim3D buildings={bim}
              picked={step === "Heating" ? null : step === "PV" ? "Roof" : (step as BimPart)} onPick={(p) => setStep(p)}
              partLabel={{ Walls: partName("Walls"), Windows: partName("Windows"), Roof: partName("Roof"), Floor: partName("Floor") }}
              sharedLabel={t("Wall shared with the next entrance or building: no heat lost through it, no windows")} />
          ) : <div className="hint" style={{ margin: 8 }}>{t("No outline for this building on the map.")}</div>}
        </div>
        <div className="small row" style={{ flexWrap: "wrap", gap: "2px 10px" }}>
          {(["Walls", "Windows", "Roof", "Floor"] as BimPart[]).map((k) => <span key={k} className="row" style={{ gap: 3 }}><span style={{ width: 10, height: 10, background: MEASURE_COL[k][0], border: "1px solid #808080" }} />{partName(k)}</span>)}
          <span className="row" style={{ gap: 3 }}><span style={{ width: 10, height: 10, background: "#dcd9d0", border: "1px solid #808080" }} />{t("no measure")}</span>
          {bim.some((b) => b.shared?.length) && <span className="row" style={{ gap: 3 }} title={t("Wall shared with the next entrance or building: no heat lost through it, no windows")}>
            <span style={{ width: 10, height: 10, background: "#7d7d7d", opacity: 0.5, border: "1px solid #808080" }} />{t("shared wall")}</span>}
        </div>
        <div className="small muted">{t("Built from the building's outline and the energy model's floors, height and window share. Click a wall, window, roof or floor to work on it; drag to turn, scroll to zoom.")}</div>
      </div>}

      {/* ── right: the renovation part by part ── */}
      <div className="col" style={{ flex: "1 1 0", minWidth: no3d ? 0 : 470, gap: 0, minHeight: 0 }}>
        {no3d && !noHeader && (
          <div style={{ padding: "3px 6px", marginBottom: 4, border: "2px solid #000", background: scenarioName ? "#fff" : "var(--face)", fontWeight: "bold" }}>
            {scenarioName ? t("\"{name}\" - saving changes this branch only", { name: scenarioName }) : t("MAIN - saving changes Main")}
          </div>
        )}
        {top}
        <div className="tabs">
          {STEPS.map((s, i) => (
            <button key={s} className={`tab${step === s ? " on" : ""}`} onClick={() => setStep(s)}>{i + 1} {t(STEP_LABEL[s])}{changed(s) ? " ●" : ""}</button>
          ))}
        </div>
        <div className="tab-panel col" style={{ gap: 6, ...(no3d ? { flex: 1, minHeight: 0, overflowY: "auto" } : {}) }}>
          {!products && reg.loaded && <div className="hint small">{reg.error ? t(reg.error) : t("The Wikells material register is not available.")}</div>}
          {fromChoices?.notes.map((n, i) => <div key={i} className="hint small">{n}</div>)}

          {(step === "Walls" || step === "Roof" || step === "Floor") && (() => {
            const p = step;
            const u0 = bm.u0[p];
            if (u0 == null || bm.partArea[p] <= 0) return <div className="hint">{t("The energy model has no {p} for this building.", { p: t(STEP_LABEL[p]).toLowerCase() })}</div>;
            const ls = draft.layers[p];
            const target = BBR_RENOVATION_U[p]!;
            const systems = RENO_SYSTEMS.filter((s) => s.part === p);
            const sys = systems.find((s) => s.id === sysOf[p]) ?? systems[0]!;
            const sizeTo = (u: number) => { const x = sizeSystem(sys, u0, u, products); editLayers(p, x ?? []); };
            const f = ls.length ? figuresOf(u0, ls, p, idx, rate) : null;
            return <>
              <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
                <span className="small muted" title={t("A starting point: fills in the layers below (sized to the regulations' U-value), which you can then change. The optimiser in the Wizard picks whole packages instead.")}>{t("Start from:")}</span>
                {systems.map((s) => (
                  <button key={s.id} className={`btn mini${sys.id === s.id && ls.length ? " pressed" : ""}`} title={t(s.note)}
                    onClick={() => { setSysOf({ ...sysOf, [p]: s.id }); editLayers(p, sizeSystem(s, u0, target, products) ?? systemLayers(s, products)); }}>{t(s.label)}</button>
                ))}
                <button className={`btn mini${!ls.length ? " pressed" : ""}`} onClick={() => editLayers(p, [])}>{t("No change")}</button>
              </div>
              <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
                <span className="small muted">{t("Size the insulation of \"{s}\" to", { s: t(sys.label) })}</span>
                <button className="btn mini" onClick={() => sizeTo(target)}>{t("the building regulations (U {u})", { u: target })}</button>
                <input className="field" style={{ width: 54, minHeight: 18 }} placeholder="U" value={ownU[p]} onChange={(e) => setOwnU({ ...ownU, [p]: e.target.value })} />
                <button className="btn mini" disabled={!(Number(ownU[p].replace(",", ".")) > 0)} onClick={() => sizeTo(Number(ownU[p].replace(",", ".")))}>{t("Size to this U")}</button>
              </div>
              <AssemblyEditor key={`${p}`} part={p} layers={ls} onChange={(x) => editLayers(p, x)} u0={u0} existingLabel={t(EXISTING_LABEL[p])}
                target={target} products={products} idx={idx} rate={rate} />
              <div className="sunken-panel small" style={{ background: "#fff", padding: "3px 6px" }}>
                {f
                  ? t("On this building: {a} m² × {c} SEK/m² = {s} · embodied {co} t CO₂e · U {u0} → {u}", { a: nf(bm.partArea[p]), c: nf(f.costM2), s: sek(f.costM2 * bm.partArea[p]), co: nf((f.co2M2 * bm.partArea[p]) / 1000, 1), u0: u0.toFixed(2), u: f.u.toFixed(3) })
                  : t("Left as it is: U {u0} ({a} m²).", { u0: u0.toFixed(2), a: nf(bm.partArea[p]) })}
                {p === "Floor" && <span className="muted"> {t("(area = the building's footprint)")}</span>}
              </div>
            </>;
          })()}

          {step === "Windows" && (
            <WindowsTab u0={bm.u0.Windows} area={bm.partArea.Windows} windows={windows} rate={rate}
              value={touched.has("Windows") ? draft.window : (partMeasures.Windows?.window ? { family: partMeasures.Windows.window.family, module: partMeasures.Windows.window.module } : null)}
              onChange={(w) => edit("Windows", { window: w })} filter={winFilter} setFilter={setWinFilter} />
          )}

          {step === "Heating" && (
            <div className="col" style={{ gap: 4 }}>
              <div className="small">{t("The heating system, compared on the envelope you designed (heat need after the envelope work ≈ {h} MWh a year; estimate - the Wizard re-runs the energy model when you use the design).", { h: nf(heatAfter / 1000, 1) })}</div>
              <div className="sunken-panel" style={{ padding: 0 }}>
                <table className="list sheet">
                  <thead><tr><th /><th>{t("Heating system")}</th><th className="num">{t("Investment")}</th><th className="num">{t("Energy cost, SEK/yr")}</th><th className="num">{t("t CO₂/yr")}</th></tr></thead>
                  <tbody>
                    {HEATING_SYSTEMS.map((s) => {
                      const e = evalSys(s.id);
                      return (
                        <tr key={s.id} onClick={() => edit("Heating", { heating: s.id })} className={draft.heating === s.id ? "sel" : undefined}>
                          <td><input type="radio" checked={draft.heating === s.id} onChange={() => edit("Heating", { heating: s.id })} /></td>
                          <td title={t(s.note)}>{t(s.name)}{s.provisional ? " *" : ""}</td>
                          <td className="num">{sek(e.investHeating)}</td>
                          <td className="num">{nf(e.opCostYr)}</td>
                          <td className="num">{nf(e.opCarbonYr / 1000, 1)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="small muted">{t("Prices and heating-system costs as in the Wizard (Material Bank window). * = provisional cost.")}</div>
            </div>
          )}

          {step === "PV" && (
            <PvTab spec={draft.pv} onChange={(pv) => edit("PV", { pv })} roofM2={bm.partArea.Roof} heatedM2={bm.areaM2} centre={centre} elPrice={prices.electricity} />
          )}

          {/* ── the whole building with this design ── */}
          <fieldset className="group" style={{ marginTop: "auto" }}>
            {proposal && (
              <div className="small row notice-bar" style={{ marginBottom: 4, whiteSpace: "normal", alignItems: "flex-start" }}>
                <PixelIcon name="warning" size={16} />
                <span><b>{t("Optimiser suggestion - not saved yet.")}</b> {t("Parts marked ● differ from what is saved. Change anything you like, then press the save button to keep it, or drop the suggestion.")}</span>
              </div>
            )}
            <legend>{t("This building with the design")}</legend>
            {!anything ? (
              <div className="small muted" style={{ padding: "4px 2px" }}>
                {t("Nothing chosen yet. Pick a part above (walls, roof, ground floor or windows), add what you want to do, and press the save button. Parts you leave alone are not renovated - you can do only the roof, for example.")}
              </div>
            ) : <>
            <table className="list sheet small">
              <thead><tr><th>{t("Part")}</th><th>{t("Measure")}</th><th className="num">U</th><th className="num">m²</th><th className="num">{t("Cost")}</th></tr></thead>
              <tbody>
                {(["Walls", "Roof", "Floor", "Windows"] as MeasureComponent[]).filter((c) => partMeasures[c]).map((c) => {
                  const m = partMeasures[c];
                  const u0 = bm.u0[c], u = uAfterOf(c);
                  return (
                    <tr key={c} onClick={() => setStep(c)} style={{ cursor: "pointer" }}>
                      <td>{t(STEP_LABEL[c])}{changed(c) ? " ●" : ""}</td>
                      <td style={{ maxWidth: 230, overflow: "hidden", textOverflow: "ellipsis" }} title={m?.label}>{m ? m.label : <span className="muted">{t("no measure")}</span>}</td>
                      <td className="num" style={{ color: m && u != null && u <= (BBR_RENOVATION_U[c] ?? 0) + 1e-9 ? "var(--good)" : undefined }}>{u0?.toFixed(2) ?? "–"}{m && u != null ? ` → ${u.toFixed(2)}` : ""}</td>
                      <td className="num">{nf(bm.partArea[c])}</td>
                      <td className="num">{m ? sek(m.costPerM2 * bm.partArea[c]) : "–"}</td>
                    </tr>
                  );
                })}
                {draft.pv && <tr onClick={() => setStep("PV")} style={{ cursor: "pointer" }}><td>{t("Solar panels")}{changed("PV") ? " ●" : ""}</td>
                  <td colSpan={2}>{pvRes ? t("{k} kWp · {m} MWh a year", { k: nf(pvRes.kwp, 1), m: nf(pvRes.productionKwh / 1000, 1) }) : t("{p} % of the roof", { p: draft.pv.roofPct })}</td>
                  <td className="num">{nf((bm.partArea.Roof * draft.pv.roofPct) / 100)}</td><td className="num">{pvRes ? sek(pvRes.investSek) : "…"}</td></tr>}
                {draft.heating !== BASE_SYSTEM && <tr><td>{t("Heating")}{changed("Heating") ? " ●" : ""}</td><td colSpan={3}>{t(HEATING_SYSTEMS.find((s) => s.id === draft.heating)?.name ?? draft.heating)}</td><td className="num">{ev.investHeating ? sek(ev.investHeating) : "–"}</td></tr>}
              </tbody>
            </table>
            <div className="row small" style={{ flexWrap: "wrap", gap: "2px 12px", marginTop: 4 }}>
              <span>{t("Investment")}: <b>{sek(invest + (pvRes?.investSek ?? 0))}</b>{draft.pv && !pvRes ? <span className="muted"> {t("+ solar panels (waiting for PVGIS)")}</span> : null}</span>
              {pvRes && <span>{t("Solar electricity")}: <b>{nf(pvRes.productionKwh / 1000, 1)}</b> MWh/{t("yr")}, {t("worth")} <b>{sek(pvRes.saveSekYr)}</b>/{t("yr")}</span>}
              <span>{t("Space heating")}: {nf(bm.heat0 / 1000, 1)} → <b>≈ {nf(heatAfter / 1000, 1)}</b> MWh/{t("yr")}</span>
              <span>{t("Energy cost")}: {nf(base.opCostYr)} → <b>{nf(ev.opCostYr)}</b> SEK/{t("yr")}</span>
              <span title={t("Materials as installed, plus the heating plant including its replacements")}>{t("Embodied carbon")}: <b>{nf((co2Env + ev.embodiedHeatingKg) / 1000, 1)}</b> t CO₂e</span>
            </div>
            </>}
            {extra}
            <div className="row" style={{ marginTop: 6, flexWrap: "wrap" }}>
              <button className="btn default" disabled={busy || (!anything && !unsaved)} onClick={() => void use()}>{busy ? t("Saving…") : scenarioName ? t("Save in \"{name}\"", { name: scenarioName }) : embedded ? t("Save in Main") : t("Use for this building")}</button>
              <button className="btn" disabled={!unsaved} onClick={reset}>{proposal ? t("Drop the suggestion") : t("Undo changes")}</button>
              {others && others.length > 1 && (
                <button className={`btn${copyOpen ? " pressed" : ""}`} disabled={!canCopy && !copyOpen}
                  title={canCopy ? t("Copy the parts this design renovates to other buildings") : t("Save the design first (the save button); only a saved design can be copied")}
                  onClick={() => { setCopyOpen(!copyOpen); setCopyPick(new Set()); }}>{t("Copy to other buildings…")}</button>
              )}
              {status && <span className="small" style={{ color: status.ok ? "var(--good)" : "var(--bad)", fontWeight: "bold" }}>{status.text}</span>}
            </div>
            {copyOpen && (
              <div className="sunken-panel" style={{ marginTop: 6, padding: 4, background: "#fff" }}>
                <div className="small" style={{ whiteSpace: "normal", marginBottom: 4 }}>
                  {t("Copies only what this design renovates ({parts}); everything else on the other buildings stays as it is. Costs and the climate goal are worked out for each building.",
                    { parts: Object.keys(copyParts).map((c) => t(PART_NAME[c]!)).join(", ") })}
                </div>
                <table className="list sheet small">
                  <thead><tr><th /><th>{t("Building")}</th><th className="num" title={t("Cut in primary energy from today after copying (quick estimate); the goal is −{c} %", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Climate goal after")}</th><th>{t("Check")}</th></tr></thead>
                  <tbody>
                    {copyRows.map((x) => (
                      <tr key={x.o.id} style={{ cursor: "pointer" }} onClick={() => { const n = new Set(copyPick); if (n.has(x.o.id)) n.delete(x.o.id); else n.add(x.o.id); setCopyPick(n); }}>
                        <td><input type="checkbox" readOnly checked={copyPick.has(x.o.id)} disabled={!Object.keys(x.parts).length} /></td>
                        <td>{x.o.addr}</td>
                        <td className="num" style={{ fontWeight: "bold", color: x.goal ? (x.goal.ok ? "var(--good)" : "#a00000") : undefined }}>{x.goal ? `−${nf(Math.max(0, x.goal.cut))} %` : "–"}</td>
                        <td style={{ whiteSpace: "normal" }}>
                          {x.waiting && <span className="muted">{t("waiting for the energy model")}</span>}
                          {x.notes.map((n, i) => <div key={i} style={{ color: n.warn ? "#8a5a00" : undefined }} className={n.warn ? undefined : "muted"}>{n.warn ? "⚠ " : ""}{n.text}</div>)}
                          {!x.waiting && !x.notes.length && <span className="muted">{t("ok")}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="row" style={{ marginTop: 4 }}>
                  <button className="btn mini" onClick={() => setCopyPick(new Set(copyRows.filter((x) => Object.keys(x.parts).length).map((x) => x.o.id)))}>{t("All")}</button>
                  <button className="btn mini" onClick={() => setCopyPick(new Set())}>{t("None")}</button>
                  <span className="grow" />
                  <button className="btn default" disabled={busy || !copyPick.size} onClick={() => void copyNow()}>{t("Copy to {n} buildings", { n: copyPick.size })}</button>
                  <button className="btn" onClick={() => setCopyOpen(false)}>{t("Cancel")}</button>
                </div>
              </div>
            )}
            <div className="small muted" style={{ marginTop: 4 }}>
              {t("Areas are the ones the energy model used (walls, windows, roof; the ground floor = the footprint). Space heating after is a degree-day estimate anchored on the energy model; the Wizard runs the energy model with the new U-values. Not priced: scaffolding, demolition, the battens of a ventilated gap.")}
            </div>
          </fieldset>
        </div>
      </div>
    </div>
  );
}

/* ── Windows: the Wikells register's complete window units ── */
function WindowsTab({ u0, area, windows, rate, value, onChange, filter, setFilter }: {
  u0: number | null; area: number; windows: ReturnType<typeof registerWindows>; rate: number;
  value: WinPick | null; onChange: (w: WinPick | null) => void;
  filter: { frame: string; maxU: string }; setFilter: (f: { frame: string; maxU: string }) => void;
}) {
  const [, t] = useLang();
  const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const [modOf, setModOf] = useState<Record<string, string>>({});
  if (!windows) return <div className="hint">{t("The Wikells register windows are not available on this server; the Wizard's Measures table uses the Sektionsdata windows instead.")}</div>;
  const frames = [...new Set(windows.families.map((f) => f.frame))].sort();
  const maxU = Number(filter.maxU.replace(",", "."));
  const fams = windows.families.filter((f) => (!filter.frame || f.frame === filter.frame) && (!(maxU > 0) || f.u <= maxU + 1e-9));
  const target = BBR_RENOVATION_U.Windows ?? 1.2;
  const sel = value ? windows.families.find((f) => f.family === value.family) : undefined;
  const selO = sel ? sel.options.find((o) => o.module === value!.module) ?? referenceOption(sel) : undefined;
  const selM = sel && selO ? windowMeasure(sel, selO, rate) : null;
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="small">{t("Complete windows from the Wikells material register 2026 (installed, excl. VAT; price per piece + Wikells' overheads, per m² of window = ÷ the module's area). Module 12x12 = 1.2 × 1.2 m.")}</div>
      <div className="row small" style={{ flexWrap: "wrap" }}>
        <span>{t("Today")}: U {u0?.toFixed(2) ?? "?"} W/m²K · {nf(area)} m² {t("of windows")}</span>
        <span className="right" />
        <label>{t("Frame")} <select className="field" value={filter.frame} onChange={(e) => setFilter({ ...filter, frame: e.target.value })}>
          <option value="">{t("all")}</option>{frames.map((f) => <option key={f} value={f}>{t(f)}</option>)}</select></label>
        <label>{t("U at most")} <input className="field" style={{ width: 44 }} value={filter.maxU} onChange={(e) => setFilter({ ...filter, maxU: e.target.value })} /></label>
        <button className={`btn mini${!value ? " pressed" : ""}`} onClick={() => onChange(null)}>{t("Keep the windows")}</button>
      </div>
      <div className="sunken-panel" style={{ padding: 0, maxHeight: 300, overflow: "auto" }}>
        <table className="list sheet">
          <thead><tr><th /><th>{t("Window")}</th><th className="num">U</th><th>{t("Module")}</th><th className="num">SEK/m²</th><th className="num">kg CO₂e/m²</th></tr></thead>
          <tbody>
            {fams.map((f) => {
              const on = value?.family === f.family;
              const mod = on ? value!.module : modOf[f.family] ?? referenceOption(f).module;
              const o = f.options.find((x) => x.module === mod) ?? referenceOption(f);
              const m = windowMeasure(f, o, rate);
              const pick = (module: string) => onChange({ family: f.family, module });
              return (
                <tr key={f.family} className={on ? "sel" : undefined} onClick={() => pick(o.module)} title={f.subheading}>
                  <td><input type="radio" checked={on} onChange={() => pick(o.module)} /></td>
                  <td style={{ whiteSpace: "normal", minWidth: 150 }}>{f.label.split(", ").map((x) => t(x)).join(", ")}</td>
                  <td className="num" style={{ color: on ? undefined : f.u <= target ? "var(--good)" : undefined, fontWeight: f.u <= target ? "bold" : undefined }}>{f.u}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <select className="field" style={{ minHeight: 18, width: 108 }} value={o.module}
                      onChange={(e) => { setModOf({ ...modOf, [f.family]: e.target.value }); if (on) pick(e.target.value); }}>
                      {f.options.map((x) => <option key={`${x.module}-${x.row}`} value={x.module}>{x.module} ({nf(x.area_m2, 2)} m²)</option>)}
                    </select>
                  </td>
                  <td className="num">{nf(m.costPerM2)}</td>
                  <td className="num">{m.co2PerM2 == null ? "–" : nf(m.co2PerM2, 1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selM && selO && (
        <div className="sunken-panel small" style={{ background: "#fff", padding: "3px 6px", lineHeight: 1.5 }}>
          <div><b>{selM.label.split(", ").map((x) => t(x)).join(", ")}</b> <span className="muted">({selO.name}, {t("row")} {selO.row})</span></div>
          <div>U {selM.u} W/m²K · {nf(selM.costPerPiece)} SEK/{t("piece")} = {nf(selM.costPerM2)} SEK/m² × {nf(area)} m² = <b>{nf(selM.costPerM2 * area)} SEK</b> (≈ {nf(area / selO.area_m2)} {t("windows of this size")})</div>
          {selM.co2PerM2 != null && <div>{t("Embodied carbon")}: {nf(selM.co2PerM2, 1)} kg CO₂e/m² = {nf((selM.co2PerM2 * area) / 1000, 1)} t</div>}
          <div style={{ color: selM.u <= target ? "var(--good)" : "var(--bad)", fontWeight: "bold" }}>
            {selM.u <= target ? t("Meets the renovation requirement of the building regulations (U ≤ {u})", { u: target }) : t("Does not meet the renovation requirement of the building regulations (U ≤ {u})", { u: target })}</div>
          <div className="muted">{t("Window area from the energy model. The whole window area is priced at this module's price per m²; real windows come in several sizes.")}</div>
        </div>
      )}
    </div>
  );
}
