/* Framtiden AB → Expiring declarations (2026-12-08): when each energy declaration runs out (valid
   10 years from approval), per quarter, on the map and in a table - most urgent first. */
import { useMemo, useState } from "react";
import type { LatLngBoundsExpression } from "leaflet";
import { Search } from "lucide-react";
import { useT } from "@planner/i18n";
import { NO_CLASS, type Declaration, type MapBuilding, type Portfolio, type Property } from "./portfolioData";
import PortfolioMap, { boundsOf } from "./PortfolioMap";
import ClassBadge from "./ClassBadge";

const validUntil = (d: Declaration) => (d.approved ? `${Number(d.approved.slice(0, 4)) + 10}${d.approved.slice(4)}` : null);
/** Whole months from `from` to `to` (ISO dates); negative when already past. */
const monthsBetween = (from: string, to: string) => {
  const [y1, m1, d1] = from.split("-").map(Number), [y2, m2, d2] = to.split("-").map(Number);
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
};
const quarterOf = (iso: string) => `${iso.slice(0, 4)} Q${Math.floor((Number(iso.slice(5, 7)) - 1) / 3) + 1}`;

/** Urgency bands - colour plus the words in the legend and table (never colour alone). */
const BANDS = [
  { id: "expired", max: 0, color: "#7a0026" },
  { id: "12", max: 12, color: "#de0069" },
  { id: "24", max: 24, color: "#E8880C" },
  { id: "60", max: 60, color: "#9fb481" },
  { id: "later", max: Infinity, color: "#455264" },
] as const;
type BandId = (typeof BANDS)[number]["id"];
const bandOf = (months: number): BandId => (BANDS.find((b) => months < b.max) ?? BANDS[BANDS.length - 1]).id;

interface Row { d: Declaration; p: Property; until: string; months: number; band: BandId }

export default function Expiring({ pf, n0 }: { pf: Portfolio; n0: (v: number | null | undefined) => string }) {
  const t = useT();
  const today = pf.today;
  const [horizon, setHorizon] = useState<BandId | "all">("all");
  const [quarter, setQuarter] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Property | null>(null);
  const [focus, setFocus] = useState<LatLngBoundsExpression | null>(null);

  const bandLabel: Record<BandId, string> = {
    expired: t("Already run out"), "12": t("Within 12 months"), "24": t("In 12 to 24 months"),
    "60": t("In 2 to 5 years"), later: t("Later than 5 years"),
  };

  const all: Row[] = useMemo(() => pf.properties.flatMap((p) => p.declarations.map((d) => {
    const until = validUntil(d) ?? "9999-12-31";
    const months = monthsBetween(today, until);
    return { d, p, until, months, band: bandOf(months) };
  })).sort((a, b) => a.until.localeCompare(b.until)), [pf, today]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(BANDS.map((b) => [b.id, 0])) as Record<BandId, number>;
    for (const r of all) c[r.band]++;
    return c;
  }, [all]);

  // declarations running out per quarter, from this quarter to the last one
  const quarters = useMemo(() => {
    const m = new Map<string, { n: number; band: BandId }>();
    const first = quarterOf(today);
    for (const r of all) {
      const k = r.months < 0 ? first : quarterOf(r.until);
      const cur = m.get(k);
      m.set(k, { n: (cur?.n ?? 0) + 1, band: cur?.band ?? r.band });
    }
    const out: { k: string; n: number; band: BandId }[] = [];
    let [y, qq] = [Number(today.slice(0, 4)), Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1];
    const last = all.length ? quarterOf(all[all.length - 1].until) : first;
    for (let i = 0; i < 80; i++) {
      const k = `${y} Q${qq}`;
      const v = m.get(k);
      out.push({ k, n: v?.n ?? 0, band: v?.band ?? bandOf(monthsBetween(today, `${y}-${String(qq * 3).padStart(2, "0")}-28`)) });
      if (k === last) break;
      qq++; if (qq > 4) { qq = 1; y++; }
    }
    return out;
  }, [all, today]);
  const maxQ = Math.max(1, ...quarters.map((x) => x.n));

  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    return all.filter((r) =>
      (horizon === "all" || r.band === horizon) &&
      (!quarter || (r.months < 0 ? quarterOf(today) : quarterOf(r.until)) === quarter) &&
      (!s || [r.p.designation, r.p.address, r.p.city_area, ...r.d.addresses].some((x) => x?.toLowerCase().includes(s))));
  }, [all, horizon, quarter, q, today]);
  const shown = useMemo(() => new Set(rows.map((r) => r.d.id)), [rows]);

  const rowOf = useMemo(() => new Map(all.map((r) => [r.d.id, r])), [all]);
  const colorOf = (b: MapBuilding) => {
    const r = b.decl ? rowOf.get(b.decl.id) : undefined;
    return r ? BANDS.find((x) => x.id === r.band)!.color : NO_CLASS;
  };
  const filtered = horizon !== "all" || !!quarter || !!q.trim();

  const pick = (r: Row) => {
    setSelected(r.p);
    setFocus(boundsOf(pf.buildings.filter((b) => b.decl?.id === r.d.id).map((b) => b.ring)) ?? boundsOf(r.p.buildings.map((b) => b.ring)));
  };
  const old = all.filter((r) => r.d.measure === "specific").length;
  const next = all.find((r) => r.months >= 0);

  return (
    <>
      <div className="ft-pf-kpis">
        {[
          [t("Already run out"), n0(counts.expired), t("declarations")],
          [t("Within 12 months"), n0(counts["12"]), t("declarations")],
          [t("In 12 to 24 months"), n0(counts["24"]), t("declarations")],
          [t("In 2 to 5 years"), n0(counts["60"]), t("declarations")],
          [t("Next to run out"), next?.until ?? "–", next ? `${next.p.designation} · ${next.d.addresses[0] ?? ""}` : ""],
          [t("Made under the older rules"), n0(old), t("of {n} - renewed under the 2019 rules", { n: all.length })],
        ].map(([k, v, s]) => (
          <div key={k} className="ft-pf-kpi"><div className="k">{k}</div><div className="v">{v}</div><div className="s">{s}</div></div>
        ))}
      </div>

      <div className="ft-card ft-pf-panel">
        <h2 className="ft-h2">{t("Declarations running out per quarter")}</h2>
        <p className="ft-pf-note">{t("A declaration is valid for 10 years from the day it was approved. Click a quarter to list its declarations.")}</p>
        <div className="ft-pf-quarters">
          {quarters.map((x) => (
            <button key={x.k} className={`ft-pf-qbar${quarter === x.k ? " on" : ""}`} onClick={() => setQuarter((s) => (s === x.k ? null : x.k))}
              disabled={!x.n} title={`${x.k}: ${t("{n} declarations", { n: x.n })}`}>
              <em>{x.n || ""}</em>
              <span style={{ height: `${(x.n / maxQ) * 100}%`, background: BANDS.find((b) => b.id === x.band)!.color }} />
              <small>{x.k.endsWith("Q1") ? x.k.slice(0, 4) : ""}</small>
            </button>
          ))}
        </div>
      </div>

      <div className="ft-pf-classbar">
        <span>{t("Show")}</span>
        <button className={`ft-pf-chip${horizon === "all" ? " on" : ""}`} onClick={() => setHorizon("all")}>{t("All")}</button>
        {BANDS.map((b) => (
          <button key={b.id} className={`ft-pf-chip${horizon === b.id ? " on" : ""}`} onClick={() => setHorizon((h) => (h === b.id ? "all" : b.id))} disabled={!counts[b.id]}>
            <i className="ft-pf-dot" style={{ background: b.color }} />{bandLabel[b.id]} ({counts[b.id]})
          </button>
        ))}
        {quarter && <button className="ft-pf-chip on" onClick={() => setQuarter(null)}>{quarter} ✕</button>}
      </div>

      <div className="ft-pf-grid ft-pf-grid-exp">
        <div className="ft-card ft-pf-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
            <h2 className="ft-h2">{t("Declarations by date")}</h2>
            <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("{n} shown", { n: rows.length })}</span>
            <label className="ft-pf-search">
              <Search size={14} />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search property, address or area")} />
            </label>
          </div>
          <div className="ft-pf-scroll">
            <table className="ft-pf-table">
              <thead><tr>
                <th>{t("Valid until")}</th><th className="num">{t("Months left")}</th><th>{t("Property")}</th><th>{t("Addresses")}</th>
                <th>{t("Class")}</th><th className="num">{t("kWh per m²")}</th><th className="num">{t("Heated area, m²")}</th><th>{t("Rules")}</th>
              </tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.d.id} className={selected === r.p ? "sel" : undefined} onClick={() => pick(r)}>
                    <td style={{ whiteSpace: "nowrap" }}><i className="ft-pf-dot" style={{ background: BANDS.find((b) => b.id === r.band)!.color }} />{r.until}</td>
                    <td className="num">{r.months < 0 ? t("run out") : r.months}</td>
                    <td>{r.p.designation}</td>
                    <td>{r.d.addresses.length > 3 ? `${r.d.addresses.slice(0, 3).join(", ")} ${t("and {n} more", { n: r.d.addresses.length - 3 })}` : r.d.addresses.join(", ")}</td>
                    <td><ClassBadge c={r.d.class} /></td>
                    <td className="num">{n0(r.d.kwh_m2)}</td>
                    <td className="num">{n0(r.d.heated_m2)}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.d.measure === "specific" ? t("Before 2019") : t("2019 rules")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <PortfolioMap buildings={pf.buildings} focus={focus} selected={selected} onSelect={(p) => setSelected(p)}
          fill={colorOf} dim={(b) => filtered && !(b.decl && shown.has(b.decl.id))}
          info={(b) => {
            const r = b.decl ? rowOf.get(b.decl.id) : undefined;
            return r
              ? <div>{t("Valid until {d}", { d: r.until })} · {bandLabel[r.band]} · {t("Energy class {c}", { c: r.d.class ?? "–" })}</div>
              : <div>{t("No energy declaration found for this building")}</div>;
          }}
          legend={[...BANDS.map((b) => ({ color: b.color, label: bandLabel[b.id] })), { color: NO_CLASS, label: t("No declaration") }]} />
      </div>

      <p className="ft-pf-foot">
        {t("When a declaration made before 2019 is renewed, it is calculated under Boverket's 2019 rules: the primary energy number instead of specific energy use, compared with a different reference. The building's class can change even if nothing about the building has changed - the Climate goal tab will estimate the new figure for each building.")}{" "}
        {t("Sources: Boverket (energy declarations approved up to 30 June 2025); declarations approved later are not included yet.")}
      </p>
    </>
  );
}
