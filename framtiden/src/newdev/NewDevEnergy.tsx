/* Framtiden app: ported from frontend/src/pages/newdev/NewDevEnergy.tsx (2026-12-02). Logic is the planner's (@planner/...); only colours
   and layout are Framtiden's. When the planner page changes, port the change by hand:
   same code, its dark-theme colours mapped to the ft-* light theme. */
/**
 * New Development · Step 3 — Energy Performance.
 * Simulates every building under every design option with the EPSM RC model
 * (backend /api/newdev/simulate), then applies each option's heating system to
 * get bought energy and BBR's primary energy number. Re-runs only when the
 * outlines, storeys, use or fabric change (inputSig).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Play, CheckCircle2, XCircle } from "lucide-react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid } from "recharts";
import { api } from "@planner/api/client";
import { useWizardStore } from "@planner/store/wizard";
import { seCityId } from "@planner/config/countryNav";
import { BBR_SOURCE, BUILDING_SERVICES_NOTE, NEW_HEATING_LABEL, BBR_EP_LIMIT, THERMAL_BRIDGE_ALLOWANCE, THERMAL_BRIDGE_NOTE } from "@planner/config/newDevelopment";
import { quantities, summarise, simInputSig, effectiveHeatRecovery, heatingIdOf, modelWwrByOrientation } from "@planner/utils/newDevCalc";
import { setWizardCanNext, setWizardNextError } from "@planner/components/wizardNav";
import { useT } from "@planner/i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, Provisional, fmt, th, td, tdNum } from "./shared";
import AnalysisPanel from "./AnalysisPanel";
import { forwardVariants, useFgeo, useNewDevSim, ComplianceTable, RulesNote, ClassBadge } from "./energyRules";
import { useHeatingAssumptions } from "./heatingAssumptions";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export default function NewDevEnergy() {
  const t = useT();
  const city = useWizardStore((s) => s.project.city);
  const [nd, update] = useNewDev();
  const hsig = useHeatingAssumptions(nd);   // the project's own heating values
  const { buildings, sim } = nd;
  // Every option is simulated (Step 2 compares them all); this step shows the ones taken forward.
  const variants = forwardVariants(nd.variants);
  const { fgeo, kommun } = useFgeo(city, nd.fgeo);
  const rules = "bfs2026" as "bfs2026" | "bbr29";   // both rule sets are in the table; per building: the new rules
  const { fresh, run, running, error } = useNewDevSim(nd, update, city, nd.variants, { auto: true });

  useEffect(() => {
    const msg = running ? t("Wait for the simulation to finish.") : !fresh ? t("Run the energy simulation to continue.") : null;
    setWizardCanNext(!msg); setWizardNextError(msg);
    return () => { setWizardCanNext(true); setWizardNextError(null); };
  }, [running, fresh, t]);

  const summaries = useMemo(() => (fresh ? variants.map((v) => summarise(buildings, v, sim!.results, fgeo)) : []),
    [fresh, variants, buildings, sim, fgeo, hsig]);
  const failed = fresh ? sim!.results.filter((r) => r.error) : [];

  const monthly = useMemo(() => MONTHS.map((m, i) => {
    const row: Record<string, number | string> = { month: t(m) };
    for (const s of summaries) {
      const kwh = s.operational.reduce((a, o) => a + (o.monthlyHeatKwh?.[i] ?? 0), 0);
      row[s.variant.name] = s.atempM2 > 0 ? Math.round((kwh / s.atempM2) * 10) / 10 : 0;
    }
    return row;
  }), [summaries, t]);

  const uses = Array.from(new Set(buildings.map((b) => b.use)));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={3} title="Energy Performance"
        intro="Each building is simulated hour by hour for a typical year under every design option, with the city's weather. The heating system then turns the heat the building needs into the energy it buys, and that is checked against the building regulations' energy requirement." />

      {/* Apartment by apartment: heating demand, sun hours, solar radiation, daylight - one window (2026-12-03). */}
      <AnalysisPanel nd={nd} update={update} cityId={seCityId(city)} />

      <Card>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <button onClick={run} disabled={running || !buildings.length} className="theme-preserve no-hover-shadow"
            style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600, padding: "8px 16px", borderRadius: 5,
              background: "var(--brand-deep)", color: "#16211F", border: 0, cursor: running ? "wait" : "pointer" }}>
            {running ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
            {running ? t("Simulating…") : fresh ? t("Simulate again") : t("Run simulation")}
          </button>
          <span style={{ fontSize: 12.5, color: "rgba(22,33,31,0.68)" }}>
            {running ? t("{n} runs ({b} buildings × {v} options)", { n: buildings.length * nd.variants.length, b: buildings.length, v: nd.variants.length })
              : fresh ? t("EPSM RC model · weather {epw} · {s} s", { epw: sim!.epw.replace(/_TMYx.*$/, "").replace(/_/g, " "), s: sim!.seconds })
              : sim ? t("The buildings or options changed since the last run.") : t("Not simulated yet.")}
          </span>
          <div style={{ marginLeft: "auto" }}>
          </div>
        </div>
        {error && <div style={{ marginTop: 10 }}><Notice tone="error">{t("The simulation failed: {error}", { error })}</Notice></div>}
        {failed.length > 0 && <div style={{ marginTop: 10 }}><Notice tone="warn">{t("{n} runs failed: {e}", { n: failed.length, e: failed[0]!.error ?? "" })}</Notice></div>}
      </Card>

      {fresh && (
        <>
          <Card>
            <SectionTitle>{t("Energy rules")}</SectionTitle>
            <ComplianceTable summaries={summaries} rules={rules} />
            <RulesNote rules={rules} uses={uses} />
          </Card>

          <Card>
            <SectionTitle>{t("Energy by design option")}</SectionTitle>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead><tr>
                  <th style={th}>{t("Option")}</th>
                  <th style={th}>{t("Heating")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Space heating need")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Hot water")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("District heating bought")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Electricity bought")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Peak heat")}</th>
                </tr></thead>
                <tbody>
                  {summaries.map((s) => {
                    const a = s.atempM2 || 1;
                    const sum = (f: (o: (typeof s.operational)[number]) => number) => s.operational.reduce((x, o) => x + f(o), 0);
                    return (
                      <tr key={s.variant.id}>
                        <td style={td}><span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          <span style={{ width: 9, height: 9, borderRadius: 99, background: s.variant.color }} />{s.variant.name}</span></td>
                        <td style={td}>{t(NEW_HEATING_LABEL[heatingIdOf(s.variant)] ?? heatingIdOf(s.variant))}</td>
                        <td style={tdNum}>{fmt(sum((o) => o.heatNeedKwh) / a, 1)}</td>
                        <td style={tdNum}>{fmt(sum((o) => o.dhwNeedKwh) / a, 1)}</td>
                        <td style={tdNum}>{fmt(sum((o) => o.delivered.district_heating) / a, 1)}</td>
                        <td style={tdNum}>{fmt(sum((o) => o.delivered.electricity) / a, 1)}</td>
                        <td style={tdNum}>{fmt(sum((o) => o.peakKw), 0)} kW</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "10px 0 0", lineHeight: 1.55 }}>
              {t("kWh per m² heated floor area (Atemp) per year, with the Swedish standard user values (Sveby) - what the building is expected to use. The energy rules above use Boverket's standard use for the building type instead.")}{" "}
              {t(BUILDING_SERVICES_NOTE)}{" "}{t(THERMAL_BRIDGE_NOTE)} <Provisional />
            </p>
          </Card>

          <Card>
            <SectionTitle>{t("Space heating need by month")}</SectionTitle>
            <div style={{ height: 260 }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={monthly} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid stroke="rgba(22,33,31,0.06)" vertical={false} />
                  <XAxis dataKey="month" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} width={40}
                    label={{ value: "kWh/m²", angle: -90, position: "insideLeft", fill: "rgba(22,33,31,0.58)", fontSize: 11 }} />
                  <Tooltip contentStyle={{ background: "#ffffff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 }} />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  {summaries.map((s) => <Bar key={s.variant.id} dataKey={s.variant.name} fill={s.variant.color} radius={[3, 3, 0, 0]} />)}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </Card>

          {buildings.length > 1 && (
            <Card>
              <SectionTitle>{rules === "bfs2026" ? t("Energy performance number and class per building") : t("Primary energy number per building")}</SectionTitle>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead><tr>
                    <th style={th}>{t("Building")}</th>
                    {summaries.map((s) => <th key={s.variant.id} style={{ ...th, textAlign: "right", color: s.variant.color }}>{s.variant.name}</th>)}
                  </tr></thead>
                  <tbody>
                    {buildings.map((b) => (
                      <tr key={b.id}>
                        <td style={td}>{b.name}</td>
                        {summaries.map((s) => {
                          if (rules === "bfs2026") {
                            const p = s.bfs.find((x) => x.buildingId === b.id);
                            return (
                              <td key={s.variant.id} style={{ ...tdNum, color: p && !p.meetsEtal ? "var(--bad)" : tdNum.color }}>
                                {p ? <span style={{ display: "inline-flex", gap: 6, alignItems: "center", justifyContent: "flex-end" }}>{fmt(p.etal, 1)} <ClassBadge cls={p.energyClass} size={11} /></span> : "—"}
                              </td>
                            );
                          }
                          const o = s.operational.find((x) => x.buildingId === b.id);
                          const over = o && o.epLimit != null && o.epKwhM2 > o.epLimit;
                          return <td key={s.variant.id} style={{ ...tdNum, color: over ? "#E2483B" : tdNum.color }}>{o ? fmt(o.epKwhM2) : "—"}</td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
