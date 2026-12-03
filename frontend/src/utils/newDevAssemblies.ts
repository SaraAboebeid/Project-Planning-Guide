/* ─────────────────────────────────────────────────────────────────────────────
   Build-ups for new buildings, layer by layer (2026-12-02, Framtiden "Revit-like"
   design options). A wall, roof or ground slab is a list of layers, OUTSIDE
   FIRST (top of a roof first; for a ground slab the layer against the ground
   first). Each layer gives:
     - its U-value share, EN ISO 6946 (walls, roofs) and EN ISO 13370 (slab on
       ground, with the ground itself counted from the building's own shape);
     - its embodied carbon A1–A5 from Boverket's climate database (version and
       resource id kept on every material);
     - its look in the 3D model and the section drawing.

   Studs and joists are not a separate layer: an insulation layer can be marked
   "between studs", and its U and carbon then count the timber share (parallel
   paths, ISO 6946 §6.7.2 upper/lower bound simplified to the conductance mean,
   which errs on the safe, higher-U side).
   ───────────────────────────────────────────────────────────────────────────── */
import type { BoverketFactor } from "../config/newDevelopment";

export type AssemblyPart = "wall" | "roof" | "floor";
export const ASSEMBLY_PARTS: AssemblyPart[] = ["wall", "roof", "floor"];
export const ASSEMBLY_PART_LABEL: Record<AssemblyPart, string> = { wall: "External walls", roof: "Roof", floor: "Ground slab" };

export type LayerKind = "insulation" | "structure" | "board" | "cladding" | "membrane" | "cavity";
/** How the layer is drawn in the section (hatch) - the usual drawing conventions. */
export type Hatch = "insulation" | "concrete" | "timber" | "masonry" | "board" | "solid" | "air";

export interface NewLayerMaterial {
  id: string;
  label: string;
  kind: LayerKind;
  /** Design thermal conductivity W/(m·K) (EN ISO 10456 / typical declared values). Null = a ventilated cavity. */
  lambda: number | null;
  densityKgM3: number;
  /** True when Boverket gives no density and the value is a typical product figure. */
  densityProvisional?: boolean;
  factor: BoverketFactor;
  /** The climate-improved variant used when the option ticks "climate-improved concrete". */
  ciFactor?: BoverketFactor;
  /** Reinforcement added per m³ (cast concrete), kg - provisional typical value. */
  rebarKgM3?: number;
  defaultMm: number; minMm: number; maxMm: number;
  /** May hold studs / joists (insulation laid between them). */
  studs?: boolean;
  color: string;
  hatch: Hatch;
}

/* Boverket klimatdatabas 02.07.000, typical values (fetched 2026-12-02 via
   utils/boverket_api.py). a13 / a4 / a51 in kg CO₂e per kg; waste = factor. */
const B = (name: string, id: number, a13: number, a4: number, a51: number, waste: number, densityKgM3?: number): BoverketFactor =>
  ({ name, id, a13, a4, a51, waste, densityKgM3 });
const F = {
  glasswool:        B("Glasswool, batts and rolls", 6000000001, 0.89, 0.045, 0.081, 1.07, 18.7),
  glasswool_facade: B("Glasswool, facade boards", 6000000002, 0.86, 0.045, 0.0784, 1.07, 55),
  glasswool_blown:  B("Glasswool, blowing wool, attic floor", 6000000005, 0.9, 0.045, 0.0117, 1.01, 15),
  stonewool:        B("Stone wool, batts and rolls", 6000000123, 1.28, 0.045, 0.115, 1.07, 29),
  stonewool_facade: B("Stone wool, facade board", 6000000125, 1.29, 0.045, 0.116, 1.07, 80),
  stonewool_roof:   B("Stone wool, roof board", 6000000127, 1.28, 0.045, 0.115, 1.07, 180),
  eps:              B("EPS, expanded polystyrene", 6000000131, 3.2, 0.045, 0.283, 1.07),
  xps:              B("XPS, extruded polystyrene", 6000000132, 3.6, 0.045, 0.455, 1.1),
  pir:              B("Polyisocyanurate (PIR) thermal insulation", 6000000213, 3.52, 0.0989, 0.225, 1.05, 32),
  cellulose:        B("Cellulose fibre, blowing wool, post-consumer paper", 6000000138, 0.16, 0.045, 0.00245, 1.01),
  woodfibre:        B("Wood fibre insulation, batts, primary raw material", 6000000136, 0.297, 0.045, 0.0291, 1.07, 50),
  sawn:             B("Sawn timber, u 16 %, coniferous", 6000000007, 0.064, 0.0225, 0.0103, 1.1, 455),
  clt:              B("Cross-laminated timber, u 12 %, coniferius", 6000000167, 0.096, 0.045, 0.00825, 1.05, 465),
  concrete:         B("Ready-mix made concrete, buildings C30/37", 6000000032, 0.116, 0.00472, 0.00449, 1.03, 2350),
  concrete_ci:      B("Ready-mix made concrete, buildings climate-improved C30/37", 6000000033, 0.0867, 0.00472, 0.00339, 1.03, 2350),
  precast:          B("Precast reinforced concrete, other", 6000000077, 0.198, 0.0539, 0, 1.0, 2400),
  precast_ci:       B("Precast reinforced concrete, other, climate-improved", 6000000078, 0.149, 0.0539, 0, 1.0, 2400),
  rebar:            B("Steel rebar, unprocessed, 100 % scrap-based, excl. alloy", 6000000154, 0.596, 0.0989, 0.076, 1.09, 7850),
  aac:              B("Autoclaved Aerated Concrete, (AAC)", 6000000096, 0.431, 0.0989, 0.0319, 1.05, 400),
  brick:            B("Bricks", 6000000082, 0.251, 0.0629, 0.0188, 1.05, 1800),
  gypsum:           B("Gypsum, standard plasterboard", 6000000020, 0.227, 0.0315, 0.0378, 1.12, 710),
  gypsum_sheath:    B("Gypsum, sheathing plasterboard", 6000000015, 0.266, 0.0315, 0.0437, 1.12, 760),
  plywood:          B("Plywood (spruce or pine)", 6000000023, 0.358, 0.0539, 0.0501, 1.1, 460),
  osb:              B("OSB", 6000000024, 0.358, 0.0809, 0.0528, 1.1, 607),
  fibrecement:      B("Fiber cement boards, facade cladding, ≤ 0.85 w//w cement", 6000000182, 1.35, 0.0989, 0.179, 1.1, 1950),
  render:           B("Plastering type C (CS II), pumpable", 6000000093, 0.162, 0.045, 0.0248, 1.1, 1600),
  steel_sheet:      B("Steel sheets for cladding, 80 % primary", 6000000153, 2.59, 0.0989, 0.167, 1.05, 7850),
  membrane:         B("Bitumen waterproofing membrane, single layer", 6000000141, 0.65, 0.045, 0.0429, 1.05),
  screed:           B("Floor screeds, < 22 % cement", 6000000101, 0.176, 0.045, 0.0265, 1.1, 1750),
};
export const ASSEMBLY_FACTOR_SOURCE = "Boverket klimatdatabas 02.07.000, typical values (fetched 2026-12-02)";

export const NEW_LAYER_MATERIALS: NewLayerMaterial[] = [
  // ── Insulation ──
  { id: "gw",          label: "Glass wool batts",           kind: "insulation", lambda: 0.036, densityKgM3: 18.7, factor: F.glasswool, defaultMm: 195, minMm: 20, maxMm: 500, studs: true, color: "#f2d36b", hatch: "insulation" },
  { id: "gw_facade",   label: "Glass wool facade board",    kind: "insulation", lambda: 0.031, densityKgM3: 55, factor: F.glasswool_facade, defaultMm: 50, minMm: 20, maxMm: 200, color: "#ecc94b", hatch: "insulation" },
  { id: "gw_blown",    label: "Blown glass wool (attic)",   kind: "insulation", lambda: 0.041, densityKgM3: 15, factor: F.glasswool_blown, defaultMm: 450, minMm: 100, maxMm: 700, studs: true, color: "#f5dc85", hatch: "insulation" },
  { id: "sw",          label: "Stone wool batts",           kind: "insulation", lambda: 0.037, densityKgM3: 29, factor: F.stonewool, defaultMm: 195, minMm: 20, maxMm: 500, studs: true, color: "#c9b48a", hatch: "insulation" },
  { id: "sw_facade",   label: "Stone wool facade board",    kind: "insulation", lambda: 0.035, densityKgM3: 80, factor: F.stonewool_facade, defaultMm: 200, minMm: 30, maxMm: 400, color: "#bca577", hatch: "insulation" },
  { id: "sw_roof",     label: "Stone wool roof board",      kind: "insulation", lambda: 0.039, densityKgM3: 180, factor: F.stonewool_roof, defaultMm: 300, minMm: 50, maxMm: 500, color: "#a89268", hatch: "insulation" },
  { id: "eps",         label: "EPS (cellular plastic)",     kind: "insulation", lambda: 0.036, densityKgM3: 20, densityProvisional: true, factor: F.eps, defaultMm: 200, minMm: 20, maxMm: 500, color: "#e8e6df", hatch: "insulation" },
  { id: "xps",         label: "XPS",                        kind: "insulation", lambda: 0.034, densityKgM3: 33, densityProvisional: true, factor: F.xps, defaultMm: 150, minMm: 20, maxMm: 400, color: "#9fc6e0", hatch: "insulation" },
  { id: "pir",         label: "PIR board",                  kind: "insulation", lambda: 0.022, densityKgM3: 32, factor: F.pir, defaultMm: 100, minMm: 20, maxMm: 300, color: "#d9c27a", hatch: "insulation" },
  { id: "cellulose",   label: "Cellulose (blown, recycled paper)", kind: "insulation", lambda: 0.040, densityKgM3: 45, densityProvisional: true, factor: F.cellulose, defaultMm: 300, minMm: 50, maxMm: 600, studs: true, color: "#b9b2a3", hatch: "insulation" },
  { id: "woodfibre",   label: "Wood fibre insulation",      kind: "insulation", lambda: 0.038, densityKgM3: 50, factor: F.woodfibre, defaultMm: 200, minMm: 40, maxMm: 400, studs: true, color: "#c49a6c", hatch: "insulation" },
  // ── Structure ──
  { id: "clt",         label: "Cross-laminated timber (CLT)", kind: "structure", lambda: 0.13, densityKgM3: 465, factor: F.clt, defaultMm: 100, minMm: 60, maxMm: 320, color: "#d4a373", hatch: "timber" },
  { id: "concrete",    label: "Cast concrete",              kind: "structure", lambda: 1.7, densityKgM3: 2350, factor: F.concrete, ciFactor: F.concrete_ci, rebarKgM3: 80, defaultMm: 200, minMm: 60, maxMm: 400, color: "#a9a9a4", hatch: "concrete" },
  { id: "precast",     label: "Precast concrete",           kind: "structure", lambda: 1.7, densityKgM3: 2400, factor: F.precast, ciFactor: F.precast_ci, defaultMm: 150, minMm: 50, maxMm: 300, color: "#b5b5af", hatch: "concrete" },
  { id: "aac",         label: "Lightweight concrete (AAC)", kind: "structure", lambda: 0.11, densityKgM3: 400, factor: F.aac, defaultMm: 300, minMm: 100, maxMm: 500, color: "#dcdad2", hatch: "masonry" },
  { id: "brick",       label: "Brick masonry",              kind: "structure", lambda: 0.6, densityKgM3: 1800, factor: F.brick, defaultMm: 120, minMm: 85, maxMm: 365, color: "#b5654a", hatch: "masonry" },
  // ── Boards ──
  { id: "gypsum",      label: "Gypsum board",               kind: "board", lambda: 0.25, densityKgM3: 710, factor: F.gypsum, defaultMm: 13, minMm: 9, maxMm: 30, color: "#f4f1ea", hatch: "board" },
  { id: "gypsum_sheath", label: "Exterior gypsum (wind) board", kind: "board", lambda: 0.25, densityKgM3: 760, factor: F.gypsum_sheath, defaultMm: 9, minMm: 6, maxMm: 15, color: "#e9e1cf", hatch: "board" },
  { id: "plywood",     label: "Plywood",                    kind: "board", lambda: 0.13, densityKgM3: 460, factor: F.plywood, defaultMm: 12, minMm: 6, maxMm: 30, color: "#d8b27a", hatch: "timber" },
  { id: "osb",         label: "OSB",                        kind: "board", lambda: 0.13, densityKgM3: 607, factor: F.osb, defaultMm: 12, minMm: 6, maxMm: 25, color: "#c8a165", hatch: "timber" },
  { id: "screed",      label: "Screed",                     kind: "board", lambda: 1.4, densityKgM3: 1750, factor: F.screed, defaultMm: 50, minMm: 20, maxMm: 100, color: "#bfbcb3", hatch: "concrete" },
  // ── Cladding and membranes ──
  { id: "wood_clad",   label: "Timber cladding",            kind: "cladding", lambda: 0.13, densityKgM3: 455, factor: F.sawn, defaultMm: 22, minMm: 15, maxMm: 45, color: "#9c6b3f", hatch: "timber" },
  { id: "fibrecement", label: "Fibre-cement cladding",      kind: "cladding", lambda: 0.35, densityKgM3: 1950, factor: F.fibrecement, defaultMm: 8, minMm: 6, maxMm: 20, color: "#8c9196", hatch: "solid" },
  { id: "render",      label: "Render",                     kind: "cladding", lambda: 0.8, densityKgM3: 1600, factor: F.render, defaultMm: 15, minMm: 8, maxMm: 40, color: "#ebe5d6", hatch: "solid" },
  { id: "brick_clad",  label: "Brick facing",               kind: "cladding", lambda: 0.6, densityKgM3: 1800, factor: F.brick, defaultMm: 120, minMm: 85, maxMm: 150, color: "#a9573d", hatch: "masonry" },
  { id: "steel_clad",  label: "Steel sheet cladding",       kind: "cladding", lambda: 50, densityKgM3: 7850, factor: F.steel_sheet, defaultMm: 1, minMm: 1, maxMm: 2, color: "#5f6b72", hatch: "solid" },
  { id: "membrane",    label: "Roofing felt (bitumen)",     kind: "membrane", lambda: 0.23, densityKgM3: 1375, densityProvisional: true, factor: F.membrane, defaultMm: 8, minMm: 4, maxMm: 12, color: "#2f2f2f", hatch: "solid" },
  // ── Cavity ──
  { id: "vent_gap",    label: "Ventilated gap on battens",  kind: "cavity", lambda: null, densityKgM3: 455 * 0.1, factor: F.sawn, defaultMm: 28, minMm: 19, maxMm: 70, color: "#ffffff", hatch: "air" },
];
export const NEW_LAYER_BY_ID: Record<string, NewLayerMaterial> = Object.fromEntries(NEW_LAYER_MATERIALS.map((m) => [m.id, m]));

export interface AssemblyLayerSpec {
  materialId: string;
  thicknessMm: number;
  /** Insulation laid between studs / joists (c/c 600). */
  studs?: boolean;
  /** The product's own thermal conductivity (W/mK), when it differs from the material's (2026-12-03:
   *  a Wikells product such as "stenullsskiva 36" → 0.036). */
  lambda?: number;
  /** The Wikells product this layer is (Framtiden): its family name and the register row of the chosen
   *  thickness. materialId stays the generic material it is (carbon from Boverket, look in 3D). */
  wikells?: { family: string; row: number; name: string };
}
/** A layer's thermal conductivity: the product's own, else the material's. */
export const layerLambda = (l: AssemblyLayerSpec) => l.lambda ?? NEW_LAYER_BY_ID[l.materialId]?.lambda ?? null;

/** Timber share of a layer "between studs": studs, noggings and plates in a wall,
 *  joists in a roof or floor (typical c/c 600; provisional). */
export const STUD_FRACTION: Record<AssemblyPart, number> = { wall: 0.12, roof: 0.1, floor: 0.1 };
const TIMBER_LAMBDA = 0.13;

/* Surface resistances, EN ISO 6946 Table 7. */
const SURFACE: Record<AssemblyPart, { rsi: number; rse: number }> = {
  wall: { rsi: 0.13, rse: 0.04 }, roof: { rsi: 0.10, rse: 0.04 }, floor: { rsi: 0.17, rse: 0.04 },
};

/** Ground under a slab, EN ISO 13370 §9.1: λ of clay/silt, and the slab's
 *  characteristic dimension B' = A / (½ P) from the buildings themselves. */
export const GROUND_LAMBDA = 1.5;

export interface LayerFigures { r: number; kgM2: number; co2M2: number; ignored: boolean }
export interface AssemblyFigures {
  u: number | null;
  thicknessMm: number;
  /** kg CO₂e per m² of element, A1–A5. */
  co2M2: number;
  layers: LayerFigures[];
  notes: string[];
}

/** kg CO₂e A1–A5 for `kg` of a material (same formula as a climate declaration). */
export function factorCarbon(f: BoverketFactor, kg: number): { a13: number; a4: number; a5: number } {
  const a13 = f.a13 * kg, a4 = f.a4 * kg;
  return { a13, a4, a5: f.a51 * kg + Math.max(0, f.waste - 1) * (a13 + a4) };
}

/** Mass per m² of element of each material in a layer (insulation and timber split for studs). */
export function layerMasses(l: AssemblyLayerSpec, part: AssemblyPart, climateConcrete = false):
  { factor: BoverketFactor; kg: number; note: string }[] {
  const m = NEW_LAYER_BY_ID[l.materialId];
  if (!m) return [];
  const d = Math.max(0, l.thicknessMm) / 1000;
  const f = l.studs && m.studs ? STUD_FRACTION[part] : 0;
  const factor = climateConcrete && m.ciFactor ? m.ciFactor : m.factor;
  const out = [{ factor, kg: d * m.densityKgM3 * (1 - f), note: `${l.thicknessMm} mm ${m.label}` }];
  if (f > 0) out.push({ factor: F.sawn, kg: d * 455 * f, note: `studs/joists in the ${l.thicknessMm} mm layer (${Math.round(f * 100)} % timber)` });
  if (m.rebarKgM3) out.push({ factor: F.rebar, kg: d * m.rebarKgM3, note: `reinforcement, ${m.rebarKgM3} kg/m³ (provisional)` });
  return out;
}

export function assemblyFigures(layers: AssemblyLayerSpec[], part: AssemblyPart,
  opts: { climateConcrete?: boolean; groundBPrime?: number } = {}): AssemblyFigures {
  const { rsi } = SURFACE[part];
  let { rse } = SURFACE[part];
  const notes: string[] = [];
  // A ventilated cavity (ISO 6946 §6.9.4): it and everything outside it do not
  // count, and the outside surface resistance becomes the inside one.
  const ventIdx = layers.map((l) => NEW_LAYER_BY_ID[l.materialId]?.kind).lastIndexOf("cavity");
  if (ventIdx >= 0) { rse = rsi; notes.push("Layers outside the ventilated gap protect the wall but do not count towards its U-value (ISO 6946)."); }
  let rSum = 0;
  const figs: LayerFigures[] = layers.map((l, i) => {
    const m = NEW_LAYER_BY_ID[l.materialId];
    const co2 = layerMasses(l, part, opts.climateConcrete).reduce((a, x) => { const c = factorCarbon(x.factor, x.kg); return a + c.a13 + c.a4 + c.a5; }, 0);
    const kg = layerMasses(l, part, opts.climateConcrete).reduce((a, x) => a + x.kg, 0);
    if (!m) return { r: 0, kgM2: 0, co2M2: 0, ignored: true };
    const ignored = ventIdx >= 0 && i <= ventIdx;
    let r = 0;
    const lam = l.lambda ?? m.lambda;
    if (!ignored && lam) {
      const d = l.thicknessMm / 1000;
      r = d / lam;
      if (l.studs && m.studs) {
        const f = STUD_FRACTION[part];
        r = 1 / ((1 - f) / r + f / (d / TIMBER_LAMBDA));
      }
    }
    rSum += r;
    return { r, kgM2: kg, co2M2: co2, ignored };
  });
  let u: number | null = null;
  if (part === "floor") {
    // Slab on ground: the slab's own layers act as the floor resistance Rf.
    const bp = opts.groundBPrime && opts.groundBPrime > 0 ? opts.groundBPrime : 10;
    const dt = 0.3 + GROUND_LAMBDA * (rsi + rSum + rse);           // wall thickness w ≈ 0.3 m
    u = dt < bp
      ? (2 * GROUND_LAMBDA / (Math.PI * bp + dt)) * Math.log((Math.PI * bp) / dt + 1)
      : GROUND_LAMBDA / (0.457 * bp + dt);
    notes.push(`Includes the ground under the slab (ISO 13370, B' ${bp.toFixed(1)} m, clay/silt λ ${GROUND_LAMBDA}).`);
  } else {
    u = 1 / (rsi + rSum + rse);
  }
  if (!layers.some((l) => NEW_LAYER_BY_ID[l.materialId]?.kind === "insulation")) notes.push("No insulation layer.");
  return {
    u, thicknessMm: layers.reduce((a, l) => a + l.thicknessMm, 0),
    co2M2: figs.reduce((a, x) => a + x.co2M2, 0), layers: figs, notes,
  };
}

/** Grow the insulation to reach a target U (whole 10 mm, never thinner than now).
 *  The thickest insulation layer grows; returns null when none can. */
export function sizeForU(layers: AssemblyLayerSpec[], part: AssemblyPart, targetU: number,
  opts: { climateConcrete?: boolean; groundBPrime?: number } = {}): { layers: AssemblyLayerSpec[]; reached: boolean } | null {
  const idx = layers.map((l, i) => ({ l, i })).filter(({ l }) => NEW_LAYER_BY_ID[l.materialId]?.kind === "insulation")
    .sort((a, b) => b.l.thicknessMm - a.l.thicknessMm)[0]?.i;
  if (idx == null) return null;
  const m = NEW_LAYER_BY_ID[layers[idx]!.materialId]!;
  const at = (mm: number) => assemblyFigures(layers.map((l, i) => (i === idx ? { ...l, thicknessMm: mm } : l)), part, opts).u ?? Infinity;
  let lo = m.minMm, hi = m.maxMm;
  if (at(hi) > targetU) return { layers: layers.map((l, i) => (i === idx ? { ...l, thicknessMm: hi } : l)), reached: false };
  if (at(lo) <= targetU) hi = lo;
  else for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (at(mid) > targetU) lo = mid; else hi = mid; }
  const mm = Math.min(m.maxMm, Math.ceil(hi / 10) * 10);
  return { layers: layers.map((l, i) => (i === idx ? { ...l, thicknessMm: mm } : l)), reached: true };
}

/* ── Starting build-ups (typical Swedish new-build practice; provisional) ── */
export interface AssemblyPreset { id: string; label: string; part: AssemblyPart; frames: string[]; layers: AssemblyLayerSpec[] }
const L = (materialId: string, thicknessMm: number, studs?: boolean): AssemblyLayerSpec => ({ materialId, thicknessMm, ...(studs ? { studs } : {}) });
export const ASSEMBLY_PRESETS: AssemblyPreset[] = [
  { id: "w_timber", part: "wall", frames: ["timber_frame"], label: "Timber frame, ventilated wood cladding",
    layers: [L("wood_clad", 22), L("vent_gap", 28), L("gypsum_sheath", 9), L("gw_facade", 50), L("gw", 195, true), L("gw", 45, true), L("gypsum", 13), L("gypsum", 13)] },
  { id: "w_clt", part: "wall", frames: ["clt"], label: "CLT, stone wool and render",
    layers: [L("render", 15), L("sw_facade", 220), L("clt", 100), L("gypsum", 13)] },
  { id: "w_clt_wood", part: "wall", frames: ["clt"], label: "CLT, wood fibre and wood cladding",
    layers: [L("wood_clad", 22), L("vent_gap", 28), L("woodfibre", 60), L("woodfibre", 170, true), L("clt", 100), L("gypsum", 13)] },
  { id: "w_sandwich", part: "wall", frames: ["concrete"], label: "Precast concrete sandwich",
    layers: [L("precast", 70), L("eps", 220), L("precast", 150)] },
  { id: "w_brick", part: "wall", frames: ["concrete"], label: "Brick facing on concrete",
    layers: [L("brick_clad", 120), L("vent_gap", 30), L("sw_facade", 200), L("concrete", 200)] },
  { id: "w_aac", part: "wall", frames: [], label: "Lightweight concrete (AAC) with render",
    layers: [L("render", 15), L("aac", 365), L("render", 10)] },
  { id: "r_attic", part: "roof", frames: ["timber_frame"], label: "Cold attic, blown wool on joists",
    layers: [L("gw_blown", 250), L("gw_blown", 220, true), L("gypsum", 13)] },
  // Attic floors under a cold, ventilated attic (the insulated "roof" of a pitched-roof block).
  { id: "r_attic_concrete", part: "roof", frames: [], label: "Attic floor: blown wool on a concrete slab",
    layers: [L("gw_blown", 400), L("concrete", 220)] },
  { id: "r_attic_clt", part: "roof", frames: [], label: "Attic floor: blown wool on a CLT slab",
    layers: [L("gw_blown", 400), L("clt", 200), L("gypsum", 13)] },
  { id: "r_concrete", part: "roof", frames: ["concrete"], label: "Flat concrete roof, stone wool",
    layers: [L("membrane", 8), L("sw_roof", 300), L("concrete", 220)] },
  { id: "r_clt", part: "roof", frames: ["clt"], label: "CLT roof slab, stone wool",
    layers: [L("membrane", 8), L("sw_roof", 300), L("clt", 200), L("gypsum", 13)] },
  { id: "f_eps", part: "floor", frames: ["concrete", "clt", "timber_frame"], label: "Slab on ground, EPS beneath",
    layers: [L("eps", 300), L("concrete", 100)] },
  { id: "f_xps", part: "floor", frames: [], label: "Slab on ground, XPS beneath",
    layers: [L("xps", 250), L("concrete", 100), L("screed", 30)] },
];

/** The frame's usual build-up for a part, insulation sized to the option's U-value. */
export function typicalAssembly(frameId: string, part: AssemblyPart, u: number, groundBPrime?: number, coldAttic = false): AssemblyLayerSpec[] {
  // Under a cold attic the insulated part is the attic floor, not a roof (no roofing felt).
  const attic = coldAttic && part === "roof"
    ? ASSEMBLY_PRESETS.find((x) => x.id === (frameId === "concrete" ? "r_attic_concrete" : frameId === "clt" ? "r_attic_clt" : "r_attic"))
    : undefined;
  const p = attic ?? ASSEMBLY_PRESETS.find((x) => x.part === part && x.frames.includes(frameId)) ?? ASSEMBLY_PRESETS.find((x) => x.part === part)!;
  return sizeForU(p.layers, part, u, { groundBPrime })?.layers ?? p.layers;
}

/* ── For EnergyPlus (per-apartment simulation, Step 3) ── */
/** Specific heat capacity, J/(kg·K) - EN ISO 10456 typical values. */
const SPECIFIC_HEAT: Record<string, number> = {
  gw: 1030, gw_facade: 1030, gw_blown: 1030, sw: 1030, sw_facade: 1030, sw_roof: 1030,
  eps: 1450, xps: 1450, pir: 1400, cellulose: 2000, woodfibre: 2100,
  clt: 1600, concrete: 1000, precast: 1000, aac: 1000, brick: 840,
  gypsum: 1000, gypsum_sheath: 1000, plywood: 1600, osb: 1700, screed: 1000,
  wood_clad: 1600, fibrecement: 1000, render: 1000, brick_clad: 840, steel_clad: 450, membrane: 1000,
};

/** A build-up as EnergyPlus material layers [name, thickness m, conductivity, density, specific heat],
 *  outside first. Layers outside a ventilated gap (and the gap) are left out, as in the U-value;
 *  a layer between studs becomes one equivalent layer (its R, its mixed mass). */
export function energyPlusLayers(layers: AssemblyLayerSpec[], part: AssemblyPart): [string, number, number, number, number][] {
  const ventIdx = layers.map((l) => NEW_LAYER_BY_ID[l.materialId]?.kind).lastIndexOf("cavity");
  const out: [string, number, number, number, number][] = [];
  layers.forEach((l, i) => {
    const m = NEW_LAYER_BY_ID[l.materialId];
    const lam = l.lambda ?? m?.lambda;
    if (!m || i <= ventIdx || !lam || l.thicknessMm <= 0) return;
    const d = l.thicknessMm / 1000;
    let k = lam, rho = m.densityKgM3, cp = SPECIFIC_HEAT[m.id] ?? 1000;
    if (l.studs && m.studs) {
      const f = STUD_FRACTION[part];
      const r = 1 / ((1 - f) / (d / lam) + f / (d / TIMBER_LAMBDA));
      k = d / r;
      rho = (1 - f) * m.densityKgM3 + f * 455;
      cp = ((1 - f) * m.densityKgM3 * cp + f * 455 * 1600) / rho;
    }
    out.push([`${m.label}${l.studs && m.studs ? " + studs" : ""}`, d, k, rho, cp]);
  });
  return out;
}

/** B' of slabs on ground, area-weighted over the buildings (ISO 13370). */
export function groundBPrime(geoms: { footprintM2: number; perimeterM: number }[]): number | undefined {
  const a = geoms.reduce((s, g) => s + g.footprintM2, 0);
  if (!(a > 0)) return undefined;
  return geoms.reduce((s, g) => s + (g.perimeterM > 0 ? g.footprintM2 / (0.5 * g.perimeterM) : 0) * g.footprintM2, 0) / a;
}
