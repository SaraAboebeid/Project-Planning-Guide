/* Framtiden app: ported from frontend/src/pages/newdev/NewDevCarbon.tsx (2026-12-02). Logic is the planner's (@planner/...); only colours
   and layout are Framtiden's. When the planner page changes, port the change by hand:
   same code, its dark-theme colours mapped to the ft-* light theme. */
/**
 * New Development · Step 4 — Carbon & Cost.
 * Two boundaries, chosen by the user and stated on every figure:
 *  - Climate declaration: A1–A5 (materials, transport, construction) only.
 *  - Life cycle: A1–A5 plus the building's operational energy (B6) over the
 *    study period. Operational carbon is not discounted; money is (3 % real).
 * Also: how many years of operational savings repay an option's extra
 * embodied carbon compared with the first option.
 */
import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid, LabelList } from "recharts";
import { ELEMENT_LABEL, STUDY_PERIOD_YR, type ElementKey } from "@planner/config/newDevelopment";
import { CARRIERS } from "@planner/config/hvacSystems";
import { stageTotal, summarise, simInputSig, type VariantSummary } from "@planner/utils/newDevCalc";
import { useT } from "@planner/i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, Provisional, fmt } from "./shared";
import { forwardVariants, useFgeo } from "./energyRules";
import { useWizardStore } from "@planner/store/wizard";
import { OptionsTable, ParetoPlot, useOptionFigures } from "./OptionsCompare";
import { PV_COST_SEK_KWP, usePvProduction } from "./SolarPanel";
import { useHeatingAssumptions } from "./heatingAssumptions";

type ChartRow = { name: string; a13: number; a4: number; a5: number; b6: number; total: number; } & Record<string, string | number>;

const DISCOUNT = 0.03;     // real, EU Delegated Regulation 244/2012 (same as the renovation pipeline)
const annuity = (r: number, n: number) => (1 - (1 + r) ** -n) / r;

const ELEMENT_COLORS: Record<ElementKey, string> = {
  ground: "#8D99AE", floors: "#4A90E2", walls: "#1F5C4B", roof: "#5FC4C4",
  windows: "#E8880C", inner_walls: "#2FB477", partitions: "#C9B458",
};

export default function NewDevCarbon() {
  const t = useT();
  const [nd] = useNewDev();
  const hsig = useHeatingAssumptions(nd);   // the project's own heating values
  const { buildings, sim } = nd;
  const variants = forwardVariants(nd.variants);           // the options taken forward in Step 2
  const { fgeo } = useFgeo(useWizardStore((s) => s.project.city), nd.fgeo);
  const fresh = !!sim && sim.inputSig === simInputSig(buildings, nd.variants);

  const summaries = useMemo(() => variants.map((v) => summarise(buildings, v, fresh ? sim!.results : [], fgeo)),
    [variants, buildings, sim, fresh, fgeo, hsig]);
  const lifecycle = fresh;   // operational energy in the chart once Step 3 has simulated

  const pvBy = usePvProduction(buildings, nd.placements);
  const figs = useOptionFigures(buildings, summaries, annuity(DISCOUNT, STUDY_PERIOD_YR), pvBy);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={4} title="Carbon & Cost"
        intro="How much carbon each option emits before anyone moves in - making the materials, transporting them and building - and, over the building's life, from the energy it uses. Plus what that energy costs." />


      <Card>
        <SectionTitle>{t("Options side by side")}</SectionTitle>
        <OptionsTable rows={figs} fresh={fresh} />
        <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "10px 0 0", lineHeight: 1.55 }}>
          {t("Operational carbon (B6) counts the energy the buildings buy for heating, hot water and building services, with {dh} kg CO₂e/kWh for district heating and {el} kg CO₂e/kWh for electricity, every year for {n} years; household electricity is left out. Carbon is not discounted; money is, at 3 % real. Energy prices today: district heating {dhp} SEK/kWh, electricity {elp} SEK/kWh.",
            { dh: CARRIERS.district_heating.carbonKgPerKwh, el: CARRIERS.electricity.carbonKgPerKwh, n: STUDY_PERIOD_YR,
              dhp: CARRIERS.district_heating.tariffSek, elp: CARRIERS.electricity.tariffSek })}{" "}
          {t("Replacements during the life cycle (B4) and end of life (C) are not included yet.")}{" "}
          {t("Solar panels: the buildings use their power themselves up to the electricity they buy over a year (hour-by-hour match not modelled, surplus not counted); it lowers bought electricity, its cost and carbon. Panels cost {a} SEK/kWp (above 100 kWp {b}), Energimyndigheten / IEA PVPS survey 2024; their own material carbon and replacement after 25 years are not counted yet.", { a: PV_COST_SEK_KWP.small, b: PV_COST_SEK_KWP.large })}{" "}
          {t("Cost: walls, roof and ground slab from the Step 2 layers at Wikells prices × their areas, plus the heating plant and the energy over {n} years. Windows, the frame, floors and inner walls are not priced yet. Energy-price futures as in the renovation planner: half, today's and double today's prices.", { n: STUDY_PERIOD_YR })}
        </p>
      </Card>

      <Card>
        <SectionTitle>{t("Cost, carbon and energy - the best trade-offs")}</SectionTitle>
        <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>
          {t("Lower-left is better: cheaper and less carbon. Smaller dots use less energy. A ringed option is a best trade-off - no other option is at least as good on cost, carbon and energy use at once.")}
        </div>
        <ParetoPlot rows={figs} />
      </Card>

      {!fresh && <Notice tone="warn">{t("Operational energy, payback and cost need Step 3's simulation for the current buildings and options.")}</Notice>}

      {/* One chart (2026-12-03): carbon per m² by building element, plus operational energy in
          the life-cycle view; the tooltip splits it into materials, transport and construction. */}
      <Card>
        <SectionTitle right={<Provisional title={t("Material quantities are typical build-ups per frame type.")} />}>
          {lifecycle ? t("Carbon over {n} years by building element, kg CO₂e per m² gross floor area", { n: STUDY_PERIOD_YR })
            : t("Embodied carbon by building element, kg CO₂e per m² gross floor area (A1–A5)")}
        </SectionTitle>
        <CarbonByElementChart summaries={summaries} lifecycle={lifecycle} />
      </Card>
    </div>
  );
}

/** kg CO₂e per m² gross floor area by building element, one bar per option; with `lifecycle`
 *  also the operational energy over the study period (B6). Shared with the report (2026-12-04). */
export function CarbonByElementChart({ summaries, lifecycle }: { summaries: VariantSummary[]; lifecycle: boolean }) {
  const t = useT();
  // One row per option: kg CO₂e/m² per building element (+ operational energy in the life-cycle view).
  const B6 = "Operational energy (B6)";
  const chartKeys = [
    ...(Object.keys(ELEMENT_LABEL) as ElementKey[]).map((k) => ({ key: ELEMENT_LABEL[k], color: ELEMENT_COLORS[k] })),
    ...(lifecycle ? [{ key: B6, color: "#9aa7b8" }] : []),
  ];
  const chartRows: ChartRow[] = summaries.map((s) => {
    const bta = s.btaM2 || 1;
    const row: ChartRow = { name: s.variant.name, a13: s.embodied.a13 / bta, a4: s.embodied.a4 / bta, a5: s.embodied.a5 / bta,
      b6: lifecycle ? (s.carbonKgYr * STUDY_PERIOD_YR) / bta : 0, total: 0 };
    for (const k of Object.keys(ELEMENT_LABEL) as ElementKey[]) row[ELEMENT_LABEL[k]] = Math.round(stageTotal(s.embodiedByElement[k]) / bta);
    if (lifecycle) row[B6] = Math.round(row.b6);
    row.total = row.a13 + row.a4 + row.a5 + row.b6;
    return row;
  });

  const chartTip = { background: "#ffffff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 };
  return (
    <div style={{ height: 70 + 44 * chartRows.length }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={chartRows} layout="vertical" margin={{ top: 4, right: 56, left: 8, bottom: 0 }}>
          <CartesianGrid stroke="rgba(22,33,31,0.06)" horizontal={false} />
          <XAxis type="number" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis type="category" dataKey="name" width={230} tick={{ fill: "rgba(22,33,31,0.83)", fontSize: 11.5 }} axisLine={false} tickLine={false} />
          <Tooltip cursor={{ fill: "rgba(22,33,31,0.04)" }} content={({ active, payload }) => {
            const r = active ? (payload?.[0]?.payload as ChartRow | undefined) : undefined;
            if (!r) return null;
            return (
              <div style={{ ...chartTip, padding: "7px 10px", lineHeight: 1.55 }}>
                <b>{r.name}</b>
                {chartKeys.filter((k) => Number(r[k.key]) > 0).map((k) => (
                  <div key={k.key} style={{ display: "flex", gap: 10, justifyContent: "space-between" }}>
                    <span><span style={{ display: "inline-block", width: 8, height: 8, background: k.color, marginRight: 6 }} />{t(k.key)}</span><span>{fmt(Number(r[k.key]))}</span>
                  </div>))}
                <div style={{ borderTop: "1px solid rgba(22,33,31,0.12)", marginTop: 4, paddingTop: 4 }}>
                  <b>{t("Total")}: {fmt(r.total)}</b> kg CO₂e/m²<br />
                  <span style={{ color: "rgba(22,33,31,0.65)" }}>{t("Materials (A1–A3)")} {fmt(r.a13)} · {t("Transport (A4)")} {fmt(r.a4)} · {t("Construction (A5)")} {fmt(r.a5)}{lifecycle ? ` · ${t("Operational energy (B6)")} ${fmt(r.b6)}` : ""}</span>
                </div>
              </div>
            );
          }} />
          <Legend wrapperStyle={{ fontSize: 12 }} formatter={(v) => t(String(v))} />
          {chartKeys.map((k, i) => (
            <Bar key={k.key} dataKey={k.key} stackId="e" fill={k.color} isAnimationActive={false}>
              {/* the total at the end of each bar */}
              {i === chartKeys.length - 1 && <LabelList dataKey="total" position="right" fontSize={11} fill="#16211f" formatter={(v: unknown) => fmt(Number(v))} />}
            </Bar>
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
