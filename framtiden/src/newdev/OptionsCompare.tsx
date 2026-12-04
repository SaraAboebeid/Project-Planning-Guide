/* Step 4 - the options compared (2026-12-03): carbon over the life cycle (embodied A1-A5 +
   operational B6, as in the renovation planner), energy use, cost - building the envelope
   (Step 2's Wikells layers × their areas) and the heating plant plus 50 years of energy - under
   three energy-price futures (½×, 1×, 2× today's prices, as the renovation planner's regret
   analysis), the minimax-regret "worst miss", and a Pareto chart of cost against carbon with
   energy use as the dot size. */
import { useMemo, useState } from "react";
import { useT } from "@planner/i18n";
import { STUDY_PERIOD_YR } from "@planner/config/newDevelopment";
import { outlineGeometry, quantities, stageTotal, type NewDevBuilding, type VariantSummary } from "@planner/utils/newDevCalc";
import { groundBPrime, type AssemblyLayerSpec, type AssemblyPart } from "@planner/utils/newDevAssemblies";
import { ScatterChart, Scatter, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";
import { fmt, th, td, tdNum } from "./shared";
import { CARRIERS } from "@planner/config/hvacSystems";
import { heatingElectricityKwh } from "./energyRules";
import { pvCostSek } from "./SolarPanel";
import { NON_WIKELLS_KEPT, familyIndex, optionLayers, priceOf, useLayerPrices, useWikellsProducts } from "./layerPrices";

const PRICE_FUTURES = [{ key: "low", label: "Cheap energy (½×)", k: 0.5 }, { key: "med", label: "Today's prices", k: 1 }, { key: "high", label: "Expensive energy (2×)", k: 2 }];
const PART_AREA: Record<AssemblyPart, "walls" | "roof" | "ground"> = { wall: "walls", roof: "roof", floor: "ground" };

export interface OptionFigures {
  s: VariantSummary;
  embodiedT: number; operationalTYr: number | null; operationalT: number | null; lifeCycleT: number | null;
  energyKwhM2: number | null; energyCostYr: number | null; plantSek: number;
  envelopeSek: number; unpriced: string[];
  /** Solar panels: what they make a year (all buildings), the part of it the buildings use
   *  themselves (counted against bought electricity), and their install cost. */
  pvKwh: number | null; pvUsedKwh: number; pvSek: number;
  /** Electricity the heat pump uses a year (0 with district heating). */
  heatingElKwh: number | null;
  /** Cost over the study period under each price future (build + plant + discounted energy), SEK. */
  lcc: number[] | null;
  maxRegret: number | null;
  pareto: boolean;
}

/** The options' figures, from the summaries and the Wikells layer prices. */
export function useOptionFigures(buildings: NewDevBuilding[], summaries: VariantSummary[], annuityFactor: number,
  pv: Record<string, { kwp: number; kwh: number | null }> = {}): OptionFigures[] {
  const prod = useWikellsProducts();
  const wk = useLayerPrices();
  return useMemo(() => {
    const fams = familyIndex(prod);
    const bPrime = groundBPrime(buildings.map((b) => outlineGeometry(b.ring)));
    const coldAttic = buildings.some((b) => !!b.model?.roof && !b.model.includeAttic);
    const layerCost = (l: AssemblyLayerSpec): number | null => {
      if (l.thicknessMm <= 0) return 0;
      const o = l.wikells ? fams.get(l.wikells.family)?.options.find((x) => Math.abs(x.t - l.thicknessMm) < 0.5) : undefined;
      return o ? o.cost : priceOf(wk, l.materialId, l.thicknessMm)?.sek ?? null;
    };
    const rows = summaries.map((s) => {
      const v = s.variant;
      let envelope = 0;
      const unpriced = new Set<string>();
      for (const part of ["wall", "roof", "floor"] as AssemblyPart[]) {
        const layers = optionLayers(v, part, bPrime, coldAttic, prod);
        let perM2 = 0;
        for (const l of layers) { const c = layerCost(l); if (c == null) { if (!NON_WIKELLS_KEPT.has(l.materialId)) unpriced.add(l.materialId); } else perM2 += c; }
        const area = buildings.reduce((a, b) => a + quantities(b, v).areas[PART_AREA[part]], 0);
        envelope += perM2 * area;
      }
      const atemp = s.operational.reduce((a, o) => a + o.atempM2, 0);
      const sim = s.simulated;
      // Solar panels (2026-12-04): each building uses its panels' power itself, up to the electricity it
      // buys over the year (building services, heat pump and households) - a yearly balance, the hour-by-hour
      // match is not modelled; any surplus is left out (it would earn only about the spot price).
      const pvKwh = Object.values(pv).reduce<number | null>((a, x) => (a == null || x.kwh == null ? null : a + x.kwh), 0);
      const pvUsed = s.operational.reduce((a, o) => a + Math.min(pv[o.buildingId]?.kwh ?? 0, o.delivered.electricity + o.householdElKwh), 0);
      const pvSek = buildings.reduce((a, b) => a + pvCostSek(pv[b.id]?.kwp ?? 0), 0);
      const el = CARRIERS.electricity;
      const bought = s.operational.reduce((a, o) => a + o.delivered.district_heating + o.delivered.electricity, 0) - pvUsed;
      const carbonKgYr = s.carbonKgYr - pvUsed * el.carbonKgPerKwh;
      const costSekYr = s.costSekYr - pvUsed * el.tariffSek;
      const build = envelope + s.heatingCapexSek + pvSek;
      const lcc = sim ? PRICE_FUTURES.map((f) => build + costSekYr * f.k * annuityFactor) : null;
      const embodiedT = stageTotal(s.embodied) / 1000;
      return {
        s, embodiedT,
        operationalTYr: sim ? carbonKgYr / 1000 : null, operationalT: sim ? (carbonKgYr * STUDY_PERIOD_YR) / 1000 : null,
        lifeCycleT: sim ? embodiedT + (carbonKgYr * STUDY_PERIOD_YR) / 1000 : null,
        energyKwhM2: sim && atemp > 0 ? Math.max(0, bought) / atemp : null, energyCostYr: sim ? costSekYr : null,
        plantSek: s.heatingCapexSek, envelopeSek: envelope, unpriced: [...unpriced], lcc, maxRegret: null as number | null, pareto: false,
        pvKwh, pvUsedKwh: pvUsed, pvSek, heatingElKwh: heatingElectricityKwh(s),
      };
    });
    // Minimax regret: in each price future, how much more an option costs than the cheapest one then.
    const withL = rows.filter((r) => r.lcc);
    if (withL.length) {
      const best = PRICE_FUTURES.map((_, i) => Math.min(...withL.map((r) => r.lcc![i]!)));
      for (const r of withL) r.maxRegret = Math.max(...r.lcc!.map((c, i) => c - best[i]!));
    }
    // Pareto: no other option is at least as good on cost, carbon and energy use and better on one.
    const obj = (r: typeof rows[number]) => (r.lcc && r.lifeCycleT != null && r.energyKwhM2 != null ? [r.lcc[1]!, r.lifeCycleT, r.energyKwhM2] : null);
    for (const r of rows) {
      const a = obj(r); if (!a) continue;
      r.pareto = !rows.some((q) => { const b = obj(q); return q !== r && b && b.every((x, i) => x <= a[i]!) && b.some((x, i) => x < a[i]!); });
    }
    return rows;
  }, [buildings, summaries, annuityFactor, prod, wk, pv]);
}

const LABEL: Record<string, string> = { clt: "CLT", vent_gap: "air gap", membrane: "roofing felt" };

export function OptionsTable({ rows, fresh }: { rows: OptionFigures[]; fresh: boolean }) {
  const t = useT();
  const ref = rows[0];
  const safest = rows.filter((r) => r.maxRegret != null).sort((a, b) => a.maxRegret! - b.maxRegret!)[0];
  const msek = (x: number) => `${fmt(x / 1e6, 1)} MSEK`;
  const payback = (r: OptionFigures): string => {
    if (r === ref) return t("comparison option");
    if (!fresh || !ref || r.operationalTYr == null || ref.operationalTYr == null) return "—";
    const extra = r.embodiedT - ref.embodiedT, saving = ref.operationalTYr - r.operationalTYr;
    if (extra <= 0) return saving >= 0 ? t("none - less material carbon than {a}", { a: short(ref) }) : t("less material carbon, more from energy");
    return saving > 0 ? t("{y} years", { y: fmt(extra / saving, 0) }) : t("never");
  };
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th style={th} rowSpan={2}>{t("Option")}</th>
            <th style={{ ...th, textAlign: "center", borderBottom: "1px solid var(--line)" }} colSpan={4}>{t("Carbon, all buildings")}</th>
            <th style={{ ...th, textAlign: "center", borderBottom: "1px solid var(--line)" }} colSpan={4}>{t("Energy a year")}</th>
            <th style={{ ...th, textAlign: "center", borderBottom: "1px solid var(--line)" }} colSpan={3}>{t("Cost over {n} years", { n: STUDY_PERIOD_YR })}</th>
          </tr>
          <tr>
            <th style={{ ...th, textAlign: "right" }} title={t("Making, transporting and building in the materials (A1-A5)")}>{t("Materials A1–A5")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("The energy the buildings buy × its carbon factor, every year for {n} years (B6)", { n: STUDY_PERIOD_YR })}>{t("Operational B6, {n} yr", { n: STUDY_PERIOD_YR })}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Life cycle")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("How many years of the option's lower yearly energy carbon it takes to make up for its extra material carbon, compared with the first option")}>{t("Extra material carbon paid back in")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("What the solar panels make in a year (all buildings) - the same for every option")}>{t("Solar panels make")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Electricity the heat pump uses for heating and hot water; district heating uses none")}>{t("Heating system uses")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Energy bought for heating, hot water and building services, per m² heated floor, after the solar power the buildings use themselves")}>{t("Bought, kWh/m²·yr")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Cost per year")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Walls, roof and ground slab from the Step 2 layers at Wikells prices × their areas, plus the heating plant and the solar panels")}>{t("Envelope, heating and solar")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Building cost + {n} years of energy, discounted 3 %. Big number: energy at today's prices. Small numbers: if energy costs half / double today's price.", { n: STUDY_PERIOD_YR })}>{t("Total at today's energy price")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Minimax regret: in the energy-price future that suits this option least, how much more it costs than the cheapest option in that future. The smallest is the safe choice whatever prices do.")}>{t("Worst miss vs best")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.s.variant.id}>
              <td style={td}><span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                <span style={{ width: 9, height: 9, borderRadius: 99, background: r.s.variant.color }} />{r.s.variant.name}</span></td>
              <td style={tdNum}>{fmt(r.embodiedT)} t<div style={{ fontSize: 10.5, color: "var(--muted)" }}>{fmt(r.s.embodiedPerBta)} kg/m²</div></td>
              <td style={tdNum}>{r.operationalT != null ? `${fmt(r.operationalT)} t` : "—"}
                {r.operationalTYr != null && <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{fmt(r.operationalTYr, 1)} t/yr</div>}</td>
              <td style={{ ...tdNum, fontWeight: 700 }}>{r.lifeCycleT != null ? `${fmt(r.lifeCycleT)} t` : "—"}</td>
              <td style={tdNum}>{payback(r)}</td>
              <td style={tdNum} title={r.pvKwh ? t("{u} MWh of it used in the buildings", { u: fmt(r.pvUsedKwh / 1000, 0) }) : undefined}>
                {r.pvKwh == null ? "…" : r.pvKwh === 0 ? t("no panels") : `${fmt(r.pvKwh / 1000, 0)} MWh`}</td>
              <td style={tdNum}>{r.heatingElKwh == null ? "—" : r.heatingElKwh === 0 ? t("none") : `${fmt(r.heatingElKwh / 1000, 0)} MWh`}</td>
              <td style={tdNum}>{r.energyKwhM2 != null ? fmt(r.energyKwhM2) : "—"}</td>
              <td style={tdNum}>{r.energyCostYr != null ? `${fmt(r.energyCostYr / 1000)} kSEK` : "—"}</td>
              <td style={tdNum} title={r.unpriced.length ? t("Not priced: {m}", { m: r.unpriced.map((m) => LABEL[m] ?? m).join(", ") }) : undefined}>
                {msek(r.envelopeSek + r.plantSek + r.pvSek)}{r.unpriced.length > 0 && <span style={{ color: "#a86a00" }}> *</span>}</td>
              <td style={{ ...tdNum, fontWeight: 700 }}>{r.lcc ? <>{msek(r.lcc[1]!)}<div style={{ fontSize: 10.5, color: "var(--muted)", fontWeight: 400 }}>{t("half price {a} · double {b}", { a: fmt(r.lcc[0]! / 1e6, 1), b: fmt(r.lcc[2]! / 1e6, 1) })}</div></> : "—"}</td>
              <td style={{ ...tdNum, ...(r === safest ? { color: "var(--accent)", fontWeight: 700 } : {}) }}>
                {r.maxRegret != null ? (r.maxRegret < 1 ? t("0 - never behind") : msek(r.maxRegret)) : "—"}{r === safest && " ★"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const short = (r: OptionFigures) => r.s.variant.name.split(" · ")[0] ?? r.s.variant.name;


/* Trade-off chart (rebuilt 2026-12-04 in the renovation planner's style, its optimiser chart
   frontend/src/components/ParetoChart.tsx): cost (x) against life-cycle carbon (y), energy use as
   colour (darker = less) with a colour bar, a solid line through the best trade-offs on cost and
   carbon, a ring on every option nothing beats on all three, "better" written in the good corner,
   a legend drawing the plot's own markers, and a click pins the option's figures in a card.
   Options with the same figures share one dot. */
const VIRIDIS: [number, number, number][] = [[68, 1, 84], [59, 82, 139], [33, 145, 140], [94, 201, 98], [253, 231, 37]];
function viridis(t: number): string {
  const x = Math.max(0, Math.min(1, t)) * (VIRIDIS.length - 1);
  const i = Math.floor(x), f = x - i;
  const a = VIRIDIS[i]!, b = VIRIDIS[Math.min(VIRIDIS.length - 1, i + 1)]!;
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * f)},${Math.round(a[1] + (b[1] - a[1]) * f)},${Math.round(a[2] + (b[2] - a[2]) * f)})`;
}
const DOT_R = 8, RING_R = 13;
const FRONT_COLOR = "#B8A3D0", OPT_COLOR = "#8B6EAD";
const INK = (o: number) => `rgba(22,33,31,${o})`;

interface Pt { rs: OptionFigures[]; r: OptionFigures; x: number; y: number; c: number; lo: number; hi: number; fill: string; front: boolean; label: string }

function LegendMark({ kind, lo, hi }: { kind: "dot" | "front" | "ring"; lo?: string; hi?: string }) {
  return (
    <svg width={kind === "front" ? 30 : kind === "dot" ? 26 : 30} height={28} style={{ flexShrink: 0 }} aria-hidden>
      {kind === "dot" && (<>
        <circle cx={6} cy={14} r={5} fill={lo} stroke={INK(0.35)} />
        <circle cx={19} cy={14} r={5} fill={hi} stroke={INK(0.35)} />
      </>)}
      {kind === "front" && <line x1={1} y1={14} x2={29} y2={14} stroke={FRONT_COLOR} strokeWidth={2.5} />}
      {kind === "ring" && (<>
        <circle cx={15} cy={14} r={RING_R - 1} fill="rgba(139,110,173,0.12)" stroke={OPT_COLOR} strokeWidth={2.2} />
        <circle cx={15} cy={14} r={5} fill={viridis(0.3)} stroke="#fff" strokeWidth={1.2} />
      </>)}
    </svg>
  );
}

export function ParetoPlot({ rows, height = 360 }: { rows: OptionFigures[]; height?: number }) {
  const t = useT();
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const valid = rows.filter((r) => r.lcc && r.lifeCycleT != null && r.energyKwhM2 != null);
  const pts: Pt[] = useMemo(() => {
    // Same figures (copies of an option) -> one dot.
    const groups = new Map<string, OptionFigures[]>();
    for (const r of valid) {
      const k = `${Math.round(r.lcc![1]! / 5e4)}|${Math.round(r.lifeCycleT! / 2)}|${Math.round(r.energyKwhM2!)}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    const es = valid.map((r) => r.energyKwhM2!), e0 = Math.min(...es), e1 = Math.max(...es);
    const out: Pt[] = [...groups.values()].map((rs) => {
      const r = rs[0]!;
      return { rs, r, x: r.lcc![1]! / 1e6, y: r.lifeCycleT!, c: r.energyKwhM2!, lo: r.lcc![0]! / 1e6, hi: r.lcc![2]! / 1e6,
        fill: viridis(e1 > e0 ? (r.energyKwhM2! - e0) / (e1 - e0) : 0.5), front: false, label: rs.map(short).join(", ") };
    });
    for (const p of out) p.front = !out.some((q) => q !== p && q.x <= p.x && q.y <= p.y && (q.x < p.x || q.y < p.y));
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  if (pts.length === 0 || valid.length < 2) return <div style={{ fontSize: 12.5, color: "var(--muted)", padding: "30px 0", textAlign: "center" }}>{t("Run Step 3's energy simulation to compare the options on cost, carbon and energy.")}</div>;

  const frontier = pts.filter((p) => p.front).sort((a, b) => a.x - b.x);
  const es = pts.map((p) => p.c), e0 = Math.min(...es), e1 = Math.max(...es);
  const pad = (arr: number[]): [number, number] => { const lo = Math.min(...arr), hi = Math.max(...arr); const p = (hi - lo) * 0.12 || hi * 0.08 || 1; return [Math.max(0, lo - p), hi + p]; };
  const dx = pad(pts.map((p) => p.x)), dy = pad(pts.map((p) => p.y));
  const names = (p: Pt) => p.rs.map((x) => x.s.variant.name).join(" = ");
  const pinned = pts.find((p) => p.r.s.variant.id === pinnedId) ?? null;
  const shortlisted = pts.filter((p) => p.r.pareto);

  const OptionDot = (props: { cx?: number; cy?: number; payload?: Pt }) => {
    const { cx, cy, payload: p } = props;
    if (cx == null || cy == null || !p) return null;
    const on = p.r.s.variant.id === pinnedId;
    return (
      <g style={{ cursor: "pointer" }}>
        {p.r.pareto && <circle cx={cx} cy={cy} r={RING_R} fill="rgba(139,110,173,0.12)" stroke={OPT_COLOR} strokeWidth={on ? 3 : 2.2} />}
        <circle cx={cx} cy={cy} r={DOT_R} fill={p.fill} stroke={on ? INK(0.9) : "#fff"} strokeWidth={on ? 2 : 1.5} />
        <text x={cx + RING_R + 4} y={cy - 6} fontSize={12} fontWeight={600} fill={INK(0.85)} stroke="#fff" strokeWidth={3} paintOrder="stroke">{p.label}</text>
      </g>
    );
  };
  const Tip = ({ active, payload }: { active?: boolean; payload?: Array<{ payload: Pt }> }) => {
    if (!active || !payload?.length) return null;
    const p = payload[0]!.payload;
    if (!p?.rs) return null;
    return (
      <div style={{ background: "#fff", border: `1px solid ${INK(0.15)}`, padding: "8px 11px", fontSize: 12, lineHeight: 1.55, maxWidth: 300, boxShadow: "var(--shadow)" }}>
        <div style={{ fontWeight: 700, marginBottom: 3 }}>{names(p)}{p.rs.length > 1 && <span style={{ fontWeight: 400, color: INK(0.55) }}> · {t("same figures")}</span>}</div>
        <div>{t("Cost over {n} years", { n: STUDY_PERIOD_YR })}: <b>{fmt(p.x, 1)} MSEK</b></div>
        <div style={{ color: INK(0.6) }}>{t("energy at half price {a} · at double {b} MSEK", { a: fmt(p.lo, 1), b: fmt(p.hi, 1) })}</div>
        <div>{t("Life-cycle carbon")}: <b>{fmt(p.y)} t CO₂e</b></div>
        <div style={{ color: INK(0.7) }}>{t("Energy use")}: {fmt(p.c)} kWh/m²·yr</div>
        <div style={{ color: OPT_COLOR, marginTop: 3 }}>{t("click to pin its figures")}</div>
      </div>
    );
  };

  return (
    <div style={{ maxWidth: 940 }}>
      {/* How to read it - before the chart, in plain words (as the renovation planner). */}
      <div style={{ fontSize: 12.5, color: "var(--ink-2)", lineHeight: 1.6, marginBottom: 8 }}>
        {t("Each dot is one design option. Further left = cheaper over {n} years; further down = less carbon over the life cycle; the colour shows energy use (darker = less). The best options sit towards the bottom-left.", { n: STUDY_PERIOD_YR })}
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <div style={{ flex: 1, height, position: "relative", minWidth: 0 }}>
          <ResponsiveContainer width="100%" height="100%">
            <ScatterChart margin={{ top: 14, right: 40, bottom: 30, left: 18 }}>
              <CartesianGrid stroke={INK(0.07)} />
              <XAxis type="number" dataKey="x" domain={dx} allowDataOverflow tick={{ fill: INK(0.55), fontSize: 11 }}
                tickFormatter={(v: number) => fmt(v, v < 10 ? 1 : 0)} stroke={INK(0.2)}
                label={{ value: t("Cost over {n} years (MSEK)", { n: STUDY_PERIOD_YR }), position: "bottom", offset: 12, fill: INK(0.7), fontSize: 12 }} />
              <YAxis type="number" dataKey="y" domain={dy} allowDataOverflow tick={{ fill: INK(0.55), fontSize: 11 }} width={58}
                tickFormatter={(v: number) => fmt(v)} stroke={INK(0.2)}
                label={{ value: t("Life-cycle carbon (t CO₂e)"), angle: -90, position: "insideLeft", offset: -6, fill: INK(0.7), fontSize: 12, style: { textAnchor: "middle" } }} />
              <Tooltip content={<Tip />} cursor={{ stroke: INK(0.15) }} />
              {frontier.length > 1 && <Scatter data={frontier} line={{ stroke: FRONT_COLOR, strokeWidth: 2.5 }} lineJointType="linear" shape={() => <g />} isAnimationActive={false} legendType="none" />}
              <Scatter data={pts} shape={<OptionDot />} isAnimationActive={false}
                onClick={(d: unknown) => {
                  const o = d as { r?: OptionFigures; payload?: Pt } | undefined;
                  const id = (o?.r ?? o?.payload?.r)?.s.variant.id;
                  if (id) setPinnedId((cur) => (cur === id ? null : id));
                }} />
            </ScatterChart>
          </ResponsiveContainer>
          {/* The good corner, labelled where it is. */}
          <span style={{ position: "absolute", left: 92, bottom: 66, fontSize: 11, fontWeight: 600, color: INK(0.4), pointerEvents: "none" }}>↙ {t("better")}</span>
        </div>
        {/* colour scale for energy use */}
        <div style={{ width: 78, display: "flex", flexDirection: "column", alignItems: "center", paddingBottom: 30, paddingTop: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: INK(0.7), textAlign: "center", lineHeight: 1.3 }}>{t("Energy use")}</div>
          <div style={{ fontSize: 10, color: INK(0.5), marginBottom: 4 }}>kWh/m²·yr</div>
          <div style={{ fontSize: 11, color: INK(0.55) }}>{fmt(e1)} · {t("more")}</div>
          <div style={{ width: 12, flex: 1, margin: "3px 0", border: `1px solid ${INK(0.12)}`,
            background: `linear-gradient(to top, ${viridis(0)}, ${viridis(0.25)}, ${viridis(0.5)}, ${viridis(0.75)}, ${viridis(1)})` }} />
          <div style={{ fontSize: 11, color: INK(0.55) }}>{fmt(e0)} · {t("less")}</div>
        </div>
      </div>

      {/* Legend - the same markers as the plot. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))", gap: "4px 16px", fontSize: 12, color: "var(--ink-2)", marginTop: 4, paddingLeft: 8 }}>
        <span style={{ display: "flex", gap: 7, alignItems: "center" }}><LegendMark kind="dot" lo={viridis(0.1)} hi={viridis(0.9)} />{t("One design option (colour = energy use)")}</span>
        <span style={{ display: "flex", gap: 7, alignItems: "center" }}><LegendMark kind="front" />{t("Lowest carbon you can get for each cost")}</span>
        <span style={{ display: "flex", gap: 7, alignItems: "center" }}><LegendMark kind="ring" />{t("Shortlisted: nothing else is better on cost, carbon and energy at once (click to see its figures)")}</span>
      </div>
      <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6, paddingLeft: 8, lineHeight: 1.5 }}>
        {frontier.length === 1
          ? t("{o} is both the cheapest and the lowest in carbon, so there is no trade-off to make. The line appears when one option is cheaper but another has less carbon.", { o: names(frontier[0]!) })
          : t("Moving along the line from left to right buys less carbon for more money.")}
        {" "}{shortlisted.some((p) => !p.front) && t("A shortlisted ring can sit above the line: it may cost or emit a little more but use clearly less energy, which the line (cost and carbon only) does not show.")}
      </div>

      {/* Pinned option - a stationary card, unlike the hover tooltip. */}
      {pinned && (
        <div style={{ marginTop: 10, padding: "11px 14px", background: "rgba(139,110,173,0.07)", border: "1px solid rgba(139,110,173,0.35)", display: "flex", gap: 12, alignItems: "flex-start" }}>
          <div style={{ flex: 1, fontSize: 12.5, lineHeight: 1.6 }}>
            <div style={{ fontWeight: 700, color: OPT_COLOR, marginBottom: 2 }}>{names(pinned)}</div>
            <div>{t("Cost over {n} years", { n: STUDY_PERIOD_YR })}: <b>{fmt(pinned.x, 1)} MSEK</b>
              <span style={{ color: "var(--muted)" }}> · {t("energy at half price {a} · at double {b} MSEK", { a: fmt(pinned.lo, 1), b: fmt(pinned.hi, 1) })}</span></div>
            <div>{t("Life-cycle carbon")}: <b>{fmt(pinned.y)} t CO₂e</b>
              <span style={{ color: "var(--muted)" }}> · {t("materials {a} t + energy {b} t", { a: fmt(pinned.r.embodiedT), b: fmt(pinned.r.operationalT ?? 0) })}</span></div>
            <div>{t("Energy use")}: <b>{fmt(pinned.c)} kWh/m²·yr</b></div>
            {pinned.r.maxRegret != null && <div>{t("Worst miss vs best")}: <b>{pinned.r.maxRegret < 1 ? t("0 - never behind") : `${fmt(pinned.r.maxRegret / 1e6, 1)} MSEK`}</b></div>}
            <div style={{ color: "var(--muted)" }}>{pinned.r.pareto ? t("Shortlisted: no other option is at least as good on cost, carbon and energy at once.")
              : pinned.front ? t("On the line: no option is both cheaper and lower in carbon.") : t("Another option is at least as cheap and lower in carbon.")}</div>
          </div>
          <button onClick={() => setPinnedId(null)} style={{ background: "transparent", border: 0, cursor: "pointer", color: "var(--muted)", fontSize: 16, lineHeight: 1 }} title={t("Clear selection")}>×</button>
        </div>
      )}
    </div>
  );
}
