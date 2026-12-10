/* Renovation measures from the Wikells material register 2026, material by material (2026-12-09).
   The same register and server code as the main planner's Step 4 and Framtiden's new development
   (backend/wikells_layers.py → GET /api/poseidon/wikells-products and /wikells-layer-prices).

   A measure here is what is ADDED to the existing part, layer by layer, each layer one Wikells
   register row at a thickness Wikells sells (thick insulation as two or three boards):
     Walls  - external insulation + render, or + wind-barrier board and timber cladding
     Roof   - insulation blown onto the attic floor
     Floor  - insulation boards fixed from the crawl space
   Price per m² = Σ the rows' construction cost + Wikells' overhead (Sektionsdata settings:
   2.72 × labour cost, 10 % on subcontracted work), as the main planner does, so it compares
   with the packaged Sektionsdata items (windows). Carbon = Σ Wikells' kg CO2e per m².
   The U-value after depends on the building: U = 1 / (1/U_before + Σ thickness/λ).

   Windows (2026-12-10): complete window units from the same register (BSAB NSC.11x,
   GET /api/poseidon/wikells-windows), priced per piece in a Swedish module size; per m² of
   window = (piece cost + the same overheads) ÷ module area. The Wizard's catalogue holds one
   measure per window family at a reference module (the size nearest 12x12, a typical apartment
   window); the Measures designer can pick any module. Sektionsdata windows only as a fallback. */
import { SEKTIONSDATA } from "./sektionsdata";
import { bumpCatalogue } from "./catalogueStore";

export interface WkOption { t: number; cost: number; material?: number; labour_h?: number; row: number; name: string; co2: number | null }
export interface WkFamily { family: string; base: string; lambda: number | null; options: WkOption[] }
export interface WkProducts { available: boolean; source?: string; labour_rate_sek_h?: number | null; categories: { name: string; families: WkFamily[] }[] }
interface WkLayerPrices { available: boolean; labour_rate_sek_h?: number | null; materials: Record<string, { candidates: WkOption[] }> }

export type RegPart = "Walls" | "Roof" | "Floor";
export interface RegLayer { name: string; t: number; lambda: number | null; cost: number; co2: number | null; row: number }
export interface RegMeasure {
  code: string; part: RegPart; group: string; label: string;
  layers: RegLayer[];
  addR: number;            // thermal resistance added, m²K/W
  costPerM2: number;       // incl. Wikells' overheads
  co2PerM2: number | null;
}

const S = SEKTIONSDATA.settings ?? {};
const OH_LABOUR = S["Overhead on labour"] ?? 2.72;
const OH_UE = S["Overhead on subcontractor (UE)"] ?? 0.1;

/** Register cost + Wikells' overheads, SEK/m² (or per piece). Blown insulation is bought in (UE): no material or labour in its row. */
export function priced(o: { cost: number; material?: number | null; labour_h?: number | null }, rate: number): number {
  if (o.material == null || o.labour_h == null) return o.cost;
  const labour = o.labour_h * rate;
  const ue = Math.max(0, o.cost - o.material - labour);
  return o.cost + OH_LABOUR * labour + OH_UE * ue;
}

/** λ: the register's, else the λ class in the name ("… 37" → 0.037), else typical for the material. */
const LAMBDA_DEFAULT: Record<string, number> = { eps: 0.037, xps: 0.034, cellulose: 0.040, woodfibre: 0.040, gw_blown: 0.042, sw: 0.036, gw: 0.035, sw_facade: 0.037, gw_facade: 0.032, sw_roof: 0.036, pir: 0.023 };
export function lambdaOf(f: WkFamily): number | null {
  if (f.lambda) return f.lambda;
  const m = /\b(3\d|4\d)\b/.exec(f.family);
  if (m) return Number(m[1]) / 1000;
  return LAMBDA_DEFAULT[f.base] ?? null;
}

/** The boards of one family that together come closest to a thickness (up to three, reaching rather than falling short). */
export function bestCombo(f: WkFamily, t: number): WkOption[] {
  const os = f.options;
  let best: WkOption[] = [os[0]!], score = Infinity;
  const consider = (c: WkOption[]) => {
    const sum = c.reduce((a, o) => a + o.t, 0);
    const s = Math.abs(sum - t) + (sum < t ? (t - sum) * 0.5 : 0) + (c.length - 1) * 25;
    if (s < score) { score = s; best = c; }
  };
  for (let i = 0; i < os.length; i++) {
    consider([os[i]!]);
    for (let j = i; j < os.length; j++) { consider([os[j]!, os[i]!]); for (let k = j; k < os.length; k++) consider([os[k]!, os[j]!, os[i]!]); }
  }
  return best;
}

/* What can be added to each part: the families (register category → family names) and thicknesses tried. */
const RECIPES: { part: RegPart; group: string; cat: string; families: RegExp; thick: number[]; extra: string[] }[] = [
  { part: "Walls", group: "External insulation + render", cat: "Wall insulation",
    families: /^(stenull markskiva 37|cellplast fasadskiva EPS S80|glasull-skalmursskiva 32)$/i, thick: [50, 80, 100, 120, 150, 200], extra: ["render"] },
  { part: "Walls", group: "External insulation + timber cladding", cat: "Wall insulation",
    families: /^(stenullsskiva 36|stenullsskiva 33|glasullsskiva 33 UNI)$/i, thick: [45, 70, 95, 120, 145, 170, 195], extra: ["gypsum_sheath", "wood_clad"] },
  { part: "Roof", group: "Attic floor, blown insulation", cat: "Roof & attic insulation",
    families: /^sprutad (glasull|stenull|cellulosa|träfiber)/i, thick: [150, 200, 250, 300, 350, 400, 500], extra: [] },
  { part: "Roof", group: "Attic floor, insulation boards", cat: "Roof & attic insulation",
    families: /^(stenullsskiva 36|glasullsskiva 35|stenullsmatta 37)$/i, thick: [95, 120, 145, 195, 245, 300], extra: [] },
  { part: "Floor", group: "From the crawl space", cat: "Floor & joist insulation",
    families: /^(cellplast-krypgrundskiva|cellplast EPS S100|stenullsskiva 36)$/i, thick: [50, 70, 100, 150, 200], extra: [] },
];
const EXTRA_NAME: Record<string, string> = { render: "render", gypsum_sheath: "wind-barrier board", wood_clad: "timber cladding" };

let measures: RegMeasure[] = [];
let info: { source: string; loaded: boolean; error: string | null } = { source: "", loaded: false, error: null };
export const registerMeasures = () => measures;
export const registerInfo = () => info;
/* The raw register (for the Measures designer): products by category, and the windows. */
let products: WkProducts | null = null;
let windows: WkWindows | null = null;
let labourRate: number = S["Labour rate (SEK/h)"] ?? 242;
export const registerProducts = () => products;
export const registerWindows = () => windows;
export const registerLabourRate = () => labourRate;

/* ── Windows ── */
export interface WkWindowOption {
  module: string; w: number; h: number; area_m2: number;
  cost: number;            // SEK per piece, construction cost (excl. overheads and VAT)
  cost_m2: number; material: number; labour_h: number;
  co2: number | null; co2_m2: number | null; row: number; name: string;
}
export interface WkWindowFamily {
  family: string; subheading: string; bsab: string; frame: string; glazing: string; opening: string; u: number; label: string;
  options: WkWindowOption[];
}
export interface WkWindows { available: boolean; source?: string; labour_rate_sek_h?: number | null; families: WkWindowFamily[] }
export interface WindowMeasure {
  code: string; family: WkWindowFamily; option: WkWindowOption;
  u: number; costPerM2: number; costPerPiece: number; co2PerM2: number | null; label: string;
}
/** The reference module of a family: 12x12 if Wikells sells it, else the size nearest its area (1.44 m²). */
export const referenceOption = (f: WkWindowFamily): WkWindowOption =>
  f.options.find((o) => o.module === "12x12")
  ?? f.options.reduce((a, o) => (Math.abs(o.area_m2 - 1.44) < Math.abs(a.area_m2 - 1.44) ? o : a), f.options[0]!);
export const windowCode = (f: WkWindowFamily, o: WkWindowOption) => `wkw:${f.family}:${o.module}:${o.row}`;
/** A window family at one module size as a measure: per m² of window incl. Wikells' overheads. */
export function windowMeasure(f: WkWindowFamily, o: WkWindowOption, rate = labourRate): WindowMeasure {
  const piece = priced(o, rate);
  return {
    code: windowCode(f, o), family: f, option: o, u: f.u,
    costPerPiece: Math.round(piece), costPerM2: Math.round(piece / o.area_m2),
    co2PerM2: o.co2_m2 ?? (o.co2 != null ? o.co2 / o.area_m2 : null),
    label: `${f.label} ${o.module}`,
  };
}
/** One measure per window family, at its reference module (what the Wizard's catalogue lists).
 *  Fixed (non-opening) panes are left out here - as the only window of a flat they would win every
 *  "cheapest" suggestion; the Measures designer still offers them. */
export const registerWindowMeasures = (): WindowMeasure[] =>
  windows?.available ? windows.families.filter((f) => f.options.length && f.opening !== "fixed").map((f) => windowMeasure(f, referenceOption(f))) : [];

function build(p: WkProducts, lp: WkLayerPrices): RegMeasure[] {
  const rate = p.labour_rate_sek_h ?? lp.labour_rate_sek_h ?? S["Labour rate (SEK/h)"] ?? 242;
  const out: RegMeasure[] = [];
  for (const r of RECIPES) {
    const extras: RegLayer[] = r.extra.flatMap((id) => {
      const c = lp.materials[id]?.candidates?.[0];
      return c ? [{ name: c.name, t: c.t, lambda: null, cost: priced(c, rate), co2: c.co2, row: c.row }] : [];
    });
    if (extras.length < r.extra.length) continue;   // a finishing layer is missing from the register
    const fams = p.categories.find((c) => c.name === r.cat)?.families.filter((f) => r.families.test(f.family)) ?? [];
    for (const f of fams) {
      const lam = lambdaOf(f);
      if (!lam || !f.options.length) continue;
      const seen = new Set<string>();
      for (const t of r.thick) {
        const combo = bestCombo(f, t);
        const sum = combo.reduce((a, o) => a + o.t, 0);
        const key = combo.map((o) => o.t).sort().join("+");
        if (seen.has(key) || Math.abs(sum - t) > t * 0.25) continue;
        seen.add(key);
        const ins: RegLayer[] = combo.map((o) => ({ name: o.name, t: o.t, lambda: lam, cost: priced(o, rate), co2: o.co2, row: o.row }));
        const layers = [...ins, ...extras];
        const co2s = layers.map((l) => l.co2);
        out.push({
          code: `wk:${r.part}:${f.family}:${key}:${r.extra.join("+")}`, part: r.part, group: r.group,
          label: `${f.family} ${sum} mm${combo.length > 1 ? ` (${combo.map((o) => o.t).join(" + ")})` : ""}${r.extra.length ? " + " + r.extra.map((x) => EXTRA_NAME[x]).join(" + ") : ""}`,
          layers, addR: ins.reduce((a, l) => a + l.t / 1000 / lam, 0),
          costPerM2: Math.round(layers.reduce((a, l) => a + l.cost, 0)),
          co2PerM2: co2s.some((c) => c == null) ? null : co2s.reduce<number>((a, c) => a + (c ?? 0), 0),
        });
      }
    }
  }
  return out;
}

let started = false;
/** Load the register once; the Wizard's catalogue rebuilds when it arrives. */
export function loadRegister() {
  if (started) return;
  started = true;
  Promise.all([
    fetch("/api/poseidon/wikells-products").then((r) => (r.ok ? r.json() : null)),
    fetch("/api/poseidon/wikells-layer-prices").then((r) => (r.ok ? r.json() : null)),
    // windows on their own: without them the Wizard falls back to Sektionsdata windows
    fetch("/api/poseidon/wikells-windows").then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]).then(([p, lp, w]: [WkProducts | null, WkLayerPrices | null, WkWindows | null]) => {
    windows = w?.available ? w : null;
    if (!p?.available || !lp?.available) { info = { source: "", loaded: true, error: "The Wikells material register is not installed on this server." }; bumpCatalogue(); return; }
    products = p;
    labourRate = p.labour_rate_sek_h ?? lp.labour_rate_sek_h ?? labourRate;
    measures = build(p, lp);
    info = { source: p.source ?? "Wikells material register 2026", loaded: true, error: null };
    bumpCatalogue();
  }, (e) => { started = false; info = { source: "", loaded: true, error: String(e) }; bumpCatalogue(); });
}
