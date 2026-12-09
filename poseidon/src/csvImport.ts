/* CSV building-list import: read a CSV of addresses, match each to a building
   outline on the Poseidon map, so the buildings can be marked as Poseidon's.

   Matching, in order:
   1. the address equals one of a building's entrance addresses
      (same normalisation as tools/poseidon/build_poseidon_map.py),
   2. same without a trailing letter ("Kaprisgatan 56B" -> "Kaprisgatan 56"),
   3. an address RANGE, as the main planner reads them (2026-12-01):
        entrances  "9 A-C", "9A-C", "9 A - C", "9A-9C", "9 A–C"  → 9, 9A, 9B, 9C
        numbers    "9-13", "9 - 13"  → 9, 11, 13 (same side of the street)
        bare       "Antenngatan 37" where only 37A, 37C … exist → all of them
      - one row can then give SEVERAL buildings (entrances with their own
        certificate are separate buildings in the data),
   4. geocode the address (backend /api/geocode; a range is looked up by its
      first number) and take the outline that contains the point, or the
      nearest one within 40 m. */
import type { MapBuilding } from "./stock";

export interface ParsedCsv { header: string[]; rows: string[][]; delimiter: string }

/** RFC-4180-ish parser; detects ; , or tab (Swedish Excel saves with ;). */
export function parseCsv(text: string): ParsedCsv {
  text = text.replace(/^﻿/, "");
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const counts = [";", ",", "\t"].map((d) => [d, firstLine.split(d).length - 1] as const);
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0][1] > 0 ? counts[0][0] : ",";
  const out: string[][] = [];
  let row: string[] = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === delimiter) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v.trim())) out.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v.trim())) out.push(row);
  const [header = [], ...rows] = out;
  return { header: header.map((h) => h.trim()), rows, delimiter };
}

/** Which column holds the street address, and (optionally) a separate house number. */
export function guessColumns(header: string[]): { addr: number; num: number | null; hasHeader: boolean } {
  const h = header.map((x) => x.toLowerCase());
  const addr = h.findIndex((x) => /adress|address|gatuadress|street|gata/.test(x));
  const num = h.findIndex((x) => /^(nr|nummer|husnr|husnummer|number|no\.?|gatunummer)$/.test(x));
  if (addr >= 0) return { addr, num: num >= 0 && num !== addr ? num : null, hasHeader: true };
  // No recognisable header: if the first row already looks like an address, treat it as data.
  const looksLikeAddress = header.some((x) => /[a-zåäö]{3,}\s+\d+/i.test(x));
  return { addr: Math.max(0, header.findIndex((x) => /[a-zåäö]{3,}\s+\d+/i.test(x))), num: null, hasHeader: !looksLikeAddress };
}

export function norm(a: string | null | undefined): string {
  let s = (a ?? "").split(",")[0];                 // drop ", 418 30 Göteborg"
  s = s.replace(/[‐‑‒–—−]/g, "-");                  // en/em dashes, minus → "-"
  s = s.trim().toLowerCase().replace(/[.\s]+$/, "").replace(/\s+/g, " ");
  s = s.replace(/(\d+)\s+([a-zåäö])$/, "$1$2");    // "8 c" -> "8c"
  return s;
}
const stripLetter = (a: string) => a.replace(/(\d+)[a-zåäö]$/, "$1");

const ABC = "abcdefghijklmnopqrstuvwxyzåäö";
/** Keys an address range stands for (see the header); [] when it is no range. */
export function rangeKeys(k: string): string[] {
  // entrances: "9 a-c", "9a-c", "9a - c", "9a-9c"
  let m = /^(.*?)(\d+) ?([a-zåäö]) ?- ?(?:\2 ?)?([a-zåäö])$/.exec(k);
  if (m) {
    const base = `${m[1]}${m[2]}`.trim();
    const i = ABC.indexOf(m[3]!), j = ABC.indexOf(m[4]!);
    const letters = i >= 0 && j >= i ? ABC.slice(i, j + 1).split("") : [];
    return [base, ...letters.map((c) => base + c)];
  }
  // numbers: "9-13", "9 - 13b" (not a property designation "155:1-3")
  m = /^(.*?)(\d+) ?[a-zåäö]? ?- ?(\d+) ?[a-zåäö]?$/.exec(k);
  if (m && !m[1]!.trimEnd().endsWith(":")) {
    const a = Number(m[2]), b = Number(m[3]);
    if (a < b && b <= a + 60) {
      const step = (b - a) % 2 === 0 ? 2 : 1;
      const out: string[] = [];
      for (let n = a; n <= b && out.length < 30; n += step) out.push(`${m[1]}${n}`.trim());
      return out;
    }
  }
  return [];
}
/** A bare number whose entrances are separate buildings: "37" → 37a … 37l. */
const entranceKeys = (k: string) => (/\d$/.test(k) ? "abcdefghijkl".split("").map((c) => k + c) : []);

export function buildIndex(buildings: MapBuilding[]) {
  const idx = new Map<string, MapBuilding[]>();
  for (const b of buildings) {
    const keys = new Set([norm(b.addr), ...String(b.addrs ?? "").split("|").map(norm)]);
    keys.delete("");
    for (const k of keys) {
      const l = idx.get(k);
      if (l) l.push(b); else idx.set(k, [b]);
    }
  }
  return idx;
}

function inside(lon: number, lat: number, poly: [number, number][]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [x1, y1] = poly[i], [x2, y2] = poly[j];
    if ((y1 > lat) !== (y2 > lat) && lon < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1) c = !c;
  }
  return c;
}
function distM(lat1: number, lon1: number, lat2: number, lon2: number) {
  const k = Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot((lat2 - lat1) * 111320, (lon2 - lon1) * 111320 * k);
}
const centroid = (p: [number, number][]) =>
  [p.reduce((s, q) => s + q[1], 0) / p.length, p.reduce((s, q) => s + q[0], 0) / p.length] as const;

export function nearestOutline(buildings: MapBuilding[], lat: number, lon: number): MapBuilding | null {
  let best: MapBuilding | null = null, bestD = 40;
  for (const b of buildings) {
    const [la, lo] = centroid(b.poly);
    const d = distM(lat, lon, la, lo);
    if (d > 400) continue;
    if (inside(lon, lat, b.poly)) return b;
    if (d < bestD) { bestD = d; best = b; }
  }
  return best;
}

export interface ImportRow {
  input: string;
  /** the first matched building (kept for the existing callers) */
  building: MapBuilding | null;
  /** every building the row stands for - a range or a bare number can be several */
  buildings: MapBuilding[];
  how: "address" | "address range" | "geocoded" | "not found";
}

export async function matchAddresses(
  addresses: string[], buildings: MapBuilding[],
  onProgress: (done: number, total: number) => void, signal: { cancelled: boolean },
): Promise<ImportRow[]> {
  const idx = buildIndex(buildings);
  const out: ImportRow[] = [];
  const todo: number[] = [];
  addresses.forEach((a, i) => {
    const k = norm(a);
    let hit = idx.get(k) ?? idx.get(stripLetter(k));
    let how: ImportRow["how"] = "address";
    if (!hit) {
      const keys = rangeKeys(k);
      const all = (keys.length ? keys : entranceKeys(k)).flatMap((x) => idx.get(x) ?? []);
      if (all.length) { hit = [...new Map(all.map((b) => [b.id, b])).values()]; how = "address range"; }
    }
    // An exact address on several outlines (one certificate over a block's
    // pieces) also stands for all of them.
    const list = hit ? [...new Map(hit.map((b) => [b.id, b])).values()] : [];
    out[i] = { input: a, building: list[0] ?? null, buildings: list, how: list.length ? how : "not found" };
    if (!list.length && k) todo.push(i);
  });
  let done = addresses.length - todo.length;
  onProgress(done, addresses.length);
  for (const i of todo) {
    if (signal.cancelled) break;
    try {
      // A range is looked up by its first address ("Storgatan 9 A-C" → "storgatan 9").
      const k = norm(addresses[i]);
      const first = rangeKeys(k)[0] ?? addresses[i].split(",")[0].trim();
      const q = new URLSearchParams({ address: `${first}, Göteborg`, country: "se" });
      const r = await fetch(`/api/geocode?${q}`);
      if (r.ok) {
        const g = await r.json() as { lat: number; lon: number };
        const b = nearestOutline(buildings, g.lat, g.lon);
        if (b) out[i] = { input: addresses[i], building: b, buildings: [b], how: "geocoded" };
      }
    } catch { /* leave as not found */ }
    onProgress(++done, addresses.length);
    await new Promise((res) => setTimeout(res, 1100));   // Nominatim: max 1 request/s
  }
  return out;
}
