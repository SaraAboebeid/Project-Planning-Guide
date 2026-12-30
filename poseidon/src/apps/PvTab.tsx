/* The Measures designer's "Solar panels" tab (2026-12-30, user): tick to add panels, a slider for the share of
   the roof, everything PVGIS offers under "Advanced settings", and the system's production, cost and savings. */
import { useEffect, useState } from "react";
import { locale, useLang } from "../i18n";
import { ASSUMPTIONS, CARBON, DEFAULT_PRICES } from "../analysis";
import { PV_ASSUMPTIONS, PV_DEFAULT, costPerKwp, pvResult, usePvRetry, usePvSeries, type PvResult, type PvSpec, type PvTech } from "../pv";

const ORIENTATIONS: [number, string][] = [[0, "South"], [-45, "South-east"], [45, "South-west"], [-90, "East"], [90, "West"], [-135, "North-east"], [135, "North-west"], [180, "North"]];
const TECHS: [PvTech, string][] = [["crystSi", "Crystalline silicon (most common)"], ["CIS", "Thin film: CIS"], ["CdTe", "Thin film: CdTe"], ["Unknown", "Unknown / other"]];

/** A number field that saves on Enter or when it loses focus (every change would ask PVGIS again). */
function Num({ value, onCommit, step = 1, min, max, width = 64, disabled, placeholder }: {
  value: number | null; onCommit: (v: number | null) => void; step?: number; min?: number; max?: number; width?: number; disabled?: boolean; placeholder?: string;
}) {
  const [s, setS] = useState(value == null ? "" : String(value));
  useEffect(() => { setS(value == null ? "" : String(value)); }, [value]);
  const commit = () => {
    const t = s.trim().replace(",", ".");
    if (!t) { onCommit(null); return; }
    let v = Number(t);
    if (!Number.isFinite(v)) { setS(value == null ? "" : String(value)); return; }
    if (min != null) v = Math.max(min, v);
    if (max != null) v = Math.min(max, v);
    onCommit(v);
  };
  return <input className="field" type="number" step={step} min={min} max={max} style={{ width }} value={s} disabled={disabled} placeholder={placeholder}
    onChange={(e) => setS(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />;
}

export function PvTab({ spec, onChange, roofM2, heatedM2, centre, elPrice }: {
  spec: PvSpec | null; onChange: (s: PvSpec | null) => void;
  roofM2: number; heatedM2: number; centre: { lat: number; lon: number } | null; elPrice: number;
}) {
  const [, t] = useLang();
  const [adv, setAdv] = useState(false);
  const s = spec;
  const entry = usePvSeries(centre?.lat ?? null, centre?.lon ?? null, s);
  usePvRetry(entry?.state === "unavailable");
  const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const sek = (v: number) => (Math.abs(v) >= 1e6 ? `${nf(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${nf(v / 1e3)} kSEK` : `${nf(v)} SEK`);
  const set = (p: Partial<PvSpec>) => s && onChange({ ...s, ...p });
  const years = ASSUMPTIONS.studyPeriodYr.value, rate = ASSUMPTIONS.discountRate.value;
  const res: PvResult | null = s && entry?.state === "ok"
    ? pvResult(s, roofM2, heatedM2, entry.series, years, rate, CARBON.electricity, elPrice / DEFAULT_PRICES.electricity) : null;
  const coveredM2 = s ? (roofM2 * s.roofPct) / 100 : 0, kwp = s ? coveredM2 * s.kwpPerM2 : 0;
  const maxMonth = res ? Math.max(1, ...res.monthlyKwh) : 1;
  const MONTHS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

  if (!(roofM2 > 0)) return <div className="hint">{t("The energy model has no roof area for this building, so solar panels cannot be sized.")}</div>;

  return (
    <div className="col" style={{ gap: 6 }}>
      <label className="row" style={{ gap: 6 }}>
        <input type="checkbox" checked={!!s} onChange={(e) => onChange(e.target.checked ? { ...PV_DEFAULT } : null)} />
        <b>{t("Add solar panels on the roof")}</b>
      </label>
      {!s ? (
        <div className="small muted">{t("Solar panels make electricity for the building's own use (fans, pumps, lifts, shared lighting); what it cannot use is sold. They do not change the heating, so they do not count toward the climate goal, which is primary energy for heating and hot water.")}</div>
      ) : <>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <span>{t("Roof covered:")}</span>
          <input type="range" min={5} max={100} step={5} value={s.roofPct} style={{ width: 200 }} onChange={(e) => set({ roofPct: Number(e.target.value) })} />
          <b>{s.roofPct} %</b>
          <span className="small">{t("{a} m² of {r} m² roof · {k} kWp", { a: nf(coveredM2), r: nf(roofM2), k: nf(kwp, 1) })}</span>
        </div>
        <div className="small muted">{t("Leave room for roof hatches, vents and walkways; on a flat roof the panel rows also need gaps so they do not shade each other.")}</div>

        {entry?.state === "loading" && <div className="hint small">{t("Getting the solar production for this roof from PVGIS…")}</div>}
        {entry?.state === "unavailable" && <div className="hint small">{t("PVGIS (the EU's solar calculator) cannot be reached right now, so the production is not known yet. It is tried again every minute; the panels are saved with the design either way.")}</div>}
        {entry?.state === "error" && <div className="hint small">{t("PVGIS could not calculate these settings: {e}", { e: entry.message })}</div>}

        {res && (
          <div className="sunken-panel small" style={{ background: "#fff", padding: "4px 6px" }}>
            <div className="row" style={{ gap: 12, alignItems: "flex-end" }}>
              <table className="list" style={{ flex: "1 1 auto" }}>
                <tbody>
                  <tr><td>{t("System size")}</td><td className="num"><b>{nf(res.kwp, 1)} kWp</b> ({nf(res.areaM2)} m²)</td></tr>
                  <tr><td>{t("Production")}</td><td className="num"><b>{nf(res.productionKwh / 1000, 1)} MWh</b>/{t("yr")} ({nf(res.kwp > 0 ? res.productionKwh / res.kwp : 0)} kWh/kWp)</td></tr>
                  <tr><td title={t("Hour by hour, the building uses solar power up to its own electricity use; the rest is sold")}>{t("Used in the building")}</td><td className="num">{nf(res.selfKwh / 1000, 1)} MWh ({nf(res.selfShare * 100)} %)</td></tr>
                  <tr><td>{t("Sold to the grid")}</td><td className="num">{nf(res.exportKwh / 1000, 1)} MWh</td></tr>
                  <tr><td title={PV_ASSUMPTIONS.costSmall.source}>{t("Investment")}</td><td className="num"><b>{sek(res.investSek)}</b> ({nf(res.costKwp)} SEK/kWp)</td></tr>
                  <tr><td title={`${PV_ASSUMPTIONS.buySek.source}\n${PV_ASSUMPTIONS.sellSek.source}`}>{t("Electricity saved and sold, first year")}</td><td className="num">{sek(res.saveSekYr)}</td></tr>
                  <tr><td title={t("Present value over {n} years: savings minus investment, new panels after {l} years and upkeep", { n: years, l: res.lifeYr })}>{t("Life-cycle result ({n} years)", { n: years })}</td>
                    <td className="num" style={{ color: res.lccBenefitSek >= 0 ? "var(--good)" : "#a00000", fontWeight: "bold" }}>{res.lccBenefitSek >= 0 ? "+" : "−"}{sek(Math.abs(res.lccBenefitSek))}</td></tr>
                  <tr><td>{t("Pays back after")}</td><td className="num">{res.paybackYr != null ? t("{n} years", { n: nf(res.paybackYr, 1) }) : t("not within {n} years", { n: years })}</td></tr>
                  <tr><td>{t("CO₂ from electricity avoided")}</td><td className="num">{nf(res.co2AvoidKgYr / 1000, 1)} t/{t("yr")}</td></tr>
                  <tr><td>{t("Embodied carbon of the panels")}</td><td className="num muted">{t("not available")}</td></tr>
                </tbody>
              </table>
              <div title={t("Production per month")} style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 90, flex: "none", paddingBottom: 14, position: "relative" }}>
                {res.monthlyKwh.map((m, i) => (
                  <div key={i} style={{ width: 12, display: "flex", flexDirection: "column", alignItems: "center" }} title={`${nf(m / 1000, 1)} MWh`}>
                    <div style={{ width: 10, height: Math.max(1, (m / maxMonth) * 72), background: "#c29a00", border: "1px solid #806600" }} />
                    <span style={{ fontSize: 9, position: "absolute", bottom: 0 }}>{MONTHS[i]}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="muted" style={{ marginTop: 2 }}>{t("PVGIS {db}, hourly, {y}; tilt {a}°, orientation {o}°.", { db: entry?.state === "ok" ? entry.series.raddb : "", y: entry?.state === "ok" ? entry.series.years : "", a: nf(entry?.state === "ok" ? entry.series.angle : s.angle), o: nf(entry?.state === "ok" ? entry.series.aspect : s.aspect) })}</div>
          </div>
        )}

        <button className={`btn mini${adv ? " pressed" : ""}`} style={{ alignSelf: "flex-start" }} onClick={() => setAdv(!adv)}>{adv ? "▾" : "▸"} {t("Advanced settings")}</button>
        {adv && (
          <fieldset className="group" style={{ marginTop: 0 }}>
            <legend>{t("Advanced settings")}</legend>
            <table className="list small"><tbody>
              <tr><td>{t("Best tilt and orientation")}</td><td><label><input type="checkbox" checked={s.optimal} onChange={(e) => set({ optimal: e.target.checked })} /> {t("let PVGIS choose")}</label></td></tr>
              <tr><td>{t("Tilt (0° = flat, 90° = upright)")}</td><td><Num value={s.angle} min={0} max={90} disabled={s.optimal} onCommit={(v) => set({ angle: v ?? PV_DEFAULT.angle })} /> °</td></tr>
              <tr><td>{t("Orientation")}</td><td>
                <select className="field" disabled={s.optimal} value={ORIENTATIONS.some(([a]) => a === s.aspect) ? s.aspect : "own"}
                  onChange={(e) => { if (e.target.value !== "own") set({ aspect: Number(e.target.value) }); }}>
                  {ORIENTATIONS.map(([a, l]) => <option key={a} value={a}>{t(l)}</option>)}
                  {!ORIENTATIONS.some(([a]) => a === s.aspect) && <option value="own">{t("Own angle")}</option>}
                </select>{" "}
                <Num value={s.aspect} min={-180} max={180} width={56} disabled={s.optimal} onCommit={(v) => set({ aspect: v ?? 0 })} /> ° <span className="muted">{t("(0 = south, −90 = east, 90 = west)")}</span></td></tr>
              <tr><td>{t("Panel type")}</td><td><select className="field" value={s.tech} onChange={(e) => set({ tech: e.target.value as PvTech })}>
                {TECHS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select></td></tr>
              <tr><td>{t("Mounting")}</td><td><select className="field" value={s.mounting} onChange={(e) => set({ mounting: e.target.value as PvSpec["mounting"] })}>
                <option value="free">{t("On racks, air behind the panels")}</option>
                <option value="building">{t("Built into the roof (warmer, a little less output)")}</option></select></td></tr>
              <tr><td title={t("Cables, inverter, dirt and snow; PVGIS suggests 14 %")}>{t("System losses")}</td><td><Num value={s.loss} min={0} max={60} onCommit={(v) => set({ loss: v ?? 14 })} /> %</td></tr>
              <tr><td>{t("Solar radiation data")}</td><td><select className="field" value={s.raddb} onChange={(e) => set({ raddb: e.target.value as PvSpec["raddb"] })}>
                <option value="PVGIS-SARAH3">{t("PVGIS-SARAH3 (satellite)")}</option>
                <option value="PVGIS-ERA5">{t("PVGIS-ERA5 (weather model)")}</option></select></td></tr>
              <tr><td>{t("Shade from hills and terrain")}</td><td><label><input type="checkbox" checked={s.horizon} onChange={(e) => set({ horizon: e.target.checked })} /> {t("include")}</label> <span className="muted">{t("(nearby buildings and trees are not included)")}</span></td></tr>
              <tr><td title={PV_ASSUMPTIONS.kwpPerM2.source}>{t("Panel power per m² covered")}</td><td><Num value={s.kwpPerM2} step={0.01} min={0.05} max={0.3} onCommit={(v) => set({ kwpPerM2: v ?? PV_DEFAULT.kwpPerM2 })} /> kWp/m²</td></tr>
              <tr><td title={`${PV_ASSUMPTIONS.costSmall.source}\n${PV_ASSUMPTIONS.costLarge.source}`}>{t("Cost per kWp (excl. VAT)")}</td><td><Num value={s.costKwp} step={100} min={0} width={80}
                placeholder={String(costPerKwp({ ...s, costKwp: null }, kwp))} onCommit={(v) => set({ costKwp: v })} /> SEK <span className="muted">{t("(empty = by size: {a} up to 100 kWp, {b} above)", { a: nf(PV_ASSUMPTIONS.costSmall.value), b: nf(PV_ASSUMPTIONS.costLarge.value) })}</span></td></tr>
              <tr><td title={PV_ASSUMPTIONS.ownUseKwhM2.source}>{t("The building's own electricity use")}</td><td><Num value={s.ownUseKwhM2} step={0.5} min={0} max={100} onCommit={(v) => set({ ownUseKwhM2: v ?? PV_DEFAULT.ownUseKwhM2 })} /> {t("kWh per m² heated area a year")}</td></tr>
            </tbody></table>
            <div className="small muted" style={{ marginTop: 4 }}>{t("Prices: a kWh used in the building saves {b} SEK, a kWh sold earns {s} SEK (excl. VAT, today's prices). Panels are replaced after {l} years; output falls {d} % a year; upkeep {o} % of the investment a year.",
              { b: nf(PV_ASSUMPTIONS.buySek.value, 2), s: nf(PV_ASSUMPTIONS.sellSek.value, 2), l: PV_ASSUMPTIONS.lifeYr.value, d: nf(PV_ASSUMPTIONS.degradation.value * 100, 1), o: nf(PV_ASSUMPTIONS.omShare.value * 100) })}</div>
          </fieldset>
        )}
      </>}
    </div>
  );
}
