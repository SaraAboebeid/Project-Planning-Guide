/* Renovation Step 5 - the report (2026-12-04): everything from Steps 1-4 on one printable page
   for Framtiden's investment decisions - the buildings and their energy today, the ranking
   and what each part needs, the measures per building with cost, payback, life-cycle cost and
   carbon, the targets and the strategy that holds up best, the residents (rent burden, heat-vulnerable
   people, overheating above 26 °C), and the 10-year staged plan, with
   the assumptions and sources. */
import { Printer, Loader2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, Notice, th, td, tdNum } from "../newdev/shared";
import { ASSUMPTIONS, CARBON, PRICE_SCENARIOS, baselineEval } from "./engine/analysis";
import { ASSESSED_COMPONENTS, type RecLevel } from "./engine/planner/renovationRecommendations";
import { fmtN, sekShort, useRenovation } from "./model";
import { useMeasures, MILESTONE_INFO } from "./RenoMeasures";
import { LEVEL_COLOR, PART_SHORT } from "./PrioritySection";
import ReportResidents from "./ReportResidents";

const H2 = ({ children }: { children: React.ReactNode }) => <h2 style={{ fontSize: 17, margin: "0 0 10px", fontWeight: 600 }}>{children}</h2>;

export default function RenoReport() {
  const t = useT();
  const m = useRenovation();
  const x = useMeasures(m, true);
  const { rows, models, prices, ranked, recs, project, stage } = m;
  const base = rows.map((r) => ({ r, bm: models.get(r.id) })).filter((z) => z.bm).map((z) => ({ ...z, b: baselineEval(z.bm!, prices) }));
  const area = base.reduce((s, z) => s + z.bm!.areaM2, 0);
  const pet = area ? base.reduce((s, z) => s + z.b.petKwhM2 * z.bm!.areaM2, 0) / area : null;
  const tl = x.timeline;
  const date = new Date().toISOString().slice(0, 10);
  const busy = m.rowsLoading || !!m.rcBusy;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }} className="reno-report">
      <style>{`@media print { .ft-steps, .ft-wizbar, .ft-header, .ft-foot, .no-print { display: none !important; } .ft-card { box-shadow: none; break-inside: avoid; } body { background: #fff; } }`}</style>
      <header style={{ display: "flex", alignItems: "flex-end", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 5 })}</div>
          <h1 className="ft-h1">{project.projectName || t("Renovation plan")}</h1>
          <p className="ft-lead">{t("Renovation plan for {n} buildings, {a} m² heated area · {d}", { n: rows.length, a: fmtN(area), d: date })}</p>
        </div>
        <button className="ft-btn ft-btn-primary no-print" onClick={() => window.print()}><Printer size={16} /> {t("Print / save as PDF")}</button>
      </header>
      {busy && <Notice tone="info"><Loader2 size={13} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Still calculating - the report fills in as the energy model finishes.")}</Notice>}

      <Card>
        <H2>{t("In short")}</H2>
        <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.8, fontSize: 14 }}>
          <li>{t("Today: {n} buildings use {e} MWh a year for heating and hot water; primary energy {p} kWh/m² on average; {c} t CO₂ and {k} a year.", {
            n: base.length, e: fmtN(base.reduce((s, z) => s + z.b.deliveredKwh, 0) / 1000), p: pet != null ? fmtN(pet) : "—",
            c: fmtN(base.reduce((s, z) => s + z.b.opCarbonYr, 0) / 1000, 1), k: sekShort(base.reduce((s, z) => s + z.b.opCostYr, 0)) })}</li>
          <li>{t("Measures planned for {n} buildings: investment {i}, energy cost −{s} a year, primary energy {a} → {b} kWh/m² (−{p} %).", {
            n: x.table.length, i: sekShort(x.totals.cost), s: sekShort(x.totals.annual),
            a: x.totals.petBefore != null ? fmtN(x.totals.petBefore) : "—", b: x.totals.petAfter != null ? fmtN(x.totals.petAfter) : "—",
            p: x.totals.petBefore ? fmtN((1 - (x.totals.petAfter ?? 0) / x.totals.petBefore) * 100) : "—" })}</li>
          {x.decision?.picks.minimaxRegret && <li>{t("Safest strategy if energy prices change (minimax regret): {s}.", { s: t(x.decision.rows.find((r) => r.id === x.decision!.picks.minimaxRegret)?.label ?? "") })}</li>}
          {tl && x.plan && <li>{t("10-year plan {a}–{b}: {f} of {n} measures fit the budget of {bu}; spending {sp} with inflation.", {
            a: stage.startYear, b: stage.startYear + stage.years - 1, f: x.stageBuildings.reduce((s, b) => s + b.items.length, 0) - x.unscheduled.length,
            n: x.stageBuildings.reduce((s, b) => s + b.items.length, 0), bu: sekShort(stage.budget), sp: sekShort(tl[stage.years - 1]?.cum ?? 0) })}</li>}
          {x.milestoneStatus.map((st) => <li key={st.m.id} style={{ color: st.met ? "var(--good)" : "var(--bad)" }}>{st.met ? "✓" : "✗"} {t(MILESTONE_INFO[st.m.id]!.label, { v: st.m.value ?? "?" })}: {st.text}</li>)}
        </ul>
      </Card>

      <Card>
        <H2>{t("Buildings and priority")}</H2>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={{ ...th, textAlign: "right" }}>#</th><th style={th}>{t("Building")}</th><th style={{ ...th, textAlign: "right" }}>{t("Built")}</th>
              <th style={th}>{t("Class")}</th><th style={{ ...th, textAlign: "right" }}>{t("Space heating, kWh/m²")}</th><th style={{ ...th, textAlign: "right" }}>{t("Primary energy")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Priority")}</th><th style={th}>{t("Parts needing work")}</th><th style={th}>{t("Facade defects")}</th>
            </tr></thead>
            <tbody>{ranked.map(({ p, r }, i) => {
              const bm = models.get(r.id); const b = bm ? baselineEval(bm, prices) : null;
              return (
                <tr key={r.id}>
                  <td style={tdNum}>{i + 1}</td><td style={{ ...td, fontWeight: 600 }}>{r.b.addr}</td><td style={tdNum}>{r.b.year ?? "—"}</td><td style={td}>{r.b.eclass ?? "—"}</td>
                  <td style={tdNum}>{r.rc?.heating_kwh != null && bm ? fmtN(r.rc.heating_kwh / bm.areaM2) : "—"}</td><td style={tdNum}>{b ? fmtN(b.petKwhM2) : "—"}</td>
                  <td style={{ ...tdNum, fontWeight: 700 }}>{Math.round(p.P)}</td>
                  <td style={td}>{ASSESSED_COMPONENTS.map((c) => { const lv: RecLevel = recs.get(r.id)?.[c]?.level ?? "unknown"; return lv === "needed" || lv === "consider"
                    ? <span key={c} style={{ color: LEVEL_COLOR[lv], marginRight: 6, fontWeight: lv === "needed" ? 700 : 500 }}>{t(PART_SHORT[c] ?? c)}</span> : null; })}</td>
                  <td style={{ ...td, color: "var(--muted)" }}>{r.facade ? (r.facade.defectCount ? Object.entries(r.facade.byClass).map(([k, n]) => `${n} ${t(k)}`).join(", ") : t("none found")) : t("not inspected")}</td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      </Card>

      <Card>
        <H2>{t("Measures per building")}</H2>
        {x.table.map((row) => (
          <div key={row.r.id} style={{ borderTop: "1px solid var(--line)", padding: "10px 0", breakInside: "avoid" }}>
            <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "baseline" }}>
              <b style={{ fontSize: 14.5 }}>{row.r.b.addr}</b>
              <span style={{ fontSize: 13, color: "var(--ink-2)" }}>{t("Investment")} {sekShort(row.cost)} · {t("saves")} {sekShort(row.annual)}/{t("yr")}{row.payback != null ? ` · ${t("payback {y} yr", { y: fmtN(row.payback) })}` : ""}
                {row.base && row.ev ? ` · LCC ${sekShort(row.base.lcc - row.ev.lcc)}` : ""}{row.climate ? ` · ${t("primary energy")} ${fmtN(row.climate.petBase)} → ${fmtN(row.climate.pet)} kWh/m²` : ""}</span>
            </div>
            {row.parts.length ? (
              <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 4 }}>
                <tbody>{row.parts.map((p) => (
                  <tr key={p.component}><td style={{ ...td, width: 120, color: "var(--muted)" }}>{t(p.component)}</td><td style={{ ...td, whiteSpace: "normal" }}>{p.measure}</td>
                    <td style={tdNum}>{p.uBefore != null && p.uAfter != null ? `U ${p.uBefore} → ${p.uAfter}` : ""}</td><td style={tdNum}>{p.areaM2 ? `${fmtN(p.areaM2)} m²` : ""}</td><td style={tdNum}>{sekShort(p.cost)}</td></tr>
                ))}</tbody>
              </table>
            ) : <div style={{ fontSize: 13, color: "var(--muted)" }}>{t("No measures.")}</div>}
          </div>
        ))}
      </Card>

      <ReportResidents rows={rows.map((r) => ({ id: r.id, lat: r.lat, lon: r.lon, addr: r.b.addr }))} H2={H2} />

      {x.decision && (
        <Card>
          <H2>{t("Strategies under different energy prices")}</H2>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><th style={th}>{t("Strategy")}</th><th style={{ ...th, textAlign: "right" }}>{t("Investment")}</th>
              {PRICE_SCENARIOS.map((s) => <th key={s.key} style={{ ...th, textAlign: "right" }}>{t(s.label)}</th>)}<th style={{ ...th, textAlign: "right" }}>{t("Worst regret")}</th></tr></thead>
            <tbody>{x.decision.rows.map((r) => (
              <tr key={r.id} style={{ background: r.id === x.decision!.picks.minimaxRegret ? "var(--accent-soft)" : undefined }}>
                <td style={{ ...td, whiteSpace: "normal" }}>{t(r.label)}{r.id === x.decision!.picks.minimaxRegret && " ★"}</td><td style={tdNum}>{sekShort(r.invest)}</td>
                {r.benefits.map((b, k) => <td key={k} style={tdNum}>{sekShort(b)}</td>)}<td style={tdNum}>{r.isBaseline ? "—" : sekShort(r.maxRegret)}</td>
              </tr>))}</tbody>
          </table>
          <p style={{ fontSize: 12, color: "var(--muted)", margin: "6px 0 0" }}>{t("Net benefit over 50 years (bills saved minus investment, replacements and upkeep). ★ = smallest worst regret.")}</p>
        </Card>
      )}

      {tl && x.plan && (
        <Card>
          <H2>{t("10-year staged plan")}</H2>
          <p style={{ fontSize: 13, color: "var(--ink-2)", margin: "0 0 8px" }}>
            {t("Budget {b} over {y} years{cap}; inflation {i} %/yr; at most {k} buildings under works a year.", { b: sekShort(stage.budget), y: stage.years,
              cap: stage.maxSpendPerYear ? `, ${t("at most {c} a year", { c: sekShort(stage.maxSpendPerYear) })}` : "", i: stage.inflationPct, k: stage.maxBuildingsPerYear ?? "—" })}
          </p>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><th style={th}>{t("Year")}</th><th style={th}>{t("Works")}</th><th style={{ ...th, textAlign: "right" }}>{t("Spent")}</th><th style={{ ...th, textAlign: "right" }}>{t("Cumulative")}</th><th style={{ ...th, textAlign: "right" }}>{t("Energy cost")}</th><th style={{ ...th, textAlign: "right" }}>{t("CO₂, t")}</th></tr></thead>
            <tbody>{tl.map((r, y) => (
              <tr key={r.year}><td style={{ ...td, fontWeight: 600 }}>{y === stage.years ? t("After") : r.year}</td>
                <td style={{ ...td, whiteSpace: "normal" }}>{r.done.map((i) => `${i.address}: ${t(i.part === "Heating" ? "Heating system" : i.part)}`).join(" · ")}</td>
                <td style={tdNum}>{y === stage.years ? "" : sekShort(r.spend)}</td><td style={tdNum}>{y === stage.years ? "" : sekShort(r.cum)}</td>
                <td style={tdNum}>{sekShort(r.bill)}</td><td style={tdNum}>{fmtN(r.co2Kg / 1000)}</td></tr>
            ))}</tbody>
          </table>
          {x.unscheduled.length > 0 && <p style={{ fontSize: 12.5, color: "var(--warn)" }}>{t("Not within the budget or the period: {l}", { l: x.unscheduled.map((i) => `${i.address}: ${t(i.part === "Heating" ? "Heating system" : i.part)}`).join(", ") })}</p>}
        </Card>
      )}

      <Card>
        <H2>{t("Method, assumptions and sources")}</H2>
        <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7, fontSize: 12.5, color: "var(--ink-2)" }}>
          <li>{t("Energy: EPSM resistance-capacitance model per building (Gothenburg typical weather year), with recorded renovations' U-values; heat after renovation from the same model. Hot water included; property electricity not.")}</li>
          <li>{t("Priority: energy need, facade defects (ML detector + vision model on Street View or uploaded photos) and building age and size, weighted as set in Step 3. Parts: age against IVL service lives, defects, recorded renovations and Boverket's renovation U-values (BBR 9:92).")}</li>
          <li>{t("Measures: Wikells Sektionsdata prices (complete part, new-build, incl. overheads) and kg CO₂e (A1–A3), costed on the modelled envelope areas; every building stays on district heating.")}</li>
          <li>{t("Life-cycle: {n} years, discount rate {r} % (EU cost-optimal framework); replacements within the period from IVL service lives.", { n: ASSUMPTIONS.studyPeriodYr.value, r: ASSUMPTIONS.discountRate.value * 100 })}</li>
          <li>{t("Prices: district heating {dh} SEK/kWh, electricity {el} SEK/kWh; CO₂ {cdh} / {cel} kg/kWh; energy-price futures ×0.5, ×1, ×2 and electricity ×2.", { dh: prices.district_heating, el: prices.electricity, cdh: CARBON.district_heating, cel: CARBON.electricity })}</li>
          <li>{t("Primary energy: Boverket's weighting factors (district heating 0.7, electricity 1.8). Targets: EU directive 2024/1275 (residential average −16 % by 2030, −20 to 22 % by 2035 vs 2020 - today's level stands in for 2020); Gothenburg's housing companies' 84 kWh/m².")}</li>
          <li>{t("Staged plan: mixed-integer programme (HiGHS): targets first, then as much of the plan as fits the budget, then the timing worth most; heating changed after a building's envelope work; windows with or after the walls.")}</li>
        </ul>
      </Card>
    </div>
  );
}
