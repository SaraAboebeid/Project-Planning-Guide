import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { RegretResult, RegretOptionInput, RegretConfig } from "../utils/regretAnalysis";
import type { HvacOutcome } from "../utils/hvacAnalysis";
import type { ProjectType, BuildingDevelopmentType } from "../config/projectConfig";
import type { BuildingLookup, BboxStats, WWRRecord, BuildingRecord } from "../types";
import type { NewDevBuilding, NewDevVariant, NewDevSimResult, NewDevPlacement } from "../utils/newDevCalc";

/* ── Pipeline definitions ── */

export interface StepDef {
  number: number;
  label: string;
  path: string;
}

// The five Renovation Planning steps. The rail shows "Step N"; `label` is the
// full renovation name used in the top bar and the rail's hover tooltip.
const STEPS: StepDef[] = [
  { number: 1, label: "Define Project",       path: "/step/1" },
  { number: 2, label: "Building Data & Prioritisation", path: "/step/2" },
  { number: 3, label: "Select & Baseline",    path: "/step/3" },
  { number: 4, label: "Renovation Calculator", path: "/step/4" },
  { number: 5, label: "Report",               path: "/step/5" },
];

/* The New Development pipeline (planned buildings): its own five steps, chosen
   on the home page instead of Renovation Planning. */
export const NEW_DEV_STEPS: StepDef[] = [
  { number: 1, label: "Site & Buildings",   path: "/new/1" },
  { number: 2, label: "Design Options",     path: "/new/2" },
  { number: 3, label: "Energy Performance", path: "/new/3" },
  { number: 4, label: "Carbon & Cost",      path: "/new/4" },
  { number: 5, label: "Report",             path: "/new/5" },
];

/** An existing building the new development removes (demolish and replace). */
export interface NewDevExisting {
  key: string;                         // "lat,lon" of its outline centroid
  address: string | null;
  ring: [number, number][];            // [lon, lat]
  use: string | null;
  year: number | null;
  floors: number | null;
  heightM: number | null;
  footprintM2: number | null;
  atempM2: number | null;              // heated area from its energy declaration
  energyKwhM2: number | null;
  eclass: string | null;
}

export interface NewDevState {
  buildings: NewDevBuilding[];
  /** Existing buildings to demolish (Step 1, 2026-12-02). Optional: older saves have none. */
  demolished?: NewDevExisting[];
  /** Hand-placed design models, by file name (movable later). Optional: older saves have none. */
  placements?: Record<string, NewDevPlacement>;
  variants: NewDevVariant[];
  /** BBR geographic adjustment factor for space heating (1.0 = none). */
  fgeo: number;
  /** Which energy rules to check against (2026-12-03): Boverket's new rules BFS 2026:9
   *  (default) or BBR 29, which may still be used for permits applied for before 1 Oct 2027. */
  rules?: "bfs2026" | "bbr29";
  /** Date and hour for the sun in the 3D view and the daylight plans (Framtiden, 2026-12-03);
   *  hour = clock hour in local standard time (the hour hour..hour+1). */
  sunMoment?: { month: number; day: number; hour: number };
  sim: { at: string; inputSig: string; epw: string; seconds: number; results: NewDevSimResult[] } | null;
  /** The project's own heating-system values (Framtiden, 2026-12-04); absent = the catalogue's. */
  heatingAssumptions?: HeatingAssumptions;
  /** Weather file chosen for Step 3's apartment simulation (Framtiden, 2026-12-04); absent = typical year. */
  unitsWeather?: string;
  /** Apartments simulated on their own in Step 3 (building id + zone index), so the report can
   *  fetch their cached results (Framtiden, 2026-12-04). */
  apartmentRuns?: { buildingId: string; zoneIndex: number }[];
}

/** Changes to the heating catalogue (config/hvacSystems.ts) for one project. */
export interface HeatingAssumptions {
  systems?: Record<string, Partial<Record<"spf" | "capexFixedSek" | "capexPerKwSek" | "groundLoopPerKwSek" | "omFractionYr" | "lifetimeYr", number>>>;
  carriers?: Partial<Record<"district_heating" | "electricity", Partial<Record<"tariffSek" | "carbonKgPerKwh", number>>>>;
}

export const DEFAULT_NEW_DEV: NewDevState = { buildings: [], demolished: [], variants: [], fgeo: 1.0, sim: null };

/* ── Renovation simulation result types ── */
export interface RenovationBaselineResult {
  address: string;
  /* Where this result lives on the server (batch + position) and the inputs it
     was simulated with, so Step 3 re-simulates only buildings that are new or
     whose inputs changed, and merges the rest into one batch (2026-11-24).
     Absent on results saved before that = treated as needing a run. */
  batchId?: string;
  batchIdx?: number;
  inputSig?: string;
  /* Which building this row IS. Step 4 and the Step 5 report narrow themselves
     to the buildings Step 3 actually simulated, and matching on coordinates is
     exact where matching on an address string is not (a building with no address
     falls back to "Building 3"). Optional: results saved before this existed
     have no coordinates and fall back to address matching. */
  lat?: number;
  lon?: number;
  energyUse: number;
  heating: number;
  cooling: number;
  lighting: number;
  equipment: number;
  dhw: number;
  airLeakage: number;
  eClass: string | null;
  eClassFromEpc: boolean;
  /** UK gas-boiler runs: annual gas (kWh) for the whole building and per home. */
  gasKwh?: number | null;
  totalGasKwh?: number | null;
  gasKwhPerDwelling?: number | null;
  dwellings?: number | null;
  heatedAreaM2?: number | null;
  heatingSystem?: string | null;
  /** Set when the shoebox is not a fair model of this building (pools,
   *  hospitals, industry) - see backend _model_scope and ModelScopeNotice. */
  modelScope?: { level: "out_of_scope" | "caution"; reason: string; matched?: string | null } | null;
  /** The outline's height could not hold the declared storeys, so the model
   *  ran at floors × 3.2 m (backend _with_height_fix). */
  heightCorrected?: { from_m: number; to_m: number; floors: number } | null;
}

export interface RenovationPackageResult {
  packageIndex: number;
  /** The package's own name, which carries the building suffix for a package
   *  built for one building. Without it the report showed "Package 3" and two
   *  packages with identical materials for different buildings were
   *  indistinguishable. Optional: results saved before this existed have none. */
  name?: string;
  /** Set when the package targets a single building; null for portfolio-wide. */
  buildingLabel?: string | null;
  components: Record<string, {
    code: string;
    description: string;
    costSEK: number;
    uValue?: number;
    /** Full layer build-up (outside → inside) for a layer-composed assembly, so
     *  the Step-5 report can list every layer and its material. */
    layers?: { name: string; thicknessMm: number; category?: string }[];
  }>;
  energyUse: number;
  saving: number;
  /** Operational CO₂e saved, kg per m² a year (energy saving × heat carbon factor). */
  carbonSaving: number;
  /** CO₂e embodied in the package's materials, kg for the whole package (null = unknown). */
  embodiedKgCO2e?: number | null;
  cost: number;
}

/* ── Renovation package types ── */
export interface PackageComponent {
  wikellsCode: string;
  areaM2: number;
}

export interface RenovationPackage {
  id: string;
  name: string;
  color: string;
  selections: Record<string, PackageComponent>; // key = renovation component label
}

/* ── Renovation calculator (wizard Step 4 / RenovationSimulator.tsx) ──
   Deliberately a separate type/field from RenovationPackage/renovationPackages
   above - those are still live, used by the standalone /pathways vertical-
   extension tool (RenovationPackages.tsx) and must keep their existing shape. */
export interface RenovationCalcSelection {
  wikellsCode: string;
  quantity: number; // m² for area line items, a unit count for count line items - see AreaLineItem.quantityKind
  /** U-value of a layer-composed assembly (EN ISO 6946), when the user built the
   *  build-up themselves instead of picking a catalogue row. It REPLACES the
   *  catalogue item's U-value in the IDF override. */
  customUValue?: number;
  /** Human label for the composed assembly, e.g. "145 stud + 300 mineral wool". */
  customLabel?: string;
  /** The full layer build-up of a layer-composed assembly (outside → inside),
   *  stored so the package breakdown and the Step-5 report can list every layer
   *  and its material, not just the summary label. Structurally an AssemblyLayer. */
  layers?: { materialId: string; thicknessMm: number }[];
  /** The id of the ComponentConfig this selection came from, when built in the
   *  Step-4 calculator. Lets the optimizer round-trip an assembly pick (whose
   *  identity isn't a single Wikells code) back to its exact build-up. */
  configId?: string;
  /** "add": insulation/finish added to the existing component (its U includes the
   *  old construction). "replace": the component is rebuilt or swapped (windows
   *  always are) and the U is the new build-up alone. Reaches EnergyPlus as the
   *  same U override; "replace" also lifts the UK/BE never-worse clamp. */
  mode?: "add" | "replace";
}

/** One selected building's own simulation outcome within a package - a
 * package is one set of material/tier choices applied uniformly across
 * every building selected in Step 2, submitted together as one EPSM batch
 * (see backend's /api/simulation-batch-submit), so each building gets its
 * own status/results/cost/carbon (footprint and wall area differ per
 * building, so cost/carbon aren't a single shared number). */
export interface RenovationCalcBuildingResult {
  address: string;
  lat: number;
  lon: number;
  status: "idle" | "queued" | "running" | "completed" | "failed";
  heatingKwhM2Yr: number | null;
  coolingKwhM2Yr: number | null;
  totalKwhM2Yr: number | null;
  /** UK gas-boiler runs: space heating + hot water gas, whole building (kWh/yr). */
  totalGasKwh?: number | null;
  dwellings?: number | null;
  /** Floor area the run was simulated at (m²) - larger than the baseline's for
   *  a vertical extension, so per-m² figures are turned back into kWh with it. */
  floorAreaM2?: number | null;
  costSEK: number | null;
  carbonKgCO2e: number | null;
  error: string | null;
}

/** Step 4 rooftop-solar sizing for one building (PvOptimizerPanel →
 *  /api/pv/optimize), kept for the Step 5 report. Null size = no size from the
 *  cost data's range pays back, or the roof is too small. */
export interface PvSizingSaved {
  address: string | null;
  lat: number; lon: number;
  kwp: number | null; production_kwh: number | null; self_used_kwh: number | null;
  self_use_share: number | null; demand_coverage: number | null;
  capex_sek: number | null; npv_sek: number | null; payback_yr: number | null;
  max_kwp: number; profitable: boolean; demand_kwh: number;
  monthly: { demand_kwh: number[]; production_kwh: number[] };
  at: string;
}

export interface RenovationCalcPackage {
  id: string;               // "baseline" | `pkg-${uuid}` (suffixed `__<scenario>` per climate)
  name: string;
  color: string;
  isBaseline: boolean;
  selections: Record<string, RenovationCalcSelection>; // key = AreaLineItem.key
  batchId: string | null;   // the shared EPSM batch_id polled for every building below
  buildings: RenovationCalcBuildingResult[];
  auto?: boolean;           // auto-created from the optimizer's best pick; replaced (not stacked) on re-run
}

/* ── State shape ── */

interface ProjectState {
  projectType: ProjectType | null;
  buildingDevelopmentType: BuildingDevelopmentType | null;
  projectName: string;
  country: string | null;
  city: string | null;
  scale: string | null;
  neighborhoodName: string;   // free-text area name when scale = "Neighborhood"
  district: string | null;    // resolved primärområde name → auto-selects its buildings in Step 2
  propertyOwner: string | null; // selected owner when scale = "Portfolio" (see PORTFOLIO_OWNERS)
  systemsInScope: string[];
  selectedKpis: string[];
  explorationApproaches: string[];
  /* follow-ups */
  followUpAnswers: Record<string, boolean>;
  renovationEnvelopeComponents: string[];
  renovationExistingHeating: boolean;
  renovationExistingCooling: boolean;
  renovationExistingDhw: boolean;
  ecExistingPv: boolean;
  ecExistingBattery: boolean;
  ecEnergyFocus: string[];
  reElectricityThreshold: string;
  /* scale extras */
  buildingUses: string[];
  /* location */
  address: string;
  lat: number | null;
  lon: number | null;
  locationLabel: string;
  radiusM: number;
  buildingPoints: { lat: number; lon: number; label: string }[];
  /* data coverage */
  dataInputs: Record<string, { available: boolean; proxy: string | null; confidence: number }>;
  /* looked-up building from EUBUCCO (single-address mode) */
  lookedUpBuilding: BuildingLookup | null;
  /* all looked-up buildings when multiple addresses are selected */
  lookedUpBuildings: BuildingLookup[];
  /* aggregate stats from EUBUCCO for a bbox (multi-building mode) */
  bboxStats: BboxStats | null;
  /* saved AI-detected WWR records for looked-up buildings */
  savedWWR: WWRRecord | null;
  /* raw bbox coords from the map draw (north/south/east/west) */
  currentBbox: { north: number; south: number; east: number; west: number } | null;
  /* optional drawn polygon "lon,lat;lon,lat;…" refining the bbox to any shape */
  selectionPolygon: string | null;
  /* Step 1 map mode the selection was made with, so returning to Step 1 reopens
     it (address list / picked buildings / box / shape) instead of an empty map. */
  selectionMode?: "addresses" | "pick" | "bbox" | "polygon" | "area";
  /* all bbox building rows loaded in step 2 */
  bboxRows: BuildingRecord[];
  /* simulation material selections (Step 4, Renovation) */
  simulationMaterials: Record<string, string[]>; // component label → selected wikells codes
  /* renovation packages built in step 4 */
  renovationPackages: RenovationPackage[];
  selectedPackageId: string | null;
  /* Step 4 Renovation calculator (RenovationSimulator.tsx) - real geometry-
     driven packages with an EPSM comparison, separate from the legacy
     renovationPackages field above */
  renovationCalcPackages: RenovationCalcPackage[];
  /* Step 3 Renovation — supplier discount (%) the owner gets off catalogue material
     prices; deducted from every material cost (catalogue, configs, packages, optimizer). */
  supplierDiscountPct: number;
  /* Step 3 Renovation — supplementary data uploaded by user to fill data gaps */
  supplementaryData: Record<string, Record<string, unknown>>; // building address → field overrides
  /* Step 3 Renovation — baseline EPSM simulation status */
  baselineStatus: "idle" | "done";
  /* Step 3 Renovation — saved baseline results per building */
  renovationBaselineResults: RenovationBaselineResult[];
  /* Step 3 Renovation — EPSM batch id of the baseline run. Persisted (only an
     id, not the payload) so the load-profile charts can fetch the 8760-hour
     trace back from the backend after a reload instead of holding megabytes of
     time series in sessionStorage. */
  baselineBatchId: string | null;
  /* Step 4 Renovation — saved package simulation results */
  renovationSimResults: RenovationPackageResult[];
  /* Step 2 — ML facade defect detection summary per building (address / cadastral id).
     Only a lightweight summary is persisted (images stay in-component memory to keep
     sessionStorage small). */
  facadeDefects: Record<string, FacadeDefectSummary>;
  /* Step 2 — glazed share of each facade, read from that facade's photo by the
     vision model and carried into the Step 3 baseline simulation. Keyed the same
     way as facadeDefects (see makeBuildingKeys), then by orientation. Fractions,
     not percentages. A direction with no photo simply keeps the model's default,
     so a partly photographed building is still better off than an unphotographed one. */
  facadeWwr: Record<string, Partial<Record<FacadeOrientation, {
    wwr: number; confidence: string; source?: string; at: string;
  }>>>;
  /* Walls the automatic Street View reading (utils/streetViewWwr.ts, Step 3)
     tried and could not measure, with why ("no_view", "too_coarse", "failed"),
     so they are not fetched again on every visit. Same keys as facadeWwr. */
  facadeWwrTried?: Record<string, Partial<Record<FacadeOrientation, string>>>;
  /* Step 4 — best rooftop-solar size per building, keyed "lat,lon" (6 dp). */
  pvSizing?: Record<string, PvSizingSaved>;
  /* Step 2 — what the user knows that no dataset records: who owns each building
     and which parts were renovated when. Keyed like facadeDefects. A recorded
     renovation restarts that component's age in the Step 4 recommendations;
     without one, the construction year is all we have. */
  buildingHistory: Record<string, BuildingHistory>;
  /* Step 2 — cells the user corrected in the buildings table, per building key
     (makeBuildingKeys over the rows as loaded). Kept apart from the rows because
     Step 2 reloads its rows from the server; the edits are re-applied on top. */
  buildingEdits: Record<string, Record<string, unknown>>;
  /* Step 4 — the user's include/exclude choice per component, overriding the
     recommendation. A component absent here follows the recommendation, so the
     scope keeps up with new defect or renovation data until the user decides. */
  renovationScopeOverrides: Record<string, boolean>;
    /* Step 2 — prioritized shortlist carried to Step 3 baseline preselection.
      Indices are relative to the Step-2 active building list order. */
    prioritizedBuildingIndices: number[];
    prioritizedBuildingCount: number;
  /* Step 4 — regret-based decision analysis (minimax regret / range / Hurwicz over
     retrofit options under future energy-price scenarios); shown in the Step 4 Results view. */
  regretAnalysis: RegretResult | null;
  /* Step 4 saved build-ups ("configurations"), keyed "all" or a building index.
     Kept in the project so leaving Step 4 and coming back does not wipe them -
     before, only the simulated packages survived. Shape: RenovationSimulator's
     ComponentConfig. */
  renovationConfigs?: Record<string, unknown[]>;
  /* The INPUTS to that analysis, saved by Step 4 so the analysis survives reloads
     with the user's chosen future prices and decision style. `settings` is the user's own prices/alpha, kept across visits. */
  regretInputs?: {
    options: RegretOptionInput[];
    config: RegretConfig;
    defaultPrices: number[];
    currentPrice: number;
    currency: "SEK" | "GBP";
    priceBasis?: string;
    studyPeriodYr: number;
    settings?: { prices: number[]; alpha: number };
  } | null;
  /* Step 4 — the package chosen FOR a specific building, keyed by
     "lat,lon" (6dp). Iterating buildings one at a time is the normal way to
     work: the best package for a 1960s block is rarely the best for its
     neighbour. Empty means "no per-building choice made" and the portfolio-wide
     recommendation stands. */
  selectedPackageByBuilding: Record<string, string>;
  /* Step 4 — chosen heating system (HVAC source), id from hvacSystems.ts.
     Default "dh_keep" = keep district heating (the as-built baseline). */
  heatingSystemId: string;
  /* Step 4 — computed heating-system comparison + the picked system, for Step 5. */
  // currency: "SEK" (Gothenburg catalogue) or "GBP" (UK catalogue); absent on older saves = SEK.
  heatingAnalysis: (HvacOutcome & { selectedId: string; heatingDemandKwhM2Yr: number; currency?: "SEK" | "GBP" }) | null;
  /* Step 4 — the user's own values over the heating-system catalogue defaults,
     keyed by catalogue currency ("SEK" Gothenburg, "GBP" UK). Absent = defaults. */
  hvacOverrides?: Record<string, HvacOverrides>;
  /* Step 4.5 — the staged plan: the user's settings and the last result (a
     snapshot the Step 5 report prints). See pages/StagedPlan.tsx. */
  stagedPlan?: StagedPlanState | null;
  /* New Development pipeline (buildingDevelopmentType "new"): drawn buildings,
     design options and their simulation. Absent on renovation projects. */
  newDev?: NewDevState;
  /* Framtiden renovation section (2026-12-04): which bundled area model the project is
     (framtiden/src/pilots/jattesten_existing.json) and which of its buildings are in the
     renovation plan. Absent on the planner's own projects. */
  renovationArea?: RenovationAreaState;
  /* Framtiden renovation section: weights, flagged buildings, chosen measures and the
     staged-plan settings (shape: framtiden/src/renovation/model.ts RenoPlan). */
  renovationPlan?: Record<string, unknown>;
}

export interface RenovationAreaState {
  /** A bundled area model (Jättesten); absent = buildings chosen on the map. */
  pilot?: "jattesten";
  /** Buildings chosen on the map or from a neighbourhood (absent for a pilot, whose
   *  buildings come from its model). id = "lat,lon" of the outline's centre. */
  buildings?: { id: string; name: string; outline: [number, number][]; centroid: [number, number] }[];
  /** The neighbourhood the buildings were taken from, if any. */
  district?: string | null;
  /** Ids of the buildings included in the renovation plan. */
  included: string[];
}

export interface StagedMilestone { id: string; year: number; kind: "building-pct" | "building-level" | "portfolio-pct"; value: number | null; enabled: boolean }
export interface StagedPlanState {
  settings: {
    startYear: number; years: number; budget: number; carbonPriceSekT: number; costGrowthPct: number;
    maxBuildingsPerYear: number | null; scenario: string; milestones: StagedMilestone[];
    done: Record<string, number>;          // step id → year it was carried out (rolling re-plan)
  };
  result?: {
    computedAt: string; currency: string; fitted: number; measures: number; fittedCost: number; planCost: number;
    unscheduled: string[]; milestones: string[]; done: string[]; robustness: string | null;
    rows: { year: number; spend: number; cum: number; budgetCum: number; done: string; bill: number; co2T: number; final?: boolean }[];
  } | null;
}

export interface HvacOverrides {
  carriers?: Record<string, { tariffSek?: number; carbonKgPerKwh?: number }>;
  /** spfBase moves the low/high band with it (same ratios). */
  systems?: Record<string, { spfBase?: number; capexFixedSek?: number; capexPerKwSek?: number; lifetimeYr?: number }>;
}

/** The four facades a user uploads against. Fixed set, fixed order (N-E-S-W)
 *  so every building reads the same way in the panel and in the report. */
export const FACADE_ORIENTATIONS = ["north", "east", "south", "west"] as const;
export type FacadeOrientation = typeof FACADE_ORIENTATIONS[number];

/** One analysed photo. The image itself lives on the backend (see
 *  /api/facade-image) - sessionStorage cannot hold images, so only this
 *  lightweight record is persisted, and Step 5 loads the picture by url. */
export interface FacadePhotoRecord {
  id: string;
  url: string;                        // /api/facade-image/<id>
  name: string;                       // original filename
  orientation: FacadeOrientation;
  width: number;
  height: number;
  detections: Array<{
    label: string;
    score: number;
    box: [number, number, number, number];
    source?: string;                  // "ml" | "ai"
    note?: string;
  }>;
  checkedAt: string;
}

export interface FacadeOrientationSummary {
  imageCount: number;
  defectCount: number;
  byClass: Record<string, number>;
}

/** One past renovation the user knows about, e.g. windows replaced in 2004. */
export interface RenovationRecord {
  id: string;
  component: string;   // an ENVELOPE_COMPONENTS label ("Windows", "Heating system", …)
  year: number;
  /** U-value achieved (W/m²K), when known — envelope parts only. Replaces the
   *  era-typical value in the recommendations and in every simulation. */
  uValue?: number;
  note?: string;
  /** From the shared database (backend accounts.py shared_renovations): who
   *  added it and whether that is the signed-in user (only they can delete it). */
  shared?: { id: string; by: string; at: string; mine: boolean };
}

export interface BuildingHistory {
  label?: string;      // building name, saved for the report (as in FacadeDefectSummary)
  owner?: string;
  renovations: RenovationRecord[];
  /** Shared-database entries hidden in THIS project (× on someone's entry). */
  hiddenShared?: string[];
}

export interface FacadeDefectSummary {
  /** Human-readable building name, saved with the summary so the Step 5 report
   *  never has to reverse-engineer a label out of the (cadastral) key. */
  label?: string;
  imageCount: number;
  defectCount: number;
  byClass: Record<string, number>;   // e.g. { crack: 3, corrosion: 1 }
  /** How many of `byClass` came from the AI vision model ALONE (the ML detector
   *  did not box them). Its boxes are less reliable, so prioritisation counts them
   *  at half weight and says how many there were. */
  aiByClass?: Record<string, number>;
  checkedAt: string;                  // ISO timestamp
  /** True when every analysed photo came from Street View rather than an upload.
   *  "No defects" from a street shot is weaker evidence than from a close-up, so
   *  the prioritisation scores it with lower confidence (retrofitPriority.ts). */
  streetviewOnly?: boolean;
  /** Every photo was street imagery too coarse to show a defect (see
   *  FacadeDefectPanel.LOW_DETAIL_MM_PER_PX). A clean result from such a photo
   *  is not evidence, so prioritisation does not count it as an inspection. */
  lowDetail?: boolean;
  /** Per-facade breakdown; absent on summaries written before orientations existed. */
  byOrientation?: Partial<Record<FacadeOrientation, FacadeOrientationSummary>>;
  /** Analysed photos, for the Step 5 report. Boxes only - no image data. */
  photos?: FacadePhotoRecord[];
}

/** The saved project (server copy) this tab is editing, if any. */
export interface SavedProjectRef {
  id: string;
  name: string;
  savedAt: string;
  /** Where the saved copy lives (utils/projectStore.ts). Older refs have none = account. */
  where?: "account" | "browser";
}

interface WizardState {
  project: ProjectState;
  setProject: (partial: Partial<ProjectState>) => void;
  currentStep: number;
  steps: StepDef[];
  setStep: (n: number) => void;
  reset: () => void;
  savedProject: SavedProjectRef | null;
  setSavedProject: (ref: SavedProjectRef | null) => void;
  /** Replace the whole wizard state with a saved project. */
  loadProject: (project: Partial<ProjectState>, step: number, ref: SavedProjectRef) => void;
}

const DEFAULT_PROJECT: ProjectState = {
  // Start unselected so Step 1 reveals its questions one at a time — the user
  // picks the project type first, then each following question appears. Downstream
  // pages treat a null type as Renovation (the only enabled track; see App.tsx's
  // isEcOrRe router), so nothing breaks before the type is chosen.
  projectType: null,
  buildingDevelopmentType: null,
  projectName: "",
  neighborhoodName: "",
  district: null,
  propertyOwner: null,
  country: null,
  city: null,
  scale: null,
  systemsInScope: [],
  selectedKpis: [],
  explorationApproaches: [],
  followUpAnswers: {},
  renovationEnvelopeComponents: [],
  renovationExistingHeating: true,
  renovationExistingCooling: true,
  renovationExistingDhw: true,
  ecExistingPv: false,
  ecExistingBattery: false,
  ecEnergyFocus: [],
  reElectricityThreshold: "Partial coverage",
  buildingUses: [],
  address: "",
  lat: null,
  lon: null,
  locationLabel: "",
  radiusM: 800,
  buildingPoints: [],
  dataInputs: {},
  lookedUpBuilding: null,
  lookedUpBuildings: [],
  bboxStats: null,
  currentBbox: null,
  selectionPolygon: null,
  bboxRows: [],
  savedWWR: null,
  simulationMaterials: {},
  renovationPackages: [],
  selectedPackageId: null,
  renovationCalcPackages: [],
  supplierDiscountPct: 0,
  supplementaryData: {},
  baselineStatus: "idle",
  renovationBaselineResults: [],
  baselineBatchId: null,
  renovationSimResults: [],
  facadeDefects: {}, facadeWwr: {}, facadeWwrTried: {}, pvSizing: {},
  buildingHistory: {}, renovationScopeOverrides: {}, buildingEdits: {},
  prioritizedBuildingIndices: [],
  prioritizedBuildingCount: 0,
  regretAnalysis: null,
  selectedPackageByBuilding: {},
  heatingSystemId: "dh_keep",
  heatingAnalysis: null,
};

/** Everything tied to a place: the selection, the buildings it resolved to and
 *  every result computed from them. Cleared when the country or city changes,
 *  so a Gothenburg baseline can't end up in a Rotherham report. */
export const LOCATION_SCOPED_RESET: Partial<ProjectState> = {
  address: DEFAULT_PROJECT.address, lat: null, lon: null, locationLabel: "",
  district: null, neighborhoodName: "",
  buildingPoints: [], lookedUpBuilding: null, lookedUpBuildings: [],
  bboxStats: null, currentBbox: null, selectionPolygon: null, selectionMode: undefined, bboxRows: [],
  savedWWR: null, simulationMaterials: {}, renovationPackages: [], selectedPackageId: null,
  renovationCalcPackages: [], supplementaryData: {},
  baselineStatus: "idle", renovationBaselineResults: [], baselineBatchId: null,
  renovationSimResults: [], facadeDefects: {}, facadeWwr: {}, facadeWwrTried: {}, pvSizing: {},
  buildingHistory: {}, renovationScopeOverrides: {}, buildingEdits: {},
  prioritizedBuildingIndices: [], prioritizedBuildingCount: 0,
  regretAnalysis: null, regretInputs: null, renovationConfigs: {}, selectedPackageByBuilding: {}, heatingAnalysis: null,
  stagedPlan: null,
  newDev: { ...DEFAULT_NEW_DEV },
};

/* sessionStorage wrapper that never throws — if storage is disabled or over
   quota (a large neighborhood selection), we simply skip persisting rather than
   crash the wizard. */
const safeSessionStorage = {
  getItem: (name: string): string | null => {
    try { return sessionStorage.getItem(name); } catch { return null; }
  },
  setItem: (name: string, value: string): void => {
    try { sessionStorage.setItem(name, value); } catch { /* quota/disabled — ignore */ }
  },
  removeItem: (name: string): void => {
    try { sessionStorage.removeItem(name); } catch { /* ignore */ }
  },
};

/* Persisted so an idle-tab reload (Vite dev reconnect, HMR, or an accidental
   refresh) doesn't wipe the project — losing projectType would otherwise make
   every step router fall through to its non-renovation branch, so a Renovation
   Planning flow would silently render as the generic/Energy-Community pages.
   sessionStorage: state survives reloads within the tab, and a fresh tab starts
   clean rather than resuming a stale old project. */
export const useWizardStore = create<WizardState>()(
  persist(
    (set) => ({
      project: { ...DEFAULT_PROJECT },
      setProject: (partial) =>
        set((s) => ({ project: { ...s.project, ...partial } })),

      currentStep: 1,
      steps: STEPS,
      setStep: (n) => set({ currentStep: n }),

      reset: () =>
        set({
          project: { ...DEFAULT_PROJECT },
          currentStep: 1,
          steps: STEPS,
          savedProject: null,
        }),

      savedProject: null,
      setSavedProject: (ref) => set({ savedProject: ref }),
      // Defaults first, so a project saved before a field existed still gets it.
      loadProject: (project, step, ref) =>
        set({ project: { ...DEFAULT_PROJECT, ...project }, currentStep: step || 1, savedProject: ref }),
    }),
    {
      name: "ppg-wizard-v1",
      storage: createJSONStorage(() => safeSessionStorage),
      // Persist only the wizard data — never the action functions or the static
      // STEPS list (those come from the initializer on every load).
      partialize: (s) => ({ project: s.project, currentStep: s.currentStep, savedProject: s.savedProject }),
    }
  )
);
