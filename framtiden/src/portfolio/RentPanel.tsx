/* Framtiden AB → Climate goal → step 4, rent and profitability (2026-12-08): rents today (Boplats),
   after the renovation and in a future year, the rent increase each building would need to pay its
   renovation back, and the rent against the neighbourhood's income. Method and sources: rent.ts. */
import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, RotateCcw, Search, Settings2 } from "lucide-react";
import { useT } from "@planner/i18n";
import type { Assumptions, Bm, Result } from "./climate";
import type { Declaration, Property } from "./portfolioData";
import ClassBadge from "./ClassBadge";
import { RENT_DEFAULTS, RENT_SOURCES, THIS_YEAR, rentOf, type RentAssumptions, type RentData, type RentResult, type SocialData } from "./rent";

const STORE = "ft-portfolio-rent";
const loadRa = (): RentAssumptions => { try { return { ...RENT_DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") }; } catch { return RENT_DEFAULTS; } };
let rentsP: Promise<RentData> | null = null, socialP: Promise<SocialData> | null = null;
const loadRents = () => (rentsP ??= import("./portfolioRents.json").then((m) => (m.default ?? m) as unknown as RentData));
const loadSocial = () => (socialP ??= import("./portfolioSocial.json").then((m) => (m.default ?? m) as unknown as SocialData));

/** How realistic the break-even rent increase is (words in the legend too). */
const band = (be: number | null, ra: RentAssumptions) => be == null ? null : be <= 0.03 ? "pos" : be <= ra.standard ? "warn" : "neg";

type Row = { b: Bm; d: Declaration; p: Property; x: Result };
type SortKey = "designation" | "rentM2" | "rentYear" | "breakEven" | "burden" | "units";

export default function RentPanel({ rows, a, n0, optionName, onPick }: {
  rows: Row[]; a: Assumptions; n0: (v: number | null | undefined) => string; optionName: string; onPick: (r: Row) => void;
}) {
  const t = useT();
  const [rents, setRents] = useState<RentData | null>(null);
  const [social, setSocial] = useState<SocialData | null>(null);
  const [ra, setRa] = useState<RentAssumptions>(loadRa);
  const [showA, setShowA] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; up: boolean }>({ k: "breakEven", up: true });
  useEffect(() => { void loadRents().then(setRents); void loadSocial().then(setSocial); }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(ra)); }, [ra]);

  const list = useMemo(() => rows.map((r) => ({ ...r, rr: rentOf(r.d.id, r.b.atemp, r.d.apartments, r.x, a, ra, rents, social) })), [rows, a, ra, rents, social]);
  const s = useMemo(() => {
    const out = { rent: 0, after: 0, future: 0, futureAfter: 0, changed: 0, profitable: 0, advertised: 0, units: 0, be: [] as number[], realistic: 0, standard: 0 };
    for (const { x, rr } of list) {
      out.rent += rr.rentYear; out.after += rr.rentAfterYear; out.future += rr.future; out.futureAfter += rr.futureAfter;
      out.units += rr.units.length; if (rr.source === "boplats") out.advertised++;
      if (x.changed) {
        out.changed++;
        if (rr.profitable) out.profitable++;
        if (rr.breakEven != null) { out.be.push(rr.breakEven); if (rr.breakEven <= 0.03) out.realistic++; else if (rr.breakEven <= ra.standard) out.standard++; }
      }
    }
    out.be.sort((p, r) => p - r);
    return { ...out, beMedian: out.be.length ? out.be[Math.floor(out.be.length / 2)] : null };
  }, [list, ra.standard]);

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    const v = (r: (typeof list)[number]): number | string | null => {
      switch (sort.k) {
        case "designation": return r.p.designation;
        case "rentM2": return r.rr.rentM2;
        case "rentYear": return r.rr.rentYear;
        case "breakEven": return r.rr.breakEven;
        case "burden": return r.rr.burden;
        case "units": return r.rr.units.length;
      }
    };
    return list.filter((r) => !k || [r.p.designation, r.p.address, r.p.city_area, ...r.d.addresses].some((x) => x?.toLowerCase().includes(k)))
      .sort((x, y) => {
        const p = v(x), r = v(y);
        if (p == null && r == null) return 0;
        if (p == null) return 1;
        if (r == null) return -1;
        const c = typeof p === "number" ? p - (r as number) : String(p).localeCompare(String(r), "sv", { numeric: true });
        return sort.up ? c : -c;
      });
  }, [list, q, sort]);

  if (!rents || !social) return null;
  const pct = (v: number | null) => (v == null ? "–" : v > 9.99 ? "> 999 %" : `${n0(v * 100)} %`);
  const msek = (v: number) => (v / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const ksek = (v: number) => n0(v / 1000);
  const g = Math.pow(1 + ra.growth, Math.max(0, ra.year - THIS_YEAR));
  const head = (k: SortKey, label: string, num = true) => (
    <th className={`ft-pf-sort${num ? " num" : ""}`} onClick={() => setSort((x) => ({ k, up: x.k === k ? !x.up : true }))}>
      {label}{sort.k === k ? (sort.up ? " ▲" : " ▼") : ""}
    </th>
  );
  const beWord = { pos: t("Within what energy measures can justify (up to 3 %)"), warn: t("Needs a standard-raising renovation too"), neg: t("More than a standard-raising renovation gives") };
  const one = list.length === 1 ? list[0] : null;

  return (
    <>
      <div className="ft-card ft-pf-panel">
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <h2 className="ft-h2">{t("Rent and profitability: {o}", { o: optionName })}</h2>
          <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setShowA((x) => !x)}><Settings2 size={14} /> {t("Rent assumptions")}</button>
        </div>
        <p className="ft-pf-lead">
          {s.changed === 0
            ? t("Nothing to renovate in the buildings chosen.")
            : one
              ? (one.rr.profitable
                ? t("This renovation pays back over {y} years with the energy saved and the rent increase assumed.", { y: a.years })
                : t("This renovation does not pay back over {y} years from the energy saved. The rent would have to rise by {p} to break even.", { y: a.years, p: pct(one.rr.breakEven) }))
              : t("{k} of {n} buildings pay back this renovation over {y} years from the energy saved and the rent increase assumed. To break even, the median building would need its rent to rise by {p}.", { k: n0(s.profitable), n: n0(s.changed), y: a.years, p: pct(s.beMedian) })}{" "}
          {t("Energy measures on their own normally don't allow a rent increase in Sweden - rents include heating, so the saving is already the landlord's. A renovation that also raises the standard (kitchens, bathrooms, pipes) typically raises the rent by 13-53 %.")}
        </p>
        <div className="ft-pf-kpis ft-pf-kpis4">
          {[
            [t("Rent today"), t("{v} million SEK a year", { v: msek(s.rent) }), t("{a} of {n} buildings with apartments advertised on Boplats ({u} apartments)", { a: n0(s.advertised), n: n0(list.length), u: n0(s.units) })],
            [t("Rent after the renovation"), t("{v} million SEK a year", { v: msek(s.after) }), s.rent ? t("+{p} with the rent increases assumed", { p: pct(s.after / s.rent - 1) }) : ""],
            [t("Rent in {y}", { y: ra.year }), t("{v} million SEK a year", { v: msek(s.futureAfter) }), t("+{p} a year, general rent increase", { p: `${(ra.growth * 100).toFixed(1)} %` })],
            [t("Pay back the renovation"), `${n0(s.profitable)} / ${n0(s.changed)}`, t("{a} could with a small comfort increase, {b} with a standard-raising renovation", { a: n0(s.realistic), b: n0(s.standard) })],
          ].map(([k, v, x]) => (
            <div key={k} className="ft-pf-kpi"><div className="k">{k}</div><div className="v">{v}</div><div className="s">{x}</div></div>
          ))}
        </div>
      </div>

      {showA && (
        <div className="ft-card ft-pf-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <h2 className="ft-h2">{t("Rent assumptions")}</h2>
            <button className="ft-btn" style={{ marginLeft: "auto" }} onClick={() => setRa(RENT_DEFAULTS)}><RotateCcw size={13} /> {t("Back to the defaults")}</button>
          </div>
          <table className="ft-pf-table" style={{ marginTop: 8 }}>
            <thead><tr><th>{t("Assumption")}</th><th className="num">{t("Value")}</th><th>{t("Unit")}</th><th>{t("Source")}</th></tr></thead>
            <tbody>
              {([
                ["win", t("Rent increase for new windows"), "%", 100],
                ["wall", t("Rent increase for insulated walls"), "%", 100],
                ["roof", t("Rent increase for an insulated roof"), "%", 100],
                ["floor", t("Rent increase for an insulated ground floor"), "%", 100],
                ["ftx", t("Rent increase for ventilation with heat recovery"), "%", 100],
                ["standard", t("What if the standard is raised too"), "%", 100],
                ["avgRent", t("Rent where no apartment is advertised"), t("SEK per m² living area a year"), 1],
                ["livingShare", t("Living area as a share of heated area"), "%", 100],
                ["growth", t("General rent increase"), t("% a year"), 100],
                ["year", t("Show future rents for"), t("year"), 1],
              ] as [keyof RentAssumptions, string, string, number][]).map(([k, label, unit, f]) => (
                <tr key={k} className={ra[k] !== RENT_DEFAULTS[k] ? "ft-pf-edited" : undefined}>
                  <td>{label}</td>
                  <td className="num"><input className="ft-pf-num" type="number" step="any" value={+(ra[k] * f).toFixed(4)}
                    onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) setRa((x) => ({ ...x, [k]: v / f })); }} /></td>
                  <td>{unit}</td>
                  <td className="ft-pf-src">{t(RENT_SOURCES[k])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="ft-card ft-pf-panel">
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
          <h2 className="ft-h2">{t("Rent per building")}</h2>
          <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("Click a building to see its advertised apartments.")}</span>
          <label className="ft-pf-search">
            <Search size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search property, address or area")} />
          </label>
        </div>
        <div className="ft-pf-legend" style={{ marginBottom: 8 }}>
          <span>{t("Rent increase needed to pay back the renovation:")}</span>
          {(["pos", "warn", "neg"] as const).map((k) => <span key={k} className={`ft-pf-${k}`}>■ {beWord[k]}</span>)}
        </div>
        <div className="ft-pf-scroll">
          <table className="ft-pf-table">
            <thead><tr>
              <th />{head("designation", t("Property"), false)}<th>{t("Addresses")}</th><th>{t("Class")}</th>
              {head("units", t("Apartments advertised"))}{head("rentM2", t("Rent today, SEK/m² a year"))}{head("rentYear", t("Rent today, thousand SEK a year"))}
              <th className="num">{t("After the renovation")}</th><th className="num">{t("In {y}", { y: ra.year })}</th>
              <th className="num">{t("With a raised standard")}</th>
              {head("breakEven", t("Rent increase needed to pay back"))}<th className="num">{t("Pays back")}</th>
              <th className="num">{t("Typical apartment, SEK a month")}</th><th className="num">{t("Income in the area, SEK a year")}</th>{head("burden", t("Rent as share of income"))}
            </tr></thead>
            <tbody>
              {shown.map((r) => {
                const rr: RentResult = r.rr, bd = band(rr.breakEven, ra), isOpen = open === r.d.id;
                return (
                  <Fragment key={r.d.id}>
                    <tr className={isOpen ? "sel" : undefined} onClick={() => { setOpen(isOpen ? null : r.d.id); onPick(r); }} style={{ cursor: "pointer" }}>
                      <td>{rr.units.length ? (isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : null}</td>
                      <td>{r.p.designation}</td>
                      <td>{r.d.addresses.length > 2 ? `${r.d.addresses.slice(0, 2).join(", ")} ${t("and {n} more", { n: r.d.addresses.length - 2 })}` : r.d.addresses.join(", ")}</td>
                      <td><ClassBadge c={r.d.class} /></td>
                      <td className="num">{rr.units.length || "–"}</td>
                      <td className="num" title={rr.source === "average" ? t("No apartment advertised: Poseidon's average") : undefined}>{n0(rr.rentM2)}{rr.source === "average" ? "*" : ""}</td>
                      <td className="num">{ksek(rr.rentYear)}</td>
                      <td className="num">{ksek(rr.rentAfterYear)}{rr.increase > 0 ? ` (+${n0(rr.increase * 100)} %)` : ""}</td>
                      <td className="num">{ksek(rr.futureAfter)}</td>
                      <td className="num">{ksek(rr.standardYear)}</td>
                      <td className={`num${bd ? ` ft-pf-${bd}` : ""}`}>{r.x.changed ? pct(rr.breakEven) : t("Nothing to do")}</td>
                      <td className={`num ${rr.profitable ? "ft-pf-pos" : "ft-pf-neg"}`}>{r.x.changed ? (rr.profitable ? "✓" : "✗") : "–"}</td>
                      <td className="num">{n0(rr.flatRentMonth)}</td>
                      <td className="num">{rr.income ? n0(rr.income) : "–"}</td>
                      <td className="num">{rr.burden == null ? "–" : `${n0(rr.burden * 100)} %`}</td>
                    </tr>
                    {isOpen && rr.units.length > 0 && (
                      <tr className="ft-pf-units"><td /><td colSpan={14}>
                        <table className="ft-pf-table">
                          <thead><tr>
                            <th>{t("Address")}</th><th className="num">{t("Rooms")}</th><th className="num">m²</th><th className="num">{t("Floor")}</th>
                            <th className="num">{t("Rent today, SEK a month")}</th><th className="num">{t("After the renovation")}</th><th className="num">{t("In {y}", { y: ra.year })}</th>
                            <th className="num">{t("With a raised standard")}</th><th>{t("Advertised")}</th><th />
                          </tr></thead>
                          <tbody>
                            {rr.units.map((u, i) => (
                              <tr key={i}>
                                <td>{u.address}</td><td className="num">{u.rooms ?? "–"}</td><td className="num">{u.m2 ?? "–"}</td><td className="num">{u.floor ?? "–"}</td>
                                <td className="num">{n0(u.rent)}</td><td className="num">{n0(u.rent * (1 + rr.increase))}</td>
                                <td className="num">{n0(u.rent * (1 + rr.increase) * g)}</td><td className="num">{n0(u.rent * (1 + ra.standard))}</td>
                                <td>{u.seen}</td>
                                <td><a href={u.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title={t("The ad on Boplats")}><ExternalLink size={12} /></a></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td></tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="ft-pf-note">
          {t("Rent today: the median rent per m² of the building's apartments advertised on Boplats from {a} to {b} (Boplats only shows apartments when they are let, so not every apartment is there); * = none advertised, Poseidon's average. Building rent = rent per m² × living area ({s} % of the heated area). \"With a raised standard\" shows the rent if the renovation also raised the standard (+{p} %) - its cost is not included. Typical apartment = the median advertised rent. Income = median disposable income per person in the building's neighbourhood (SCB, {y}); rent as share of income = a typical apartment's rent a year ÷ that income.", { a: rents.ads_from ?? "", b: rents.ads_to ?? "", s: n0(ra.livingShare * 100), p: n0(ra.standard * 100), y: social.year })}
        </p>
      </div>
    </>
  );
}
