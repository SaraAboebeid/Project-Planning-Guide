/* Renovation build-ups from the Wikells material register (Framtiden Step 3, 2026-12-07).

   A renovation adds layers to a building's existing wall, roof or ground floor; it does not
   build the part anew. So each part is "the existing construction (today's U-value, from the
   energy model) + the added layers", every added layer a Wikells product at a thickness Wikells
   sells (the same register, prices and carbon as the new-development designer):

     U after   = 1 / (1/U today + Σ thickness/λ of the added layers)     (EN ISO 6946; layers
                 outside a ventilated air gap do not count)
     cost      = Σ the products' construction cost per m² (material + labour, Wikells 2026,
                 excl. site overheads and VAT)
     carbon    = Boverket's climate database per layer (A1–A5), as in the new-development designer

   A build-up on one building becomes a measure (catalogue.ts registerMeasures) that the energy
   model, the life-cycle cost and Steps 4-5 use like any catalogue measure. Windows are not in the
   material register: they stay the complete window units of Wikells Sektionsdata. */
import { NEW_LAYER_BY_ID, assemblyFigures, type AssemblyLayerSpec, type AssemblyPart } from "@planner/utils/newDevAssemblies";
import { bestCombo, familyIndex, priceOf, defaultFamily, asWikells, type LayerPrices, type WkFamily, type WkProducts } from "../newdev/layerPrices";
import { registerMeasures, type Measure } from "./engine/catalogue";
import { BBR_RENOVATION_U } from "./engine/planner/serviceLifeSE";

export type LayerPart = "Walls" | "Roof" | "Floor";
export const LAYER_PARTS: LayerPart[] = ["Walls", "Roof", "Floor"];
export const ASM: Record<LayerPart, AssemblyPart> = { Walls: "wall", Roof: "roof", Floor: "floor" };
export type Layers = AssemblyLayerSpec[];

/** A building's measure made of added layers. */
export type LayerMeasure = Measure & { layers: Layers; u0: number };

/* ── Typical renovation build-ups (outside first). `grow` marks the insulation that is sized. ── */
export interface RenoSystem {
  id: string; part: LayerPart; label: string; note: string;
  layers: { family: string; base: string; t: number; grow?: boolean; studs?: boolean }[];
}
export const RENO_SYSTEMS: RenoSystem[] = [
  { id: "wall-render", part: "Walls", label: "External insulation with render",
    note: "Insulation boards fixed to the outside of the existing wall, finished with render. The usual way to add insulation to a rendered or concrete façade.",
    layers: [{ family: "utstockning-grovputs", base: "render", t: 15 }, { family: "glasull-skalmursskiva 32", base: "gw_facade", t: 150, grow: true }] },
  { id: "wall-panel", part: "Walls", label: "External insulation with timber cladding",
    note: "A new stud layer with insulation on the outside of the existing wall, a wind barrier, a ventilated gap and timber cladding.",
    layers: [{ family: "panel fs c 110", base: "wood_clad", t: 22 }, { family: "", base: "vent_gap", t: 28 },
      { family: "gipsskiva vindskydd", base: "gypsum_sheath", t: 9 }, { family: "stenullsskiva 36", base: "sw", t: 145, grow: true, studs: true }] },
  { id: "roof-attic", part: "Roof", label: "Loose-fill insulation on the attic floor",
    note: "Blown glass wool on top of the existing attic floor (cold attic).",
    layers: [{ family: "sprutad glasull 42", base: "gw_blown", t: 300, grow: true }] },
  { id: "roof-boards", part: "Roof", label: "Insulation boards on the attic floor",
    note: "Mineral wool boards laid on the existing attic floor.",
    layers: [{ family: "glasullsskiva 35", base: "gw", t: 195, grow: true }] },
  { id: "floor-below", part: "Floor", label: "Insulation under the floor (from the basement or crawl space)",
    note: "Boards fixed to the underside of the existing ground floor, from the basement or crawl space.",
    layers: [{ family: "cellplast EPS S100", base: "eps", t: 100, grow: true }] },
];
export const DEFAULT_SYSTEM: Record<LayerPart, string> = { Walls: "wall-render", Roof: "roof-attic", Floor: "floor-below" };

function familyFor(p: WkProducts | null, name: string, base: string): WkFamily | null {
  return (name && familyIndex(p).get(name)) || defaultFamily(p, base);
}
const lambdaOf = (f: WkFamily | null, base: string) => f?.lambda ?? NEW_LAYER_BY_ID[base]?.lambda ?? 0.04;

/** The thermal resistance the added layers give (ventilated gap rule included). */
export function addedR(layers: Layers, part: LayerPart): number {
  if (!layers.length) return 0;
  return assemblyFigures(layers, ASM[part]).layers.reduce((a, x) => a + (x.ignored ? 0 : x.r), 0);
}
export const uAfter = (u0: number, layers: Layers, part: LayerPart) => 1 / (1 / u0 + addedR(layers, part));

/** Price of one layer per m²: the Wikells product at that thickness, else the register interpolated. */
export function layerCost(l: AssemblyLayerSpec, p: WkProducts | null, lp: LayerPrices | null): { sek: number; approx: boolean } | null {
  if (l.thicknessMm <= 0) return null;
  const f = l.wikells ? familyIndex(p).get(l.wikells.family) : undefined;
  const o = f?.options.find((x) => Math.abs(x.t - l.thicknessMm) < 0.5);
  if (o) return { sek: o.cost, approx: false };
  const x = priceOf(lp, l.materialId, l.thicknessMm);
  return x ? { sek: x.sek, approx: x.approx } : null;
}

export interface Figures { u: number; rAdded: number; costM2: number; co2M2: number; thicknessMm: number; priced: number; count: number }
export function figuresOf(u0: number, layers: Layers, part: LayerPart, p: WkProducts | null, lp: LayerPrices | null): Figures {
  const costs = layers.map((l) => layerCost(l, p, lp));
  const used = layers.filter((l) => l.thicknessMm > 0);
  return {
    u: uAfter(u0, layers, part), rAdded: addedR(layers, part),
    costM2: costs.reduce((a, c) => a + (c?.sek ?? 0), 0),
    co2M2: layers.length ? assemblyFigures(layers, ASM[part]).co2M2 : 0,
    thicknessMm: layers.reduce((a, l) => a + l.thicknessMm, 0),
    priced: costs.filter(Boolean).length, count: used.length,
  };
}

/** A system's layers with its insulation sized so the part reaches `targetU` (null when today's
 *  U already does). Thick insulation is built from two or three of the boards Wikells sells. */
export function sizeSystem(sys: RenoSystem, u0: number, targetU: number, p: WkProducts | null): Layers | null {
  if (u0 <= targetU + 1e-6) return null;
  const build = (tGrow: number): Layers => sys.layers.flatMap((s) => {
    const f = s.base === "vent_gap" ? null : familyFor(p, s.family, s.base);
    const base: AssemblyLayerSpec = { materialId: s.base, thicknessMm: s.grow ? tGrow : s.t, ...(s.studs ? { studs: true } : {}) };
    if (!f) return s.base === "vent_gap" || !p?.available ? [base] : [];
    if (s.grow) return bestCombo(f, tGrow).map((o) => asWikells({ ...base, thicknessMm: o.t }, f));
    return [asWikells(base, f)];
  });
  const g = sys.layers.find((s) => s.grow)!;
  const gf = familyFor(p, g.family, g.base);
  // The resistance of the other layers (render, boards …) - the insulation itself left out.
  const rFixed = addedR(build(0).filter((l) => !l.wikells || l.wikells.family !== gf?.family), sys.part);
  let t = Math.max(20, (1 / targetU - 1 / u0 - rFixed) * lambdaOf(gf, g.base) * 1000);
  let out = build(t);
  // Wikells sells set thicknesses: step up until the build-up itself reaches the U-value.
  for (let k = 0; k < 30 && uAfter(u0, out, sys.part) > targetU * 1.003; k++) { t *= 1.05; out = build(t); }
  return out.filter((l) => l.thicknessMm > 0);
}

/** The system's layers at its default thickness (the start of a user's own build-up). */
export function systemLayers(sys: RenoSystem, p: WkProducts | null): Layers {
  return sys.layers.flatMap((s) => {
    const base: AssemblyLayerSpec = { materialId: s.base, thicknessMm: s.t, ...(s.studs ? { studs: true } : {}) };
    const f = s.base === "vent_gap" ? null : familyFor(p, s.family, s.base);
    if (!f) return s.base === "vent_gap" || !p?.available ? [base] : [];
    return s.grow ? bestCombo(f, s.t).map((o) => asWikells({ ...base, thicknessMm: o.t }, f)) : [asWikells(base, f)];
  });
}

const hash = (s: string) => { let h = 5381; for (const ch of s) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; return h.toString(36); };

/** The measure these added layers make on a part whose U today is u0 (registered for lookup). */
export function layerMeasure(part: LayerPart, layers: Layers, u0: number, p: WkProducts | null, lp: LayerPrices | null): LayerMeasure | null {
  const ls = layers.filter((l) => l.thicknessMm > 0);
  if (!ls.length) return null;
  const f = figuresOf(u0, ls, part, p, lp);
  const sig = JSON.stringify(ls.map((l) => [l.wikells?.row ?? l.materialId, l.thicknessMm, l.studs ? 1 : 0]));
  const label = ls.map((l) => l.wikells?.name ?? `${l.thicknessMm} ${NEW_LAYER_BY_ID[l.materialId]?.label ?? l.materialId}`).join(" + ");
  const m: LayerMeasure = {
    code: `wk:${part}:${hash(sig)}:${u0.toFixed(3)}`, component: part, group: "Wikells material register",
    label, u: Math.round(f.u * 1000) / 1000, costPerM2: Math.round(f.costM2), co2PerM2: Math.round(f.co2M2 * 10) / 10,
    unit: "m²", meetsBbr: f.u <= (BBR_RENOVATION_U[part] ?? 0) + 1e-9, source: "Wikells material register 2026",
    layers: ls, u0,
  };
  registerMeasures([m]);
  return m;
}
export const isLayerMeasure = (m: Measure | undefined): m is LayerMeasure => !!m && Array.isArray((m as LayerMeasure).layers);
