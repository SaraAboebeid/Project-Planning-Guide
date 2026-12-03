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
import { useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid } from "recharts";
import { BOVERKET_VERSION, ELEMENT_LABEL, STUDY_PERIOD_YR, type ElementKey } from "@planner/config/newDevelopment";
import { CARRIERS } from "@planner/config/hvacSystems";
import { embodied, stageTotal, summarise, simInputSig, type MaterialLine } from "@planner/utils/newDevCalc";
import { PART_LABEL } from "@planner/utils/newDevWikells";
import { useT } from "@planner/i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, Pill, Provisional, fmt, th, td, tdNum } from "./shared";

const DISCOUNT = 0.03;     // real, EU Delegated Regulation 244/2012 (same as the renovation pipeline)
const annuity = (r: number, n: number) => (1 - (1 + r) ** -n) / r;

const ELEMENT_COLORS: Record<ElementKey, string> = {
  ground: "#8D99AE", floors: "#4A90E2", walls: "#1F5C4B", roof: "#5FC4C4",
  windows: "#E8880C", inner_walls: "#2FB477", partitions: "#C9B458",
};

export default function NewDevCarbon() {
  const t = useT();
  const [nd] = useNewDev();
  const { buildings, variants, sim, fgeo } = nd;
  const [boundary, setBoundary] = useState<"declaration" | "lifecycle">("declaration");
  const fresh = !!sim && sim.inputSig === simInputSig(buildings, variants);
  const [detailId, setDetailId] = useState<string | null>(null);

  const summaries = useMemo(() => variants.map((v) => summarise(buildings, v, fresh ? sim!.results : [], fgeo)),
    [variants, buildings, sim, fresh, fgeo]);
  const lifecycle = boundary === "lifecycle" && fresh;

  const stageRows = summaries.map((s) => {
    const bta = s.btaM2 || 1;
    return {
      name: s.variant.name,
      "Materials (A1–A3)": Math.round(s.embodied.a13 / bta),
      "Transport (A4)": Math.round(s.embodied.a4 / bta),
      "Construction (A5)": Math.round(s.embodied.a5 / bta),
      ...(lifecycle ? { [`Operational energy, ${STUDY_PERIOD_YR} yr (B6)`]: Math.round((s.carbonKgYr * STUDY_PERIOD_YR) / bta) } : {}),
    };
  });
  const elementRows = summaries.map((s) => {
    const bta = s.btaM2 || 1;
    const row: Record<string, string | number> = { name: s.variant.name };
    for (const k of Object.keys(ELEMENT_LABEL) as ElementKey[]) row[ELEMENT_LABEL[k]] = Math.round(stageTotal(s.embodiedByElement[k]) / bta);
    return row;
  });

  const ref = summaries[0];
  const detail = summaries.find((s) => s.variant.id === detailId) ?? summaries[0];
  const lines: MaterialLine[] = useMemo(() => {
    if (!detail) return [];
    const all = buildings.flatMap((b) => embodied(b, detail.variant).lines);
    const by = new Map<string, MaterialLine>();
    for (const l of all) {
      const k = `${l.element}|${l.material}|${l.note}`;
      const cur = by.get(k);
      if (cur) { cur.kg += l.kg; cur.carbon = { a13: cur.carbon.a13 + l.carbon.a13, a4: cur.carbon.a4 + l.carbon.a4, a5: cur.carbon.a5 + l.carbon.a5 }; }
      else by.set(k, { ...l, carbon: { ...l.carbon } });
    }
    return [...by.values()].sort((a, b) => stageTotal(b.carbon) - stageTotal(a.carbon));
  }, [detail, buildings]);

  const stageKeys = ["Materials (A1–A3)", "Transport (A4)", "Construction (A5)", ...(lifecycle ? [`Operational energy, ${STUDY_PERIOD_YR} yr (B6)`] : [])];
  const stageColors = ["#1F5C4B", "#5FC4C4", "#E8880C", "#4A90E2"];
  const chartTip = { background: "#ffffff", border: "1px solid rgba(22,33,31,0.12)", fontSize: 12 };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={4} title="Carbon & Cost"
        intro="How much carbon each option emits before anyone moves in - making the materials, transporting them and building - and, over the building's life, from the energy it uses. Plus what that energy costs." />

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, color: "rgba(22,33,31,0.68)" }}>{t("Show")}</span>
        <Pill active={boundary === "declaration"} onClick={() => setBoundary("declaration")}>{t("Climate declaration (A1–A5)")}</Pill>
        <Pill active={boundary === "lifecycle"} onClick={() => setBoundary("lifecycle")}>{t("Life cycle, {n} years", { n: STUDY_PERIOD_YR })}</Pill>
        {boundary === "lifecycle" && !fresh && <span style={{ fontSize: 12, color: "#E8880C" }}>{t("Run Step 3's energy simulation to include operational energy.")}</span>}
      </div>

      <Card>
        <SectionTitle right={<Provisional title={t("Material quantities are typical build-ups per frame type.")} />}>
          {lifecycle ? t("Carbon over {n} years, kg CO₂e per m² gross floor area", { n: STUDY_PERIOD_YR }) : t("Embodied carbon, kg CO₂e per m² gross floor area")}
        </SectionTitle>
        <div style={{ height: 270 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={stageRows} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="rgba(22,33,31,0.06)" vertical={false} />
              <XAxis dataKey="name" tick={{ fill: "rgba(22,33,31,0.78)", fontSize: 11 }} axisLine={false} tickLine={false} interval={0} />
              <YAxis tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} width={44} />
              <Tooltip contentStyle={chartTip} cursor={{ fill: "rgba(22,33,31,0.04)" }} />
              <Legend wrapperStyle={{ fontSize: 12 }} formatter={(v) => t(String(v))} />
              {stageKeys.map((k, i) => <Bar key={k} dataKey={k} stackId="a" fill={stageColors[i]} />)}
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card>
        <SectionTitle>{t("Embodied carbon by building element, kg CO₂e/m² (A1–A5)")}</SectionTitle>
        <div style={{ height: 270 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={elementRows} layout="vertical" margin={{ top: 4, right: 12, left: 8, bottom: 0 }}>
              <CartesianGrid stroke="rgba(22,33,31,0.06)" horizontal={false} />
              <XAxis type="number" tick={{ fill: "rgba(22,33,31,0.68)", fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="name" width={210} tick={{ fill: "rgba(22,33,31,0.83)", fontSize: 11 }} axisLine={false} tickLine={false} />
              <Tooltip contentStyle={chartTip} cursor={{ fill: "rgba(22,33,31,0.04)" }} />
              <Legend wrapperStyle={{ fontSize: 12 }} formatter={(v) => t(String(v))} />
              {(Object.keys(ELEMENT_LABEL) as ElementKey[]).map((k) => <Bar key={k} dataKey={ELEMENT_LABEL[k]} stackId="e" fill={ELEMENT_COLORS[k]} />)}
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card>
        <SectionTitle>{t("Options side by side")}</SectionTitle>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Option")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("A1–A5 per m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("A1–A5 total")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Operational per year")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("{n}-year total", { n: STUDY_PERIOD_YR })}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Carbon payback vs {name}", { name: ref?.variant.name.split(" ·")[0] ?? "A" })}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Energy cost per year")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Heating plant")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Energy cost, {n} yr (present value)", { n: STUDY_PERIOD_YR })}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Construction (Wikells)")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Total cost, {n} yr", { n: STUDY_PERIOD_YR })}</th>
            </tr></thead>
            <tbody>
              {summaries.map((s) => {
                const extraEmb = ref ? stageTotal(s.embodied) - stageTotal(ref.embodied) : 0;
                const saving = ref && fresh ? ref.carbonKgYr - s.carbonKgYr : 0;
                const payback = s === ref || !fresh ? null
                  : extraEmb <= 0 ? (saving >= 0 ? t("lower from day one") : t("never (more embodied and operational)"))
                  : saving > 0 ? t("{y} years", { y: fmt(extraEmb / saving, 0) }) : t("never");
                return (
                  <tr key={s.variant.id}>
                    <td style={td}><span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <span style={{ width: 9, height: 9, borderRadius: 99, background: s.variant.color }} />{s.variant.name}</span></td>
                    <td style={tdNum}>{fmt(s.embodiedPerBta)} kg</td>
                    <td style={tdNum}>{fmt(stageTotal(s.embodied) / 1000)} t</td>
                    <td style={tdNum}>{fresh ? `${fmt(s.carbonKgYr / 1000, 1)} t` : "—"}</td>
                    <td style={{ ...tdNum, fontWeight: 700 }}>{s.lifeCycleKg != null ? `${fmt(s.lifeCycleKg / 1000)} t` : "—"}</td>
                    <td style={tdNum}>{s === ref ? t("reference") : payback ?? "—"}</td>
                    <td style={tdNum}>{fresh ? `${fmt(s.costSekYr / 1000)} kSEK` : "—"}</td>
                    <td style={tdNum}>{fresh ? `${fmt(s.heatingCapexSek / 1000)} kSEK` : "—"}</td>
                    <td style={tdNum}>{fresh ? `${fmt((s.costSekYr * annuity(DISCOUNT, STUDY_PERIOD_YR)) / 1e6, 1)} MSEK` : "—"}</td>
                    <td style={tdNum} title={s.constructionParts.length ? t("Priced: {parts}", { parts: s.constructionParts.map((p) => t(PART_LABEL[p])).join(", ") }) : undefined}>
                      {s.constructionSek != null ? `${fmt(s.constructionSek / 1e6, 1)} MSEK` : "—"}
                      {s.constructionSek != null && s.constructionParts.length < 4 && <span style={{ color: "rgba(22,33,31,0.58)" }}> ({s.constructionParts.length}/4)</span>}
                    </td>
                    {/* Construction + heating plant + discounted energy: only with all four elements priced, else it would flatter the option with fewer picks. */}
                    <td style={{ ...tdNum, fontWeight: 700 }}>{fresh && s.constructionSek != null && s.constructionParts.length === 4
                      ? `${fmt((s.constructionSek + s.heatingCapexSek + s.costSekYr * annuity(DISCOUNT, STUDY_PERIOD_YR)) / 1e6, 1)} MSEK` : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "10px 0 0", lineHeight: 1.55 }}>
          {t("Operational carbon counts the building's own energy (heating, hot water, building services) with {dh} kg CO₂e/kWh for district heating and {el} kg CO₂e/kWh for electricity; household electricity is left out. Carbon is not discounted; energy cost is, at 3 % real over {n} years. Energy prices: district heating {dhp} SEK/kWh, electricity {elp} SEK/kWh. Construction: the installed price (excl. VAT) of the walls, roof, ground slab and windows picked from Wikells in Step 2, × their areas; (2/4) means only two of the four are priced. The total is shown when all four are, and covers those four plus the heating plant and energy - not the frame, floors, inner walls or building services.",
            { dh: CARRIERS.district_heating.carbonKgPerKwh, el: CARRIERS.electricity.carbonKgPerKwh, n: STUDY_PERIOD_YR,
              dhp: CARRIERS.district_heating.tariffSek, elp: CARRIERS.electricity.tariffSek })}{" "}
          {t("Replacements during the life cycle (B4) and end of life (C) are not included yet.")}
        </p>
      </Card>

      {!fresh && <Notice tone="warn">{t("Operational energy, payback and cost need Step 3's simulation for the current buildings and options.")}</Notice>}

      <Card>
        <SectionTitle right={
          <select value={detail?.variant.id ?? ""} onChange={(e) => setDetailId(e.target.value)}
            style={{ background: "rgba(22,33,31,0.05)", border: "1px solid rgba(22,33,31,0.14)", borderRadius: 5, color: "#16211F", fontSize: 12, padding: "4px 8px" }}>
            {summaries.map((s) => <option key={s.variant.id} value={s.variant.id}>{s.variant.name}</option>)}
          </select>}>
          {t("Where the carbon comes from - materials")}
        </SectionTitle>
        <div style={{ overflowX: "auto", maxHeight: 420 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Element")}</th><th style={th}>{t("Material (Boverket)")}</th><th style={th}>{t("Layer")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Mass")}</th>
              <th style={{ ...th, textAlign: "right" }}>A1–A3</th><th style={{ ...th, textAlign: "right" }}>A4</th>
              <th style={{ ...th, textAlign: "right" }}>A5</th><th style={{ ...th, textAlign: "right" }}>{t("Total")}</th>
            </tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td style={td}>{t(ELEMENT_LABEL[l.element])}</td>
                  <td style={{ ...td, whiteSpace: "normal", minWidth: 220 }}>{l.material}</td>
                  <td style={{ ...td, whiteSpace: "normal", color: "rgba(22,33,31,0.73)" }}>{l.note}</td>
                  <td style={tdNum}>{fmt(l.kg / 1000, 1)} t</td>
                  <td style={tdNum}>{fmt(l.carbon.a13 / 1000, 1)}</td>
                  <td style={tdNum}>{fmt(l.carbon.a4 / 1000, 1)}</td>
                  <td style={tdNum}>{fmt(l.carbon.a5 / 1000, 1)}</td>
                  <td style={{ ...tdNum, fontWeight: 600 }}>{fmt(stageTotal(l.carbon) / 1000, 1)} t</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "10px 0 0" }}>
          {t("Tonnes CO₂e. Factors: {v}. A5 includes the material wasted on site (Boverket's waste factor).", { v: BOVERKET_VERSION })}
        </p>
      </Card>
    </div>
  );
}
