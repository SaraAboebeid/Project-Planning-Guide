/* Framtiden AB - the saved assumptions and their change log (2026-12-08).
   One place for the portfolio pages' assumptions: the Methods and data workbook edits and saves them,
   the Climate goal page and its rent step read them (and their own Assumptions panels save here too).
   Every save is logged with the full set after it, so any earlier state can be brought back.
   Kept in this browser (localStorage) - not shared between users yet. */
import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULTS, type Assumptions } from "./climate";
import { RENT_DEFAULTS, type RentAssumptions } from "./rent";

const KEY = { a: "ft-portfolio-assumptions", ra: "ft-portfolio-rent" } as const;
const LOG_KEY = "ft-portfolio-assumptions-log";
const EVENT = "ft-assumptions-saved";
const MAX_LOG = 300;

export type Snapshot = { a: Assumptions; ra: RentAssumptions };
export type Part = keyof Snapshot;
export type Change = { part: Part; key: string; from: number; to: number };
export type LogEntry = { at: string; where: string; changes: Change[]; after: Snapshot };

const ORIGINAL: Snapshot = { a: DEFAULTS, ra: RENT_DEFAULTS };
const read = <T,>(k: string, d: T): T => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) ?? "{}") }; } catch { return d; } };

export const loadSaved = (): Snapshot => ({ a: read(KEY.a, DEFAULTS), ra: read(KEY.ra, RENT_DEFAULTS) });
export const loadLog = (): LogEntry[] => { try { return JSON.parse(localStorage.getItem(LOG_KEY) ?? "[]"); } catch { return []; } };
export const original = (): Snapshot => ORIGINAL;

/** What differs between two sets of assumptions. */
export function diff(from: Snapshot, to: Snapshot): Change[] {
  const out: Change[] = [];
  for (const part of ["a", "ra"] as Part[]) {
    const f = from[part] as unknown as Record<string, number>, n = to[part] as unknown as Record<string, number>;
    for (const k of Object.keys(n)) if (Math.abs((f[k] ?? 0) - n[k]) > 1e-12) out.push({ part, key: k, from: f[k], to: n[k] });
  }
  return out;
}

/** Save a new set of assumptions (overwriting the saved one) and log what changed. Returns the number of changes. */
export function save(next: Snapshot, where: string): number {
  const prev = loadSaved();
  const changes = diff(prev, next);
  if (!changes.length) return 0;
  localStorage.setItem(KEY.a, JSON.stringify(next.a));
  localStorage.setItem(KEY.ra, JSON.stringify(next.ra));
  const log = [{ at: new Date().toISOString(), where, changes, after: next }, ...loadLog()].slice(0, MAX_LOG);
  localStorage.setItem(LOG_KEY, JSON.stringify(log));
  window.dispatchEvent(new Event(EVENT));
  return changes.length;
}

/** Listen for saves (this tab or another). */
export function useSavedVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const on = () => setV((x) => x + 1);
    const onStorage = (e: StorageEvent) => { if (e.key === LOG_KEY || e.key === KEY.a || e.key === KEY.ra) on(); };
    window.addEventListener(EVENT, on); window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener(EVENT, on); window.removeEventListener("storage", onStorage); };
  }, []);
  return v;
}

/** One part of the saved assumptions as page state: edits are saved (and logged) a moment after the last
 *  keystroke, not on every digit, and the page follows saves made elsewhere (e.g. the Methods workbook). */
export function useSavedPart<P extends Part>(part: P, where: string): [Snapshot[P], (f: Snapshot[P] | ((x: Snapshot[P]) => Snapshot[P])) => void] {
  const [val, setVal] = useState<Snapshot[P]>(() => loadSaved()[part]);
  const pending = useRef<Snapshot[P] | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    if (pending.current) { const cur = loadSaved(); save({ ...cur, [part]: pending.current }, where); pending.current = null; }
  }, [part, where]);
  const set = useCallback((f: Snapshot[P] | ((x: Snapshot[P]) => Snapshot[P])) => {
    setVal((x) => {
      const n = typeof f === "function" ? (f as (x: Snapshot[P]) => Snapshot[P])(x) : f;
      pending.current = n;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, 1500);
      return n;
    });
  }, [flush]);
  const ver = useSavedVersion();
  useEffect(() => { if (!pending.current) setVal(loadSaved()[part]); }, [ver, part]);
  useEffect(() => () => flush(), [flush]);
  return [val, set];
}
