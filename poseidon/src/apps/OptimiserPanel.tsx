/* Multi-objective optimiser for the Measures step (2026-12-14).
   The user ticks the goals that count, sets hard requirements and gets, per building,
   every package no other package beats on all ticked goals at once. A parallel-axes
   chart shows that set (drag on an axis to keep only a range); importance sliders rank
   it and the top 3 are listed. "Open in designer" hands a package to the 3D designer
   as an unsaved suggestion; "Suggest for all" does the same for every building with
   the same preferences. Nothing here saves anything. */
import { useEffect, useMemo, useRef, useState } from "react";
import { useLang, locale } from "../i18n";
import { MEASURE_BY_CODE, MEASURE_COMPONENTS } from "../catalogue";
import {
  ASSUMPTIONS, BASE_SYSTEM, baselineEval, GOALS, GOAL_BY_KEY, GOAL_MARGIN, HEATING_SYSTEMS, distinctTop, paretoSet, rankPoints,
  type BuildingModel, type Goal, type McPoint, type Package, type Prices, type Requirements,
} from "../analysis";

interface Prefs { goals: Goal[]; weights: Record<Goal, number>; req: Requirements }
const PREFS_KEY = "poseidon-optimiser-prefs";
const DEFAULT_PREFS: Prefs = {
  goals: ["lcc", "invest", "embodied", "opCarbon"],
  weights: { lcc: 3, invest: 2, embodied: 2, opCarbon: 2, pet: 1, parts: 1 },
  req: { climateGoal: true, maxInvest: null, regulations: false },
};
function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as Prefs | null;
    if (p?.goals && p.weights && p.req) return { ...DEFAULT_PREFS, ...p, weights: { ...DEFAULT_PREFS.weights, ...p.weights } };
  } catch { /* fall back */ }
  return DEFAULT_PREFS;
}

const PART_NAME: Record<string, string> = { Walls: "Walls", Roof: "Roof", Floor: "Ground floor", Windows: "Windows" };
const tick = () => new Promise((res) => setTimeout(res, 0));

export function OptimiserPanel({ rows, models, prices, selId, onOpen, onProposeAll, onClose }: {
  rows: { id: string; addr: string }[];
  models: Map<string, BuildingModel>;
  prices: Prices;
  selId: string | null;
  onOpen: (rowId: string, pkg: Package) => void;
  onProposeAll: (byRow: Record<string, Package>, none: string[]) => void;
  onClose: () => void;
}) {
  const [, t] = useLang();
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  useEffect(() => { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); }, [prefs]);
  const [rowId, setRowId] = useState<string | null>(selId ?? rows[0]?.id ?? null);
  const [res, setRes] = useState<{ key: string; points: McPoint[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [brush, setBrush] = useState<Partial<Record<Goal, [number, number]>>>({});
  const [hover, setHover] = useState<number | null>(null);

  const goals = GOALS.filter((g) => prefs.goals.includes(g.key)).map((g) => g.key);
  const searchKey = JSON.stringify([rowId, goals, prefs.req, prices]);
  const bm = rowId ? models.get(rowId) ?? null : null;
  const addr = rows.find((r) => r.id === rowId)?.addr ?? rowId ?? "";
  const today = useMemo(() => (bm ? baselineEval(bm).petKwhM2 : 0), [bm]);

  // Search again whenever the building, the ticked goals, the requirements or the prices change.
  useEffect(() => {
    if (!bm || !goals.length) { setRes(null); return; }
    let live = true;
    setBusy(t("Searching every package for {a}…", { a: addr }));
    void tick().then(() => {
      if (!live) return;
      const points = paretoSet(bm, prices, goals, prefs.req);
      if (!live) return;
      setRes({ key: searchKey, points }); setBrush({}); setBusy(null);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey, bm]);

  const points = res?.key === searchKey ? res.points : [];
  const inBrush = (p: McPoint) => goals.every((k) => { const b = brush[k]; return !b || (p.v[k] >= b[0] - 1e-9 && p.v[k] <= b[1] + 1e-9); });
  const kept = points.filter(inBrush);
  const weights = Object.fromEntries(goals.map((k) => [k, prefs.weights[k]])) as Partial<Record<Goal, number>>;
  const ranked = useMemo(() => rankPoints(kept, weights), [kept, JSON.stringify(weights)]); // eslint-disable-line react-hooks/exhaustive-deps
  const top = useMemo(() => distinctTop(ranked, goals), [ranked, goals.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  async function suggestAll() {
    const byRow: Record<string, Package> = {};
    const none: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      setBusy(t("Suggesting packages {d} / {n}…", { d: i + 1, n: rows.length }));
      await tick();
      const m = models.get(r.id);
      const set = m && goals.length ? paretoSet(m, prices, goals, prefs.req) : [];
      const best = rankPoints(set, weights)[0];
      if (best) byRow[r.id] = best.p.pkg; else none.push(r.addr);
    }
    setBusy(null);
    onProposeAll(byRow, none);
  }

  const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  const fmt = (k: Goal, v: number) => {
    const g = GOAL_BY_KEY.get(k)!;
    if (g.unit === "SEK") return Math.abs(v) >= 1e6 ? `${nf(v / 1e6, 2)} MSEK` : `${nf(v / 1e3)} kSEK`;
    if (g.unit === "t CO₂e") return `${nf(v, v < 10 ? 1 : 0)} t`;
    if (g.unit === "kWh/m²") return `${nf(v)} kWh/m²`;
    return nf(v);
  };
  const describe = (pkg: Package) => {
    const bits = MEASURE_COMPONENTS.filter((c) => pkg.envelope[c]).map((c) => {
      const m = MEASURE_BY_CODE.get(pkg.envelope[c]!);
      return { part: t(PART_NAME[c]!), what: m?.label ?? pkg.envelope[c]! };
    });
    if (pkg.heating !== BASE_SYSTEM) bits.push({ part: t("Heating"), what: t(HEATING_SYSTEMS.find((s) => s.id === pkg.heating)?.name ?? pkg.heating) });
    return bits;
  };
  const setGoal = (k: Goal, on: boolean) => setPrefs({ ...prefs, goals: on ? [...prefs.goals, k] : prefs.goals.filter((x) => x !== k) });
  const setReq = (p: Partial<Requirements>) => setPrefs({ ...prefs, req: { ...prefs.req, ...p } });

  return (
    <div className="col" style={{ flex: "1 1 0", minWidth: 0, minHeight: 0, gap: 6, overflow: "auto", paddingRight: 2 }}>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        <b>{t("Optimiser")}</b>
        <select className="field" value={rowId ?? ""} onChange={(e) => setRowId(e.target.value)}>
          {rows.map((r) => <option key={r.id} value={r.id} disabled={!models.has(r.id)}>{r.addr}</option>)}
        </select>
        <span className="grow" />
        <button className="btn" disabled={!!busy || !goals.length} onClick={() => void suggestAll()}
          title={t("Pick the top-ranked package for every building with these preferences. They open as suggestions in the designer; nothing is saved until you save them.")}>
          {t("Suggest for all {n} buildings", { n: rows.length })}</button>
        <button className="btn" onClick={onClose}>{t("Back to the design")}</button>
      </div>

      <div className="row" style={{ alignItems: "stretch", gap: 6, flexWrap: "wrap" }}>
        <fieldset className="group" style={{ margin: 0, flex: "1 1 330px" }}>
          <legend>{t("What matters (tick the goals, set how important each is)")}</legend>
          <table className="small" style={{ borderCollapse: "collapse", width: "100%" }}>
            <tbody>
              {GOALS.map((g) => {
                const on = prefs.goals.includes(g.key);
                return (
                  <tr key={g.key} title={t(g.help)}>
                    <td style={{ whiteSpace: "nowrap" }}><label><input type="checkbox" checked={on} onChange={(e) => setGoal(g.key, e.target.checked)} /> {t(g.label)}</label></td>
                    <td style={{ width: "45%" }}>
                      <input type="range" min={0} max={5} step={1} value={prefs.weights[g.key]} disabled={!on} style={{ width: "100%" }}
                        aria-label={t("Importance of {g}", { g: t(g.label) })}
                        onChange={(e) => setPrefs({ ...prefs, weights: { ...prefs.weights, [g.key]: Number(e.target.value) } })} />
                    </td>
                    <td className="muted" style={{ width: 70 }}>{on ? t(["not ranked", "a little", "somewhat", "important", "very", "most"][prefs.weights[g.key]]!) : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="small muted" style={{ whiteSpace: "normal" }}>{t("The ticked goals decide which packages are best trade-offs; the importance only orders them.")}</div>
        </fieldset>
        <fieldset className="group" style={{ margin: 0, flex: "1 1 260px" }}>
          <legend>{t("Requirements (packages that fail are left out)")}</legend>
          <div className="col small" style={{ gap: 4 }}>
            <label title={t("Only packages whose primary energy is at least {m} kWh/m² below the goal: the optimiser's quick estimate can come out a little lower than the full energy model.", { m: GOAL_MARGIN })}>
              <input type="checkbox" checked={prefs.req.climateGoal} onChange={(e) => setReq({ climateGoal: e.target.checked })} /> {t("Meets the climate goal (−{c} % primary energy from today)", { c: ASSUMPTIONS.cityCutPct.value })}</label>
            <label><input type="checkbox" checked={prefs.req.regulations} onChange={(e) => setReq({ regulations: e.target.checked })} /> {t("Every renovated part meets the building regulations' renovation U-value")}</label>
            <label className="row" style={{ gap: 4 }}>
              <input type="checkbox" checked={prefs.req.maxInvest != null} onChange={(e) => setReq({ maxInvest: e.target.checked ? 5e6 : null })} />
              {t("Investment at most")}
              <input className="field" type="number" min={0} step={0.5} style={{ width: 70 }} disabled={prefs.req.maxInvest == null}
                value={prefs.req.maxInvest != null ? prefs.req.maxInvest / 1e6 : ""}
                onChange={(e) => setReq({ maxInvest: e.target.value === "" ? null : Math.max(0, Number(e.target.value)) * 1e6 })} /> MSEK
            </label>
          </div>
        </fieldset>
      </div>

      {busy && <div className="small">{busy}</div>}
      {!busy && !goals.length && <div className="hint">{t("Tick at least one goal.")}</div>}
      {!busy && goals.length > 0 && !bm && <div className="hint">{t("Waiting for the energy model of this building (EPSM RC) - it gives today's U-values and areas.")}</div>}
      {!busy && bm && goals.length > 0 && res?.key === searchKey && !points.length && (
        <div className="hint">{t("No package in the catalogue meets the requirements for {a}. Loosen a requirement (for example the investment limit).", { a: addr })}</div>
      )}
      {!busy && points.length > 0 && <>
        <div className="small">
          {t("{n} best trade-off packages for {a}", { n: points.length, a: addr })}
          {kept.length < points.length && <> · <b>{t("{k} within your ranges", { k: kept.length })}</b> <button className="btn mini" onClick={() => setBrush({})}>{t("Clear ranges")}</button></>}
          <span className="muted"> · {t("Drag up or down along an axis to keep only a range; click an axis to clear it.")}</span>
        </div>
        <ParallelAxes goals={goals} points={points} kept={new Set(kept)} top={top.map((x) => x.p)} brush={brush} setBrush={setBrush}
          hover={hover} setHover={setHover} fmt={fmt} t={t} describe={describe} />
        <div className="sunken-panel" style={{ padding: 0, flexShrink: 0 }}>
          <table className="list sheet small">
            <thead><tr>
              <th>#</th><th>{t("Package")}</th>
              {goals.map((k) => <th key={k} className="num">{t(GOAL_BY_KEY.get(k)!.short)}</th>)}
              <th className="num" title={t("Cut in primary energy from today; the goal is −{c} %", { c: ASSUMPTIONS.cityCutPct.value })}>{t("Climate goal")}</th><th />
            </tr></thead>
            <tbody>
              {top.map(({ p }, i) => (
                <tr key={i} onMouseEnter={() => setHover(points.indexOf(p))} onMouseLeave={() => setHover(null)}>
                  <td><b>{i + 1}</b></td>
                  <td style={{ whiteSpace: "normal", maxWidth: 320 }}>
                    {describe(p.pkg).map((b, j) => <div key={j}><b>{b.part}:</b> {b.what}</div>)}
                  </td>
                  {goals.map((k) => <td key={k} className="num">{fmt(k, p.v[k])}</td>)}
                  <td className="num" style={{ fontWeight: "bold", color: p.meetsGoal ? "var(--good)" : "#a00000" }}>−{nf(Math.max(0, today ? (1 - p.e.petKwhM2 / today) * 100 : 0))} % {p.meetsGoal ? "✓" : "✗"}</td>
                  <td><button className="btn mini" onClick={() => onOpen(rowId!, p.pkg)}>{t("Open in designer")}</button></td>
                </tr>
              ))}
              {!top.length && <tr><td colSpan={goals.length + 4} className="muted">{t("No package within your ranges.")}</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="small muted" style={{ whiteSpace: "normal" }}>
          {t("Searches every combination of catalogue measures (keep, or one of the non-dominated options per part) and heating systems over {n} years, with the quick degree-day estimate; the energy model checks the design once it is saved. Embodied carbon of heating systems is provisional; when embodied carbon is a goal, measures without a carbon figure are left out.", { n: ASSUMPTIONS.studyPeriodYr.value })}
        </div>
      </>}
    </div>
  );
}

/* ── parallel axes: one vertical axis per ticked goal, lower values at the top (= better) ── */
function ParallelAxes({ goals, points, kept, top, brush, setBrush, hover, setHover, fmt, t, describe }: {
  goals: Goal[]; points: McPoint[]; kept: Set<McPoint>; top: McPoint[];
  brush: Partial<Record<Goal, [number, number]>>; setBrush: (b: Partial<Record<Goal, [number, number]>>) => void;
  hover: number | null; setHover: (i: number | null) => void;
  fmt: (k: Goal, v: number) => string; t: (s: string, p?: Record<string, string | number>) => string;
  describe: (pkg: Package) => { part: string; what: string }[];
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = wrap.current; if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(360, el.clientWidth)));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = 230, padT = 34, padB = 26, padX = 64;
  const lo = {} as Record<Goal, number>, hi = {} as Record<Goal, number>;
  for (const k of goals) { lo[k] = Math.min(...points.map((p) => p.v[k])); hi[k] = Math.max(...points.map((p) => p.v[k])); }
  const xOf = (i: number) => (goals.length === 1 ? w / 2 : padX + (i * (w - 2 * padX)) / (goals.length - 1));
  const yOf = (k: Goal, v: number) => (hi[k] > lo[k] ? padT + ((v - lo[k]) / (hi[k] - lo[k])) * (H - padT - padB) : (H - padB + padT) / 2);
  const vOf = (k: Goal, y: number) => lo[k] + ((Math.min(H - padB, Math.max(padT, y)) - padT) / (H - padT - padB)) * (hi[k] - lo[k]);
  const path = (p: McPoint) => goals.map((k, i) => `${i ? "L" : "M"}${xOf(i).toFixed(1)},${yOf(k, p.v[k]).toFixed(1)}`).join("");
  const [drag, setDrag] = useState<{ k: Goal; y0: number; y1: number } | null>(null);
  const svgY = (e: React.PointerEvent) => e.clientY - (e.currentTarget as SVGElement).ownerSVGElement!.getBoundingClientRect().top;
  const ACC = "#1d3f8f", GREY = "#9a9a9a", FAINT = "#dedede";
  const hp = hover != null ? points[hover] : null;
  const topIdx = new Map(top.map((p, i) => [p, i]));
  return (
    <div ref={wrap} className="sunken-panel" style={{ padding: 0, background: "#fff", position: "relative", flexShrink: 0 }}>
      <svg width={w} height={H} style={{ display: "block" }} onMouseLeave={() => setHover(null)}>
        <text x={4} y={padT + 4} fontSize={10} fill="#555">{t("better")} ↑</text>
        {/* every package: grey; outside the ranges: faint */}
        {points.map((p, i) => !topIdx.has(p) && (
          <path key={i} d={path(p)} fill="none" stroke={kept.has(p) ? GREY : FAINT} strokeWidth={1} strokeOpacity={kept.has(p) ? 0.55 : 1}
            onMouseEnter={() => setHover(i)} style={{ cursor: "default" }} />
        ))}
        {/* top 3 on top, numbered at the right end */}
        {top.map((p, r) => (
          <g key={`t${r}`}>
            <path d={path(p)} fill="none" stroke="#fff" strokeWidth={r === 0 ? 5 : 4} />
            <path d={path(p)} fill="none" stroke={ACC} strokeWidth={r === 0 ? 3 : 2} strokeDasharray={r === 0 ? undefined : r === 1 ? "6 3" : "2 3"}
              onMouseEnter={() => setHover(points.indexOf(p))} />
            <text x={xOf(goals.length - 1) + 8} y={yOf(goals[goals.length - 1]!, p.v[goals[goals.length - 1]!]) + 4} fontSize={11} fontWeight="bold" fill="#000">{r + 1}</text>
          </g>
        ))}
        {hp && <path d={path(hp)} fill="none" stroke="#000" strokeWidth={2.5} pointerEvents="none" />}
        {goals.map((k, i) => {
          const x = xOf(i), b = brush[k];
          return (
            <g key={k}>
              <text x={x} y={14} textAnchor="middle" fontSize={11} fontWeight="bold">{t(GOAL_BY_KEY.get(k)!.short)}</text>
              <text x={x} y={padT - 6} textAnchor="middle" fontSize={10} fill="#333">{fmt(k, lo[k])}</text>
              <text x={x} y={H - 8} textAnchor="middle" fontSize={10} fill="#333">{fmt(k, hi[k])}</text>
              <line x1={x} x2={x} y1={padT} y2={H - padB} stroke="#555" strokeWidth={1} />
              {b && <rect x={x - 6} y={yOf(k, b[0])} width={12} height={Math.max(2, yOf(k, b[1]) - yOf(k, b[0]))} fill={ACC} fillOpacity={0.18} stroke={ACC} />}
              {drag?.k === k && <rect x={x - 6} y={Math.min(drag.y0, drag.y1)} width={12} height={Math.abs(drag.y1 - drag.y0)} fill={ACC} fillOpacity={0.18} stroke={ACC} strokeDasharray="3 2" />}
              {/* wide hit area for dragging a range */}
              <rect x={x - 14} y={padT - 4} width={28} height={H - padT - padB + 8} fill="transparent" style={{ cursor: "ns-resize" }}
                onPointerDown={(e) => { (e.target as Element).setPointerCapture(e.pointerId); const y = svgY(e); setDrag({ k, y0: y, y1: y }); }}
                onPointerMove={(e) => { if (drag?.k === k) setDrag({ ...drag, y1: svgY(e) }); }}
                onPointerUp={() => {
                  if (!drag || drag.k !== k) return;
                  const nb = { ...brush };
                  if (Math.abs(drag.y1 - drag.y0) < 4) delete nb[k];
                  else nb[k] = [vOf(k, Math.min(drag.y0, drag.y1)), vOf(k, Math.max(drag.y0, drag.y1))];
                  setBrush(nb); setDrag(null);
                }} />
            </g>
          );
        })}
      </svg>
      {hp && (
        <div className="small" style={{ position: "absolute", right: 6, top: 22, background: "#ffffe1", border: "1px solid #000", padding: "3px 6px", maxWidth: 300, pointerEvents: "none", whiteSpace: "normal" }}>
          {topIdx.has(hp) && <b>#{topIdx.get(hp)! + 1} </b>}
          {describe(hp.pkg).map((b, j) => <div key={j}><b>{b.part}:</b> {b.what}</div>)}
          {!describe(hp.pkg).length && <div>{t("Nothing renovated")}</div>}
          <div style={{ marginTop: 2 }}>{goals.map((k) => `${t(GOAL_BY_KEY.get(k)!.short)} ${fmt(k, hp.v[k])}`).join(" · ")}</div>
        </div>
      )}
      <div className="small row" style={{ gap: 12, padding: "2px 6px", borderTop: "1px solid #ddd" }}>
        <span className="row" style={{ gap: 4 }}><svg width={22} height={6}><line x1={0} x2={22} y1={3} y2={3} stroke={ACC} strokeWidth={3} /></svg>{t("Ranked 1st")}</span>
        <span className="row" style={{ gap: 4 }}><svg width={22} height={6}><line x1={0} x2={22} y1={3} y2={3} stroke={ACC} strokeWidth={2} strokeDasharray="6 3" /></svg>{t("2nd")}</span>
        <span className="row" style={{ gap: 4 }}><svg width={22} height={6}><line x1={0} x2={22} y1={3} y2={3} stroke={ACC} strokeWidth={2} strokeDasharray="2 3" /></svg>{t("3rd")}</span>
        <span className="row" style={{ gap: 4 }}><svg width={22} height={6}><line x1={0} x2={22} y1={3} y2={3} stroke={GREY} strokeWidth={1} /></svg>{t("Other best trade-offs")}</span>
        <span className="row" style={{ gap: 4 }}><svg width={22} height={6}><line x1={0} x2={22} y1={3} y2={3} stroke={FAINT} strokeWidth={2} /></svg>{t("Outside your ranges")}</span>
      </div>
    </div>
  );
}
