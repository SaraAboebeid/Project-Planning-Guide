/* Framtiden AB → Climate goal (2026-12-08): choose buildings (one, a group, the whole portfolio),
   compare which parts to renew (windows, walls, roof, ground floor, ventilation - or sets of them)
   on energy and cost saved, carbon saved, investment, embodied carbon and payback, against
   Gothenburg's goal per building; test the plan with today's and future weather (heating, peak and
   the cooling need it brings); flag investments above the decision limit. Method: climate.ts. */
import { useEffect, useMemo, useState } from "react";
import type { LatLngBoundsExpression } from "leaflet";
import { AlertTriangle, Loader2, MousePointerClick, PenLine, RotateCcw, Search, Settings2, Thermometer, X } from "lucide-react";
import { useT } from "@planner/i18n";
import { useLayerPrices, useWikellsProducts } from "../newdev/layerPrices";
import { CLASSES, NO_CLASS, type Declaration, type MapBuilding, type Portfolio, type Property } from "./portfolioData";
import PortfolioMap, { boundsOf, insideRing, type ChooseMode } from "./PortfolioMap";
import ClassBadge from "./ClassBadge";
import PeakChart, { type PeakRow } from "./PeakChart";
import RentPanel from "./RentPanel";
import {
  DEFAULTS, OPTIONS, SOURCES, allOptions, coolRises, evaluate, pet, toBm, total, typicalClimate, weatherOf,
  type Assumptions, type Bm, type ClimDecl, type ClimateFile, type OptionId, type RawModel, type Result,
} from "./climate";

const STORE = "ft-portfolio-assumptions";
const loadA = (): Assumptions => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") }; } catch { return DEFAULTS; } };

let modelsP: Promise<RawModel[]> | null = null;
const loadModels = () => (modelsP ??= import("./portfolioModels.json").then((m) => ((m.default ?? m) as unknown as { declarations: RawModel[] }).declarations));
let climP: Promise<ClimateFile> | null = null;
const loadClimate = () => (climP ??= import("./portfolioClimate.json").then((m) => (m.default ?? m) as unknown as ClimateFile));

/** Status colours on the map - words in the legend and tooltip too. */
const ST = { meets: "#3f7d00", reaches: "#2a78d6", misses: "#c0392b", none: NO_CLASS } as const;

const PART_NAME: Record<string, string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Ground floor" };

type BuildingRow = { b: Bm; d: Declaration; p: Property; cd: ClimDecl | null; pet0: number; res: Record<OptionId, Result> };
type SortKey = "designation" | "cls" | "petBefore" | "petAfter" | "invest" | "savedKwh" | "savedSek" | "payback" | "embodied" | "carbonPayback" | "npv" | "peakCut" | "cool";

export default function ClimateGoal({ pf, n0 }: { pf: Portfolio; n0: (v: number | null | undefined) => string }) {
  const t = useT();
  const products = useWikellsProducts();
  const prices = useLayerPrices();
  const [raw, setRaw] = useState<RawModel[] | null>(null);
  const [cf, setCf] = useState<ClimateFile | null>(null);
  const [clim, setClim] = useState("today");
  const [a, setA] = useState<Assumptions>(loadA);
  const [showA, setShowA] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [active, setActive] = useState<OptionId>("goal");
  const [selected, setSelected] = useState<Property | null>(null);
  const [focus, setFocus] = useState<LatLngBoundsExpression | null>(null);
  const [area, setArea] = useState("");
  const [mode, setMode] = useState<ChooseMode>(null);
  const [q, setQ] = useState("");
  const [q2, setQ2] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; up: boolean }>({ k: "petBefore", up: false });

  useEffect(() => { void loadModels().then(setRaw); void loadClimate().then(setCf).catch(() => setCf(null)); }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(a)); }, [a]);

  const declOf = useMemo(() => {
    const m = new Map<number, { d: Declaration; p: Property }>();
    for (const p of pf.properties) for (const d of p.declarations) m.set(d.id, { d, p });
    return m;
  }, [pf]);

  // every building's options in the chosen weather - recomputed when an assumption or the weather changes, not when the selection does
  const kitReady = products !== null && prices !== null;
  const typical = useMemo(() => (cf ? typicalClimate(cf) : null), [cf]);
  const rows: BuildingRow[] | null = useMemo(() => {
    if (!raw || !kitReady) return null;
    const kit = { p: products, lp: prices };
    const out: BuildingRow[] = [];
    for (const r of raw) {
      const b = toBm(r), x = declOf.get(r.id);
      if (!b || !x) continue;
      const cd = cf ? cf.declarations[String(r.id)] ?? typical : null;
      out.push({ b, d: x.d, p: x.p, cd, pet0: pet(b, a), res: allOptions(b, a, kit, cd ? weatherOf(cd, clim) : null) });
    }
    return out;
  }, [raw, a, kitReady, products, prices, declOf, cf, typical, clim]);

  // start with the whole portfolio
  useEffect(() => { if (rows && sel.size === 0) setSel(new Set(rows.map((r) => r.b.id))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [rows]);

  const byId = useMemo(() => new Map((rows ?? []).map((r) => [r.b.id, r])), [rows]);
  const chosen = useMemo(() => (rows ?? []).filter((r) => sel.has(r.b.id)), [rows, sel]);
  const cityAreas = useMemo(() => [...new Set(pf.properties.map((p) => p.city_area).filter(Boolean) as string[])].sort(), [pf]);
  const totals = useMemo(() => OPTIONS.map((o) => ({ o, s: total(chosen.map((r) => ({ b: r.b, r: r.res[o.id] })), a) })), [chosen, a]);
  // the chosen way in every weather: the same parts, tested with each weather file
  const byWeather = useMemo(() => !cf ? [] : cf.climates.map((c) => ({
    c, s: total(chosen.map((r) => {
      const cd = r.cd ?? typical!;
      return { b: r.b, r: evaluate(r.b, r.res[active].pkg, a, weatherOf(cd, c.key)) };
    }), a),
  })), [cf, typical, chosen, active, a]);

  const selectWhere = (f: (r: BuildingRow) => boolean) => setSel(new Set((rows ?? []).filter(f).map((r) => r.b.id)));
  const toggle = (ids: number[]) => setSel((s) => {
    const n = new Set(s);
    const allIn = ids.every((i) => n.has(i));
    for (const i of ids) { if (allIn) n.delete(i); else n.add(i); }
    return n;
  });

  // the map: status under the active option; buildings outside the selection faded
  const stLabel = { meets: t("Meets the goal today"), reaches: t("Reaches the goal with this option"), misses: t("Still above the goal"), none: t("No declaration or model") };

  const list = useMemo(() => {
    const s = q2.trim().toLowerCase();
    const v = (r: BuildingRow): number | string | null => {
      const x = r.res[active];
      switch (sort.k) {
        case "designation": return r.p.designation;
        case "cls": return r.d.class;
        case "petBefore": return x.petBefore;
        case "petAfter": return x.petAfter;
        case "invest": return x.invest;
        case "savedKwh": return x.savedKwh;
        case "savedSek": return x.savedSek;
        case "payback": return x.payback;
        case "embodied": return x.embodiedKg;
        case "carbonPayback": return x.carbonPayback;
        case "npv": return x.npv;
        case "peakCut": return x.peakBefore != null && x.peakAfter != null ? x.peakBefore - x.peakAfter : null;
        case "cool": return x.coolAfter != null ? x.coolAfter / r.b.atemp : null;
      }
    };
    return chosen.filter((r) => !s || [r.p.designation, r.p.address, r.p.city_area, ...r.d.addresses].some((x) => x?.toLowerCase().includes(s)))
      .sort((x, y) => {
        const p = v(x), r = v(y);
        if (p == null && r == null) return 0;
        if (p == null) return 1;
        if (r == null) return -1;
        const c = typeof p === "number" ? p - (r as number) : String(p).localeCompare(String(r), "sv", { numeric: true });
        return sort.up ? c : -c;
      });
  }, [chosen, q2, sort, active]);

  // by energy class under the active option: is it better to renovate C/D or E/F?
  const byClass = useMemo(() => CLASSES.map((c) => {
    const rs = chosen.filter((r) => r.d.class === c);
    const s = total(rs.map((r) => ({ b: r.b, r: r.res[active] })), a);
    return { c, s, sekPerKwh: s.sekPerKwh, sekPerT: s.savedCo2Kg > 0 ? s.invest / (s.savedCo2Kg * a.years / 1000) : null };
  }).filter((x) => x.s.n > 0), [chosen, active, a]);

  const head = (k: SortKey, label: string, num = true) => (
    <th className={`ft-pf-sort${num ? " num" : ""}`} onClick={() => setSort((s) => ({ k, up: s.k === k ? !s.up : !num }))}>
      {label}{sort.k === k ? (sort.up ? " ▲" : " ▼") : ""}
    </th>
  );
  const mwh = (kwh: number) => n0(kwh / 1000);
  const msek = (sek: number) => (sek / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const yrs = (v: number | null) => (v == null ? "–" : v > 200 ? "> 200" : n0(v));
  const pick = (r: BuildingRow) => {
    setSelected(r.p);
    setFocus(boundsOf(pf.buildings.filter((m) => m.decl?.id === r.d.id).map((m) => m.ring)));
  };

  if (!rows) {
    return (
      <div className="ft-card" style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--muted)" }}>
        <Loader2 size={14} className="animate-spin" /> {t("Loading the buildings' energy models and Wikells prices…")}
      </div>
    );
  }
  const selArea = chosen.reduce((s, r) => s + r.b.atemp, 0);
  const peakRows: PeakRow[] = chosen.flatMap((r) => {
    const x = r.res[active];
    return x.peakBefore != null && x.peakAfter != null
      ? [{ key: r.b.id, label: r.p.designation, sub: r.d.addresses.slice(0, 3).join(", "), before: x.peakBefore, after: x.peakAfter, area: r.b.atemp, onPick: () => pick(r) }]
      : [];
  });
  const meetsNow = chosen.filter((r) => r.pet0 <= a.goal).length;
  const activeName = t(OPTIONS.find((o) => o.id === active)!.name);
  const climLabel = t(cf?.climates.find((c) => c.key === clim)?.label ?? "Today");
  const kwhM2 = (kwh: number | null, m2: number) => (kwh == null ? "–" : (kwh / m2).toFixed(1));

  const avgPet = selArea ? chosen.reduce((s, r) => s + r.pet0 * r.b.atemp, 0) / selArea : 0;
  const money = (sek: number) => Math.abs(sek) < 500 ? "0 SEK" : Math.abs(sek) >= 1e6 ? t("{v} million SEK", { v: msek(sek) }) : t("{v} thousand SEK", { v: n0(sek / 1000) });
  const energy = (kwh: number) => Math.abs(kwh) >= 1e4 ? t("{v} MWh", { v: mwh(kwh) }) : `${n0(kwh)} kWh`;
  const carbon = (kg: number) => Math.abs(kg) >= 1e4 ? t("{v} tonnes CO₂e", { v: n0(kg / 1000) }) : t("{v} kg CO₂e", { v: n0(kg) });
  const found = q.trim().length >= 2 ? (rows ?? []).filter((r) => [r.p.designation, r.p.address, ...r.d.addresses].some((x) => x?.toLowerCase().includes(q.trim().toLowerCase()))).slice(0, 6) : [];
  const todayFill = (m: MapBuilding) => { const r = m.decl ? byId.get(m.decl.id) : undefined; return !r ? ST.none : r.pet0 <= a.goal ? ST.meets : ST.misses; };
  const one = chosen.length === 1 ? chosen[0] : null;
  const best = byClass.filter((x) => x.sekPerKwh != null).sort((x, y) => x.sekPerKwh! - y.sekPerKwh!);

  return (
    <>
      {/* 1. choose the buildings */}
      <div className="ft-pf-step"><span>1</span>{t("Choose the buildings")}
        <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setShowA((s) => !s)}><Settings2 size={14} /> {t("Assumptions")}</button>
      </div>
      <div className="ft-pf-grid">
        <div className="ft-card ft-pf-panel">
          <p className="ft-pf-note" style={{ marginTop: 0 }}>{t("One building, a group or the whole portfolio. Click buildings on the map to add or remove them.")}</p>
          <div className="ft-pf-classbar">
            <button className="ft-pf-chip" onClick={() => selectWhere(() => true)}>{t("Whole portfolio")}</button>
            <button className="ft-pf-chip" onClick={() => selectWhere((r) => r.pet0 > a.goal)}>{t("All above the goal")}</button>
            <select className="ft-pf-select" value={area} onChange={(e) => { setArea(e.target.value); if (e.target.value) selectWhere((r) => r.p.city_area === e.target.value); }}>
              <option value="">{t("A city area…")}</option>
              {cityAreas.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button className="ft-pf-chip" onClick={() => setSel(new Set())}><X size={12} /> {t("Clear")}</button>
            <button className={`ft-pf-chip${mode === "pick" ? " on" : ""}`} onClick={() => { setSel(new Set()); setMode("pick"); }} title={t("Start empty and click buildings on the map")}><MousePointerClick size={12} /> {t("Pick on the map")}</button>
            <button className={`ft-pf-chip${mode === "draw" ? " on" : ""}`} onClick={() => setMode("draw")} title={t("Outline a group of buildings on the map")}><PenLine size={12} /> {t("Draw an area")}</button>
          </div>
          <div className="ft-pf-classbar" style={{ marginTop: 8 }}>
            <span>{t("An energy class")}</span>
            {CLASSES.map((c) => (
              <button key={c} className="ft-pf-chip" onClick={() => selectWhere((r) => r.d.class === c)} disabled={!rows.some((r) => r.d.class === c)}><ClassBadge c={c} /></button>
            ))}
          </div>
          <label className="ft-pf-search" style={{ marginTop: 10, marginLeft: 0 }}>
            <Search size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Find a building: property or address")} />
          </label>
          {found.length > 0 && (
            <ul className="ft-pf-found">
              {found.map((r) => (
                <li key={r.b.id}>
                  <span><b>{r.p.designation}</b> · {r.d.addresses.slice(0, 2).join(", ")} <ClassBadge c={r.d.class} /></span>
                  <button className="ft-pf-chip" onClick={() => { setSel(new Set([r.b.id])); pick(r); }}>{t("Only this one")}</button>
                  <button className="ft-pf-chip" onClick={() => { setSel((s) => new Set([...s, r.b.id])); pick(r); }} disabled={sel.has(r.b.id)}>{t("Add")}</button>
                </li>
              ))}
            </ul>
          )}
          <div className="ft-pf-kpis ft-pf-kpis4" style={{ marginTop: 14 }}>
            {[
              [t("Buildings chosen"), n0(chosen.length), one ? `${one.p.designation} · ${one.d.addresses[0] ?? ""}` : t("{m} m² heated area", { m: n0(selArea) })],
              [t("Meet the goal today"), `${n0(meetsNow)} / ${n0(chosen.length)}`, t("primary energy number at most {g} kWh/m²", { g: n0(a.goal) })],
              [t("Primary energy number today"), `${n0(avgPet)} kWh/m²`, chosen.length > 1 ? t("average, weighted by area") : t("recalculated with today's rules")],
            ].map(([k, v, x]) => (
              <div key={k} className="ft-pf-kpi"><div className="k">{k}</div><div className="v">{v}</div><div className="s">{x}</div></div>
            ))}
          </div>
        </div>
        <PortfolioMap buildings={pf.buildings} focus={focus} selected={selected}
          onSelect={(p) => { setSelected(p); toggle(p.declarations.map((d) => d.id).filter((i) => byId.has(i))); }}
          fill={todayFill} dim={(m) => !(m.decl && sel.has(m.decl.id))}
          mode={mode} chosenCount={chosen.length}
          onDone={(ring) => {
            if (ring) {
              // every building with a corner or its centre inside the outline
              const ids = new Set<number>();
              for (const m of pf.buildings) {
                if (!m.decl || !byId.has(m.decl.id)) continue;
                const cx = m.ring.reduce((s, p) => s + p[0], 0) / m.ring.length, cy = m.ring.reduce((s, p) => s + p[1], 0) / m.ring.length;
                if (insideRing(cx, cy, ring) || m.ring.some(([x, y]) => insideRing(x, y, ring))) ids.add(m.decl.id);
              }
              setSel(ids);
              setArea("");
            }
            setMode(null);
          }}
          info={(m) => {
            const r = m.decl ? byId.get(m.decl.id) : undefined;
            if (!r) return <div>{t("No declaration or model")}</div>;
            return (<>
              <div>{t("Primary energy number today: {a} kWh/m²", { a: n0(r.pet0) })}</div>
              <div>{sel.has(r.b.id) ? t("Chosen - click to take it out") : t("Not chosen - click to add it")}</div>
            </>);
          }}
          legend={[{ color: ST.meets, label: stLabel.meets }, { color: ST.misses, label: t("Above the goal today") }, { color: ST.none, label: stLabel.none }, { color: "#e6e6e6", label: t("Faded = not chosen") }]} />
      </div>

      {showA && (
        <div className="ft-card ft-pf-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <h2 className="ft-h2">{t("Assumptions")}</h2>
            <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setA(DEFAULTS)}><RotateCcw size={13} /> {t("Back to the defaults")}</button>
          </div>
          <table className="ft-pf-table" style={{ marginTop: 8 }}>
            <thead><tr><th>{t("Assumption")}</th><th className="num">{t("Value")}</th><th>{t("Unit")}</th><th>{t("Source")}</th></tr></thead>
            <tbody>
              {([
                ["years", t("Study period"), t("years"), 1],
                ["rate", t("Discount rate (real)"), "%", 100],
                ["priceDh", t("District heating price"), t("SEK per kWh"), 1],
                ["priceEl", t("Electricity price"), t("SEK per kWh"), 1],
                ["co2Dh", t("District heating carbon"), t("g CO₂e per kWh"), 1000],
                ["co2El", t("Electricity carbon"), t("g CO₂e per kWh"), 1000],
                ["goal", t("Goal: primary energy number per building"), t("kWh/m² a year"), 1],
                ["fgeo", t("Geographic adjustment factor"), "", 1],
                ["wDh", t("Weighting factor, district heating"), "", 1],
                ["wEl", t("Weighting factor, electricity"), "", 1],
                ["degreeDays", t("Heating degree-days"), t("°C·days"), 1],
                ["ftxCostM2", t("Heat-recovery ventilation, cost"), t("SEK per m² heated area"), 1],
                ["ftxEff", t("Heat-recovery efficiency"), "%", 100],
                ["uWin", t("Windows renewed to"), t("U-value, W/m²K"), 1],
                ["uWall", t("Walls renewed to"), t("U-value, W/m²K"), 1],
                ["uRoof", t("Roof renewed to"), t("U-value, W/m²K"), 1],
                ["uFloor", t("Ground floor renewed to"), t("U-value, W/m²K"), 1],
                ["bigSek", t("Flag a renovation above"), t("million SEK"), 1e-6],
              ] as [keyof Assumptions, string, string, number][]).map(([k, label, unit, f]) => (
                <tr key={k} className={a[k] !== DEFAULTS[k] ? "ft-pf-edited" : undefined}>
                  <td>{label}</td>
                  <td className="num">
                    <input className="ft-pf-num" type="number" step="any" value={+(a[k] * f).toFixed(4)}
                      onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) setA((x) => ({ ...x, [k]: v / f })); }} />
                  </td>
                  <td>{unit}</td>
                  <td className="ft-pf-src">{t(SOURCES[k])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 2. which parts to renew */}
      <div className="ft-pf-step"><span>2</span>{t("Which parts to renew to reach the climate goal")}
        <em>{chosen.length === 0 ? t("Choose at least one building above.") : chosen.length === 1 ? t("For the building chosen. Click a card to see its details.") : t("For the {n} buildings chosen. Click a card to see it building by building.", { n: chosen.length })}</em>
      </div>
      {cf && (
        <div className="ft-card ft-pf-panel ft-pf-weather">
          <div className="ft-pf-classbar">
            <span><Thermometer size={14} /> {t("Weather")}</span>
            {cf.climates.map((c) => (
              <button key={c.key} className={`ft-pf-chip${clim === c.key ? " on" : ""}`} onClick={() => setClim(c.key)}>{t(c.label)}</button>
            ))}
          </div>
          <p className="ft-pf-note" style={{ margin: "6px 0 0" }}>
            {t("The parts are chosen with today's weather, as the goal is set today. Pick a future weather to see how the same renovation does in a warmer climate: less heating, but more heat indoors in summer. Each part is renewed to Boverket's U-value for renovations (windows {w}, walls {wa}, roof {r}, ground floor {f} W/m²K - change them under Assumptions).", { w: a.uWin, wa: a.uWall, r: a.uRoof, f: a.uFloor })}
          </p>
        </div>
      )}
      {chosen.length > 0 && (["one", "more"] as const).map((g) => (
        <div key={g}>
          <h3 className="ft-pf-group">{g === "one" ? t("One part at a time") : t("Parts together")}</h3>
          <div className="ft-pf-cards">
            {totals.filter(({ o }) => o.group === g).map(({ o, s }) => {
              const peakCut = s.peakBefore > 0 ? (1 - s.peakAfter / s.peakBefore) * 100 : 0;
              const r1 = one?.res[o.id];
              const coolUp = cf != null && s.coolAfter - s.coolToday > s.coolToday * 0.25 && (s.coolAfter - s.coolToday) / Math.max(s.area, 1) >= 2;
              return (
                <button key={o.id} className={`ft-pf-optcard${active === o.id ? " on" : ""}`} onClick={() => setActive(o.id)}>
                  <h3>{t(o.name)}</h3>
                  <p>{t(o.what)}{s.n > 1 && s.changed < s.n ? " " + t("Needed in {a} of the {n} buildings.", { a: n0(s.changed), n: n0(s.n) }) : ""}</p>
                  {s.invest > a.bigSek && (
                    <div className="ft-pf-flag"><AlertTriangle size={13} /> {t("Above {v} million SEK in total", { v: n0(a.bigSek / 1e6) })}</div>
                  )}
                  {s.big > 0 && s.n > 1 && (
                    <div className="ft-pf-flag soft"><AlertTriangle size={13} /> {s.big === 1 ? t("1 building above {v} million SEK", { v: n0(a.bigSek / 1e6) }) : t("{n} buildings above {v} million SEK each", { n: n0(s.big), v: n0(a.bigSek / 1e6) })}</div>
                  )}
                  <div className="goal">
                    <div className="ft-pf-bar"><span style={{ width: `${s.n ? (s.meetsAfter / s.n) * 100 : 0}%`, background: "#3f7d00" }} /></div>
                    {one
                      ? (r1!.meets ? t("Reaches the goal: {a} → {b} kWh/m²", { a: n0(r1!.petBefore), b: n0(r1!.petAfter) }) : t("Does not reach the goal: {a} → {b} kWh/m²", { a: n0(r1!.petBefore), b: n0(r1!.petAfter) }))
                      : t("{a} of {n} buildings reach the goal", { a: n0(s.meetsAfter), n: n0(s.n) })}
                  </div>
                  <dl>
                    <dt>{t("Investment (materials and installation)")}</dt><dd className={s.invest > a.bigSek ? "ft-pf-neg" : undefined}>{money(s.invest)}</dd>
                    <dt>{t("Cost per kWh saved")}</dt><dd>{s.sekPerKwh == null ? "–" : t("{v} SEK", { v: s.sekPerKwh.toFixed(2) })}</dd>
                    <dt>{t("Energy saved")}</dt><dd>{t("{v} a year", { v: energy(s.savedKwh) })}</dd>
                    <dt>{t("Energy cost saved")}</dt><dd>{t("{v} a year", { v: money(s.savedSek) })}</dd>
                    <dt>{t("Payback")}</dt><dd>{s.payback == null ? "–" : t("{v} years", { v: yrs(s.payback) })}</dd>
                    <dt>{t("Carbon saved (less energy)")}</dt><dd>{t("{v} a year", { v: carbon(s.savedCo2Kg) })}</dd>
                    <dt>{t("Embodied carbon of the materials")}</dt><dd>{carbon(s.embodiedKg)}</dd>
                    <dt>{t("Carbon payback")}</dt><dd>{s.carbonPayback == null ? "–" : t("{v} years", { v: yrs(s.carbonPayback) })}</dd>
                    <dt>{t("Peak heating demand")}</dt><dd>−{n0(peakCut)} %</dd>
                    {cf && <>
                      <dt>{clim === "today" ? t("Cooling need, before → after") : t("Cooling need, today → {w} after", { w: climLabel.toLowerCase() })}</dt>
                      <dd className={coolUp ? "ft-pf-warn" : undefined}>{coolUp && <AlertTriangle size={12} />} {kwhM2(s.coolToday, s.area)} → {kwhM2(s.coolAfter, s.area)} kWh/m²</dd>
                    </>}
                  </dl>
                  {one && r1 && (
                    <div className="what">{[...Object.values(r1.pkg.parts).map((m) => `${t(PART_NAME[m!.part])} → U ${m!.u.toFixed(2)}`), ...(r1.pkg.ftx && one.b.vent !== "FTX" ? [t("Heat recovery")] : [])].join(" · ") || t("Nothing to do")}</div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* 3. the chosen way in detail */}
      {chosen.length > 0 && <>
      <div className="ft-pf-step"><span>3</span>{t("{o}, in detail", { o: activeName })}</div>
      {cf && byWeather.length > 0 && (() => {
        const today = byWeather.find((x) => x.c.key === "today")!.s;
        const worst = byWeather.reduce((m, x) => (x.s.coolAfter > m.s.coolAfter ? x : m), byWeather[0]);
        const rises = worst.s.coolAfter - today.coolBefore > today.coolBefore * 0.25 && (worst.s.coolAfter - today.coolBefore) / Math.max(today.area, 1) >= 2;
        return (
          <div className="ft-card ft-pf-panel">
            <h2 className="ft-h2">{t("The renovation in today's and future weather")}</h2>
            <p className={rises ? "ft-pf-alert" : "ft-pf-lead"}>
              {rises && <AlertTriangle size={14} />}{" "}
              {t("Cooling need of these buildings: {a} kWh/m² a year today, before renovation; {b} kWh/m² in {w} after renovation - {x} times as much.", { a: (today.coolBefore / today.area).toFixed(1), b: (worst.s.coolAfter / worst.s.area).toFixed(1), w: t(worst.c.label).toLowerCase(), x: today.coolBefore > 0 ? (worst.s.coolAfter / today.coolBefore).toFixed(1) : "–" })}{" "}
              {rises ? t("The homes have no cooling, so this is heat the residents feel as overheating in summer: plan solar shading, airing at night or cooling together with the renovation.") : t("The cooling need stays small.")}
            </p>
            <table className="ft-pf-table">
              <thead><tr>
                <th>{t("Weather")}</th><th className="num">{t("Space heating after, MWh a year")}</th><th className="num">{t("Buildings reaching the goal")}</th>
                <th className="num">{t("Primary energy number after, kWh/m²")}</th><th className="num">{t("Peak heating after, kW")}</th>
                <th className="num">{t("Cooling need before renovation, kWh/m²")}</th><th className="num">{t("Cooling need after renovation, kWh/m²")}</th>
              </tr></thead>
              <tbody>
                {byWeather.map(({ c, s }) => {
                  const up = (v: number) => v - today.coolBefore > today.coolBefore * 0.25 && (v - today.coolBefore) / Math.max(s.area, 1) >= 2;
                  return (
                    <tr key={c.key} className={c.key === clim ? "sel" : undefined} onClick={() => setClim(c.key)} style={{ cursor: "pointer" }}>
                      <td>{t(c.label)}</td>
                      <td className="num">{mwh(s.heatAfter)}</td>
                      <td className="num">{n0(s.meetsAfter)} / {n0(s.n)}</td>
                      <td className="num">{n0(s.petAfter)}</td>
                      <td className="num">{n0(s.peakAfter)}</td>
                      <td className={`num${up(s.coolBefore) ? " ft-pf-warn" : ""}`}>{up(s.coolBefore) && <AlertTriangle size={12} />} {(s.coolBefore / s.area).toFixed(1)}</td>
                      <td className={`num${up(s.coolAfter) ? " ft-pf-warn" : ""}`}>{up(s.coolAfter) && <AlertTriangle size={12} />} {(s.coolAfter / s.area).toFixed(1)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="ft-pf-note">{t("Cooling need = the heat that would have to be removed to keep indoors at most 25 °C. Marked when it is a quarter or more above today's weather before renovation (and at least 2 kWh/m² more). Weather: a typical year at Gothenburg-Landvetter today (2011-2025) and climate-model years for 2050 and 2080 with moderate (SSP2-4.5) and high (SSP5-8.5) emissions. Click a row to show that weather above.")}{" "}
              {t("Each weather file is one year from one climate model, not an average: the 2050 files have winters about as cold as today's, with colder cold spells, so heating and the peak can come out higher than today. A building renovated to just reach the goal has no margin for a colder year - compare the buildings reaching the goal across the rows.")}</p>
          </div>
        );
      })()}
      <PeakChart rows={peakRows} n0={n0} optionName={activeName} />
      {/* per building */}
      <div className="ft-card ft-pf-panel">
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
          <h2 className="ft-h2">{t("Measures and figures per building")}</h2>
          <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("{n} shown", { n: list.length })}</span>
          <label className="ft-pf-search">
            <Search size={14} />
            <input value={q2} onChange={(e) => setQ2(e.target.value)} placeholder={t("Search property, address or area")} />
          </label>
        </div>
        <div className="ft-pf-scroll">
          <table className="ft-pf-table">
            <thead><tr>
              <th />{head("designation", t("Property"), false)}<th>{t("Addresses")}</th>{head("cls", t("Class"), false)}
              {head("petBefore", t("Primary energy number today"))}{head("petAfter", t("After"))}
              <th>{t("Measures")}</th>
              {head("invest", t("Investment, SEK"))}{head("savedKwh", t("Energy saved, kWh a year"))}{head("savedSek", t("Saved, SEK a year"))}
              {head("payback", t("Payback, years"))}{head("embodied", t("Embodied carbon, kg CO₂e"))}{head("carbonPayback", t("Carbon payback, years"))}{head("npv", t("Net present value, SEK"))}{head("peakCut", t("Peak today → after, kW"))}{cf && head("cool", t("Cooling need, kWh/m² (today → after)"))}
            </tr></thead>
            <tbody>
              {list.map((r) => {
                const x = r.res[active];
                const parts = Object.values(x.pkg.parts).map((m) => m!);
                const ftx = x.pkg.ftx && r.b.vent !== "FTX";
                const measures = [...parts.map((m) => `${t(PART_NAME[m.part])} → U ${m.u.toFixed(2)}`), ...(ftx ? [t("Heat recovery")] : [])];
                const full = [...parts.map((m) => m.label), ...(ftx ? [t("Heat-recovery ventilation")] : [])].join(" / ");
                return (
                  <tr key={r.b.id} className={selected === r.p ? "sel" : undefined} onClick={() => pick(r)}>
                    <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(r.b.id)} onChange={() => toggle([r.b.id])} /></td>
                    <td>{r.p.designation}{r.b.source === "typical" && <span className="ft-pf-also" title={t("No building outline in the planner: a typical envelope for its decade")}>*</span>}</td>
                    <td>{r.d.addresses.length > 2 ? `${r.d.addresses.slice(0, 2).join(", ")} ${t("and {n} more", { n: r.d.addresses.length - 2 })}` : r.d.addresses.join(", ")}</td>
                    <td><ClassBadge c={r.d.class} /></td>
                    <td className="num">{n0(x.petBefore)}{r.b.declaredPet == null ? "" : ""}</td>
                    <td className={`num ${x.meets ? "ft-pf-pos" : "ft-pf-neg"}`}>{n0(x.petAfter)} {x.meets ? "✓" : "✗"}</td>
                    <td className="ft-pf-measures" title={full}>{measures.length ? measures.join(" · ") : t("Nothing")}</td>
                    <td className={`num${x.invest > a.bigSek ? " ft-pf-neg" : ""}`} title={x.invest > a.bigSek ? t("Above {v} million SEK", { v: n0(a.bigSek / 1e6) }) : undefined}>{x.invest > a.bigSek && <AlertTriangle size={12} />} {n0(x.invest)}</td><td className="num">{n0(x.savedKwh)}</td><td className="num">{n0(x.savedSek)}</td>
                    <td className="num">{yrs(x.payback)}</td><td className="num">{n0(x.embodiedKg)}</td><td className="num">{yrs(x.carbonPayback)}</td>
                    <td className={`num ${x.npv >= 0 ? "ft-pf-pos" : "ft-pf-neg"}`}>{n0(x.npv)}</td>
                    <td className="num" style={{ whiteSpace: "nowrap" }}>{x.peakBefore == null ? "–" : `${n0(x.peakBefore)} → ${n0(x.peakAfter)}`}</td>
                    {cf && <td className={`num${coolRises(x, r.b.atemp) ? " ft-pf-warn" : ""}`} style={{ whiteSpace: "nowrap" }}>{coolRises(x, r.b.atemp) && <AlertTriangle size={12} />} {kwhM2(x.coolToday, r.b.atemp)} → {kwhM2(x.coolAfter, r.b.atemp)}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {byClass.length > 1 && (
        <details className="ft-card ft-pf-panel ft-pf-details">
          <summary className="ft-h2">{t("Which energy classes give most for the money?")}</summary>
          {best.length > 1 && (
            <p className="ft-pf-lead">
              {t("With this way, class {a} buildings save a kWh for the least money ({x} SEK per kWh over {n} years) and class {b} for the most ({y} SEK).", { a: best[0].c, x: best[0].sekPerKwh!.toFixed(2), b: best[best.length - 1].c, y: best[best.length - 1].sekPerKwh!.toFixed(2), n: a.years })}
            </p>
          )}
          <table className="ft-pf-table">
            <thead><tr>
              <th>{t("Class")}</th><th className="num">{t("Buildings")}</th><th className="num">{t("Meet the goal today → after")}</th>
              <th className="num">{t("Investment, SEK per m²")}</th><th className="num">{t("Energy saved, kWh/m² a year")}</th>
              <th className="num">{t("SEK per kWh saved")}</th><th className="num">{t("SEK per tonne CO₂e saved")}</th><th className="num">{t("Payback, years")}</th>
            </tr></thead>
            <tbody>
              {byClass.map(({ c, s, sekPerKwh, sekPerT }) => (
                <tr key={c}>
                  <td><ClassBadge c={c} /></td><td className="num">{s.n}</td>
                  <td className="num">{s.meetsBefore} → {s.meetsAfter}</td>
                  <td className="num">{n0(s.area ? s.invest / s.area : 0)}</td>
                  <td className="num">{n0(s.area ? s.savedKwh / s.area : 0)}</td>
                  <td className="num">{sekPerKwh == null ? "–" : sekPerKwh.toFixed(2)}</td>
                  <td className="num">{sekPerT == null ? "–" : n0(sekPerT)}</td>
                  <td className="num">{yrs(s.payback)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="ft-pf-note">{t("SEK per kWh saved = the investment divided by all the energy it saves over the study period. Lower is better.")}</p>
        </details>
      )}

      {/* 4. rent and profitability */}
      <div className="ft-pf-step"><span>4</span>{t("Rent and profitability")}</div>
      <RentPanel rows={chosen.map((r) => ({ b: r.b, d: r.d, p: r.p, x: r.res[active] }))} a={a} n0={n0} optionName={activeName}
        onPick={(r) => { setSelected(r.p); setFocus(boundsOf(pf.buildings.filter((m) => m.decl?.id === r.d.id).map((m) => m.ring))); }} />
      </>}

      <p className="ft-pf-foot">
        {t("How it is calculated: each building's energy today is its energy declaration; its primary energy number is recalculated with today's rules, so declarations made before 2019 become comparable. The envelope (areas and U-values) comes from the EPSM RC model of the building, and the heat-loss model is calibrated to the declared space heating. Measures are priced with the Wikells material register (walls, roof, ground floor) and Wikells Sektionsdata (windows), with embodied carbon from Boverket's climate database (A1-A3) and replacements within the study period from IVL's service lives. Heat-recovery ventilation has a provisional cost and no embodied-carbon figure yet. Payback is investment divided by the yearly saving at today's prices; carbon payback is embodied carbon divided by the carbon saved a year. * = no building outline in the planner, a typical envelope for its decade is used.")}{" "}
        {t("All heat is district heating: the heat saved is priced and counted as district heating. Future weather comes from the EPSM RC model of each building run with climate-model weather files; space heating, its saving and the peak change with the model, and the cooling need is the model's own figure.")}{" "}
        {t("This is a screening of the whole portfolio: before a decision, take the buildings it points to through the renovation planner (Renovation tab) for their condition, real constructions and a full energy simulation.")}
      </p>
    </>
  );
}
