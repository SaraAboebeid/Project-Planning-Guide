/**
 * Wikells Sektionsdata constructions for New Development Step 2 (2026-12-02).
 *
 * The bundled export (frontend/src/data/wikells_sektionsdata.json) holds the
 * NEW-BUILD chapters: external walls, roofs, ground-bearing slabs and windows,
 * each item with an installed price, weight, Wikells' A1–A3 carbon and (often)
 * a U-value. A pick sets the element's U-value (the user can override it), its
 * construction cost, and replaces that element's generic build-up in the
 * carbon count.
 *
 * Windows are priced per piece; their module size is in the name ("9x13" =
 * 0.9 × 1.3 m), so price, carbon and weight are turned into per m² of window.
 *
 * A4 + A5 (transport to site, construction incl. waste) are added the way the
 * renovation steps do it (utils/materialRecommendation.ts a4a5Share): as a share
 * of A1–A3 taken from the Boverket factors of the item's main material.
 */
import sektionsdata from "../data/wikells_sektionsdata.json";
import { BOVERKET } from "../config/newDevelopment";

export type ConstructionPart = "wall" | "roof" | "floor" | "win";

export interface WikellsPick {
  code: string;
  desc: string;
  group: string;
  costSekM2: number;          // installed price per m² of element (excl. VAT)
  a13KgM2: number;            // Wikells A1–A3, kg CO₂e per m²
  weightKgM2: number | null;
  u: number | null;           // Wikells' U-value, W/m²K (null = not given)
  windowM2?: number;          // windows: area of the priced unit
}

interface SdItem { id: string; desc: string; cost: string | number | null; unit: string; u: string | number | null; weight: string | number | null; co2: string | number | null }
interface SdChapter { no: number; name: string; groups: { name: string; items: SdItem[] }[] }
const SD = sektionsdata as unknown as { chapters: SdChapter[] };
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v !== "None" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Which chapter and groups each element is picked from. */
const SOURCES: Record<ConstructionPart, { chapter: string; groups: RegExp }> = {
  wall:  { chapter: "External walls", groups: /frame|panels/i },                       // not plant rooms, corner boards
  roof:  { chapter: "Roofs", groups: /^(roofs|pitched roof|low-pitch roof)$/i },
  floor: { chapter: "Ground-bearing slabs", groups: /structure/i },                     // not completion details, patios
  win:   { chapter: "Windows, doors, screens, gates", groups: /^windows$/i },
};

function build(part: ConstructionPart): WikellsPick[] {
  const src = SOURCES[part];
  const ch = SD.chapters.find((c) => c.name === src.chapter);
  if (!ch) return [];
  const out: WikellsPick[] = [];
  for (const g of ch.groups) {
    if (!src.groups.test(g.name)) continue;
    for (const i of g.items) {
      const cost = num(i.cost), co2 = num(i.co2), weight = num(i.weight), u = num(i.u);
      if (!cost || cost <= 0 || /^spare component/i.test(i.desc)) continue;
      if (part === "win") {
        if (i.unit !== "SEK/pcs") continue;
        const m = /(\d+)\s*x\s*(\d+)/.exec(i.desc);
        if (!m) continue;
        const area = (Number(m[1]) * Number(m[2])) / 100;       // module in dm → m²
        if (!(area > 0.1)) continue;
        out.push({ code: i.id, desc: i.desc, group: g.name, costSekM2: cost / area, a13KgM2: (co2 ?? 0) / area,
                   weightKgM2: weight != null ? weight / area : null, u, windowM2: area });
      } else {
        if (i.unit !== "SEK/m²") continue;
        out.push({ code: i.id, desc: i.desc, group: g.name, costSekM2: cost, a13KgM2: co2 ?? 0, weightKgM2: weight, u });
      }
    }
  }
  return out;
}

export const WIKELLS_NEW_BUILD: Record<ConstructionPart, WikellsPick[]> = {
  wall: build("wall"), roof: build("roof"), floor: build("floor"), win: build("win"),
};

/* A4 + A5 per kg A1–A3 from the item's main material (same keywords as the
   renovation steps' MAIN_MATERIAL, mapped onto this page's Boverket factors). */
const MAIN_MATERIAL: [RegExp, keyof typeof BOVERKET][] = [
  [/clt|cross-laminated|klara/i, "clt"],
  [/glulam/i, "glulam"],
  [/blow|loose/i, "glasswool_blown"],
  [/mineral wool|glass ?wool|stone wool|rock wool|\bm\d{2,3}\b/i, "glasswool"],
  [/\beps\b|polystyrene|cellplast/i, "eps"],
  [/gypsum|plaster/i, "gypsum"],
  [/aerated concrete|leca|concrete|sandwich/i, "precast"],
  [/brick|clinker/i, "precast"],
  [/bitumen|felt|membrane/i, "membrane"],
  [/steel|sheet|metal/i, "light_steel"],
  [/window|glaz/i, "window"],
  [/timber|wood|stud|panel|board/i, "sawn"],
];

export function a4a5Shares(desc: string): { a4: number; a5: number; material: string } {
  for (const [re, key] of MAIN_MATERIAL) {
    if (!re.test(desc)) continue;
    const f = BOVERKET[key];
    if (!f || !(f.a13 > 0)) continue;
    return { a4: f.a4 / f.a13, a5: (f.a51 + Math.max(0, f.waste - 1) * (f.a13 + f.a4)) / f.a13, material: f.name };
  }
  return { a4: 0.05, a5: 0.06, material: "no main material matched (typical share)" };
}

export const PART_LABEL: Record<ConstructionPart, string> = {
  wall: "External walls", roof: "Roof", floor: "Ground floor slab", win: "Windows",
};
