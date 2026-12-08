/* Framtiden AB → Climate goal (2026-12-08): choose buildings (one, a group, the whole portfolio),
   compare renovation options on energy and cost saved, carbon saved, investment, embodied carbon
   and payback, against Gothenburg's goal per building. Method and sources: climate.ts. */
import { useEffect, useMemo, useState } from "react";
import type { LatLngBoundsExpression } from "leaflet";
import { Loader2, RotateCcw, Search, Settings2, X } from "lucide-react";
import { useT } from "@planner/i18n";
import { useLayerPrices, useWikellsProducts } from "../newdev/layerPrices";
import { CLASSES, NO_CLASS, type Declaration, type MapBuilding, type Portfolio, type Property } from "./portfolioData";
import PortfolioMap, { boundsOf } from "./PortfolioMap";
import ClassBadge from "./ClassBadge";
import PeakChart, { type PeakRow } from "./PeakChart";
import {
  DEFAULTS, OPTIONS, SOURCES, allOptions, toBm, total, windowChoices,
  type Assumptions, type Bm, type OptionId, type RawModel, type Result,
} from "./climate";

const STORE = "ft-portfolio-assumptions";
const loadA = (): Assumptions => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") }; } catch { return DEFAULTS; } };

let modelsP: Promise<RawModel[]> | null = null;
const loadModels = () => (modelsP ??= import("./portfolioModels.json").then((m) => ((m.default ?? m) as unknown as { declarations: RawModel[] }).declarations));

/** Status colours on the map - words in the legend and tooltip too. */
const ST = { meets: "#3f7d00", reaches: "#2a78d6", misses: "#c0392b", none: NO_CLASS } as const;

const PART_NAME: Record<string, string> = { Walls: "Walls", Windows: "Windows", Roof: "Attic", Floor: "Ground floor" };

type BuildingRow = { b: Bm; d: Declaration; p: Property; res: Record<OptionId, Result> };
type SortKey = "designation" | "cls" | "petBefore" | "petAfter" | "invest" | "savedKwh" | "savedSek" | "payback" | "embodied" | "carbonPayback" | "npv" | "peakCut";

export default function ClimateGoal({ pf, n0 }: { pf: Portfolio; n0: (v: number | null | undefined) => string }) {
  const t = useT();
  const products = useWikellsProducts();
  const prices = useLayerPrices();
  const [raw, setRaw] = useState<RawModel[] | null>(null);
  const [a, setA] = useState<Assumptions>(loadA);
  const [showA, setShowA] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [active, setActive] = useState<OptionId>("goal");
  const [selected, setSelected] = useState<Property | null>(null);
  const [focus, setFocus] = useState<LatLngBoundsExpression | null>(null);
  const [area, setArea] = useState("");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; up: boolean }>({ k: "petBefore", up: false });

  useEffect(() => { void loadModels().then(setRaw); }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(a)); }, [a]);

  const declOf = useMemo(() => {
    const m = new Map<number, { d: Declaration; p: Property }>();
    for (const p of pf.properties) for (const d of p.declarations) m.set(d.id, { d, p });
    return m;
  }, [pf]);

  // every building's five options - recomputed when an assumption changes, not when the selection does
  const kitReady = products !== null && prices !== null;
  const rows: BuildingRow[] | null = useMemo(() => {
    if (!raw || !kitReady) return null;
    const kit = { p: products, lp: prices }, wins = windowChoices();
    const out: BuildingRow[] = [];
    for (const r of raw) {
      const b = toBm(r, a), x = declOf.get(r.id);
      if (!b || !x) continue;
      out.push({ b, d: x.d, p: x.p, res: allOptions(b, a, kit, wins) });
    }
    return out;
  }, [raw, a, kitReady, products, prices, declOf]);

  // start with the whole portfolio
  useEffect(() => { if (rows && sel.size === 0) setSel(new Set(rows.map((r) => r.b.id))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [rows]);

  const byId = useMemo(() => new Map((rows ?? []).map((r) => [r.b.id, r])), [rows]);
  const chosen = useMemo(() => (rows ?? []).filter((r) => sel.has(r.b.id)), [rows, sel]);
  const cityAreas = useMemo(() => [...new Set(pf.properties.map((p) => p.city_area).filter(Boolean) as string[])].sort(), [pf]);
  const totals = useMemo(() => OPTIONS.map((o) => ({ o, s: total(chosen.map((r) => ({ b: r.b, r: r.res[o.id] })), a.goal) })), [chosen, a.goal]);
  const maxOf = (f: (s: ReturnType<typeof total>) => number) => Math.max(1e-9, ...totals.map((x) => Math.abs(f(x.s))));

  const selectWhere = (f: (r: BuildingRow) => boolean) => setSel(new Set((rows ?? []).filter(f).map((r) => r.b.id)));
  const toggle = (ids: number[]) => setSel((s) => {
    const n = new Set(s);
    const allIn = ids.every((i) => n.has(i));
    for (const i of ids) { if (allIn) n.delete(i); else n.add(i); }
    return n;
  });

  // the map: status under the active option; buildings outside the selection faded
  const status = (r: BuildingRow | undefined) => !r ? "none" : r.res[active].petBefore <= a.goal ? "meets" : r.res[active].meets ? "reaches" : "misses";
  const stLabel = { meets: t("Meets the goal today"), reaches: t("Reaches the goal with this option"), misses: t("Still above the goal"), none: t("No declaration or model") };
  const fill = (m: MapBuilding) => ST[status(m.decl ? byId.get(m.decl.id) : undefined)];

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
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
  }, [chosen, q, sort, active]);

  // by energy class under the active option: is it better to renovate C/D or E/F?
  const byClass = useMemo(() => CLASSES.map((c) => {
    const rs = chosen.filter((r) => r.d.class === c);
    const s = total(rs.map((r) => ({ b: r.b, r: r.res[active] })), a.goal);
    const lifeKwh = s.savedKwh * a.years;
    return { c, s, sekPerKwh: lifeKwh > 0 ? s.invest / lifeKwh : null, sekPerT: s.savedCo2Kg > 0 ? s.invest / (s.savedCo2Kg * a.years / 1000) : null };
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
  const meetsNow = chosen.filter((r) => r.res.goal.petBefore <= a.goal).length;
  const activeName = t(OPTIONS.find((o) => o.id === active)!.name);

  return (
    <>
      {/* selection */}
      <div className="ft-card ft-pf-panel">
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
          <h2 className="ft-h2">{t("Buildings in the comparison")}</h2>
          <span className="ft-pf-note" style={{ margin: 0 }}>
            {t("{n} buildings · {m} m² heated area · {k} meet the goal today", { n: chosen.length, m: n0(selArea), k: meetsNow })}
          </span>
          <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setShowA((s) => !s)}><Settings2 size={14} /> {t("Assumptions")}</button>
        </div>
        <div className="ft-pf-classbar" style={{ marginTop: 10 }}>
          <button className="ft-pf-chip" onClick={() => selectWhere(() => true)}>{t("Whole portfolio")}</button>
          <button className="ft-pf-chip" onClick={() => selectWhere((r) => r.res.goal.petBefore > a.goal)}>{t("Above the goal today")}</button>
          {CLASSES.map((c) => (
            <button key={c} className="ft-pf-chip" title={t("Only class {c}", { c })} onClick={() => selectWhere((r) => r.d.class === c)}
              disabled={!rows.some((r) => r.d.class === c)}><ClassBadge c={c} /></button>
          ))}
          <select className="ft-pf-select" value={area} onChange={(e) => { setArea(e.target.value); if (e.target.value) selectWhere((r) => r.p.city_area === e.target.value); }}>
            <option value="">{t("City area…")}</option>
            {cityAreas.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <button className="ft-pf-chip" onClick={() => setSel(new Set())}><X size={12} /> {t("Clear")}</button>
          <em>{t("Click a building on the map, or tick it in the table below, to add or remove it.")}</em>
        </div>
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
                ["hpSpf", t("Seasonal performance of today's heat pumps"), "", 1],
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

      {/* the options compared */}
      <div className="ft-card ft-pf-panel">
        <h2 className="ft-h2">{t("Options compared")}</h2>
        <p className="ft-pf-note">{t("Totals for the {n} buildings chosen. Click an option to see it on the map, by energy class and per building.", { n: chosen.length })}</p>
        <div style={{ overflowX: "auto" }}>
          <table className="ft-pf-table ft-pf-opts">
            <thead>
              <tr>
                <th>{t("Option")}</th>
                <th className="num">{t("Buildings changed")}</th>
                <th className="num">{t("Meet the goal after")}</th>
                <th className="num">{t("Energy saved, MWh a year")}</th>
                <th className="num">{t("Energy cost saved, thousand SEK a year")}</th>
                <th className="num">{t("Carbon saved, tonnes CO₂e a year")}</th>
                <th className="num">{t("Investment (materials and installation), million SEK")}</th>
                <th className="num">{t("Embodied carbon, tonnes CO₂e")}</th>
                <th className="num">{t("Payback, years")}</th>
                <th className="num">{t("Carbon payback, years")}</th>
                <th className="num">{t("Net present value over {n} years, million SEK", { n: a.years })}</th>
                <th className="num">{t("Peak heating demand cut, kW")}</th>
              </tr>
            </thead>
            <tbody>
              {totals.map(({ o, s }) => (
                <tr key={o.id} className={active === o.id ? "sel" : undefined} onClick={() => setActive(o.id)} title={t(o.what)}>
                  <td style={{ fontWeight: 600 }}>{t(o.name)}</td>
                  <td className="num">{n0(s.changed)}</td>
                  <td className="num">{n0(s.meetsAfter)} / {n0(s.n)}</td>
                  <td className="num ft-pf-cellbar"><i style={{ width: `${(s.savedKwh / maxOf((x) => x.savedKwh)) * 100}%` }} />{mwh(s.savedKwh)}</td>
                  <td className="num">{n0(s.savedSek / 1000)}</td>
                  <td className="num ft-pf-cellbar"><i style={{ width: `${(s.savedCo2Kg / maxOf((x) => x.savedCo2Kg)) * 100}%` }} />{n0(s.savedCo2Kg / 1000)}</td>
                  <td className="num ft-pf-cellbar"><i className="cost" style={{ width: `${(s.invest / maxOf((x) => x.invest)) * 100}%` }} />{msek(s.invest)}</td>
                  <td className="num ft-pf-cellbar"><i className="cost" style={{ width: `${(s.embodiedKg / maxOf((x) => x.embodiedKg)) * 100}%` }} />{n0(s.embodiedKg / 1000)}</td>
                  <td className="num">{yrs(s.payback)}</td>
                  <td className="num">{yrs(s.carbonPayback)}</td>
                  <td className={`num ${s.npv >= 0 ? "ft-pf-pos" : "ft-pf-neg"}`}>{s.npv >= 0 ? "+" : "−"}{msek(Math.abs(s.npv))}</td>
                  <td className="num ft-pf-cellbar"><i style={{ width: `${((s.peakBefore - s.peakAfter) / maxOf((x) => x.peakBefore - x.peakAfter)) * 100}%` }} />{n0(s.peakBefore - s.peakAfter)} <small className="ft-pf-also">−{n0(s.peakBefore > 0 ? (1 - s.peakAfter / s.peakBefore) * 100 : 0)} %</small></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="ft-pf-note" style={{ marginTop: 8 }}>{t(OPTIONS.find((o) => o.id === active)!.what)}</p>
      </div>

      <div className="ft-pf-grid ft-pf-grid-exp">
        {/* by energy class */}
        <div className="ft-card ft-pf-panel">
          <h2 className="ft-h2">{t("By energy class: {o}", { o: activeName })}</h2>
          <p className="ft-pf-note">{t("Where the money does most: investment per kWh and per tonne of carbon saved over the study period, for each class of the buildings chosen.")}</p>
          <table className="ft-pf-table">
            <thead><tr>
              <th>{t("Class")}</th><th className="num">{t("Buildings")}</th><th className="num">{t("Meet the goal today → after")}</th>
              <th className="num">{t("Energy saved, kWh/m² a year")}</th><th className="num">{t("Investment, SEK per m²")}</th>
              <th className="num">{t("SEK per kWh saved")}</th><th className="num">{t("SEK per tonne CO₂e saved")}</th><th className="num">{t("Payback, years")}</th>
            </tr></thead>
            <tbody>
              {byClass.map(({ c, s, sekPerKwh, sekPerT }) => (
                <tr key={c}>
                  <td><ClassBadge c={c} /></td><td className="num">{s.n}</td>
                  <td className="num">{s.meetsBefore} → {s.meetsAfter}</td>
                  <td className="num">{n0(s.area ? s.savedKwh / s.area : 0)}</td>
                  <td className="num">{n0(s.area ? s.invest / s.area : 0)}</td>
                  <td className="num">{sekPerKwh == null ? "–" : sekPerKwh.toFixed(2)}</td>
                  <td className="num">{sekPerT == null ? "–" : n0(sekPerT)}</td>
                  <td className="num">{yrs(s.payback)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <PortfolioMap buildings={pf.buildings} focus={focus} selected={selected}
          onSelect={(p) => { setSelected(p); toggle(p.declarations.map((d) => d.id).filter((i) => byId.has(i))); }}
          fill={fill} dim={(m) => !(m.decl && sel.has(m.decl.id))}
          info={(m) => {
            const r = m.decl ? byId.get(m.decl.id) : undefined;
            if (!r) return <div>{t("No declaration or model")}</div>;
            const x = r.res[active];
            return (<>
              <div>{t("Primary energy number {a} → {b} kWh/m² ({s})", { a: n0(x.petBefore), b: n0(x.petAfter), s: stLabel[status(r)].toLowerCase() })}</div>
              <div>{sel.has(r.b.id) ? t("In the comparison - click to take it out") : t("Not in the comparison - click to add it")}</div>
            </>);
          }}
          legend={(["meets", "reaches", "misses", "none"] as const).map((k) => ({ color: ST[k], label: stLabel[k] }))} />
      </div>

      <PeakChart rows={peakRows} n0={n0} optionName={activeName} />

      {/* per building */}
      <div className="ft-card ft-pf-panel">
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
          <h2 className="ft-h2">{t("Per building: {o}", { o: activeName })}</h2>
          <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("{n} shown", { n: list.length })}</span>
          <label className="ft-pf-search">
            <Search size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search property, address or area")} />
          </label>
        </div>
        <div className="ft-pf-scroll">
          <table className="ft-pf-table">
            <thead><tr>
              <th />{head("designation", t("Property"), false)}<th>{t("Addresses")}</th>{head("cls", t("Class"), false)}
              {head("petBefore", t("Primary energy number today"))}{head("petAfter", t("After"))}
              <th>{t("Measures")}</th>
              {head("invest", t("Investment, SEK"))}{head("savedKwh", t("Energy saved, kWh a year"))}{head("savedSek", t("Saved, SEK a year"))}
              {head("payback", t("Payback, years"))}{head("embodied", t("Embodied carbon, kg CO₂e"))}{head("carbonPayback", t("Carbon payback, years"))}{head("npv", t("Net present value, SEK"))}{head("peakCut", t("Peak today → after, kW"))}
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
                    <td className="num">{n0(x.invest)}</td><td className="num">{n0(x.savedKwh)}</td><td className="num">{n0(x.savedSek)}</td>
                    <td className="num">{yrs(x.payback)}</td><td className="num">{n0(x.embodiedKg)}</td><td className="num">{yrs(x.carbonPayback)}</td>
                    <td className={`num ${x.npv >= 0 ? "ft-pf-pos" : "ft-pf-neg"}`}>{n0(x.npv)}</td>
                    <td className="num" style={{ whiteSpace: "nowrap" }}>{x.peakBefore == null ? "–" : `${n0(x.peakBefore)} → ${n0(x.peakAfter)}`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <p className="ft-pf-foot">
        {t("How it is calculated: each building's energy today is its energy declaration; its primary energy number is recalculated with today's rules, so declarations made before 2019 become comparable. The envelope (areas and U-values) comes from the EPSM RC model of the building, and the heat-loss model is calibrated to the declared space heating. Measures are priced with the Wikells material register (walls, roof, ground floor) and Wikells Sektionsdata (windows), with embodied carbon from Boverket's climate database (A1-A3) and replacements within the study period from IVL's service lives. Heat-recovery ventilation has a provisional cost and no embodied-carbon figure yet. Payback is investment divided by the yearly saving at today's prices; carbon payback is embodied carbon divided by the carbon saved a year. * = no building outline in the planner, a typical envelope for its decade is used.")}{" "}
        {t("This is a screening of the whole portfolio: before a decision, take the buildings it points to through the renovation planner (Renovation tab) for their condition, real constructions and a full energy simulation.")}
      </p>
    </>
  );
}
