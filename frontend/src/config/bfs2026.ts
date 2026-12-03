/* Boverket's energy rules for new buildings from 1 October 2026 (Framtiden, 2026-12-03).

   BFS 2026:9 - Boverkets föreskrifter om energihushållning och värmeisolering i
     byggnader (replaces BBR's energy chapter, BFS 2011:6). In force 1 Oct 2026;
     the old rules (BBR 29) may still be applied to building-permit applications
     made before 1 Oct 2027 (transitional provisions 3-4).
   BFS 2026:10 - energy classes A-G and A0 in energy declarations (amends BFS 2007:4),
     in force 1 Oct 2026.
   Values copied from the regulation texts at rinfo.boverket.se (BFS2026-9.pdf,
   BFS2026-10.pdf), read 2026-12-03. Every table cites its source. */
import { BFS_FGEO } from "./bfsFgeo";

export const BFS2026_SOURCE = "Boverket BFS 2026:9 (energy rules, in force 1 Oct 2026) and BFS 2026:10 (energy classes)";

/** Weighting factor per energy carrier, BFS 2026:9 bilaga 1 tabell 1. */
export const BFS2026_WEIGHTS = { electricity: 1.8, district_heating: 0.7, district_cooling: 0.6, renewable_fuel: 0.6, fossil_fuel: 1.8 };

export type BfsCategory = "flerbostadshus" | "smahus_lt90" | "smahus_90_130" | "smahus_ge130" | "kontor";
export const BFS_CATEGORY_LABEL: Record<BfsCategory, string> = {
  flerbostadshus: "Apartment building", smahus_lt90: "Single-family house, Atemp < 90 m²",
  smahus_90_130: "Single-family house, 90-130 m²", smahus_ge130: "Single-family house, Atemp ≥ 130 m²", kontor: "Office",
};

/** The building category the rules apply to (a house's row depends on its Atemp). */
export function bfsCategory(use: string, atempM2: number): BfsCategory {
  if (use === "bostad_enfamilj") return atempM2 < 90 ? "smahus_lt90" : atempM2 < 130 ? "smahus_90_130" : "smahus_ge130";
  if (use === "verksamhet") return "kontor";
  return "flerbostadshus";
}

/** a + b·Fgeo limits, kWh/m²·yr. BFS 2026:9 bilaga 2 tabell 1 (new nearly-zero-energy
 *  building = the requirement) and tabell 2 (new zero-emission building = A0). */
type Lin = [number, number];
export const BFS_ETAL_REQUIREMENT: Record<BfsCategory, Lin> = {
  smahus_lt90: [20, 80], smahus_90_130: [19, 76], smahus_ge130: [18, 72], flerbostadshus: [40, 35], kontor: [29, 46],
};
export const BFS_ETAL_ZERO_EMISSION: Record<BfsCategory, Lin> = {
  smahus_lt90: [18, 72], smahus_90_130: [18, 68], smahus_ge130: [17, 64], flerbostadshus: [39, 29], kontor: [27, 41],
};
/** Energy class limits A-F (highest E-tal for each class; above F = G), BFS 2026:10 bilaga 1 tabell 1-5. */
export const BFS_CLASS_LIMITS: Record<BfsCategory, Lin[]> = {
  smahus_lt90:   [[18, 72], [23, 96], [27, 121], [31, 145], [36, 169], [41, 198]],
  smahus_90_130: [[18, 68], [21, 89], [25, 109], [29, 129], [32, 150], [37, 176]],
  smahus_ge130:  [[17, 64], [20, 80], [23, 96], [26, 112], [28, 129], [33, 151]],
  flerbostadshus: [[39, 29], [41, 42], [44, 54], [46, 66], [48, 79], [51, 93]],
  kontor:        [[27, 41], [34, 59], [40, 78], [47, 95], [53, 114], [62, 142]],
};
export const BFS_CLASSES = ["A", "B", "C", "D", "E", "F", "G"] as const;
export type BfsClass = (typeof BFS_CLASSES)[number] | "A0";

/** Highest average U-value of the whole envelope incl. thermal bridges, Um (W/m²K), bilaga 2 tabell 4. */
export const BFS_UM_LIMIT: Record<BfsCategory, number> = {
  flerbostadshus: 0.40, smahus_lt90: 0.40, smahus_90_130: 0.40, smahus_ge130: 0.40, kontor: 0.50,
};
/** Houses on ONE storey have the stricter 0.30 (tabell 4). */
export const BFS_UM_LIMIT_ONE_STOREY_HOUSE = 0.30;

/** Highest specific electric power for heating + hot water at the design winter
 *  temperature, Pel (W/m²), bilaga 2 tabell 5. Houses: 11 + 18·(130/Atemp)·Fgeo below 130 m². */
export function bfsPelLimit(cat: BfsCategory, atempM2: number, fgeo: number): number {
  if (cat === "flerbostadshus") return 13 + 10 * fgeo;
  if (cat === "kontor") return 1 + 12 * fgeo;
  return cat === "smahus_ge130" ? 11 + 18 * fgeo : 11 + 18 * (130 / Math.max(1, atempM2)) * fgeo;
}

const lin = ([a, b]: Lin, fgeo: number) => a + b * fgeo;
export const bfsRequirement = (cat: BfsCategory, fgeo: number) => lin(BFS_ETAL_REQUIREMENT[cat], fgeo);
export const bfsZeroEmissionLimit = (cat: BfsCategory, fgeo: number) => lin(BFS_ETAL_ZERO_EMISSION[cat], fgeo);

/** Energy class from the E-tal. A0 = a zero-emission building (BFS 2026:9 1 kap. 5 §):
 *  E-tal within tabell 2, no fossil fuel burned on site, and systems that respond to
 *  external signals - the last is a requirement for every new building whose Atemp
 *  is mostly dwellings (2 kap. 7 §), so for new homes it holds when the rules are met. */
export function bfsClass(cat: BfsCategory, etal: number, fgeo: number, opts: { fossilOnSite: boolean; respondsToSignals: boolean }): BfsClass {
  const limits = BFS_CLASS_LIMITS[cat].map((l) => lin(l, fgeo));
  const i = limits.findIndex((x) => etal <= x + 1e-9);
  const cls = i < 0 ? "G" : BFS_CLASSES[i]!;
  if (cls === "A" && !opts.fossilOnSite && opts.respondsToSignals && etal <= bfsZeroEmissionLimit(cat, fgeo) + 1e-9) return "A0";
  return cls;
}
/** The class limits for a category, for a scale in the UI. */
export const bfsClassScale = (cat: BfsCategory, fgeo: number) => BFS_CLASS_LIMITS[cat].map((l, i) => ({ cls: BFS_CLASSES[i]!, max: lin(l, fgeo) }));

/** Municipality (kommun) of the app's city names, for Fgeo. */
const CITY_KOMMUN: Record<string, string> = {
  Gothenburg: "Göteborg", Goteborg: "Göteborg", Malmo: "Malmö", Stockholm: "Stockholm", Nacka: "Nacka",
  Uppsala: "Uppsala", Lund: "Lund", Helsingborg: "Helsingborg", Linkoping: "Linköping", Orebro: "Örebro",
  Vasteras: "Västerås", Umea: "Umeå", Jonkoping: "Jönköping", Norrkoping: "Norrköping",
};
/** Geographic adjustment factor for a city or kommun name (BFS 2026:9 bilaga 3); null if unknown. */
export function bfsFgeo(cityOrKommun: string | null | undefined): { fgeo: number; kommun: string } | null {
  if (!cityOrKommun) return null;
  const k = CITY_KOMMUN[cityOrKommun] ?? cityOrKommun;
  const v = BFS_FGEO[k];
  return v != null ? { fgeo: v, kommun: k } : null;
}

/** Colours of the energy classes on the declaration label (A0/A dark green → G red). */
export const BFS_CLASS_COLOR: Record<BfsClass, string> = {
  A0: "#00733e", A: "#009a49", B: "#52b153", C: "#bed630", D: "#fff100", E: "#fdb913", F: "#f37022", G: "#ed1b24",
};
