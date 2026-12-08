/* Entrances written in different ways, expanded to one address each (2026-12-07), so a list
   from a property system or Excel matches however it writes them:
     "Storgatan 9 A"          → Storgatan 9A
     "Storgatan 9A-C", "9A–9C" → 9A, 9B, 9C
     "Storgatan 9-13"          → 9, 11, 13 (a range keeps the street side: odd or even)
     "Storgatan 9A, 9B" / "9A; 9B" / "9A/9B" / "9A & 9B" / "9A och 9B" / "9A + 9B" → each
     "Storgatan 9A, B"         → 9A, 9B (a lone letter belongs to the number before it)
   A property designation ("JÄRNBROTT 155:1") and anything else is passed on unchanged. */
const MAX_PER_ROW = 30;
const letters = (a: string, b: string) => {
  const out: string[] = [];
  for (let c = a.toUpperCase().charCodeAt(0); c <= b.toUpperCase().charCodeAt(0) && out.length < MAX_PER_ROW; c++) out.push(String.fromCharCode(c));
  return out;
};

export function expandEntrances(raw: string): string[] {
  let s = raw.replace(/[‐-―−]/g, "-").replace(/\s+/g, " ").trim();
  if (!s) return [];
  if (/\d+:\d+/.test(s)) return [s];                                   // property designation
  const m = s.match(/^(.*?[^\d\s])\s+(\d.*)$/);                        // street, then the numbers
  if (!m) return [s];
  const street = m[1]!.trim();
  const parts = m[2]!.split(/\s*(?:,|;|\/|&|\+|\boch\b|\band\b)\s*/i).map((x) => x.trim()).filter(Boolean);
  const out: string[] = [];
  let lastNum: string | null = null;
  for (let p of parts) {
    p = p.replace(/^(\d+)\s+([a-zA-Z])\b/, "$1$2");                     // "9 A" → "9A"
    let r: RegExpMatchArray | null;
    if ((r = p.match(/^(\d+)([a-zA-Z])\s*-\s*(?:\1)?([a-zA-Z])$/))) {   // 9A-C, 9A-9C
      lastNum = r[1]!; out.push(...letters(r[2]!, r[3]!).map((l) => `${r![1]}${l}`));
    } else if ((r = p.match(/^(\d+)\s*-\s*(\d+)$/))) {                   // 9-13
      const a = Number(r[1]), b = Number(r[2]);
      if (b >= a && b - a <= 2 * MAX_PER_ROW) {
        const step = a % 2 === b % 2 ? 2 : 1;
        for (let n = a; n <= b && out.length < MAX_PER_ROW; n += step) out.push(String(n));
        lastNum = r[2]!;
      } else out.push(p);
    } else if ((r = p.match(/^(\d+)([a-zA-Z]?)$/))) {                   // 9, 9A
      lastNum = r[1]!; out.push(`${r[1]}${r[2]!.toUpperCase()}`);
    } else if ((r = p.match(/^([a-zA-Z])$/)) && lastNum) {             // a lone letter: "9A, B"
      out.push(`${lastNum}${r[1]!.toUpperCase()}`);
    } else out.push(p);
  }
  return [...new Set(out)].map((x) => `${street} ${x}`);
}

/** The example file: UTF-8 with a byte-order mark (so Excel shows å, ä, ö), the entrance forms above. */
export const EXAMPLE_CSV = "﻿" + [
  "Address,City",
  "Jättestensgatan 7A-C,Göteborg",
  "Baltzersgatan 2 B,Göteborg",
  "Sunnerviksgatan 17A–17C,Göteborg",
  "\"Baltzersgatan 8A, 8B\",Göteborg",
  "Jättestensgatan 1-5,Göteborg",
  "Långströmsgatan 15,Göteborg",
].join("\r\n") + "\r\n";
