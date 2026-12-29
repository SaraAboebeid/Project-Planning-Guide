/* Assumptions (2026-12-29, user): every number the Wizard's results rest on, in one window,
   reachable from every step. Editable values are changed here only; the fixed ones are listed
   with their sources. The same list goes into the report (assumptionRows). */
import { useState } from "react";
import { useLang } from "../i18n";
import { ASSUMPTIONS, ASSUMPTION_DEFAULTS, CLIMATE_FUTURES, CLIMATE_SOURCE, GOAL_MARGIN, PRICE_SCENARIOS } from "../analysis";
import { CARRIERS } from "../planner/hvacSystems";

export interface AssumptionValues {
  heatPrice: number;            // SEK/kWh district heating
  heatCarbon: number;           // kg CO2e/kWh district heating
  studyPeriodYr: number;
  discountPct: number;          // % real
  cityCutPct: number;           // % primary energy cut per building
  carbonPriceSekT: number;
  costGrowthPct: number;
  tempRent: number | null;      // SEK per household and month
  tempMoving: number | null;    // SEK per household
}
export const ASSUMPTION_VALUE_DEFAULTS: Omit<AssumptionValues, "tempRent" | "tempMoving"> = {
  heatPrice: CARRIERS.district_heating.tariffSek, heatCarbon: CARRIERS.district_heating.carbonKgPerKwh,
  studyPeriodYr: ASSUMPTION_DEFAULTS.studyPeriodYr, discountPct: ASSUMPTION_DEFAULTS.discountRate * 100, cityCutPct: ASSUMPTION_DEFAULTS.cityCutPct,
  carbonPriceSekT: 0, costGrowthPct: 0,
};

type Key = keyof AssumptionValues;
interface Row { key: Key; label: string; unit: string; step: number; source: string; optional?: boolean }
const GROUPS: { title: string; rows: Row[] }[] = [
  { title: "Energy", rows: [
    { key: "heatPrice", label: "District heating price", unit: "SEK/kWh", step: 0.05, source: CARRIERS.district_heating.source },
    { key: "heatCarbon", label: "District heating carbon factor", unit: "kg CO₂e/kWh", step: 0.001, source: CARRIERS.district_heating.source },
  ] },
  { title: "Money over time", rows: [
    { key: "studyPeriodYr", label: "Study period", unit: "years", step: 1, source: ASSUMPTIONS.studyPeriodYr.source },
    { key: "discountPct", label: "Discount rate (real)", unit: "%", step: 0.5, source: ASSUMPTIONS.discountRate.source },
    { key: "costGrowthPct", label: "Construction cost growth above inflation", unit: "%/yr", step: 0.5, source: "Used in the staged plan: a measure done later costs this much more each year. 0 = prices follow inflation." },
    { key: "carbonPriceSekT", label: "Price on carbon", unit: "SEK/t CO₂e", step: 100, source: "Used in the staged plan: each tonne saved or embodied is valued at this price. 0 = carbon not priced. Sweden's CO₂ tax is about 1,250 SEK/t." },
  ] },
  { title: "Climate goal", rows: [
    { key: "cityCutPct", label: "Cut in each building's primary energy from today", unit: "%", step: 1, source: ASSUMPTIONS.cityCutPct.source },
  ] },
  { title: "Temporary housing", rows: [
    { key: "tempRent", label: "Rent for temporary housing", unit: "SEK per household and month", step: 500, source: "Poseidon's own figure. Households and months per building are entered in Measures.", optional: true },
    { key: "tempMoving", label: "Moving out and back", unit: "SEK per household", step: 1000, source: "Poseidon's own figure.", optional: true },
  ] },
];

/** The fixed assumptions (not editable here), with sources - shown in the window and in the report. */
export function fixedAssumptions(t: (s: string, v?: Record<string, string | number>) => string) {
  return [
    { label: t("Heating degree-days, Gothenburg"), value: String(ASSUMPTIONS.degreeDays.value), source: ASSUMPTIONS.degreeDays.source },
    { label: t("Primary energy weighting, district heating"), value: String(ASSUMPTIONS.petWeights.value.district_heating), source: ASSUMPTIONS.petWeights.source },
    { label: t("Safety margin on the climate goal in suggestions"), value: `${GOAL_MARGIN} kWh/m²`, source: t("The quick estimate used by Optimise can come out a little lower than the full energy model.") },
    { label: t("Energy price futures (robustness)"), value: PRICE_SCENARIOS.map((p) => t(p.label)).join(" · "), source: t("The main planner's low / medium / high price futures.") },
    { label: t("Climate futures (robustness)"), value: CLIMATE_FUTURES.map((c) => `${t(c.label)} ${c.heatMult === 1 ? "" : `(${Math.round((c.heatMult - 1) * 100)} %)`}`).join(" · "), source: CLIMATE_SOURCE },
  ];
}

/** Every editable value with its source, for the report. */
export function assumptionRows(v: AssumptionValues, t: (s: string, v?: Record<string, string | number>) => string) {
  const fmt = (x: number | null) => (x == null ? t("not set") : new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(x));
  return [
    ...GROUPS.flatMap((g) => g.rows.map((r) => ({ label: t(r.label), value: `${fmt(v[r.key])} ${t(r.unit)}`, source: t(r.source),
      edited: r.key in ASSUMPTION_VALUE_DEFAULTS && v[r.key] !== ASSUMPTION_VALUE_DEFAULTS[r.key as keyof typeof ASSUMPTION_VALUE_DEFAULTS] }))),
    ...fixedAssumptions(t).map((f) => ({ ...f, edited: false })),
  ];
}

export function AssumptionsDialog({ values, onSave, onClose }: { values: AssumptionValues; onSave: (v: AssumptionValues) => void; onClose: () => void }) {
  const [, t] = useLang();
  const [d, setD] = useState<AssumptionValues>(values);
  const def = (k: Key) => (k in ASSUMPTION_VALUE_DEFAULTS ? ASSUMPTION_VALUE_DEFAULTS[k as keyof typeof ASSUMPTION_VALUE_DEFAULTS] : null);
  const set = (r: Row, raw: string) => {
    const x = raw.trim() === "" ? (r.optional ? null : def(r.key)) : Number(raw);
    if (x != null && !Number.isFinite(x)) return;
    setD({ ...d, [r.key]: x });
  };
  return (
    <div className="modal-shade">
      <div className="window active" role="dialog" aria-label={t("Assumptions")}
        style={{ left: "50%", top: "48%", transform: "translate(-50%,-50%)", width: "min(980px, 95vw)", maxHeight: "88vh", minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div className="title-bar"><span className="title">{t("Assumptions")}</span>
          <div className="title-btns"><button className="title-btn close" aria-label={t("Close")} onClick={onClose}>×</button></div>
        </div>
        <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8, minHeight: 0, overflow: "auto" }}>
          <div className="small">{t("Every number the results rest on. Change a value and press OK: every step and the report use it. Values you changed are shown in bold; Default puts one back.")}</div>
          {GROUPS.map((g) => (
            <fieldset key={g.title} className="group" style={{ marginTop: 0 }}>
              <legend>{t(g.title)}</legend>
              <table className="list" style={{ width: "100%" }}>
                <tbody>
                  {g.rows.map((r) => {
                    const dv = def(r.key), v = d[r.key], edited = dv != null && v !== dv;
                    return (
                      <tr key={r.key}>
                        <td style={{ width: 280, fontWeight: edited ? "bold" : undefined }}>{t(r.label)}</td>
                        <td style={{ width: 210, whiteSpace: "nowrap" }}>
                          <input className="field" type="number" step={r.step} style={{ width: 90, fontWeight: edited ? "bold" : undefined }} value={v ?? ""} onChange={(e) => set(r, e.target.value)} />{" "}
                          <span className="small">{t(r.unit)}</span>
                        </td>
                        <td style={{ width: 70 }}>{dv != null && <button className="btn mini" disabled={!edited} onClick={() => setD({ ...d, [r.key]: dv })} title={t("Default: {v}", { v: dv })}>{t("Default")}</button>}</td>
                        <td className="small muted" style={{ whiteSpace: "normal" }}>{t(r.source)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </fieldset>
          ))}
          <fieldset className="group" style={{ marginTop: 0 }}>
            <legend>{t("Fixed in the model")}</legend>
            <table className="list" style={{ width: "100%" }}>
              <tbody>
                {fixedAssumptions(t).map((f) => (
                  <tr key={f.label}><td style={{ width: 280 }}>{f.label}</td><td style={{ width: 280 }}>{f.value}</td><td className="small muted" style={{ whiteSpace: "normal" }}>{f.source}</td></tr>
                ))}
              </tbody>
            </table>
          </fieldset>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn" onClick={() => setD({ ...d, ...ASSUMPTION_VALUE_DEFAULTS })}>{t("All back to default")}</button>
            <span className="grow" />
            <button className="btn default" onClick={() => onSave(d)}>{t("OK")}</button>
            <button className="btn" onClick={onClose}>{t("Cancel")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
