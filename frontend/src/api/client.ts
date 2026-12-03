/**
 * Thin API client — all calls go through the Vite proxy → FastAPI backend.
 */

const BASE = "/api";

import { seCityId } from "../config/countryNav";
import { useWizardStore } from "../store/wizard";

/** city_id for a Swedish request: the project's city (Gothenburg -> "gothenburg"). */
function seCityParam(country?: string | null): Record<string, string> {
  return country === "Sweden" ? { city_id: seCityId(useWizardStore.getState().project.city) } : {};
}

async function get<T>(path: string, params?: Record<string, string>): Promise<T> {
  const url = new URL(`${BASE}${path}`, window.location.origin);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

/* ── Endpoints ── */

import type { EpcSnapshot, EpcPassport, TabulaArchetype, MatchConfidence, BuildingLookup, BboxStats, BuildingRecord, WWRRecord, BoverketResource } from "../types";

/* ── Optimizer (POST /api/optimize) ── */
/** Annual rooftop PV potential of one building (backend /api/pvgis-estimate). */
export interface PvgisEstimate {
  address: string | null;
  kWp?: number; annual_kwh?: number; specific_kwh_kwp?: number; roof_area_m2?: number;
  source?: "saved" | "computed"; saved_at?: string; error?: string;
}
export interface OptimizeOption { code: string; label?: string; u_value: number; cost: number; carbon: number;
  /** Replacement interval (IVL); null/absent = outlasts the study period. */
  service_life_yr?: number | null; }
export interface OptimizeComponentInput { key: string; area_m2: number; baseline_u: number; options: OptimizeOption[]; }
export interface OptimizeParams {
  f_dh: number; energy_price: number; carbon_factor_heat: number; discount_rate: number;
  study_period_yr: number; floor_area_m2: number; baseline_total_kwh_m2_yr: number; baseline_heating_kwh_m2_yr?: number;
}
export interface OptimizeRequestBody {
  components: OptimizeComponentInput[]; params: OptimizeParams; max_results?: number;
}
export interface OptimizePoint {
  energy_kwh_m2_yr: number; total_cost: number; total_carbon: number;
  initial_cost: number; initial_carbon: number; htr_w_per_k: number;
  /** B4: discounted cost / carbon of replacing measures within the study period. */
  replacement_cost?: number; replacement_carbon?: number;
  selections: Record<string, string>; selection_labels: Record<string, string>; tags?: string[];
}
export interface OptimizeCloudPoint { energy_kwh_m2_yr: number; total_cost: number; total_carbon: number; }
export interface OptimizeResponse {
  baseline: { energy_kwh_m2_yr: number; total_cost: number; total_carbon: number; htr_w_per_k: number };
  pareto: OptimizePoint[];
  /** Every evaluated package with its selections (only for small runs); powers the "show all" view. */
  all_points?: OptimizePoint[];
  cloud: OptimizeCloudPoint[];
  evaluated: number; unique_points: number; combinations_total: number; pareto_count: number; truncated: boolean;
  params_used: { annuity_factor: number; q_fixed_kwh_yr: number; study_period_yr: number };
}

/** POST /api/newdev/import — see backend/design_import.py. */
export interface DesignImportOutline {
  id: string; name: string; layer?: string | null; area_m2: number;
  /** Metres around the whole group's centre (x east, y north in the file). */
  local: [number, number][];
  /** Real position, when the file's coordinate system is known. */
  lonlat: [number, number][] | null;
  floors?: number | null; floor_height_m?: number | null; wwr?: number | null;
  /* Rhino (.3dm) design models also give rooms, apartments and façades. */
  heated_m2?: number | null; attic_m2?: number | null; has_attic?: boolean; living_m2?: number | null;
  apartments?: Record<string, number>; roof_pitch_deg?: number | null;
  /** One per outline edge: outward normal in the FILE's frame (degrees clockwise from +y). */
  sides?: { normal_deg: number; length_m: number; wall_m2: number; window_m2: number; door_m2: number }[];
  /** Rhino: the roof volume, dormers and balconies/railings/decks/canopies (local frame, heights from the ground floor). */
  roof?: DesignShape | null;
  dormers?: DesignShape[];
  addons?: (DesignShape & { kind: "balcony" | "railing" | "deck" | "canopy" })[];
  zones?: DesignZone[];
  windows?: DesignWindow[];
  zref?: number;
}
export interface DesignZone { name: string; kind: string; floor: number | null; attic: boolean; m2: number; ring: [number, number][]; z0: number; z1: number }
/** Inside the building (Rhino model v6, 2026-12-03): walls, doors, stairs, lifts, fittings as
 *  plan outline + height range (model metres; heights from the ground floor). A stair flight also
 *  has the direction it climbs (`up`) and the level of its first step (`zs`). */
export interface DesignInterior {
  k: "wall" | "party" | "door" | "flight" | "landing" | "stairrail" | "lift" | "liftcar" | "shaft" | "kitchen" | "storage";
  ring: [number, number][]; z0: number; z1: number; floor: number | null; attic: boolean;
  up?: [number, number]; zs?: number;
}
export interface DesignWindow { line: [[number, number], [number, number]]; z0: number; z1: number; door: boolean; attic: boolean }

/** One zone's results from the per-apartment EnergyPlus simulation (backend/newdev_multizone.py). */
export interface UnitZoneResult {
  id: string; name: string; kind: string; floor: number | null; attic: boolean; m2: number; apartment: boolean;
  heating_kwh: number | null; heating_kwh_m2: number | null; heating_monthly_kwh: number[] | null;
  hours_over_26_closed: number | null; max_c_closed: number | null;
  hours_over_26_airing: number | null; hours_over_27_airing: number | null; max_c_airing: number | null;
  cooling_kwh: number | null; cooling_kwh_m2: number | null;
  windows: number; sun_hours_equinox: number | null; sun_hours_year: number | null; window_radiation_kwh_m2: number | null;
  week_winter: number[] | null; week_summer_closed: number[] | null; week_summer_airing: number[] | null;
}
export interface UnitBuildingResult {
  zones: UnitZoneResult[];
  weeks: { winter: { start: [number, number, number]; outdoor: number[] } | null; summer: { start: [number, number, number]; outdoor: number[] } | null };
  windows_placed: number; windows_unplaced: number;
}
/** EPSM's one-zone RC model for the same apartment (backend newdev_multizone.rc_apartment). */
export interface UnitRcResult {
  engine: string; heating_kwh_m2: number; hours_over_26_closed: number; max_c_closed: number;
  hours_over_26_airing: number; max_c_airing: number; cooling_kwh_m2: number;
  inputs: { floor_m2: number; exposed_wall_m2: number; window_m2: number; window_by_direction: Record<string, number>;
            sun_reaching_windows: Record<string, number>; ground: boolean; roof: boolean; thermal_mass_j_m2k: number };
}
export interface ApartmentJob {
  status: "running" | "done" | "error"; done: number; total: number; error?: string | null; weather?: string;
  result?: { results: Record<string, { ep: UnitZoneResult | null; rc: UnitRcResult | null; weeks: UnitBuildingResult["weeks"] }>; errors: string[] };
}
export interface UnitsJob {
  status: "running" | "done" | "error"; done: number; total: number; error?: string | null; weather?: string;
  result?: { results: Record<string, Record<string, UnitBuildingResult>>; errors: string[]; runs: number; weather: string };
}

export interface NewDevContext {
  buildings: { key: string; ring: [number, number][]; height_m: number | null; floors: number | null }[];
  too_many: boolean;
  trees: { lon: number; lat: number; h: number; crown: number }[];
  tree_source: string | null;
}
export interface DesignShape {
  hull: [number, number][]; z0: number; z1: number;
  /** Ridge direction in the file's frame (unit vector), when the top is a ridge. */
  ridge: [number, number] | null;
  /** Height of the top at each hull corner. */
  tops: number[];
}
export interface DesignImport {
  file_name: string; format: "dxf" | "ifc" | "geojson" | "3dm";
  /** Rhino: the model's existing (neighbouring) buildings, same local frame - a placement guide. */
  context?: { local: [number, number][]; height_m: number }[];
  crs: string | null; crs_label: string | null;
  outlines: DesignImportOutline[]; warnings: string[];
  /** IFC with a site latitude/longitude but no map conversion. */
  anchor?: { lon: number; lat: number; rotation_deg: number; note: string; origin_offset_m: [number, number] } | null;
  floors?: number | null; floor_height_m?: number | null; wwr?: number | null; schema?: string;
}

export interface UkRetailRate {
  unit_gbp_per_kwh: number | null;
  standing_gbp_per_day: number | null;
  valid_from: string | null;
  next: { unit_gbp_per_kwh: number | null; standing_gbp_per_day: number | null; valid_from: string } | null;
}

/** Request body of /simulation-batch-submit (and /simulation-inputs). */
export interface SimulationBatchBody {
  country: string; city_id?: string;
  buildings: Array<{
    lat: number; lon: number; address?: string | null; building?: Record<string, unknown>;
    /** This building's own glazed share per facade, as fractions. */
    wwr_by_orientation?: Record<string, number>;
    /** U-values recorded for past renovations (Step 2): wall / roof / win / floor. */
    recorded_u?: Record<string, number>;
    /** Cells the user changed in the Step 2 table or the Step 3 inputs panel (table field names). */
    edits?: Record<string, unknown>;
  }>;
  wwr_override?: number;
  u_wall_override?: number; u_roof_override?: number; u_win_override?: number; u_floor_override?: number;
  /** Components replaced rather than insulated - exempt from the UK/BE never-worse clamp. */
  replace_components?: string[];
  package_id?: string; package_label?: string | null;
}

/** One building's model inputs as the simulation resolves them (backend
 *  /api/simulation-inputs), with where each value comes from. */
export interface SimulationInputs {
  address: string | null;
  engine: "rc" | "energyplus";
  use_cat?: string | null; year?: number | null;
  footprint_m2?: number; floors?: number; floors_source?: string;
  height_m?: number; outline_height_m?: number | null; height_note?: string | null;
  heated_area_m2?: number | null; model_floor_area_m2?: number;
  wall_area_m2?: number; window_area_m2?: number; roof_area_m2?: number;
  window_share?: number | null; window_share_source?: string;
  /** Glazed share per direction measured from the Step 2 facade photos (fractions). */
  window_share_photos?: Record<string, number>;
  shared_walls?: number; terraced?: string | null; terrace_position?: string | null;
  attic?: "heated" | "unheated" | null; heated_basement?: boolean;
  u?: Record<"wall" | "roof" | "win" | "floor", { value: number; source: string }>;
  ventilation?: { type: string | null; source: string; infiltration_ach: number; ventilation_ach: number; heat_recovery: number; effective_ach: number };
  hot_water_kwh_m2?: number; hot_water_source?: string;
  setpoint_c?: number; thermal_mass_j_m2k?: number; weather_file?: string;
  edited?: string[];
}

export const api = {
  /** New development: RC energy simulation of drawn buildings × design options. */
  newDevSimulate: (body: {
    city_id: string | null;
    buildings: { id: string; ring: [number, number][]; floors: number; floor_height_m: number; use_cat: string; atemp_m2: number;
                 wwr_by_orientation?: Record<string, number> }[];
    variants: { id: string; u_wall: number; u_roof: number; u_floor: number; u_win: number; wwr: number;
                infiltration_ach: number; ventilation_ach: number; heat_recovery: number }[];
  }) => post<{ engine: string; city_id: string; epw: string; seconds: number;
               results: import("../utils/newDevCalc").NewDevSimResult[] }>("/newdev/simulate", body),

  /** New development: existing buildings (with outlines) inside a map view,
   *  to pick the ones the development demolishes and replaces. */
  /** Per-apartment EnergyPlus (Framtiden Step 3, 2026-12-02). */
  newDevUnitsWeather: () => get<{ typical: string; files: { file: string; typical: boolean; future: boolean }[] }>("/newdev/units/weather"),
  newDevUnitsRun: (payload: unknown) => post<{ job: string; status: string; total?: number; cached?: boolean }>("/newdev/units/run", payload),
  newDevUnitsApartment: (payload: unknown) => post<{ job: string; status: string; total?: number; cached?: boolean }>("/newdev/units/apartment", payload),
  newDevUnitsJob: async <J = UnitsJob>(id: string) => {
    const res = await fetch(`${BASE}/newdev/units/job/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
    return res.json() as Promise<J>;
  },
  /** Surroundings for the 3D model: existing buildings with heights, and DTCC LiDAR trees (2026-12-02). */
  newDevContext: async (bbox: { north: number; south: number; east: number; west: number }, cityId?: string | null) => {
    // Never from the browser cache (an old HTML page was once cached at this address).
    const url = new URL(`${BASE}/newdev/context`, window.location.origin);
    Object.entries({ north: bbox.north, south: bbox.south, east: bbox.east, west: bbox.west, v: 2, ...(cityId ? { city_id: cityId } : {}) })
      .forEach(([k, v]) => url.searchParams.set(k, String(v)));
    const res = await fetch(url.toString(), { cache: "no-store" });
    if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
    if (!(res.headers.get("content-type") ?? "").includes("json")) throw new Error("The server answered with a page instead of data - restart the backend.");
    return res.json() as Promise<NewDevContext>;
  },
  newDevExisting: (bbox: { north: number; south: number; east: number; west: number }, cityId?: string | null) =>
    get<{ city_id: string; too_many: boolean; count: number; buildings: {
      key: string; address: string | null; ring: [number, number][]; use_cat: string | null; year: number | null;
      floors: number | null; height_m: number | null; footprint_m2: number | null; atemp_m2: number | null;
      energy_kwh_m2: number | null; eclass: string | null;
    }[] }>("/newdev/existing", {
      north: String(bbox.north), south: String(bbox.south), east: String(bbox.east), west: String(bbox.west),
      ...(cityId ? { city_id: cityId } : {}),
    }),

  /** New development: building outlines from an uploaded DXF / IFC / GeoJSON file.
   *  `crs`: "auto" (detect), "local" (place by hand) or "EPSG:<code>". */
  importDesign: async (file: Blob, filename: string, crs: string, cityLon: number | null): Promise<DesignImport> => {
    const q = new URLSearchParams({ filename, crs, ...(cityLon != null ? { city_lon: String(cityLon) } : {}) });
    const res = await fetch(`${BASE}/newdev/import?${q}`, { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } });
    if (!res.ok) {
      let msg = await res.text();
      try { msg = (JSON.parse(msg) as { detail?: string }).detail ?? msg; } catch { /* plain text */ }
      throw new Error(msg);
    }
    return res.json() as Promise<DesignImport>;
  },

  /** Geocode an address → { lat, lon, display_name } */
  geocode: (address: string, country?: string | null) =>
    get<{ lat: number; lon: number; display_name: string }>("/geocode", {
      address,
      ...(country === "United Kingdom" ? { country: "gb" } : country === "Sweden" ? { country: "se" } : country === "Belgium" ? { country: "be" } : {}),
    }),

  /** Match a list of addresses / property designations against the city's own
   *  building data (Sweden) — instant; unmatched rows have lat = null. */
  matchAddresses: (addresses: string[], cityId?: string | null) =>
    // `more`: further buildings when the row was a number range ("Storgatan 9-13").
    post<{ results: { input: string; lat: number | null; lon: number | null; address?: string; how?: string; more?: { lat: number; lon: number; address: string }[] }[]; matched: number }>(
      "/buildings/match-addresses", { addresses, city_id: cityId ?? null }),

  /** Fetch nearby EPC snapshot */
  epcSnapshot: (lat: number, lon: number, radiusM: number) =>
    get<EpcSnapshot>("/epc/snapshot", {
      lat: String(lat),
      lon: String(lon),
      radius_m: String(radiusM),
    }),

  /** Get full EPC building passport */
  epcPassport: (formularId: string) =>
    get<EpcPassport>(`/epc/passport/${formularId}`),

  /** Match TABULA archetype */
  tabulaMatch: (buildingType: string, buildYear: number) =>
    get<{ archetype: TabulaArchetype | null; confidence: MatchConfidence }>("/tabula/match", {
      building_type: buildingType,
      build_year: String(buildYear),
    }),

  /** Boverket Klimatdatabas materials for a renovation component */
  boverketMaterials: (component: string) =>
    get<BoverketResource[]>("/boverket/materials", { component }),

  /** Run sensitivity analysis */
  sensitivity: (params: Record<string, unknown>) =>
    post<Record<string, unknown>>("/sensitivity/run", params),

  /** Look up nearest real building by lat/lon - Sweden's EUBUCCO dataset is
   * one flat file (/building); the UK dataset is split per built district,
   * resolved server-side from just lat/lon (/uk/building). */
  lookupBuilding: (lat: number, lon: number, country?: string | null) =>
    country === "United Kingdom"
      ? get<BuildingLookup>("/uk/building", { lat: String(lat), lon: String(lon) })
      : country === "Belgium"
      ? get<BuildingLookup>("/be/building", { lat: String(lat), lon: String(lon) })
      : get<BuildingLookup>("/building", { lat: String(lat), lon: String(lon), ...seCityParam(country) }),

  /** Aggregate EUBUCCO stats for all buildings in a bounding box */
  lookupBuildingsBbox: (north: number, south: number, east: number, west: number, polygon?: string, country?: string | null) =>
    get<BboxStats>("/buildings/bbox/stats", {
      north: String(north), south: String(south),
      east:  String(east),  west:  String(west),
      ...(polygon ? { polygon } : {}),
      ...(country === "United Kingdom" ? { country: "gb" } : country === "Belgium" ? { country: "be" } : {}),
      ...seCityParam(country),
    }),

  /** Individual building records in a bounding box (optionally refined to a drawn
   *  polygon), with Boplats data merged (Sweden). `polygon` is "lon,lat;lon,lat;…". */
  buildingsBboxList: (north: number, south: number, east: number, west: number, polygon?: string, country?: string | null) =>
    get<BuildingRecord[]>("/buildings/bbox/list", {
      north: String(north), south: String(south),
      east:  String(east),  west:  String(west),
      ...(polygon ? { polygon } : {}),
      ...(country === "United Kingdom" ? { country: "gb" } : country === "Belgium" ? { country: "be" } : {}),
      ...seCityParam(country),
    }),

  /** Street address for a point from OpenStreetMap (UK/Belgium footprints with no address). */
  osmAddress: (lat: number, lon: number) =>
    get<{ address: string | null; exact: boolean; postcode: string | null }>(
      "/osm/address", { lat: lat.toFixed(5), lon: lon.toFixed(5) },
    ),

  /** Named neighborhoods (Gothenburg primärområden) with building counts */
  listDistricts: (country = "se") =>
    get<{ country: string; districts: { name: string; count: number; lat: number; lon: number }[] }>(
      "/districts", { country },
    ),

  /** All building records inside a named district (neighborhood-scale selection) */
  buildingsByDistrict: (district: string) =>
    get<BuildingRecord[]>("/buildings/bbox/list", { district }),

  /** Bilingual (EN/SV) data-grounded chatbot. Send the full turn history. */
  chat: (messages: { role: "user" | "assistant"; content: string }[]) =>
    post<{ reply: string; configured: boolean }>("/chat", { messages }),

  /** Live electricity price. SE = Nord Pool spot via elprisetjustnu; GB = Octopus Energy
   *  for the city's region: Agile half-hourly (wholesale-tracking) + price-cap retail gas/electricity. */
  energyPrice: (country = "se", city?: string | null) =>
    get<{ country: string; zone?: string; region?: string; live: boolean; date?: string; unit?: string;
          average_price?: number | null; min_price?: number | null; max_price?: number | null;
          note?: string; source?: string | null;
          retail?: {
            product: string; note: string;
            electricity: UkRetailRate; gas: UkRetailRate;
          };
        }>("/energy-price", { country, ...(city ? { city } : {}) }),

  /** Look up saved AI WWR for a building (null if none saved) */
  lookupWWR: (lat: number, lon: number) =>
    get<{ found: boolean; record: WWRRecord | null; dist_m?: number }>("/wwr-lookup", {
      lat: String(lat), lon: String(lon),
    }),

  /** Health check */
  health: () => get<{ status: string }>("/health"),

  /** Submit a shoebox EnergyPlus simulation (baseline or a renovation package
   * with envelope U-value overrides) - see backend's /api/simulation-submit. */
  simulationSubmit: (body: {
    lat: number; lon: number; address?: string | null; country: string; city_id?: string;
    building: Record<string, unknown>; wwr_override?: number;
    /** Glazed share per facade ("north"/"east"/"south"/"west"), as fractions. */
    wwr_by_orientation?: Record<string, number>;
    u_wall_override?: number; u_roof_override?: number; u_win_override?: number; u_floor_override?: number;
    package_id?: string; package_label?: string | null;
  }) => post<{ simulation_id: string; task_id: string; status: string }>("/simulation-submit", body),

  simulationStatus: (id: string) =>
    get<{ status: string; progress?: number; error?: string | null; error_message?: string | null }>(`/simulation-status/${id}`),

  simulationResults: (id: string) =>
    get<{
      heating_kwh: number; cooling_kwh: number; lighting_kwh: number; equipment_kwh: number;
      dhw_kwh: number; total_kwh: number;
      heating_kwh_m2_yr: number | null; cooling_kwh_m2_yr: number | null; lighting_kwh_m2_yr: number | null;
      equipment_kwh_m2_yr: number | null; dhw_kwh_m2_yr: number | null; total_kwh_m2_yr: number | null;
      floors: number; footprint_m2: number; total_floor_area_m2: number;
    }>(`/simulation-results/${id}`),

  /** Persist an annotated facade photo so it survives the tab and can be shown
   * in the Step 5 report. Returns the URL to render it from. */
  /* ── Rooftop PV potential per building (PVGIS) — saved viewer result, else computed ── */
  pvgisEstimate: (buildings: { lat: number; lon: number; address?: string | null; footprint_m2?: number | null }[]) =>
    post<{ results: PvgisEstimate[]; assumptions: Record<string, string | number> }>("/pvgis-estimate", { buildings }),

  facadeImageSave: async (imageId: string, blob: Blob) => {
    const res = await fetch(`${BASE}/facade-image?image_id=${encodeURIComponent(imageId)}`, {
      method: "POST", body: blob, headers: { "Content-Type": "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ id: string; url: string; bytes: number }>;
  },

  facadeImageDelete: async (imageId: string) => {
    const res = await fetch(`${BASE}/facade-image/${encodeURIComponent(imageId)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`API ${res.status}`);
    return res.json() as Promise<{ deleted: boolean }>;
  },

  /** Resolve the batch id of the most recent baseline run covering a building.
   * Lets the load-profile charts work on baselines simulated before the id was
   * being persisted - the trace was always in the database, only the pointer to
   * it was missing. Returns the id alone, never the payload. */
  baselineBatchLookup: (lat: number, lon: number, radiusM = 25) =>
    get<{ found: boolean; batch_id: string | null; submitted_at?: string; status?: string }>(
      "/baseline-batch-lookup", { lat: String(lat), lon: String(lon), radius_m: String(radiusM) },
    ),

  /** Monthly (12) or hourly (8760) baseline load profile per end use, in kWh.
   * Aggregated backend-side from the trace EPSM already stored with the run, so
   * nothing re-simulates and the wizard store never holds the raw time series.
   * Pass idfIdx for hourly - it is 8760 points per series per building. */
  simulationTimeseries: (batchId: string, resolution: "monthly" | "hourly", idfIdx?: number) =>
    get<{
      batch_id: string; resolution: "monthly" | "hourly"; unit: string;
      labels: (string | number)[];
      buildings: Array<{
        idf_idx: number; address: string | null; total_floor_area_m2: number | null;
        series: Partial<Record<"heating" | "cooling" | "lighting" | "equipment" | "dhw", number[]>>;
        available: string[];
      }>;
    }>(`/simulation-timeseries/${batchId}`, {
      resolution,
      ...(idfIdx != null ? { idf_idx: String(idfIdx) } : {}),
    }),

  /** Every saved/running simulation near a location - one per package_id
   * (baseline + N renovation packages) - for rehydrating the comparison
   * table on mount without re-submitting. */
  simulationLookupAll: (lat: number, lon: number, radiusM = 25) =>
    get<{ records: Array<Record<string, unknown> & { package_id?: string; status: string; epsm_simulation_id: string }> }>(
      "/simulation-lookup-all", { lat: String(lat), lon: String(lon), radius_m: String(radiusM) }
    ),

  /** Submit one shoebox EnergyPlus simulation per building, all in a single
   * EPSM call (EPSM runs them as independent parallel tasks under one shared
   * batch_id) - see backend's /api/simulation-batch-submit. */
  simulationBatchSubmit: (body: SimulationBatchBody) =>
    post<{ batch_id: string; task_id: string; total: number; status: string }>("/simulation-batch-submit", body),

  /** What the model will use for each building and where each value comes from,
   *  resolved exactly as a run (same body as simulationBatchSubmit), without
   *  simulating - the Step 3 model-inputs panel. */
  simulationInputs: (body: SimulationBatchBody) =>
    post<{ city_id: string | null; buildings: SimulationInputs[] }>("/simulation-inputs", body),

  /** One batch from finished results of several batches, without simulating
   *  (Step 3 keeps a single baseline batch after an incremental run). */
  simulationBatchMerge: (items: { batch_id: string; idf_idx: number }[]) =>
    post<{ batch_id: string; total: number }>("/simulation-batch-merge", { items }),

  /** Multi-objective renovation optimizer — enumerate material combinations,
   * score on the fast degree-day physics, return the Pareto-optimal front over
   * (cost, carbon, energy). The winners are then validated in EPSM. */
  optimize: (body: OptimizeRequestBody) => post<OptimizeResponse>("/optimize", body),

  simulationBatchStatus: (batchId: string) =>
    get<{
      batch_id: string; total: number; counts: Record<string, number>; overall_status: string;
      /** EPSM's own 0-100 progress; our row statuses only move at the end. */
      overall_progress?: number | null;
      buildings: Array<{
        idf_idx: number; lat: number; lon: number; address: string | null;
        package_id: string; package_label: string | null; status: string;
        results: {
          heating_kwh_m2_yr: number | null; cooling_kwh_m2_yr: number | null;
          lighting_kwh_m2_yr: number | null; equipment_kwh_m2_yr: number | null;
          dhw_kwh_m2_yr: number | null; total_kwh_m2_yr: number | null;
          floors: number; footprint_m2: number; total_floor_area_m2: number;
          /** UK gas-boiler runs: "gas_boiler"; otherwise "ideal_loads". */
          heating_system?: string;
          gas_kwh?: number | null; dhw_gas_kwh?: number | null; total_gas_kwh?: number | null;
          pumps_kwh?: number; dwellings?: number;
          gas_kwh_per_dwelling?: number | null; total_kwh_per_dwelling?: number;
          /** Set when the shoebox is not a fair model of this building (backend _model_scope). */
          model_scope?: { level: "out_of_scope" | "caution"; reason: string; matched?: string | null } | null;
          /** Set when the outline was too short for the declared storeys and the model ran at floors × 3.2 m. */
          height_corrected?: { from_m: number; to_m: number; floors: number } | null;
        } | null;
        error: string | null;
      }>;
    }>(`/simulation-batch-status/${batchId}`),

  /* ── Current heating system per building, inferred from the Boverket EPC ── */
  epcHeating: (addresses: string[], cityId?: string) =>
    // system = current heating; issued = newest declaration's approval date,
    // expires = issued + 10 years (YYYY-MM-DD). heating_kwh_m2 = declared space
    // heating per m² Atemp (2019+ declarations); heating_is_heat_pump_el = that
    // figure is mostly heat-pump electricity, not heat.
    post<{ results: Record<string, { system: string | null; issued?: string | null; expires?: string | null;
      heating_kwh_m2?: number | null; heating_is_heat_pump_el?: boolean | null } | null>; available: boolean }>("/epc/heating", { addresses, ...(cityId ? { city_id: cityId } : {}) }),

  /* ── Facade defect detection (ML) — POST raw image bytes to the on-host model ── */
  /** `tiles`: also scan zoomed-in crops (for whole-facade Street View captures). */
  facadeDetect: async (blob: Blob, threshold = 0.5, tiles = false): Promise<FacadeDetectResponse> => {
    const res = await fetch(`${BASE}/facade-detect?threshold=${threshold}${tiles ? "&tiles=1" : ""}`, { method: "POST", body: blob });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.detail || d.error) {
      throw new Error(d.detail || d.error || `Facade model error (${res.status})`);
    }
    return d as FacadeDetectResponse;
  },

  /* ── Facade defect second opinion — general vision-language model (GPT-4o/Claude) ── */
  facadeVision: async (blob: Blob, threshold = 0.3,
                       opts?: { round?: number; prior?: { label: string; box: number[] }[] }): Promise<FacadeDetectResponse> => {
    const q = new URLSearchParams({ threshold: String(threshold) });
    if (opts?.round && opts.round > 1) {
      q.set("round", String(opts.round));
      // Round 2 is told what is already found so it only reports what was missed.
      if (opts.prior?.length) q.set("prior", JSON.stringify(opts.prior));
    }
    const res = await fetch(`${BASE}/facade-vision?${q}`, { method: "POST", body: blob });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.detail) throw new Error(d.detail || `Vision model error (${res.status})`);
    return d as FacadeDetectResponse;
  },

  /* ── Window-to-wall ratio from one facade photo (vision model) ──
     Returns the glazed share of THAT wall, so each facade can carry its own
     ratio into the energy model instead of one average around the building. */
  estimateWwr: async (blob: Blob, direction: string, buildingInfo?: Record<string, unknown>)
    : Promise<{ wwr: number; confidence: string; notes?: string; source?: string; facade_visible?: number | null }> => {
    const b64 = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
      r.onerror = () => reject(new Error("could not read the image"));
      r.readAsDataURL(blob);
    });
    return post("/estimate-wwr", { image_base64: b64, direction, building_info: buildingInfo ?? null });
  },

  /* ── Where one side's wall is (midpoint, outward normal, size) — for the
        3D-city-model capture (utils/cesiumFacade.ts) ── */
  facadeWall: (lat: number, lon: number, orientation: string, country = "se") =>
    get<{ lat: number; lon: number; normal_deg: number; width_m: number; height_m: number | null }>(
      "/facade-wall", { lat: String(lat), lon: String(lon), orientation, country }),

  /* ── Street View capture of one facade — backend aims at the real wall ── */
  streetviewFacade: async (lat: number, lon: number, orientation: string, country = "se", framing: "facade" | "detail" | "fit" = "facade"): Promise<StreetViewFacadeResponse> => {
    const qs = new URLSearchParams({ lat: String(lat), lon: String(lon), orientation, country, framing });
    const res = await fetch(`${BASE}/streetview/facade?${qs}`);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof d.detail === "string" ? d.detail : `Street View error (${res.status})`);
    return d as StreetViewFacadeResponse;
  },
};

export interface StreetViewFacadeResponse {
  images: { b64: string; heading: number; fov: number; pitch: number; bytes: number; width?: number; height?: number }[];
  orientation: string | null;
  pano: { lat: number; lon: number; date: string | null; pano_id: string; copyright: string | null; distance_m: number };
  facade: {
    aimed_at: "footprint_wall" | "centroid"; normal_deg: number; width_m: number | null; off_normal_deg: number;
    /** Midpoint of the wall that was photographed - identifies the wall itself. */
    lat?: number; lon?: number;
    panoramas_considered: number; unblocked_by_buildings?: number;
    /** Present for framing=facade: stitched from `tiles` shots and flattened onto the wall plane. */
    rectified?: boolean; tiles?: number; coverage?: number; height_m?: number;
    /** Fraction of the wall's width reconstructed, and how many panoramas it took. */
    wall_shown?: number; panoramas_used?: number; dates?: string[]; full_width_m?: number;
    /** True when no square-on panorama exists, so this is a close-up, not the facade. */
    oblique_only?: boolean;
  };
  mm_per_px: number;
}

export interface FacadeDetection {
  label: string; score: number; box: [number, number, number, number];
  source?: "ml" | "ai"; note?: string;
  /** Which AI pass found it (1 = first look, 2 = the "look again for what was missed" pass). */
  round?: number;
}
export interface FacadeDetectResponse {
  detections: FacadeDetection[]; width: number; height: number;
  model?: string | null; normalized?: boolean;
}
