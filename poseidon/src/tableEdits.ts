/* Building Table edits beyond the EPSM RC inputs (2026-12-09): any cell can be
   overwritten, columns and rows can be added. Two layers:
   - the DATABASE layer: settings key "table-overrides" on the server
     (poseidon_stock.sqlite3) for cells / added columns / added rows, and the
     existing building-edits rows for the RC inputs;
   - the SESSION layer (sessionStorage): what is typed in the table goes here first
     and is used straight away by the table, the wizard and the maps in this browser
     tab. "Save to database" writes it over the database layer; "Discard" drops it.
   Closing the tab drops unsaved session changes. */
import { useSyncExternalStore } from "react";
import { getSetting, getState as getStock, putSetting, saveRowEdits } from "./stockStore";
import type { RowEdits } from "./rc";

export type CellVal = string | number | null;
export interface CustomCol { key: string; label: string; num: boolean }
export interface ManualRow { id: string }
export interface DbLayer { cols: CustomCol[]; rows: ManualRow[]; cells: Record<string, Record<string, CellVal>> }
export interface SessionLayer extends DbLayer {
  model: Record<string, RowEdits>;           // RC inputs per row: the whole set as it should be saved
  removedCols: string[]; removedRows: string[];
}
export interface TableState { db: DbLayer | null; session: SessionLayer }

const DB_KEY = "table-overrides";
const SS_KEY = "poseidon-table-session";
const emptyDb = (): DbLayer => ({ cols: [], rows: [], cells: {} });
const emptySession = (): SessionLayer => ({ ...emptyDb(), model: {}, removedCols: [], removedRows: [] });
const loadSession = (): SessionLayer => {
  try { return { ...emptySession(), ...JSON.parse(sessionStorage.getItem(SS_KEY) ?? "{}") }; } catch { return emptySession(); }
};

let state: TableState = { db: null, session: loadSession() };
const listeners = new Set<() => void>();
function set(next: Partial<TableState>) {
  state = { ...state, ...next };
  if (next.session) sessionStorage.setItem(SS_KEY, JSON.stringify(state.session));
  listeners.forEach((l) => l());
}
export const getTableState = () => state;
export function useTableEdits(): TableState {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => state);
}

let started = false;
export function initTableEdits() {
  if (started) return;
  started = true;
  getSetting<DbLayer>(DB_KEY).then((v) => set({ db: { ...emptyDb(), ...(v ?? {}) } }), () => set({ db: emptyDb() }));
}

/* ── what the table shows: database layer with the session on top ── */
export function effective(s: TableState) {
  const db = s.db ?? emptyDb(), ss = s.session;
  const cols = [...db.cols, ...ss.cols].filter((c) => !ss.removedCols.includes(c.key));
  const rows = [...db.rows, ...ss.rows].filter((r) => !ss.removedRows.includes(r.id));
  const cells: Record<string, Record<string, CellVal>> = {};
  for (const id of new Set([...Object.keys(db.cells), ...Object.keys(ss.cells)])) {
    const m: Record<string, CellVal> = { ...db.cells[id] };
    for (const [k, v] of Object.entries(ss.cells[id] ?? {})) { if (v === null) delete m[k]; else m[k] = v; }
    if (Object.keys(m).length) cells[id] = m;
  }
  return { cols, rows, cells };
}

/** Number of changes waiting in the session. */
export function pendingCount(s: TableState): number {
  const ss = s.session;
  return ss.cols.length + ss.rows.length + ss.removedCols.length + ss.removedRows.length
    + Object.values(ss.cells).reduce((n, m) => n + Object.keys(m).length, 0)
    + Object.keys(ss.model).length;
}
/** Is this cell changed in the session (not saved yet)? */
export function isPending(s: TableState, rowId: string, colKey: string, field?: string): boolean {
  if (field && s.session.model[rowId]) {
    const saved = getStock().rowEdits?.[rowId] ?? {};
    return (s.session.model[rowId] as Record<string, unknown>)[field] !== (saved as Record<string, unknown>)[field];
  }
  return s.session.cells[rowId] ? colKey in s.session.cells[rowId] : false;
}

/* ── editing (session) ── */
const ss = () => state.session;
export function setCell(rowId: string, colKey: string, v: CellVal) {
  const dbHas = state.db?.cells[rowId]?.[colKey] !== undefined;
  const cells = { ...ss().cells, [rowId]: { ...ss().cells[rowId] } };
  if (v === null && !dbHas) delete cells[rowId][colKey];   // back to the original, nothing saved to undo
  else cells[rowId][colKey] = v;
  if (!Object.keys(cells[rowId]).length) delete cells[rowId];
  set({ session: { ...ss(), cells } });
}
export function setModel(rowId: string, edits: RowEdits) {
  const saved = getStock().rowEdits?.[rowId] ?? {};
  const model = { ...ss().model };
  if (JSON.stringify(edits) === JSON.stringify(saved)) delete model[rowId]; else model[rowId] = edits;
  set({ session: { ...ss(), model } });
}
export function addCol(label: string, num: boolean): string {
  const key = `x:${Date.now().toString(36)}`;
  set({ session: { ...ss(), cols: [...ss().cols, { key, label, num }] } });
  return key;
}
export function removeCol(key: string) {
  const s = ss();
  if (s.cols.some((c) => c.key === key)) set({ session: { ...s, cols: s.cols.filter((c) => c.key !== key) } });
  else set({ session: { ...s, removedCols: [...s.removedCols, key] } });
}
export function addRow(): string {
  const id = `manual:${Date.now().toString(36)}`;
  set({ session: { ...ss(), rows: [...ss().rows, { id }] } });
  return id;
}
export function removeRow(id: string) {
  const s = ss();
  const cells = { ...s.cells }; delete cells[id];
  if (s.rows.some((r) => r.id === id)) set({ session: { ...s, rows: s.rows.filter((r) => r.id !== id), cells } });
  else set({ session: { ...s, removedRows: [...s.removedRows, id], cells } });
}
export function discardSession() { set({ session: emptySession() }); }

/** Write the session over the database: cells, added/removed columns and rows, RC inputs. */
export async function saveSessionToDb(): Promise<void> {
  const s = ss(), eff = effective(state);
  const next: DbLayer = { cols: eff.cols, rows: eff.rows, cells: eff.cells };
  // drop cells of removed columns/rows
  const colKeys = new Set(next.cols.map((c) => c.key));
  for (const k of s.removedCols) if (!colKeys.has(k)) for (const m of Object.values(next.cells)) delete m[k];
  for (const id of s.removedRows) delete next.cells[id];
  for (const [id, m] of Object.entries(next.cells)) if (!Object.keys(m).length) delete next.cells[id];
  await putSetting(DB_KEY, next);
  for (const [rowId, edits] of Object.entries(s.model)) await saveRowEdits(rowId, edits);
  set({ db: next, session: emptySession() });
}
