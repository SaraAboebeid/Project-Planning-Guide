/* Framtiden AB → Climate goal: hourly heat demand of the chosen buildings, today against after the
   renovation - the main renovation planner's peak-shaving chart (frontend PeakDemandPanel), for a
   portfolio (2026-12-08).

   The portfolio has no hourly simulation per building, so each hour is built from the weather
   file: a building's space heating at hour h = its peak × (Tb − T_out(h)) ÷ (Tb − T_coldest),
   never below 0, with Tb = 17 °C (heating limit of an older apartment block); hot water evenly
   over the year. The peaks are each building's EPSM RC peak (today) and the peak after the
   renovation (climate.ts: × heat-loss coefficient after ÷ before), in the chosen weather.
   All buildings are added up hour by hour (they share one weather, so they peak together).

   Colours validated (dataviz validate_palette.js, light surface): after #3b6aa8 / shaved #d97706
   pass every check incl. colour-blind separation; today is a dark line (shape, not colour). */
import { useMemo, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useT } from "@planner/i18n";

const TODAY = "#1f2733", AFTER = "#3b6aa8", SHAVED = "#d97706";
const TB = 17;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface CurveBuilding { peakBefore: number; peakAfter: number; dhwKwh: number }

export default function HeatCurve({ buildings, tOut, optionName, weatherName, n0 }: {
  buildings: CurveBuilding[]; tOut: number[]; optionName: string; weatherName: string; n0: (v: number | null | undefined) => string;
}) {
  const t = useT();
  const [range, setRange] = useState<"peak" | "year">("peak");
  const when = (hour: number, withTime = true) => {
    let day = Math.floor(hour / 24);
    for (let m = 0; m < 12; m++) {
      if (day < MONTH_DAYS[m]) return `${day + 1} ${t(MONTHS[m])}${withTime ? ` ${String(hour % 24).padStart(2, "0")}:00` : ""}`;
      day -= MONTH_DAYS[m];
    }
    return "";
  };

  const { before, after, coldest } = useMemo(() => {
    const pB = buildings.reduce((s, b) => s + b.peakBefore, 0), pA = buildings.reduce((s, b) => s + b.peakAfter, 0);
    const dhw = buildings.reduce((s, b) => s + b.dhwKwh, 0) / 8760;
    const tMin = Math.min(...tOut), span = Math.max(1, TB - tMin);
    const f = tOut.map((x) => Math.max(0, TB - x) / span);
    return { before: f.map((v) => pB * v + dhw), after: f.map((v) => pA * v + dhw), coldest: tOut.indexOf(tMin) };
  }, [buildings, tOut]);

  const rows = useMemo(() => {
    if (range === "peak") {
      const from = Math.max(0, Math.min(before.length - 14 * 24, coldest - 7 * 24));
      return Array.from({ length: 14 * 24 }, (_, k) => {
        const h = from + k, b = before[h], a = Math.min(after[h], b);
        return { label: when(h), day: when(h, false), base: b, pkg: a, shaved: b - a };
      });
    }
    return Array.from({ length: 365 }, (_, d) => {
      const b = Math.max(...before.slice(d * 24, d * 24 + 24)), a = Math.min(Math.max(...after.slice(d * 24, d * 24 + 24)), b);
      return { label: when(d * 24, false), day: when(d * 24, false), base: b, pkg: a, shaved: b - a };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [before, after, coldest, range, t]);

  if (!buildings.length || !tOut.length) return null;
  const peakB = Math.max(...before), peakA = Math.max(...after);
  const cut = peakB > 0 ? Math.round((1 - peakA / peakB) * 100) : 0;
  const unit = peakB >= 10000 ? "MW" : "kW", k = unit === "MW" ? 1000 : 1;
  const v = (x: number) => (unit === "MW" ? (x / k).toLocaleString(undefined, { maximumFractionDigits: 1 }) : n0(x));

  return (
    <div className="ft-card ft-pf-panel">
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <h2 className="ft-h2">{t("Peak heating demand: {o}", { o: optionName })}</h2>
        <span style={{ marginLeft: "auto", display: "inline-flex", gap: 4 }}>
          {([["peak", "Coldest two weeks"], ["year", "Whole year"]] as const).map(([key, l]) => (
            <button key={key} className={`ft-pf-chip${range === key ? " on" : ""}`} onClick={() => setRange(key)}>{t(l)}</button>
          ))}
        </span>
      </div>
      <p className="ft-pf-lead">
        {t("The highest hour drops from {a} to {b} {u}", { a: v(peakB), b: v(peakA), u: unit })} <b className="ft-pf-pos">(−{cut} %)</b>
        {" · "}{t("{n} buildings added up hour by hour, {w}.", { n: n0(buildings.length), w: weatherName.toLowerCase() })}{" "}
        {t("District-heating power charges and the size of the connection follow the peak, not the yearly total.")}
      </p>
      <div style={{ width: "100%", height: 320 }}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 18, right: 16, bottom: 4, left: 8 }}>
            <CartesianGrid stroke="#e6e8ec" vertical={false} />
            <XAxis dataKey="label" interval={range === "peak" ? 47 : 29} tick={{ fill: "#6b7280", fontSize: 11 }} tickFormatter={(x: string) => x.replace(/ \d\d:00$/, "")} />
            <YAxis tick={{ fill: "#6b7280", fontSize: 11 }} width={58} tickFormatter={(x: number) => v(x)}
              label={{ value: range === "peak" ? t("Heat demand, {u}", { u: unit }) : t("Highest hour of the day, {u}", { u: unit }), angle: -90, position: "insideLeft", fill: "#4b5563", fontSize: 11.5, style: { textAnchor: "middle" } }} />
            <Tooltip content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const d = payload[0].payload as (typeof rows)[number];
              return (
                <div className="ft-pf-tip" style={{ position: "static" }}>
                  <b>{d.label}</b>
                  <div>{t("Today")}: <b>{v(d.base)} {unit}</b></div>
                  <div>{t("After renovation")}: <b>{v(d.pkg)} {unit}</b></div>
                  <div style={{ color: SHAVED }}>{t("Shaved off")}: <b>{v(d.shaved)} {unit}</b></div>
                </div>
              );
            }} />
            <Area type="monotone" dataKey="pkg" stackId="d" stroke="none" fill={AFTER} fillOpacity={0.5} isAnimationActive={false} />
            <Area type="monotone" dataKey="shaved" stackId="d" stroke="none" fill={SHAVED} fillOpacity={0.6} isAnimationActive={false} />
            <Line type="monotone" dataKey="base" stroke={TODAY} strokeWidth={1.6} dot={false} isAnimationActive={false} />
            <ReferenceLine y={peakB} stroke={TODAY} strokeDasharray="5 4" label={{ value: t("today's peak {v}", { v: `${v(peakB)} ${unit}` }), position: "insideTopRight", fill: "#374151", fontSize: 11 }} />
            <ReferenceLine y={peakA} stroke={AFTER} strokeDasharray="5 4" label={{ value: t("after renovation {v}", { v: `${v(peakA)} ${unit}` }), position: "insideBottomLeft", fill: "#374151", fontSize: 11 }} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className="ft-pf-legend">
        <span><i style={{ background: TODAY, height: 2 }} />{t("Today (no renovation)")}</span>
        <span><i style={{ background: AFTER, opacity: 0.6 }} />{t("After renovation")}</span>
        <span><i style={{ background: SHAVED, opacity: 0.7 }} />{t("Shaved off by the renovation")}</span>
      </div>
      <p className="ft-pf-note">
        {t("Heat = space heating + hot water. Each hour follows the weather file's outdoor temperature: space heating rises in a straight line from 17 °C down to the coldest hour, where it reaches each building's peak from its EPSM RC model; hot water is spread evenly. An hourly average in one weather year - use it to compare, not to size the connection. The peak per building is in the table below.")}
      </p>
    </div>
  );
}
