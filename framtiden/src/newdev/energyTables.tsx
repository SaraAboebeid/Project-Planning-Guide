/* Step 3's energy tables and chart, shared with the report (2026-12-04): energy by option,
   space heating by month, and the energy performance number per building. */
import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid } from "recharts";
import { NEW_HEATING_LABEL } from "@planner/config/newDevelopment";
import { heatingIdOf, type NewDevBuilding, type VariantSummary } from "@planner/utils/newDevCalc";
import { useT } from "@planner/i18n";
import { fmt, th, td, tdNum } from "./shared";
import { ClassBadge } from "./energyRules";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const OptionName = ({ s }: { s: VariantSummary }) => (
  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
    <span style={{ width: 9, height: 9, borderRadius: 99, background: s.variant.color }} />{s.variant.name}</span>
);

/** Space heating, hot water, bought energy and peak heat per option, kWh per m² Atemp a year. */
export function EnergyByOptionTable({ summaries }: { summaries: VariantSummary[] }) {
  const t = useT();
  return (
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
                <td style={td}><OptionName s={s} /></td>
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
  );
}

/** Space heating need by month, kWh per m² Atemp, one bar per option. */
export function MonthlyHeatChart({ summaries, height = 260 }: { summaries: VariantSummary[]; height?: number }) {
  const t = useT();
  const monthly = useMemo(() => MONTHS.map((m, i) => {
    const row: Record<string, number | string> = { month: t(m) };
    for (const s of summaries) {
      const kwh = s.operational.reduce((a, o) => a + (o.monthlyHeatKwh?.[i] ?? 0), 0);
      row[s.variant.name] = s.atempM2 > 0 ? Math.round((kwh / s.atempM2) * 10) / 10 : 0;
    }
    return row;
  }), [summaries, t]);
  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={monthly} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="rgba(22,33,31,0.06)" vertical={false} />
          <XAxis dataKey="month" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} width={40}
            label={{ value: "kWh/m²", angle: -90, position: "insideLeft", fill: "rgba(22,33,31,0.58)", fontSize: 11 }} />
          <Tooltip contentStyle={{ background: "#ffffff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 }} />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          {summaries.map((s) => <Bar key={s.variant.id} dataKey={s.variant.name} fill={s.variant.color} radius={[3, 3, 0, 0]} isAnimationActive={false} />)}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Energy performance number and class (new rules) or primary energy number (BBR 29), per building × option. */
export function PerBuildingRulesTable({ buildings, summaries, rules }: { buildings: NewDevBuilding[]; summaries: VariantSummary[]; rules: "bfs2026" | "bbr29" }) {
  const t = useT();
  return (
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
                return <td key={s.variant.id} style={{ ...tdNum, color: over ? "var(--bad)" : tdNum.color }}>{o ? fmt(o.epKwhM2) : "—"}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
