/* Date + hour picker for the sun (2026-12-03): shared by the 3D view (Step 2) and the
   daylight plans (Step 3), so both show the same moment. */
import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { useT } from "@planner/i18n";
import { clock, compassWord, daysIn, monthName, sunAt, dayOfYear, sunOfMoment, type SunMoment } from "./sun";
import { inputStyle } from "./shared";

const PRESETS: { label: string; m: SunMoment }[] = [
  { label: "21 Mar", m: { month: 3, day: 21, hour: 12 } },
  { label: "21 Jun", m: { month: 6, day: 21, hour: 12 } },
  { label: "21 Sep", m: { month: 9, day: 21, hour: 12 } },
  { label: "21 Dec", m: { month: 12, day: 21, hour: 12 } },
];
const pad = (n: number) => String(n).padStart(2, "0");

export default function SunControls({ moment, onChange, lat, lon, extra, fine = false, hideHour = false }: {
  moment: SunMoment; onChange: (m: SunMoment) => void; lat: number; lon: number;
  /** Quarter-hour steps and a smooth play - for watching the sun move. */
  fine?: boolean;
  /** Only the date (a whole-day result). */
  hideHour?: boolean;
  /** Shown after the sun's position (e.g. that hour's weather). */
  extra?: React.ReactNode;
}) {
  const t = useT();
  const [playing, setPlaying] = useState(false);
  const ref = useRef(moment); ref.current = moment;
  // Play: step through the daylight hours (a quarter or a whole hour at a time), from sunrise
  // to sunset and round again.
  const step = fine ? 0.25 : 1;
  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      const m = ref.current;
      let h = m.hour + step;
      const up = (x: number) => sunAt(lat, lon, dayOfYear(m), x + (fine ? 0 : 0.5)).altitudeDeg > 0;
      if (h >= 24 || !up(h)) { h = 0; while (h < 24 && !up(h)) h += step; }
      onChange({ ...m, hour: h >= 24 ? 12 : h });
    }, fine ? 350 : 900);
    return () => window.clearInterval(id);
  }, [playing, onChange, step, fine, lat, lon]);
  const sun = fine ? sunAt(lat, lon, dayOfYear(moment), moment.hour) : sunOfMoment(lat, lon, moment);
  const up = sun.altitudeDeg > 0;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, fontSize: 12.5 }}>
      <select value={moment.month} onChange={(e) => { const month = Number(e.target.value); onChange({ ...moment, month, day: Math.min(moment.day, daysIn(month)) }); }}
        style={{ ...inputStyle, padding: "4px 6px", width: 80 }} aria-label={t("Month")}>
        {Array.from({ length: 12 }, (_, i) => <option key={i} value={i + 1}>{t(monthName(i + 1))}</option>)}
      </select>
      <select value={moment.day} onChange={(e) => onChange({ ...moment, day: Number(e.target.value) })}
        style={{ ...inputStyle, padding: "4px 6px", width: 62 }} aria-label={t("Day")}>
        {Array.from({ length: daysIn(moment.month) }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
      </select>
      <div style={{ display: "flex" }}>
        {PRESETS.map((p, i) => {
          const on = p.m.month === moment.month && p.m.day === moment.day;
          return (
            <button key={p.label} onClick={() => onChange({ ...p.m, hour: moment.hour })}
              style={{ padding: "4px 8px", fontSize: 12, cursor: "pointer", marginLeft: i ? -1 : 0, border: "1px solid var(--line-strong)",
                background: on ? "var(--accent)" : "#fff", color: on ? "#fff" : "var(--ink-2)" }}>{t(p.label)}</button>
          );
        })}
      </div>
      {!hideHour && <>
        <button className="ft-btn" onClick={() => setPlaying((x) => !x)} style={{ padding: "4px 8px" }}
          title={playing ? t("Stop") : t("Play the day")}>{playing ? <Pause size={13} /> : <Play size={13} />}</button>
        <input type="range" min={0} max={fine ? 23.75 : 23} step={step} value={fine ? moment.hour : Math.floor(moment.hour)}
          onChange={(e) => onChange({ ...moment, hour: Number(e.target.value) })}
          style={{ width: 200, accentColor: "#1f5c4b" }} aria-label={t("Time")} />
        <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, minWidth: 92 }}>
          {fine ? clock(moment.hour) : `${pad(Math.floor(moment.hour))}:00–${pad((Math.floor(moment.hour) + 1) % 24)}:00`}</span>
      </>}
      <span style={{ color: "var(--muted)" }}>
        {hideHour ? null : up ? t("Sun {a}° high in the {d}", { a: Math.round(sun.altitudeDeg), d: t(compassWord(sun.azimuthDeg)) }) : t("The sun is down")}
        {extra}
      </span>
    </div>
  );
}
