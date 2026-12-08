/* Peak heating demand per building, today and after the renovation option (2026-12-08):
   a dumbbell row per building - hollow grey ring = today, filled magenta dot = after - sorted
   by the cut. Hover a row for the figures; click it to show the building on the map. */
import { useMemo, useState } from "react";
import { useT } from "@planner/i18n";

export interface PeakRow { key: number; label: string; sub: string; before: number; after: number; area: number; onPick: () => void }
type Sort = "cut" | "pct" | "today" | "name";

const BEFORE = "#8a919b", AFTER = "#de0069";

/** 1-2-5 steps for the axis. */
function niceMax(v: number) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1e-9))));
  return ([1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= v) ?? 10 * p);
}

export default function PeakChart({ rows, n0, optionName }: { rows: PeakRow[]; n0: (v: number | null | undefined) => string; optionName: string }) {
  const t = useT();
  const [perM2, setPerM2] = useState(false);
  const [sort, setSort] = useState<Sort>("cut");
  const [hover, setHover] = useState<{ r: PeakRow; x: number; y: number } | null>(null);

  const val = (r: PeakRow, v: number) => (perM2 ? (v * 1000) / r.area : v);
  const list = useMemo(() => {
    const cut = (r: PeakRow) => val(r, r.before) - val(r, r.after);
    const out = [...rows];
    out.sort((a, b) => sort === "cut" ? cut(b) - cut(a)
      : sort === "pct" ? (1 - b.after / b.before) - (1 - a.after / a.before)
      : sort === "today" ? val(b, b.before) - val(a, a.before)
      : a.label.localeCompare(b.label, "sv", { numeric: true }));
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort, perM2]);
  const max = niceMax(Math.max(0, ...rows.map((r) => val(r, r.before))));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const unit = perM2 ? "W/m²" : "kW";
  const totB = rows.reduce((s, r) => s + r.before, 0), totA = rows.reduce((s, r) => s + r.after, 0);

  return (
    <div className="ft-card ft-pf-panel">
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <h2 className="ft-h2">{t("Peak heating demand: {o}", { o: optionName })}</h2>
        <span className="ft-pf-note" style={{ margin: 0 }}>
          {t("{n} buildings: {a} kW today → {b} kW after ({p} %)", { n: rows.length, a: n0(totB), b: n0(totA), p: totB > 0 ? `−${n0((1 - totA / totB) * 100)}` : "0" })}
        </span>
        <div style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center" }}>
          <select className="ft-pf-select" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label={t("Sort")}>
            <option value="cut">{t("Largest cut first")}</option>
            <option value="pct">{t("Largest cut in % first")}</option>
            <option value="today">{t("Highest peak today first")}</option>
            <option value="name">{t("By property")}</option>
          </select>
          <button className={`ft-pf-chip${!perM2 ? " on" : ""}`} onClick={() => setPerM2(false)}>kW</button>
          <button className={`ft-pf-chip${perM2 ? " on" : ""}`} onClick={() => setPerM2(true)}>{t("W per m²")}</button>
        </div>
      </div>
      <p className="ft-pf-note">
        {t("The most heat each building needs at once, on the coldest hour of a normal year - what the district-heating connection and the radiators are sized for, and what district-heating power charges follow. Lower walls, roof and window losses and heat recovery all cut it.")}
      </p>
      <div className="ft-pf-legend" style={{ borderTop: "none", padding: "0 0 6px" }}>
        <span><i className="ft-pf-ring" style={{ borderColor: BEFORE }} />{t("Today")}</span>
        <span><i className="ft-pf-dotb" style={{ background: AFTER }} />{t("After renovation")}</span>
      </div>

      <div className="ft-pf-db-axis">
        <span />
        <div className="ft-pf-db-track">
          {ticks.map((v, i) => <em key={i} style={{ left: `${(v / max) * 100}%` }}>{n0(v)}</em>)}
        </div>
        <span className="num">{t("Cut, {u}", { u: unit })}</span>
      </div>
      <div className="ft-pf-db" onMouseLeave={() => setHover(null)}>
        {list.map((r) => {
          const b = val(r, r.before), a = val(r, r.after);
          const xb = (b / max) * 100, xa = (a / max) * 100;
          return (
            <div key={r.key} className="ft-pf-db-row" onClick={r.onPick}
              onMouseMove={(e) => setHover({ r, x: e.clientX, y: e.clientY })}>
              <span className="lbl" title={r.sub}>{r.label}</span>
              <div className="ft-pf-db-track">
                {ticks.slice(1).map((v, i) => <i key={i} className="grid" style={{ left: `${(v / max) * 100}%` }} />)}
                <i className="bar" style={{ left: `${Math.min(xa, xb)}%`, width: `${Math.abs(xb - xa)}%` }} />
                <i className="ft-pf-ring" style={{ left: `${xb}%`, borderColor: BEFORE }} />
                <i className="ft-pf-dotb" style={{ left: `${xa}%`, background: AFTER }} />
              </div>
              <span className="num">{b - a > 0.05 ? `−${n0(b - a)}` : "0"}</span>
            </div>
          );
        })}
      </div>
      {hover && (
        <div className="ft-pf-tip" style={{ left: hover.x + 14, top: hover.y + 12 }}>
          <div style={{ fontWeight: 600 }}>{hover.r.label}</div>
          <div style={{ color: "var(--muted)" }}>{hover.r.sub}</div>
          <div>{t("Today")}: {n0(hover.r.before)} kW ({n0((hover.r.before * 1000) / hover.r.area)} W/m²)</div>
          <div>{t("After renovation")}: {n0(hover.r.after)} kW ({n0((hover.r.after * 1000) / hover.r.area)} W/m²)</div>
          <div>{t("Cut")}: {n0(hover.r.before - hover.r.after)} kW (−{n0((1 - hover.r.after / hover.r.before) * 100)} %)</div>
        </div>
      )}
    </div>
  );
}
