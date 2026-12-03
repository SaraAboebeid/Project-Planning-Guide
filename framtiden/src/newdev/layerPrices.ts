/* Wikells prices for build-up layers (Framtiden Step 2, 2026-12-03), from the server's
   Wikells material register (GET /api/newdev/layer-prices: per material, the matching
   Wikells articles by thickness with their construction cost per m², material + labour,
   excl. overhead and VAT). A layer is priced at its thickness: the article of that
   thickness, else interpolated between the two nearest, else extended from the nearest -
   then marked approximate. */
import { useEffect, useState } from "react";
import { assemblyFigures, sizeForU, typicalAssembly, type AssemblyLayerSpec, type AssemblyPart } from "@planner/utils/newDevAssemblies";
import type { NewDevVariant } from "@planner/utils/newDevCalc";

export interface WikellsCandidate { t: number; cost: number; material: number; labour_h: number; co2: number | null; name: string; row: number; bsab: string }
export interface LayerPrices {
  available: boolean; source?: string; labour_rate_sek_h?: number | null; note?: string;
  materials: Record<string, { candidates: WikellsCandidate[]; fixed?: boolean; note?: string }>;
}
export interface LayerPrice { sek: number; approx: boolean; basis: string; note?: string }

let cache: Promise<LayerPrices> | null = null;
export function useLayerPrices(): LayerPrices | null {
  const [d, setD] = useState<LayerPrices | null>(null);
  useEffect(() => {
    cache ??= fetch("/api/newdev/layer-prices").then((r) => (r.ok ? r.json() : { available: false, materials: {} }))
      .catch(() => { cache = null; return { available: false, materials: {} }; });
    let alive = true;
    cache.then((x) => { if (alive) setD(x); });
    return () => { alive = false; };
  }, []);
  return d;
}

/** Library materials that Wikells sells as another: a precast concrete layer is concrete
 *  (Wikells' precast items are whole sandwich wall elements, not a layer). */
export const MATERIAL_ALIAS: Record<string, string> = { precast: "concrete" };

/** SEK per m² of wall/roof/slab for a layer of this material and thickness, or null. */
export function priceOf(p: LayerPrices | null, materialId: string, tMm: number): LayerPrice | null {
  const m = p?.materials?.[MATERIAL_ALIAS[materialId] ?? materialId];
  const c = m?.candidates ?? [];
  if (!c.length) return null;
  const note = m?.note;
  if (m?.fixed || c.length === 1) {
    const only = c[0]!;
    return { sek: only.cost, approx: !m?.fixed && Math.abs(only.t - tMm) > 0.5, basis: only.name, note };
  }
  const exact = c.find((x) => Math.abs(x.t - tMm) < 0.5);
  if (exact) return { sek: exact.cost, approx: false, basis: exact.name, note };
  const hi = c.findIndex((x) => x.t > tMm);
  const [a, b] = hi <= 0 ? [c[0]!, c[1]!] : hi === -1 ? [c[c.length - 2]!, c[c.length - 1]!] : [c[hi - 1]!, c[hi]!];
  const slope = (b.cost - a.cost) / (b.t - a.t || 1);
  // Thinner than any article: the labour hardly shrinks, so not below 60 % of the thinnest's price.
  const sek = Math.max(a.t > tMm ? a.cost * 0.6 : 0, a.cost + slope * (tMm - a.t));
  return { sek: Math.round(sek * 10) / 10, approx: true, basis: `${a.name} / ${b.name}`, note };
}

/* ── The Wikells products as layer materials (2026-12-03) ─────────────────────── */
export interface WkOption { t: number; cost: number; row: number; name: string; co2: number | null }
export interface WkFamily { family: string; base: string; lambda: number | null; options: WkOption[] }
export interface WkProducts { available: boolean; source?: string; categories: { name: string; families: WkFamily[] }[] }

let productsP: Promise<WkProducts> | null = null;
/** The product list once loaded (for code outside React, e.g. the simulation payloads). */
let latestProducts: WkProducts | null = null;
export function useWikellsProducts(): WkProducts | null {
  const [d, setD] = useState<WkProducts | null>(null);
  useEffect(() => {
    productsP ??= fetch("/api/newdev/wikells-products").then((r) => (r.ok ? r.json() : { available: false, categories: [] }))
      .catch(() => { productsP = null; return { available: false, categories: [] }; });
    let alive = true;
    productsP.then((x) => { latestProducts = x; if (alive) setD(x); });
    return () => { alive = false; };
  }, []);
  return d;
}

/** Product family by name (the first category a family appears in). */
export function familyIndex(p: WkProducts | null): Map<string, WkFamily> {
  const m = new Map<string, WkFamily>();
  for (const c of p?.categories ?? []) for (const f of c.families) if (!m.has(f.family)) m.set(f.family, f);
  return m;
}

/** The thickness Wikells sells nearest to `t` (or, with `atLeast`, the thinnest one not below it). */
export function nearestOption(f: WkFamily, t: number, atLeast = false): WkOption {
  if (atLeast) return f.options.find((o) => o.t >= t - 0.5) ?? f.options[f.options.length - 1]!;
  return f.options.reduce((a, o) => (Math.abs(o.t - t) < Math.abs(a.t - t) ? o : a), f.options[0]!);
}

/** A layer turned into this Wikells product, at its nearest thickness. */
export function asWikells<L extends { materialId: string; thicknessMm: number; studs?: boolean; lambda?: number; wikells?: unknown }>(l: L, f: WkFamily, atLeast = false): L {
  const o = nearestOption(f, l.thicknessMm, atLeast);
  return { ...l, materialId: f.base, thicknessMm: o.t, lambda: f.lambda ?? undefined, wikells: { family: f.family, row: o.row, name: o.name } };
}

/** The Wikells product a generic layer would most naturally become: the family of that
 *  material with the most thicknesses. */
export function defaultFamily(p: WkProducts | null, base: string): WkFamily | null {
  base = MATERIAL_ALIAS[base] ?? base;
  let best: WkFamily | null = null;
  for (const f of familyIndex(p).values()) if (f.base === base && (!best || f.options.length > best.options.length)) best = f;
  return best;
}

/** The Wikells boards of one product that together come closest to a thickness - up to
 *  three layers, as a thick insulation is built on site (e.g. 260 mm of 100 mm boards →
 *  100 + 100 + 70). Prefers reaching the thickness over falling short of it. */
export function bestCombo(f: WkFamily, t: number): WkOption[] {
  const os = f.options;
  let best: WkOption[] = [nearestOption(f, t)], score = Infinity;
  const consider = (combo: WkOption[]) => {
    const sum = combo.reduce((a, o) => a + o.t, 0);
    // Extra boards only when one board can't come close: each extra one counts as 25 mm off.
    const s = Math.abs(sum - t) + (sum < t ? (t - sum) * 0.5 : 0) + (combo.length - 1) * 25;
    if (s < score) { score = s; best = combo; }
  };
  for (let i = 0; i < os.length; i++) {
    consider([os[i]!]);
    for (let j = i; j < os.length; j++) {
      consider([os[j]!, os[i]!]);
      for (let k = j; k < os.length; k++) consider([os[k]!, os[j]!, os[i]!]);
    }
  }
  return best;
}

/** Not a product: the ventilated air gap is the only layer kept without a Wikells product. */
export const NON_WIKELLS_KEPT = new Set(["vent_gap"]);

/** A build-up in Wikells products (2026-12-03): every layer of a material Wikells sells becomes
 *  its Wikells product - thick layers as two or three boards - so every option shows only
 *  Wikells materials. Layers Wikells doesn't sell (CLT, …) are removed - only the ventilated
 *  air gap stays. Unchanged until the product list is loaded. */
export function toWikellsLayers<L extends { materialId: string; thicknessMm: number; studs?: boolean; lambda?: number; wikells?: unknown }>(
  layers: L[], p: WkProducts | null = latestProducts): L[] {
  if (!p?.available) return layers;
  return layers.flatMap((l) => {
    if (l.wikells) return [l];
    const f = defaultFamily(p, l.materialId);
    if (f) return bestCombo(f, l.thicknessMm).map((o) => asWikells({ ...l, thicknessMm: o.t }, f));
    return NON_WIKELLS_KEPT.has(l.materialId) ? [l] : [];
  });
}

/** An option's build-up for one part, in Wikells products. The user's own layers as they are;
 *  otherwise the frame's typical build-up with anything Wikells doesn't sell removed (CLT, …)
 *  and the insulation grown so it still reaches the option's U-value with the Wikells
 *  products' own λ (2026-12-03). */
export function optionLayers(v: Pick<NewDevVariant, "frameId" | "u" | "assemblies">, part: AssemblyPart,
  bPrime: number | undefined, coldAttic: boolean, p: WkProducts | null = latestProducts): AssemblyLayerSpec[] {
  const own = v.assemblies?.[part];
  if (own) return toWikellsLayers(own, p);
  const target = v.u[part];
  let ls = typicalAssembly(v.frameId, part, target, bPrime, coldAttic);
  if (!p?.available) return ls;
  ls = ls.filter((l) => NON_WIKELLS_KEPT.has(l.materialId) || defaultFamily(p, l.materialId));
  const uOf = (x: AssemblyLayerSpec[]) => assemblyFigures(x, part, { groundBPrime: bPrime }).u ?? Infinity;
  let out = toWikellsLayers(ls, p);
  // Wikells boards come in set thicknesses and their λ can differ from the general one:
  // aim a little lower until the Wikells build-up itself meets the U-value.
  for (let k = 0; k < 8 && uOf(out) > target * 1.005; k++) {
    const sized = sizeForU(ls, part, target * (1 - 0.03 * k), { groundBPrime: bPrime });
    if (!sized) break;
    out = toWikellsLayers(sized.layers, p);
    if (!sized.reached) break;
  }
  return out;
}
