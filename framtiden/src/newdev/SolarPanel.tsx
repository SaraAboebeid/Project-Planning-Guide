/* Solar panels, building by building (Framtiden Step 2, 2026-12-03). Pick a building, choose
   which roof slopes to use and how much of them to cover (up to 80 %, room for maintenance
   walkways), see what the panels make over the year and month by month (PVGIS, for each
   slope's own tilt and direction). For an option heated by a heat pump, the panels are set
   against the heat pump's electricity from the simulation - how much of it they cover.
   Saved with the project; the same for every option. */
import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { ASSUMPTIONS } from "@planner/config/optimizationAssumptions";
import type { NewDevBuilding, NewDevPlacement, NewDevSimResult, NewDevVariant } from "@planner/utils/newDevCalc";
import { heatingIdOf } from "@planner/utils/newDevCalc";
import { HVAC_SYSTEMS } from "@planner/config/hvacSystems";
import { fmt } from "./shared";
import { MAX_COVER_PCT, MODULE, facing, placed, roofSlopes, slopeCover, slopeTilt, type BuildingPv, type RoofSlope } from "./pvLayout";

interface Yield { monthly: number[]; annual: number }
const yieldCache = new Map<string, Promise<Yield>>();
function slopeYield(lat: number, lon: number, s: RoofSlope, tilt: number): Promise<Yield> {
  const key = `${lat.toFixed(3)}|${lon.toFixed(3)}|${Math.round(tilt)}|${Math.round(s.compassDeg)}`;
  if (!yieldCache.has(key)) {
    yieldCache.set(key, fetch(`/api/newdev/pv-yield?lat=${lat}&lon=${lon}&tilt=${Math.round(tilt)}&compass=${Math.round(s.compassDeg)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`);
        const d = await r.json();
        return { monthly: d.monthly_kwh_per_kwp as number[], annual: d.annual_kwh_per_kwp as number };
      })
      .catch((e) => { yieldCache.delete(key); throw e; }));
  }
  return yieldCache.get(key)!;
}

/** Solar panel cost per kWp excl. VAT (the planner's PV assumptions, Energimyndigheten / IEA PVPS
 *  survey 2024): 10-100 kWp on apartment buildings, and above 100 kWp. */
const pvAssumption = (k: string) => ASSUMPTIONS.SE.find((a) => a.key === k);
export const PV_COST_SEK_KWP = { small: pvAssumption("pv_capex_10_100")?.value ?? 12100, large: pvAssumption("pv_capex_100_250")?.value ?? 9400 };
export const PV_COST_SOURCE = pvAssumption("pv_capex_10_100")?.source ?? "";
export const pvCostSek = (kwp: number) => kwp * (kwp > 100 ? PV_COST_SEK_KWP.large : PV_COST_SEK_KWP.small);

/** Each building's panels and what they make in a year (PVGIS per slope), for the tables in
 *  Steps 2 and 4. Null kWh while the yields load or when they can't be had. */
export function usePvProduction(buildings: NewDevBuilding[], placements?: Record<string, NewDevPlacement>) {
  const jobs = useMemo(() => buildings.flatMap((b) => {
    if (!b.pv || !b.model?.roof?.ridge) return [];
    const pl = b.model.source ? placements?.[b.model.source] : undefined;
    const lat = pl?.lat ?? 57.72, lon = pl?.lon ?? 11.9;
    return roofSlopes(b, pl?.rotation ?? 0).map((sl) => {
      const n = placed(sl, slopeCover(b.pv, sl)).length;
      return { bid: b.id, sl, tilt: slopeTilt(b.pv, sl), lat, lon, kwp: n * MODULE.kwp };
    }).filter((j) => j.kwp > 0);
  }), [buildings, placements]);
  const [y, setY] = useState<Record<string, number | "error">>({});
  const keyOf = (j: (typeof jobs)[number]) => `${j.lat.toFixed(3)}|${j.lon.toFixed(3)}|${Math.round(j.tilt)}|${Math.round(j.sl.compassDeg)}`;
  useEffect(() => {
    let alive = true;
    for (const j of jobs) {
      slopeYield(j.lat, j.lon, j.sl, j.tilt).then((r) => { if (alive) setY((m) => ({ ...m, [keyOf(j)]: r.annual })); })
        .catch(() => { if (alive) setY((m) => ({ ...m, [keyOf(j)]: "error" })); });
    }
    return () => { alive = false; };
  }, [jobs]);   // eslint-disable-line react-hooks/exhaustive-deps
  const out: Record<string, { kwp: number; kwh: number | null }> = {};
  for (const b of buildings) out[b.id] = { kwp: 0, kwh: 0 };
  for (const j of jobs) {
    const o = out[j.bid]!, a = y[keyOf(j)];
    o.kwp += j.kwp;
    o.kwh = o.kwh == null || a == null || a === "error" ? null : o.kwh + a * j.kwp;
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const PV_COLOR = "#eda100", HP_COLOR = "#2a78d6";

export default function SolarPanel({ buildings, placements, variant, sims, onChange }: {
  buildings: NewDevBuilding[]; placements?: Record<string, NewDevPlacement>;
  /** The option shown in the 3D view: its heating system decides whether there is a heat pump. */
  variant: NewDevVariant; sims: NewDevSimResult[];
  onChange: (buildingId: string, pv: BuildingPv) => void;
}) {
  const t = useT();
  const list = useMemo(() => buildings.filter((b) => b.model?.roof?.ridge)
    .sort((x, y) => x.name.localeCompare(y.name, "sv", { numeric: true })), [buildings]);
  const [bid, setBid] = useState<string | null>(null);
  const b = list.find((x) => x.id === bid) ?? list[0];
  const pl = b?.model?.source ? placements?.[b.model.source] : undefined;
  const lat = pl?.lat ?? 57.72, lon = pl?.lon ?? 11.9;
  const slopes = useMemo(() => (b ? roofSlopes(b, pl?.rotation ?? 0) : []), [b, pl?.rotation]);
  const pv: BuildingPv = b?.pv ?? {};

  const [yields, setYields] = useState<Record<string, Yield | "error">>({});
  useEffect(() => {
    let alive = true;
    for (const s of slopes) {
      const tilt = slopeTilt(b!.pv, s);
      const k = `${b!.id}|${s.key}|${tilt}`;
      slopeYield(lat, lon, s, tilt).then((y) => { if (alive) setYields((m) => ({ ...m, [k]: y })); })
        .catch(() => { if (alive) setYields((m) => ({ ...m, [k]: "error" })); });
    }
    return () => { alive = false; };
  }, [slopes, lat, lon, b]);   // b changes with its tilt settings

  if (!b) return <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{t("Solar panels need a design model with a roof (like the Jättesten pilot).")}</div>;

  const per = slopes.map((s) => {
    const cover = slopeCover(pv, s);
    const n = placed(s, cover).length;
    const y = yields[`${b.id}|${s.key}|${slopeTilt(pv, s)}`];
    return { s, cover, n, kwp: n * MODULE.kwp, y: y && y !== "error" ? y : null, failed: y === "error" };
  });
  const modules = per.reduce((a, x) => a + x.n, 0), kwp = modules * MODULE.kwp;
  const loading = per.some((x) => x.n > 0 && !x.y && !x.failed);
  const monthly = MONTHS.map((_, m) => per.reduce((a, x) => a + (x.y ? x.y.monthly[m]! * x.kwp : 0), 0));
  const annual = monthly.reduce((a, x) => a + x, 0);
  // Each slope's own share; a building saved with one share for all starts from what it showed.
  const setCover = (key: RoofSlope["key"], v: number) => {
    const cover = Object.fromEntries(slopes.map((s) => [s.key, s.key === key ? v : slopeCover(pv, s)]));
    onChange(b.id, { ...pv, cover });
  };
  const setTilt = (key: RoofSlope["key"], v: number) => {
    if (!Number.isFinite(v)) return;
    onChange(b.id, { ...pv, cover: Object.fromEntries(slopes.map((s) => [s.key, slopeCover(pv, s)])), tilt: { ...pv.tilt, [key]: Math.max(0, Math.min(90, Math.round(v))) } });
  };
  // "No panels": every slope at 0 %. Turning panels back on starts the slopes that face
  // east, south or west at 50 % (north-facing ones stay empty).
  const none = per.every((x) => x.cover === 0);
  const setNone = (on: boolean) => onChange(b.id, { ...pv, cover: Object.fromEntries(slopes.map((s) =>
    [s.key, on ? 0 : Math.cos(((s.compassDeg - 180) * Math.PI) / 180) > -0.2 ? 50 : 0])) });
  const kwpOf = (x: NewDevBuilding) => (x.pv ? roofSlopes(x, (x.model?.source ? placements?.[x.model.source]?.rotation : 0) ?? 0)
    .reduce((a, s) => a + placed(s, slopeCover(x.pv, s)).length * MODULE.kwp, 0) : 0);

  // The heat pump's electricity in the option shown, from the simulation: (heating + hot water) ÷ SPF.
  const sys = HVAC_SYSTEMS.find((x) => x.id === heatingIdOf(variant)) ?? HVAC_SYSTEMS[0]!;
  const isHp = sys.carrier === "electricity" && /heat pump|värmepump|hp/i.test(`${sys.id} ${sys.name}`);
  const sim = sims.find((r) => r.building_id === b.id && r.variant_id === variant.id);
  const hpMonthly = isHp && sim?.heating_kwh != null
    ? MONTHS.map((_, m) => ((sim.monthly_heating_kwh?.[m] ?? (sim.heating_kwh! / 12)) + ((sim.dhw_kwh ?? 0) * DAYS[m]!) / 365) / sys.spf.base)
    : null;
  const hpAnnual = hpMonthly ? hpMonthly.reduce((a, x) => a + x, 0) : null;
  const winter = hpMonthly ? [11, 0, 1].reduce((a, m) => a + monthly[m]!, 0) / Math.max(1, [11, 0, 1].reduce((a, m) => a + hpMonthly[m]!, 0)) : null;
  const surplus = hpMonthly ? MONTHS.filter((_, m) => monthly[m]! > hpMonthly[m]!) : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* Building by building */}
      <div style={{ display: "flex" }}>
        {list.map((x, i) => {
          const on = x.id === b.id, k = kwpOf(x);
          return (
            <button key={x.id} onClick={() => setBid(x.id)}
              style={{ flex: 1, padding: "6px 8px", fontSize: 12.5, fontWeight: 600, cursor: "pointer", marginLeft: i ? -1 : 0,
                border: "1px solid var(--line-strong)", background: on ? "var(--accent)" : "#fff", color: on ? "#fff" : "var(--ink-2)" }}>
              {x.name}{k > 0 ? ` · ${fmt(k, 0)} kWp` : ""}
            </button>
          );
        })}
      </div>

      {/* No panels on this building at all, or the share of each slope */}
      <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
        <input type="checkbox" checked={none} onChange={(e) => setNone(e.target.checked)} style={{ accentColor: "#1f5c4b" }} />
        {t("No solar panels on {b}", { b: b.name })}
      </label>
      {!none && <div>
        <div style={{ fontSize: 11.5, color: "var(--muted)", marginBottom: 4 }}>{t("Roof slopes")}</div>
        {per.map(({ s, cover, n, y, failed }) => (
          <div key={s.key} style={{ fontSize: 12.5, padding: "7px 0", borderTop: "1px solid var(--line)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>
                <b>{t("Faces {d}", { d: t(facing(s.compassDeg)) })}</b> <span style={{ color: "var(--muted)" }}>({Math.round(s.compassDeg)}°)</span>
                <span style={{ marginLeft: 8, color: "var(--muted)" }}>{t("panel tilt")}{" "}
                  <input type="number" min={0} max={90} step={1} value={slopeTilt(pv, s)} onChange={(e) => setTilt(s.key, Number(e.target.value))}
                    title={t("Roof pitch {a}° - panels flush with the roof. Change it for panels on frames.", { a: Math.round(s.tiltDeg) })}
                    style={{ width: 46, padding: "1px 4px", fontSize: 12, border: "1px solid var(--line-strong)", fontVariantNumeric: "tabular-nums" }} />°
                </span>
              </span>
              <span style={{ whiteSpace: "nowrap" }}>
                <input type="number" min={0} max={MAX_COVER_PCT} step={1} value={cover}
                  onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) setCover(s.key, Math.max(0, Math.min(MAX_COVER_PCT, Math.round(v)))); }}
                  aria-label={t("Share of this slope covered, %")} title={t("0-80 %")}
                  style={{ width: 50, padding: "1px 4px", fontSize: 12, fontWeight: 700, border: "1px solid var(--line-strong)", fontVariantNumeric: "tabular-nums", textAlign: "right" }} /> %
              </span>
            </div>
            <div style={{ color: "var(--muted)", fontSize: 11.5 }}>
              {fmt(s.areaM2)} m² · {y ? t("{k} kWh per kWp a year", { k: fmt(y.annual) }) : failed ? t("yield not available") : t("loading the yield…")}
              {n > 0 && ` · ${t("{n} panels", { n })}`}
            </div>
            <input type="range" min={0} max={MAX_COVER_PCT} step={5} value={cover} onChange={(e) => setCover(s.key, Number(e.target.value))}
              style={{ width: "100%", accentColor: "#1f5c4b" }} aria-label={t("Share of this slope covered")} />
          </div>
        ))}
        <div style={{ fontSize: 11, color: "var(--muted)" }}>{t("Share of each slope covered: 80 % at most - room for maintenance walkways.")}</div>
      </div>}

      {/* What it makes */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 }}>
        <Stat label={t("Panels")} value={fmt(modules)} unit={t("× {w} W", { w: Math.round(MODULE.kwp * 1000) })} />
        <Stat label={t("Peak power")} value={fmt(kwp, 1)} unit="kWp" />
        <Stat label={t("A year")} value={loading ? "…" : fmt(annual)} unit="kWh" />
      </div>
      {annual > 0 || hpMonthly ? <MonthChart pv={monthly} hp={hpMonthly} />
        : <div style={{ fontSize: 12, color: "var(--muted)", padding: "18px 0", textAlign: "center", border: "1px dashed var(--line)" }}>
            {t("Move the slider to put panels on the roof - the year's production by month shows here.")}</div>}

      {/* Against the heat pump */}
      <div style={{ fontSize: 12.5, lineHeight: 1.5, background: "rgba(31,92,75,0.06)", padding: "8px 10px" }}>
        {!isHp && t("{o} heats with {h}, so there is no heat pump electricity to compare. Pick an option with a heat pump above to see how much of it the panels would cover.", { o: variant.name, h: t(sys.shortName) })}
        {isHp && !hpMonthly && t("Waiting for the simulation of {o}…", { o: variant.name })}
        {isHp && hpMonthly && loading && t("Updating the yield…")}
        {isHp && hpMonthly && hpAnnual != null && !loading && (
          <>
            {t("{o}: the heat pump uses about {e} kWh of electricity a year in {b}.", { o: variant.name, e: fmt(hpAnnual), b: b.name })}{" "}
            {annual > 0 ? <>
              <b>{t("The panels make {p} % of that over the year", { p: fmt((100 * annual) / Math.max(1, hpAnnual)) })}</b>
              {surplus.length > 0 && <> - {t("more than it needs in {m}", { m: surplus.map((m) => t(m)).join(", ") })}</>}
              {winter != null && <>, {t("but only {w} % in December-February, when it needs the most", { w: fmt(100 * winter) })}</>}.
            </> : t("Add panels to compare.")}
          </>
        )}
      </div>

      {loading && <Loader2 size={14} className="animate-spin" />}
      <div style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.45 }}>
        {t("Yield from PVGIS (EU Joint Research Centre) for each slope's tilt and direction, 14 % system losses; modules about 1.0 × 1.7 m, 420 W. Shading from the neighbours is not included. The same panels for every option.")}
      </div>
    </div>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <div style={{ border: "1px solid var(--line)", padding: "4px 7px", minWidth: 0 }}>
      <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{label}</div>
      <div style={{ fontSize: 14, fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{value}
        <span style={{ fontSize: 10, fontWeight: 400, color: "var(--muted)", marginLeft: 3 }}>{unit}</span></div>
    </div>
  );
}

/** Production per month (bars) and, with a heat pump, its electricity (line) - one kWh axis. */
function MonthChart({ pv, hp }: { pv: number[]; hp: number[] | null }) {
  const t = useT();
  const [hover, setHover] = useState<number | null>(null);
  const W = 360, H = 150, l = 40, r = 6, top = 8, bot = 20;
  const max = Math.max(1, ...pv, ...(hp ?? []));
  const step = Math.pow(10, Math.floor(Math.log10(max))), nice = Math.ceil(max / step) * step;
  const x = (m: number) => l + ((W - l - r) * (m + 0.5)) / 12, bw = ((W - l - r) / 12) * 0.62;
  const y = (v: number) => top + (H - top - bot) * (1 - v / nice);
  return (
    <div style={{ position: "relative" }}>
      <div style={{ display: "flex", gap: 12, fontSize: 11.5, color: "var(--ink-2)", marginBottom: 2 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><span style={{ width: 10, height: 10, background: PV_COLOR }} />{t("Solar panels, kWh")}</span>
        {hp && <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><span style={{ width: 14, height: 2, background: HP_COLOR }} />{t("Heat pump electricity, kWh")}</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={l} x2={W - r} y1={y(nice * f)} y2={y(nice * f)} stroke="#e7e4dc" />
            <text x={l - 4} y={y(nice * f) + 3} fontSize="9" textAnchor="end" fill="#898781">{fmt(nice * f)}</text>
          </g>
        ))}
        {pv.map((v, m) => (
          <g key={m} onMouseEnter={() => setHover(m)}>
            <rect x={x(m) - ((W - l - r) / 12) / 2} y={top} width={(W - l - r) / 12} height={H - top - bot} fill="transparent" />
            <rect x={x(m) - bw / 2} y={y(v)} width={bw} height={Math.max(0, y(0) - y(v))} fill={PV_COLOR} rx={2} />
            <text x={x(m)} y={H - 6} fontSize="9" textAnchor="middle" fill="#898781">{t(MONTHS[m]!).slice(0, 1)}</text>
          </g>
        ))}
        {hp && <polyline points={hp.map((v, m) => `${x(m)},${y(v)}`).join(" ")} fill="none" stroke={HP_COLOR} strokeWidth={2} />}
        {hp && hp.map((v, m) => <circle key={m} cx={x(m)} cy={y(v)} r={3} fill={HP_COLOR} stroke="#fff" strokeWidth={1.5} />)}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={top} y2={H - bot} stroke="#b9b5ab" strokeDasharray="2 2" />}
      </svg>
      {hover != null && (
        <div style={{ position: "absolute", top: 18, left: `${(x(hover) / W) * 100}%`, transform: "translateX(-50%)", background: "rgba(22,33,31,0.9)", color: "#fff",
          fontSize: 11.5, padding: "3px 7px", whiteSpace: "nowrap", pointerEvents: "none" }}>
          {t(MONTHS[hover]!)}: {fmt(pv[hover]!)} kWh{hp ? ` · ${t("heat pump")} ${fmt(hp[hover]!)} kWh` : ""}
        </div>
      )}
    </div>
  );
}

