/* Sun hours, solar radiation and daylight per apartment (Framtiden Step 3, 2026-12-03),
   one Foton run on the server (backend/newdev_daylight.py) for one floor and every option.
   Shown inside the Step 3 analysis card (AnalysisPanel), one tab each:
     - Sun hours: hours of direct sun a year (typical weather), on a chosen day (clear sky),
       or where the sun falls at a moment - play the day to watch it move;
     - Solar radiation: the sun's energy reaching the floor, a year or at one hour;
     - Daylight: daylight factor (Boverket: at least 1 % over half the floor), the year's
       share of daytime with 300 lux, or the light at one hour.
   One plan per design option, on one colour scale, with the model's walls drawn over it. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Maximize2, Minimize2, Play, Sun } from "lucide-react";
import { useT } from "@planner/i18n";
import type { DesignInterior, DesignZone } from "@planner/api/client";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import type { NewDevState } from "@planner/store/wizard";
import { useSurroundings } from "./surroundings";
import { buildUnitsPayload, daylightOptionInputs } from "./unitsPayload";
import { forwardVariants } from "./energyRules";
import { Notice, fmt } from "./shared";
import { PlanInterior, Segmented } from "./UnitsPanel";
import SunControls from "./SunControls";
import { DEFAULT_MOMENT, dayOfYear, sunAt, sunOfMoment, type SunMoment } from "./sun";

export type LightTab = "sun" | "rad" | "df";
type View = "df" | "da" | "lux" | "sunyear" | "sunday" | "sunnow" | "radyear" | "radhour";
const VIEWS: Record<LightTab, { id: View; label: string }[]> = {
  sun: [{ id: "sunnow", label: "Watch the sun" }, { id: "sunday", label: "On a chosen day" }, { id: "sunyear", label: "Whole year" }],
  rad: [{ id: "radyear", label: "Whole year" }, { id: "radhour", label: "Day and hour" }],
  df: [{ id: "df", label: "Cloudy day" }, { id: "da", label: "Whole year" }, { id: "lux", label: "Day and hour" }],
};
const NEEDS_MOMENT: View[] = ["sunnow", "sunday", "lux", "radhour"];

interface Grid { id: string; zone_index: number; name: string; kind: string; m2: number | null; sensors: [number, number][] }
interface GridSummary { sda: number; da_mean: number; df_share_1pct: number | null; sun_hours_median?: number | null; rad_mean?: number | null }
interface LightResult {
  floor: number; north_deg: number; grids: Grid[]; grid_angle_deg?: number; grid_m?: number; option_order: string[];
  options: Record<string, { df: Record<string, number[]>; da: Record<string, number[]>; sun?: Record<string, number[]>; rad?: Record<string, number[]>;
    summary: Record<string, GridSummary> }>;
}
interface Job { status: "running" | "done" | "error"; done: number; total: number; result?: LightResult; error?: string | null }
interface Moment { sun_up: boolean; values: Record<string, number[] | null>; weather?: { dni: number | null; temp_c: number | null } }

async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`);
  return r.json();
}
async function get<T>(url: string): Promise<T> {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`);
  return r.json();
}

/* ── Colour: one hue per analysis, light = little, dark = a lot; bands with plain meanings ── */
// Light and sun: dark blue = dark, yellow = light. Split at the level that matters (Boverket's 1 %,
// 300 lux, half the daytime hours), so blue reads "not enough" and yellow "enough".
const DARK_LIGHT = ["#173a6b", "#2e64a0", "#8fb3d6", "#f6e7a6", "#f2c94c", "#d99a00"];
const RED = ["#fde2e1", "#f8b8b6", "#f08a88", "#e34948", "#b8302f", "#7f1f1e"];
const SCALES: Record<View, { ramp: string[]; edges: number[]; unit: string; digits: number; labels: string[]; title: string }> = {
  df: { ramp: DARK_LIGHT, edges: [0.25, 0.5, 1, 2, 4], unit: "%", digits: 1, title: "Daylight factor: light indoors as a share of the light outdoors, overcast sky",
    labels: ["under 0.25 %", "0.25–0.5 %", "0.5–1 %", "1–2 % · Boverket's level", "2–4 %", "4 % or more"] },
  da: { ramp: DARK_LIGHT, edges: [20, 35, 50, 65, 80], unit: "%", digits: 0, title: "Share of daytime hours with at least 300 lux",
    labels: ["under 20 %", "20–35 %", "35–50 %", "50–65 %", "65–80 %", "80 % or more"] },
  lux: { ramp: DARK_LIGHT, edges: [50, 100, 300, 1000, 3000], unit: "lux", digits: 0, title: "Light at the chosen hour, lux",
    labels: ["under 50: dark", "50–100: dim", "100–300: low", "300–1,000: good", "1,000–3,000: bright", "over 3,000: glare risk"] },
  sunyear: { ramp: DARK_LIGHT, edges: [25, 100, 250, 500, 800], unit: "h", digits: 0, title: "Hours of direct sun a year, with Gothenburg's typical weather",
    labels: ["under 25 h", "25–100 h", "100–250 h", "250–500 h", "500–800 h", "800 h or more"] },
  sunday: { ramp: DARK_LIGHT, edges: [0.25, 1, 2, 3, 5], unit: "h", digits: 1, title: "Hours of direct sun on the chosen day, clear sky",
    labels: ["no sun", "up to 1 h", "1–2 h", "2–3 h", "3–5 h", "5 h or more"] },
  // Three bands only: the sun patches' soft edges (partly seen sky patches) read as noise in more.
  sunnow: { ramp: ["#5b86b8", "#f6e7a6", "#f2b600"], edges: [25, 60], unit: "% of the sun", digits: 0, title: "Where the sun falls at this moment, clear sky",
    labels: ["shade", "edge of a sun patch", "in the sun"] },
  radyear: { ramp: RED, edges: [10, 25, 50, 100, 200], unit: "kWh/m²", digits: 0, title: "Solar energy reaching the floor in a year, kWh per m²",
    labels: ["under 10", "10–25", "25–50", "50–100", "100–200", "200 or more"] },
  radhour: { ramp: RED, edges: [5, 20, 50, 100, 250], unit: "W/m²", digits: 0, title: "Solar radiation on the floor at the chosen hour, W per m²",
    labels: ["under 5", "5–20", "20–50", "50–100", "100–250", "250 or more"] },
};
const bin = (v: View, x: number) => { const e = SCALES[v].edges; let i = 0; while (i < e.length && x >= e[i]!) i++; return i; };
const NOTES: Record<View, string> = {
  df: "An overcast sky, the same all round, as Boverket's rule for homes assumes: at least 1 % daylight factor over at least half of each home's floor.",
  da: "Every daytime hour of a typical Gothenburg year (8:00–18:00): the share of them in which a spot gets at least 300 lux - enough to read and work by without lamps.",
  lux: "The light in the flats at the chosen hour, with that hour's sun and clouds from the typical-year weather file.",
  sunyear: "How many hours a year direct sun reaches each spot (0.8 m above the floor), with the sunny hours of a typical Gothenburg year.",
  sunday: "Hours of direct sun on the chosen day if the sky stays clear - the usual sun study (for example 21 March).",
  sunnow: "Where the sun falls through the windows at this moment if the sky is clear. Press play to watch it move across the floor during the day.",
  radyear: "The sun's energy that comes through the windows and reaches the floor over a year - where the room warms up in sunshine.",
  radhour: "The sun's energy reaching the floor at the chosen hour, with that hour's sun and clouds from the typical-year weather file.",
};

export function LightAnalysis({ nd, update, cityId, tab, building, floor, focus = null, onPickApartment }: {
  nd: NewDevState; update: (p: Partial<NewDevState>) => void; cityId: string; tab: LightTab;
  /** The building (with its interior) and floor picked in the analysis card. */
  building: NewDevBuilding; floor: number;
  /** One apartment to zoom to ("<room name>#<n>"), and picking one by clicking it. */
  focus?: string | null; onPickApartment?: (key: string) => void;
}) {
  const t = useT();
  const variants = forwardVariants(nd.variants);
  const surround = useSurroundings(nd.buildings, (nd.demolished ?? []).map((d) => d.key), cityId);
  const [viewBy, setViewBy] = useState<Record<LightTab, View>>({ sun: "sunnow", rad: "radyear", df: "df" });
  const view = viewBy[tab];
  const moment = nd.sunMoment ?? DEFAULT_MOMENT;
  // Moves of the calendar while playing are kept locally (not saved on every frame).
  const [live, setLive] = useState<SunMoment | null>(null);
  const m = live ?? moment;
  const setMoment = (x: SunMoment) => { setLive(x); };
  useEffect(() => {
    if (!live) return;
    const id = window.setTimeout(() => update({ sunMoment: live }), 1500);   // remember it once it settles
    return () => window.clearTimeout(id);
  }, [live, update]);

  const b = building, fl = floor;
  const pl = b.model?.source ? nd.placements?.[b.model.source] : undefined;
  const lat = pl?.lat ?? 57.72, lon = pl?.lon ?? 11.9, rot = pl?.rotation ?? 0;
  const inside: DesignInterior[] = useMemo(() => (b.model?.interior ?? [])
    .filter((it) => it.floor === fl || (it.floor == null && !it.attic && ["lift", "liftcar", "shaft"].includes(it.k))), [b, fl]);

  const payload = useMemo(() => {
    if (surround.status === "loading" || !variants.length) return null;
    const base = buildUnitsPayload(nd.buildings, variants, nd.placements, surround.data, "");
    if (!base) return null;
    return { buildings: base.buildings, context: base.context, north_deg: base.north_deg,
      target: { building_id: b.id, floor: fl }, interior: inside,
      options: variants.map((v) => daylightOptionInputs(nd.buildings, v)) };
  }, [b.id, fl, surround.status, surround.data, variants, nd.buildings, nd.placements, inside]);
  const sig = payload ? JSON.stringify(payload) : "";

  const [job, setJob] = useState<{ id: string; state: Job } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const poll = useRef(0);
  const follow = (id: string) => {
    window.clearTimeout(poll.current);
    const tick = () => get<Job>(`/api/newdev/daylight/job/${id}`).then((s) => {
      setJob({ id, state: s });
      if (s.status === "running") poll.current = window.setTimeout(tick, 1500);
      if (s.status === "error") setErr(s.error ?? "failed");
    }).catch((e) => setErr(String(e)));
    tick();
  };
  useEffect(() => {
    if (!payload) return;
    setJob(null); setErr(null);
    post<{ job: string; status: string }>("/api/newdev/daylight/run", { ...payload, only_cached: true })
      .then((r) => { if (r.status !== "none") follow(r.job); }).catch(() => {});
    return () => window.clearTimeout(poll.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  const run = () => {
    if (!payload) return;
    setErr(null);
    post<{ job: string }>("/api/newdev/daylight/run", payload).then((r) => follow(r.job)).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };
  const running = job?.state.status === "running";
  const res = job?.state.status === "done" ? job.state.result ?? null : null;

  // A moment or a day, fetched when the calendar moves.
  const [momentData, setMomentData] = useState<Moment | null>(null);
  const kind = view === "sunnow" ? "sun" : view === "radhour" ? "rad" : view === "lux" ? "lux" : view === "sunday" ? "day" : null;
  useEffect(() => {
    if (!kind || !res || !job) { setMomentData(null); return; }
    let alive = true;
    const ids = encodeURIComponent(res.option_order.join(","));
    const url = kind === "day"
      ? `/api/newdev/daylight/day?job=${job.id}&month=${m.month}&day=${m.day}&ids=${ids}`
      : `/api/newdev/daylight/hour?job=${job.id}&kind=${kind}&month=${m.month}&day=${m.day}&hour=${m.hour}&ids=${ids}`;
    const id = window.setTimeout(() => get<Moment>(url).then((d) => { if (alive) setMomentData({ sun_up: d.sun_up ?? true, ...d }); }).catch(() => {}), 60);
    return () => { alive = false; window.clearTimeout(id); };
  }, [kind, res, job, m.month, m.day, kind === "day" ? 0 : m.hour]);   // eslint-disable-line react-hooks/exhaustive-deps

  const offsets = useMemo(() => { const o: number[] = []; let a = 0; for (const g of res?.grids ?? []) { o.push(a); a += g.sensors.length; } return o; }, [res]);
  const valuesFor = (oid: string): Record<string, number[]> | null => {
    const r = res?.options[oid];
    if (!res || !r) return null;
    if (view === "df") return r.df;
    if (view === "da") return r.da;
    if (view === "sunyear") return r.sun ?? null;
    if (view === "radyear") return r.rad ?? null;
    if (!momentData) return null;
    const flat = momentData.values?.[oid];
    return Object.fromEntries(res.grids.map((g, i) => [g.id, flat ? flat.slice(offsets[i], offsets[i]! + g.sensors.length) : g.sensors.map(() => 0)]));
  };
  const zones = (b.model?.zones ?? []).map((z, idx) => ({ ...z, idx })).filter((z) => z.floor === fl);
  // Watching the sun: the exact time; hourly results: the middle of the weather file's hour.
  const sun = view === "sunnow" ? sunAt(lat, lon, dayOfYear(m), m.hour) : sunOfMoment(lat, lon, m);
  const w = momentData?.weather;
  const sky = !w || !momentData?.sun_up ? null : (w.dni ?? 0) >= 300 ? t("sunny") : (w.dni ?? 0) < 50 ? t("overcast") : t("partly cloudy");
  const needsResults = !res;

  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", marginBottom: 8 }}>
        <Segmented items={VIEWS[tab].map((x) => ({ id: x.id, label: t(x.label) }))} value={view} onChange={(v) => setViewBy((s) => ({ ...s, [tab]: v as View }))} />
        <button className="ft-btn" onClick={run} disabled={!payload || running} style={{ padding: "6px 12px", marginLeft: "auto" }}
          title={t("Sun hours, solar radiation and daylight for this floor, all options - about 15 seconds per option.")}>
          {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
          {res ? t("Run again") : t("Simulate this floor")}
        </button>
      </div>
      {running && (
        <div style={{ height: 6, background: "var(--line)", overflow: "hidden", marginBottom: 10 }}>
          <div style={{ width: `${(100 * (job!.state.done || 0)) / Math.max(1, job!.state.total)}%`, height: "100%", background: "var(--accent)", transition: "width .4s" }} />
        </div>
      )}
      {err && <Notice tone="error">{err}</Notice>}
      {NEEDS_MOMENT.includes(view) && (
        <div style={{ marginBottom: 8 }}>
          <SunControls moment={m} onChange={setMoment} lat={lat} lon={lon} hideHour={view === "sunday"} fine={view === "sunnow"}
            extra={view !== "sunnow" && sky ? <> · {t("weather file: {s}", { s: sky })}{w?.temp_c != null ? `, ${Math.round(w.temp_c)} °C` : ""}</> : null} />
        </div>
      )}
      <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>{t(NOTES[view])}</div>

      <PlanGrid items={variants.map((v) => {
        const vals = valuesFor(v.id);
        const summ = res?.options[v.id]?.summary;
        const apts = res?.grids ?? [];
        const pass = summ ? apts.filter((g) => (summ[g.id]?.df_share_1pct ?? 0) >= 50).length : 0;
        return {
          id: v.id,
          header: (
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, flexWrap: "wrap" }}>
              <span style={{ width: 9, height: 9, borderRadius: 99, background: v.color }} />{v.name}
              <span style={{ fontWeight: 400, color: "var(--muted)", marginLeft: 8, fontSize: 11.5 }}>
                {res && view === "df" && t("{p} of {n} homes reach 1 % over half the floor", { p: pass, n: apts.length })}
              </span>
            </div>
          ),
          body: (
            <AnalysisPlan zones={zones} inside={inside} outline={b.model?.local ?? null} rot={rot} grids={apts} values={vals} view={view}
              summary={summ ?? null} sun={NEEDS_MOMENT.includes(view) && view !== "sunday" && sun.altitudeDeg > 0 ? sun.azimuthDeg : null}
              empty={needsResults} running={running} gridAngle={res?.grid_angle_deg ?? 0} gridM={res?.grid_m ?? 0.5}
              focus={focus} selected={focus} onPickZone={onPickApartment} />
          ),
        };
      })} />
      <Key view={view} />
    </div>
  );
}

/* ── One option's plan: the building laid along its length, a cell per measuring point (or a
   colour per apartment), the model's walls over it, and a compass with north and the sun ── */
export function AnalysisPlan({ zones, inside, outline, rot, grids = [], values = null, view, summary = null, sun = null, empty, running = false,
  gridAngle = 0, gridM = 0.5, zoneFill, zoneLabel, selected, onPickZone, emptyText, focus = null }: {
  /** Zoom to this apartment ("<room name>#<n>") and dim the rest of the floor. */
  focus?: string | null;
  zones: DesignZone[]; inside: DesignInterior[]; outline: [number, number][] | null; rot: number;
  grids?: Grid[]; values?: Record<string, number[]> | null; view?: View; summary?: Record<string, GridSummary> | null; sun?: number | null;
  empty: boolean; running?: boolean; gridAngle?: number; gridM?: number;
  /** Colour by apartment instead of by point (the heating results), and click to pick one. */
  zoneFill?: (z: DesignZone, key: string) => string | null; zoneLabel?: (z: DesignZone, key: string) => string | null;
  selected?: string | null; onPickZone?: (key: string) => void; emptyText?: string;
}) {
  const t = useT();
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null);
  const a = (rot * Math.PI) / 180;
  const R0 = (p: [number, number]): [number, number] => [p[0] * Math.cos(a) + p[1] * Math.sin(a), -p[0] * Math.sin(a) + p[1] * Math.cos(a)];
  let phi = 0;
  if (outline && outline.length >= 2) {
    let L = 0;
    outline.map(R0).forEach((p, i, arr) => { const q = arr[(i + 1) % arr.length]!; const l = Math.hypot(q[0] - p[0], q[1] - p[1]); if (l > L) { L = l; phi = Math.atan2(q[1] - p[1], q[0] - p[0]); } });
    if (phi > Math.PI / 2) phi -= Math.PI; if (phi < -Math.PI / 2) phi += Math.PI;
  }
  const turn = (p: [number, number]): [number, number] => [p[0] * Math.cos(-phi) - p[1] * Math.sin(-phi), p[0] * Math.sin(-phi) + p[1] * Math.cos(-phi)];
  const R = (p: [number, number]): [number, number] => turn(R0(p));
  const rings = zones.map((z) => z.ring.map(R));
  const out = outline?.length ? outline.map(R) : null;
  // Rooms of the same name (identical flats) are told apart by their order on the floor.
  const used = new Map<string, number>();
  const keys = zones.map((z) => { const k = used.get(z.name) ?? 0; used.set(z.name, k + 1); return `${z.name}#${k}`; });
  const fi = focus ? keys.indexOf(focus) : -1;
  const fRing = fi >= 0 ? rings[fi]! : null;
  const fIdx = fi >= 0 ? (zones[fi] as DesignZone & { idx?: number }).idx : undefined;
  const all = fRing ? fRing : [...rings.flat(), ...(out ?? [])];
  if (!all.length) return <div style={{ height: 120 }} />;
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  const m = fRing ? 1.2 : 0;   // a little of the surroundings around a zoomed flat
  const minX = Math.min(...xs) - m, maxX = Math.max(...xs) + m, minY = Math.min(...ys) - m, maxY = Math.max(...ys) + m;
  const W = 900, pad = 8, side = 56;
  const s = Math.min((W - 2 * pad - side) / Math.max(1, maxX - minX), fRing ? 460 / Math.max(1, maxY - minY) : Infinity);
  const H = Math.max(120, (maxY - minY) * s + 2 * pad);
  const ox = Math.max(0, ((W - 2 * pad - side) - (maxX - minX) * s) / 2);   // a zoomed flat sits in the middle
  const X = (p: [number, number]) => pad + ox + (p[0] - minX) * s, Y = (p: [number, number]) => H - pad - (p[1] - minY) * s;
  const P = (p: [number, number]) => `${X(p)},${Y(p)}`;
  const half = gridM / 2, ga = (gridAngle * Math.PI) / 180, gu: [number, number] = [Math.cos(ga), Math.sin(ga)], gv: [number, number] = [-gu[1], gu[0]];
  const corners = (q: [number, number]) => ([[-half, -half], [half, -half], [half, half], [-half, half]] as [number, number][])
    .map(([du, dv]) => P(R([q[0] + du * gu[0] + dv * gv[0], q[1] + du * gu[1] + dv * gv[1]]))).join(" ");
  const sc = view ? SCALES[view] : null;
  const shown = (g: Grid) => fIdx === undefined || g.zone_index === fIdx;
  const label = (g: Grid): string | null => {
    if (!values || !view) return null;
    const vs = [...(values[g.id] ?? [])].sort((p, q) => p - q);
    const med = vs.length ? vs[Math.floor(vs.length / 2)]! : null;
    if (view === "df") { const sh = summary?.[g.id]?.df_share_1pct; return sh == null ? null : `${Math.round(sh)} %${sh >= 50 ? " ✓" : ""}`; }
    if (view === "da") { const v = summary?.[g.id]?.sda; return v == null ? null : `${Math.round(v)} %`; }
    if (view === "sunnow") { const lit = vs.filter((x) => x >= 50).length; return lit ? `${Math.round((100 * lit) / vs.length)} % ${t("in sun")}` : null; }
    if (view === "radyear") { const mean = vs.reduce((p, q) => p + q, 0) / Math.max(1, vs.length); return `${fmt(mean)} kWh/m²`; }
    return med == null ? null : `${fmt(med, sc!.digits)} ${sc!.unit}`;
  };
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!values || !sc) return;
    const box = e.currentTarget.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * W, sy = ((e.clientY - box.top) / box.height) * H;
    let best: { d: number; text: string } | null = null;
    for (const g of grids) {
      const vs = values[g.id]; if (!vs) continue;
      g.sensors.forEach((q, i) => {
        const r = R(q), d = Math.hypot(X(r) - sx, Y(r) - sy);
        if (d < 0.5 * s && (!best || d < best.d)) best = { d, text: `${fmt(vs[i]!, sc.digits)} ${sc.unit} · ${g.kind}` };
      });
    }
    setHover(best ? { x: e.clientX - box.left, y: e.clientY - box.top, text: (best as { text: string }).text } : null);
  };
  return (
    <div style={{ position: "relative" }} onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} onMouseMove={onMove}>
        {zones.map((z, i) => {
          const apt = /ROK/i.test(z.kind);
          const f = zoneFill?.(z, keys[i]!) ?? (apt ? "#f6f5f1" : "#ecebe6");
          return (
            <polygon key={i} points={rings[i]!.map(P).join(" ")} fill={f} stroke="#ffffff" strokeWidth={0.6}
              style={{ cursor: onPickZone && apt ? "pointer" : "default" }} onClick={() => apt && onPickZone?.(keys[i]!)}
              onMouseMove={zoneFill ? (e) => {
                const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                const lab = zoneLabel?.(z, keys[i]!);
                setHover({ x: e.clientX - box.left, y: e.clientY - box.top, text: `${z.kind}${lab ? ` · ${lab}` : ""}` });
              } : undefined} />
          );
        })}
        {values && sc && grids.filter(shown).map((g) => (values[g.id] ?? []).map((v, i) => (
          <polygon key={`${g.id}-${i}`} points={corners(g.sensors[i]!)} fill={sc.ramp[bin(view!, v)]} stroke="none" style={{ pointerEvents: "none" }} />
        )))}
        <PlanInterior items={inside} R={R} P={P} s={s} />
        {out && <polygon points={out.map(P).join(" ")} fill="none" stroke="#2b2925" strokeWidth={Math.max(2, 0.35 * s)} style={{ pointerEvents: "none" }} />}
        {selected && zones.map((z, i) => keys[i] === selected && (
          <polygon key={`sel${i}`} points={rings[i]!.map(P).join(" ")} fill="none" stroke="#0b0b0b" strokeWidth={3} style={{ pointerEvents: "none" }} />))}
        {/* A zoomed flat: the rest of the floor dimmed. */}
        {fRing && <path d={`M0,0H${W}V${H}H0Z M${fRing.map(P).join(" L")}Z`} fill="#ffffff" fillOpacity={0.72} fillRule="evenodd" style={{ pointerEvents: "none" }} />}
        {values && view && grids.filter(shown).map((g) => {
          const txt = label(g); if (!txt) return null;
          const r = g.sensors.map(R);
          const cx = r.reduce((q, p) => q + p[0], 0) / r.length, cy = r.reduce((q, p) => q + p[1], 0) / r.length;
          return (
            <text key={g.id} x={X([cx, cy])} y={Y([cx, cy]) + 4} textAnchor="middle" fontSize="12" fontWeight={600}
              fill="#16211f" stroke="#ffffff" strokeWidth={3} paintOrder="stroke" style={{ pointerEvents: "none", fontVariantNumeric: "tabular-nums" }}>{txt}</text>
          );
        })}
        {zoneLabel && zones.map((z, i) => {
          if (fi >= 0 && i !== fi) return null;
          const txt = zoneLabel(z, keys[i]!); if (!txt) return null;
          const r = rings[i]!;
          const cx = r.reduce((q, p) => q + p[0], 0) / r.length, cy = r.reduce((q, p) => q + p[1], 0) / r.length;
          return (
            <text key={`zl${i}`} x={X([cx, cy])} y={Y([cx, cy]) + 4} textAnchor="middle" fontSize="12" fontWeight={600}
              fill="#16211f" stroke="#ffffff" strokeWidth={3} paintOrder="stroke" style={{ pointerEvents: "none", fontVariantNumeric: "tabular-nums" }}>{txt}</text>
          );
        })}
        {/* North and, at a moment, where the sun stands. */}
        <g transform={`translate(${W - 26}, 28)`} style={{ pointerEvents: "none" }}>
          <circle r={20} fill="#ffffff" stroke="#d4d1c7" />
          {(() => { const n = turn([0, 1]); return <text x={n[0] * 12} y={-n[1] * 12 + 3} fontSize="9" textAnchor="middle" fill="#55524b" fontWeight={600}>N</text>; })()}
          {sun != null && (() => {
            const ar = (sun * Math.PI) / 180, d = turn([Math.sin(ar), Math.cos(ar)]), sx = d[0] * 15, sy = -d[1] * 15;
            return <><line x1={0} y1={0} x2={sx} y2={sy} stroke="#c98500" strokeWidth={1.2} /><circle cx={sx} cy={sy} r={4.5} fill="#eda100" stroke="#ffffff" /></>;
          })()}
        </g>
      </svg>
      {hover && (
        <div style={{ position: "absolute", left: hover.x + 12, top: hover.y + 10, pointerEvents: "none", background: "rgba(22,33,31,0.9)",
          color: "#fff", fontSize: 11.5, padding: "3px 7px", whiteSpace: "nowrap", zIndex: 2 }}>{hover.text}</div>
      )}
      {empty && <div style={{ textAlign: "center", fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
        {running ? t("Simulating…") : emptyText ?? <><Sun size={12} style={{ verticalAlign: -2 }} /> {t("Simulate this floor to colour the plan")}</>}</div>}
    </div>
  );
}

const KEY_NOTE: Partial<Record<View, string>> = {
  df: "Blue: darker than Boverket's level · yellow: enough daylight. ✓ on a home = at least half its floor reaches 1 % - it meets the rule.",
  da: "Blue: lamps needed most of the day · yellow: daylight is enough most of the day.",
  lux: "Blue: too dark to read by · yellow: good daylight; deep yellow: very bright (glare).",
  sunyear: "Blue: little or no direct sun · yellow: a lot of sun.",
  sunday: "Blue: little or no direct sun that day · yellow: hours of sun.",
  sunnow: "Blue: shade · yellow: direct sun.",
};

function Key({ view }: { view: View }) {
  const t = useT();
  const sc = SCALES[view];
  return (
    <div style={{ marginTop: 10, fontSize: 11.5, color: "var(--ink-2)" }}>
      <div style={{ marginBottom: 4, fontWeight: 600 }}>{t(sc.title)}</div>
      {KEY_NOTE[view] && <div style={{ marginBottom: 6, color: "var(--muted)" }}>{t(KEY_NOTE[view]!)}</div>}
      <div style={{ display: "flex", flexWrap: "wrap" }}>
        {sc.ramp.map((c, i) => (
          <div key={c} style={{ display: "flex", flexDirection: "column", minWidth: 104 }}>
            <span style={{ height: 12, background: c, marginRight: 2 }} />
            <span style={{ color: "var(--muted)", marginTop: 2 }}>{t(sc.labels[i]!)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Plans of several options side by side (2-3 per row on a wide screen), each with a button to
 *  show it alone at full width and back (2026-12-03). */
export function PlanGrid({ items }: { items: { id: string; header: React.ReactNode; body: React.ReactNode }[] }) {
  const t = useT();
  const [max, setMax] = useState<string | null>(null);
  const shown = max ? items.filter((x) => x.id === max) : items;
  return (
    <div style={{ display: "grid", gridTemplateColumns: max ? "minmax(0, 1fr)" : "repeat(auto-fit, minmax(520px, 1fr))", gap: 12 }}>
      {shown.map((x) => (
        <div key={x.id} style={{ border: "1px solid var(--line)", padding: 8, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div style={{ flex: 1, minWidth: 0 }}>{x.header}</div>
            <button onClick={() => setMax(max ? null : x.id)} title={max ? t("Back to all options") : t("Show this option large")}
              aria-label={max ? t("Back to all options") : t("Show this option large")}
              style={{ border: "1px solid var(--line-strong)", background: "#fff", cursor: "pointer", padding: "2px 5px", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, color: "var(--ink-2)" }}>
              {max ? <><Minimize2 size={13} /> {t("All options")}</> : <Maximize2 size={13} />}
            </button>
          </div>
          {x.body}
        </div>
      ))}
    </div>
  );
}
