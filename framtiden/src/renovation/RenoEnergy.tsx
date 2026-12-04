/* Renovation Step 3 - energy baseline (2026-12-04): how much energy each building uses today.
   EPSM RC (the main planner's 5R1C engine, Gothenburg typical weather) per building, with the
   recorded renovations' U-values; then, as the main planner and Poseidon do: delivered energy
   on today's heating (district heating), primary energy (Boverket weighting factors), yearly
   cost and CO₂, and the energy declaration's figure next to it. What the model used (U-values
   and where each came from, floors, height, ventilation) is shown, so a wrong input can be
   spotted and corrected in Step 2. */
import { useMemo } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Loader2, RefreshCw } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Notice, th, td, tdNum } from "../newdev/shared";
import { ASSUMPTIONS, CARBON, baselineEval } from "./engine/analysis";
import type { USource } from "./engine/rc";
import { fmtN, sekShort, useRenovation } from "./model";

const SRC_LABEL: Record<USource, string> = { you: "typed", recorded: "past renovation", epc: "energy declaration", epsm: "EPSM archetype", tabula: "typical for its era (TABULA)", default: "national default" };
const SRC_COLOR: Record<USource, string> = { you: "var(--accent)", recorded: "var(--accent)", epc: "var(--ink-2)", epsm: "var(--ink-2)", tabula: "var(--muted)", default: "var(--warn)" };

export default function RenoEnergy() {
  const t = useT();
  const m = useRenovation();
  const { rows, models, prices, rcBusy, rcError, rerunRc, rowsLoading } = m;

  const data = useMemo(() => rows.map((r) => {
    const bm = models.get(r.id);
    const base = bm ? baselineEval(bm, prices) : null;
    const rc = r.rc;
    const a = rc?.floor_area_m2 ?? null;
    return { r, rc, bm, base, area: a,
      heatM2: rc?.heating_kwh_m2_yr ?? null, dhwM2: rc?.dhw_kwh && a ? rc.dhw_kwh / a : null,
      deliveredM2: base && a ? base.deliveredKwh / a : null, declared: r.b.energy ?? null, pet: base?.petKwhM2 ?? null };
  }), [rows, models, prices]);

  const ok = data.filter((d) => d.base && d.area);
  const sum = (f: (d: (typeof data)[number]) => number) => ok.reduce((s, d) => s + f(d), 0);
  const area = sum((d) => d.area!);
  const tot = {
    heatMWh: sum((d) => d.rc!.heating_kwh ?? 0) / 1000, dhwMWh: sum((d) => d.rc!.dhw_kwh ?? 0) / 1000,
    delMWh: sum((d) => d.base!.deliveredKwh) / 1000, costYr: sum((d) => d.base!.opCostYr), co2T: sum((d) => d.base!.opCarbonYr) / 1000,
    pet: area ? sum((d) => d.base!.petKwhM2 * d.area!) / area : null,
    declared: (() => { const w = ok.filter((d) => d.declared != null && d.r.b.atemp); const aa = w.reduce((s, d) => s + d.r.b.atemp!, 0); return aa ? w.reduce((s, d) => s + d.declared! * d.r.b.atemp!, 0) / aa : null; })(),
  };
  const chart = ok.map((d) => ({ name: (d.r.b.addr ?? d.r.id).replace(/gatan\s*/i, " "), [t("Modelled (bought energy)")]: Math.round(d.deliveredM2 ?? 0), [t("Energy declaration")]: d.declared ?? undefined }));
  const failed = rows.filter((r) => r.rc?.error);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 3 })}</div>
        <h1 className="ft-h1">{t("Energy baseline")}</h1>
        <p className="ft-lead">{t("How much energy each building uses today: the energy model (EPSM, a resistance-capacitance model with Gothenburg's typical weather year) per building, the energy it buys on today's heating, its primary energy number, cost and CO₂ - next to its energy declaration. This is the starting point every measure is measured against.")}</p>
      </header>

      {(rcBusy || rowsLoading) && <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {rowsLoading ? t("Loading the buildings…") : t("Energy model: {d} of {n} buildings…", { d: rcBusy!.done, n: rcBusy!.total })}</Notice>}
      {rcError && <Notice tone="error">{t("The energy model could not run: {e}", { e: rcError })}</Notice>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        {[
          [t("Buildings modelled"), `${ok.length} / ${rows.length}`],
          [t("Space heating"), `${fmtN(tot.heatMWh)} MWh/yr`],
          [t("Hot water"), `${fmtN(tot.dhwMWh)} MWh/yr`],
          [t("Bought energy (district heating)"), `${fmtN(tot.delMWh)} MWh/yr`],
          [t("Primary energy number, average"), tot.pet != null ? `${fmtN(tot.pet)} kWh/m²` : "—"],
          [t("Energy cost"), `${sekShort(tot.costYr)}/yr`],
          [t("Operational CO₂"), `${fmtN(tot.co2T, 1)} t/yr`],
        ].map(([k, v]) => (
          <div key={k} className="ft-card" style={{ padding: "12px 14px" }}>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>{k}</div>
            <div style={{ fontSize: 20, fontWeight: 600, marginTop: 2 }}>{v}</div>
          </div>
        ))}
      </div>

      <Card>
        <SectionTitle right={<button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={rerunRc} disabled={!!rcBusy}><RefreshCw size={13} /> {t("Run the model again")}</button>}>
          {t("Modelled against declared energy, kWh/m² a year")}
        </SectionTitle>
        <p style={{ margin: "0 0 8px", fontSize: 12.5, color: "var(--muted)" }}>
          {t("Bought energy for heating and hot water per m² heated area (the model's area), against the energy declaration's figure (which also includes property electricity). Average declared: {d} kWh/m².", { d: tot.declared != null ? fmtN(tot.declared) : "—" })}
        </p>
        <div style={{ height: 300 }}>
          <ResponsiveContainer>
            <BarChart data={chart} margin={{ top: 8, right: 12, bottom: 50, left: 0 }}>
              <CartesianGrid stroke="rgba(22,33,31,0.06)" vertical={false} />
              <XAxis dataKey="name" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 10.5 }} angle={-40} textAnchor="end" interval={0} height={60} />
              <YAxis tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} width={40} />
              <Tooltip contentStyle={{ background: "#fff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 }} />
              <Legend wrapperStyle={{ fontSize: 12 }} verticalAlign="top" height={26} />
              <Bar dataKey={t("Modelled (bought energy)")} fill="#d8702d" />
              <Bar dataKey={t("Energy declaration")} fill="#8a857a" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card>
        <SectionTitle>{t("Per building")}</SectionTitle>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Building")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Heated area the model used")}>{t("Area, m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Space heating, kWh/m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Hot water, kWh/m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Bought, kWh/m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Declared, kWh/m²")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Primary energy number: bought energy × Boverket's weighting factor (district heating 0.7, electricity 1.8), heating and hot water")}>{t("Primary energy")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Peak heat, kW")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Cost, SEK/yr")}</th>
              <th style={th} title={t("The U-values the model used, and where each came from")}>{t("U wall · window · roof")}</th>
              <th style={th}>{t("Floors · height")}</th>
              <th style={th}>{t("Ventilation")}</th>
            </tr></thead>
            <tbody>
              {data.map((d) => {
                const rc = d.rc;
                const u = (p: "wall" | "win" | "roof") => {
                  const v = rc?.u_used?.[p]; const src = rc?.u_source?.[p] as USource | undefined;
                  return v == null ? "—" : <span title={src ? t(SRC_LABEL[src]) : undefined} style={{ color: src ? SRC_COLOR[src] : undefined, borderBottom: src === "recorded" || src === "you" ? "2px solid var(--accent)" : undefined }}>{fmtN(v, 2)}</span>;
                };
                return (
                  <tr key={d.r.id}>
                    <td style={{ ...td, fontWeight: 600 }}>{d.r.b.addr}</td>
                    {!rc ? <td colSpan={11} style={{ ...td, color: "var(--muted)" }}><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("running…")}</td>
                      : rc.error ? <td colSpan={11} style={{ ...td, color: "var(--bad)", whiteSpace: "normal" }}>{rc.error}</td> : <>
                      <td style={tdNum}>{d.area != null ? fmtN(d.area) : "—"}</td>
                      <td style={{ ...tdNum, fontWeight: 600 }}>{d.heatM2 != null ? fmtN(d.heatM2) : "—"}</td>
                      <td style={tdNum}>{d.dhwM2 != null ? fmtN(d.dhwM2) : "—"}</td>
                      <td style={tdNum}>{d.deliveredM2 != null ? fmtN(d.deliveredM2) : "—"}</td>
                      <td style={{ ...tdNum, color: "var(--muted)" }}>{d.declared != null ? fmtN(d.declared) : "—"}</td>
                      <td style={{ ...tdNum, color: d.pet != null && d.pet > ASSUMPTIONS.petGoal.value ? "var(--warn)" : "var(--good)" }}>{d.pet != null ? fmtN(d.pet) : "—"}</td>
                      <td style={tdNum}>{rc.peak_heating_kw != null ? fmtN(rc.peak_heating_kw) : "—"}</td>
                      <td style={tdNum}>{d.base ? fmtN(d.base.opCostYr) : "—"}</td>
                      <td style={td}>{u("wall")} · {u("win")} · {u("roof")}</td>
                      <td style={td}>{rc.floors_used ?? "—"} · {rc.height_used != null ? `${fmtN(rc.height_used, 1)} m` : "—"}{rc.geometry && rc.geometry !== "ok" ? <span style={{ color: "var(--warn)" }} title={t("Floors or height corrected from the energy declaration's heated area")}> *</span> : null}</td>
                      <td style={{ ...td, color: "var(--muted)" }}>{(rc as { ventilation?: string }).ventilation ?? "—"}</td>
                    </>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {failed.length > 0 && <p style={{ fontSize: 12.5, color: "var(--bad)" }}>{t("{n} buildings could not be modelled.", { n: failed.length })}</p>}
        <p style={{ margin: "10px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.6 }}>
          {t("Bought energy = (space heating + hot water) / the district heating substation's efficiency; property electricity (fans, pumps, lighting) is not modelled, so the declaration is usually higher. Primary energy uses Boverket's weighting factors. Prices: district heating {dh} SEK/kWh, electricity {el} SEK/kWh; CO₂: district heating {cdh} kg/kWh (Göteborg Energi), electricity {cel} kg/kWh. U-values: green underline = from a renovation recorded in Step 2; amber = national default (no data). Change prices and heating assumptions in Step 4.",
            { dh: prices.district_heating, el: prices.electricity, cdh: CARBON.district_heating, cel: CARBON.electricity })}
        </p>
      </Card>
    </div>
  );
}
