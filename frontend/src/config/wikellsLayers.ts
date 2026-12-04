/* Wikells prices for single layers - Step 4's layer composer, Sweden (2026-12-04).

   The same Wikells Sektionsdata material register (À-prislista 2026) that Framtiden's
   new-development build-ups use (backend/wikells_layers.py): every material Wikells builds
   with, per m² and thickness, with its material price and labour time. Two things come
   from it:
     1. The Wikells PRODUCTS as layer materials ("stenullsskiva 36", 13 categories, ~150
        families), each with the thicknesses Wikells sells and λ from its name.
     2. A real price for the planner's own generic materials (mineral wool batt, EPS …):
        the matching Wikells article at the layer's thickness.
   A layer is priced at its thickness: the article of that thickness, else interpolated
   between the two nearest (marked ≈).

   Overhead: the register's construction cost is material + labour (+ subcontracted work),
   WITHOUT overhead, while the packaged Sektionsdata build-ups (wikellsData.ts) include it.
   Wikells' own rule (Sektionsdata settings): 2.72 × the labour cost, 10 % on subcontracted
   work, none on material - added here, so a layer stands on the same footing as the
   packaged build-ups it is compared with in the optimiser.

   Carbon stays with Boverket's climate database (assemblyCosting.ts); each Wikells
   product is tied to the generic material whose Boverket entry it is. */
import { useEffect, useState } from "react";
import sektionsdata from "../data/wikells_sektionsdata.json";
import { MATERIAL_BY_ID, type AssemblyLayer, type LayerMaterial } from "./assemblyLayers";

export interface WkOption { t: number; cost: number; material?: number; labour_h?: number; row: number; name: string; co2: number | null }
export interface WkFamily { family: string; base: string; lambda: number | null; options: WkOption[] }
interface WkProducts { available: boolean; source?: string; labour_rate_sek_h?: number | null; categories: { name: string; families: WkFamily[] }[] }
interface WkCandidate { t: number; cost: number; material: number; labour_h: number; name: string; row: number }
interface WkLayerPrices { available: boolean; labour_rate_sek_h?: number | null; materials: Record<string, { candidates: WkCandidate[]; fixed?: boolean; note?: string }> }

export interface WikellsLayerData {
  source: string;
  labourRate: number;
  materials: LayerMaterial[];
  /** Wikells product families by layer id. */
  families: Record<string, WkFamily & { category: string }>;
  prices: WkLayerPrices;
}

const SETTINGS = (sektionsdata as unknown as { settings?: Record<string, number> }).settings ?? {};
/** Wikells' overhead on labour (Sektionsdata settings) - 2.72 × the labour cost. */
export const OVERHEAD_ON_LABOUR = SETTINGS["Overhead on labour"] ?? 2.72;
const DEFAULT_LABOUR_RATE = SETTINGS["Labour rate (SEK/h)"] ?? 242;

/** Framtiden's material ids (the backend's `base`) → the planner's generic material:
 *  its λ where Wikells gives none, its layer category and its Boverket carbon. */
const BASE_TO_GENERIC: Record<string, string> = {
  gw: "mw_batt", gw_facade: "mw_batt", gw_blown: "mw_blown_gl", sw: "mw_batt", sw_facade: "mw_batt", sw_roof: "mw_batt",
  eps: "eps", xps: "xps", pir: "pir", cellulose: "cellulose", woodfibre: "wood_fibre", clt: "clt", concrete: "concrete",
  screed: "concrete", aac: "lwc", brick: "brick", brick_clad: "brick_clad", gypsum: "gypsum", gypsum_sheath: "wind_board",
  plywood: "plywood", osb: "osb", wood_clad: "timber_clad", fibrecement: "fibre_cem", render: "render", steel_clad: "trp_steel",
};
/** The planner's generic materials → the register's matching articles (backend MATCH).
 *  Studs, joists, CLT and fibre-cement have none in the register. */
const GENERIC_TO_BASE: Record<string, string> = {
  mw_batt: "gw", mw_plus: "gw", mw_blown_gl: "gw_blown", mw_blown_st: "gw_blown", mw_loft: "gw_blown",
  cellulose: "cellulose", wood_fibre: "woodfibre", eps: "eps", xps: "xps", pir: "pir", concrete: "concrete",
  lwc: "aac", brick: "brick", brick_clad: "brick_clad", gypsum: "gypsum", plywood: "plywood", osb: "osb",
  wind_board: "gypsum_sheath", timber_clad: "wood_clad", render: "render", trp_steel: "steel_clad",
};
/** Thermally negligible layers Wikells sells that have no generic twin (bitumen felt: ISO 10456 λ 0.17). */
const EXTRA_LAMBDA: Record<string, { lambda: number; category: LayerMaterial["category"] }> = {
  membrane: { lambda: 0.17, category: "board" },
};

const wkId = (f: WkFamily) => `wk:${f.base}:${f.family}`;

/** The generic material whose Boverket entry a layer's carbon is read from. */
export function carbonMaterialId(materialId: string): string {
  if (!materialId.startsWith("wk:")) return materialId;
  const base = materialId.split(":")[1] ?? "";
  return BASE_TO_GENERIC[base] ?? materialId;
}

/** Wikells' overhead on subcontracted work (UE) - 10 %. Blown insulation, for one, is bought
 *  in: its register cost has no material or labour, only the subcontractor's price. */
export const OVERHEAD_ON_UE = SETTINGS["Overhead on subcontractor (UE)"] ?? 0.1;

/** The price of one option incl. Wikells' overheads, SEK/m²: the register's cost (material +
 *  labour + any subcontracted part) + 2.72 × the labour cost + 10 % of the subcontracted part. */
function withOverhead(o: { cost: number; material?: number; labour_h?: number }, rate: number): number {
  if (o.material == null || o.labour_h == null) return o.cost;   // older cache without the split
  const labour = o.labour_h * rate;
  const ue = Math.max(0, o.cost - o.material - labour);
  return o.cost + labour * OVERHEAD_ON_LABOUR + ue * OVERHEAD_ON_UE;
}

function build(products: WkProducts, prices: WkLayerPrices): WikellsLayerData {
  const rate = products.labour_rate_sek_h ?? prices.labour_rate_sek_h ?? DEFAULT_LABOUR_RATE;
  const materials: LayerMaterial[] = [];
  const families: WikellsLayerData["families"] = {};
  for (const c of products.categories) {
    for (const f of c.families) {
      const id = wkId(f);
      if (families[id] || !f.options.length) continue;
      const g = MATERIAL_BY_ID[BASE_TO_GENERIC[f.base] ?? ""];
      const extra = EXTRA_LAMBDA[f.base];
      const lambda = f.lambda ?? g?.lambda ?? extra?.lambda ?? null;
      const category = g?.category ?? extra?.category;
      if (lambda == null || !category) continue;
      const ts = f.options.map((o) => o.t);
      const ins = category === "insulation";
      materials.push({
        id, label: f.family, category, lambda,
        defaultMm: ts[Math.floor(ts.length / 2)]!, minMm: ts[0]!,
        // insulation is laid as several boards, so thicker than the thickest board is fine
        maxMm: ins ? Math.max(ts[ts.length - 1]! * 3, 400) : ts[ts.length - 1]!,
        ...(g?.framingFraction ? { framingFraction: g.framingFraction } : {}),
        note: `Wikells (${c.name}): ${ts.map((t) => `${t} mm`).join(", ")}`,
      });
      families[id] = { ...f, category: c.name };
    }
  }
  // Every lookup of a layer id (labels in packages, the report, carbon) goes through
  // MATERIAL_BY_ID - register the Wikells products there too.
  for (const m of materials) MATERIAL_BY_ID[m.id] = m;
  return { source: products.source ?? "Wikells Sektionsdata - material register (À-prislista), 2026", labourRate: rate, materials, families, prices };
}

let loading: Promise<WikellsLayerData | null> | null = null;
/** Load the Wikells layer data once (null if the server has no register). */
export function loadWikellsLayers(): Promise<WikellsLayerData | null> {
  loading ??= Promise.all([
    fetch("/api/wikells/products").then((r) => (r.ok ? r.json() : null)),
    fetch("/api/wikells/layer-prices").then((r) => (r.ok ? r.json() : null)),
  ]).then(([p, lp]: [WkProducts | null, WkLayerPrices | null]) => (p?.available && lp?.available ? build(p, lp) : null))
    .catch(() => { loading = null; return null; });
  return loading;
}

/** The Wikells layer data once loaded (null while loading or if the server has no register). */
export function useWikellsLayers(): WikellsLayerData | null {
  const [d, setD] = useState<WikellsLayerData | null>(null);
  useEffect(() => {
    let alive = true;
    loadWikellsLayers().then((x) => { if (alive) setD(x); });
    return () => { alive = false; };
  }, []);
  return d;
}

export interface LayerPrice { sek: number; approx: boolean; basis: string }

/** Price from options sorted by thickness: exact, else interpolated / extended (≈). */
function priceFromOptions(opts: { t: number; sek: number; name: string }[], t: number, fixed = false): LayerPrice | null {
  if (!opts.length) return null;
  if (fixed || opts.length === 1) {
    const o = opts[0]!;
    return { sek: o.sek, approx: !fixed && Math.abs(o.t - t) > 0.5, basis: o.name };
  }
  const exact = opts.find((o) => Math.abs(o.t - t) < 0.5);
  if (exact) return { sek: exact.sek, approx: false, basis: exact.name };
  const hi = opts.findIndex((o) => o.t > t);
  const [a, b] = hi <= 0 ? [opts[0]!, opts[1]!] : hi === -1 ? [opts[opts.length - 2]!, opts[opts.length - 1]!] : [opts[hi - 1]!, opts[hi]!];
  const slope = (b.sek - a.sek) / (b.t - a.t || 1);
  // Thinner than any article: the labour hardly shrinks, so not below 60 % of the thinnest's price.
  const sek = Math.max(a.t > t ? a.sek * 0.6 : 0, a.sek + slope * (t - a.t));
  return { sek, approx: true, basis: `${a.name} / ${b.name}` };
}

/** One layer's price per m² from Wikells (incl. overhead), or null when Wikells has none.
 *  The existing construction and air gaps cost nothing. */
export function wikellsLayerPrice(layer: AssemblyLayer, d: WikellsLayerData | null): LayerPrice | null {
  if (!d) return null;
  const fam = d.families[layer.materialId];
  if (fam) {
    return priceFromOptions(fam.options.map((o) => ({ t: o.t, sek: withOverhead(o, d.labourRate), name: o.name })), layer.thicknessMm, fam.base === "membrane");
  }
  const base = GENERIC_TO_BASE[layer.materialId];
  const m = base ? d.prices.materials[base] : undefined;
  if (!m?.candidates.length) return null;
  return priceFromOptions(m.candidates.map((c) => ({ t: c.t, sek: withOverhead(c, d.labourRate), name: c.name })), layer.thicknessMm, !!m.fixed);
}

const FREE = new Set(["existing", "air_gap"]);

export interface LayersCost { costPerM2: number | null; unpriced: string[]; approx: boolean }

/** A build-up's price per m², layer by layer. The existing construction is excluded, so the
 *  same materials cost the same whether added or used to rebuild (add/replace changes U only). */
export function wikellsLayersCost(layers: AssemblyLayer[], d: WikellsLayerData | null): LayersCost {
  let sum = 0, any = false, approx = false;
  const unpriced: string[] = [];
  for (const l of layers) {
    if (FREE.has(l.materialId)) continue;
    const p = wikellsLayerPrice(l, d);
    if (p) { sum += p.sek; any = true; approx ||= p.approx; }
    else unpriced.push(MATERIAL_BY_ID[l.materialId]?.label ?? l.materialId);
  }
  return { costPerM2: any ? Math.round(sum) : null, unpriced, approx };
}

/** "182 SEK/m² · Wikells 120 glasullsskiva 35" for one builder row. */
export function wikellsLayerNote(layer: AssemblyLayer, d: WikellsLayerData | null): string | null {
  if (!d) return null;
  if (layer.materialId === "existing") return "kept as is — no cost, no new embodied carbon";
  if (FREE.has(layer.materialId)) return null;
  const p = wikellsLayerPrice(layer, d);
  if (!p) return "no Wikells price for this material";
  return `${p.approx ? "≈ " : ""}${Math.round(p.sek).toLocaleString("sv-SE")} SEK/m² · Wikells ${p.basis}`;
}
