/* Framtiden app: ported from frontend/src/pages/newdev/NewDevReport.tsx (2026-12-02). Logic is the planner's (@planner/...); only colours
   and layout are Framtiden's. When the planner page changes, port the change by hand:
   same code, its dark-theme colours mapped to the ft-* light theme. */
/**
 * New Development · Step 5 — Report.
 * One page that states what was compared and the result for each option,
 * with the boundary and sources next to every figure, printable to PDF.
 */
import { useMemo } from "react";
import { Printer } from "lucide-react";
import { useWizardStore } from "@planner/store/wizard";
import {
  BOVERKET_VERSION, BBR_SOURCE, ENERGY_LEVELS, FRAME_TYPES, NEW_HEATING_LABEL, STUDY_PERIOD_YR,
  USES, BUILDING_SERVICES_NOTE, ENERGY_LEVEL_NOTE, THERMAL_BRIDGE_NOTE, VENTILATION_NOTE,
} from "@planner/config/newDevelopment";
import { outlineGeometry, stageTotal, summarise, simInputSig, ventOf, heatingIdOf } from "@planner/utils/newDevCalc";
import { useT } from "@planner/i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, fmt, th, td, tdNum } from "./shared";
import { forwardVariants, useFgeo, ClassBadge } from "./energyRules";
import { BFS2026_SOURCE } from "@planner/config/bfs2026";
import { useHeatingAssumptions } from "./heatingAssumptions";

export default function NewDevReport() {
  const t = useT();
  const project = useWizardStore((s) => s.project);
  const [nd] = useNewDev();
  const hsig = useHeatingAssumptions(nd);   // the project's own heating values
  const { buildings, sim } = nd;
  const variants = forwardVariants(nd.variants);           // the options taken forward in Step 2
  const { fgeo } = useFgeo(project.city, nd.fgeo);
  const fresh = !!sim && sim.inputSig === simInputSig(buildings, nd.variants);
  const summaries = useMemo(() => variants.map((v) => summarise(buildings, v, fresh ? sim!.results : [], fgeo)),
    [variants, buildings, sim, fresh, fgeo, hsig]);

  const totalBta = buildings.reduce((a, b) => a + outlineGeometry(b.ring).footprintM2 * b.floors, 0);
  const lowestEmb = summaries.length ? summaries.reduce((a, b) => (stageTotal(b.embodied) < stageTotal(a.embodied) ? b : a)) : null;
  const lowestLife = summaries.filter((s) => s.lifeCycleKg != null).reduce<typeof summaries[number] | null>(
    (a, b) => (!a || b.lifeCycleKg! < a.lifeCycleKg! ? b : a), null);
  const rules = nd.rules ?? "bfs2026";
  const compliant = summaries.filter((s) => (rules === "bfs2026" ? s.meetsBfs : s.meetsBbr));
  const useLabel = (u: string) => t(USES.find((x) => x.value === u)?.label ?? u);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }} className="newdev-report">
      <style>{`@media print { aside, header, footer, .no-print { display: none !important; } .newdev-report { color: #000; } }`}</style>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <StepHeader step={5} title="Report" intro="What was compared, and how each design option performs on energy, carbon and energy cost." />
        </div>
        <button className="no-print" onClick={() => window.print()}
          style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 5,
            background: "rgba(22,33,31,0.06)", color: "#16211F", border: "1px solid rgba(22,33,31,0.14)", cursor: "pointer" }}>
          <Printer size={15} /> {t("Print / save as PDF")}
        </button>
      </div>

      <Card>
        <div style={{ fontSize: 18, fontWeight: 700, color: "#16211F" }}>{project.projectName || t("Untitled project")}</div>
        <div style={{ fontSize: 13, color: "rgba(22,33,31,0.73)", marginTop: 4 }}>
          {t("New development in {city} · {n} buildings · {bta} m² gross floor area", { city: t(project.city ?? ""), n: buildings.length, bta: fmt(totalBta) })}
        </div>
      </Card>

      {summaries.length > 0 && (
        <Card>
          <SectionTitle>{t("In short")}</SectionTitle>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "rgba(22,33,31,0.9)", lineHeight: 1.7 }}>
            {lowestEmb && <li>{t("Lowest carbon to build: {name}, {kg} kg CO₂e per m² (A1–A5).", { name: lowestEmb.variant.name, kg: fmt(lowestEmb.embodiedPerBta) })}</li>}
            {lowestLife && <li>{t("Lowest over {n} years including energy use: {name}, {t} tonnes CO₂e.", { n: STUDY_PERIOD_YR, name: lowestLife.variant.name, t: fmt(lowestLife.lifeCycleKg! / 1000) })}</li>}
            {fresh && <li>{compliant.length === summaries.length ? t("Every option meets the building regulations' energy requirement.")
              : compliant.length ? t("{n} of {m} options meet the building regulations' energy requirement.", { n: compliant.length, m: summaries.length })
              : t("No option meets the building regulations' energy requirement - improve the energy level or the heating system.")}</li>}
            {!fresh && <li>{t("Energy results are missing or out of date - run Step 3 to complete the report.")}</li>}
          </ul>
        </Card>
      )}

      <Card>
        <SectionTitle>{t("Buildings")}</SectionTitle>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th}>{t("Name")}</th><th style={th}>{t("Use")}</th><th style={{ ...th, textAlign: "right" }}>{t("Storeys")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Footprint (m²)")}</th><th style={{ ...th, textAlign: "right" }}>{t("Gross floor area (m²)")}</th>
          </tr></thead>
          <tbody>
            {buildings.map((b) => {
              const g = outlineGeometry(b.ring);
              return (
                <tr key={b.id}>
                  <td style={td}>{b.name}</td><td style={td}>{useLabel(b.use)}</td><td style={tdNum}>{b.floors}</td>
                  <td style={tdNum}>{fmt(g.footprintM2)}</td><td style={tdNum}>{fmt(g.footprintM2 * b.floors)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>

      <Card>
        <SectionTitle>{t("Design options and results")}</SectionTitle>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Option")}</th><th style={th}>{t("Energy level")}</th><th style={th}>{t("Frame")}</th><th style={th}>{t("Ventilation")}</th><th style={th}>{t("Heating")}</th>
              <th style={{ ...th, textAlign: "right" }}>{rules === "bfs2026" ? t("Energy performance number (kWh/m²)") : t("Primary energy (kWh/m²)")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("A1–A5 (kg CO₂e/m²)")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("{n}-year carbon (t CO₂e)", { n: STUDY_PERIOD_YR })}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Energy cost (kSEK/yr)")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Construction, Wikells (MSEK)")}</th>
            </tr></thead>
            <tbody>
              {summaries.map((s) => (
                <tr key={s.variant.id}>
                  <td style={td}><span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <span style={{ width: 9, height: 9, borderRadius: 99, background: s.variant.color }} />{s.variant.name}</span></td>
                  <td style={td}>{t(ENERGY_LEVELS.find((l) => l.id === s.variant.energyLevelId)?.name ?? "")}</td>
                  <td style={td}>{t(FRAME_TYPES.find((f) => f.id === s.variant.frameId)?.name ?? "")}{s.variant.climateConcrete ? ` · ${t("climate-improved concrete")}` : ""}</td>
                  <td style={td}>{t(ventOf(s.variant).name)}</td>
                  <td style={td}>{t(NEW_HEATING_LABEL[heatingIdOf(s.variant)] ?? "")}</td>
                  {rules === "bfs2026" ? (
                    <td style={{ ...tdNum, color: s.meetsBfs === false ? "#E2483B" : tdNum.color }}>
                      <span style={{ display: "inline-flex", gap: 6, alignItems: "center", justifyContent: "flex-end" }}>
                        {s.etal == null ? "—" : fmt(s.etal, 1)} <ClassBadge cls={s.energyClass} size={11} /></span>
                    </td>
                  ) : (
                    <td style={{ ...tdNum, color: s.meetsBbr === false ? "#E2483B" : tdNum.color }}>{fmt(s.epKwhM2)}</td>
                  )}
                  <td style={tdNum}>{fmt(s.embodiedPerBta)}</td>
                  <td style={tdNum}>{s.lifeCycleKg != null ? fmt(s.lifeCycleKg / 1000) : "—"}</td>
                  <td style={tdNum}>{fresh ? fmt(s.costSekYr / 1000) : "—"}</td>
                  <td style={tdNum}>{s.constructionSek != null
                    ? `${fmt(s.constructionSek / 1e6, 1)}${s.constructionParts.length < 4 ? ` (${s.constructionParts.length}/4)` : ""}` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <SectionTitle>{t("Method, boundary and sources")}</SectionTitle>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "rgba(22,33,31,0.78)", lineHeight: 1.7 }}>
          <li>{t("Energy: EPSM RC model (ISO 13790 5R1C), hourly for a typical weather year{w}. Heated floor area taken as 90 % of gross floor area.", { w: fresh ? ` (${sim!.epw.replace(/_TMYx.*$/, "").replace(/_/g, " ")})` : "" })}</li>
          <li>{t(ENERGY_LEVEL_NOTE)}</li>
          <li>{rules === "bfs2026"
            ? t("Energy performance number, requirement and energy class: {s}. Geographic factor used: {f}.", { s: BFS2026_SOURCE, f: fgeo })
            : t("Primary energy number and limits: {s} Geographic factor used: {f}.", { s: t(BBR_SOURCE), f: fgeo })}</li>
          <li>{t(BUILDING_SERVICES_NOTE)} {t(THERMAL_BRIDGE_NOTE)}</li>
          <li>{t("Embodied carbon: A1–A3, A4 and A5 (incl. site waste) from {v}, applied to typical material quantities per frame type (provisional). Covers the load-bearing structure, envelope and inner walls; piling, balconies, stairs, building services and finishes are not included.", { v: BOVERKET_VERSION })}</li>
          <li>{t("Life cycle: A1–A5 plus operational energy (B6) over {n} years, not discounted. Replacements (B4) and end of life (C) are not included yet.", { n: STUDY_PERIOD_YR })}</li>
          <li>{t("Constructions picked from Wikells Sektionsdata replace the typical build-up for their element: their price (excl. VAT) gives the construction cost, Wikells' A1–A3 figure the material carbon, plus A4/A5 as a share from Boverket's factors for the main material. (2/4) = only some of walls, roof, ground slab and windows priced.")}</li>
          <li>{t(VENTILATION_NOTE)}</li>
        </ul>
      </Card>

      {!fresh && <Notice tone="warn">{t("Energy results are missing or out of date - run Step 3 to complete the report.")}</Notice>}
    </div>
  );
}
