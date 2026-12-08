/* Framtiden AB: the portfolio overview (2026-12-08). Subsidiaries as sheet tabs - only Poseidon has
   data so far, the others are greyed out. For Poseidon: key figures, the energy-class spread, a map
   coloured by energy class, the best and worst properties, and every property in a sortable table. */
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { LatLngBoundsExpression } from "leaflet";
import { Loader2, Search, X } from "lucide-react";
import { useT, useLang } from "@planner/i18n";
import { usePortfolio, COMPANIES, CLASSES, CLASS_COLOR, NO_CLASS, type Property, type MapBuilding } from "./portfolioData";
import PortfolioMap, { boundsOf } from "./PortfolioMap";
import ClassBadge from "./ClassBadge";
import Expiring from "./Expiring";
import ClimateGoal from "./ClimateGoal";

type SortKey = "designation" | "address" | "city_area" | "apartments" | "heated_m2" | "mainClass" | "kwh_m2" | "approved" | "validUntil" | "nBuildings";
const VIEWS = ["overview", "expiring", "goal"] as const;
type View = (typeof VIEWS)[number];

export default function Portfolio() {
  const t = useT();
  const lang = useLang();
  const pf = usePortfolio();
  const [company, setCompany] = useState<string>("poseidon");
  const [classFilter, setClassFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<Property | null>(null);
  const [focus, setFocus] = useState<LatLngBoundsExpression | null>(null);
  const [q, setQ] = useState("");
  const [params, setParams] = useSearchParams();
  const view: View = (VIEWS as readonly string[]).includes(params.get("view") ?? "") ? (params.get("view") as View) : "overview";
  const setView = (v: View) => setParams((ps) => { const n = new URLSearchParams(ps); if (v === "overview") n.delete("view"); else n.set("view", v); return n; }, { replace: true });
  const viewName: Record<View, string> = { overview: t("Portfolio overview"), expiring: t("Expiring declarations"), goal: t("Climate goal") };
  const [sort, setSort] = useState<{ k: SortKey; up: boolean }>({ k: "kwh_m2", up: false });

  const locale = lang === "sv" ? "sv-SE" : "en-GB";
  const n0 = (v: number | null | undefined) => (v == null ? "–" : Math.round(v).toLocaleString(locale));
  const pct = (v: number) => `${(v * 100).toLocaleString(locale, { maximumFractionDigits: 0 })} %`;

  const stats = useMemo(() => {
    if (!pf) return null;
    const ps = pf.properties;
    const decls = ps.flatMap((p) => p.declarations);
    const area = decls.reduce((s, d) => s + (d.heated_m2 ?? 0), 0);
    const withKwh = decls.filter((d) => d.kwh_m2 != null && d.heated_m2);
    const avg = withKwh.reduce((s, d) => s + d.kwh_m2! * d.heated_m2!, 0) / Math.max(1, withKwh.reduce((s, d) => s + d.heated_m2!, 0));
    const byClass = CLASSES.map((c) => {
      const ds = decls.filter((d) => d.class === c);
      return { c, n: ds.length, area: ds.reduce((s, d) => s + (d.heated_m2 ?? 0), 0), props: ps.filter((p) => p.mainClass === c).length };
    });
    const renewBy = `${Number(pf.today.slice(0, 4)) + 2}-12-31`;
    const renew = decls.filter((d) => d.approved && `${Number(d.approved.slice(0, 4)) + 10}${d.approved.slice(4)}` <= renewBy).length;
    return {
      properties: ps.length, buildings: pf.buildings.filter((b) => !b.plot).length,
      apartments: ps.reduce((s, p) => s + (p.apartments ?? 0), 0),
      area, avg, decls: decls.length, withDecl: ps.filter((p) => p.declarations.length).length,
      byClass, maxArea: Math.max(...byClass.map((r) => r.area)), renew, renewYear: renewBy.slice(0, 4),
      oldRules: decls.filter((d) => d.measure === "specific").length,
      noDecl: ps.filter((p) => !p.declarations.length),
    };
  }, [pf]);

  /** Best and worst properties - in the chosen energy class, or across all. A small class is split
   *  in two halves so no property is in both lists. */
  const ranking = useMemo(() => {
    if (!pf) return { best: [] as Property[], worst: [] as Property[], n: 0 };
    const ranked = pf.properties.filter((p) => p.kwh_m2 != null && (!classFilter || p.mainClass === classFilter)).sort((a, b) => a.kwh_m2! - b.kwh_m2!);
    const k = Math.min(10, Math.ceil(ranked.length / 2));
    return { best: ranked.slice(0, k), worst: ranked.slice(ranked.length - Math.min(k, ranked.length - k)).reverse(), n: ranked.length };
  }, [pf, classFilter]);

  const rows = useMemo(() => {
    if (!pf) return [];
    const s = q.trim().toLowerCase();
    const list = pf.properties.filter((p) =>
      (!classFilter || p.mainClass === classFilter) &&
      (!s || [p.designation, p.address, p.city_area, ...p.declarations.flatMap((d) => d.addresses)].some((x) => x?.toLowerCase().includes(s))));
    const v = (p: Property) => (p[sort.k] ?? null) as string | number | null;
    return list.sort((a, b) => {
      const x = v(a), y = v(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1; // blanks last either way
      if (y == null) return -1;
      const r = typeof x === "number" ? x - (y as number) : String(x).localeCompare(String(y), "sv", { numeric: true });
      return sort.up ? r : -r;
    });
  }, [pf, q, classFilter, sort]);

  const pick = (p: Property) => {
    setSelected(p);
    setFocus(boundsOf(p.buildings.map((b) => b.ring)));
  };

  const head = (k: SortKey, label: string, num = false) => (
    <th className={`ft-pf-sort${num ? " num" : ""}`} onClick={() => setSort((s) => ({ k, up: s.k === k ? !s.up : !num }))}
      aria-sort={sort.k === k ? (sort.up ? "ascending" : "descending") : "none"}>
      {label}{sort.k === k ? (sort.up ? " ▲" : " ▼") : ""}
    </th>
  );

  const fill = (b: MapBuilding) => (b.decl?.class ? CLASS_COLOR[b.decl.class] : NO_CLASS);
  const dim = (b: MapBuilding) => !!classFilter && (b.decl?.class ?? null) !== classFilter;

  const RankTable = ({ list, title, note }: { list: Property[]; title: string; note: string }) => (
    <div className="ft-card ft-pf-panel">
      <h2 className="ft-h2">{title}</h2>
      <p className="ft-pf-note">{note}</p>
      <table className="ft-pf-table">
        <thead><tr><th className="num">#</th><th>{t("Property")}</th><th>{t("Address")}</th><th>{t("Class")}</th><th className="num">{t("kWh per m²")}</th></tr></thead>
        <tbody>
          {list.map((p, i) => (
            <tr key={p.designation} className={selected === p ? "sel" : undefined} onClick={() => pick(p)}>
              <td className="num">{i + 1}</td><td>{p.designation}</td><td>{p.address ?? "–"}</td>
              <td><ClassBadge c={p.mainClass} /></td><td className="num">{n0(p.kwh_m2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="ft-pf">
      <div className="ft-pf-top">
        <div>
          <div className="ft-eyebrow">{t("Framtiden AB")}</div>
          <h1 className="ft-hero-title" style={{ margin: 0 }}>{t("Portfolio")}</h1>
        </div>
      </div>

      <nav className="ft-pf-views" role="tablist">
        {VIEWS.map((v) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? "on" : undefined} onClick={() => setView(v)}>{viewName[v]}</button>
        ))}
      </nav>

      <div className="ft-pf-tabs" role="tablist">
        {COMPANIES.map((c) => (
          <button key={c.id} role="tab" aria-selected={company === c.id} disabled={!c.data}
            className={`ft-pf-tab${company === c.id ? " on" : ""}`} onClick={() => setCompany(c.id)}
            title={c.data ? c.full : `${c.full} - ${t("no data yet")}`}>
            {c.name}{!c.data && <small>{t("no data yet")}</small>}
          </button>
        ))}
      </div>

      {!pf || !stats ? (
        <div className="ft-card" style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--muted)" }}>
          <Loader2 size={14} className="animate-spin" /> {t("Loading Poseidon's buildings…")}
        </div>
      ) : view === "expiring" ? (
        <Expiring pf={pf} n0={n0} />
      ) : view === "goal" ? (
        <ClimateGoal pf={pf} n0={n0} />
      ) : (
        <>
          <div className="ft-pf-grid">
            <div className="ft-card ft-pf-panel">
              <h2 className="ft-h2">{t("Energy classes")}</h2>
              <p className="ft-pf-note">{t("Click a class to show only those properties on the map and in the table.")}</p>
              <table className="ft-pf-table ft-pf-classes">
                <thead><tr><th>{t("Class")}</th><th className="num">{t("Properties")}</th><th className="num">{t("Declarations")}</th><th className="num">{t("Heated area, m²")}</th><th style={{ width: "38%" }}>{t("Share of heated area")}</th></tr></thead>
                <tbody>
                  {stats.byClass.map((r) => (
                    <tr key={r.c} className={classFilter === r.c ? "sel" : undefined} onClick={() => setClassFilter((f) => (f === r.c ? null : r.c))}>
                      <td><ClassBadge c={r.c} /></td>
                      <td className="num">{n0(r.props)}</td>
                      <td className="num">{n0(r.n)}</td>
                      <td className="num">{n0(r.area)}</td>
                      <td>
                        <div className="ft-pf-bar"><span style={{ width: `${(r.area / stats.maxArea) * 100}%`, background: CLASS_COLOR[r.c] }} /><em>{pct(r.area / stats.area)}</em></div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr><td>{t("Total")}</td><td className="num">{n0(stats.withDecl)}</td><td className="num">{n0(stats.decls)}</td><td className="num">{n0(stats.area)}</td><td>{t("{n} properties have no energy declaration", { n: stats.noDecl.length })}</td></tr>
                </tfoot>
              </table>
              {classFilter && (
                <button className="ft-btn" style={{ marginTop: 10 }} onClick={() => setClassFilter(null)}><X size={13} /> {t("Show all classes")}</button>
              )}
            </div>

            <PortfolioMap buildings={pf.buildings} focus={focus} selected={selected} onSelect={(p) => setSelected(p)} fill={fill} dim={dim}
              info={(b) => b.decl ? (
                <div>{t("Energy class {c}", { c: b.decl.class ?? "–" })} · {n0(b.decl.kwh_m2)} kWh/m² · {t("declared {d}", { d: b.decl.approved ?? "–" })}</div>
              ) : (
                <div>{b.plot ? t("No building registered on the property") : t("No energy declaration found for this building")}</div>
              )}
              legend={[...CLASSES.map((c) => ({ color: CLASS_COLOR[c], label: c })), { color: NO_CLASS, label: t("No declaration") }]} />
          </div>

          {selected && (
            <div className="ft-card ft-pf-panel ft-pf-detail">
              <div style={{ display: "flex", alignItems: "baseline", gap: 12 }}>
                <h2 className="ft-h2">{selected.designation}</h2>
                <span style={{ color: "var(--muted)" }}>{[selected.address, selected.city_area].filter(Boolean).join(" · ")}</span>
                <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setSelected(null)}><X size={13} /> {t("Close")}</button>
              </div>
              {selected.declarations.length === 0 ? (
                <p className="ft-pf-note">{t("No energy declaration found for this property.")}</p>
              ) : (
                <table className="ft-pf-table" style={{ marginTop: 8 }}>
                  <thead><tr><th>{t("Addresses")}</th><th>{t("Class")}</th><th className="num">{t("kWh per m²")}</th><th className="num">{t("Heated area, m²")}</th><th className="num">{t("Built")}</th><th className="num">{t("Apartments")}</th><th>{t("Declared")}</th><th>{t("Heating")}</th><th>{t("Ventilation heat recovery")}</th></tr></thead>
                  <tbody>
                    {selected.declarations.map((d) => (
                      <tr key={d.id}>
                        <td>{d.addresses.length > 4 ? `${d.addresses.slice(0, 4).join(", ")} ${t("and {n} more", { n: d.addresses.length - 4 })}` : d.addresses.join(", ")}</td>
                        <td><ClassBadge c={d.class} /></td><td className="num">{n0(d.kwh_m2)}{d.measure === "specific" ? " *" : ""}</td>
                        <td className="num">{n0(d.heated_m2)}</td><td className="num">{d.built ?? "–"}</td><td className="num">{n0(d.apartments)}</td>
                        <td>{d.approved ?? "–"}</td><td>{d.district_heating ? t("District heating") : t("Other")}</td><td>{d.heat_recovery ? t("Yes") : t("No")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          <div className="ft-pf-classbar">
            <span>{t("Best and worst in energy class")}</span>
            <button className={`ft-pf-chip${!classFilter ? " on" : ""}`} onClick={() => setClassFilter(null)}>{t("All")}</button>
            {CLASSES.map((c) => (
              <button key={c} className={`ft-pf-chip${classFilter === c ? " on" : ""}`} onClick={() => setClassFilter((f) => (f === c ? null : c))}
                disabled={!stats.byClass.find((r) => r.c === c)?.props}>
                <ClassBadge c={c} />
              </button>
            ))}
            <em>{classFilter ? t("{n} properties in class {c}", { n: ranking.n, c: classFilter }) : t("{n} properties with a declaration", { n: ranking.n })}</em>
          </div>
          <div className="ft-pf-grid2">
            <RankTable list={ranking.best} title={classFilter ? t("Doing best in class {c}", { c: classFilter }) : t("Doing best")}
              note={t("The {n} properties with the lowest energy use per m² of heated floor area.", { n: ranking.best.length })} />
            <RankTable list={ranking.worst} title={classFilter ? t("Doing worst in class {c}", { c: classFilter }) : t("Doing worst")}
              note={t("The {n} properties with the highest energy use per m² of heated floor area.", { n: ranking.worst.length })} />
          </div>

          <div className="ft-card ft-pf-panel">
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
              <h2 className="ft-h2">{t("All properties")}</h2>
              <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("{n} shown", { n: rows.length })}{classFilter ? ` · ${t("class {c}", { c: classFilter })}` : ""}</span>
              <label className="ft-pf-search">
                <Search size={14} />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search property, address or area")} />
              </label>
            </div>
            <div className="ft-pf-scroll">
              <table className="ft-pf-table">
                <thead><tr>
                  {head("designation", t("Property"))}{head("address", t("Address"))}{head("city_area", t("City area"))}
                  {head("apartments", t("Apartments"), true)}{head("heated_m2", t("Heated area, m²"), true)}
                  {head("mainClass", t("Class"))}{head("kwh_m2", t("kWh per m²"), true)}
                  {head("approved", t("Declared"))}{head("validUntil", t("Valid until"))}{head("nBuildings", t("Buildings"), true)}
                </tr></thead>
                <tbody>
                  {rows.map((p) => {
                    const soon = p.validUntil && p.validUntil <= `${stats.renewYear}-12-31`;
                    return (
                      <tr key={p.designation} className={selected === p ? "sel" : undefined} onClick={() => pick(p)}>
                        <td>{p.designation}</td><td>{p.address ?? "–"}</td><td>{p.city_area ?? "–"}</td>
                        <td className="num">{n0(p.apartments)}</td><td className="num">{p.heated_m2 ? n0(p.heated_m2) : "–"}</td>
                        <td>
                          <ClassBadge c={p.mainClass} />
                          {p.classes.length > 1 && <span className="ft-pf-also">{p.classes.filter((c) => c !== p.mainClass).join(" ")}</span>}
                        </td>
                        <td className="num">{n0(p.kwh_m2)}</td>
                        <td>{p.approved ?? "–"}</td>
                        <td className={soon ? "ft-pf-soon" : undefined}>{p.validUntil ?? "–"}{soon ? ` ⚠ ${t("renew")}` : ""}</td>
                        <td className="num">{p.nBuildings}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <p className="ft-pf-foot">
            {t("Energy use is the figure on each building's energy declaration, in kWh per m² of heated floor area per year. A property with several declarations is shown with their area-weighted average, and its class is the one covering most of its floor area (other classes on the property are listed beside it).")}{" "}
            {t("* {n} of the declarations were made before Boverket's 2019 rules and give specific energy use; the newer ones give the primary energy number, which weighs electricity more. The two are close for buildings on district heating, but not identical.", { n: stats.oldRules })}{" "}
            {t("A declaration is valid for 10 years.")}{" "}
            {t("Sources: Poseidon's annual report 2025 (property register), Lantmäteriet (property boundaries and buildings), Boverket (energy declarations approved up to 30 June 2025).")}
          </p>
        </>
      )}
    </div>
  );
}
