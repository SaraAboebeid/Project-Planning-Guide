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

/** Cost (x) against life-cycle carbon (y); dot size = energy use. The best trade-offs on cost
 *  and carbon form a staircase (the Pareto front); everything above-right of it is worse on both.
 *  Options with the same figures share one dot. A ring = best trade-off on all three
 *  (cost, carbon and energy). */
export function ParetoPlot({ rows }: { rows: OptionFigures[] }) {
  const t = useT();
  const [hover, setHover] = useState<Pt | null>(null);
  const valid = rows.filter((r) => r.lcc && r.lifeCycleT != null && r.energyKwhM2 != null);
  if (valid.length < 2) return <div style={{ fontSize: 12.5, color: "var(--muted)", padding: "30px 0", textAlign: "center" }}>{t("Run Step 3's energy simulation to compare the options on cost, carbon and energy.")}</div>;
  // Same figures (copies of an option) -> one dot.
  const groups = new Map<string, OptionFigures[]>();
  for (const r of valid) {
    const k = `${Math.round(r.lcc![1]! / 5e4)}|${Math.round(r.lifeCycleT! / 2)}|${Math.round(r.energyKwhM2!)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const pts: Pt[] = [...groups.values()].map((rs) => ({ rs, r: rs[0]!, cost: rs[0]!.lcc![1]! / 1e6, lo: rs[0]!.lcc![0]! / 1e6, hi: rs[0]!.lcc![2]! / 1e6, co2: rs[0]!.lifeCycleT!, e: rs[0]!.energyKwhM2!, front: false }));
  for (const p of pts) p.front = !pts.some((q) => q !== p && q.cost <= p.cost && q.co2 <= p.co2 && (q.cost < p.cost || q.co2 < p.co2));
  const front = pts.filter((p) => p.front).sort((a, b) => a.cost - b.cost);

  const W = 760, H = 380, l = 70, r = 24, top = 16, bot = 52;
  const xs = pts.flatMap((p) => [p.lo, p.hi]), ys = pts.map((p) => p.co2);
  const nice = (lo: number, hi: number) => { const pad = (hi - lo) * 0.12 || hi * 0.1 || 1; return [Math.max(0, lo - pad), hi + pad]; };
  const [x0, x1] = nice(Math.min(...xs), Math.max(...xs)), [y0, y1] = nice(Math.min(...ys), Math.max(...ys));
  const X = (v: number) => l + ((v - x0) / (x1 - x0)) * (W - l - r), Y = (v: number) => top + (1 - (v - y0) / (y1 - y0)) * (H - top - bot);
  const es = pts.map((p) => p.e), e0 = Math.min(...es), e1 = Math.max(...es);
  const R = (e: number) => 7 + (e1 > e0 ? ((e - e0) / (e1 - e0)) * 11 : 5);
  const ticks = (a: number, b: number) => { const s = Math.pow(10, Math.floor(Math.log10((b - a) / 4))); const st = [1, 2, 5, 10].map((m) => m * s).find((v) => (b - a) / v <= 6)!; const o = []; for (let v = Math.ceil(a / st) * st; v <= b; v += st) o.push(v); return o; };
  // Staircase: up from the cheapest best option, then step right-and-down through the others.
  const stair: [number, number][] = [[X(front[0]!.cost), top]];
  front.forEach((p, i) => { if (i) stair.push([X(p.cost), Y(front[i - 1]!.co2)]); stair.push([X(p.cost), Y(p.co2)]); });
  stair.push([W - r, Y(front[front.length - 1]!.co2)]);
  const shade = [...stair, [W - r, top] as [number, number]];
  const label = (p: Pt) => p.rs.map(short).join(", ");
  const names = (p: Pt) => p.rs.map((x) => x.s.variant.name).join(" = ");
  return (
    <div style={{ position: "relative", maxWidth: 900 }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: 900, height: "auto", display: "block" }} onMouseLeave={() => setHover(null)}>
        <polygon points={shade.map(([a, b]) => `${a},${b}`).join(" ")} fill="#16211f" fillOpacity={0.045} />
        {ticks(y0, y1).map((v) => <g key={`y${v}`}><line x1={l} x2={W - r} y1={Y(v)} y2={Y(v)} stroke="#ebe8e0" /><text x={l - 6} y={Y(v) + 3} fontSize="10" textAnchor="end" fill="#898781">{fmt(v)}</text></g>)}
        {ticks(x0, x1).map((v) => <g key={`x${v}`}><line x1={X(v)} x2={X(v)} y1={top} y2={H - bot} stroke="#f3f1ea" /><text x={X(v)} y={H - bot + 14} fontSize="10" textAnchor="middle" fill="#898781">{fmt(v, v < 10 ? 1 : 0)}</text></g>)}
        <polyline points={stair.map(([a, b]) => `${a},${b}`).join(" ")} fill="none" stroke="#16211f" strokeWidth={1.4} strokeDasharray="5 3" />
        <text x={W - r - 6} y={top + 14} fontSize="10.5" textAnchor="end" fill="#6b6860">{t("shaded: worse on both cost and carbon")}</text>
        <text x={(l + W - r) / 2} y={H - 10} fontSize="11" textAnchor="middle" fill="#55524b">{t("Cost over {n} years, MSEK (line: energy at half - double today's price)", { n: STUDY_PERIOD_YR })}</text>
        <text x={14} y={(top + H - bot) / 2} fontSize="11" textAnchor="middle" fill="#55524b" transform={`rotate(-90 14 ${(top + H - bot) / 2})`}>{t("Life-cycle carbon, t CO₂e")}</text>
        {pts.map((p) => (
          <g key={p.r.s.variant.id} onMouseEnter={() => setHover(p)} style={{ cursor: "default" }} opacity={p.front ? 1 : 0.6}>
            <line x1={X(p.lo)} x2={X(p.hi)} y1={Y(p.co2)} y2={Y(p.co2)} stroke={p.r.s.variant.color} strokeWidth={2} strokeOpacity={0.55} />
            <circle cx={X(p.cost)} cy={Y(p.co2)} r={R(p.e)} fill={p.r.s.variant.color} fillOpacity={0.88}
              stroke={p.r.pareto ? "#16211f" : "#ffffff"} strokeWidth={p.r.pareto ? 2.2 : 1.5} />
            <text x={X(p.cost) + R(p.e) + 4} y={Y(p.co2) - R(p.e) + 2} fontSize="11" fill="#16211f" stroke="#fff" strokeWidth={3} paintOrder="stroke">{label(p)}</text>
          </g>
        ))}
      </svg>
      {hover && (
        <div style={{ position: "absolute", top: 8, left: 80, background: "rgba(22,33,31,0.92)", color: "#fff", fontSize: 11.5, padding: "6px 9px", lineHeight: 1.5, pointerEvents: "none", maxWidth: 420 }}>
          <b>{names(hover)}</b>{hover.rs.length > 1 && <> · {t("same figures")}</>}<br />
          {t("Cost")}: {fmt(hover.cost, 1)} MSEK ({t("energy at half price")} {fmt(hover.lo, 1)} · {t("at double")} {fmt(hover.hi, 1)})<br />
          {t("Carbon")}: {fmt(hover.co2)} t CO₂e · {t("Energy")}: {fmt(hover.e)} kWh/m²·yr<br />
          {hover.front ? t("On the best-trade-off line: no option is both cheaper and lower in carbon") : t("Another option is at least as cheap and lower in carbon")}
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 11.5, color: "var(--ink-2)", marginTop: 4 }}>
        {pts.map((p) => <span key={p.r.s.variant.id} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><span style={{ width: 9, height: 9, borderRadius: 99, background: p.r.s.variant.color }} />{names(p)}</span>)}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><svg width="34" height="18"><circle cx="7" cy="9" r="5" fill="#c9c5ba" /><circle cx="24" cy="9" r="8" fill="#c9c5ba" /></svg>{t("dot size: energy use, {a}–{b} kWh/m²·yr", { a: fmt(e0), b: fmt(e1) })}</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><svg width="26" height="12"><line x1="0" y1="6" x2="26" y2="6" stroke="#16211f" strokeWidth="1.4" strokeDasharray="5 3" /></svg>{t("best trade-offs on cost and carbon (Pareto front)")}</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="#fff" stroke="#16211f" strokeWidth="2" /></svg>{t("ring: also best on energy use")}</span>
      </div>
      <div style={{ fontSize: 12, color: "var(--ink-2)", marginTop: 8, lineHeight: 1.5 }}>
        {front.length === 1
          ? t("{o} is both the cheapest and the lowest in carbon, so there is no trade-off to make: the front is a single corner. It becomes a curve when one option is cheaper but another has less carbon.", { o: names(front[0]!) })
          : t("Moving along the line from left to right buys less carbon for more money; options in the shaded area are beaten on both.")}
      </div>
    </div>
  );
}

interface Pt { rs: OptionFigures[]; r: OptionFigures; cost: number; lo: number; hi: number; co2: number; e: number; front: boolean }
