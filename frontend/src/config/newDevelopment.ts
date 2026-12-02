/**
 * New development pipeline — design data for planned (not yet built) buildings.
 *
 * Three kinds of number live here, and each says which it is:
 *  - SOURCED: Boverket's climate database (material factors), BBR (energy rules).
 *  - TYPICAL DESIGN VALUE: what a Swedish design at that ambition level usually
 *    specifies. Editable per design option in Step 2.
 *  - PROVISIONAL: engineering estimates of material quantities per m² of a
 *    building element. These are the weakest numbers and are flagged so the UI
 *    shows it. Replace them with a project's own bill of quantities when known.
 */

/* ── Boverket climate database, version 02.07.000 (fetched 2026-11-27) ───────
   kg CO₂e per kg, "typical" A1–A3 value. A4 = transport to site, A5.1 =
   installation, waste = Boverket's waste factor (1.05 = 5 % extra bought and
   thrown away on site). A5 is computed as in a climate declaration:
   A5.1 + (waste − 1) × (A1–A3 + A4) — the same formula as a4a5PerKg in
   utils/materialRecommendation.ts. */
export interface BoverketFactor {
  name: string;          // Boverket resource name, as published
  id: number;            // Boverket ResourceId
  a13: number;
  a4: number;
  a51: number;
  waste: number;
  /** Boverket's own conversion, when it gives one. */
  densityKgM3?: number;
  kgPerM2?: number;
}

export const BOVERKET_VERSION = "Boverket klimatdatabas 02.07.000 (typical values, fetched 2026-11-27)";

export const BOVERKET: Record<string, BoverketFactor> = {
  concrete_c30:    { name: "Ready-mix made concrete, buildings C30/37", id: 6000000032, a13: 0.116, a4: 0.00472, a51: 0.00449, waste: 1.03, densityKgM3: 2350 },
  concrete_c30_ci: { name: "Ready-mix made concrete, buildings climate-improved C30/37", id: 6000000033, a13: 0.0867, a4: 0.00472, a51: 0.00339, waste: 1.03, densityKgM3: 2350 },
  concrete_c25:    { name: "Ready-mix made concrete, buildings C25/30", id: 6000000029, a13: 0.103, a4: 0.00472, a51: 0.004, waste: 1.03, densityKgM3: 2350 },
  concrete_c25_ci: { name: "Ready-mix made concrete, buildings climate-improved C25/30", id: 6000000028, a13: 0.077, a4: 0.00472, a51: 0.00303, waste: 1.03, densityKgM3: 2350 },
  precast:         { name: "Precast reinforced concrete, other", id: 6000000077, a13: 0.198, a4: 0.0539, a51: 0, waste: 1.0, densityKgM3: 2400 },
  precast_ci:      { name: "Precast reinforced concrete, other, climate-improved", id: 6000000078, a13: 0.149, a4: 0.0539, a51: 0, waste: 1.0, densityKgM3: 2400 },
  rebar:           { name: "Steel rebar, unprocessed, 100 % scrap-based, excl. alloy", id: 6000000154, a13: 0.596, a4: 0.0989, a51: 0.076, waste: 1.09, densityKgM3: 7850 },
  clt:             { name: "Cross-laminated timber, u 12 %, coniferius", id: 6000000167, a13: 0.096, a4: 0.045, a51: 0.00825, waste: 1.05, densityKgM3: 465 },
  glulam:          { name: "Glulam, u 12 %, spruce", id: 6000000168, a13: 0.106, a4: 0.045, a51: 0.00888, waste: 1.05, densityKgM3: 434 },
  sawn:            { name: "Sawn timber, u 16 %, coniferous", id: 6000000007, a13: 0.064, a4: 0.0225, a51: 0.0103, waste: 1.1, densityKgM3: 455 },
  steel:           { name: "Structural steel, all sorts, 80 % primary material", id: 6000000150, a13: 2.52, a4: 0.0989, a51: 0.162, waste: 1.05, densityKgM3: 7850 },
  light_steel:     { name: "Light-weight steel profile, primary", id: 6000000152, a13: 2.41, a4: 0.036, a51: 0.061, waste: 1.02, densityKgM3: 7850 },
  glasswool:       { name: "Glasswool, batts and rolls", id: 6000000001, a13: 0.89, a4: 0.045, a51: 0.081, waste: 1.07, densityKgM3: 18.7 },
  glasswool_blown: { name: "Glasswool, blowing wool, attic floor", id: 6000000005, a13: 0.9, a4: 0.045, a51: 0.0117, waste: 1.01, densityKgM3: 15 },
  eps:             { name: "EPS, expanded polystyrene", id: 6000000131, a13: 3.2, a4: 0.045, a51: 0.283, waste: 1.07 },
  gypsum:          { name: "Gypsum, standard plasterboard", id: 6000000020, a13: 0.227, a4: 0.0315, a51: 0.0378, waste: 1.12, densityKgM3: 710 },
  particle:        { name: "Particle board", id: 6000000000, a13: 0.39, a4: 0.0629, a51: 0.055, waste: 1.1, densityKgM3: 700 },
  osb:             { name: "OSB", id: 6000000024, a13: 0.358, a4: 0.0809, a51: 0.0528, waste: 1.1, densityKgM3: 607 },
  screed:          { name: "Floor screeds, < 22 % cement", id: 6000000101, a13: 0.176, a4: 0.045, a51: 0.0265, waste: 1.1, densityKgM3: 1750 },
  window:          { name: "Window, wood/aluminium, side hung, triple-glazed", id: 6000000103, a13: 2.3, a4: 0.0539, a51: 0, waste: 1.0, kgPerM2: 39.2 },
  membrane:        { name: "Bitumen waterproofing membrane, single layer", id: 6000000141, a13: 0.65, a4: 0.045, a51: 0.0429, waste: 1.05, kgPerM2: 5.5 },
};

/** EPS has no density in Boverket's entry: 20 kg/m³ is a common grade for
 *  slabs and walls (EPS 100–150 is 20–25 kg/m³). Provisional. */
export const EPS_DENSITY_KG_M3 = 20;

/** Thermal conductivity used to size the insulation from the target U-value
 *  (W/mK, typical declared values for each product type). */
export const INSULATION_LAMBDA: Record<string, number> = {
  glasswool: 0.036, glasswool_blown: 0.041, eps: 0.036,
};

/* ── Building elements and how much of each the building has ─────────────── */
export type ElementKey = "ground" | "floors" | "walls" | "roof" | "windows" | "inner_walls" | "partitions";

export const ELEMENT_LABEL: Record<ElementKey, string> = {
  ground: "Ground slab & foundation",
  floors: "Intermediate floors",
  walls: "External walls",
  roof: "Roof",
  windows: "Windows & glazed doors",
  inner_walls: "Load-bearing inner walls",
  partitions: "Partition walls",
};

/** Areas not taken from the drawn geometry, per m² of gross floor area (BTA).
 *  Provisional engineering estimates for Swedish residential blocks. */
export const AREA_RATIOS = {
  innerWallsPerBta: 0.25,   // m² of load-bearing inner wall (apartment-separating, stairwells)
  partitionsPerBta: 0.45,   // m² of non-load-bearing partition
  provisional: true,
  source: "Engineering estimate for Swedish multi-family blocks (no project data). Replace with the project's own quantities.",
};

/** Heated floor area (Atemp) as a share of gross floor area (BTA): external
 *  walls, shafts and stairs take the rest. Typically 0.85–0.92. */
export const ATEMP_PER_BTA = 0.9;

/* ── Structural frames ──────────────────────────────────────────────────────
   Each element is a list of layers: a Boverket material and its mass per m² of
   element (kg/m², PROVISIONAL), plus where the insulation goes. The insulation
   thickness is NOT fixed - it comes from the design option's U-value. */
export interface Layer { mat: keyof typeof BOVERKET; kgM2: number; note: string }
export interface ElementBuildUp {
  layers: Layer[];
  /** Material of the insulation layer sized from the U-value, and the thermal
   *  resistance (m²K/W) of everything else in the build-up incl. surfaces. */
  insulation?: { mat: "glasswool" | "glasswool_blown" | "eps"; rOther: number };
}

export interface FrameType {
  id: string;
  name: string;
  description: string;
  /** Windows are the same for every frame (added separately). */
  elements: Record<Exclude<ElementKey, "windows">, ElementBuildUp>;
  provisional: true;
}

const groundSlab = (concrete: keyof typeof BOVERKET): ElementBuildUp => ({
  layers: [
    { mat: concrete, kgM2: 0.10 * 2350, note: "100 mm slab on ground" },
    { mat: concrete, kgM2: 0.06 * 2350, note: "edge beams and footings, as 60 mm spread over the slab" },
    { mat: "rebar", kgM2: 8, note: "reinforcement mesh and edge-beam bars" },
  ],
  insulation: { mat: "eps", rOther: 1.2 },   // the ground itself adds most of this (ISO 13370, typical slab)
});

const partitions: ElementBuildUp = {
  layers: [
    { mat: "light_steel", kgM2: 3.5, note: "steel studs" },
    { mat: "gypsum", kgM2: 4 * 0.0125 * 710, note: "2 × 12.5 mm plasterboard each side" },
  ],
};

export const FRAME_TYPES: FrameType[] = [
  {
    id: "concrete",
    name: "Concrete frame",
    description: "Cast-in-place concrete slabs and walls, concrete sandwich facade - the most common frame for Swedish apartment blocks.",
    provisional: true,
    elements: {
      ground: groundSlab("concrete_c25"),
      floors: { layers: [
        { mat: "concrete_c30", kgM2: 0.25 * 2350, note: "250 mm cast slab" },
        { mat: "rebar", kgM2: 18, note: "slab reinforcement" },
      ] },
      walls: { layers: [
        { mat: "precast", kgM2: 0.15 * 2400, note: "150 mm inner leaf (precast sandwich, incl. reinforcement)" },
        { mat: "precast", kgM2: 0.07 * 2400, note: "70 mm outer leaf" },
      ], insulation: { mat: "eps", rOther: 0.35 } },
      roof: { layers: [
        { mat: "concrete_c30", kgM2: 0.22 * 2350, note: "220 mm roof slab" },
        { mat: "rebar", kgM2: 14, note: "slab reinforcement" },
        { mat: "membrane", kgM2: 2 * 5.5, note: "two-layer bitumen membrane" },
      ], insulation: { mat: "eps", rOther: 0.3 } },
      inner_walls: { layers: [
        { mat: "concrete_c30", kgM2: 0.18 * 2350, note: "180 mm cast wall" },
        { mat: "rebar", kgM2: 8, note: "wall reinforcement" },
      ] },
      partitions,
    },
  },
  {
    id: "clt",
    name: "Cross-laminated timber (CLT)",
    description: "Solid timber slabs and walls (KL-trä) on a concrete ground slab, with a screed for footfall sound.",
    provisional: true,
    elements: {
      ground: groundSlab("concrete_c25"),
      floors: { layers: [
        { mat: "clt", kgM2: 0.20 * 465, note: "200 mm CLT slab" },
        { mat: "screed", kgM2: 0.05 * 1750, note: "50 mm screed (acoustics)" },
        { mat: "gypsum", kgM2: 2 * 0.0125 * 710, note: "2 × 12.5 mm fire ceiling" },
        { mat: "steel", kgM2: 2, note: "steel connectors and brackets" },
      ] },
      walls: { layers: [
        { mat: "clt", kgM2: 0.10 * 465, note: "100 mm CLT wall" },
        { mat: "steel", kgM2: 1, note: "steel connectors" },
        { mat: "gypsum", kgM2: 2 * 0.0125 * 710, note: "2 × 12.5 mm inside" },
        { mat: "sawn", kgM2: 0.022 * 455 + 0.028 * 455 * 0.3, note: "22 mm timber cladding + battens" },
      ], insulation: { mat: "glasswool", rOther: 0.9 } },
      roof: { layers: [
        { mat: "clt", kgM2: 0.20 * 465, note: "200 mm CLT roof slab" },
        { mat: "membrane", kgM2: 2 * 5.5, note: "two-layer bitumen membrane" },
      ], insulation: { mat: "glasswool", rOther: 1.4 } },
      inner_walls: { layers: [
        { mat: "clt", kgM2: 0.10 * 465, note: "100 mm CLT wall" },
        { mat: "gypsum", kgM2: 4 * 0.0125 * 710, note: "2 × 12.5 mm each side" },
      ] },
      partitions,
    },
  },
  {
    id: "timber_frame",
    name: "Light timber frame",
    description: "Timber studs and joists with boards - the usual frame for detached and terraced houses and low blocks.",
    provisional: true,
    elements: {
      ground: groundSlab("concrete_c25"),
      floors: { layers: [
        { mat: "sawn", kgM2: 0.045 * 0.22 / 0.6 * 455, note: "45 × 220 joists at 600 mm" },
        { mat: "particle", kgM2: 0.022 * 700, note: "22 mm particle board" },
        { mat: "gypsum", kgM2: 0.0125 * 710, note: "12.5 mm ceiling" },
      ] },
      walls: { layers: [
        { mat: "sawn", kgM2: 0.045 * 0.195 / 0.6 * 455 + 0.022 * 455, note: "45 × 195 studs at 600 mm + 22 mm cladding" },
        { mat: "osb", kgM2: 0.011 * 607, note: "11 mm OSB" },
        { mat: "gypsum", kgM2: 0.0125 * 710, note: "12.5 mm inside" },
      ], insulation: { mat: "glasswool", rOther: 0.6 } },
      roof: { layers: [
        { mat: "sawn", kgM2: 0.045 * 0.17 / 0.6 * 455 * 1.6, note: "trusses at 600 mm" },
        { mat: "osb", kgM2: 0.022 * 607 * 0.6, note: "roof boarding" },
        { mat: "membrane", kgM2: 5.5, note: "roofing underlay" },
      ], insulation: { mat: "glasswool_blown", rOther: 0.4 } },
      inner_walls: { layers: [
        { mat: "sawn", kgM2: 0.045 * 0.095 / 0.6 * 455, note: "45 × 95 studs" },
        { mat: "gypsum", kgM2: 2 * 0.0125 * 710, note: "12.5 mm each side" },
      ] },
      partitions,
    },
  },
  {
    id: "steel_hollowcore",
    name: "Steel frame + hollow-core slabs",
    description: "Steel columns and beams with precast hollow-core slabs - common for offices and mixed-use blocks.",
    provisional: true,
    elements: {
      ground: groundSlab("concrete_c25"),
      floors: { layers: [
        { mat: "precast", kgM2: 0.27 * 2400 * 0.55, note: "270 mm hollow-core slab (≈55 % solid)" },
        { mat: "screed", kgM2: 0.05 * 1750, note: "50 mm topping" },
        { mat: "steel", kgM2: 22, note: "columns and beams per m² of floor" },
      ] },
      walls: { layers: [
        { mat: "light_steel", kgM2: 8, note: "steel-stud infill wall" },
        { mat: "gypsum", kgM2: 3 * 0.0125 * 710, note: "plasterboard + sheathing board" },
        { mat: "steel", kgM2: 6, note: "facade sheet cladding" },
      ], insulation: { mat: "glasswool", rOther: 0.5 } },
      roof: { layers: [
        { mat: "precast", kgM2: 0.27 * 2400 * 0.55, note: "270 mm hollow-core roof slab" },
        { mat: "membrane", kgM2: 2 * 5.5, note: "two-layer bitumen membrane" },
      ], insulation: { mat: "eps", rOther: 0.3 } },
      inner_walls: { layers: [
        { mat: "concrete_c30", kgM2: 0.20 * 2350 * 0.3, note: "stability cores (stairs, lifts) as 30 % of inner walls" },
        { mat: "light_steel", kgM2: 3.5 * 0.7, note: "steel studs for the rest" },
        { mat: "gypsum", kgM2: 4 * 0.0125 * 710 * 0.7, note: "plasterboard" },
      ] },
      partitions,
    },
  },
];

/** Materials swapped in when "climate-improved concrete" is ticked. */
export const CLIMATE_IMPROVED_SWAP: Partial<Record<keyof typeof BOVERKET, keyof typeof BOVERKET>> = {
  concrete_c30: "concrete_c30_ci", concrete_c25: "concrete_c25_ci", precast: "precast_ci",
};

/* ── Energy ambition levels (TYPICAL DESIGN VALUES, editable in Step 2) ───── */
export interface EnergyLevel {
  id: string;
  name: string;
  description: string;
  u: { wall: number; roof: number; floor: number; win: number };
  /** Air changes per hour: leakage through the envelope, and mechanical
   *  supply/exhaust with its heat-recovery efficiency (0 = exhaust only). */
  infiltrationAch: number;
  ventilationAch: number;
  heatRecovery: number;
}

export const ENERGY_LEVELS: EnergyLevel[] = [
  {
    id: "bbr", name: "Building regulations (BBR)",
    description: "What a typical design that just meets BBR's energy requirement specifies.",
    u: { wall: 0.18, roof: 0.13, floor: 0.15, win: 1.0 },
    infiltrationAch: 0.10, ventilationAch: 0.5, heatRecovery: 0.75,
  },
  {
    id: "low", name: "Low-energy building",
    description: "Thicker insulation, better windows and an airtight envelope - often what a city's own land-allocation requirement asks for.",
    u: { wall: 0.12, roof: 0.08, floor: 0.10, win: 0.8 },
    infiltrationAch: 0.06, ventilationAch: 0.5, heatRecovery: 0.82,
  },
  {
    id: "passive", name: "Passive house (FEBY)",
    description: "Very well insulated and airtight, so the ventilation air can carry most of the heating.",
    u: { wall: 0.08, roof: 0.06, floor: 0.08, win: 0.7 },
    infiltrationAch: 0.03, ventilationAch: 0.5, heatRecovery: 0.88,
  },
];
/** The energy model has no thermal bridges (junctions, balcony slabs, window
 *  reveals), and the U-values above are for the plain wall, roof and floor.
 *  This share is added to their transmission so heating is not underestimated -
 *  a common simplified allowance in Swedish early-stage calculations. Provisional. */
export const THERMAL_BRIDGE_ALLOWANCE = 0.2;
export const THERMAL_BRIDGE_NOTE = "Thermal bridges (junctions, balcony slabs, window reveals) are not modelled one by one: 20 % is added to the wall, roof and floor heat loss (provisional).";

export const ENERGY_LEVEL_NOTE ="Typical design values for each ambition level, not regulation figures - edit them to the project's own. 0.5 air changes per hour is the usual supply-air rate (about 0.35 l/s per m² of floor).";

/* ── Heating systems for a new building (from the Step 4 catalogue) ───────── */
export const NEW_HEATING_IDS = ["dh_keep", "gshp", "eahp", "ashp"] as const;
export const NEW_HEATING_LABEL: Record<string, string> = {
  dh_keep: "District heating",
  gshp: "Ground-source heat pump",
  eahp: "Exhaust-air heat pump",
  ashp: "Air-to-water heat pump",
};

/* ── BBR energy requirement (primary energy number) ─────────────────────────
   BBR 29 (BFS 2020:4), section 9:2: EP = Σ (E_heat / F_geo + E_cool + E_dhw +
   E_building-services) × weighting factor / Atemp, in kWh/m² per year.
   Household and business electricity are excluded. Check against the
   regulation in force before relying on it - Boverket's rules were reissued
   in 2025. */
export const BBR_WEIGHTING = { electricity: 1.8, district_heating: 0.7, biomass: 0.6, source: "BBR 29 (BFS 2020:4), 9:2a viktningsfaktorer" };
export const BBR_EP_LIMIT: Record<string, { limit: number; label: string }> = {
  bostad_flerfamilj: { limit: 75, label: "Apartment building" },
  bostad_enfamilj:   { limit: 90, label: "Single-family house (Atemp > 130 m²)" },
  verksamhet:        { limit: 70, label: "Non-residential premises" },
};
export const BBR_SOURCE = "BBR 29 (BFS 2020:4), table 9:2a and 9:2b. Geographic adjustment factor (Fgeo) and limits must be checked for the municipality and the regulation in force.";

/** Building-services electricity (fans, pumps, lifts, shared lighting) that the
 *  energy model does not simulate. Typical Swedish new-build values, kWh/m² Atemp. */
export const BUILDING_SERVICES_EL_KWH_M2: Record<string, number> = {
  bostad_flerfamilj: 12, bostad_enfamilj: 6, verksamhet: 20,
};
/** The same WITHOUT the ventilation fans, which are now calculated from the
 *  ventilation system (2026-12-02). The totals above held balanced-ventilation
 *  fans of about 5 kWh/m² (SFP 1.5 at 0.5 air changes, all year). Provisional. */
export const BUILDING_SERVICES_EXCL_FANS_KWH_M2: Record<string, number> = {
  bostad_flerfamilj: 7, bostad_enfamilj: 2, verksamhet: 14,
};
export const BUILDING_SERVICES_NOTE = "Building-services electricity (pumps, lifts, shared lighting) is not simulated: a typical new-build value is added (provisional). Ventilation fans are calculated from the ventilation system: its specific fan power × the air flow, all year.";

/* ── Ventilation systems (Step 2, 2026-12-02) ────────────────────────────────
   Specific fan power (SFP, kW per m³/s of air moved) - typical design values for
   new Swedish buildings (provisional). Heat recovery applies to balanced
   ventilation only; with an exhaust-air heat pump the heat in the outgoing air
   is used by the heat pump, so that option also fixes the heating system. */
export interface VentilationSystem { id: string; name: string; description: string; sfp: number; recovers: boolean; heatingId?: string }
export const VENTILATION_SYSTEMS: VentilationSystem[] = [
  { id: "ftx", name: "Balanced ventilation with heat recovery",
    description: "Supply and exhaust fans; a heat exchanger warms the incoming air with the outgoing air. Two fans, so more fan electricity.", sfp: 1.5, recovers: true },
  { id: "f", name: "Exhaust air only",
    description: "One exhaust fan; fresh air comes in through vents. No heat recovery, low fan electricity.", sfp: 0.6, recovers: false },
  { id: "fvp", name: "Exhaust air with an exhaust-air heat pump",
    description: "An exhaust fan whose outgoing air feeds a heat pump that heats the building and its hot water. Sets the heating system to the exhaust-air heat pump.", sfp: 0.6, recovers: false, heatingId: "eahp" },
];
export const VENTILATION_NOTE = "Specific fan power: balanced ventilation 1.5, exhaust air 0.6 kW per m³/s (typical design values, provisional).";

export const USES = [
  { value: "bostad_flerfamilj", label: "Apartment building" },
  { value: "bostad_enfamilj", label: "Single-family / terraced house" },
  { value: "verksamhet", label: "Offices / commercial" },
] as const;

export const STUDY_PERIOD_YR = 50;
