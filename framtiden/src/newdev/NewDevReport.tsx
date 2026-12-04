/* Framtiden app: Step 5 report (ported 2026-12-02, rebuilt 2026-12-04: "all things need to be
   in the report"). Every result from Steps 1-4 is here and in the printed PDF:
     site and buildings · design options, their build-ups and heating values · solar panels ·
     energy rules (both rule sets) · energy use · apartment by apartment (EnergyPlus) ·
     sun hours, solar radiation and daylight · carbon and cost · method and sources.
   The fast energy simulation runs here by itself when it is missing or out of date; the
   detailed Step 3 analyses are fetched from the server's cache (reportStep3.ts) and the
   report says which of them have not been run. */
import { useMemo } from "react";
import { Loader2, Printer } from "lucide-react";
import { useWizardStore } from "@planner/store/wizard";
import { seCityId } from "@planner/config/countryNav";
import {
  BOVERKET_VERSION, BBR_SOURCE, ENERGY_LEVELS, FRAME_TYPES, NEW_HEATING_LABEL, STUDY_PERIOD_YR,
  USES, BUILDING_SERVICES_NOTE, ENERGY_LEVEL_NOTE, THERMAL_BRIDGE_NOTE, VENTILATION_NOTE, ATEMP_PER_BTA,
} from "@planner/config/newDevelopment";
import { CARRIERS, HVAC_SYSTEMS } from "@planner/config/hvacSystems";
import {
  outlineGeometry, stageTotal, summarise, ventOf, heatingIdOf, modelHeatedM2, quantities,
  type NewDevBuilding, type NewDevVariant, type VariantSummary,
} from "@planner/utils/newDevCalc";
import {
  ASSEMBLY_PARTS, ASSEMBLY_PART_LABEL, NEW_LAYER_BY_ID, assemblyFigures, groundBPrime, ASSEMBLY_FACTOR_SOURCE,
} from "@planner/utils/newDevAssemblies";
import { BFS2026_SOURCE } from "@planner/config/bfs2026";
import { useT } from "@planner/i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, Provisional, fmt, th, td, tdNum } from "./shared";
import { forwardVariants, useFgeo, useNewDevSim, ClassBadge, ComplianceTable, RulesNote } from "./energyRules";
import { useHeatingAssumptions, DEFAULT_SYSTEMS, DEFAULT_CARRIERS, type SystemField, type CarrierField, type CarrierKey } from "./heatingAssumptions";
import { EnergyByOptionTable, MonthlyHeatChart, PerBuildingRulesTable } from "./energyTables";
import { CarbonByElementChart } from "./NewDevCarbon";
import { OptionsTable, ParetoPlot, useOptionFigures } from "./OptionsCompare";
import { PV_COST_SEK_KWP, PV_COST_SOURCE, pvCostSek, usePvProduction } from "./SolarPanel";
import { MODULE, facing, placed, roofSlopes, slopeCover, slopeOn, slopeTilt } from "./pvLayout";
import { optionLayers, useWikellsProducts } from "./layerPrices";
import { useStep3Results, type FloorLightReport, type LightSummary } from "./reportStep3";
import { weatherLabel } from "./UnitsPanel";
import type { UnitZoneResult } from "@planner/api/client";

const DISCOUNT = 0.03;     // real, as Step 4
const annuity = (r: number, n: number) => (1 - (1 + r) ** -n) / r;
const muted = "rgba(22,33,31,0.62)";
const note = { fontSize: 11.5, color: muted, margin: "10px 0 0", lineHeight: 1.55 } as const;
const sub = { fontSize: 13, fontWeight: 650, margin: "16px 0 6px", color: "#16211F" } as const;

export default function NewDevReport() {
  const t = useT();
  const project = useWizardStore((s) => s.project);
  const [nd, update] = useNewDev();
  const hsig = useHeatingAssumptions(nd);   // the project's own heating values
  const { buildings, sim } = nd;
  const variants = forwardVariants(nd.variants);           // the options taken forward in Step 2
  const { fgeo, kommun } = useFgeo(project.city, nd.fgeo);
  // The fast energy simulation runs here too when it is missing or out of date (2026-12-04).
  const { fresh, running: simRunning, error: simError } = useNewDevSim(nd, update, project.city, nd.variants, { auto: true });
  const summaries = useMemo(() => variants.map((v) => summarise(buildings, v, fresh ? sim!.results : [], fgeo)),
    [variants, buildings, sim, fresh, fgeo, hsig]);
  const pvBy = usePvProduction(buildings, nd.placements);
  const figs = useOptionFigures(buildings, summaries, annuity(DISCOUNT, STUDY_PERIOD_YR), pvBy);
  const s3 = useStep3Results(nd, seCityId(project.city));

  const totalBta = buildings.reduce((a, b) => a + outlineGeometry(b.ring).footprintM2 * b.floors, 0);
  const totalAtemp = buildings.reduce((a, b) => a + quantities(b, { wwr: 0.2 }).atempM2, 0);
  const totalApts = buildings.reduce((a, b) => a + Object.values(b.model?.apartments ?? {}).reduce((x, n) => x + n, 0), 0);
  const rules = nd.rules ?? "bfs2026";
  const useLabel = (u: string) => t(USES.find((x) => x.value === u)?.label ?? u);
  const pvTotal = Object.values(pvBy).reduce<number | null>((a, x) => (a == null || x.kwh == null ? null : a + x.kwh), 0);
  const uses = Array.from(new Set(buildings.map((b) => b.use)));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }} className="newdev-report">
      <style>{`@media print {
        aside, header, footer, .no-print, .ft-steps, .ft-wizbar { display: none !important; }
        .newdev-report { color: #000; gap: 10px !important; }
        .newdev-report table { font-size: 10.5px; }
        .newdev-report th, .newdev-report td { padding: 3px 5px !important; }
        .report-keep { break-inside: avoid; }
        @page { margin: 12mm; }
      }`}</style>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <StepHeader step={5} title="Report" intro="Everything that was compared and how each design option performs: energy rules, energy use, comfort and daylight in the apartments, solar panels, carbon and cost - with the method and sources behind every figure." />
        </div>
        <button className="no-print ft-btn" onClick={() => window.print()} style={{ padding: "8px 14px" }}>
          <Printer size={15} /> {t("Print / save as PDF")}
        </button>
      </div>

      {/* ── Project ── */}
      <Card>
        <div style={{ fontSize: 18, fontWeight: 700, color: "#16211F" }}>{project.projectName || t("Untitled project")}</div>
        <div style={{ fontSize: 13, color: "rgba(22,33,31,0.73)", marginTop: 4 }}>
          {t("New development in {city} · {n} buildings · {bta} m² gross floor area · {at} m² heated floor area", { city: t(project.city ?? ""), n: buildings.length, bta: fmt(totalBta), at: fmt(totalAtemp) })}
          {totalApts > 0 && ` · ${t("{n} apartments", { n: totalApts })}`}
        </div>
        <div style={{ fontSize: 12, color: muted, marginTop: 4 }}>
          {t("Options compared: {o}. Report made {d}.", { o: variants.map((v) => v.name).join(" · "), d: new Date().toLocaleDateString("sv-SE") })}
        </div>
      </Card>

      {(simRunning || simError || !fresh) && (
        <Notice tone={simError ? "error" : "info"}>
          {simError ? t("The energy simulation failed: {error}. Open Step 3 to run it again.", { error: simError })
            : <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}><Loader2 size={14} className="animate-spin" /> {t("Calculating the energy results for the current design - the report fills in by itself in a few seconds.")}</span>}
        </Notice>
      )}

      <InShort summaries={summaries} figs={figs} s3={s3} fresh={fresh} rules={rules} />

      {/* ── 1 Site and buildings ── */}
      <Card>
        <SectionTitle>{t("Site and buildings")}</SectionTitle>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Name")}</th><th style={th}>{t("Use")}</th><th style={{ ...th, textAlign: "right" }}>{t("Storeys")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Footprint (m²)")}</th><th style={{ ...th, textAlign: "right" }}>{t("Gross floor area (m²)")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Heated floor area, Atemp (m²)")}</th><th style={th}>{t("Heated area from")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Apartments")}</th>
          </tr></thead>
          <tbody>
            {buildings.map((b) => {
              const g = outlineGeometry(b.ring);
              const apts = Object.entries(b.model?.apartments ?? {});
              return (
                <tr key={b.id}>
                  <td style={td}>{b.name}</td><td style={td}>{useLabel(b.use)}</td><td style={tdNum}>{b.floors}</td>
                  <td style={tdNum}>{fmt(g.footprintM2)}</td><td style={tdNum}>{fmt(g.footprintM2 * b.floors)}</td>
                  <td style={tdNum}>{fmt(quantities(b, { wwr: 0.2 }).atempM2)}</td>
                  <td style={td}>{modelHeatedM2(b) != null
                    ? (b.model!.includeAttic ? t("model rooms, attic heated") : t("model rooms, attic not heated"))
                    : t("estimate: {p} % of gross", { p: Math.round(ATEMP_PER_BTA * 100) })}</td>
                  <td style={{ ...tdNum, whiteSpace: "normal" }}>{apts.length ? `${apts.reduce((a, [, n]) => a + n, 0)} (${apts.map(([k, n]) => `${n} × ${k}`).join(", ")})` : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {(nd.demolished?.length ?? 0) > 0 && (
          <p style={note}>{t("Existing buildings to be demolished: {l}.", { l: nd.demolished!.map((d) => [d.address ?? t("Building"), d.year ? `${t("built")} ${d.year}` : null, d.footprintM2 ? `${fmt(d.footprintM2)} m²` : null].filter(Boolean).join(", ")).join("; ") })}</p>
        )}
      </Card>

      {/* ── 2 Design options ── */}
      <DesignOptions variants={variants} buildings={buildings} />
      <HeatingValues nd={nd} variants={variants} />

      {/* ── 3 Solar panels ── */}
      <SolarSection buildings={buildings} placements={nd.placements} pvBy={pvBy} figs={figs} />

      {/* ── 4 Energy rules and energy use ── */}
      <Card>
        <SectionTitle>{t("Energy rules")}</SectionTitle>
        {fresh ? <>
          <ComplianceTable summaries={summaries} pvKwh={pvTotal} />
          <RulesNote uses={uses} />
          {buildings.length > 1 && <>
            <div style={sub}>{rules === "bfs2026" ? t("Energy performance number and class per building") : t("Primary energy number per building")}</div>
            <PerBuildingRulesTable buildings={buildings} summaries={summaries} rules={rules} />
          </>}
          <p style={note}>{t("Climate factor (Fgeo) used: {f}{k}.", { f: fgeo, k: kommun ? ` (${kommun})` : "" })}</p>
        </> : <Pending />}
      </Card>

      <Card>
        <SectionTitle right={<Provisional />}>{t("Energy use by design option")}</SectionTitle>
        {fresh ? <>
          <EnergyByOptionTable summaries={summaries} />
          <p style={note}>{t("kWh per m² heated floor area (Atemp) per year, with the Swedish standard user values (Sveby) - what the building is expected to use. The energy rules above use Boverket's standard use for the building type instead.")}</p>
          <div style={sub}>{t("Space heating need by month")}</div>
          <div className="report-keep"><MonthlyHeatChart summaries={summaries} height={220} /></div>
        </> : <Pending />}
      </Card>

      {/* ── 5 Apartment by apartment, sun and daylight ── */}
      <ApartmentsSection s3={s3} />
      <LightSection s3={s3} />

      {/* ── 6 Carbon and cost ── */}
      <Card>
        <SectionTitle>{t("Carbon and cost, options side by side")}</SectionTitle>
        <OptionsTable rows={figs} fresh={fresh} />
        <p style={note}>
          {t("Operational carbon (B6) counts the energy the buildings buy for heating, hot water and building services, with {dh} kg CO₂e/kWh for district heating and {el} kg CO₂e/kWh for electricity, every year for {n} years; household electricity is left out. Carbon is not discounted; money is, at 3 % real. Energy prices today: district heating {dhp} SEK/kWh, electricity {elp} SEK/kWh.",
            { dh: CARRIERS.district_heating.carbonKgPerKwh, el: CARRIERS.electricity.carbonKgPerKwh, n: STUDY_PERIOD_YR,
              dhp: CARRIERS.district_heating.tariffSek, elp: CARRIERS.electricity.tariffSek })}
        </p>
        <div style={sub}>{t("Cost, carbon and energy - the best trade-offs")}</div>
        <div className="report-keep"><ParetoPlot rows={figs} /></div>
        <div style={sub}>{fresh ? t("Carbon over {n} years by building element, kg CO₂e per m² gross floor area", { n: STUDY_PERIOD_YR })
          : t("Embodied carbon by building element, kg CO₂e per m² gross floor area (A1–A5)")}</div>
        <div className="report-keep"><CarbonByElementChart summaries={summaries} lifecycle={fresh} /></div>
      </Card>

      {/* ── 7 Method ── */}
      <Card>
        <SectionTitle>{t("Method, boundary and sources")}</SectionTitle>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "rgba(22,33,31,0.78)", lineHeight: 1.7 }}>
          <li>{t("Energy use and the energy rules: EPSM RC model (ISO 13790 5R1C), hourly for a typical weather year{w}.", { w: fresh ? ` (${sim!.epw.replace(/_TMYx.*$/, "").replace(/_/g, " ")})` : "" })} {heatedAreaNote(buildings, t)}</li>
          <li>{t(ENERGY_LEVEL_NOTE)}</li>
          <li>{rules === "bfs2026"
            ? t("Energy performance number, requirement and energy class: {s}. Geographic factor used: {f}.", { s: BFS2026_SOURCE, f: fgeo })
            : t("Primary energy number and limits: {s} Geographic factor used: {f}.", { s: t(BBR_SOURCE), f: fgeo })}</li>
          <li>{t(BUILDING_SERVICES_NOTE)} {t(THERMAL_BRIDGE_NOTE)}</li>
          <li>{t(VENTILATION_NOTE)}</li>
          {s3.hasModel && <li>{t("Apartment by apartment: EnergyPlus, one zone per apartment with its real windows; balconies, the other houses, surrounding buildings and trees shade them. Walls and floors between apartments pass no heat. Swedish user values (Sveby). Heating: a year at 21 °C. Summer, 1 May - 30 September: windows closed; with airing (windows opened above 24 °C indoors, about 3 air changes an hour); and with ideal cooling to 26 °C. 26 °C is the Public Health Agency's guide value. Weather: {w}.", { w: s3.weather ? weatherLabel({ file: s3.weather, typical: s3.weather === s3.typicalWeather, future: false }, t) : "—" })}</li>}
          {s3.hasModel && <li>{t("Sun hours, solar radiation and daylight: Foton (GPU ray tracing, checked against Radiance), measuring points every 0.5 m at 0.8 m above the floor in each home. Daylight factor under an overcast sky - Boverket's rule: at least 1 % over at least half of each home's floor. Daylit share: daytime hours (8-18) with at least 300 lux in a typical Gothenburg year. Glass light transmission from the window U-value and solar heat through glass are typical values (provisional); trees are not included in the daylight model.")}</li>}
          <li>{t("Solar panels: PVGIS hourly yield for each roof slope's own tilt and direction; {kwp} kWp per {a} m² module. Cost {c1} SEK/kWp (above 100 kWp {c2}), {s}.", { kwp: MODULE.kwp, a: fmt(MODULE.widthM * MODULE.lengthM, 1), c1: PV_COST_SEK_KWP.small, c2: PV_COST_SEK_KWP.large, s: PV_COST_SOURCE })}</li>
          <li>{t("Embodied carbon: A1–A3, A4 and A5 (incl. site waste) from {v}, applied to typical material quantities per frame type (provisional). Covers the load-bearing structure, envelope and inner walls; piling, balconies, stairs, building services and finishes are not included.", { v: BOVERKET_VERSION })} {t("Layer build-ups: {s}.", { s: ASSEMBLY_FACTOR_SOURCE })}</li>
          <li>{t("Life cycle: A1–A5 plus operational energy (B6) over {n} years, not discounted. Replacements (B4) and end of life (C) are not included yet.", { n: STUDY_PERIOD_YR })}</li>
          <li>{t("Cost: walls, roof and ground slab from the Step 2 layers at Wikells prices × their areas, plus the heating plant and the energy over {n} years. Windows, the frame, floors and inner walls are not priced yet. Energy-price futures as in the renovation planner: half, today's and double today's prices.", { n: STUDY_PERIOD_YR })}</li>
        </ul>
      </Card>
    </div>
  );
}

type T = ReturnType<typeof useT>;

function Pending() {
  const t = useT();
  return <div style={{ fontSize: 12.5, color: muted }}>{t("Waiting for the energy simulation…")}</div>;
}

/** Where the heated floor area (Atemp) comes from, building by building. */
function heatedAreaNote(buildings: NewDevBuilding[], t: T): string {
  const fromModel = buildings.filter((b) => modelHeatedM2(b) != null);
  const est = buildings.filter((b) => modelHeatedM2(b) == null);
  const parts: string[] = [];
  if (fromModel.length) parts.push(t("Heated floor area (Atemp) of {n}: the rooms in the design model{a}.", {
    n: fromModel.map((b) => b.name).join(", "),
    a: fromModel.some((b) => b.model!.includeAttic) ? t(", attic rooms included") : t(", attic not heated") }));
  if (est.length) parts.push(t("Heated floor area (Atemp) of {n}: estimated as {p} % of gross floor area (no room model).", {
    n: est.map((b) => b.name).join(", "), p: Math.round(ATEMP_PER_BTA * 100) }));
  return parts.join(" ");
}

const OptionDot = ({ v }: { v: { color: string; name: string } }) => (
  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
    <span style={{ width: 9, height: 9, borderRadius: 99, background: v.color, flexShrink: 0 }} />{v.name}</span>
);

/* ── In short ── */
function InShort({ summaries, figs, s3, fresh, rules }: {
  summaries: VariantSummary[]; figs: ReturnType<typeof useOptionFigures>; s3: ReturnType<typeof useStep3Results>; fresh: boolean; rules: "bfs2026" | "bbr29";
}) {
  const t = useT();
  if (!summaries.length) return null;
  const lowestEmb = summaries.reduce((a, b) => (stageTotal(b.embodied) < stageTotal(a.embodied) ? b : a));
  const life = figs.filter((f) => f.lifeCycleT != null).sort((a, b) => a.lifeCycleT! - b.lifeCycleT!)[0];
  const safest = figs.filter((f) => f.maxRegret != null).sort((a, b) => a.maxRegret! - b.maxRegret!)[0];
  const compliant = summaries.filter((s) => (rules === "bfs2026" ? s.meetsBfs : s.meetsBbr));
  // Summer heat and daylight from Step 3, where they were run.
  const zones = (oid: string) => Object.values(s3.whole.results?.[oid] ?? {}).flatMap((r) => r.zones.filter((z) => z.apartment));
  const hot = s3.variants.map((v) => ({ v, n: zones(v.id).filter((z) => (z.hours_over_26_airing ?? 0) > 100).length, of: zones(v.id).length }));
  const lightDone = s3.light.filter((f) => f.status === "done");
  const dl = s3.variants.map((v) => {
    let pass = 0, n = 0;
    for (const f of lightDone) for (const g of f.grids) { const x = f.options[v.id]?.[g.id]; if (x) { n++; if ((x.df_share_1pct ?? 0) >= 50) pass++; } }
    return { v, pass, n };
  });
  return (
    <Card>
      <SectionTitle>{t("In short")}</SectionTitle>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "rgba(22,33,31,0.9)", lineHeight: 1.7 }}>
        {fresh && <li>{compliant.length === summaries.length ? t("Every option meets the building regulations' energy requirement.")
          : compliant.length ? t("{n} of {m} options meet the building regulations' energy requirement.", { n: compliant.length, m: summaries.length })
          : t("No option meets the building regulations' energy requirement - improve the energy level or the heating system.")}
          {rules === "bfs2026" && <> {t("Energy classes:")} {summaries.map((s) => <span key={s.variant.id} style={{ marginRight: 8, whiteSpace: "nowrap" }}>{s.variant.name.split(" · ")[0]} <ClassBadge cls={s.energyClass} size={10.5} /></span>)}</>}
        </li>}
        <li>{t("Lowest carbon to build: {name}, {kg} kg CO₂e per m² (A1–A5).", { name: lowestEmb.variant.name, kg: fmt(lowestEmb.embodiedPerBta) })}</li>
        {life && <li>{t("Lowest over {n} years including energy use: {name}, {t} tonnes CO₂e.", { n: STUDY_PERIOD_YR, name: life.s.variant.name, t: fmt(life.lifeCycleT!) })}</li>}
        {safest && <li>{t("Safest on cost whatever energy prices do: {name} (smallest worst miss against the cheapest option).", { name: safest.s.variant.name })}</li>}
        {hot.some((h) => h.of > 0) && <li>{t("Summer heat, all apartments: apartments with more than 100 hours above 26 °C even with airing - {l}.", { l: hot.filter((h) => h.of).map((h) => `${h.v.name.split(" · ")[0]} ${h.n} ${t("of")} ${h.of}`).join(", ") })}</li>}
        {dl.some((d) => d.n > 0) && <li>{t("Daylight on the floors simulated: homes reaching Boverket's 1 % over half the floor - {l}.", { l: dl.filter((d) => d.n).map((d) => `${d.v.name.split(" · ")[0]} ${d.pass} ${t("of")} ${d.n}`).join(", ") })}</li>}
      </ul>
    </Card>
  );
}

/* ── Design options: what each one is, and its layer build-ups ── */
function DesignOptions({ variants, buildings }: { variants: NewDevVariant[]; buildings: NewDevBuilding[] }) {
  const t = useT();
  const prod = useWikellsProducts();
  const bPrime = groundBPrime(buildings.map((b) => outlineGeometry(b.ring)));
  const coldAttic = buildings.some((b) => !!b.model?.roof && !b.model.includeAttic);
  const fromModel = buildings.some((b) => (b.model?.sides?.length ?? 0) > 0);
  const u = (x: number) => x.toFixed(2);
  return (
    <Card>
      <SectionTitle>{t("Design options")}</SectionTitle>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Option")}</th><th style={th}>{t("Energy level")}</th><th style={th}>{t("Frame")}</th>
            <th style={th}>{t("Ventilation")}</th><th style={th}>{t("Heating")}</th>
            <th style={{ ...th, textAlign: "right" }} title="W/m²K">{t("U wall")}</th><th style={{ ...th, textAlign: "right" }}>{t("U roof")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("U ground slab")}</th><th style={{ ...th, textAlign: "right" }}>{t("U windows")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Glazing")}</th><th style={{ ...th, textAlign: "right" }}>{t("Air leakage (ach)")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Heat recovery")}</th>
          </tr></thead>
          <tbody>
            {variants.map((v) => (
              <tr key={v.id}>
                <td style={td}><OptionDot v={v} /></td>
                <td style={td}>{t(ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.name ?? "")}</td>
                <td style={td}>{t(FRAME_TYPES.find((f) => f.id === v.frameId)?.name ?? "")}{v.climateConcrete ? ` · ${t("climate-improved concrete")}` : ""}</td>
                <td style={td}>{t(ventOf(v).name)}</td>
                <td style={td}>{t(NEW_HEATING_LABEL[heatingIdOf(v)] ?? "")}</td>
                <td style={tdNum}>{u(v.u.wall)}</td><td style={tdNum}>{u(v.u.roof)}</td><td style={tdNum}>{u(v.u.floor)}</td><td style={tdNum}>{u(v.u.win)}</td>
                <td style={tdNum}>{fromModel ? t("from the model") : `${Math.round(v.wwr * 100)} %`}</td>
                <td style={tdNum}>{fmt(v.infiltrationAch, 2)}</td>
                <td style={tdNum}>{ventOf(v).recovers ? `${Math.round(v.heatRecovery * 100)} %` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p style={note}>{t("U-values in W/m²K. Glazing from the model = each façade's own windows and glazed doors from the design model.")}</p>

      <div style={sub}>{t("Build-ups, outside to inside")}</div>
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(3, variants.length)}, minmax(0, 1fr))`, gap: 12 }}>
        {variants.map((v) => (
          <div key={v.id} className="report-keep" style={{ border: "1px solid var(--line)", padding: "8px 10px" }}>
            <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 4 }}><OptionDot v={v} />{v.assemblies && Object.keys(v.assemblies).length ? "" : <span style={{ fontWeight: 400, color: muted }}> · {t("typical build-up")}</span>}</div>
            {ASSEMBLY_PARTS.map((part) => {
              const layers = optionLayers(v, part, bPrime, coldAttic, prod);
              const f = assemblyFigures(layers, part, { groundBPrime: bPrime, climateConcrete: v.climateConcrete });
              return (
                <div key={part} style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "#16211F" }}>
                    {t(ASSEMBLY_PART_LABEL[part])} <span style={{ fontWeight: 400, color: muted }}>· U {f.u != null ? f.u.toFixed(2) : "—"} · {fmt(f.thicknessMm)} mm · {fmt(f.co2M2)} kg CO₂e/m²</span>
                  </div>
                  <div style={{ fontSize: 11, color: "rgba(22,33,31,0.8)", lineHeight: 1.45 }}>
                    {layers.filter((l) => l.thicknessMm > 0).map((l, i) => (
                      <div key={i}>{l.wikells?.name ?? t(NEW_LAYER_BY_ID[l.materialId]?.label ?? l.materialId)} {fmt(l.thicknessMm)} mm{l.studs ? ` ${t("(between studs)")}` : ""}</div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ── Heating systems: the values used, and any the project changed ── */
const SYS_FIELD: Record<SystemField, string> = {
  spf: "Seasonal efficiency", capexFixedSek: "Install cost, fixed (SEK)", capexPerKwSek: "Install cost per kW (SEK/kW)",
  groundLoopPerKwSek: "Boreholes per kW (SEK/kW)", omFractionYr: "Upkeep a year (share of install cost)", lifetimeYr: "Service life (years)",
};
const CARRIER_FIELD: Record<CarrierField, string> = { tariffSek: "Price (SEK/kWh)", carbonKgPerKwh: "Carbon (kg CO₂e/kWh)" };

function HeatingValues({ nd, variants }: { nd: { heatingAssumptions?: import("./heatingAssumptions").HeatingAssumptions }; variants: NewDevVariant[] }) {
  const t = useT();
  const ids = [...new Set(variants.map((v) => heatingIdOf(v)))];
  const systems = ids.map((id) => HVAC_SYSTEMS.find((s) => s.id === id)).filter((s): s is (typeof HVAC_SYSTEMS)[number] => !!s);
  const a = nd.heatingAssumptions;
  const changed = (id: string, f: SystemField) => a?.systems?.[id]?.[f] != null;
  const changedC = (k: CarrierKey, f: CarrierField) => a?.carriers?.[k]?.[f] != null;
  const cell = (v: number, ch: boolean, d: number) => <td style={{ ...tdNum, fontWeight: ch ? 700 : 400 }}>{fmt(v, d)}{ch ? " *" : ""}</td>;
  return (
    <Card>
      <SectionTitle>{t("Heating systems and energy prices")}</SectionTitle>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Heating system")}</th>
            {(Object.keys(SYS_FIELD) as SystemField[]).map((f) => <th key={f} style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t(SYS_FIELD[f])}</th>)}
          </tr></thead>
          <tbody>
            {systems.map((s) => (
              <tr key={s.id}>
                <td style={td}>{t(s.name)}</td>
                {cell(s.spf.base, changed(s.id, "spf"), 2)}
                {cell(s.capexFixedSek, changed(s.id, "capexFixedSek"), 0)}
                {cell(s.capexPerKwSek, changed(s.id, "capexPerKwSek"), 0)}
                {cell(s.groundLoopPerKwSek ?? 0, changed(s.id, "groundLoopPerKwSek"), 0)}
                {cell(s.omFractionYr, changed(s.id, "omFractionYr"), 3)}
                {cell(s.lifetimeYr, changed(s.id, "lifetimeYr"), 0)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <table style={{ borderCollapse: "collapse", marginTop: 10 }}>
        <thead><tr><th style={th}>{t("Energy carrier")}</th>
          {(Object.keys(CARRIER_FIELD) as CarrierField[]).map((f) => <th key={f} style={{ ...th, textAlign: "right" }}>{t(CARRIER_FIELD[f])}</th>)}</tr></thead>
        <tbody>
          {(Object.keys(DEFAULT_CARRIERS) as CarrierKey[]).map((k) => (
            <tr key={k}>
              <td style={td}>{t(CARRIERS[k].label)}</td>
              {cell(CARRIERS[k].tariffSek, changedC(k, "tariffSek"), 2)}
              {cell(CARRIERS[k].carbonKgPerKwh, changedC(k, "carbonKgPerKwh"), 3)}
            </tr>
          ))}
        </tbody>
      </table>
      <p style={note}>{a && (Object.values(a.systems ?? {}).some((o) => Object.keys(o).length) || Object.values(a.carriers ?? {}).some((o) => o && Object.keys(o).length))
        ? t("* = changed for this project in Step 2 (the catalogue's value: {l}).", { l: [
          ...Object.entries(a.systems ?? {}).flatMap(([id, o]) => Object.keys(o).map((f) => `${t(HVAC_SYSTEMS.find((s) => s.id === id)?.name ?? id)} ${t(SYS_FIELD[f as SystemField]).toLowerCase()} ${fmt(DEFAULT_SYSTEMS[id]?.[f as SystemField] ?? 0, 2)}`)),
          ...Object.entries(a.carriers ?? {}).flatMap(([k, o]) => Object.keys(o ?? {}).map((f) => `${t(CARRIERS[k as CarrierKey].label)} ${t(CARRIER_FIELD[f as CarrierField]).toLowerCase()} ${fmt(DEFAULT_CARRIERS[k as CarrierKey][f as CarrierField], 3)}`)),
        ].join("; ") })
        : t("All values are the catalogue's; none were changed for this project.")}</p>
    </Card>
  );
}

/* ── Solar panels ── */
function SolarSection({ buildings, placements, pvBy, figs }: {
  buildings: NewDevBuilding[]; placements: Record<string, import("@planner/utils/newDevCalc").NewDevPlacement> | undefined;
  pvBy: Record<string, { kwp: number; kwh: number | null }>; figs: ReturnType<typeof useOptionFigures>;
}) {
  const t = useT();
  const rows = buildings.filter((b) => b.model?.roof?.ridge).map((b) => {
    const rot = (b.model?.source ? placements?.[b.model.source]?.rotation : 0) ?? 0;
    const slopes = roofSlopes(b, rot).map((sl) => ({ sl, on: slopeOn(b.pv, sl), cover: slopeCover(b.pv, sl), tilt: slopeTilt(b.pv, sl), n: placed(sl, slopeCover(b.pv, sl)).length }));
    return { b, slopes, ...pvBy[b.id]! };
  });
  const totKwp = rows.reduce((a, r) => a + r.kwp, 0);
  const totKwh = rows.reduce<number | null>((a, r) => (a == null || r.kwh == null ? null : a + r.kwh), 0);
  return (
    <Card>
      <SectionTitle>{t("Solar panels")}</SectionTitle>
      {!rows.length ? <div style={{ fontSize: 12.5, color: muted }}>{t("No roof from a design model, so no panels were laid out.")}</div>
        : totKwp === 0 ? <div style={{ fontSize: 12.5, color: muted }}>{t("No solar panels were chosen in Step 2.")}</div> : <>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Building")}</th><th style={th}>{t("Roof slopes used")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Panels")}</th><th style={{ ...th, textAlign: "right" }}>kWp</th>
            <th style={{ ...th, textAlign: "right" }}>{t("MWh a year")}</th><th style={{ ...th, textAlign: "right" }}>{t("kWh per kWp")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Cost (kSEK)")}</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.b.id}>
                <td style={td}>{r.b.name}</td>
                <td style={{ ...td, whiteSpace: "normal" }}>{r.slopes.filter((s) => s.n > 0).map((s) => t("{dir}, {c} % covered, tilt {tilt}°", { dir: t(facing(s.sl.compassDeg)), c: Math.round(s.cover), tilt: Math.round(s.tilt) })).join("; ") || "—"}</td>
                <td style={tdNum}>{r.slopes.reduce((a, s) => a + s.n, 0)}</td>
                <td style={tdNum}>{fmt(r.kwp, 1)}</td>
                <td style={tdNum}>{r.kwh == null ? "…" : fmt(r.kwh / 1000, 0)}</td>
                <td style={tdNum}>{r.kwh == null || !r.kwp ? "—" : fmt(r.kwh / r.kwp, 0)}</td>
                <td style={tdNum}>{fmt(pvCostSek(r.kwp) / 1000, 0)}</td>
              </tr>
            ))}
            <tr style={{ fontWeight: 700 }}>
              <td style={td}>{t("Total")}</td><td style={td} /><td style={tdNum} />
              <td style={tdNum}>{fmt(totKwp, 1)}</td><td style={tdNum}>{totKwh == null ? "…" : fmt(totKwh / 1000, 0)}</td><td style={tdNum} />
              <td style={tdNum}>{fmt(rows.reduce((a, r) => a + pvCostSek(r.kwp), 0) / 1000, 0)}</td>
            </tr>
          </tbody>
        </table>
        <div style={sub}>{t("Against each option's electricity")}</div>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.65 }}>
          {figs.map((f) => (
            <li key={f.s.variant.id}><OptionDot v={f.s.variant} />{": "}
              {f.heatingElKwh == null ? "—" : t("the buildings use {u} MWh of the panels' power a year themselves{hp}.", {
                u: fmt(f.pvUsedKwh / 1000, 0),
                hp: f.heatingElKwh > 0 && totKwh != null ? t("; the heat pump uses {h} MWh, which the panels' yearly output would cover {p} %", { h: fmt(f.heatingElKwh / 1000, 0), p: fmt(Math.min(100, (100 * totKwh) / f.heatingElKwh), 0) }) : t(" (district heating: no heat pump electricity)") })}
            </li>
          ))}
        </ul>
        <p style={note}>{t("A yearly balance: the buildings use the panels' power up to the electricity they buy (building services, heat pump and households); the hour-by-hour match is not modelled and a surplus is not counted. Panels' own material carbon and replacement after 25 years are not counted yet.")}</p>
      </>}
    </Card>
  );
}

/* ── Apartment by apartment (EnergyPlus) ── */
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const nums = (xs: (number | null | undefined)[]) => xs.filter((x): x is number => x != null);

function ApartmentsSection({ s3 }: { s3: ReturnType<typeof useStep3Results> }) {
  const t = useT();
  if (!s3.hasModel) return null;
  const { whole, apartments, variants } = s3;
  const shortName = (n: string) => n.replace(/^Hus\s+\S+\s+Plan\s+\d+\s+-\s+/, "");
  const rowsOf = (z: UnitZoneResult | null, rcHeat: number | null) => [
    z?.heating_kwh_m2 != null ? fmt(z.heating_kwh_m2, 1) + (rcHeat != null ? ` (${fmt(rcHeat, 1)})` : "") : "—",
    z?.hours_over_26_airing != null ? fmt(z.hours_over_26_airing) : "—",
    z?.hours_over_26_closed != null ? fmt(z.hours_over_26_closed) : "—",
    z?.max_c_airing != null ? fmt(z.max_c_airing, 1) : "—",
    z?.cooling_kwh_m2 != null ? fmt(z.cooling_kwh_m2, 1) : "—",
    z?.sun_hours_equinox != null ? fmt(z.sun_hours_equinox) : "—",
    z?.window_radiation_kwh_m2 != null ? fmt(z.window_radiation_kwh_m2) : "—",
  ];
  const HEAD = ["Heating (kWh/m²·yr)", "Hours above 26 °C, with airing", "Hours above 26 °C, windows closed", "Warmest, with airing (°C)", "Cooling to keep 26 °C (kWh/m²)", "Sun on the spring equinox (h)", "Solar on the windows (kWh/m²·yr)"];
  return (
    <Card>
      <SectionTitle right={<span style={{ fontSize: 11.5, color: muted }}>{t("EnergyPlus, one zone per apartment · weather: {w}", { w: s3.weather ? weatherLabel({ file: s3.weather, typical: s3.weather === s3.typicalWeather, future: false }, t) : "—" })}</span>}>
        {t("Apartment by apartment: heating and summer heat")}
      </SectionTitle>
      {s3.surroundingsFailed && <Notice tone="warn">{t("The surroundings could not be loaded, so results that depend on them may be missing.")}</Notice>}

      <div style={sub}>{t("All apartments")}</div>
      {whole.status === "loading" || whole.status === "running" ? <Loading />
        : whole.status !== "done" || !whole.results ? <div style={{ fontSize: 12.5, color: muted }}>{t("Not run for the current design: press \"Colour all apartments\" in Step 3 (about 15 minutes) to add every apartment to the report.")}</div>
        : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>
                <th style={th}>{t("Building")}</th><th style={th}>{t("Option")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Apartments")}</th>
                <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Heating, median (lowest-highest), kWh/m²·yr")}</th>
                <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Over 100 h above 26 °C with airing")}</th>
                <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Most hours above 26 °C, with airing / closed")}</th>
                <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Warmest apartment, with airing (°C)")}</th>
                <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Cooling to keep 26 °C, highest (kWh/m²)")}</th>
              </tr></thead>
              <tbody>
                {s3.buildings.flatMap((b) => variants.map((v, i) => {
                  const zs = (whole.results![v.id]?.[b.id]?.zones ?? []).filter((z) => z.apartment);
                  const heat = nums(zs.map((z) => z.heating_kwh_m2));
                  const air = nums(zs.map((z) => z.hours_over_26_airing)), closed = nums(zs.map((z) => z.hours_over_26_closed));
                  const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
                  return (
                    <tr key={`${b.id}|${v.id}`} style={i === 0 ? { borderTop: "2px solid var(--line-strong)" } : undefined}>
                      <td style={td}>{i === 0 ? b.name : ""}</td>
                      <td style={td}><OptionDot v={v} /></td>
                      <td style={tdNum}>{zs.length}</td>
                      <td style={tdNum}>{heat.length ? `${fmt(median(heat)!, 1)} (${fmt(Math.min(...heat), 1)}–${fmt(Math.max(...heat), 1)})` : "—"}</td>
                      <td style={tdNum}>{zs.length ? `${air.filter((h) => h > 100).length} ${t("of")} ${zs.length}` : "—"}</td>
                      <td style={tdNum}>{max(air) != null ? `${fmt(max(air)!)} / ${fmt(max(closed) ?? 0)}` : "—"}</td>
                      <td style={tdNum}>{fmt(max(nums(zs.map((z) => z.max_c_airing))) ?? 0, 1)}</td>
                      <td style={tdNum}>{fmt(max(nums(zs.map((z) => z.cooling_kwh_m2))) ?? 0, 1)}</td>
                    </tr>
                  );
                }))}
              </tbody>
            </table>
          </div>
        )}

      <div style={sub}>{t("Apartments simulated one by one")}</div>
      {!apartments.length ? <div style={{ fontSize: 12.5, color: muted }}>{t("None yet: click an apartment in Step 3 and press \"Run this apartment\" (about 20 seconds) to add it here.")}</div> : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Apartment")}</th><th style={th}>{t("Option")}</th>
              {HEAD.map((h) => <th key={h} style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t(h)}</th>)}
            </tr></thead>
            <tbody>
              {apartments.map((a) => a.status !== "done" || !a.results ? (
                <tr key={`${a.building.id}|${a.zoneIndex}`} style={{ borderTop: "2px solid var(--line-strong)" }}>
                  <td style={td}>{a.building.name} · {t("floor {n}", { n: a.floor ?? "—" })} · {shortName(a.name)}</td>
                  <td style={{ ...td, color: muted }} colSpan={HEAD.length + 1}>{a.status === "loading" || a.status === "running" ? t("Loading…") : t("Not run for the current design (run it again in Step 3).")}</td>
                </tr>
              ) : variants.map((v, i) => {
                const r = a.results![v.id];
                return (
                  <tr key={`${a.building.id}|${a.zoneIndex}|${v.id}`} style={i === 0 ? { borderTop: "2px solid var(--line-strong)" } : undefined}>
                    <td style={td}>{i === 0 ? `${a.building.name} · ${t("floor {n}", { n: a.floor ?? "—" })} · ${shortName(a.name)}` : ""}</td>
                    <td style={td}><OptionDot v={v} /></td>
                    {rowsOf(r?.ep ?? null, r?.rc?.heating_kwh_m2 ?? null).map((c, k) => <td key={k} style={tdNum}>{c}</td>)}
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
      )}
      <p style={note}>{t("Heating: a year at 21 °C, per m² of the apartment (in brackets: the simpler RC model for the same apartment). Hours above 26 °C: 1 May - 30 September, felt (operative) temperature; with airing the residents open windows above 24 °C indoors. Up to 25 hours with airing reads as comfortable, over 100 hours as often too warm. Cooling: what an ideal cooler would remove to stay at 26 °C with the windows closed. Sun: hours with at least half of the sunniest window in direct sun on 20 March.")}</p>
    </Card>
  );
}

function Loading() {
  const t = useT();
  return <div style={{ fontSize: 12.5, color: muted, display: "inline-flex", gap: 6, alignItems: "center" }}><Loader2 size={14} className="animate-spin" /> {t("Loading Step 3's results…")}</div>;
}

/* ── Sun hours, solar radiation and daylight, floor by floor ── */
function LightSection({ s3 }: { s3: ReturnType<typeof useStep3Results> }) {
  const t = useT();
  if (!s3.hasModel) return null;
  const { light, variants } = s3;
  const done = light.filter((f) => f.status === "done");
  const missing = light.filter((f) => f.status === "none" || f.status === "error");
  const loading = light.some((f) => f.status === "loading" || f.status === "running");
  const agg = (f: FloorLightReport, oid: string) => {
    const xs = f.grids.map((g) => ({ g, x: f.options[oid]?.[g.id] })).filter((p): p is { g: FloorLightReport["grids"][number]; x: LightSummary } => !!p.x);
    const w = (p: { g: { m2: number | null } }) => p.g.m2 ?? 1, W = xs.reduce((a, p) => a + w(p), 0) || 1;
    return {
      n: xs.length, pass: xs.filter((p) => (p.x.df_share_1pct ?? 0) >= 50).length,
      fail: xs.filter((p) => (p.x.df_share_1pct ?? 0) < 50).map((p) => p.g.name.replace(/^Hus\s+\S+\s+Plan\s+\d+\s+-\s+/, "")),
      da: xs.reduce((a, p) => a + p.x.da_mean * w(p), 0) / W,
      sun: median(nums(xs.map((p) => p.x.sun_hours_median))),
      rad: xs.some((p) => p.x.rad_mean != null) ? xs.reduce((a, p) => a + (p.x.rad_mean ?? 0) * w(p), 0) / W : null,
    };
  };
  return (
    <Card>
      <SectionTitle right={<span style={{ fontSize: 11.5, color: muted }}>{t("Foton (GPU, checked against Radiance)")}</span>}>
        {t("Sun hours, solar radiation and daylight")}
      </SectionTitle>
      {loading && <Loading />}
      {done.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Floor")}</th><th style={th}>{t("Option")}</th>
              <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Homes reaching 1 % daylight factor over half the floor")}</th>
              <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Daytime with at least 300 lux, average")}</th>
              <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Hours of direct sun a year, median home")}</th>
              <th style={{ ...th, textAlign: "right", whiteSpace: "normal" }}>{t("Solar energy on the floor, kWh/m²·yr")}</th>
              <th style={{ ...th, whiteSpace: "normal" }}>{t("Homes below Boverket's daylight level")}</th>
            </tr></thead>
            <tbody>
              {done.flatMap((f) => variants.map((v, i) => {
                const a = agg(f, v.id);
                return (
                  <tr key={`${f.building.id}|${f.floor}|${v.id}`} style={i === 0 ? { borderTop: "2px solid var(--line-strong)" } : undefined}>
                    <td style={td}>{i === 0 ? `${f.building.name} · ${t("floor {n}", { n: f.floor })}` : ""}</td>
                    <td style={td}><OptionDot v={v} /></td>
                    <td style={{ ...tdNum, color: a.n && a.pass < a.n ? "var(--bad)" : tdNum.color }}>{a.n ? `${a.pass} ${t("of")} ${a.n}` : "—"}</td>
                    <td style={tdNum}>{a.n ? `${fmt(a.da, 0)} %` : "—"}</td>
                    <td style={tdNum}>{a.sun != null ? fmt(a.sun, 0) : "—"}</td>
                    <td style={tdNum}>{a.rad != null ? fmt(a.rad, 0) : "—"}</td>
                    <td style={{ ...td, whiteSpace: "normal", fontSize: 11.5 }}>{a.fail.length ? a.fail.join(", ") : a.n ? t("none") : "—"}</td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
      )}
      {!loading && missing.length > 0 && (
        <p style={{ ...note, color: "#a86a00" }}>{t("Not simulated for the current design: {l}. Open Step 3, pick the floor and press \"Simulate this floor\" (about 15 seconds per option) to add it.", {
          l: missing.map((f) => `${f.building.name} ${t("floor {n}", { n: f.floor })}`).join(", ") })}</p>
      )}
      <p style={note}>{t("Daylight factor: light indoors as a share of the light outdoors under an overcast sky; Boverket asks for at least 1 % over at least half of each home's floor. Daytime with 300 lux: the share of daytime hours (8-18) of a typical Gothenburg year in which a spot has enough light to read by. Sun hours: direct sun at 0.8 m above the floor, typical-year weather. Solar energy: the sun's energy that comes through the windows and reaches the floor.")}</p>
    </Card>
  );
}
