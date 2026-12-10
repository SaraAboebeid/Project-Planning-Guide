/* The layer library of the Measures designer: what each kind of material is, how it conducts heat,
   how it is drawn, and its carbon when Wikells gives none.

   Copied and trimmed from the main planner / Framtiden (frontend/src/utils/newDevAssemblies.ts,
   2026-12-02, "Revit-like" build-ups): only what a RENOVATION needs - added layers on an existing
   part. The ground-slab formula (EN ISO 13370), presets for new buildings and the EnergyPlus export
   are left out.

   Thermal: EN ISO 6946 - a layer insulates thickness/λ; a ventilated air gap and everything outside
   it do not count (§6.9.4); insulation "between studs" mixes in the timber share (parallel paths,
   conductance mean, which errs on the safe, higher-U side).
   Carbon fallback: Boverket klimatdatabas 02.07.000 typical values (A1-A5), used only for a Wikells
   row without its own kg CO2e (e.g. render). */

export type LayerKind = "insulation" | "structure" | "board" | "cladding" | "membrane" | "cavity" | "existing";
/** How the layer is drawn in the section (hatch) - the usual drawing conventions. */
export type Hatch = "insulation" | "concrete" | "timber" | "masonry" | "board" | "solid" | "air";

interface BoverketFactor { name: string; id: number; a13: number; a4: number; a51: number; waste: number }
export interface LayerMaterial {
  id: string; label: string; kind: LayerKind;
  /** Design thermal conductivity W/(m·K) (EN ISO 10456 / typical declared values). Null = a ventilated gap. */
  lambda: number | null;
  densityKgM3: number;
  factor: BoverketFactor | null;
  /** May hold studs / joists (insulation laid between them). */
  studs?: boolean;
  color: string; hatch: Hatch;
}

/* Boverket klimatdatabas 02.07.000, typical values (fetched 2026-12-02). kg CO2e per kg. */
const B = (name: string, id: number, a13: number, a4: number, a51: number, waste: number): BoverketFactor => ({ name, id, a13, a4, a51, waste });
const F = {
  glasswool: B("Glasswool, batts and rolls", 6000000001, 0.89, 0.045, 0.081, 1.07),
  glasswool_facade: B("Glasswool, facade boards", 6000000002, 0.86, 0.045, 0.0784, 1.07),
  glasswool_blown: B("Glasswool, blowing wool, attic floor", 6000000005, 0.9, 0.045, 0.0117, 1.01),
  stonewool: B("Stone wool, batts and rolls", 6000000123, 1.28, 0.045, 0.115, 1.07),
  stonewool_facade: B("Stone wool, facade board", 6000000125, 1.29, 0.045, 0.116, 1.07),
  stonewool_roof: B("Stone wool, roof board", 6000000127, 1.28, 0.045, 0.115, 1.07),
  eps: B("EPS, expanded polystyrene", 6000000131, 3.2, 0.045, 0.283, 1.07),
  xps: B("XPS, extruded polystyrene", 6000000132, 3.6, 0.045, 0.455, 1.1),
  pir: B("Polyisocyanurate (PIR) thermal insulation", 6000000213, 3.52, 0.0989, 0.225, 1.05),
  cellulose: B("Cellulose fibre, blowing wool, post-consumer paper", 6000000138, 0.16, 0.045, 0.00245, 1.01),
  woodfibre: B("Wood fibre insulation, batts, primary raw material", 6000000136, 0.297, 0.045, 0.0291, 1.07),
  sawn: B("Sawn timber, u 16 %, coniferous", 6000000007, 0.064, 0.0225, 0.0103, 1.1),
  concrete: B("Ready-mix made concrete, buildings C30/37", 6000000032, 0.116, 0.00472, 0.00449, 1.03),
  aac: B("Autoclaved Aerated Concrete, (AAC)", 6000000096, 0.431, 0.0989, 0.0319, 1.05),
  brick: B("Bricks", 6000000082, 0.251, 0.0629, 0.0188, 1.05),
  gypsum: B("Gypsum, standard plasterboard", 6000000020, 0.227, 0.0315, 0.0378, 1.12),
  gypsum_sheath: B("Gypsum, sheathing plasterboard", 6000000015, 0.266, 0.0315, 0.0437, 1.12),
  plywood: B("Plywood (spruce or pine)", 6000000023, 0.358, 0.0539, 0.0501, 1.1),
  osb: B("OSB", 6000000024, 0.358, 0.0809, 0.0528, 1.1),
  fibrecement: B("Fiber cement boards, facade cladding, ≤ 0.85 w//w cement", 6000000182, 1.35, 0.0989, 0.179, 1.1),
  render: B("Plastering type C (CS II), pumpable", 6000000093, 0.162, 0.045, 0.0248, 1.1),
  steel_sheet: B("Steel sheets for cladding, 80 % primary", 6000000153, 2.59, 0.0989, 0.167, 1.05),
  membrane: B("Bitumen waterproofing membrane, single layer", 6000000141, 0.65, 0.045, 0.0429, 1.05),
  screed: B("Floor screeds, < 22 % cement", 6000000101, 0.176, 0.045, 0.0265, 1.1),
};
export const CARBON_FALLBACK_SOURCE = "Boverket klimatdatabas 02.07.000, typical values";

/* The Wikells register tags every product with one of these ids ("base"). */
export const LAYER_MATERIALS: LayerMaterial[] = [
  { id: "gw", label: "Glass wool batts", kind: "insulation", lambda: 0.036, densityKgM3: 18.7, factor: F.glasswool, studs: true, color: "#f2d36b", hatch: "insulation" },
  { id: "gw_facade", label: "Glass wool facade board", kind: "insulation", lambda: 0.031, densityKgM3: 55, factor: F.glasswool_facade, color: "#ecc94b", hatch: "insulation" },
  { id: "gw_blown", label: "Blown glass wool (attic)", kind: "insulation", lambda: 0.041, densityKgM3: 15, factor: F.glasswool_blown, studs: true, color: "#f5dc85", hatch: "insulation" },
  { id: "sw", label: "Stone wool batts", kind: "insulation", lambda: 0.037, densityKgM3: 29, factor: F.stonewool, studs: true, color: "#c9b48a", hatch: "insulation" },
  { id: "sw_facade", label: "Stone wool facade board", kind: "insulation", lambda: 0.035, densityKgM3: 80, factor: F.stonewool_facade, color: "#bca577", hatch: "insulation" },
  { id: "sw_roof", label: "Stone wool roof board", kind: "insulation", lambda: 0.039, densityKgM3: 180, factor: F.stonewool_roof, color: "#a89268", hatch: "insulation" },
  { id: "eps", label: "Expanded polystyrene", kind: "insulation", lambda: 0.036, densityKgM3: 20, factor: F.eps, color: "#e8e6df", hatch: "insulation" },
  { id: "xps", label: "Extruded polystyrene", kind: "insulation", lambda: 0.034, densityKgM3: 33, factor: F.xps, color: "#9fc6e0", hatch: "insulation" },
  { id: "pir", label: "Polyisocyanurate board", kind: "insulation", lambda: 0.022, densityKgM3: 32, factor: F.pir, color: "#d9c27a", hatch: "insulation" },
  { id: "cellulose", label: "Cellulose (blown, recycled paper)", kind: "insulation", lambda: 0.040, densityKgM3: 45, factor: F.cellulose, studs: true, color: "#b9b2a3", hatch: "insulation" },
  { id: "woodfibre", label: "Wood fibre insulation", kind: "insulation", lambda: 0.038, densityKgM3: 50, factor: F.woodfibre, studs: true, color: "#c49a6c", hatch: "insulation" },
  { id: "concrete", label: "Cast concrete", kind: "structure", lambda: 1.7, densityKgM3: 2350, factor: F.concrete, color: "#a9a9a4", hatch: "concrete" },
  { id: "aac", label: "Lightweight concrete", kind: "structure", lambda: 0.11, densityKgM3: 400, factor: F.aac, color: "#dcdad2", hatch: "masonry" },
  { id: "brick", label: "Brick masonry", kind: "structure", lambda: 0.6, densityKgM3: 1800, factor: F.brick, color: "#b5654a", hatch: "masonry" },
  { id: "gypsum", label: "Gypsum board", kind: "board", lambda: 0.25, densityKgM3: 710, factor: F.gypsum, color: "#f4f1ea", hatch: "board" },
  { id: "gypsum_sheath", label: "Exterior gypsum (wind) board", kind: "board", lambda: 0.25, densityKgM3: 760, factor: F.gypsum_sheath, color: "#e9e1cf", hatch: "board" },
  { id: "plywood", label: "Plywood", kind: "board", lambda: 0.13, densityKgM3: 460, factor: F.plywood, color: "#d8b27a", hatch: "timber" },
  { id: "osb", label: "Oriented strand board", kind: "board", lambda: 0.13, densityKgM3: 607, factor: F.osb, color: "#c8a165", hatch: "timber" },
  { id: "screed", label: "Screed", kind: "board", lambda: 1.4, densityKgM3: 1750, factor: F.screed, color: "#bfbcb3", hatch: "concrete" },
  { id: "wood_clad", label: "Timber cladding", kind: "cladding", lambda: 0.13, densityKgM3: 455, factor: F.sawn, color: "#9c6b3f", hatch: "timber" },
  { id: "fibrecement", label: "Fibre-cement cladding", kind: "cladding", lambda: 0.35, densityKgM3: 1950, factor: F.fibrecement, color: "#8c9196", hatch: "solid" },
  { id: "render", label: "Render", kind: "cladding", lambda: 0.8, densityKgM3: 1600, factor: F.render, color: "#ebe5d6", hatch: "solid" },
  { id: "brick_clad", label: "Brick facing", kind: "cladding", lambda: 0.6, densityKgM3: 1800, factor: F.brick, color: "#a9573d", hatch: "masonry" },
  { id: "steel_clad", label: "Steel sheet cladding", kind: "cladding", lambda: 50, densityKgM3: 7850, factor: F.steel_sheet, color: "#5f6b72", hatch: "solid" },
  { id: "membrane", label: "Roofing felt", kind: "membrane", lambda: 0.23, densityKgM3: 1375, factor: F.membrane, color: "#2f2f2f", hatch: "solid" },
  // the only layer that is not a Wikells product: battens and air (not priced - see layers.ts)
  { id: "vent_gap", label: "Ventilated gap on battens", kind: "cavity", lambda: null, densityKgM3: 455 * 0.1, factor: F.sawn, color: "#ffffff", hatch: "air" },
  // drawing only: the building's own wall / roof / floor, kept as it is
  { id: "existing", label: "Existing construction", kind: "existing", lambda: null, densityKgM3: 0, factor: null, color: "#c9c5ba", hatch: "masonry" },
];
export const LAYER_BY_ID: Record<string, LayerMaterial> = Object.fromEntries(LAYER_MATERIALS.map((m) => [m.id, m]));

/** One added layer, outside first in every list. */
export interface LayerSpec {
  materialId: string;
  thicknessMm: number;
  /** Insulation laid between studs / joists (c/c 600). */
  studs?: boolean;
  /** The product's own thermal conductivity, when it differs from the material's. */
  lambda?: number;
  /** The Wikells register product: category, family, the row of the chosen thickness. */
  wikells?: { cat: string; family: string; row: number; name: string };
}
export const layerLambda = (l: LayerSpec) => l.lambda ?? LAYER_BY_ID[l.materialId]?.lambda ?? null;

export type LayerPart = "Walls" | "Roof" | "Floor";
/** Timber share of a layer "between studs": studs and plates in a wall, joists in a roof or floor (c/c 600; provisional). */
export const STUD_FRACTION: Record<LayerPart, number> = { Walls: 0.12, Roof: 0.1, Floor: 0.1 };
const TIMBER_LAMBDA = 0.13;

export interface LayerThermal { r: number; ignored: boolean }
/** Each layer's thermal resistance (m²K/W) with the ventilated-gap rule. */
export function layerThermals(layers: LayerSpec[], part: LayerPart): LayerThermal[] {
  const ventIdx = layers.map((l) => LAYER_BY_ID[l.materialId]?.kind).lastIndexOf("cavity");
  return layers.map((l, i) => {
    const m = LAYER_BY_ID[l.materialId];
    const ignored = ventIdx >= 0 && i <= ventIdx;
    const lam = layerLambda(l);
    if (!m || ignored || !lam || l.thicknessMm <= 0) return { r: 0, ignored };
    const d = l.thicknessMm / 1000;
    let r = d / lam;
    if (l.studs && m.studs) { const f = STUD_FRACTION[part]; r = 1 / ((1 - f) / r + f / (d / TIMBER_LAMBDA)); }
    return { r, ignored };
  });
}

/** Boverket kg CO2e A1-A5 per m² for a layer (the fallback when Wikells has no figure). */
export function boverketCo2M2(l: LayerSpec, part: LayerPart): number | null {
  const m = LAYER_BY_ID[l.materialId];
  if (!m?.factor) return null;
  const d = Math.max(0, l.thicknessMm) / 1000;
  const f = l.studs && m.studs ? STUD_FRACTION[part] : 0;
  const one = (fac: BoverketFactor, kg: number) => {
    const a13 = fac.a13 * kg, a4 = fac.a4 * kg;
    return a13 + a4 + fac.a51 * kg + Math.max(0, fac.waste - 1) * (a13 + a4);
  };
  return one(m.factor, d * m.densityKgM3 * (1 - f)) + (f > 0 ? one(F.sawn, d * 455 * f) : 0);
}
