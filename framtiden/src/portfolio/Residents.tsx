/* Framtiden AB → Residents (2026-12-16): per building, who lives there (GAPSIM synthetic population,
   scaled to the building), today's rent (Boplats), the neighbourhood's income (SCB), how many
   households would pay more than a set share of their income in rent after a renovation, how much
   the building overheats today and after renovation (energy model, today's and future climates),
   and the residents most at risk in a heatwave. Grouped by neighbourhood.
   Method and sources: residentsModel.ts, tools/framtiden/build_portfolio_buildings.py. */
import { Fragment, useEffect, useMemo, useState } from "react";
import type { LatLngBoundsExpression } from "leaflet";
import { ChevronDown, ChevronRight, ExternalLink, Search } from "lucide-react";
import { useT } from "@planner/i18n";
import { NO_CLASS, type Declaration, type MapBuilding, type Portfolio, type Property } from "./portfolioData";
import PortfolioMap, { boundsOf } from "./PortfolioMap";
import { useSavedPart } from "./assumptionStore";
import type { RentData, SocialData } from "./rent";
import {
  CLIMATE_NAMES, COOL_BANDS, INCREASE_PRESETS, RES_DEFAULTS, coolBand, residentsOf, scaleResidents,
  type BuildingsData, type ClimateKey, type PopData, type ResidentAssumptions, type Residents as Res,
} from "./residentsModel";

let popP: Promise<PopData> | null = null, rentsP: Promise<RentData> | null = null, socialP: Promise<SocialData> | null = null, bldP: Promise<BuildingsData> | null = null;
const loadPop = () => (popP ??= import("./portfolioPopulation.json").then((m) => (m.default ?? m) as unknown as PopData));
const loadRents = () => (rentsP ??= import("./portfolioRents.json").then((m) => (m.default ?? m) as unknown as RentData));
const loadSocial = () => (socialP ??= import("./portfolioSocial.json").then((m) => (m.default ?? m) as unknown as SocialData));
const loadBld = () => (bldP ??= import("./portfolioBuildings.json").then((m) => (m.default ?? m) as unknown as BuildingsData));

/** One hue, light → dark (magenta, Framtiden AB's accent); grey = no data. */
const RAMP = ["#fbe3ee", "#f4aecb", "#e86aa0", "#de0069", "#8f0044"];
type ColourBy = "after" | "today" | "heatAfter" | "heatToday" | "vulnerable" | "rent" | "income";
const BINS: Record<ColourBy, number[]> = {
  after: [0.2, 0.3, 0.4, 0.5], today: [0.2, 0.3, 0.4, 0.5], heatAfter: [5, 10, 20, 30], heatToday: [5, 10, 20, 30],
  vulnerable: [0.08, 0.12, 0.16, 0.2], rent: [1350, 1500, 1650, 1800], income: [250000, 300000, 350000, 400000],
};
/** A building's row: its declaration's residents split by its share of the declaration's floor area. */
type Row = {
  key: string; d: Declaration; p: Property; r: Res; share: number; address: string | null; addresses: string[];
  addressFrom: "register" | "osm" | "nearest" | null; areaName: string;
  cool: [number, number] | null; coolFrom: "model" | "declaration" | null;
};
type SortKey = "area" | "address" | "persons" | "vulnerable" | "heatToday" | "heatAfter" | "rentM2" | "income" | "today" | "after";

export default function Residents({ pf, n0 }: { pf: Portfolio; n0: (v: number | null | undefined) => string }) {
  const t = useT();
  const [pop, setPop] = useState<PopData | null>(null);
  const [rents, setRents] = useState<RentData | null>(null);
  const [social, setSocial] = useState<SocialData | null>(null);
  const [bld, setBld] = useState<BuildingsData | null>(null);
  useEffect(() => { void loadPop().then(setPop); void loadRents().then(setRents); void loadSocial().then(setSocial); void loadBld().then(setBld); }, []);
  const [ra] = useSavedPart("ra", "Residents page");      // rent where nothing is advertised, living share (shared with the rent step)
  const [res, setRes] = useState<ResidentAssumptions>(() => {
    try { return { ...RES_DEFAULTS, ...JSON.parse(localStorage.getItem("ft-portfolio-residents") ?? "{}") }; } catch { return RES_DEFAULTS; }
  });
  const updRes = (p: Partial<ResidentAssumptions>) => setRes((s) => { const n = { ...s, ...p }; localStorage.setItem("ft-portfolio-residents", JSON.stringify(n)); return n; });
  const [by, setBy] = useState<ColourBy>("after");
  const [q, setQ] = useState("");
  const [area, setArea] = useState<string>("");
  const [open, setOpen] = useState<string | null>(null);
  const [sort, setSort] = useState<{ k: SortKey; up: boolean }>({ k: "area", up: true });
  const [selected, setSelected] = useState<Property | null>(null);
  const [focus, setFocus] = useState<LatLngBoundsExpression | null>(null);
  const climate: ClimateKey = res.climate;

  // residents per declaration, then split over its buildings
  const perDecl = useMemo(() => {
    const m = new Map<number, { d: Declaration; p: Property; r: Res }>();
    if (!pop) return m;
    for (const p of pf.properties) for (const d of p.declarations) {
      const r = residentsOf(d.id, d.heated_m2, pop, rents, social, ra, res);
      if (r) m.set(d.id, { d, p, r });
    }
    return m;
  }, [pf, pop, rents, social, ra, res]);
  const all: Row[] = useMemo(() => {
    if (!bld) return [];
    const out: Row[] = [];
    for (const mb of pf.buildings) {
      const b = bld.buildings[mb.key];
      const x = mb.decl ? perDecl.get(mb.decl.id) : undefined;
      if (!b || !x) continue;
      out.push({ key: mb.key, d: x.d, p: x.p, r: scaleResidents(x.r, b.share), share: b.share, address: b.address, addresses: b.addresses?.length ? b.addresses : b.address ? [b.address] : [],
        addressFrom: b.address_from ?? (b.address ? "register" : null), areaName: x.r.areaName ?? "–",
        cool: b.cool?.[climate] ?? null, coolFrom: b.cool_from });
    }
    return out;
  }, [pf, bld, perDecl, climate]);
  const rowOf = useMemo(() => new Map(all.map((x) => [x.key, x])), [all]);
  const areas = useMemo(() => [...new Set(all.map((x) => x.areaName))].sort((a, b) => a.localeCompare(b, "sv")), [all]);

  const val = (x: Row, k: ColourBy): number | null => k === "after" ? x.r.shareAfter : k === "today" ? x.r.shareToday
    : k === "heatAfter" ? x.cool?.[1] ?? null : k === "heatToday" ? x.cool?.[0] ?? null
    : k === "vulnerable" ? (x.r.persons ? x.r.vulnerable / x.r.persons : null) : k === "rent" ? x.r.rentM2 : x.r.income;
  const colour = (v: number | null, k: ColourBy) => v == null ? NO_CLASS : RAMP[BINS[k].filter((b) => v >= b).length];
  const fmtBin = (v: number, k: ColourBy) => (k === "rent" || k === "income" || k === "heatAfter" || k === "heatToday" ? n0(v) : `${n0(v * 100)} %`);
  const legend = [
    ...RAMP.map((c, i) => {
      const b = BINS[by];
      return { color: c, label: i === 0 ? `< ${fmtBin(b[0], by)}` : i === b.length ? `≥ ${fmtBin(b[b.length - 1], by)}` : `${fmtBin(b[i - 1], by)}–${fmtBin(b[i], by)}` };
    }),
    { color: NO_CLASS, label: t("No data") },
  ];
  const byName: Record<ColourBy, string> = {
    after: t("Households over the rent limit after renovation"), today: t("Households over the rent limit today"),
    heatAfter: t("Overheating after renovation"), heatToday: t("Overheating as today"),
    vulnerable: t("Heat-vulnerable residents"), rent: t("Rent per m²"), income: t("Income in the area"),
  };
  const bandName = (v: number | null) => (v == null ? "–" : t(COOL_BANDS[coolBand(v)].label));

  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    const key = (x: Row): number | string => sort.k === "area" ? `${x.areaName}|${x.address ?? "~"}` : sort.k === "address" ? x.address ?? "~"
      : sort.k === "persons" ? x.r.persons : sort.k === "vulnerable" ? x.r.vulnerable
      : sort.k === "heatToday" ? x.cool?.[0] ?? -1 : sort.k === "heatAfter" ? x.cool?.[1] ?? -1
      : sort.k === "rentM2" ? x.r.rentM2 : sort.k === "income" ? x.r.income ?? -1 : sort.k === "today" ? x.r.overToday : x.r.overAfter;
    return all.filter((x) => (!area || x.areaName === area) && (!s || [x.p.designation, x.areaName, ...x.addresses, ...x.d.addresses].some((v) => v?.toLowerCase().includes(s))))
      .sort((a, b) => { const p = key(a), r = key(b); const c = typeof p === "string" ? p.localeCompare(String(r), "sv") : p - (r as number); return sort.up ? c : -c; });
  }, [all, q, area, sort]);
  const shown = useMemo(() => new Set(rows.map((x) => x.key)), [rows]);
  /** Subtotals per neighbourhood (for the group rows when the table is sorted by neighbourhood). */
  const groupTot = useMemo(() => {
    const m = new Map<string, { n: number; persons: number; vulnerable: number; after: number; hot: number }>();
    for (const x of rows) {
      const g = m.get(x.areaName) ?? { n: 0, persons: 0, vulnerable: 0, after: 0, hot: 0 };
      g.n++; g.persons += x.r.persons; g.vulnerable += x.r.vulnerable; g.after += x.r.overAfter;
      if (x.cool && coolBand(x.cool[1]) >= 2) g.hot += x.r.vulnerable;
      m.set(x.areaName, g);
    }
    return m;
  }, [rows]);

  const tot = useMemo(() => {
    const o = { households: 0, persons: 0, today: 0, after: 0, vulnerable: 0, a80: 0, alone: 0, kids: 0, hotToday: 0, hotAfter: 0 };
    for (const x of all) {
      const r = x.r;
      o.households += r.households; o.persons += r.persons; o.today += r.overToday; o.after += r.overAfter;
      o.vulnerable += r.vulnerable; o.a80 += r.ages[4] ?? 0; o.alone += r.alone65 - r.alone80; o.kids += r.ages[0] ?? 0;
      if (x.cool && coolBand(x.cool[0]) >= 2) o.hotToday += r.vulnerable;
      if (x.cool && coolBand(x.cool[1]) >= 2) o.hotAfter += r.vulnerable;
    }
    return o;
  }, [all]);

  const pick = (x: Row) => {
    setSelected(x.p);
    const mb = pf.buildings.find((b) => b.key === x.key);
    setFocus(mb ? boundsOf([mb.ring]) : boundsOf(x.p.buildings.map((b) => b.ring)));
  };
  const head = (k: SortKey, label: string, num = true) => (
    <th className={num ? "num" : undefined} style={{ cursor: "pointer" }} onClick={() => setSort((s) => ({ k, up: s.k === k ? !s.up : !num }))}>
      {label}{sort.k === k ? (sort.up ? " ▲" : " ▼") : ""}
    </th>
  );
  const pct = (v: number | null) => (v == null ? "–" : `${n0(v * 100)} %`);
  const kindName: Record<Res["byKind"][number]["kind"], string> = {
    single: t("Living alone"), couple: t("Couples"), family: t("Families with children"), single_parent: t("Single parents"), other: t("Other households"),
  };
  const heatCell = (v: number | null | undefined, from: Row["coolFrom"]) => v == null ? "–" : (
    <span title={from === "declaration" ? t("No energy model of its own: the average of its declaration's buildings") : undefined}>
      {n0(v)}{from === "declaration" ? "*" : ""} <span style={{ color: "var(--muted)" }}>{bandName(v)}</span>
    </span>
  );
  const COLS = 13;

  if (!pop || !rents || !social || !bld) return <div className="ft-card ft-pf-panel">{t("Loading…")}</div>;
  return (
    <>
      <div className="ft-card ft-pf-panel">
        <h2 className="ft-h2">{t("Who lives here, and who could afford a rent increase?")}</h2>
        <p className="ft-pf-lead">
          {t("About {h} households and {p} residents in {n} buildings. With a rent increase of {i} after renovation, about {a} households would pay more than {l} % of their income in rent (today about {b}).", {
            h: n0(tot.households), p: n0(tot.persons), n: n0(all.length), i: `${n0(res.increase * 100)} %`, a: n0(tot.after), l: n0(res.threshold * 100), b: n0(tot.today),
          })}
        </p>
        <div className="ft-pf-kpis ft-pf-kpis4 compact">
          {[
            [t("Households"), `≈ ${n0(tot.households)}`, t("{p} residents, {k} children aged 0–5", { p: n0(tot.persons), k: n0(tot.kids) })],
            [t("Over the rent limit today"), `≈ ${n0(tot.today)}`, tot.households ? t("{p} of households", { p: pct(tot.today / tot.households) }) : ""],
            [t("Over the rent limit after renovation"), `≈ ${n0(tot.after)}`, tot.households ? t("{p} of households, +{d}", { p: pct(tot.after / tot.households), d: n0(tot.after - tot.today) }) : ""],
            [t("Heat-vulnerable residents"), `≈ ${n0(tot.vulnerable)}`, t("{a} of them in buildings that overheat a lot ({c}); {b} after renovation", { a: n0(tot.hotToday), b: n0(tot.hotAfter), c: t(CLIMATE_NAMES[climate]) })],
          ].map(([k, v, x]) => (
            <div key={k} className="ft-pf-kpi"><div className="k">{k}</div><div className="v">{v}</div><div className="s">{x}</div></div>
          ))}
        </div>
        <div className="ft-pf-classbar" style={{ marginTop: 10 }}>
          <span>{t("Rent increase after renovation")}</span>
          {INCREASE_PRESETS.map((p) => (
            <button key={p.v} className={`ft-pf-chip${Math.abs(res.increase - p.v) < 1e-9 ? " on" : ""}`} onClick={() => updRes({ increase: p.v })}>{t(p.label)}</button>
          ))}
          <label style={{ marginLeft: 8 }}>{t("Own value")} <input className="ft-pf-num" type="number" step="1" min={0} max={200} value={+(res.increase * 100).toFixed(1)}
            onChange={(e) => updRes({ increase: Math.max(0, Number(e.target.value) || 0) / 100 })} style={{ width: 60 }} /> %</label>
          <label style={{ marginLeft: 16 }}>{t("Rent limit, share of income")} <input className="ft-pf-num" type="number" step="1" min={5} max={80} value={+(res.threshold * 100).toFixed(1)}
            onChange={(e) => updRes({ threshold: Math.min(0.8, Math.max(0.05, (Number(e.target.value) || 30) / 100)) })} style={{ width: 60 }} /> %</label>
        </div>
        <div className="ft-pf-classbar">
          <span>{t("Climate for overheating")}</span>
          {(Object.keys(CLIMATE_NAMES) as ClimateKey[]).map((k) => (
            <button key={k} className={`ft-pf-chip${climate === k ? " on" : ""}`} onClick={() => updRes({ climate: k })}>{t(CLIMATE_NAMES[k])}</button>
          ))}
        </div>
        <p className="ft-pf-note">
          {t("Energy measures alone normally allow no rent increase (rents include heating); increases come with a raised standard - kitchens, bathrooms, pipes - negotiated with the Swedish Union of Tenants. The presets are measured cases (KTH 2020). Rent limit: 30 % of disposable income is a common rule of thumb; Eurostat counts more than 40 % as overburdened.")}{" "}
          {t("Overheating = the heat that would have to be removed to keep indoors at most 26 °C (the Public Health Agency's summer guide value), kWh per m² a year (the homes have no cooling): {b}. These bands are this tool's own, not an official limit. After renovation = new windows, walls, roof and ground floor insulation; better insulation and tighter windows keep summer heat in.", {
            b: COOL_BANDS.map((x, i) => `${t(x.label)} ${i === 0 ? `< ${x.to}` : x.to == null ? `≥ ${COOL_BANDS[i - 1].to}` : `${COOL_BANDS[i - 1].to}–${x.to}`}`).join(", "),
          })}
        </p>
      </div>

      <div className="ft-pf-classbar">
        <span>{t("Colour the map by")}</span>
        {(Object.keys(byName) as ColourBy[]).map((k) => (
          <button key={k} className={`ft-pf-chip${by === k ? " on" : ""}`} onClick={() => setBy(k)}>{byName[k]}</button>
        ))}
      </div>

      <div className="ft-pf-grid ft-pf-grid-exp">
        <div className="ft-card ft-pf-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
            <h2 className="ft-h2">{t("Buildings")}</h2>
            <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("{n} shown", { n: rows.length })}</span>
            <label style={{ fontSize: 12.5 }}>{t("Neighbourhood")}{" "}
              <select className="ft-pf-select" value={area} onChange={(e) => setArea(e.target.value)}>
                <option value="">{t("All ({n})", { n: areas.length })}</option>
                {areas.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label className="ft-pf-search"><Search size={14} />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search property, address or area")} />
            </label>
          </div>
          <div className="ft-pf-scroll">
            <table className="ft-pf-table ft-pf-compact">
              <thead><tr>
                <th />{head("area", t("Neighbourhood"), false)}{head("address", t("Address"), false)}<th>{t("Property")}</th>
                <th className="num">{t("Apartments")}</th>{head("persons", t("Residents"))}{head("vulnerable", t("Heat-vulnerable"))}
                {head("heatToday", t("Overheating, kWh/m² a year"))}{head("heatAfter", t("After renovation"))}
                {head("rentM2", t("Rent, SEK/m² a year"))}{head("income", t("Income in the area, SEK a year"))}
                {head("today", t("Over the limit today"))}{head("after", t("Over the limit after"))}
              </tr></thead>
              <tbody>
                {rows.map((x, i) => {
                  const r = x.r, isOpen = open === x.key;
                  const newGroup = sort.k === "area" && (i === 0 || rows[i - 1].areaName !== x.areaName);
                  const g = groupTot.get(x.areaName);
                  return (
                    <Fragment key={x.key}>
                      {newGroup && g && (
                        <tr className="ft-pf-group" style={{ background: "#eef0f3" }}>
                          <td /><td colSpan={COLS - 1}>
                            <b>{x.areaName}</b>{" "}
                            <span style={{ color: "var(--muted)" }}>
                              {t("{n} buildings · ≈ {p} residents · ≈ {v} heat-vulnerable, {h} of them in buildings that overheat a lot after renovation · ≈ {a} households over the rent limit after renovation", {
                                n: g.n, p: n0(g.persons), v: n0(g.vulnerable), h: n0(g.hot), a: n0(g.after) })}
                            </span>
                          </td>
                        </tr>
                      )}
                      <tr className={isOpen ? "sel" : undefined} style={{ cursor: "pointer" }} onClick={() => { setOpen(isOpen ? null : x.key); pick(x); }}>
                        <td>{isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</td>
                        <td>{x.areaName}</td>
                        <td title={x.addressFrom === "nearest" ? t("No address in the register: the nearest address (OpenStreetMap)") : x.addresses.join(", ")}>
                          {x.addresses.length ? <>{x.addressFrom === "nearest" ? `${t("near")} ` : ""}{x.addresses.join(", ")}</> : <span style={{ color: "var(--muted)" }}>{t("No address in the register")}</span>}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>{x.p.designation}</td>
                        <td className="num" title={r.apartmentsFrom === "estimate" ? t("Not in the declaration: estimated from the heated area") : undefined}>≈ {n0(r.apartments)}</td>
                        <td className="num">≈ {n0(r.persons)}</td>
                        <td className="num">≈ {n0(r.vulnerable)}</td>
                        <td className="num">{heatCell(x.cool?.[0], x.coolFrom)}</td>
                        <td className="num">{heatCell(x.cool?.[1], x.coolFrom)}</td>
                        <td className="num" title={r.rentSource === "average" ? t("No apartment advertised: Poseidon's average") : undefined}>{n0(r.rentM2)}{r.rentSource === "average" ? "*" : ""}</td>
                        <td className="num">{r.income ? n0(r.income) : "–"}</td>
                        <td className="num">{r.income ? `≈ ${n0(r.overToday)} (${pct(r.shareToday)})` : "–"}</td>
                        <td className="num"><b>{r.income ? `≈ ${n0(r.overAfter)} (${pct(r.shareAfter)})` : "–"}</b></td>
                      </tr>
                      {isOpen && <tr className="ft-pf-units"><td /><td colSpan={COLS - 1}><Detail x={x} rents={rents} res={res} n0={n0} pct={pct} kindName={kindName} ageNames={pop.age_groups} /></td></tr>}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <PortfolioMap buildings={pf.buildings} focus={focus} selected={selected} onSelect={(p) => setSelected(p)}
          fill={(b: MapBuilding) => { const x = rowOf.get(b.key); return x ? colour(val(x, by), by) : NO_CLASS; }}
          dim={(b) => (!!q.trim() || !!area) && !shown.has(b.key)}
          info={(b) => {
            const x = rowOf.get(b.key);
            if (!x) return <div>{t("No residents data for this building")}</div>;
            const v = val(x, by);
            return <div>{x.address ?? x.p.designation} · {x.areaName} · {t("About {p} residents in {a} apartments", { p: n0(x.r.persons), a: n0(x.r.apartments) })} · {byName[by]}: {
              by === "rent" || by === "income" ? (v == null ? "–" : n0(v)) : by === "heatAfter" || by === "heatToday" ? (v == null ? "–" : `${n0(v)} kWh/m² (${bandName(v)})`) : pct(v)}</div>;
          }}
          legend={legend} />
      </div>

      <p className="ft-pf-foot">
        {t("Residents: GAPSIM, a synthetic population of Gothenburg for 2019 (Somanath, Thuvander & Hollberg 2024, CC BY 4.0). Its people are not real; each neighbourhood matches the census. GAPSIM's split over buildings is not real, so each neighbourhood's mix of apartment households is scaled to the building's apartments - building figures are expected values (≈).")}{" "}
        {t("A declaration's residents are split over its buildings by floor area.")}{" "}
        {t("Addresses: the property register's, else the OpenStreetMap addresses inside the outline, else the nearest one (\"near\") - © OpenStreetMap contributors.")}{" "}
        {t("Rent: the median rent per m² of the declaration's apartments advertised on Boplats from {a} to {b}; * = none advertised, Poseidon's average.", { a: rents.ads_from ?? "", b: rents.ads_to ?? "" })}{" "}
        {t("Income: equivalised disposable income per person in the building's statistical area (SCB, {y}), spread around the area's median using its mean; a household's income = that × its consumption units (SCB's scale). The area includes owners, whose incomes are often higher, so the counts over the limit are more likely too low than too high.", { y: social.year })}{" "}
        {t("Overheating: the energy model (EPSM RC) with today's weather and future climates (2050 and 2080, moderate and high emissions); * = no model of its own, its declaration's average. Heat-recovery ventilation is left out because the model has no summer bypass. A building that \"overheats a lot\" is in the high or very high band.")}{" "}
        {t("Heat-vulnerable: aged 80+, children aged 0–5, and people aged 65–79 living alone.")}
        {pop.missing_areas.length > 0 && <> {t("No population data for: {a}.", { a: pop.missing_areas.join(", ") })}</>}
      </p>
    </>
  );
}

const norm = (a: string | null | undefined) => (a ?? "").toLowerCase().replace(/\s+/g, " ").replace(/(\d+)\s*([a-z])\b/g, "$1$2").trim();

function Detail({ x, rents, res, n0, pct, kindName, ageNames }: {
  x: Row; rents: RentData; res: ResidentAssumptions; n0: (v: number | null | undefined) => string; pct: (v: number | null) => string;
  kindName: Record<Res["byKind"][number]["kind"], string>; ageNames: string[];
}) {
  const t = useT();
  const r = x.r, units = rents.declarations[String(x.d.id)]?.units ?? [];
  const here = x.addressFrom === "nearest" ? [] : x.addresses.map(norm).filter(Boolean);
  const atThis = (u: { address: string }) => here.some((h) => norm(u.address).startsWith(h));
  const sorted = [...units].sort((a, b) => Number(atThis(b)) - Number(atThis(a)));
  const maxAge = Math.max(1, ...r.ages);
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(220px, 1fr) minmax(260px, 1.2fr)", gap: 16, padding: "6px 0" }}>
      <div>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("Residents by age (about)")}</div>
        {r.ages.map((v, i) => (
          <div key={i} style={{ display: "grid", gridTemplateColumns: "56px 1fr 40px", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <span>{ageNames[i]}</span>
            <span style={{ background: "#eef0f3", height: 10 }}><span style={{ display: "block", height: 10, width: `${(v / maxAge) * 100}%`, background: "#455264" }} /></span>
            <span className="num" style={{ textAlign: "right" }}>{n0(v)}</span>
          </div>
        ))}
        <div style={{ fontSize: 12.5, marginTop: 6 }}>
          {t("Living alone aged 65+: about {a} (80+: {b}). Households with children: about {c}, of them single parents: {d}.", { a: n0(r.alone65), b: n0(r.alone80), c: n0(r.withChildren), d: n0(r.singleParent) })}
        </div>
        <div style={{ fontSize: 12.5, marginTop: 6 }}>
          {t("This building is {s} of its declaration's floor area ({d}: {a}).", { s: pct(x.share), d: x.p.designation, a: x.d.addresses.join(", ") })}
        </div>
      </div>
      <div>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("Over the rent limit ({l} % of income), by household", { l: n0(res.threshold * 100) })}</div>
        <table className="ft-pf-table">
          <thead><tr><th>{t("Household")}</th><th className="num">{t("Households")}</th><th className="num">{t("Today")}</th><th className="num">{t("After renovation")}</th></tr></thead>
          <tbody>
            {[...r.byKind].sort((a, b) => b.households - a.households).map((k) => (
              <tr key={k.kind}><td>{kindName[k.kind]}</td><td className="num">{n0(k.households)}</td>
                <td className="num">{r.income ? `${n0(k.today)} (${pct(k.households ? k.today / k.households : null)})` : "–"}</td>
                <td className="num">{r.income ? `${n0(k.after)} (${pct(k.households ? k.after / k.households : null)})` : "–"}</td></tr>
            ))}
          </tbody>
        </table>
        <div style={{ fontSize: 12.5, marginTop: 4 }}>
          {t("Average apartment {m} m², rent about {s} SEK a month today, {a} after.", { m: n0(r.flatM2), s: n0(((r.flatM2 ?? 0) * r.rentM2) / 12), a: n0(((r.flatM2 ?? 0) * r.rentM2 * (1 + res.increase)) / 12) })}
        </div>
      </div>
      <div style={{ gridColumn: "1 / -1" }}>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>{units.length ? t("Apartments advertised on Boplats in this declaration ({n}); bold = at this building's address", { n: units.length }) : t("No apartment in this declaration has been advertised on Boplats yet.")}</div>
        {units.length > 0 && (
          <table className="ft-pf-table">
            <thead><tr><th>{t("Address")}</th><th className="num">{t("Rooms")}</th><th className="num">m²</th><th className="num">{t("Floor")}</th>
              <th className="num">{t("Rent, SEK a month")}</th><th className="num">{t("Rent, SEK/m² a year")}</th><th>{t("Advertised")}</th><th /></tr></thead>
            <tbody>
              {sorted.map((u, i) => (
                <tr key={i} style={atThis(u) ? { fontWeight: 600 } : undefined}><td>{u.address}</td><td className="num">{u.rooms ?? "–"}</td><td className="num">{u.m2 ?? "–"}</td><td className="num">{u.floor ?? "–"}</td>
                  <td className="num">{n0(u.rent)}</td><td className="num">{u.m2 ? n0((u.rent * 12) / u.m2) : "–"}</td><td>{u.seen}</td>
                  <td><a href={u.url} target="_blank" rel="noreferrer" title={t("The ad on Boplats")}><ExternalLink size={12} /></a></td></tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
