/* Step 3 "Apartment by apartment" (2026-12-02): the detailed EnergyPlus model -
   one zone per apartment, real windows, balconies and surroundings as shading -
   for every design option side by side. Pick a building and a floor, see each
   apartment on the plan coloured by heating, summer heat, cooling or sun, and
   open an apartment to see how it feels inside. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Play, Loader2, Info } from "lucide-react";
import { useT } from "@planner/i18n";
import { api, type DesignInterior, type UnitBuildingResult, type UnitZoneResult, type UnitsJob, type ApartmentJob, type UnitRcResult } from "@planner/api/client";
import type { NewDevState } from "@planner/store/wizard";
import { useSurroundings } from "./surroundings";
import { buildUnitsPayload, unitBuildings } from "./unitsPayload";
import { upgradePilot, usePilotInterior } from "../pilots";
import { forwardVariants } from "./energyRules";
import { AnalysisPlan, PlanGrid } from "./DaylightPanel";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import { Card, SectionTitle, Notice, fmt, inputStyle } from "./shared";

type Measure = "heating" | "airing" | "closed" | "cooling" | "sun" | "radiation";
const MEASURES: { id: Measure; label: string; unit: string; get: (z: UnitZoneResult) => number | null; note: string }[] = [
  { id: "airing", label: "Hours above 26 °C, with airing", unit: "h", get: (z) => z.hours_over_26_airing,
    note: "May-September, residents open windows when it is warmer inside than out. 26 °C is the Public Health Agency's guide value for indoor temperature." },
  { id: "closed", label: "Hours above 26 °C, windows closed", unit: "h", get: (z) => z.hours_over_26_closed,
    note: "May-September with windows kept shut: the worst case, showing how much depends on airing or shading." },
  { id: "heating", label: "Heating", unit: "kWh/m²", get: (z) => z.heating_kwh_m2,
    note: "Space heating for a year, per m² of the apartment, to keep 21 °C." },
  { id: "cooling", label: "Cooling to keep 26 °C", unit: "kWh/m²", get: (z) => z.cooling_kwh_m2,
    note: "The cooling the apartment would need May-September to stay at 26 °C. Run it with a future-climate weather file to see future cooling demand." },
  { id: "sun", label: "Sun on the spring equinox", unit: "h", get: (z) => z.sun_hours_equinox,
    note: "Hours of direct sun on 20 March on the apartment's sunniest window, with balconies, the other houses, surroundings and trees shading." },
  { id: "radiation", label: "Solar on the windows", unit: "kWh/m²", get: (z) => z.window_radiation_kwh_m2,
    note: "Average yearly sunlight falling on the apartment's windows." },
];
/* One-hue ramp, light → dark = low → high (dataviz reference blue). */
const RAMP = ["#cde2fb", "#9ec5f4", "#6da7ec", "#3987e5", "#256abf", "#184f95"];
const shade = (x: number) => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.floor(x * RAMP.length * 0.999)))]!;
const inkOn = (c: string) => (RAMP.indexOf(c) >= 3 ? "#ffffff" : "#0b0b0b");

export default function UnitsPanel({ nd, update, cityId, embedded }: {
  nd: NewDevState; update: (p: Partial<NewDevState>) => void; cityId: string;
  /** Inside the Step 3 analysis card (2026-12-03): building and floor picked there; plans laid
   *  along the building, one per option; only the heating and summer measures. */
  embedded?: { building: NewDevBuilding; floor: number; selected?: string | null; onSelect?: (key: string | null) => void; zoom?: boolean };
}) {
  const t = useT();
  const { buildings } = nd;
  const variants = forwardVariants(nd.variants);           // the options taken forward in Step 2
  // Older saves of the pilot lack the apartments: add them from the model.
  useEffect(() => { const up = upgradePilot(nd); if (up) update({ ...up, sim: nd.sim }); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  const mb = unitBuildings(buildings);
  const surround = useSurroundings(buildings, (nd.demolished ?? []).map((d) => d.key), cityId);
  // The weather file is kept in the project so the report fetches the same results (2026-12-04).
  const [typical, setTypical] = useState<string>("");
  const weather = nd.unitsWeather || typical;
  const setWeather = (w: string) => update({ unitsWeather: w === typical ? undefined : w });
  const [files, setFiles] = useState<{ file: string; typical: boolean; future: boolean }[]>([]);
  useEffect(() => { api.newDevUnitsWeather().then((r) => { setFiles(r.files); setTypical(r.typical); }).catch(() => {}); }, []);
  /** Remember an apartment that has results, for the report. */
  const noteApartment = (buildingId: string, zoneIndex: number) => {
    const runs = nd.apartmentRuns ?? [];
    if (runs.some((r) => r.buildingId === buildingId && r.zoneIndex === zoneIndex)) return;
    update({ apartmentRuns: [...runs, { buildingId, zoneIndex }].slice(-80) });
  };

  const payload = useMemo(() => (weather && surround.status !== "loading"
    ? buildUnitsPayload(buildings, variants, nd.placements, surround.data, weather) : null),
  [buildings, variants, nd.placements, surround.data, surround.status, weather]);
  const sig = payload ? JSON.stringify(payload) : "";

  const [job, setJob] = useState<{ id: string; state: UnitsJob } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const poll = useRef(0);
  const follow = (id: string) => {
    window.clearTimeout(poll.current);
    const tick = () => api.newDevUnitsJob(id).then((s) => {
      setJob({ id, state: s });
      if (s.status === "running") poll.current = window.setTimeout(tick, 2500);
      if (s.status === "error") setErr(s.error ?? "failed");
    }).catch((e) => setErr(String(e)));
    tick();
  };
  // Earlier results for exactly these inputs come straight from the server's cache.
  useEffect(() => {
    if (!payload) return;
    setJob(null); setErr(null);
    api.newDevUnitsRun({ ...payload, only_cached: true })
      .then((r) => { if (r.status !== "none") follow(r.job); })
      .catch(() => {});
    return () => window.clearTimeout(poll.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  const run = () => {
    if (!payload) return;
    setErr(null);
    api.newDevUnitsRun(payload).then((r) => follow(r.job)).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };
  const running = job?.state.status === "running";
  const results = job?.state.status === "done" ? job.state.result?.results ?? null : null;

  /* ── Picking ── */
  const [bidState, setBid] = useState<string | null>(null);
  const bid = embedded?.building.id ?? bidState;
  const b = mb.find((x) => x.id === bid) ?? mb[0];
  // The model's walls, doors, stairs … for drawing the plans (loaded with the page, never saved).
  const withInside = usePilotInterior(mb);
  const inside = (embedded?.building ?? withInside.find((x) => x.id === b?.id))?.model?.interior ?? [];
  const floors = useMemo(() => [...new Set((b?.model?.zones ?? []).filter((z) => z.floor != null).map((z) => z.floor!))].sort((x, y) => x - y), [b]);
  const [floorState, setFloor] = useState<number | null>(null);
  const floor = embedded?.floor ?? floorState;
  const fl = floor != null && floors.includes(floor) ? floor : floors[0] ?? null;
  // In the analysis card the plans are always coloured by heating (2026-12-04, user): a single
  // apartment's run gives every measure at once in its table, so a measure picker only confused.
  const [measure, setMeasure] = useState<Measure>(embedded ? "heating" : "airing");
  const M = MEASURES.find((m) => m.id === measure)!;
  const [selState, setSelState] = useState<string | null>(null);   // "<room name>#<n>"
  const sel = embedded?.onSelect ? embedded.selected ?? null : selState;
  const setSel = (k: string | null) => (embedded?.onSelect ? embedded.onSelect(k) : setSelState(k));

  /* ── One apartment: EnergyPlus (all options, 4 runs each) + RC, in about 20 s ── */
  const [aptJob, setAptJob] = useState<{ key: string; id: string; state: ApartmentJob } | null>(null);
  const aptPoll = useRef(0);
  const followApt = (key: string, id: string) => {
    window.clearTimeout(aptPoll.current);
    const tick = () => api.newDevUnitsJob<ApartmentJob>(id).then((s) => {
      setAptJob({ key, id, state: s });
      if (s.status === "running") aptPoll.current = window.setTimeout(tick, 1500);
      if (s.status === "error") setErr(s.error ?? "failed");
    }).catch((e) => setErr(String(e)));
    tick();
  };
  const aptPayload = (bidNow: string, idx: number, onlyCached = false) =>
    payload ? { ...payload, target: { building_id: bidNow, zone_index: idx }, ...(onlyCached ? { only_cached: true } : {}) } : null;
  // Picking an apartment shows its earlier single-apartment results at once, if any.
  const bNow = mb.find((x) => x.id === bid) ?? mb[0];
  const zonesNow = (bNow?.model?.zones ?? []).map((z, idx) => ({ ...z, idx }));
  const floorsNow = [...new Set(zonesNow.filter((z) => z.floor != null).map((z) => z.floor!))].sort((x, y) => x - y);
  const flNow = floor != null && floorsNow.includes(floor) ? floor : floorsNow[0] ?? null;
  const idxNow = sel ? zonesNow.filter((z) => z.floor === flNow && z.name === sel.slice(0, sel.lastIndexOf("#")))[Number(sel.slice(sel.lastIndexOf("#") + 1))]?.idx ?? null : null;
  useEffect(() => {
    if (!bNow || idxNow == null || !payload) return;
    const key = `${bNow.id}|${idxNow}|${sig}`;
    const p = aptPayload(bNow.id, idxNow, true);
    if (p) api.newDevUnitsApartment(p).then((r) => { if (r.status !== "none") { followApt(key, r.job); noteApartment(bNow.id, idxNow); } }).catch(() => {});
    return () => window.clearTimeout(aptPoll.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bNow?.id, idxNow, sig]);
  const runApartment = () => {
    if (!bNow || idxNow == null) return;
    const p = aptPayload(bNow.id, idxNow);
    if (!p) return;
    setErr(null);
    noteApartment(bNow.id, idxNow);
    api.newDevUnitsApartment(p).then((r) => followApt(`${bNow.id}|${idxNow}|${sig}`, r.job)).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };

  if (!mb.length) {
    return (
      <Card>
        <SectionTitle>{t("Apartment by apartment")}</SectionTitle>
        <Notice>{t("The apartment-by-apartment simulation needs a design model with rooms and windows (a Rhino model with named apartments, like the Jättesten pilot). Drawn or block buildings are simulated as whole buildings below.")}</Notice>
      </Card>
    );
  }

  const perOpt = (oid: string): UnitBuildingResult | null => (results && b ? results[oid]?.[b.id] ?? null : null);
  const floorZones = (oid: string) => (perOpt(oid)?.zones ?? []).filter((z) => z.floor === fl);
  // One colour scale across the options, so the plans compare directly.
  const vals = variants.flatMap((v) => floorZones(v.id).filter((z) => z.apartment).map((z) => M.get(z))).filter((x): x is number => x != null);
  const lo = vals.length ? Math.min(...vals) : 0, hi = vals.length ? Math.max(...vals) : 1;
  const norm = (x: number) => (hi > lo ? (x - lo) / (hi - lo) : 0.5);
  const geomZones = (b?.model?.zones ?? []).map((z, idx) => ({ ...z, idx })).filter((z) => z.floor === fl);
  const rot = nd.placements?.[b?.model?.source ?? ""]?.rotation ?? 0;
  // What stands on this floor: its own walls, fittings and stair flights, plus shafts and lifts that
  // run through every storey.
  const floorInside = inside.filter((it) => it.floor === fl || (it.floor == null && !it.attic && ["lift", "liftcar", "shaft"].includes(it.k)));
  const outline = b?.model?.local ?? null;

  // sel = "<room name>#<n>": the n-th room of that name on the floor (identical flats share a name).
  const selName = sel ? sel.slice(0, sel.lastIndexOf("#")) : null;
  const selN = sel ? Number(sel.slice(sel.lastIndexOf("#") + 1)) : 0;
  const selIdx = selName != null ? geomZones.filter((z) => z.name === selName)[selN]?.idx ?? null : null;
  const fromBuilding = (oid: string) => (selName != null ? floorZones(oid).filter((z) => z.name === selName)[selN] ?? null : null);
  const aptRes = aptJob?.state.status === "done" && aptJob.key === `${b?.id}|${selIdx}|${sig}` ? aptJob.state.result?.results ?? null : null;
  const epOf = (oid: string) => aptRes?.[oid]?.ep ?? fromBuilding(oid);
  const rcOf = (oid: string) => aptRes?.[oid]?.rc ?? null;
  const aptRunning = aptJob?.state.status === "running" && aptJob.key === `${b?.id}|${selIdx}|${sig}`;

  if (embedded) {
    const used = new Map<string, number>();
    const keyOf = new Map(geomZones.map((z) => { const k = used.get(z.name) ?? 0; used.set(z.name, k + 1); return [z.idx, k] as const; }));
    const valueOf = (oid: string, z: { name: string; kind: string; idx?: number }) => {
      if (!/ROK/i.test(z.kind) || !results) return null;
      const r = floorZones(oid).filter((x) => x.name === z.name)[keyOf.get(z.idx ?? -1) ?? 0] ?? null;
      return r ? M.get(r) : null;
    };
    return (
      <div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end", marginBottom: 10 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--muted)" }}>
            {t("Weather")}
            <select value={weather} onChange={(e) => setWeather(e.target.value)} style={{ ...inputStyle, padding: "6px 8px", width: 300 }}>
              {files.filter((f) => /goteborg|gothenburg/i.test(f.file)).map((f) => (
                <option key={f.file} value={f.file}>{weatherLabel(f, t)}</option>
              ))}
            </select>
          </label>
          <button className="ft-btn" onClick={run} disabled={!payload || running} style={{ padding: "6px 12px", marginLeft: "auto" }}
            title={t("{o} options × {b} buildings × 4 runs (a heating year; summer with windows closed, with airing, and with cooling). About 15 minutes; results are kept.", { o: variants.length, b: mb.length })}>
            {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            {results ? t("Colour all apartments again") : t("Colour all apartments (whole building, ~15 min)")}
          </button>
        </div>
        {running && (
          <div style={{ height: 6, background: "var(--line)", overflow: "hidden", marginBottom: 10 }}>
            <div style={{ width: `${(100 * (job!.state.done || 0)) / Math.max(1, job!.state.total)}%`, height: "100%", background: "var(--accent)", transition: "width .4s" }} />
          </div>
        )}
        {err && <Notice tone="error">{err}</Notice>}
        <div style={{ fontSize: 12, color: "var(--muted)", display: "flex", gap: 6, alignItems: "flex-start", marginBottom: 8 }}>
          <Info size={13} style={{ marginTop: 2, flexShrink: 0 }} />
          <span>{t("Click an apartment and run it: every option is simulated for heating, summer heat and cooling at once (about 20 seconds), and all results appear in the table below the plans. \"Colour all apartments\" runs every apartment in the building (about 15 minutes) and colours the plans by heating per m².")}</span>
        </div>
        <PlanGrid items={variants.map((v) => ({
          id: v.id,
          header: (
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
              <span style={{ width: 9, height: 9, borderRadius: 99, background: v.color }} />{v.name}
            </div>
          ),
          body: (
            <AnalysisPlan zones={geomZones} inside={floorInside} outline={outline} rot={rot} empty={!results}
              emptyText={t("Click an apartment to simulate it, or colour all apartments")}
              selected={sel} onPickZone={(k) => setSel(k)} focus={embedded.zoom ? sel : null}
              zoneFill={(z) => { const x = valueOf(v.id, z); return x == null ? null : shade(norm(x)); }}
              zoneLabel={(z) => { const x = valueOf(v.id, z); return x == null ? null : `${fmt(x)} ${M.unit}`; }} />
          ),
        }))} />
        {results && vals.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--muted)", marginTop: 8 }}>
            <span>{fmt(lo)} {M.unit}</span>
            <span style={{ display: "flex" }}>{RAMP.map((c) => <span key={c} style={{ width: 26, height: 10, background: c }} />)}</span>
            <span>{fmt(hi)} {M.unit}</span>
            <span style={{ marginLeft: 8 }}>{t("Grey: stairwells and shared rooms.")}</span>
          </div>
        )}
        {sel && (
          <ApartmentCard name={`${b!.name} · ${selName}`} variants={variants} ep={epOf} rc={rcOf}
            weeks={(aptRes ? aptRes[variants[0]!.id]?.weeks : perOpt(variants[0]!.id)?.weeks) ?? null}
            running={aptRunning} progress={aptRunning ? [aptJob!.state.done, aptJob!.state.total] : null}
            onRun={runApartment} canRun={!!payload && selIdx != null} hasOwnRun={!!aptRes} />
        )}
      </div>
    );
  }

  return (
    <Card>
      <SectionTitle right={
        <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{t("EnergyPlus, one zone per apartment · Swedish user values (Sveby)")}</span>}>
        {t("Apartment by apartment")}
      </SectionTitle>

      {/* Run */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end", marginBottom: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--muted)" }}>
          {t("Weather")}
          <select value={weather} onChange={(e) => setWeather(e.target.value)} style={{ ...inputStyle, padding: "6px 8px", width: 320 }}>
            {files.filter((f) => /goteborg|gothenburg/i.test(f.file)).map((f) => (
              <option key={f.file} value={f.file}>{weatherLabel(f, t)}</option>
            ))}
          </select>
        </label>
        <span style={{ fontSize: 12.5, color: "var(--ink-2)", maxWidth: 420, paddingBottom: 6 }}>
          {t("Pick a building and a floor, click an apartment and run it: every option in EnergyPlus and the RC model, in about 20 seconds.")}
        </span>
        <button className="ft-btn" onClick={run} disabled={!payload || running} style={{ padding: "6px 12px", marginLeft: "auto" }}
          title={t("{o} options × {b} buildings × 4 runs (a heating year; summer with windows closed, with airing, and with cooling). About 15 minutes; results are kept.", { o: variants.length, b: mb.length })}>
          {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
          {results ? t("Colour all apartments again") : t("Colour all apartments (whole building, ~15 min)")}
        </button>
        {running && <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("Simulating {d} of {n} runs - about 15 minutes in all; you can keep working.", { d: job!.state.done, n: job!.state.total })}</span>}
      </div>
      {running && (
        <div style={{ height: 6, borderRadius: 3, background: "var(--line)", overflow: "hidden", marginBottom: 12 }}>
          <div style={{ width: `${(100 * (job!.state.done || 0)) / Math.max(1, job!.state.total)}%`, height: "100%", background: "var(--accent)", transition: "width .4s" }} />
        </div>
      )}
      {err && <Notice tone="error">{err}</Notice>}
      {surround.status === "error" && <Notice tone="warn">{t("The surroundings could not be loaded, so they will not shade the apartments.")}</Notice>}

      {/* Building / floor / measure */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center", margin: "6px 0 10px" }}>
        <Segmented items={mb.map((x) => ({ id: x.id, label: x.name }))} value={b!.id} onChange={(id) => { setBid(id); setSel(null); }} />
        <Segmented items={floors.map((f) => ({ id: String(f), label: t("Floor {n}", { n: f }) }))} value={String(fl)} onChange={(f) => { setFloor(Number(f)); setSel(null); }} />
        <select value={measure} onChange={(e) => setMeasure(e.target.value as Measure)} style={{ ...inputStyle, padding: "6px 8px", width: 270 }}>
          {MEASURES.map((m) => <option key={m.id} value={m.id}>{t(m.label)}</option>)}
        </select>
      </div>
      <div style={{ fontSize: 12, color: "var(--muted)", display: "flex", gap: 6, alignItems: "flex-start", marginBottom: 8 }}>
        <Info size={13} style={{ marginTop: 2, flexShrink: 0 }} /> {t(M.note)}
      </div>

      {/* One plan per option, same scale */}
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(3, variants.length)}, minmax(0, 1fr))`, gap: 12 }}>
        {variants.map((v) => (
          <div key={v.id} style={{ border: "1px solid var(--line)", borderRadius: 6, padding: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, marginBottom: 4 }}>
              <span style={{ width: 9, height: 9, borderRadius: 99, background: v.color }} />{v.name}
            </div>
            <FloorPlan zones={geomZones} inside={floorInside} outline={outline} rot={rot} results={floorZones(v.id)} value={M.get} unit={M.unit}
              color={(x) => shade(norm(x))} selected={sel} onPick={setSel} empty={!results} />
          </div>
        ))}
      </div>
      {results && vals.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--muted)", marginTop: 8 }}>
          <span>{fmt(lo)} {M.unit}</span>
          <span style={{ display: "flex" }}>{RAMP.map((c) => <span key={c} style={{ width: 26, height: 10, background: c }} />)}</span>
          <span>{fmt(hi)} {M.unit}</span>
          <span style={{ marginLeft: 8 }}>{t("Grey: stairwells and shared rooms. Click an apartment to see how it feels inside.")}</span>
        </div>
      )}

      {/* The chosen apartment */}
      {sel && (
        <ApartmentCard name={`${b!.name} · ${selName}`} variants={variants} ep={epOf} rc={rcOf}
          weeks={(aptRes ? aptRes[variants[0]!.id]?.weeks : perOpt(variants[0]!.id)?.weeks) ?? null}
          running={aptRunning} progress={aptRunning ? [aptJob!.state.done, aptJob!.state.total] : null}
          onRun={runApartment} canRun={!!payload && selIdx != null} hasOwnRun={!!aptRes} />
      )}
    </Card>
  );
}

/** "…Landvetter.AP_EC-Earth3_ssp245_2080.epw" → "Future climate 2080 · SSP2-4.5 (EC-Earth3, Landvetter)". */
export function weatherLabel(f: { file: string; typical: boolean; future: boolean }, t: (s: string, v?: Record<string, string | number>) => string): string {
  if (f.typical) return t("Gothenburg, typical year (2009-2023)");
  const m = f.file.match(/_([A-Za-z0-9-]+)_ssp(\d)(\d)(\d)_(\d{4})/i);
  if (m) return t("Future climate {y} · SSP{a}-{b}.{c} ({model}, Landvetter)", { y: m[5]!, a: m[2]!, b: m[3]!, c: m[4]!, model: m[1]! });
  const y = f.file.match(/TMYx\.(\d{4}-\d{4})/);
  return y ? t("Typical year {y} ({place})", { y: y[1]!, place: /Landvetter/i.test(f.file) ? "Landvetter" : "Gothenburg" }) : f.file;
}

export function Segmented({ items, value, onChange }: { items: { id: string; label: string }[]; value: string; onChange: (id: string) => void }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap" }}>
      {items.map((it, i) => (
        <button key={it.id} onClick={() => onChange(it.id)}
          style={{ padding: "5px 11px", fontSize: 12.5, fontWeight: 600, cursor: "pointer", marginLeft: i ? -1 : 0,
            border: "1px solid var(--line-strong)", borderRadius: i === 0 ? "5px 0 0 5px" : i === items.length - 1 ? "0 5px 5px 0" : 0,
            background: it.id === value ? "var(--accent)" : "#fff", color: it.id === value ? "#fff" : "var(--ink-2)" }}>{it.label}</button>
      ))}
    </div>
  );
}

/* ── The model's interior drawn like an architect's plan: cut walls solid, fittings outlined,
   stairs with their treads and an arrow up, lifts crossed ── */
const PLAN_STYLE: Record<DesignInterior["k"], { fill: string; stroke: string; w: number }> = {
  wall: { fill: "#3a3733", stroke: "none", w: 0 }, party: { fill: "#1f1d1a", stroke: "none", w: 0 },
  door: { fill: "#ffffff", stroke: "#8a847a", w: 0.5 }, kitchen: { fill: "#ddd6c7", stroke: "#8a847a", w: 0.5 },
  storage: { fill: "#ebe6db", stroke: "#a39d92", w: 0.4 }, landing: { fill: "#e4e1d9", stroke: "#8a847a", w: 0.5 },
  flight: { fill: "#e4e1d9", stroke: "#8a847a", w: 0.5 }, stairrail: { fill: "#5d5850", stroke: "none", w: 0 },
  lift: { fill: "#ffffff", stroke: "#3a3733", w: 0.8 }, liftcar: { fill: "none", stroke: "#3a3733", w: 0.5 },
  shaft: { fill: "#b5afa3", stroke: "#3a3733", w: 0.5 },
};
const PLAN_ORDER: DesignInterior["k"][] = ["storage", "kitchen", "landing", "flight", "shaft", "lift", "liftcar", "door", "stairrail", "wall", "party"];

export function PlanInterior({ items, R, P, s }: { items: DesignInterior[]; R: (p: [number, number]) => [number, number]; P: (p: [number, number]) => string; s: number }) {
  const xy = (q: [number, number]) => P(q).split(",").map(Number) as [number, number];
  const sorted = [...items].sort((a, b) => PLAN_ORDER.indexOf(a.k) - PLAN_ORDER.indexOf(b.k));
  return (
    <g style={{ pointerEvents: "none" }}>
      {sorted.map((it, i) => {
        const ring = it.ring.map(R);
        const st = PLAN_STYLE[it.k];
        const poly = <polygon key={i} points={ring.map(P).join(" ")} fill={st.fill} stroke={st.stroke} strokeWidth={st.w} />;
        if (it.k === "lift" && ring.length >= 4) {
          // A lift shaft is drawn crossed.
          const [a, , c] = ring, b = ring[1]!, d = ring[3]!;
          return <g key={i}>{poly}<line x1={xy(a!)[0]} y1={xy(a!)[1]} x2={xy(c!)[0]} y2={xy(c!)[1]} stroke="#3a3733" strokeWidth={0.5} />
            <line x1={xy(b)[0]} y1={xy(b)[1]} x2={xy(d)[0]} y2={xy(d)[1]} stroke="#3a3733" strokeWidth={0.5} /></g>;
        }
        if (it.k === "flight" && it.up) {
          // Treads across the flight (every ~28 cm) and an arrow pointing up the stairs.
          const u = R(it.up), v: [number, number] = [-u[1], u[0]];
          const us = ring.map((q) => q[0] * u[0] + q[1] * u[1]), vs = ring.map((q) => q[0] * v[0] + q[1] * v[1]);
          const u0 = Math.min(...us), u1 = Math.max(...us), v0 = Math.min(...vs), v1 = Math.max(...vs);
          const at = (uu: number, vv: number): [number, number] => xy([u[0] * uu + v[0] * vv, u[1] * uu + v[1] * vv]);
          const n = Math.max(2, Math.round((u1 - u0) / 0.28));
          const vm = (v0 + v1) / 2, tip = at(u1 - 0.15, vm), tail = at(u0 + 0.2, vm);
          const hw = Math.min(0.25, (v1 - v0) / 4);
          const w1 = at(u1 - 0.55, vm - hw), w2 = at(u1 - 0.55, vm + hw);
          return (
            <g key={i}>{poly}
              {Array.from({ length: n - 1 }, (_, k) => { const uu = u0 + ((k + 1) * (u1 - u0)) / n; const p1 = at(uu, v0), p2 = at(uu, v1);
                return <line key={k} x1={p1[0]} y1={p1[1]} x2={p2[0]} y2={p2[1]} stroke="#8a847a" strokeWidth={0.4} />; })}
              {s > 4 && <>
                <line x1={tail[0]} y1={tail[1]} x2={tip[0]} y2={tip[1]} stroke="#3a3733" strokeWidth={0.6} />
                <polyline points={`${w1[0]},${w1[1]} ${tip[0]},${tip[1]} ${w2[0]},${w2[1]}`} fill="none" stroke="#3a3733" strokeWidth={0.6} />
              </>}
            </g>
          );
        }
        return poly;
      })}
    </g>
  );
}

/* ── A floor plan: each room outline, north up, apartments coloured by the measure ── */
function FloorPlan({ zones, inside = [], outline, rot, results, value, unit, color, selected, onPick, empty }: {
  zones: { name: string; kind: string; ring: [number, number][] }[]; rot: number; results: UnitZoneResult[];
  /** The model's interior on this floor and the building outline (model frame), drawn over the rooms. */
  inside?: DesignInterior[]; outline?: [number, number][] | null;
  value: (z: UnitZoneResult) => number | null; unit: string; color: (x: number) => string;
  selected: string | null; onPick: (name: string) => void; empty: boolean;
}) {
  const t = useT();
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null);
  const a = (rot * Math.PI) / 180;
  const R = (p: [number, number]): [number, number] => [p[0] * Math.cos(a) + p[1] * Math.sin(a), -p[0] * Math.sin(a) + p[1] * Math.cos(a)];
  const rings = zones.map((z) => z.ring.map(R));
  const out = outline?.length ? outline.map(R) : null;
  const all = [...rings.flat(), ...(out ?? [])];
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  if (!xs.length) return <div style={{ height: 160 }} />;
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const W = 400, pad = 6, s = (W - 2 * pad) / Math.max(1, maxX - minX), H = Math.max(120, (maxY - minY) * s + 2 * pad);
  const P = (p: [number, number]) => `${pad + (p[0] - minX) * s},${H - pad - (p[1] - minY) * s}`;
  // Results by room name, in order (several flats share a name such as "2 ROK - 53.5 m²").
  const used = new Map<string, number>();
  const keyFor = (name: string) => { const k = used.get(name) ?? 0; used.set(name, k + 1); return k; };
  const keys = zones.map((z) => keyFor(z.name));
  const resFor = (name: string, k: number) => results.filter((r) => r.name === name)[k] ?? null;
  return (
    <div style={{ position: "relative" }} onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
        {zones.map((z, i) => {
          const key = `${z.name}#${keys[i]}`;
          const r = resFor(z.name, keys[i]!);
          const apt = /ROK/i.test(z.kind);
          const v = r ? value(r) : null;
          const fill = !apt ? "#ecebe6" : v == null || empty ? "#f6f5f1" : color(v);
          const ring = rings[i]!;
          const cx = ring.reduce((q, p) => q + p[0], 0) / ring.length, cy = ring.reduce((q, p) => q + p[1], 0) / ring.length;
          const isSel = selected === key;
          return (
            <g key={i} style={{ cursor: apt ? "pointer" : "default" }} onClick={() => apt && onPick(key)}
              onMouseMove={(e) => {
                const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                setHover({ x: e.clientX - box.left, y: e.clientY - box.top,
                  text: `${z.kind}${apt && v != null ? ` · ${fmt(v)} ${unit}` : ""}` });
              }}>
              <polygon points={ring.map(P).join(" ")} fill={fill} stroke={isSel ? "#0b0b0b" : "#ffffff"} strokeWidth={isSel ? 2.5 : inside.length ? 0.4 : 1.5} />
              {apt && v != null && !empty && (
                <text x={pad + (cx - minX) * s} y={H - pad - (cy - minY) * s + 4} textAnchor="middle" fontSize="11"
                  fill={inkOn(fill)} style={{ pointerEvents: "none", fontVariantNumeric: "tabular-nums" }}>{fmt(v)}</text>
              )}
            </g>
          );
        })}
        {inside.length > 0 && <PlanInterior items={inside} R={R} P={P} s={s} />}
        {out && <polygon points={out.map(P).join(" ")} fill="none" stroke="#2b2925" strokeWidth={Math.max(2, 0.35 * s)} strokeLinejoin="miter" style={{ pointerEvents: "none" }} />}
        {selected && zones.map((z, i) => `${z.name}#${keys[i]}` === selected && (
          <polygon key={`sel${i}`} points={rings[i]!.map(P).join(" ")} fill="none" stroke="#0b0b0b" strokeWidth={2.5} style={{ pointerEvents: "none" }} />))}
        <text x={W - 10} y={14} fontSize="10" textAnchor="end" fill="#898781">↑ N</text>
      </svg>
      {hover && (
        <div style={{ position: "absolute", left: Math.min(hover.x + 10, 260), top: hover.y + 10, pointerEvents: "none", background: "rgba(22,33,31,0.9)",
          color: "#fff", fontSize: 11.5, padding: "3px 7px", borderRadius: 4, whiteSpace: "nowrap" }}>{hover.text}</div>
      )}
      {empty && <div style={{ position: "absolute", left: 0, right: 0, bottom: 2, textAlign: "center", fontSize: 11.5, color: "var(--muted)", pointerEvents: "none" }}>
        {t("Click an apartment to simulate it")}</div>}
    </div>
  );
}

/* ── One apartment across the options: figures, a plain summary and its warmest week ── */
function ApartmentCard({ name, variants, ep, rc, weeks, running, progress, onRun, canRun, hasOwnRun }: {
  name: string; variants: { id: string; name: string; color: string }[];
  ep: (oid: string) => UnitZoneResult | null; rc: (oid: string) => UnitRcResult | null;
  weeks: UnitBuildingResult["weeks"] | null; running: boolean; progress: [number, number] | null;
  onRun: () => void; canRun: boolean; hasOwnRun: boolean;
}) {
  const t = useT();
  const [mode, setMode] = useState<"airing" | "closed">("airing");
  const [showInputs, setShowInputs] = useState(false);
  const get = ep;
  const first = get(variants[0]!.id);
  const runBar = (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <button className="ft-btn ft-btn-primary" onClick={onRun} disabled={!canRun || running} style={{ padding: "6px 13px" }}>
        {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
        {hasOwnRun ? t("Run this apartment again") : t("Run this apartment")}
      </button>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>
        {running && progress ? t("Simulating… {d} of {n}", { d: progress[0], n: progress[1] })
          : t("Every option: EnergyPlus (a heating year, summer closed / airing / cooling) and the RC model - about 20 seconds.")}
      </span>
    </div>
  );
  if (!first) {
    return (
      <div style={{ marginTop: 16, borderTop: "1px solid var(--line)", paddingTop: 14, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 15, fontWeight: 650 }}>{name}</div>
        {runBar}
      </div>
    );
  }
  type Row = { label: string; v: (z: UnitZoneResult) => number | null; unit: string; d?: number;
               r?: (x: UnitRcResult) => number | null; rcNote?: string; how: string };
  const rows: Row[] = [
    { label: "Heating", v: (z) => z.heating_kwh_m2, unit: "kWh/m²·yr", d: 1, r: (x) => x.heating_kwh_m2,
      how: "A full year with the chosen weather file. The apartment is kept at 21 °C (stairwells 18 °C) and the heat it needs is added up hour by hour, then divided by the apartment's floor area. It counts heat lost through walls, windows, roof, ground, air leakage and ventilation (after heat recovery), minus the free heat from sun, people and appliances (Swedish standard values, Sveby). Neighbouring apartments are assumed to be at the same temperature, so no heat flows between them. Hot water is not included." },
    { label: "Hours above 26 °C, with airing", v: (z) => z.hours_over_26_airing, unit: "h",
      rcNote: "RC opens windows only hour by hour and overstates these hours - not shown",
      how: "1 May to 30 September with the chosen weather file, no heating or cooling. Residents open the windows when it is above 24 °C inside and warmer inside than out (about 3 air changes an hour). Counts the hours when the felt indoor temperature (air and surfaces together) is above 26 °C, the Public Health Agency's guide value. Heat recovery is bypassed in summer, as real units do." },
    { label: "Hours above 26 °C, windows closed", v: (z) => z.hours_over_26_closed, unit: "h", r: (x) => x.hours_over_26_closed,
      how: "The same summer as above, but the windows stay shut and only the ventilation runs: the worst case. The gap to the airing figure shows how much the apartment relies on residents opening windows." },
    { label: "Warmest, with airing", v: (z) => z.max_c_airing, unit: "°C", d: 1,
      how: "The highest felt indoor temperature (air and surfaces together) in any hour of the summer with airing." },
    { label: "Cooling to keep 26 °C", v: (z) => z.cooling_kwh_m2, unit: "kWh/m²", d: 1, r: (x) => x.cooling_kwh_m2,
      how: "1 May to 30 September with the windows closed and an ideal cooler that never lets the apartment go above 26 °C. The heat it has to remove is added up and divided by the floor area. Pick a future-climate weather file to see how cooling needs grow." },
    { label: "Sun on the spring equinox", v: (z) => z.sun_hours_equinox, unit: "h",
      how: "On 20 March, the hours when at least half of a window is in direct sun, with balconies, the other houses, the surroundings and trees casting shade. The apartment's sunniest window is shown." },
    { label: "Solar on the windows", v: (z) => z.window_radiation_kwh_m2, unit: "kWh/m²·yr",
      how: "The sunlight (direct and diffuse) falling on the outside of the apartment's windows over a year, per m² of window, averaged over its windows, with the same shading as above." },
  ];
  /** RC and EnergyPlus heating disagree by more than 20 % (and 3 kWh/m²): worth a look at the inputs. */
  const differs = (oid: string) => {
    const e = ep(oid)?.heating_kwh_m2, r = rc(oid)?.heating_kwh_m2;
    return e != null && r != null && Math.abs(e - r) > Math.max(3, 0.2 * Math.max(e, r));
  };
  const anyRc = variants.some((v) => rc(v.id));
  // Plain-language summary for the first option.
  const air = first.hours_over_26_airing ?? 0, closed = first.hours_over_26_closed ?? 0;
  const feel = air <= 25 ? t("Comfortable in summer as long as residents air the flat") : air <= 100
    ? t("Warm on the hottest days even with airing") : t("Often too warm in summer, even with airing - needs shading or cooling");
  return (
    <div style={{ marginTop: 16, borderTop: "1px solid var(--line)", paddingTop: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div style={{ fontSize: 15, fontWeight: 650 }}>{name}</div>
        <div style={{ marginLeft: "auto" }}>{runBar}</div>
      </div>
      <p style={{ fontSize: 13, color: "var(--ink-2)", margin: "4px 0 10px", lineHeight: 1.5 }}>
        {t("{feel}: {a} hours above 26 °C with airing (windows closed: {c} h). Heating {h} kWh/m² a year. Best window gets {s} h of sun on the spring equinox. ({o})",
          { feel, a: fmt(air), c: fmt(closed), h: fmt(first.heating_kwh_m2 ?? 0, 1), s: fmt(first.sun_hours_equinox ?? 0), o: variants[0]!.name })}
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1.3fr)", gap: 16, alignItems: "start" }}>
        <div>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
          <thead><tr>
            <th style={{ textAlign: "left", padding: "4px 6px", color: "var(--muted)", fontWeight: 600 }} />
            {variants.map((v) => (
              <th key={v.id} style={{ textAlign: "right", padding: "4px 6px", fontWeight: 600 }}>
                <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 99, background: v.color, marginRight: 5 }} />{v.name.split(" · ")[0]}
              </th>
            ))}
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} style={{ borderTop: "1px solid var(--line)" }}>
                <td style={{ padding: "5px 6px", color: "var(--ink-2)" }}>
                  {t(r.label)} <span style={{ color: "var(--muted)" }}>({r.unit})</span> <InfoTip text={t(r.how)} />
                  {anyRc && r.r && <div style={{ fontSize: 11, color: "var(--muted)" }}>{t("RC model")}</div>}
                  {anyRc && r.rcNote && <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(r.rcNote)}</div>}
                </td>
                {variants.map((v) => {
                  const z = get(v.id); const x = z ? r.v(z) : null;
                  const rx = r.r && rc(v.id) ? r.r(rc(v.id)!) : null;
                  const flag = r.label === "Heating" && differs(v.id);
                  return (
                    <td key={v.id} style={{ padding: "5px 6px", textAlign: "right", fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>
                      {x == null ? "—" : fmt(x, r.d ?? 0)}
                      {rx != null && (
                        <div style={{ fontSize: 11, color: flag ? "var(--warn)" : "var(--muted)", whiteSpace: "nowrap" }}
                          title={flag ? t("RC and EnergyPlus differ by more than 20 %: check the apartment's inputs below.") : undefined}>
                          {flag ? "⚠ " : r.label === "Heating" ? "" : "≈ "}{fmt(rx, r.d ?? 0)}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {anyRc && (
          <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6, lineHeight: 1.5 }}>
            {t("Top figure: EnergyPlus (the answer). Small figure: the RC model for the same apartment - close for heating, an indication (≈) for summer. ⚠ = heating differs by more than 20 %.")}{" "}
            <button onClick={() => setShowInputs((s) => !s)} style={{ border: 0, background: "none", padding: 0, color: "var(--accent)", textDecoration: "underline", cursor: "pointer", fontSize: 11.5 }}>
              {showInputs ? t("Hide the RC model's inputs") : t("Show the RC model's inputs")}</button>
            {showInputs && (() => {
              const x = rc(variants[0]!.id)?.inputs;
              if (!x) return null;
              const dirs = Object.entries(x.window_by_direction).filter(([, a]) => a > 0);
              return (
                <div style={{ marginTop: 6, color: "var(--ink-2)" }}>
                  {t("Floor {f} m² · exposed wall {w} m² · windows {g} m² ({dirs}) · {g2} · {r} · thermal mass {m} kJ/m²K", {
                    f: fmt(x.floor_m2, 1), w: fmt(x.exposed_wall_m2, 1), g: fmt(x.window_m2, 1),
                    dirs: dirs.map(([d, a]) => `${t(d)} ${fmt(a, 1)} m², ${t("sun reaching {p} %", { p: fmt(100 * (x.sun_reaching_windows[d] ?? 1)) })}`).join("; "),
                    g2: x.ground ? t("on the ground") : t("no ground floor"), r: x.roof ? t("under the roof") : t("no roof"),
                    m: fmt(x.thermal_mass_j_m2k / 1000) })}
                </div>
              );
            })()}
          </div>
        )}
        </div>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t("The warmest week, indoors")}</span>
            <Segmented items={[{ id: "airing", label: t("With airing") }, { id: "closed", label: t("Windows closed") }]} value={mode} onChange={(m) => setMode(m as "airing" | "closed")} />
          </div>
          <WeekChart outdoor={weeks?.summer?.outdoor ?? null} start={weeks?.summer?.start ?? null}
            series={variants.map((v) => ({ id: v.id, name: v.name.split(" · ")[0]!, color: v.color,
              values: (mode === "airing" ? get(v.id)?.week_summer_airing : get(v.id)?.week_summer_closed) ?? null }))} />
        </div>
      </div>
    </div>
  );
}

/* An ⓘ that explains how a figure is calculated, on hover, focus or tap. */
function InfoTip({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span style={{ position: "relative", display: "inline-flex", verticalAlign: "-2px" }}
      onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button type="button" aria-label={text} onClick={() => setOpen((o) => !o)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        style={{ border: 0, background: "none", padding: 0, cursor: "help", color: "var(--muted)", display: "inline-flex" }}>
        <Info size={13} />
      </button>
      {open && (
        <span role="tooltip" style={{ position: "absolute", left: 0, top: 18, zIndex: 30, width: 300, background: "#fff", color: "var(--ink-2)",
          border: "1px solid var(--line-strong)", padding: "8px 10px", fontSize: 12, lineHeight: 1.5, fontWeight: 400,
          boxShadow: "0 4px 14px rgba(0,0,0,0.12)", whiteSpace: "normal" }}>{text}</span>
      )}
    </span>
  );
}

/* Indoor temperature through the warmest week, one line per option, outdoor dashed, 26 °C marked. */
function WeekChart({ series, outdoor, start }: {
  series: { id: string; name: string; color: string; values: number[] | null }[]; outdoor: number[] | null; start: [number, number, number] | null;
}) {
  const t = useT();
  const [hx, setHx] = useState<number | null>(null);
  const all = [...series.flatMap((s) => s.values ?? []), ...(outdoor ?? []), 26];
  if (all.length < 3) return null;
  const W = 520, H = 210, L = 34, Rm = 58, T = 10, B = 24;
  const yMin = Math.floor(Math.min(...all) - 1), yMax = Math.ceil(Math.max(...all) + 1);
  const X = (i: number) => L + (i / 167) * (W - L - Rm), Y = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const path = (vs: number[]) => vs.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join("");
  const ticks: number[] = []; for (let v = Math.ceil(yMin / 5) * 5; v <= yMax; v += 5) ticks.push(v);
  const day0 = start ? new Date(2001, start[0] - 1, start[1]) : null;
  // Direct labels at the right end, nudged apart.
  const ends = series.filter((s) => s.values?.length).map((s) => ({ s, y: Y(s.values![s.values!.length - 1]!) })).sort((p, q) => p.y - q.y);
  for (let i = 1; i < ends.length; i++) if (ends[i]!.y - ends[i - 1]!.y < 12) ends[i]!.y = ends[i - 1]!.y + 12;
  return (
    <div style={{ position: "relative" }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto" }}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const i = Math.round((((e.clientX - r.left) / r.width) * W - L) / (W - L - Rm) * 167); setHx(i >= 0 && i <= 167 ? i : null); }}
        onMouseLeave={() => setHx(null)}>
        {ticks.map((v) => <g key={v}><line x1={L} x2={W - Rm} y1={Y(v)} y2={Y(v)} stroke="#e1e0d9" /><text x={L - 5} y={Y(v) + 3} fontSize="10" textAnchor="end" fill="#898781">{v}°</text></g>)}
        {Array.from({ length: 8 }, (_, d) => (
          <g key={d}>
            <line x1={X(d * 24)} x2={X(d * 24)} y1={T} y2={H - B} stroke="#efeee9" />
            {d < 7 && <text x={X(d * 24 + 12)} y={H - 8} fontSize="10" textAnchor="middle" fill="#898781">
              {day0 ? new Date(day0.getTime() + d * 864e5).toLocaleDateString("sv-SE", { day: "numeric", month: "short" }) : `${t("Day")} ${d + 1}`}</text>}
          </g>
        ))}
        <line x1={L} x2={W - Rm} y1={Y(26)} y2={Y(26)} stroke="#c3c2b7" strokeDasharray="4 3" />
        <text x={W - Rm + 4} y={Y(26) + 3} fontSize="10" fill="#52514e">26 °C</text>
        {outdoor && <path d={path(outdoor)} fill="none" stroke="#898781" strokeWidth={1.5} strokeDasharray="3 3" />}
        {series.map((s) => s.values && <path key={s.id} d={path(s.values)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />)}
        {ends.map(({ s, y }) => <text key={s.id} x={W - Rm + 4} y={y + 3} fontSize="10.5" fill="#0b0b0b">{s.name}</text>)}
        {hx != null && <line x1={X(hx)} x2={X(hx)} y1={T} y2={H - B} stroke="#52514e" strokeWidth={1} />}
      </svg>
      {hx != null && (
        <div style={{ position: "absolute", left: `${Math.min(70, (X(hx) / W) * 100)}%`, top: 4, pointerEvents: "none", background: "#fff",
          border: "1px solid var(--line)", borderRadius: 4, padding: "4px 7px", fontSize: 11.5, boxShadow: "0 2px 8px rgba(0,0,0,0.08)", whiteSpace: "nowrap" }}>
          <div style={{ color: "var(--muted)" }}>{day0 ? new Date(day0.getTime() + hx * 36e5).toLocaleString("sv-SE", { weekday: "short", hour: "2-digit", minute: "2-digit" }) : hx}</div>
          {series.map((s) => s.values && <div key={s.id}><span style={{ display: "inline-block", width: 8, height: 2, background: s.color, marginRight: 5, verticalAlign: "middle" }} />{s.name}: {fmt(s.values[hx] ?? 0, 1)} °C</div>)}
          {outdoor && <div style={{ color: "var(--muted)" }}>{t("Outdoors")}: {fmt(outdoor[hx] ?? 0, 1)} °C</div>}
        </div>
      )}
      <div style={{ fontSize: 11, color: "var(--muted)" }}>{t("Indoor (operative) temperature, one line per option; dashed grey = outdoors.")}</div>
    </div>
  );
}
