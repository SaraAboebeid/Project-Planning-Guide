/* Heating system for one option (Framtiden Step 2, 2026-12-04): district heating or a heat
   pump, side by side with what each would mean for this option - energy bought, running
   cost, carbon and the plant's install cost - from the option's own simulated heat demand
   (Step 3's results; the heat demand doesn't depend on the heating system). Under each ⓘ:
   what the system is, and every value used - editable for the project, with its source. */
import { useEffect, useState } from "react";
import { Check, Info, RotateCcw } from "lucide-react";
import { useT } from "@planner/i18n";
import { NEW_HEATING_IDS, NEW_HEATING_LABEL } from "@planner/config/newDevelopment";
import { CARRIERS, GOTHENBURG_EFLH, HVAC_SYSTEMS, type HvacSystem } from "@planner/config/hvacSystems";
import { heatingIdOf, operational, ventOf, type NewDevBuilding, type NewDevSimResult, type NewDevVariant } from "@planner/utils/newDevCalc";
import { fmt } from "./shared";
import {
  DEFAULT_CARRIERS, DEFAULT_SYSTEMS, withCarrierValue, withSystemValue,
  type CarrierField, type CarrierKey, type HeatingAssumptions, type SystemField,
} from "./heatingAssumptions";

/** What each system is, in plain words. */
const ABOUT: Record<string, string> = {
  dh_keep: "Heat from Göteborg Energi's network - mostly waste heat from industry and waste incineration. Only a substation in the building.",
  gshp: "Boreholes about 200 m into the rock; a heat pump lifts the ground's steady warmth. The most efficient choice, and the most expensive to install.",
  eahp: "Takes the heat out of the air leaving the flats. Needs exhaust-only ventilation (no heat-recovery unit), so choosing it changes the ventilation too.",
  ashp: "Takes heat from the outdoor air. The cheapest heat pump to install; it works less well on the coldest days.",
};

export default function HeatingPanel({ buildings, variant, sims, onPick, selected, assumptions, onAssumptions }: {
  buildings: NewDevBuilding[]; variant: NewDevVariant; sims: NewDevSimResult[];
  /** The choice not yet saved, if any. */
  selected?: string;
  onPick: (heatingId: string) => void;
  /** The project's own values (changing them applies to every option and step). */
  assumptions?: HeatingAssumptions; onAssumptions?: (a: HeatingAssumptions) => void;
}) {
  const t = useT();
  const [info, setInfo] = useState<string | null>(null);   // the system whose values are shown
  const current = selected ?? heatingIdOf(variant);
  const pairs = buildings.map((b) => ({ b, sim: sims.find((r) => r.building_id === b.id && r.variant_id === variant.id) }));
  const simulated = pairs.length > 0 && pairs.every((p) => p.sim);
  // The option's yearly figures with each system (same heat demand, different plant).
  const figures = (id: string) => {
    if (!simulated) return null;
    const v = { ...variant, heatingId: id, ...(id === "eahp" ? { ventId: "fvp" } : variant.ventId === "fvp" ? { ventId: "f" } : {}) };
    const ops = pairs.map(({ b, sim }) => operational(b, v, sim!));
    const sum = (f: (o: (typeof ops)[number]) => number) => ops.reduce((a, o) => a + f(o), 0);
    return {
      boughtMwh: sum((o) => o.delivered.district_heating + o.delivered.electricity) / 1000,
      costK: sum((o) => o.costSekYr) / 1000, carbonT: sum((o) => o.carbonKgYr) / 1000, capexM: sum((o) => o.heatingCapexSek) / 1e6,
    };
  };
  const rows = NEW_HEATING_IDS.map((id) => ({ id, sys: HVAC_SYSTEMS.find((s) => s.id === id)!, fig: figures(id) }));
  const changed = Object.values(assumptions?.systems ?? {}).some((x) => Object.keys(x).length)
    || Object.values(assumptions?.carriers ?? {}).some((x) => x && Object.keys(x).length);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 11.5, color: "var(--muted)", lineHeight: 1.45 }}>
        {simulated
          ? t("For this option, from its simulated heat and hot-water demand: energy, cost and carbon per year; installing once. Click a system to choose it; ⓘ explains it and shows its values.")
          : t("Run the simulation below (Compare the options) to see what each system means for this option. Click a system to choose it; ⓘ explains it and shows its values.")}
        {changed && <span style={{ color: "#a86a00" }}> {t("Some values are changed for this project.")}</span>}
      </div>
      {rows.map(({ id, sys, fig }) => {
        const on = id === current;
        const isDh = sys.carrier === "district_heating";
        const c = CARRIERS[sys.carrier as CarrierKey];
        return (
          <div key={id} role="button" tabIndex={0} onClick={() => { if (!on) onPick(id); }}
            onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !on && e.target === e.currentTarget) { e.preventDefault(); onPick(id); } }}
            style={{ textAlign: "left", cursor: on ? "default" : "pointer", padding: "9px 11px", background: on ? "rgba(31,92,75,0.06)" : "var(--surface, #fff)",
              border: on ? "1.5px solid var(--accent)" : "1px solid var(--line)", borderRadius: 4, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600 }}>
              <span style={{ width: 14, height: 14, borderRadius: 99, border: "1.5px solid var(--accent)", display: "grid", placeItems: "center",
                background: on ? "var(--accent)" : "transparent", color: "#fff" }}>{on && <Check size={10} strokeWidth={3} />}</span>
              {t(NEW_HEATING_LABEL[id] ?? sys.name)}
              <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
                {sys.provisional && <span style={{ fontSize: 10, color: "var(--muted)", fontWeight: 500 }}>{t("typical values")}</span>}
                <button onClick={(e) => { e.stopPropagation(); setInfo(info === id ? null : id); }}
                  title={t("What it is, its values and their sources")} aria-label={t("What it is, its values and their sources")} aria-expanded={info === id}
                  style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: info === id ? "var(--accent)" : "var(--muted)", display: "inline-flex" }}>
                  <Info size={15} />
                </button>
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
              {isDh
                ? t("Buys district heating: {p} SEK/kWh, {c} kg CO₂e/kWh", { p: c.tariffSek, c: c.carbonKgPerKwh })
                : t("{s} kWh of heat per kWh of electricity (season average) · electricity {p} SEK/kWh, {c} kg CO₂e/kWh", { s: fmt(sys.spf.base, 1), p: c.tariffSek, c: c.carbonKgPerKwh })}
            </div>
            {fig && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6, marginTop: 2 }}>
                {[
                  [t("Energy bought"), `${fmt(fig.boughtMwh)} MWh/yr`],
                  [t("Energy cost"), `${fmt(fig.costK)} kSEK/yr`],
                  [t("Carbon"), `${fmt(fig.carbonT, 1)} t CO₂e/yr`],
                  [t("To install, once"), isDh ? t("connection only") : `${fmt(fig.capexM, 1)} MSEK`],
                ].map(([k, val]) => (
                  <div key={k} style={{ border: "1px solid var(--line)", padding: "3px 6px", background: "#fff" }}>
                    <div style={{ fontSize: 10, color: "var(--muted)" }}>{k}</div>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{val}</div>
                  </div>
                ))}
              </div>
            )}
            {fig && id === "eahp" && current !== "eahp" && ventOf(variant).recovers && (
              <div style={{ fontSize: 11, color: "#a86a00", lineHeight: 1.4 }}>
                {t("Too low: these use today's heat demand, which has heat recovery in the ventilation. Without it the building needs more heat - choose it and run the simulation again for the real figures.")}
              </div>
            )}
            {info === id && <SystemValues sys={sys} about={ABOUT[id] ?? sys.note} assumptions={assumptions} onAssumptions={onAssumptions} />}
          </div>
        );
      })}
      <div style={{ fontSize: 10.5, color: "var(--muted)", lineHeight: 1.45 }}>
        {t("Energy bought and cost include the building's fans and services and, for cost, household electricity. Values changed under ⓘ apply to every option and step of this project.")}
      </div>
    </div>
  );
}

/** What the system is, and every value the calculation uses - editable, with where it comes from. */
function SystemValues({ sys, about, assumptions, onAssumptions }: {
  sys: HvacSystem; about: string; assumptions?: HeatingAssumptions; onAssumptions?: (a: HeatingAssumptions) => void;
}) {
  const t = useT();
  const ck = sys.carrier as CarrierKey;
  const c = CARRIERS[ck];
  const isDh = sys.carrier === "district_heating";
  const d = DEFAULT_SYSTEMS[sys.id]!, dc = DEFAULT_CARRIERS[ck];
  const sv = (f: SystemField) => assumptions?.systems?.[sys.id]?.[f] ?? d[f];
  const cv = (f: CarrierField) => assumptions?.carriers?.[ck]?.[f] ?? dc[f];
  const setS = (f: SystemField, v: number | null) => onAssumptions?.(withSystemValue(assumptions, sys.id, f, v));
  const setC = (f: CarrierField, v: number | null) => onAssumptions?.(withCarrierValue(assumptions, ck, f, v));
  const carrierName = isDh ? t("district heating") : t("electricity");

  type Row = { label: string; value: number; def: number; unit: string; set: (v: number | null) => void; note?: string; scale?: number; step?: number };
  const rows: Row[] = [
    { label: isDh ? t("Substation efficiency") : t("Seasonal efficiency (SPF)"), value: sv("spf"), def: d.spf, unit: isDh ? "" : t("kWh heat per kWh"), step: 0.1,
      set: (v) => setS("spf", v), note: `${t("range")} ${fmt(sys.spf.low, 2)}-${fmt(sys.spf.high, 2)}. ${t(sys.spfNote)}` },
    ...(isDh ? [] : [
      { label: t("Install cost, fixed"), value: sv("capexFixedSek"), def: d.capexFixedSek, unit: "SEK", step: 5000, set: (v: number | null) => setS("capexFixedSek", v) },
      { label: t("Install cost per kW"), value: sv("capexPerKwSek"), def: d.capexPerKwSek, unit: "SEK/kW", step: 500, set: (v: number | null) => setS("capexPerKwSek", v),
        note: t("Per kW of plant: the larger of the simulated peak heat load and the year's heat ÷ {h} full-load hours (Göteborg).", { h: GOTHENBURG_EFLH }) },
      ...(sys.groundLoopPerKwSek != null ? [{ label: t("Boreholes per kW"), value: sv("groundLoopPerKwSek"), def: d.groundLoopPerKwSek, unit: "SEK/kW", step: 500,
        set: (v: number | null) => setS("groundLoopPerKwSek", v) }] : []),
      { label: t("Upkeep"), value: sv("omFractionYr"), def: d.omFractionYr, unit: t("% of install cost a year"), scale: 100, step: 0.1,
        set: (v: number | null) => setS("omFractionYr", v), note: t("Not in the Step 4 costs yet.") },
    ]),
    { label: t("Service life"), value: sv("lifetimeYr"), def: d.lifetimeYr, unit: t("years"), step: 1, set: (v) => setS("lifetimeYr", v),
      note: t("Replacing it within the 50 years is not counted yet.") },
    { label: t("Price of {c}", { c: carrierName }), value: cv("tariffSek"), def: dc.tariffSek, unit: "SEK/kWh", step: 0.05, set: (v) => setC("tariffSek", v),
      note: `${t(c.source)} ${t("Changing it changes every option that uses {c}.", { c: carrierName })}` },
    { label: t("Carbon of {c}", { c: carrierName }), value: cv("carbonKgPerKwh"), def: dc.carbonKgPerKwh, unit: "kg CO₂e/kWh", step: 0.005, set: (v) => setC("carbonKgPerKwh", v),
      note: c.note ? t(c.note) : undefined },
  ];
  const link = (u: string) => <a href={u} target="_blank" rel="noreferrer">{u.replace(/^https?:\/\//, "").replace(/\/$/, "")}</a>;
  return (
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
      style={{ cursor: "default", background: "#fff", border: "1px solid var(--line)", padding: "8px 10px", fontSize: 11.5, lineHeight: 1.45 }}>
      <div style={{ fontSize: 12, color: "var(--ink-2)", marginBottom: 6 }}>{t(about)}</div>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <tbody>
          {rows.map((r) => {
            const k = r.scale ?? 1, edited = Math.abs(r.value - r.def) > 1e-12;
            return (
              <tr key={r.label} style={{ borderTop: "1px solid var(--line)" }}>
                <td style={{ padding: "4px 8px 4px 0", color: "var(--muted)", verticalAlign: "top", whiteSpace: "nowrap" }}>{r.label}</td>
                <td style={{ padding: "4px 0", verticalAlign: "top" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <NumIn value={r.value * k} step={r.step} onCommit={(x) => r.set(x / k)} disabled={!onAssumptions} edited={edited} />
                    <span>{r.unit}</span>
                    {edited && <>
                      <span style={{ color: "var(--muted)" }}>({t("default")} {fmt(r.def * k, 3)})</span>
                      <button title={t("Back to the default")} onClick={() => r.set(null)}
                        style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "var(--muted)", display: "inline-flex" }}><RotateCcw size={12} /></button>
                    </>}
                  </span>
                  {r.note && <div style={{ color: "var(--muted)", fontSize: 11 }}>{r.note}</div>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div style={{ marginTop: 6 }}>
        <span style={{ color: "var(--muted)" }}>{t("Source")}: </span>{t(sys.source)}
        {sys.sourceUrl && <> · {link(sys.sourceUrl)}</>}
        {c.sourceUrl && c.sourceUrl !== sys.sourceUrl && <> · {link(c.sourceUrl)}</>}
      </div>
      {sys.provisional && (
        <div style={{ marginTop: 4, color: "#a86a00" }}>
          {t("Typical values, not from one specific report or quote - fine for comparing systems, not for a budget. Put in a quote's figures if you have one.")}
        </div>
      )}
    </div>
  );
}

/** A number field that changes the value when you leave it or press Enter (not on every key). */
function NumIn({ value, onCommit, step, disabled, edited }: { value: number; onCommit: (v: number) => void; step?: number; disabled?: boolean; edited?: boolean }) {
  const [txt, setTxt] = useState(String(+value.toFixed(4)));
  useEffect(() => setTxt(String(+value.toFixed(4))), [value]);
  const commit = () => { const v = Number(txt.replace(",", ".")); if (Number.isFinite(v) && v >= 0 && Math.abs(v - value) > 1e-12) onCommit(v); else setTxt(String(+value.toFixed(4))); };
  return (
    <input type="number" value={txt} step={step} min={0} disabled={disabled}
      onChange={(e) => setTxt(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      style={{ width: 84, padding: "1px 5px", fontSize: 12, fontWeight: 700, textAlign: "right", fontVariantNumeric: "tabular-nums",
        border: `1px solid ${edited ? "#a86a00" : "var(--line-strong)"}` }} />
  );
}
