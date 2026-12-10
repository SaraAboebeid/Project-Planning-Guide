/* Renovation build-ups from the Wikells material register for the Measures designer (2026-12-10),
   ported from Framtiden's renovation step (framtiden/src/renovation/layers.ts + newdev/layerPrices.ts).

   A renovation ADDS layers to a building's existing wall, roof or ground floor; it does not build the
   part anew. So each part is "the existing construction (today's U-value, from the energy model)
   + the added layers", every added layer a Wikells register product at a thickness Wikells sells:

     U after  = 1 / (1/U today + Σ thickness/λ of the added layers)   (EN ISO 6946; layers outside a
                ventilated air gap do not count)
     cost     = Σ the rows' construction cost + Wikells' overheads (2.72 × labour cost, 10 % on
                subcontracted work), excl. VAT - the SAME rule as the Wizard's register measures
                (wikellsRegister.ts priced()), so the designer, the Measures table and the optimiser agree
     carbon   = Wikells' kg CO2e per m² of each row; Boverket's typical value where a row has none

   Not priced: scaffolding, demolition, the battens of a ventilated gap, moving downpipes etc. */
import type { Measure } from "../catalogue";
import { BBR_RENOVATION_U } from "../planner/serviceLifeSE";
import { bestCombo as regBestCombo, lambdaOf, priced, type WkFamily, type WkOption, type WkProducts } from "../wikellsRegister";
import { LAYER_BY_ID, boverketCo2M2, layerThermals, type LayerPart, type LayerSpec } from "./layerLib";

export type { LayerPart, LayerSpec } from "./layerLib";
export const LAYER_PARTS: LayerPart[] = ["Walls", "Roof", "Floor"];

/* ── the register as product families ── */
export interface FamRef { cat: string; f: WkFamily }
export const famKey = (cat: string, family: string) => `${cat}|${family}`;
/** Register categories that belong to each part, in the order they are offered. */
export const PART_CATS: Record<LayerPart, string[]> = {
  Walls: ["Wall insulation", "Facade cladding & render", "Interior plaster", "Facade boards & wind barrier boards",
    "Timber framing, battens & panels", "Masonry", "Membranes, vapour & wind barriers"],
  Roof: ["Roof & attic insulation", "Roof covering", "Membranes, vapour & wind barriers", "Timber framing, battens & panels", "Interior boards & linings"],
  Floor: ["Floor & joist insulation", "Ground & foundation insulation", "Interior boards & linings"],
};
/** Categories that mix parts: only these families are offered for the part (2026-12-10, user:
    "wall materials only under walls, floor materials for floor, roof materials for roof"). */
export const PART_FAMILY_FILTER: Partial<Record<LayerPart, Record<string, RegExp>>> = {
  Walls: { "Interior plaster": /rivputs|spritputs|grovputs|akrylputs/i },          // renders, used outside
  Roof: { "Interior boards & linings": /^gipsskiva(?! golv)|^gipsskiva brand|takplywood|^gipskortplank/i, "Timber framing, battens & panels": /råspont/i },
  Floor: { "Interior boards & linings": /golv/i },
};
/** The register's categories (and families) offered for a part - nothing from other parts. */
export function partCategories(p: WkProducts | null, part: LayerPart): WkProducts["categories"] {
  const cats = p?.categories ?? [];
  const filt = PART_FAMILY_FILTER[part] ?? {};
  return PART_CATS[part].flatMap((n) => {
    const c = cats.find((x) => x.name === n);
    if (!c) return [];
    const re = filt[n];
    return re ? [{ ...c, families: c.families.filter((f) => re.test(f.family)) }] : [c];
  }).filter((c) => c.families.length > 0);
}
export function famIndex(p: WkProducts | null): Map<string, FamRef> {
  const m = new Map<string, FamRef>();
  for (const c of p?.categories ?? []) for (const f of c.families) m.set(famKey(c.name, f.family), { cat: c.name, f });
  return m;
}
/** A family by name: in the part's own categories first (prices differ by where the work is done). */
export function findFamily(p: WkProducts | null, name: string, part: LayerPart): FamRef | null {
  const cats = p?.categories ?? [];
  const order = [...PART_CATS[part].map((n) => cats.find((c) => c.name === n)).filter(Boolean), ...cats] as WkProducts["categories"];
  for (const c of order) { const f = c.families.find((x) => x.family === name); if (f) return { cat: c.name, f }; }
  return null;
}
export function nearestOption(f: WkFamily, t: number): WkOption {
  return f.options.reduce((a, o) => (Math.abs(o.t - t) < Math.abs(a.t - t) ? o : a), f.options[0]!);
}
/** A layer turned into this Wikells product, at its nearest thickness. */
export function asWikells(l: LayerSpec, ref: FamRef, t = l.thicknessMm): LayerSpec {
  const o = nearestOption(ref.f, t);
  const lam = lambdaOf(ref.f);
  const studs = LAYER_BY_ID[ref.f.base]?.studs ? l.studs : undefined;
  return { materialId: ref.f.base, thicknessMm: o.t, ...(studs ? { studs } : {}), ...(lam ? { lambda: lam } : {}),
    wikells: { cat: ref.cat, family: ref.f.family, row: o.row, name: o.name } };
}
/** Thick insulation as the two or three boards Wikells sells that come closest. */
export const comboLayers = (l: LayerSpec, ref: FamRef, t: number): LayerSpec[] =>
  regBestCombo(ref.f, t).map((o) => asWikells({ ...l, thicknessMm: o.t }, ref, o.t));

/* ── figures ── */
export interface LayerCost { sek: number; co2: number | null; co2FromBoverket: boolean; option: WkOption | null }
export function layerCost(l: LayerSpec, part: LayerPart, idx: Map<string, FamRef>, rate: number): LayerCost {
  const ref = l.wikells ? idx.get(famKey(l.wikells.cat, l.wikells.family)) : undefined;
  const o = ref?.f.options.find((x) => x.row === l.wikells!.row) ?? ref?.f.options.find((x) => Math.abs(x.t - l.thicknessMm) < 0.5) ?? null;
  const sek = o ? priced(o, rate) : 0;
  const co2 = o?.co2 ?? null;
  if (co2 != null) return { sek, co2, co2FromBoverket: false, option: o };
  const b = l.materialId === "vent_gap" ? 0 : boverketCo2M2(l, part);
  return { sek, co2: b, co2FromBoverket: b != null && l.materialId !== "vent_gap", option: o };
}
export interface Figures { u: number; rAdded: number; costM2: number; co2M2: number; thicknessMm: number; co2Approx: boolean }
export function addedR(layers: LayerSpec[], part: LayerPart): number {
  return layerThermals(layers, part).reduce((a, x) => a + (x.ignored ? 0 : x.r), 0);
}
export const uAfterLayers = (u0: number, layers: LayerSpec[], part: LayerPart) => 1 / (1 / u0 + addedR(layers, part));
export function figuresOf(u0: number, layers: LayerSpec[], part: LayerPart, idx: Map<string, FamRef>, rate: number): Figures {
  const cs = layers.map((l) => layerCost(l, part, idx, rate));
  return {
    u: uAfterLayers(u0, layers, part), rAdded: addedR(layers, part),
    costM2: cs.reduce((a, c) => a + c.sek, 0),
    co2M2: cs.reduce((a, c) => a + (c.co2 ?? 0), 0),
    thicknessMm: layers.reduce((a, l) => a + Math.max(0, l.thicknessMm), 0),
    co2Approx: cs.some((c) => c.co2FromBoverket),
  };
}

/* ── typical renovation build-ups (outside first); `grow` marks the insulation that is sized ── */
export interface RenoSystem {
  id: string; part: LayerPart; label: string; note: string;
  layers: { family: string; base: string; t: number; grow?: boolean; studs?: boolean }[];
}
/* The same products as the Wizard's ready-made register measures (wikellsRegister.ts RECIPES), so a
   preset sized here costs what the Measures table shows for that thickness. */
export const RENO_SYSTEMS: RenoSystem[] = [
  { id: "wall-render", part: "Walls", label: "External insulation with render",
    note: "Insulation boards fixed to the outside of the existing wall, finished with render. The usual way to add insulation to a rendered or concrete façade.",
    layers: [{ family: "kvastad/slät rivputs", base: "render", t: 10 }, { family: "glasull-skalmursskiva 32", base: "gw_facade", t: 150, grow: true }] },
  { id: "wall-panel", part: "Walls", label: "External insulation with timber cladding",
    note: "A new stud layer with insulation on the outside of the existing wall, a wind barrier, a ventilated gap and timber cladding.",
    layers: [{ family: "panel + 22x45 lockläkt", base: "wood_clad", t: 22 }, { family: "", base: "vent_gap", t: 28 },
      { family: "gipsskiva vindskydd", base: "gypsum_sheath", t: 9 }, { family: "stenullsskiva 36", base: "sw", t: 145, grow: true, studs: true }] },
  { id: "roof-attic", part: "Roof", label: "Loose-fill insulation on the attic floor",
    note: "Blown glass wool on top of the existing attic floor (cold attic).",
    layers: [{ family: "sprutad glasull 36", base: "gw_blown", t: 300, grow: true }] },
  { id: "roof-boards", part: "Roof", label: "Insulation boards on the attic floor",
    note: "Mineral wool boards laid on the existing attic floor.",
    layers: [{ family: "stenullsskiva 36", base: "sw", t: 195, grow: true }] },
  { id: "floor-below", part: "Floor", label: "Insulation under the floor (from the basement or crawl space)",
    note: "Boards fixed to the underside of the existing ground floor, from the basement or crawl space.",
    layers: [{ family: "cellplast EPS S100", base: "eps", t: 100, grow: true }] },
];
export const DEFAULT_SYSTEM: Record<LayerPart, string> = { Walls: "wall-render", Roof: "roof-attic", Floor: "floor-below" };

function buildSystem(sys: RenoSystem, p: WkProducts | null, tGrow?: number): LayerSpec[] {
  return sys.layers.flatMap((s) => {
    const base: LayerSpec = { materialId: s.base, thicknessMm: s.grow && tGrow != null ? tGrow : s.t, ...(s.studs ? { studs: true } : {}) };
    if (s.base === "vent_gap") return [base];
    const ref = findFamily(p, s.family, sys.part);
    if (!ref) return [];
    return s.grow ? comboLayers(base, ref, base.thicknessMm) : [asWikells(base, ref)];
  });
}
/** The system at its usual thickness (the start of the user's own build-up). */
export const systemLayers = (sys: RenoSystem, p: WkProducts | null) => buildSystem(sys, p);
/** The system with its insulation sized so the part reaches `targetU` (null when today's U already does). */
export function sizeSystem(sys: RenoSystem, u0: number, targetU: number, p: WkProducts | null): LayerSpec[] | null {
  if (u0 <= targetU + 1e-6) return null;
  const g = sys.layers.find((s) => s.grow)!;
  const ref = findFamily(p, g.family, sys.part);
  const lam = (ref && lambdaOf(ref.f)) || LAYER_BY_ID[g.base]?.lambda || 0.04;
  const rFixed = addedR(buildSystem(sys, p, 0).filter((l) => !l.wikells || l.wikells.family !== ref?.f.family), sys.part);
  let t = Math.max(20, (1 / targetU - 1 / u0 - rFixed) * lam * 1000);
  let out = buildSystem(sys, p, t);
  // Wikells sells set thicknesses: step up until the build-up itself reaches the U-value.
  for (let k = 0; k < 30 && uAfterLayers(u0, out, sys.part) > targetU * 1.003; k++) { t *= 1.05; out = buildSystem(sys, p, t); }
  return out.filter((l) => l.thicknessMm > 0);
}

/* ── layers ⇄ measures ── */
const hash = (s: string) => { let h = 5381; for (const ch of s) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; return h.toString(36); };

/** The measure these added layers make (code by content: the same build-up is the same measure).
 *  addR makes the U-value after follow each building's own U today, like the register measures. */
export function layerMeasure(part: LayerPart, layers: LayerSpec[], u0: number, idx: Map<string, FamRef>, rate: number): Measure | null {
  const ls = layers.filter((l) => l.thicknessMm > 0);
  if (!ls.length) return null;
  const f = figuresOf(u0, ls, part, idx, rate);
  const sig = JSON.stringify(ls.map((l) => [l.wikells?.row ?? l.materialId, l.wikells?.cat ?? "", l.thicknessMm, l.studs ? 1 : 0]));
  const name = (l: LayerSpec) => l.wikells?.name ?? `${l.thicknessMm} ${LAYER_BY_ID[l.materialId]?.label ?? l.materialId}`;
  const cs = ls.map((l) => layerCost(l, part, idx, rate));
  return {
    code: `ds:${part}:${hash(sig)}`, component: part, group: "Your designs (Measures designer)",
    label: `${ls.map(name).join(" + ")} (${Math.round(f.thicknessMm)} mm)`,
    u: Math.round(f.u * 1000) / 1000, addR: Math.round(f.rAdded * 10000) / 10000,
    costPerM2: Math.round(f.costM2), co2PerM2: Math.round(f.co2M2 * 100) / 100,
    unit: "m²", meetsBbr: f.u <= (BBR_RENOVATION_U[part] ?? 0) + 1e-9,
    source: "Wikells material register 2026 (Measures designer)",
    layers: ls.map((l, i) => ({ name: name(l), t: l.thicknessMm, lambda: LAYER_BY_ID[l.materialId]?.kind === "insulation" ? l.lambda ?? LAYER_BY_ID[l.materialId]?.lambda ?? null : null,
      cost: Math.round(cs[i]!.sek * 10) / 10, co2: cs[i]!.co2, row: l.wikells?.row ?? 0 })),
    design: ls,
  };
}

/** A measure back to editable layers: the designer's own as saved; a ready-made register measure
 *  by finding each of its register rows among the products. */
export function layersOfMeasure(m: Measure | undefined, part: LayerPart, p: WkProducts | null): LayerSpec[] | null {
  if (!m) return null;
  if (Array.isArray(m.design)) return m.design as LayerSpec[];
  if (!m.layers?.length || !p) return null;
  const out: LayerSpec[] = [];
  const ins: LayerSpec[] = [], extra: LayerSpec[] = [];
  for (const rl of m.layers) {
    let hit: FamRef | null = null, opt: WkOption | undefined;
    const cats = [...PART_CATS[part], ...p.categories.map((c) => c.name)];
    for (const cn of cats) {
      const c = p.categories.find((x) => x.name === cn); if (!c) continue;
      for (const f of c.families) { const o = f.options.find((x) => x.row === rl.row && x.name === rl.name); if (o) { hit = { cat: c.name, f }; opt = o; break; } }
      if (hit) break;
    }
    if (!hit || !opt) return null;
    const l = asWikells({ materialId: hit.f.base, thicknessMm: opt.t }, hit, opt.t);
    (LAYER_BY_ID[hit.f.base]?.kind === "insulation" ? ins : extra).push(l);
  }
  // register measures list the insulation first, then the finish; outside first here
  if (part === "Walls" && extra.length) {
    const clad = extra.filter((l) => LAYER_BY_ID[l.materialId]?.kind === "cladding");
    const boards = extra.filter((l) => LAYER_BY_ID[l.materialId]?.kind !== "cladding");
    out.push(...clad, ...(clad.some((l) => l.materialId === "wood_clad") ? [{ materialId: "vent_gap", thicknessMm: 28 }] : []), ...boards, ...ins);
  } else out.push(...extra, ...ins);
  return out;
}
