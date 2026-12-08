/* One building as the renovation engine sees it (2026-12-04) - the shape of Poseidon's
   stock Row (useStock.ts) that ranking.ts and the wizard logic read, built from a Framtiden
   renovation project's building + the planner's row + its EPSM RC result. */
import type { BuildingHistory, FacadeDefectSummary } from "./planner/types";
import type { RcBody, RcRes, RowEdits } from "./rc";

export interface MapBuilding {
  addr: string | null; addrs?: string | null; year: number | null; eclass: string | null;
  atemp: number | null; area?: string | null; energy?: number | null;
}
export interface Row {
  id: string;                 // the planner's building key (makeBuildingKeys): history, facade and RC cache
  planId: string;             // the renovation project's building id
  lat: number; lon: number;
  b: MapBuilding;
  ids: string[];              // RC bodies (one per building here)
  v: { floors: number | null; height_m: number | null; footprint_m2: number | null };
  /** The user's corrections from Step 1's table (project.buildingEdits): they go into the energy model. */
  edits: RowEdits;
  rc: RcRes | null;
  history: BuildingHistory | undefined;
  facade: FacadeDefectSummary | undefined;
}

/** The RC body of a row: the U-values of recorded renovations go in as recorded_u. */
export function bodyOf(r: Row): RcBody {
  const rec: Record<string, number> = {};
  const key: Record<string, string> = { Walls: "wall", Roof: "roof", Windows: "win", Floor: "floor" };
  for (const x of r.history?.renovations ?? []) if (x.uValue != null && key[x.component]) rec[key[x.component]!] = x.uValue;
  return { id: r.id, lat: r.lat, lon: r.lon, address: r.b.addr, edits: { ...r.edits }, recorded_u: rec, atemp: r.b.atemp };
}
