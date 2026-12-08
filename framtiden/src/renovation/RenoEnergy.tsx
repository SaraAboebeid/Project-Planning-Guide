/* Renovation Step 2 - energy baseline (2026-12-04; 2026-12-07: per m² of HEATED area, both
   areas shown, an "i" on every figure saying how it is calculated).
   EPSM RC (the main planner's 5R1C engine, Gothenburg typical weather) per building, with the
   user's Step 1 values and the recorded renovations' U-values; then, as the main planner and
   Poseidon do: bought energy on today's heating (district heating), primary energy (Boverket
   weighting factors), yearly cost and CO₂, next to the energy declaration.
   Areas: the model builds its heat-loss geometry on footprint × floors ("model area"); every
   per-m² figure is divided by the HEATED area - the declaration's Atemp, or the user's value -
   so it compares with the declaration's own figure. Without either, the model area is used. */
import { useMemo } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Notice, th, td, tdNum } from "../newdev/shared";
import { ASSUMPTIONS, BASE_SYSTEM, CARBON, HEATING_SYSTEMS, baselineEval } from "./engine/analysis";
import type { USource } from "./engine/rc";
import { fmtN, sekShort, useRenovation } from "./model";
import InfoTip from "./InfoTip";
import { ageScoreOf } from "./engine/planner/retrofitPriority";
import { E_HI, E_LO } from "./engine/ranking";

const SRC_LABEL: Record<USource, string> = { you: "your value", recorded: "past renovation", epc: "energy declaration", epsm: "EPSM archetype", tabula: "typical for its era (TABULA)", default: "national default" };
const SRC_COLOR: Record<USource, string> = { you: "var(--accent)", recorded: "var(--accent)", epc: "var(--ink-2)", epsm: "var(--ink-2)", tabula: "var(--muted)", default: "var(--warn)" };

export default function RenoEnergy() {
  const t = useT();
  const m = useRenovation();
  const { rows, models, prices, rcBusy, rcError, rerunRc, rowsLoading } = m;
  const eff = HEATING_SYSTEMS.find((s) => s.id === BASE_SYSTEM)?.spf.base ?? 0.98;
  const wDh = ASSUMPTIONS.petWeights.value.district_heating, wEl = ASSUMPTIONS.petWeights.value.electricity;

  const data = useMemo(() => rows.map((r) => {
    const bm = models.get(r.id);
    const base = bm ? baselineEval(bm, prices) : null;
    const rc = r.rc;
    const heatedOwn = r.edits.atemp != null && r.edits.atemp !== "";
    const area = bm?.areaM2 ?? null;                        // heated area (declaration / yours), else the model's
    const areaSrc = heatedOwn ? "yours" : r.b.atemp ? "declaration" : "model";
    const per = (kwh: number | null | undefined) => (kwh != null && area ? kwh / area : null);
    return { r, rc, bm, base, area, areaSrc, modelArea: rc?.floor_area_m2 ?? null,
      heat: rc?.heating_kwh ?? null, dhw: bm?.dhw ?? rc?.dhw_kwh ?? null,
      heatM2: per(rc?.heating_kwh), dhwM2: per(bm?.dhw ?? rc?.dhw_kwh), deliveredM2: per(base?.deliveredKwh),
      declared: r.b.energy ?? null, pet: base?.petKwhM2 ?? null };
  }).map((d) => {
    // Priority (2026-12-07): energy performance and year of construction, equal weight - the same
    // scales as Step 3's ranking (E: space heating per m² heated area, 40 → 0 … 140 → 100;
    // age: the planner's era bands). Without a construction year, energy alone.
    const e = d.heatM2 != null ? Math.max(0, Math.min(100, ((d.heatM2 - E_LO) / (E_HI - E_LO)) * 100)) : null;
    const y = d.r.b.year ?? null;
    const a = y != null ? ageScoreOf(y) : null;
    const prio = e == null ? null : a == null ? e : (e + a) / 2;
    return { ...d, eScore: e, aScore: a, prio };
  }).sort((x, y) => (y.prio ?? -1) - (x.prio ?? -1)), [rows, models, prices]);

  const ok = data.filter((d) => d.base && d.area);
  const sum = (f: (d: (typeof data)[number]) => number) => ok.reduce((s, d) => s + f(d), 0);
  const area = sum((d) => d.area!);
  const tot = {
    heatMWh: sum((d) => d.heat ?? 0) / 1000, dhwMWh: sum((d) => d.dhw ?? 0) / 1000,
    delMWh: sum((d) => d.base!.deliveredKwh) / 1000, costYr: sum((d) => d.base!.opCostYr), co2T: sum((d) => d.base!.opCarbonYr) / 1000,
    pet: area ? sum((d) => d.base!.petKwhM2 * d.area!) / area : null,
    declared: (() => { const w = ok.filter((d) => d.declared != null && d.r.b.atemp); const aa = w.reduce((s, d) => s + d.r.b.atemp!, 0); return aa ? w.reduce((s, d) => s + d.declared! * d.r.b.atemp!, 0) / aa : null; })(),
  };
  const failed = rows.filter((r) => r.rc?.error);

  /* How each figure is calculated - the same words in the tiles and the column headers. */
  const how = {
    heated: t("The area every per-m² figure is divided by: the energy declaration's heated floor area (Atemp), or the value you typed in Step 1. Only when neither exists is the model area used. The declaration's kWh/m² is per the same area, so the two compare."),
    model: t("The model's floor area: footprint × floors (above ground), from the building's outline. The energy model builds the walls, roof and windows - what loses heat - on this geometry. It is usually larger than the heated area, which leaves out unheated parts (stairwells, storage, an unheated attic)."),
    heat: t("Space heating from the energy model (EPSM): an hourly simulation of the building over Gothenburg's typical weather year - heat lost through walls, roof, windows and ventilation, minus sun and people, at 21 °C inside. Your Step 1 values and recorded renovations are used. Total kWh ÷ heated area."),
    dhw: t("Hot water: the energy declaration's own figure (kWh per m² heated area) when it gives one, else {s} kWh/m² (Sveby's standard for homes) - times the heated area.", { s: 21 }),
    bought: t("Bought energy = (space heating + hot water) ÷ {e}, the efficiency of the district heating substation (today's heating). It is calculated, not metered, and leaves out property electricity (fans, pumps, lighting) - so the declaration, which is metered and includes it, is usually somewhat higher.", { e: eff }),
    declared: t("The energy declaration's figure (Boverket): the energy the building actually bought per m² of heated area, from its meter readings - heating, hot water and property electricity."),
    pet: t("Primary energy = bought energy × Boverket's weighting factor for the energy source (district heating {dh}, electricity {el}) ÷ heated area. Simplified: Boverket's official primary energy number also counts property electricity and adjusts heating for the climate zone, so read this as an indication. Gothenburg's housing companies aim for 84 kWh/m².", { dh: wDh, el: wEl }),
    peak: t("The highest hourly heating power in the simulated year (kW) - what the substation or a heat pump must deliver on the coldest day."),
    cost: t("Bought energy × the district heating price, {p} SEK/kWh (Göteborg Energi's list price 2024–25). A flat price per kWh: the real tariff also has fixed and peak-power charges. Change the price in Step 4 → Catalogue and prices.", { p: prices.district_heating }),
    co2: t("Bought energy × the CO₂ factor of district heating, {c} kg/kWh (Göteborg Energi).", { c: CARBON.district_heating }),
    u: t("The U-values (W/m²K) the model used and where each came from - hover a value: your value from Step 1, a recorded renovation, the energy declaration, or typical for the building's era (TABULA). Amber = a national default because nothing is known."),
    floors: t("Floors and height the model used. * = corrected so that the floors fit the declaration's heated area (the main planner's rules)."),
    prio: t("Which building to renovate first, on energy and age only: the average of an energy score - space heating per m² heated area, {lo} kWh/m² or less = 0, {hi} or more = 100 - and an age score from the construction year (before 1945 = 85, 1945–1975 = 78, 1976–1990 = 55, 1991–2005 = 32, later = 15). The table is sorted by it. Step 3 adds facade condition and lets you set the weights.", { lo: E_LO, hi: E_HI }),
    vent: t("The ventilation system from the energy declaration (FTX = with heat recovery, FT = balanced, F = exhaust only, S = natural), or your Step 1 value."),
  };
  const Th = ({ label, info, left, alignTip }: { label: string; info: string; left?: boolean; alignTip?: "left" | "right" }) => (
    <th style={{ ...th, textAlign: left ? "left" : "right" }}>{label}<InfoTip align={alignTip ?? (left ? "left" : "right")}>{info}</InfoTip></th>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 2 })}</div>
        <h1 className="ft-h1">{t("Energy baseline")}</h1>
      </header>

      {(rcBusy || rowsLoading) && <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {rowsLoading ? t("Loading the buildings…") : t("Energy model: {d} of {n} buildings…", { d: rcBusy!.done, n: rcBusy!.total })}</Notice>}
      {rcError && <Notice tone="error">{t("The energy model could not run: {e}", { e: rcError })}</Notice>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 8 }}>
        {([
          [t("Buildings modelled"), `${ok.length} / ${rows.length}`, t("Buildings with an energy-model result. Heated area in total: {a} m².", { a: fmtN(area) })],
          [t("Space heating"), `${fmtN(tot.heatMWh)} MWh/yr`, how.heat],
          [t("Hot water"), `${fmtN(tot.dhwMWh)} MWh/yr`, how.dhw],
          [t("Bought energy (district heating)"), `${fmtN(tot.delMWh)} MWh/yr`, how.bought],
          [t("Primary energy number, average"), tot.pet != null ? `${fmtN(tot.pet)} kWh/m²` : "—", `${how.pet} ${t("The average is weighted by heated area.")}`],
          [t("Energy cost"), `${sekShort(tot.costYr)}/yr`, how.cost],
          [t("Operational CO₂"), `${fmtN(tot.co2T, 1)} t/yr`, how.co2],
        ] as [string, string, string][]).map(([k, v, info], i, all) => (
          <div key={k} className="ft-card" style={{ padding: "7px 10px" }}>
            <div style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.3 }}>{k}<InfoTip align={i >= all.length - 2 ? "right" : "left"}>{info}</InfoTip></div>
            <div style={{ fontSize: 15, fontWeight: 600, marginTop: 1 }}>{v}</div>
          </div>
        ))}
      </div>

      <Card>
        <SectionTitle right={<button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={rerunRc} disabled={!!rcBusy}><RefreshCw size={13} /> {t("Run the model again")}</button>}>{t("Per building")}</SectionTitle>
        <div style={{ overflowX: "auto", paddingBottom: 140, marginBottom: -140 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={{ ...th, textAlign: "right" }}>#</th>
              <th style={th}>{t("Building")}</th>
              <Th label={t("Priority")} info={how.prio} left alignTip="left" />
              <th style={{ ...th, textAlign: "right" }}>{t("Built")}</th>
              <Th label={t("Heated area, m²")} info={how.heated} alignTip="left" />
              <Th label={t("Model area, m²")} info={how.model} alignTip="left" />
              <Th label={t("Space heating, kWh/m²")} info={how.heat} />
              <Th label={t("Hot water, kWh/m²")} info={how.dhw} />
              <Th label={t("Bought, kWh/m²")} info={how.bought} />
              <Th label={t("Declared, kWh/m²")} info={how.declared} />
              <Th label={t("Primary energy, kWh/m²")} info={how.pet} />
              <Th label={t("Peak heat, kW")} info={how.peak} />
              <Th label={t("Cost, SEK/yr")} info={how.cost} />
              <Th label={t("U wall · window · roof")} info={how.u} left alignTip="right" />
              <Th label={t("Floors · height")} info={how.floors} left alignTip="right" />
              <Th label={t("Ventilation")} info={how.vent} left alignTip="right" />
            </tr></thead>
            <tbody>
              {data.map((d, rank) => {
                const rc = d.rc;
                const u = (p: "wall" | "win" | "roof") => {
                  const v = rc?.u_used?.[p]; const src = rc?.u_source?.[p] as USource | undefined;
                  return v == null ? "—" : <span title={src ? t(SRC_LABEL[src]) : undefined} style={{ color: src ? SRC_COLOR[src] : undefined, borderBottom: src === "recorded" || src === "you" ? "2px solid var(--accent)" : undefined }}>{fmtN(v, 2)}</span>;
                };
                const a = d.area ?? 1;
                const del = d.base?.deliveredKwh ?? null;
                return (
                  <tr key={d.r.id}>
                    <td style={{ ...tdNum, color: "var(--muted)" }}>{d.prio != null ? rank + 1 : ""}</td>
                    <td style={{ ...td, fontWeight: 600 }}>{d.r.b.addr}</td>
                    <td style={td} title={d.prio != null ? t("Energy {e} · age {a} → {p}", { e: Math.round(d.eScore ?? 0), a: d.aScore != null ? Math.round(d.aScore) : "—", p: Math.round(d.prio) }) : undefined}>
                      {d.prio != null ? <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                        <span style={{ display: "inline-block", width: 60, height: 7, background: "var(--line)" }}><span style={{ display: "block", width: `${d.prio}%`, height: "100%", background: "var(--accent)" }} /></span>
                        <b>{Math.round(d.prio)}</b></span> : "—"}
                    </td>
                    <td style={tdNum}>{d.r.b.year ?? "—"}</td>
                    {!rc ? <td colSpan={12} style={{ ...td, color: "var(--muted)" }}><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("running…")}</td>
                      : rc.error ? <td colSpan={12} style={{ ...td, color: "var(--bad)", whiteSpace: "normal" }}>{rc.error}</td> : <>
                      <td style={{ ...tdNum, ...(d.areaSrc === "yours" ? { color: "var(--accent)", fontWeight: 600 } : {}) }}
                        title={d.areaSrc === "yours" ? t("Your value from Step 1") : d.areaSrc === "declaration" ? t("From the energy declaration") : t("No heated area known: the model area is used")}>
                        {d.area != null ? fmtN(d.area) : "—"}{d.areaSrc === "model" && <span style={{ color: "var(--warn)" }}> *</span>}</td>
                      <td style={{ ...tdNum, color: "var(--muted)" }} title={t("{f} m² footprint × {n} floors", { f: fmtN((d.modelArea ?? 0) / Math.max(1, rc.floors_used ?? 1)), n: rc.floors_used ?? "?" })}>{d.modelArea != null ? fmtN(d.modelArea) : "—"}</td>
                      <td style={{ ...tdNum, fontWeight: 600 }} title={d.heat != null ? `${fmtN(d.heat)} kWh ÷ ${fmtN(a)} m²` : undefined}>{d.heatM2 != null ? fmtN(d.heatM2) : "—"}</td>
                      <td style={tdNum} title={d.dhw != null ? `${fmtN(d.dhw)} kWh ÷ ${fmtN(a)} m²` : undefined}>{d.dhwM2 != null ? fmtN(d.dhwM2) : "—"}</td>
                      <td style={tdNum} title={del != null && d.heat != null ? `(${fmtN(d.heat)} + ${fmtN(d.dhw ?? 0)}) kWh ÷ ${eff} = ${fmtN(del)} kWh; ÷ ${fmtN(a)} m²` : undefined}>{d.deliveredM2 != null ? fmtN(d.deliveredM2) : "—"}</td>
                      <td style={{ ...tdNum, color: "var(--muted)" }}>{d.declared != null ? fmtN(d.declared) : "—"}</td>
                      <td style={{ ...tdNum, color: d.pet != null && d.pet > ASSUMPTIONS.petGoal.value ? "var(--warn)" : "var(--good)" }}
                        title={del != null ? `${fmtN(del)} kWh × ${wDh} ÷ ${fmtN(a)} m²` : undefined}>{d.pet != null ? fmtN(d.pet) : "—"}</td>
                      <td style={tdNum}>{rc.peak_heating_kw != null ? fmtN(rc.peak_heating_kw) : "—"}</td>
                      <td style={tdNum} title={del != null ? `${fmtN(del)} kWh × ${prices.district_heating} SEK/kWh` : undefined}>{d.base ? fmtN(d.base.opCostYr) : "—"}</td>
                      <td style={td}>{u("wall")} · {u("win")} · {u("roof")}</td>
                      <td style={td}>{rc.floors_used ?? "—"} · {rc.height_used != null ? `${fmtN(rc.height_used, 1)} m` : "—"}{rc.geometry && rc.geometry !== "ok" ? <span style={{ color: "var(--warn)" }} title={t("Floors or height corrected from the energy declaration's heated area")}> *</span> : null}</td>
                      <td style={{ ...td, color: "var(--muted)" }}>{rc.ventilation ?? "—"}</td>
                    </>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {failed.length > 0 && <p style={{ fontSize: 12.5, color: "var(--bad)" }}>{t("{n} buildings could not be modelled.", { n: failed.length })}</p>}
        <p style={{ margin: "10px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.6 }}>
          {t("Hover a value to see its own calculation, or the i in a heading for how the column is worked out. Heated area marked * is unknown: the model area is used instead. U-values: green underline = your value or a recorded renovation; amber = national default (no data).")}
        </p>
      </Card>

    </div>
  );
}
