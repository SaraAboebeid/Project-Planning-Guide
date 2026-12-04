/* The report's view of Step 3's detailed analyses (2026-12-04). Nothing is simulated here:
   the report asks the server for the results Step 3 already made for exactly the current
   design (same requests, `only_cached`), so it shows what Step 3 shows and says what is missing.
     - apartments, EnergyPlus: the whole-building run ("Colour all apartments"), if made, and
       every apartment run on its own (nd.apartmentRuns);
     - sun hours, solar radiation and daylight: each floor's Foton run, if made. */
import { useEffect, useMemo, useState } from "react";
import { api, type ApartmentJob, type UnitBuildingResult, type UnitZoneResult, type UnitRcResult, type UnitsJob } from "@planner/api/client";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import type { NewDevState } from "@planner/store/wizard";
import { useSurroundings } from "./surroundings";
import { buildDaylightPayload, buildUnitsPayload, unitBuildings } from "./unitsPayload";
import { usePilotInterior } from "../pilots";
import { forwardVariants } from "./energyRules";

export type Status = "loading" | "done" | "none" | "running" | "error";

export interface ApartmentReport {
  building: NewDevBuilding; zoneIndex: number; name: string; floor: number | null; status: Status;
  results: Record<string, { ep: UnitZoneResult | null; rc: UnitRcResult | null }> | null;
}
export interface LightSummary { sda: number; da_mean: number; df_share_1pct: number | null; sun_hours_median?: number | null; rad_mean?: number | null }
export interface FloorLightReport {
  building: NewDevBuilding; floor: number; status: Status;
  grids: { id: string; name: string; kind: string; m2: number | null }[];
  options: Record<string, Record<string, LightSummary>>;
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
async function postJson<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
/** Follow a job until it is done (cached jobs are done at once; a run still going in Step 3 is waited for). */
async function finish<T extends { status: string }>(get: () => Promise<T>, alive: () => boolean): Promise<T | null> {
  for (let i = 0; i < 400 && alive(); i++) {
    const s = await get();
    if (s.status !== "running") return s;
    await sleep(3000);
  }
  return null;
}

export function useStep3Results(nd: NewDevState, cityId: string) {
  const variants = forwardVariants(nd.variants);
  const surround = useSurroundings(nd.buildings, (nd.demolished ?? []).map((d) => d.key), cityId);
  const ub = useMemo(() => unitBuildings(nd.buildings), [nd.buildings]);
  const mbRaw = usePilotInterior(ub);
  const mb = useMemo(() => [...mbRaw].sort((x, y) => x.name.localeCompare(y.name, "sv", { numeric: true })), [mbRaw]);
  const [typical, setTypical] = useState("");
  useEffect(() => { api.newDevUnitsWeather().then((r) => setTypical(r.typical)).catch(() => setTypical("-")); }, []);
  const weather = nd.unitsWeather || (typical === "-" ? "" : typical);

  const ready = mb.length > 0 && variants.length > 0 && surround.status !== "loading" && !!typical;
  const unitsPayload = useMemo(() => (ready ? buildUnitsPayload(nd.buildings, variants, nd.placements, surround.data, weather) : null),
    [ready, nd.buildings, variants, nd.placements, surround.data, weather]);
  const sig = unitsPayload ? JSON.stringify(unitsPayload) : "";
  const runsKey = JSON.stringify(nd.apartmentRuns ?? []);

  const [whole, setWhole] = useState<{ status: Status; results: Record<string, Record<string, UnitBuildingResult>> | null }>({ status: "loading", results: null });
  const [apartments, setApartments] = useState<ApartmentReport[]>([]);
  const [light, setLight] = useState<FloorLightReport[]>([]);

  // Apartments (EnergyPlus): the whole building and each apartment run on its own.
  useEffect(() => {
    if (!unitsPayload) { setWhole({ status: ready ? "none" : "loading", results: null }); setApartments([]); return; }
    let alive = true;
    const live = () => alive;
    setWhole({ status: "loading", results: null });
    api.newDevUnitsRun({ ...unitsPayload, only_cached: true }).then(async (r) => {
      if (r.status === "none") { if (alive) setWhole({ status: "none", results: null }); return; }
      if (alive) setWhole({ status: "running", results: null });
      const s = await finish(() => api.newDevUnitsJob<UnitsJob>(r.job), live);
      if (alive) setWhole(s?.status === "done" ? { status: "done", results: s.result?.results ?? null } : { status: "error", results: null });
    }).catch(() => { if (alive) setWhole({ status: "error", results: null }); });

    const runs = (nd.apartmentRuns ?? []).flatMap((r) => {
      const b = mb.find((x) => x.id === r.buildingId); const z = b?.model?.zones?.[r.zoneIndex];
      return b && z ? [{ b, z, zi: r.zoneIndex }] : [];
    });
    const rows: ApartmentReport[] = runs.map(({ b, z, zi }) => ({ building: b, zoneIndex: zi, name: z.name, floor: z.floor ?? null, status: "loading", results: null }));
    setApartments(rows);
    rows.forEach((row, i) => {
      api.newDevUnitsApartment({ ...unitsPayload, target: { building_id: row.building.id, zone_index: row.zoneIndex }, only_cached: true })
        .then(async (r) => {
          if (r.status === "none") return { status: "none" as Status, results: null };
          const s = await finish(() => api.newDevUnitsJob<ApartmentJob>(r.job), live);
          return s?.status === "done" ? { status: "done" as Status, results: s.result?.results ?? null } : { status: "error" as Status, results: null };
        })
        .catch(() => ({ status: "error" as Status, results: null }))
        .then((u) => { if (alive) setApartments((a) => a.map((x, k) => (k === i ? { ...x, ...u } : x))); });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, runsKey]);

  // Sun hours, solar radiation and daylight: every floor with homes, each building.
  const lightSig = useMemo(() => (ready ? JSON.stringify([nd.buildings, variants, nd.placements, surround.data ? 1 : 0,
    // the pilot's interior loads a moment later and is part of the daylight request
    mb.map((b) => `${b.id}:${b.model?.interior?.length ?? 0}`)]) : ""),
    [ready, nd.buildings, variants, nd.placements, surround.data, mb]);
  useEffect(() => {
    if (!ready) { setLight([]); return; }
    let alive = true;
    const live = () => alive;
    const jobs = mb.flatMap((b) => [...new Set((b.model?.zones ?? []).filter((z) => z.floor != null && /ROK/i.test(z.kind)).map((z) => z.floor!))]
      .sort((x, y) => x - y).map((fl) => ({ b, fl })));
    setLight(jobs.map(({ b, fl }) => ({ building: b, floor: fl, status: "loading", grids: [], options: {} })));
    jobs.forEach(({ b, fl }, i) => {
      const p = buildDaylightPayload(nd.buildings, variants, nd.placements, surround.data, b, fl);
      if (!p) return;
      postJson<{ job: string; status: string }>("/api/newdev/daylight/run", { ...p, only_cached: true })
        .then(async (r): Promise<Partial<FloorLightReport>> => {
          if (r.status === "none") return { status: "none" };
          type J = { status: string; result?: { grids: FloorLightReport["grids"]; options: Record<string, { summary: Record<string, LightSummary> }> } };
          const s = await finish(async () => { const x = await fetch(`/api/newdev/daylight/job/${r.job}`, { cache: "no-store" }); return x.json() as Promise<J>; }, live);
          if (s?.status !== "done" || !s.result) return { status: "error" };
          return { status: "done", grids: s.result.grids.map((g) => ({ id: g.id, name: g.name, kind: g.kind, m2: g.m2 })),
            options: Object.fromEntries(Object.entries(s.result.options).map(([o, v]) => [o, v.summary])) };
        })
        .catch((): Partial<FloorLightReport> => ({ status: "error" }))
        .then((u) => { if (alive) setLight((a) => a.map((x, k) => (k === i ? { ...x, ...u } : x))); });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightSig]);

  return { hasModel: mb.length > 0, buildings: mb, variants, weather, typicalWeather: typical, whole, apartments, light, surroundingsFailed: surround.status === "error" };
}
