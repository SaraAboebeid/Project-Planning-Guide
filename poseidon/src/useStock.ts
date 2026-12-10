/* The Poseidon stock as table rows: map list (Boplats matches + the user's
   additions − removals), outlines merged per energy certificate, with the
   user's edits, renovation history, façade inspection, EPSM RC result and
   certificate details for each. Shared by the Building Table and the wizard. */
import { useEffect, useMemo, useState } from "react";
import { loadMapData, loadServerEdits, poseidonBuildings, useEdits, type MapBuilding, type MapData } from "./stock";
import { ensureEpc, ensureRc, initStore, useStore, type EpcInfo } from "./stockStore";
import { rowResult, type ModelField, type RcBody, type RcRes, type RowEdits } from "./rc";
import { recordedUForSimulation } from "./planner/renovationRecommendations";
import type { BuildingHistory, FacadeDefectSummary } from "./planner/types";
import { effective, initTableEdits, useTableEdits, type CellVal } from "./tableEdits";

/** Building Table columns whose typed value replaces the open-data value everywhere (table, wizard, maps). */
const B_FIELDS: Record<string, keyof MapBuilding> = {
  addr: "addr", year: "year", atemp: "atemp", energy: "energy", eclass: "eclass", period: "period",
  bpn: "bp_listings", rent: "bp_rent", rentm2: "bp_rent_m2", register: "register", area: "area",
};
const EPC_FIELDS: Record<string, keyof EpcInfo> = { prop: "property", issued: "issued", expires: "expires", heat: "system" };
const NUM_FIELDS = new Set(["year", "atemp", "energy", "bpn", "rent", "rentm2"]);
export const overridable = (key: string) => key in B_FIELDS || key in EPC_FIELDS || key.startsWith("x:");
const asVal = (k: string, v: CellVal) => (NUM_FIELDS.has(k) && v != null && v !== "" ? Number(v) : v);

/** The model inputs as the table shows them: open data, or the user's value. */
export type Inputs = Record<ModelField, number | string | null>;

export interface Row {
  id: string;              // row key = first outline id (also the key for saved edits/history/façade)
  b: MapBuilding;          // representative outline (footprint summed, height = tallest)
  ids: string[];           // every outline merged into this row
  source: "boplats" | "added" | "manual";   // manual = a row added in the Building Table (no outline, not simulated)
  epc: EpcInfo;
  cells: Record<string, CellVal>;   // typed cell values (session over database), incl. added columns
  base: Inputs;            // open-data values
  edits: RowEdits;         // the user's values (only the changed fields)
  v: Inputs;               // what the model gets: edits over base
  rc: RcRes | null;        // RC result summed over the row's bodies (null = not computed yet)
  history: BuildingHistory | undefined;
  facade: FacadeDefectSummary | undefined;
}

/** RC-input columns of the Building Table and the field each feeds. */
export const MODEL_COL: Record<string, ModelField> = {
  use: "building_use", height: "height_m", floors: "floors", fp: "footprint_m2",
  uwall: "u_wall", uroof: "u_roof", uwin: "u_window", ufloor: "u_floor",
};

/** A row typed into the Building Table by hand: only what was typed, no outline, no simulation.
 *  Shown in the table (and its Excel file) only - the wizard and the maps need a building outline. */
export function manualRow(id: string, cells: Record<string, CellVal>): Row {
  const b = { id, addr: null, addrs: null, year: null, floors: null, atemp: null, energy: null, eclass: null, use: null, poly: [] } as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(cells)) if (k in B_FIELDS) b[B_FIELDS[k]] = asVal(k, v);
  const epc: EpcInfo = {};
  for (const [k, v] of Object.entries(cells)) if (k in EPC_FIELDS) (epc as Record<string, unknown>)[EPC_FIELDS[k]] = v;
  const base = { floors: null, height_m: null, building_use: null, footprint_m2: null, u_wall: null, u_window: null, u_roof: null, u_floor: null } as Inputs;
  for (const [k, f] of Object.entries(MODEL_COL)) if (cells[k] != null) base[f] = f === "building_use" ? cells[k] : Number(cells[k]);
  return { id, b: b as unknown as MapBuilding, ids: [], source: "manual", epc, cells, base, edits: {}, v: base, rc: null, history: undefined, facade: undefined };
}

export const entrances = (b: MapBuilding) =>
  [...new Set([b.addr, ...String(b.addrs ?? "").split("|")].map((s) => (s ?? "").trim()).filter(Boolean))];

/* One energy certificate can cover several separate building bodies; each body
   has its own outline but carries the certificate's whole Atemp and energy
   figure. Listing them separately double-counts Atemp, so outlines with the
   same entrance list + certificate figures become one row. */
function mergeBodies(list: { b: MapBuilding; s: string }[]) {
  const groups = new Map<string, { b: MapBuilding; s: string }[]>();
  for (const x of list) {
    const k = x.b.addrs || x.b.addr
      ? `${x.b.addrs ?? x.b.addr}|${x.b.atemp ?? ""}|${x.b.year ?? ""}|${x.b.energy ?? ""}`
      : x.b.id;   // no address: never merge
    const g = groups.get(k);
    if (g) g.push(x); else groups.set(k, [x]);
  }
  return [...groups.values()].map((g) => {
    const first = g[0].b;
    const b: MapBuilding = g.length === 1 ? first : {
      ...first,
      footprint: g.reduce((s, x) => s + (x.b.footprint ?? 0), 0) || null,
      height: Math.max(...g.map((x) => x.b.height ?? 0)) || null,
      floors: Math.max(...g.map((x) => x.b.floors ?? 0)) || null,
    };
    const s = g.some((x) => x.s === "boplats") ? "boplats" : "added";
    return { b, bodies: g.map((x) => x.b), s };
  });
}

export function useStock() {
  const st = useStore();
  const stockEdits = useEdits();
  const [data, setData] = useState<MapData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    loadMapData().then(setData, (e) => setErr(String(e.message || e)));
    loadServerEdits();
    initStore();
    initTableEdits();
  }, []);

  const byId = useMemo(() => new Map((data?.buildings ?? []).map((b) => [b.id, b])), [data]);
  const te = useTableEdits();
  const eff = useMemo(() => effective(te), [te]);
  // typed cell values replace the open data (year, Atemp, energy, class, rents …) before anything uses them
  const groups = useMemo(() => (data ? mergeBodies(poseidonBuildings(data, stockEdits)) : []).map((g) => {
    const c = eff.cells[g.bodies[0].id];
    if (!c) return g;
    const b = { ...g.b } as Record<string, unknown>;
    for (const [k, v] of Object.entries(c)) if (k in B_FIELDS) b[B_FIELDS[k]] = asVal(k, v);
    return { ...g, b: b as unknown as MapBuilding };
  }), [data, stockEdits, eff]);
  // RC inputs: the session's set if any, else the saved one
  const editsOf = (id: string): RowEdits => te.session.model[id] ?? st.rowEdits?.[id] ?? {};

  /** RC bodies of a row: each outline with its share of the row's edits. */
  const bodiesOf = useMemo(() => (ids: string[], e: RowEdits, rec?: Record<string, number>, atemp?: number | null): RcBody[] => {
    const bs = ids.map((id) => byId.get(id)!).filter(Boolean);
    const fpTotal = bs.reduce((s, b) => s + (b.footprint ?? 0), 0);
    // A body's share of the certificate: by its footprint, like a typed footprint below.
    const share = (b: MapBuilding) => (bs.length > 1 && fpTotal > 0 ? (b.footprint ?? 0) / fpTotal : 1);
    return bs.map((b) => {
      const be: RowEdits = { ...e };
      // A footprint typed for a merged row is the total: share it by each body's own footprint.
      if (e.footprint_m2 != null && bs.length > 1 && fpTotal > 0) {
        be.footprint_m2 = Math.round((Number(e.footprint_m2) * share(b)) * 10) / 10;
      }
      const [lat, lon] = b.id.split(",").map(Number);
      return {
        id: b.id, lat, lon, address: b.addr, edits: be, ...(rec ? { recorded_u: rec } : {}),
        atemp: atemp ? Math.round(atemp * share(b)) : null,
      };
    });
  }, [byId]);

  const ready = !!(data && st.rowEdits && st.history);
  const allBodies = useMemo(() => !ready ? [] : groups.flatMap((g) => {
    const id = g.bodies[0].id;
    return bodiesOf(g.bodies.map((b) => b.id), editsOf(id), recordedUForSimulation(st.history![id]), g.b.atemp);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [ready, groups, st.rowEdits, st.history, bodiesOf, te.session.model]);

  useEffect(() => { if (ready) ensureRc(allBodies); }, [ready, allBodies]);

  // Certificate details only after the saved RC results are in: the first
  // uncached lookup takes a while and holds the backend up meanwhile.
  const addrs = useMemo(() => [...new Set(groups.flatMap(({ b }) => entrances(b)))].sort(), [groups]);
  useEffect(() => { if (st.savedReady && addrs.length) ensureEpc(addrs); }, [st.savedReady, addrs]);

  const rows: Row[] = useMemo(() => groups.map(({ b, bodies, s }) => {
    const id = bodies[0].id;
    const ids = bodies.map((x) => x.id);
    // Building-level certificate info: the newest certificate among its entrances.
    const infos = entrances(b).map((a) => st.epc[a]).filter(Boolean) as EpcInfo[];
    const newest = [...infos].sort((x, y) => String(y.issued ?? "").localeCompare(String(x.issued ?? "")))[0] ?? {};
    const props = [...new Set(infos.map((i) => i.property).filter(Boolean))];
    const base: Inputs = {
      floors: b.floors ?? null, height_m: b.height ?? null, building_use: b.use ?? null,
      footprint_m2: b.footprint ?? null, u_wall: b.u_wall ?? null, u_window: b.u_win ?? null, u_roof: b.u_roof ?? null,
      u_floor: null,   // not in the open data; the column shows what the model used
    };
    const e = editsOf(id);
    const cells = eff.cells[id] ?? {};
    const epc: EpcInfo = { ...newest, system: newest.system ?? infos.find((i) => i.system)?.system ?? null, property: props.join(", ") || null };
    for (const [k, v] of Object.entries(cells)) if (k in EPC_FIELDS) (epc as Record<string, unknown>)[EPC_FIELDS[k]] = v;
    return {
      id, b, ids, source: s as "boplats" | "added",
      epc, cells,
      base, edits: e, v: { ...base, ...e } as Inputs,
      rc: rowResult(ids, st.rc),
      history: st.history?.[id], facade: st.facade?.[id],
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [groups, st.epc, st.rowEdits, st.rc, st.history, st.facade, eff, te.session.model]);

  return { data, err, rows, allBodies, st, te, eff };
}
