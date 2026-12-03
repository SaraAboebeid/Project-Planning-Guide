/**
 * New development pipeline — the calculations behind Steps 2–5.
 *
 * Embodied carbon (A1–A5) is built bottom-up: element areas from the drawn
 * massing → material masses from the frame's build-up (insulation sized from
 * the design option's U-value) → Boverket factors per kg. Operational energy
 * comes from the RC simulation (backend /api/newdev/simulate) and is turned
 * into delivered energy, BBR primary energy, cost and carbon here, so the
 * heating system can be switched without re-simulating.
 */
import {
  BOVERKET, EPS_DENSITY_KG_M3, INSULATION_LAMBDA, AREA_RATIOS, ATEMP_PER_BTA,
  FRAME_TYPES, CLIMATE_IMPROVED_SWAP, BBR_WEIGHTING, BBR_EP_LIMIT, THERMAL_BRIDGE_ALLOWANCE,
  BUILDING_SERVICES_EXCL_FANS_KWH_M2, STUDY_PERIOD_YR, ELEMENT_LABEL, VENTILATION_SYSTEMS,
  type ElementKey, type BoverketFactor, type VentilationSystem,
} from "../config/newDevelopment";
import { CARRIERS, HVAC_SYSTEMS, GOTHENBURG_EFLH } from "../config/hvacSystems";
import { a4a5Shares, type ConstructionPart, type WikellsPick } from "./newDevWikells";
import { layerMasses, type AssemblyLayerSpec, type AssemblyPart } from "./newDevAssemblies";
import {
  BFS2026_WEIGHTS, BFS_UM_LIMIT, BFS_UM_LIMIT_ONE_STOREY_HOUSE, bfsCategory, bfsClass, bfsPelLimit, bfsRequirement,
  bfsZeroEmissionLimit, type BfsCategory, type BfsClass,
} from "../config/bfs2026";
import type { DesignShape, DesignZone, DesignWindow, DesignInterior } from "../api/client";

/* ── Types (also the shape persisted in the wizard store) ─────────────────── */
export interface NewDevBuilding {
  id: string;
  name: string;
  /** Closed or open outline, [lon, lat] pairs. */
  ring: [number, number][];
  floors: number;
  floorHeightM: number;
  use: string;            // bostad_flerfamilj | bostad_enfamilj | verksamhet
  /** Facts read from the building's own design model (Rhino, 2026-12-02); absent = estimated from the outline. */
  model?: NewDevModelFacts;
  /** Solar panels on this building's roof (Framtiden, 2026-12-03): share of each used roof
   *  slope covered (max 80 %, room for maintenance walkways) and which slopes are used.
   *  The same for every design option. */
  pv?: { coverPct?: number; slopes?: Partial<Record<"a" | "b", boolean>>;
    /** Share covered per roof slope, % (2026-12-03: each slope its own; older saves: coverPct on the used slopes). */
    cover?: Partial<Record<"a" | "b", number>>;
    /** Panel tilt per slope, degrees (default: the roof's own pitch, panels flush). */
    tilt?: Partial<Record<"a" | "b", number>> };
}

export interface NewDevModelFacts {
  source: string;                         // file name
  heatedM2: number | null;                // rooms on the storeys
  atticM2: number | null;                 // rooms in the attic
  includeAttic: boolean;                  // count the attic as heated (user option)
  livingM2: number | null;
  apartments: Record<string, number>;     // "2 ROK" -> count
  roofPitchDeg: number | null;
  /** Each façade: true compass direction it faces, its wall and its openings (m²).
   *  `normalDeg` = the direction in the model's own frame, kept so moving the model turns it again. */
  sides: { compassDeg: number; normalDeg?: number; lengthM: number; wallM2: number; windowM2: number; doorM2: number }[];
  /** The outline in the model's own metres, kept so the model can be moved or turned later. */
  local?: [number, number][];
  /** Roof volume, dormers and balconies from the model (model metres; heights from the ground floor). Drawn in 3D only. */
  roof?: DesignShape | null;
  dormers?: DesignShape[];
  addons?: (DesignShape & { kind: "balcony" | "railing" | "deck" | "canopy" })[];
  /** Rooms / apartments as thermal zones and the windows in their walls (model metres; heights from the
   *  ground floor), for the per-apartment simulation in Step 3. zref = ground-floor level in the model. */
  zones?: DesignZone[];
  windows?: DesignWindow[];
  zref?: number;
  /** Walls, doors, stairs, lifts and fittings inside, for drawing only. Not saved for the bundled
   *  pilot (loaded with the page instead: it is large). */
  interior?: DesignInterior[];
  /** Version of a bundled pilot model this building was last refreshed from. */
  pilotRev?: number;
}

/** Where a hand-placed design model sits (keyed by its file name): the model's
 *  origin on the map and its clockwise turn. Every building from that model and
 *  its guide of neighbouring buildings are placed with it (2026-12-02). */
export interface NewDevPlacement {
  lat: number;
  lon: number;
  rotation: number;
  /** The model's own existing buildings, model metres, shown as a placement guide. */
  context: [number, number][][];
  /** False until the user has placed it (a pre-loaded pilot starts unplaced). */
  placed: boolean;
}

/** Heated floor area: the model's rooms (attic only if included), else null (estimate). */
export function modelHeatedM2(b: NewDevBuilding): number | null {
  const m = b.model;
  if (!m || m.heatedM2 == null) return null;
  return m.heatedM2 + (m.includeAttic ? m.atticM2 ?? 0 : 0);
}

/** Glazed share per compass direction from the model's windows and (mostly
 *  glazed balcony) doors, for the simulation's per-façade glazing. */
export function modelWwrByOrientation(b: NewDevBuilding): Record<string, number> | undefined {
  const sides = b.model?.sides;
  if (!sides?.length) return undefined;
  const acc: Record<string, { wall: number; glass: number }> = {};
  for (const s of sides) {
    const dir = ["north", "east", "south", "west"][Math.round((((s.compassDeg % 360) + 360) % 360) / 90) % 4]!;
    const a = (acc[dir] ??= { wall: 0, glass: 0 });
    a.wall += s.wallM2; a.glass += s.windowM2 + s.doorM2;
  }
  return Object.fromEntries(Object.entries(acc).filter(([, a]) => a.wall > 0).map(([d, a]) => [d, Math.round((a.glass / a.wall) * 1000) / 1000]));
}

export interface NewDevVariant {
  id: string;
  name: string;
  color: string;
  energyLevelId: string;
  u: { wall: number; roof: number; floor: number; win: number };
  wwr: number;
  infiltrationAch: number;
  ventilationAch: number;
  heatRecovery: number;
  frameId: string;
  climateConcrete: boolean;
  heatingId: string;
  /** Ventilation system (VENTILATION_SYSTEMS id). Absent on older saves = balanced with heat recovery. */
  ventId?: string;
  /** Wikells constructions chosen per element; an absent part keeps the frame's typical build-up. */
  constructions?: Partial<Record<ConstructionPart, WikellsPick>>;
  /** Layer-by-layer build-ups (Framtiden 3D designer, 2026-12-02). A part built
   *  here sets its U-value and replaces the frame's typical build-up and any
   *  Wikells construction in the carbon count. Outside layer first. */
  assemblies?: Partial<Record<AssemblyPart, AssemblyLayerSpec[]>>;
  /** A fixed reference option (Framtiden, 2026-12-03): editing it makes the user's own copy. */
  reference?: boolean;
  /** Taken forward to Steps 3-5 (when no option is ticked, all are). */
  shortlisted?: boolean;
}

/* ── Ventilation ───────────────────────────────────────────────────────────── */
export const ventOf = (v: NewDevVariant): VentilationSystem =>
  VENTILATION_SYSTEMS.find((s) => s.id === (v.ventId ?? "ftx")) ?? VENTILATION_SYSTEMS[0]!;
/** Heat recovery the simulation sees: only balanced ventilation recovers heat. */
export const effectiveHeatRecovery = (v: NewDevVariant) => (ventOf(v).recovers ? v.heatRecovery : 0);
/** An exhaust-air heat pump IS the heating system when that ventilation is chosen. */
export const heatingIdOf = (v: NewDevVariant) => ventOf(v).heatingId ?? v.heatingId;

/** Which embodied-carbon element a Wikells construction replaces. */
const PART_ELEMENT: Record<ConstructionPart, ElementKey> = { wall: "walls", roof: "roof", floor: "ground", win: "windows" };

export interface NewDevSimResult {
  building_id: string;
  variant_id: string;
  floor_area_m2?: number;
  heating_kwh?: number;
  dhw_kwh?: number;
  lighting_kwh?: number;
  equipment_kwh?: number;
  cooling_kwh?: number;
  peak_heating_kw?: number;
  monthly_heating_kwh?: number[] | null;
  /** The same building with Boverket's category-typical use (BFS 2026:9 bilaga 1):
   *  what the energy performance number is calculated from (2026-12-03). */
  compliance?: { heating_kwh: number; dhw_kwh: number; cooling_kwh: number; peak_heating_kw: number } | null;
  error?: string;
}

/* ── Geometry ──────────────────────────────────────────────────────────────── */
/** Local metres around the outline's own centre (the backend projects the same way). */
function projectRing(ring: [number, number][]): [number, number][] {
  const pts = ring.length > 1 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1]
    ? ring.slice(0, -1) : ring;
  const lon0 = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const lat0 = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
  return pts.map((p) => [(p[0] - lon0) * mx, (p[1] - lat0) * my]);
}

export function outlineGeometry(ring: [number, number][]): { footprintM2: number; perimeterM: number } {
  if (ring.length < 3) return { footprintM2: 0, perimeterM: 0 };
  const p = projectRing(ring);
  let a = 0, per = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i]!, [x1, y1] = p[(i + 1) % p.length]!;
    a += x0 * y1 - x1 * y0;
    per += Math.hypot(x1 - x0, y1 - y0);
  }
  return { footprintM2: Math.abs(a) / 2, perimeterM: per };
}

export interface Quantities {
  footprintM2: number; perimeterM: number; btaM2: number; atempM2: number;
  areas: Record<ElementKey, number>;
}

export function quantities(b: NewDevBuilding, v: Pick<NewDevVariant, "wwr">): Quantities {
  const { footprintM2, perimeterM } = outlineGeometry(b.ring);
  const floors = Math.max(1, Math.round(b.floors));
  const bta = footprintM2 * floors;
  const facade = perimeterM * floors * b.floorHeightM;
  // A design model's own windows and doors, else the option's glazing share.
  const modelGlass = b.model?.sides?.length ? b.model.sides.reduce((a, s) => a + s.windowM2 + s.doorM2, 0) : null;
  const windows = modelGlass != null ? Math.min(0.9 * facade, modelGlass) : facade * Math.max(0, Math.min(0.9, v.wwr));
  return {
    footprintM2, perimeterM, btaM2: bta, atempM2: modelHeatedM2(b) ?? bta * ATEMP_PER_BTA,
    areas: {
      ground: footprintM2,
      floors: footprintM2 * (floors - 1),
      walls: facade - windows,
      roof: footprintM2,
      windows,
      inner_walls: bta * AREA_RATIOS.innerWallsPerBta,
      partitions: bta * AREA_RATIOS.partitionsPerBta,
    },
  };
}

/* ── Embodied carbon, A1–A5 ────────────────────────────────────────────────── */
export interface StageCarbon { a13: number; a4: number; a5: number }
export const stageTotal = (s: StageCarbon) => s.a13 + s.a4 + s.a5;
const addStage = (a: StageCarbon, b: StageCarbon): StageCarbon => ({ a13: a.a13 + b.a13, a4: a.a4 + b.a4, a5: a.a5 + b.a5 });
const ZERO: StageCarbon = { a13: 0, a4: 0, a5: 0 };

/** kg CO₂e for `kg` of one Boverket material, split by stage (A5 incl. site waste). */
export function materialCarbon(f: BoverketFactor, kg: number): StageCarbon {
  const a13 = f.a13 * kg, a4 = f.a4 * kg;
  return { a13, a4, a5: f.a51 * kg + Math.max(0, f.waste - 1) * (a13 + a4) };
}

export interface MaterialLine {
  element: ElementKey; material: string; note: string; kg: number; carbon: StageCarbon;
}

export interface EmbodiedResult {
  total: StageCarbon;
  byElement: Record<ElementKey, StageCarbon>;
  lines: MaterialLine[];
  /** Insulation thickness chosen per element to reach the U-value (mm). */
  insulationMm: Partial<Record<ElementKey, number>>;
  btaM2: number;
}

export function embodied(b: NewDevBuilding, v: NewDevVariant): EmbodiedResult {
  const q = quantities(b, v);
  const frame = FRAME_TYPES.find((f) => f.id === v.frameId) ?? FRAME_TYPES[0]!;
  const swap = (m: keyof typeof BOVERKET) => (v.climateConcrete ? CLIMATE_IMPROVED_SWAP[m] ?? m : m);
  const byElement = Object.fromEntries(Object.keys(ELEMENT_LABEL).map((k) => [k, { ...ZERO }])) as Record<ElementKey, StageCarbon>;
  const lines: MaterialLine[] = [];
  const insulationMm: Partial<Record<ElementKey, number>> = {};
  const uOf: Partial<Record<ElementKey, number>> = { walls: v.u.wall, roof: v.u.roof, ground: v.u.floor };

  const push = (element: ElementKey, mat: keyof typeof BOVERKET, kgPerM2: number, note: string) => {
    const kg = kgPerM2 * q.areas[element];
    if (!(kg > 0)) return;
    const f = BOVERKET[mat]!;
    const c = materialCarbon(f, kg);
    byElement[element] = addStage(byElement[element], c);
    lines.push({ element, material: f.name, note, kg, carbon: c });
  };

  // Layer-by-layer build-ups come first: every layer's mass × its Boverket factor.
  const built = new Set<ElementKey>();
  for (const [part, layers] of Object.entries(v.assemblies ?? {}) as [AssemblyPart, AssemblyLayerSpec[] | undefined][]) {
    if (!layers?.length) continue;
    const element = PART_ELEMENT[part];
    built.add(element);
    const area = q.areas[element];
    if (!(area > 0)) continue;
    for (const l of layers) for (const x of layerMasses(l, part, v.climateConcrete)) {
      const kg = x.kg * area;
      if (!(kg > 0)) continue;
      const c = materialCarbon(x.factor, kg);
      byElement[element] = addStage(byElement[element], c);
      lines.push({ element, material: x.factor.name, note: `${x.note} (your build-up)`, kg, carbon: c });
    }
  }

  // Wikells constructions replace the frame's typical build-up for their element
  // (its structure, insulation and cladding are all in the Wikells item).
  const picked = new Map<ElementKey, WikellsPick>(
    Object.entries(v.constructions ?? {}).filter(([part, p]) => !!p && !built.has(PART_ELEMENT[part as ConstructionPart]))
      .map(([part, p]) => [PART_ELEMENT[part as ConstructionPart], p!]));
  for (const [element, p] of picked) {
    const area = q.areas[element];
    if (!(area > 0)) continue;
    const s = a4a5Shares(p.desc);
    const a13 = p.a13KgM2 * area;
    const c = { a13, a4: a13 * s.a4, a5: a13 * s.a5 };
    byElement[element] = addStage(byElement[element], c);
    lines.push({ element, material: `Wikells ${p.code} ${p.desc}`, note: `A1–A3 from Wikells; A4/A5 from Boverket "${s.material}"`,
                 kg: (p.weightKgM2 ?? 0) * area, carbon: c });
  }

  for (const [key, bu] of Object.entries(frame.elements) as [Exclude<ElementKey, "windows">, typeof frame.elements.ground][]) {
    if (picked.has(key) || built.has(key)) continue;
    for (const l of bu.layers) push(key, swap(l.mat), l.kgM2, l.note);
    const u = uOf[key];
    if (bu.insulation && u && u > 0) {
      const lambda = INSULATION_LAMBDA[bu.insulation.mat]!;
      const thickness = Math.max(0, (1 / u - bu.insulation.rOther) * lambda);   // m
      insulationMm[key] = Math.round(thickness * 1000);
      const f = BOVERKET[bu.insulation.mat]!;
      const density = f.densityKgM3 ?? EPS_DENSITY_KG_M3;
      push(key, bu.insulation.mat, thickness * density, `${Math.round(thickness * 1000)} mm insulation for U ${u.toFixed(2)}`);
    }
  }
  if (!picked.has("windows")) push("windows", "window", BOVERKET.window!.kgPerM2!, "triple-glazed wood/aluminium windows");
  const total = Object.values(byElement).reduce(addStage, { ...ZERO });
  return { total, byElement, lines, insulationMm, btaM2: q.btaM2 };
}

/* ── Construction cost (Wikells-priced elements only) ──────────────────────── */
export interface ConstructionCost {
  /** SEK per element that has a Wikells construction; absent = not priced. */
  byPart: Partial<Record<ConstructionPart, number>>;
  totalSek: number;
}

/** Installed cost (excl. VAT) of the elements built from Wikells constructions:
 *  price per m² × the element's area. Elements left on the typical build-up,
 *  and everything else in the building, are not priced. */
export function constructionCost(b: NewDevBuilding, v: NewDevVariant): ConstructionCost {
  const q = quantities(b, v);
  const byPart: Partial<Record<ConstructionPart, number>> = {};
  for (const [part, p] of Object.entries(v.constructions ?? {}) as [ConstructionPart, WikellsPick | undefined][]) {
    // A part rebuilt layer by layer is no longer the Wikells construction (layers are not priced).
    if (p && !(part !== "win" && v.assemblies?.[part]?.length)) byPart[part] = p.costSekM2 * q.areas[PART_ELEMENT[part]];
  }
  return { byPart, totalSek: Object.values(byPart).reduce((a, x) => a + (x ?? 0), 0) };
}

/* ── Operational energy ────────────────────────────────────────────────────── */
export interface OperationalResult {
  buildingId: string;
  atempM2: number;
  /** Energy the building needs (from the simulation), kWh/yr. */
  heatNeedKwh: number; dhwNeedKwh: number;
  householdElKwh: number;        // lighting + appliances: not in BBR's energy number
  servicesElKwh: number;         // fans, pumps, lifts: added, not simulated
  /** Energy bought, kWh/yr, by carrier (heating + hot water + building services). */
  delivered: { district_heating: number; electricity: number };
  epKwhM2: number;               // BBR primary energy number
  epLimit: number | null;
  costSekYr: number;             // bought energy incl. household electricity
  carbonKgYr: number;            // building-related energy only (B6), kg CO₂e
  householdCarbonKgYr: number;
  peakKw: number;
  heatingCapexSek: number;
  monthlyHeatKwh: number[] | null;
}

export function operational(b: NewDevBuilding, v: NewDevVariant, sim: NewDevSimResult, fgeo = 1.0): OperationalResult {
  const q = quantities(b, v);
  const atemp = sim.floor_area_m2 || q.atempM2;
  const sys = HVAC_SYSTEMS.find((s) => s.id === heatingIdOf(v)) ?? HVAC_SYSTEMS[0]!;
  const heat = sim.heating_kwh ?? 0, dhw = sim.dhw_kwh ?? 0;
  const household = (sim.lighting_kwh ?? 0) + (sim.equipment_kwh ?? 0);
  // Fans from the ventilation system: SFP (kW per m³/s) × air flow × hours.
  // Flow = air changes × room volume (clear height = floor-to-floor − 0.3 m).
  const flowM3s = (v.ventilationAch * atemp * Math.max(2.2, b.floorHeightM - 0.3)) / 3600;
  const fans = ventOf(v).sfp * flowM3s * 8760;
  const services = (BUILDING_SERVICES_EXCL_FANS_KWH_M2[b.use] ?? 7) * atemp + fans;
  const eff = sys.spf.base;
  const heatDelivered = (heat + dhw) / eff;
  const isDh = sys.carrier === "district_heating";
  const delivered = {
    district_heating: isDh ? heatDelivered : 0,
    electricity: (isDh ? 0 : heatDelivered) + services,
  };
  // BBR: space heating is divided by Fgeo; hot water and services are not.
  const heatShare = heat + dhw > 0 ? heat / (heat + dhw) : 1;
  const wHeat = isDh ? BBR_WEIGHTING.district_heating : BBR_WEIGHTING.electricity;
  const ep = ((heatDelivered * heatShare) / (fgeo || 1) * wHeat
    + heatDelivered * (1 - heatShare) * wHeat
    + services * BBR_WEIGHTING.electricity) / atemp;
  const el = CARRIERS.electricity, dh = CARRIERS.district_heating;
  const cost = delivered.district_heating * dh.tariffSek + (delivered.electricity + household) * el.tariffSek;
  const carbon = delivered.district_heating * dh.carbonKgPerKwh + delivered.electricity * el.carbonKgPerKwh;
  const peak = sim.peak_heating_kw ?? (heat / GOTHENBURG_EFLH);
  const designKw = Math.max(peak, heat / GOTHENBURG_EFLH);
  const capex = sys.capexFixedSek + (sys.capexPerKwSek + (sys.groundLoopPerKwSek ?? 0)) * designKw;
  return {
    buildingId: b.id, atempM2: atemp, heatNeedKwh: heat, dhwNeedKwh: dhw, householdElKwh: household, servicesElKwh: services,
    delivered, epKwhM2: ep, epLimit: BBR_EP_LIMIT[b.use]?.limit ?? null,
    costSekYr: cost, carbonKgYr: carbon, householdCarbonKgYr: household * el.carbonKgPerKwh,
    peakKw: peak, heatingCapexSek: capex, monthlyHeatKwh: sim.monthly_heating_kwh ?? null,
  };
}

/* ── Boverket's rules from 1 Oct 2026: energy performance number, class, A0 ── */
export interface BfsPerformance {
  buildingId: string;
  category: BfsCategory;
  atempM2: number;
  /** Energiprestandatal, kWh/m²·yr: bought energy for heating, hot water, ventilation and
   *  building services × weighting factor ÷ Atemp, with category-typical use. */
  etal: number;
  requirement: number;          // BFS 2026:9 bilaga 2 tabell 1 (a + b·Fgeo)
  zeroEmissionLimit: number;    // tabell 2
  meetsEtal: boolean;
  energyClass: BfsClass;
  /** Average U of the whole envelope incl. thermal bridges, W/m²K, and its limit. */
  um: number; umLimit: number; meetsUm: boolean;
  /** Specific electric power for heating + hot water at the design temperature, W/m² (indicative). */
  pel: number; pelLimit: number; meetsPel: boolean;
}

export function bfsPerformance(b: NewDevBuilding, v: NewDevVariant, sim: NewDevSimResult, fgeo: number): BfsPerformance | null {
  const c = sim.compliance;
  if (!c) return null;
  const q = quantities(b, v);
  const atemp = sim.floor_area_m2 || q.atempM2;
  const sys = HVAC_SYSTEMS.find((s) => s.id === heatingIdOf(v)) ?? HVAC_SYSTEMS[0]!;
  const isDh = sys.carrier === "district_heating";
  // Fans: the ventilation system's SFP × the category-typical outdoor-air flow.
  const catUse = b.use === "verksamhet" ? 0.43 : 0.35;                        // l/s per m² Atemp (bilaga 1)
  const fans = ventOf(v).sfp * (catUse * atemp / 1000) * 8760;
  const services = (BUILDING_SERVICES_EXCL_FANS_KWH_M2[b.use] ?? 7) * atemp + fans;
  const heatDelivered = ((c.heating_kwh ?? 0) + (c.dhw_kwh ?? 0)) / sys.spf.base;
  const weighted = (isDh ? heatDelivered * BFS2026_WEIGHTS.district_heating : heatDelivered * BFS2026_WEIGHTS.electricity)
    + services * BFS2026_WEIGHTS.electricity;
  const etal = weighted / atemp;
  const category = bfsCategory(b.use, atemp);
  const requirement = bfsRequirement(category, fgeo);
  const zeroEmissionLimit = bfsZeroEmissionLimit(category, fgeo);
  // Um: every envelope part's U × area (+ the thermal-bridge allowance on the opaque parts) ÷ the envelope area.
  const a = q.areas;
  const tb = 1 + THERMAL_BRIDGE_ALLOWANCE;
  const ua = (v.u.wall * a.walls + v.u.roof * a.roof + v.u.floor * a.ground) * tb + v.u.win * a.windows;
  const envelope = a.walls + a.roof + a.ground + a.windows;
  const um = envelope > 0 ? ua / envelope : 0;
  const umLimit = b.use === "bostad_enfamilj" && b.floors <= 1 ? BFS_UM_LIMIT_ONE_STOREY_HOUSE : BFS_UM_LIMIT[category];
  // Pel (indicative): district heating draws no electric heating power; a heat pump
  // draws the design heat load ÷ its efficiency (seasonal SPF used for the design day).
  const pel = isDh ? 0 : ((c.peak_heating_kw ?? 0) * 1000 / sys.spf.base) / atemp;
  const pelLimit = bfsPelLimit(category, atemp, fgeo);
  return {
    buildingId: b.id, category, atempM2: atemp, etal, requirement, zeroEmissionLimit, meetsEtal: etal <= requirement + 1e-9,
    // No fossil fuel on site (every heating option here is district heating or a heat pump), and signal-responsive
    // controls are required for new homes (2 kap. 7 §) - assumed met for every new building designed to the rules.
    energyClass: bfsClass(category, etal, fgeo, { fossilOnSite: false, respondsToSignals: true }),
    um, umLimit, meetsUm: um <= umLimit + 1e-9, pel, pelLimit, meetsPel: pel <= pelLimit + 1e-9,
  };
}

/* ── One design option across all buildings ───────────────────────────────── */
export interface VariantSummary {
  variant: NewDevVariant;
  btaM2: number; atempM2: number;
  embodied: StageCarbon;
  embodiedByElement: Record<ElementKey, StageCarbon>;
  embodiedPerBta: number;                 // kg CO₂e/m² BTA, A1–A5
  operational: OperationalResult[];       // per building (only simulated ones)
  simulated: boolean;                     // every building has a result
  epKwhM2: number | null;                 // Atemp-weighted
  meetsBbr: boolean | null;
  /** BFS 2026:9 / 2026:10, per building and for the whole option (Atemp-weighted E-tal). */
  bfs: BfsPerformance[];
  etal: number | null;
  /** Every building meets the E-tal, Um and Pel limits (null = not simulated with category-typical use). */
  meetsBfs: boolean | null;
  /** The option's class: the worst of its buildings' classes. */
  energyClass: BfsClass | null;
  costSekYr: number; carbonKgYr: number;
  lifeCycleKg: number | null;             // A1–A5 + B6 over the study period
  heatingCapexSek: number;
  /** Installed cost of the Wikells-priced elements, all buildings (null = none picked). */
  constructionSek: number | null;
  /** Which elements that cost covers. */
  constructionParts: ConstructionPart[];
}

export function summarise(buildings: NewDevBuilding[], v: NewDevVariant, sims: NewDevSimResult[], fgeo = 1.0): VariantSummary {
  let emb = { ...ZERO }, bta = 0, atemp = 0;
  const byEl = Object.fromEntries(Object.keys(ELEMENT_LABEL).map((k) => [k, { ...ZERO }])) as Record<ElementKey, StageCarbon>;
  const ops: OperationalResult[] = [];
  const bfs: BfsPerformance[] = [];
  let simulated = buildings.length > 0;
  let meets = true;
  for (const b of buildings) {
    const e = embodied(b, v);
    emb = addStage(emb, e.total);
    for (const k of Object.keys(byEl) as ElementKey[]) byEl[k] = addStage(byEl[k], e.byElement[k]);
    bta += e.btaM2;
    const s = sims.find((r) => r.building_id === b.id && r.variant_id === v.id && !r.error);
    if (!s) { simulated = false; continue; }
    const o = operational(b, v, s, fgeo);
    ops.push(o);
    atemp += o.atempM2;
    if (o.epLimit != null && o.epKwhM2 > o.epLimit) meets = false;
    const p = bfsPerformance(b, v, s, fgeo);
    if (p) bfs.push(p);
  }
  const ep = atemp > 0 ? ops.reduce((a, o) => a + o.epKwhM2 * o.atempM2, 0) / atemp : null;
  const bfsComplete = simulated && bfs.length === buildings.length;
  const bfsAtemp = bfs.reduce((a, p) => a + p.atempM2, 0);
  const order: BfsClass[] = ["A0", "A", "B", "C", "D", "E", "F", "G"];
  const cost = ops.reduce((a, o) => a + o.costSekYr, 0);
  const carbon = ops.reduce((a, o) => a + o.carbonKgYr, 0);
  return {
    variant: v, btaM2: bta, atempM2: atemp || bta * ATEMP_PER_BTA,
    embodied: emb, embodiedByElement: byEl, embodiedPerBta: bta > 0 ? stageTotal(emb) / bta : 0,
    operational: ops, simulated, epKwhM2: ep, meetsBbr: simulated ? meets : null,
    bfs, etal: bfsComplete && bfsAtemp > 0 ? bfs.reduce((a, p) => a + p.etal * p.atempM2, 0) / bfsAtemp : null,
    meetsBfs: bfsComplete ? bfs.every((p) => p.meetsEtal && p.meetsUm && p.meetsPel) : null,
    energyClass: bfsComplete && bfs.length ? bfs.map((p) => p.energyClass).sort((x, y) => order.indexOf(y) - order.indexOf(x))[0]! : null,
    costSekYr: cost, carbonKgYr: carbon,
    lifeCycleKg: simulated ? stageTotal(emb) + carbon * STUDY_PERIOD_YR : null,
    heatingCapexSek: ops.reduce((a, o) => a + o.heatingCapexSek, 0),
    constructionSek: Object.keys(v.constructions ?? {}).length
      ? buildings.reduce((a, b) => a + constructionCost(b, v).totalSek, 0) : null,
    constructionParts: (Object.keys(v.constructions ?? {}) as ConstructionPart[]).filter((p) => !!v.constructions?.[p]),
  };
}

/** Signature of everything the simulation depends on, so Step 3 knows when its
 *  results are out of date (outline, floors, use, fabric, ventilation). */
export function simInputSig(buildings: NewDevBuilding[], variants: NewDevVariant[]): string {
  return JSON.stringify(["bfs2026-v1",        // results now include the category-typical run (2026-12-03)
    buildings.map((b) => [b.id, b.ring, b.floors, b.floorHeightM, b.use, modelHeatedM2(b), modelWwrByOrientation(b) ?? null]),
    variants.map((v) => [v.id, v.u, v.wwr, v.infiltrationAch, v.ventilationAch, effectiveHeatRecovery(v)]),
  ]);
}
