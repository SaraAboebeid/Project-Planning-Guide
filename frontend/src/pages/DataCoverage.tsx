import { Fragment, useState, useMemo, useEffect, useRef } from "react";
import { useWizardStore } from "../store/wizard";
import { api } from "../api/client";
import { ukViewerCityId, beViewerCityId, seCityId } from "../config/countryNav";
import { setWizardCanNext, setWizardNextError } from "../components/wizardNav";
import type { BuildingLookup, BboxStats, BuildingRecord } from "../types";
import FacadeDefectPanel, { type FacadeBuilding } from "../components/FacadeDefectPanel";
import BuildingHistoryPanel, { OwnerCell, RenovationsCell, OwnerSuggestions, mergeSharedRenovations, type HistoryBuilding } from "../components/BuildingHistoryPanel";
import { accounts } from "../api/accounts";
import { useAuth } from "../store/auth";
import PeerComparisonPanel, { type PeerBuildingRow } from "../components/PeerComparisonPanel";
import FastHeatModelPanel from "../components/FastHeatModelPanel";
import RetrofitPriorityPanel from "../components/RetrofitPriorityPanel";
import ModelScopeNotice from "../components/ModelScopeNotice";
import { buildingUseLabel, buildingUseShort } from "../utils/useLabels";
import { readTextFile } from "../utils/buildingCsv";
import { entranceLabel } from "../utils/entranceLabel";
import { renovatedU } from "../utils/renovationRecommendations";
import { makeBuildingKeys, type PriorityInput } from "../utils/retrofitPriority";
import { useT, translate } from "../i18n";
import {
  ChevronUp, ChevronDown,
  Download, Upload, Plus, Pencil, MapPin, Building2, Loader2, Layers, Globe2, Database, Info,
} from "lucide-react";
import { withBase } from "../utils/basePath";

/** Where the Swedish EPC (energideklaration) columns come from — behind the ⓘ
 *  on their headers. Field names are Boverket's register columns. */
const SE_EPC_ENERGY_INFO =
  "From the energy declaration's “Specifik energianvändning” (Boverket field EgiSpecifikEnergianvandning): the energy bought per m² of heated floor area (Atemp) per year for space heating, hot water, comfort cooling and the building's own electricity (fans, pumps, lifts). Household electricity is not included. It is bought energy, not the heat the building needs: with a heat pump it counts the electricity the pump uses, so it reads far below the heat demand. Newest declaration for the building.";
/* "Certificate heating" (2026-12-01, user: heating only, to compare with the
   simulated heating). From /api/epc/heating: the *UPPV per-carrier columns. */
const SE_EPC_HEAT_INFO =
  "Space heating from the energy declaration: “Energianvändning för uppvärmning” per energy carrier (Boverket fields EgiFjarrvarmeUPPV, EgiPumpMarkUPPV, EgiElDirektUPPV, …) summed and divided by Atemp. Hot water, comfort cooling and the building's own electricity are left out. Energy bought: with a heat pump it is the pump's electricity, not the heat delivered (marked “el”). Only declarations from 2019 on split heating out; for older ones the cell is blank and the total is in the tooltip. Newest declaration for the address.";
const SE_EPC_HEATING_INFO =
  "Inferred from the energy declaration's energy use per energy carrier: the carrier with the most energy wins. Declarations from 2019 on give space heating per carrier under “Energianvändning för uppvärmning” (Boverket fields EgiFjarrvarmeUPPV, EgiPumpMarkUPPV, EgiPumpFranluftUPPV, EgiElDirektUPPV, …); older declarations give the total per carrier (EgiFjarrvarme, EgiPumpMark, …). If the address has several declarations, the one with the most heating energy is used. Blank when the declaration lists no heating energy or the address is not in the register.";

function HeaderInfo({ text }: { text: string }) {
  return (
    <span title={text} aria-label={text} tabIndex={0} onClick={(e) => e.stopPropagation()}
      className="inline-flex ml-1 align-[-1px] cursor-help text-white/45 hover:text-white/80">
      <Info size={11} />
    </span>
  );
}

/* ─────────────────────────────────────────────
   Types
───────────────────────────────────────────── */
type Status     = "Available" | "Estimated" | "Missing";
type Confidence = "High" | "Medium" | "Low" | "—";
type Action     = "None" | "Review" | "User input";

/** Definition of a data parameter — two states depending on whether user has the data */
interface DataItemDef {
  key: string;
  label: string;

  /* When the user DOES have this data */
  primarySource: string;        // e.g. "Architectural drawing"
  primaryConfidence: Confidence;

  /* When the user does NOT have this data */
  fallbackSource: string;       // e.g. "TABULA archetype database"  ("—" if no fallback)
  fallbackStatus: "Estimated" | "Missing";
  fallbackConfidence: Confidence;
  fallbackAction: Action;

  /* Should the toggle default to "I have this"? */
  defaultHas: boolean;

  /* True when there is NO estimation path: the value either comes from its real
     source (cadastral / EUBUCCO / Boverket EPC) or it is simply absent. Such a
     field must never be reported as "Estimated" — nothing estimates it. */
  noFallback?: boolean;
}

interface DataItemResolved {
  key: string;
  label: string;
  source: string;
  status: Status;
  confidence: Confidence;
  action: Action;
  hasData: boolean;
}

interface DataCategoryDef {
  category: string;
  items: DataItemDef[];
}

/* ─────────────────────────────────────────────
   Resolve helper
───────────────────────────────────────────── */
function resolve(def: DataItemDef, hasData: boolean): DataItemResolved {
  if (hasData) {
    return {
      key: def.key, label: def.label,
      source: def.primarySource,
      status: "Available",
      confidence: def.primaryConfidence,
      action: "None",
      hasData: true,
    };
  }
  return {
    key: def.key, label: def.label,
    source: def.fallbackSource || "—",
    status: def.fallbackStatus,
    confidence: def.fallbackConfidence,
    action: def.fallbackAction,
    hasData: false,
  };
}

/* ─────────────────────────────────────────────
   Style configs
───────────────────────────────────────────── */



/* ─────────────────────────────────────────────
   Data definitions (all project types)
───────────────────────────────────────────── */

/** Remove items whose label has already appeared in an earlier category. */
function dedupeByLabel(cats: DataCategoryDef[]): DataCategoryDef[] {
  const seen = new Set<string>();
  return cats
    .map(cat => ({
      ...cat,
      items: cat.items.filter(item => {
        if (seen.has(item.label)) return false;
        seen.add(item.label);
        return true;
      }),
    }))
    .filter(cat => cat.items.length > 0);
}

function buildDefs(projectType: string | null, systems: string[], ecEnergyFocus: string[]): DataCategoryDef[] {
  if (!projectType) return [];
  const sys = new Set(systems);

  /* ══ RENOVATION PLANNING ══ */
  if (projectType === "Renovation Planning") {
    const cats: DataCategoryDef[] = [];

    // Energy Performance (EPC) — always shown for Renovation Planning
    cats.push({
      category: "Energy Performance (EPC)",
      items: [
        {
          key: "r_epc",  label: "Energy class",
          primarySource: "Boverket EPC (energideklaration)", primaryConfidence: "High",
          fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
          defaultHas: false, noFallback: true,
        },
        {
          key: "r_edem", label: "Energy demand (kWh/m²·yr)",
          primarySource: "Boverket EPC (energideklaration)", primaryConfidence: "High",
          fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
          defaultHas: false, noFallback: true,
        },
        {
          key: "r_atemp", label: "Heated floor area (ATEMP)",
          primarySource: "Energy Performance Certificate (ATEMP)", primaryConfidence: "High",
          fallbackSource: "Estimated from footprint × floors", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
          defaultHas: false,
        },
      ],
    });

    if (sys.has("Building Envelope (Windows, Roof, Walls, Floors)")) {
      cats.push({
        category: "Building Information",
        items: [
          {
            key: "r_fp",   label: "Building footprint dimensions",
            primarySource: "Cadastral footprint (Lantmäteriet) / EUBUCCO polygon", primaryConfidence: "High",
            fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
            defaultHas: false, noFallback: true,
          },
          {
            key: "r_hgt",  label: "Building height",
            primarySource: "EUBUCCO", primaryConfidence: "High",
            fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
            defaultHas: false, noFallback: true,
          },
          {
            key: "r_flrs", label: "Number of floors",
            primarySource: "EUBUCCO / Boverket EPC (EgenAntalPlan)", primaryConfidence: "High",
            fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
            defaultHas: false, noFallback: true,
          },
          {
            key: "r_use",  label: "Building use",
            primarySource: "Cadastral ändamål (Lantmäteriet) / EUBUCCO building type", primaryConfidence: "High",
            fallbackSource: "—", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "None",
            defaultHas: false, noFallback: true,
          },
        ],
      });
      cats.push({
        category: "Building Envelope",
        items: [
          {
            key: "r_mat",  label: "Construction U-values",
            primarySource: "TABULA archetype (U-values by construction era & type)", primaryConfidence: "High",
            fallbackSource: "TABULA archetype (U-values by construction era & type)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Heating System")) {
      cats.push({
        category: "Heating System",
        items: [
          {
            key: "r_ht",   label: "Heating system type",
            primarySource: "Building energy declaration / boiler room inspection", primaryConfidence: "High",
            fallbackSource: "Boverket building stock statistics (dominant system by era & type)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "r_hage", label: "Heating system age & capacity",
            primarySource: "Boiler plate / service log / installation permit", primaryConfidence: "High",
            fallbackSource: "Boverket building stock statistics (age distribution by system type)", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Cooling System")) {
      cats.push({
        category: "Cooling System",
        items: [
          {
            key: "r_ct",   label: "Cooling system type",
            primarySource: "Building energy declaration / inspection", primaryConfidence: "High",
            fallbackSource: "— (cooling rarely registered; user must confirm)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
          {
            key: "r_cc",   label: "Cooling capacity",
            primarySource: "Equipment nameplate / commissioning report", primaryConfidence: "High",
            fallbackSource: "— (no DB fallback; must be measured or input)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Domestic Hot Water System (DHW)")) {
      cats.push({
        category: "Domestic Hot Water",
        items: [
          {
            key: "r_dhw",  label: "DHW system type",
            primarySource: "Building energy declaration / inspection", primaryConfidence: "High",
            fallbackSource: "TABULA archetype / Boverket statistics (dominant DHW by era)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "r_dh",   label: "DHW annual demand (kWh/year)",
            primarySource: "Utility bill (measured hot water meter)", primaryConfidence: "High",
            fallbackSource: "EPC national average DHW by building type (Boverket)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    return dedupeByLabel(cats);
  }

  /* ══ ENERGY COMMUNITY PLANNING ══ */
  if (projectType === "Energy Community Planning") {
    const cats: DataCategoryDef[] = [];

    if (sys.has("Buildings") && (ecEnergyFocus.includes("Heating") || ecEnergyFocus.includes("Cooling"))) {
      cats.push({
        category: "Buildings – Envelope & Thermal",
        items: [
          {
            key: "ec_b_fp",    label: "Building footprint dimensions",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Energy Performance Certificate / Cadastral data", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_b_hgt",   label: "Building height",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Urban datasets / Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_b_orient", label: "Building orientation (°)",
            primarySource: "Cesium", primaryConfidence: "High",
            fallbackSource: "Street-level imagery / GIS cadastral data", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "ec_b_flrs",  label: "Number of floors",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Energy Performance Certificate / Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_b_wwr",   label: "Window-to-wall ratio (WWR)",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery / TABULA archetype defaults", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_b_mat",   label: "Building construction materials",
            primarySource: "Design drawings / BIM model", primaryConfidence: "High",
            fallbackSource: "TABULA archetype model (by construction year & type)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          ...(ecEnergyFocus.includes("Heating") || ecEnergyFocus.includes("Cooling") ? [{
            key: "ec_b_hvac",  label: "HVAC system type",
            primarySource: "Building energy declaration / inspection", primaryConfidence: "High" as Confidence,
            fallbackSource: "Boverket building stock statistics (dominant system by era & type)", fallbackStatus: "Estimated" as const, fallbackConfidence: "Medium" as Confidence, fallbackAction: "Review" as Action,
            defaultHas: false,
          }] : []),
          ...(ecEnergyFocus.includes("Heating") ? [{
            key: "ec_b_hdem",  label: "Heating demand",
            primarySource: "Smart meter / district heating metering data", primaryConfidence: "High" as Confidence,
            fallbackSource: "EPC national average heat demand by building type (Boverket)", fallbackStatus: "Estimated" as const, fallbackConfidence: "Medium" as Confidence, fallbackAction: "Review" as Action,
            defaultHas: false,
          }] : []),
          ...(ecEnergyFocus.includes("Cooling") ? [{
            key: "ec_b_cdem",  label: "Cooling demand",
            primarySource: "Smart meter / cooling meter data", primaryConfidence: "High" as Confidence,
            fallbackSource: "— (cooling demand not in EPC; requires measurement or simulation)", fallbackStatus: "Missing" as const, fallbackConfidence: "—" as Confidence, fallbackAction: "User input" as Action,
            defaultHas: false,
          }] : []),
        ],
      });
    }

    if (sys.has("Buildings") && ecEnergyFocus.includes("Electricity")) {
      cats.push({
        category: "Buildings – Electricity",
        items: [
          {
            key: "ec_be_fp",   label: "Building footprint dimensions",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Energy Performance Certificate / Cadastral data", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_be_hgt",  label: "Building height",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Urban datasets / Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_be_use",  label: "Building use / occupancy type",
            primarySource: "Planning permission / EPC", primaryConfidence: "High",
            fallbackSource: "Energy Performance Certificate", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_be_edem", label: "Electricity demand",
            primarySource: "Smart meter data (AMR/AMI)", primaryConfidence: "High",
            fallbackSource: "Synthetic electricity demand profile by building type", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Rooftop PV")) {
      cats.push({
        category: "Case: Rooftop PV",
        items: [
          {
            key: "ec_rpv_area", label: "Roof area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_rpv_tilt", label: "Roof tilt",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Gothenburg 3D (visual estimate from 3D model)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_rpv_azimuth", label: "Building orientation (°)",
            primarySource: "Cesium", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "ec_rpv_demand", label: "Electricity demand",
            primarySource: "Smart meter data", primaryConfidence: "High",
            fallbackSource: "Synthetic electricity demand profile by building type", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Facade PV")) {
      cats.push({
        category: "Case: Facade PV",
        items: [
          {
            key: "ec_fpv_area", label: "Facade area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_fpv_wwr", label: "Window-to-wall ratio (WWR)",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_fpv_orient", label: "Building orientation (°)",
            primarySource: "Cesium", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "ec_fpv_demand", label: "Electricity demand",
            primarySource: "Smart meter data", primaryConfidence: "High",
            fallbackSource: "Synthetic electricity demand profile by building type", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Community PV")) {
      cats.push({
        category: "Case: Community PV",
        items: [
          {
            key: "ec_cpv_area", label: "Site area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_cpv_slope", label: "Slope & terrain",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_cpv_grid", label: "Grid connection availability",
            primarySource: "DSO grid capacity report / Grid network", primaryConfidence: "High",
            fallbackSource: "— (grid connection status must be confirmed)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
          {
            key: "ec_cpv_infra", label: "Existing infrastructure on site",
            primarySource: "Site survey / Utilities map", primaryConfidence: "High",
            fallbackSource: "— (must be confirmed on site)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Battery System")) {
      cats.push({
        category: "Case: Battery Storage",
        items: [
          {
            key: "ec_bc",  label: "Battery capacity",
            primarySource: "System specs / purchase contract", primaryConfidence: "High",
            fallbackSource: "— (capacity must be defined; no default)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
          {
            key: "ec_bp",  label: "Max charge / discharge power",
            primarySource: "System specs / datasheet", primaryConfidence: "High",
            fallbackSource: "— (must be specified; no reliable default)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
          {
            key: "ec_soc", label: "State-of-charge limits (min / max %)",
            primarySource: "Manufacturer commissioning settings", primaryConfidence: "High",
            fallbackSource: "IEC 62619 standard default (10–90% SOC window)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("EV Charging") || sys.has("Vehicle to Grid (V2G)")) {
      cats.push({
        category: "Case: EV Charging",
        items: [
          {
            key: "ec_evs", label: "EV charging sessions per day",
            primarySource: "Measured charging station logs", primaryConfidence: "High",
            fallbackSource: "National EV mobility statistics (Trafikverket / IEA)", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "ec_evc", label: "EV charger rated power",
            primarySource: "Charger spec", primaryConfidence: "High",
            fallbackSource: "— (rated power must be specified)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
        ],
      });
    }

 

    return dedupeByLabel(cats);
  }

  /* ══ RENEWABLE ENERGY PLANNING ══ */
  if (projectType === "Renewable Energy Planning") {
    const cats: DataCategoryDef[] = [];

    if (sys.has("Rooftop PV")) {
      cats.push({
        category: "Case: Rooftop PV",
        items: [
          {
            key: "re_rpv_area", label: "Roof area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_rpv_tilt", label: "Roof tilt",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Gothenburg 3D (visual estimate from 3D model)", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_rpv_azimuth", label: "Building orientation (°)",
            primarySource: "Cesium", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "re_rpv_demand", label: "Electricity demand",
            primarySource: "Smart meter data", primaryConfidence: "High",
            fallbackSource: "Synthetic electricity demand profile by building type", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Facade PV")) {
      cats.push({
        category: "Case: Facade PV",
        items: [
          {
            key: "re_fpv_area", label: "Facade area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_fpv_wwr", label: "Window-to-wall ratio (WWR)",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_fpv_orient", label: "Building orientation (°)",
            primarySource: "Cesium", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: true,
          },
          {
            key: "re_fpv_demand", label: "Electricity demand",
            primarySource: "Smart meter data", primaryConfidence: "High",
            fallbackSource: "Synthetic electricity demand profile by building type", fallbackStatus: "Estimated", fallbackConfidence: "Low", fallbackAction: "Review",
            defaultHas: false,
          },
        ],
      });
    }

    if (sys.has("Community PV")) {
      cats.push({
        category: "Case: Community PV",
        items: [
          {
            key: "re_cpv_area", label: "Site area",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery ", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_cpv_slope", label: "Slope & terrain",
            primarySource: "Design drawings / Digital model", primaryConfidence: "High",
            fallbackSource: "Street-level imagery", fallbackStatus: "Estimated", fallbackConfidence: "Medium", fallbackAction: "Review",
            defaultHas: false,
          },
          {
            key: "re_cpv_grid", label: "Grid connection availability",
            primarySource: "DSO grid capacity report / connection offer", primaryConfidence: "High",
            fallbackSource: "— (grid connection status must be confirmed)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
          {
            key: "re_cpv_infra", label: "Existing infrastructure on site",
            primarySource: "Site survey / utilities map", primaryConfidence: "High",
            fallbackSource: "— (must be confirmed on site)", fallbackStatus: "Missing", fallbackConfidence: "—", fallbackAction: "User input",
            defaultHas: false,
          },
        ],
      });
    }

    return dedupeByLabel(cats);
  }

  return [];
}

/* ─────────────────────────────────────────────
   Building data → DataCoverage key mapping
   Keys here signal "we have EUBUCCO data for this parameter"
───────────────────────────────────────────── */
type BKey = keyof BuildingLookup;

// Which EUBUCCO field (non-null / boolean-true) proves a DataCoverage item is available
/* This page IS wizard step 2. Section badges are numbered against it ("2.1",
   "2.2") rather than "1", "2", which collided visually with the step number in
   the breadcrumb. A module constant rather than the store's currentStep: the
   page is fixed to its step, so it should not depend on navigation state. */
const STEP_NUMBER = 2;

/** UK heated area provenance (tools/uk/anchor_epc_uprn.py assign_heated_area). */
const HEATED_AREA_SOURCE_LABEL: Record<string, string> = {
  epc_sum: "sum of the homes' EPC floor areas",
  epc_plus_estimate: "EPC floor areas + estimated uncertified homes",
  ratio_estimate: "estimated: no certificate, gross × typical Rotherham ratio",
  nondomestic_epc: "non-domestic certificate floor area",
  gross: "no certificate: gross floor area",
};

// Walloon EPB certificate groups (tools/be/ingest_peb_wallonia.py) in words.
const PEB_GROUP_LABEL: Record<string, string> = {
  "SINGLE_FAMILY_HOUSE|TWO_FREE|*": "terraced houses",
  "SINGLE_FAMILY_HOUSE|THREE_FREE|*": "end-terrace / semi-detached houses",
  "SINGLE_FAMILY_HOUSE|DETACHED|*": "detached houses",
  "SINGLE_FAMILY_HOUSE|*|*": "houses",
  "APARTMENT|*|*": "apartments",
};

const FIELD_MAP: Record<string, BKey> = {
  // Renovation Planning
  r_fp:    "footprint_m2",
  r_hgt:   "height",
  r_flrs:  "floors",
  r_use:   "use_cat",
  r_mat:   "tabula_period",  // TABULA matched → construction type/materials known
  r_epc:   "eclass",         // EPC energy class (A–G)
  r_edem:  "energy",         // EPC energy demand (kWh/m²·yr)
  r_atemp: "area_atemp",     // EPC heated floor area (ATEMP)
  // EC – Buildings
  ec_b_fp:    "footprint_m2",
  ec_b_hgt:   "height",
  ec_b_flrs:  "floors",
  ec_b_use:   "use_cat",
  ec_b_mat:   "tabula_period", // TABULA matched → construction materials known
  ec_b_hvac:  "has_epc",      // EPC registered → HVAC type is documented
  ec_b_hcdem: "energy",       // legacy key (kept for safety)
  ec_b_hdem:  "energy",       // heating demand → from EPC energy value
  // ec_b_cdem has no EUBUCCO fallback (cooling not in EPC)
  ec_be_fp:   "footprint_m2",
  ec_be_hgt:  "height",
  ec_be_use:  "use_cat",
  // EC – PV
  ec_rpv_area: "footprint_m2",
  ec_fpv_area: "height",      // facade area derivable from height + perimeter
  // RE – PV
  re_rpv_area: "footprint_m2",
  re_fpv_area: "height",
};









/** Maps BuildingLookup (BKey) field names → BuildingRecord field names for coverage checks */
const BKEY_TO_RECORD_FIELD: Partial<Record<string, keyof BuildingRecord>> = {
  footprint_m2:  "footprint_m2",
  height:        "height_m",
  floors:        "floors",
  use_cat:       "building_use",
  tabula_period: "tabula_period",
  has_epc:       "has_epc",
  energy:        "energy_kwh_m2",
  area_atemp:    "atemp",
  eclass:        "epc_class",
  tabula_u_wall: "u_wall",
  tabula_u_win:  "u_window",
  year:          "year_built",
};

/** Compute coverage for a parameter key over a set of BuildingRecord rows */
function coverageFor(
  itemKey: string,
  rows: BuildingRecord[],
): { count: number; total: number } | null {
  if (!rows.length) return null;
  const bKey = FIELD_MAP[itemKey] as string | undefined;
  if (!bKey) return null;
  const recKey = BKEY_TO_RECORD_FIELD[bKey];
  if (!recKey) return null;
  const count = rows.filter(r => {
    const v = r[recKey];
    return v !== null && v !== undefined && v !== false;
  }).length;
  return { count, total: rows.length };
}

/** Derive Status from coverage percentage */
function statusFromCoverage(count: number, total: number): Status {
  if (total === 0) return "Missing";
  const pct = count / total;
  if (pct >= 0.75) return "Available";
  if (pct > 0)     return "Estimated";
  return "Missing";
}


/* ─────────────────────────────────────────────
   Bbox data summary banner (multi-building mode)
───────────────────────────────────────────── */
/* UTF-8 byte-order mark at the start of every CSV we download: without it Excel
   reads the file in the Windows code page and å/ä/ö come out as Ã¥/Ã¤/Ã¶. */
const CSV_BOM = "﻿";

const BBOX_CSV_COLS: { key: keyof BuildingRecord; label: string }[] = [
  { key: "address",                     label: "Address" },
  { key: "cadastral_id",                label: "Cadastral ID" },
  { key: "building_use",                label: "Use" },
  { key: "year_built",                  label: "Year" },
  { key: "height_m",                    label: "Height (m)" },
  { key: "floors",                      label: "Floors" },
  { key: "footprint_m2",                label: "Footprint (m²)" },
  { key: "energy_kwh_m2",               label: "Energy (kWh/m²)" },
  { key: "epc_class",                   label: "EPC" },
  { key: "tabula_period",               label: "TABULA Period" },
  { key: "u_wall",                      label: "U-Wall" },
  { key: "u_window",                    label: "U-Window" },
  // Roof U is a model input like the other two; without a column it could not be corrected.
  { key: "u_roof",                      label: "U-Roof" },
];
/* Table cells the energy model reads (backend _EDITABLE_MODEL_FIELDS + footprint).
   Editing any other column (year, certificate energy, class, era) changes what
   the table shows, not the simulation. */
/* Buildings hidden from the Step 2 table by default (2026-12-01, user request)
   and never carried to Steps 3-4 unless ticked: outbuildings (garages, sheds,
   waste rooms, parking garages - no certificate, never simulated) and very small
   unclassified buildings (kiosks, substations). Larger "Other" buildings stay:
   some are heated buildings the data could not classify. */
const MINOR_OTHER_MAX_M2 = 15;
export const isMinorBuilding = (r: BuildingRecord) =>
  r.building_use === "komplement"
  || (r.building_use === "ovrigt" && r.footprint_m2 != null && r.footprint_m2 < MINOR_OTHER_MAX_M2)
  // entrance / stair fragments whose certificate moved to the real building (2026-12-01)
  || r.fragment_of_certificate != null;
const MODEL_INPUT_COLS = new Set<keyof BuildingRecord>(["building_use", "height_m", "floors", "footprint_m2", "u_wall", "u_window", "u_roof"]);
// On screen the cadastral id gives way to Owner + Past renovations (it stays in
// the CSV export, where it is the join key people need).
const BBOX_TABLE_COLS = BBOX_CSV_COLS.filter((c) => c.key !== "cadastral_id");
/* Compact view (2026-11-24, user request: no scrolling sideways): floors join
   height, the three U-values share one column, the two certificate dates share
   one, and use codes get one-word labels. "Edit Table" still shows every field
   in its own column, because each needs its own input. */
const FOLDED_IN_COMPACT = new Set<keyof BuildingRecord>(["floors", "u_window", "u_roof"]);
const COMPACT_LABEL: Partial<Record<keyof BuildingRecord, string>> = {
  height_m: "Height · floors", u_wall: "U wall · window · roof", tabula_period: "Era", footprint_m2: "Footprint (m²)",
};

/** What the per-address EPC lookup returns: current heating plus the newest
 *  certificate's issue date and its expiry (issue + 10 years). */
type EpcInfo = { system: string | null; issued?: string | null; expires?: string | null;
  heating_kwh_m2?: number | null; heating_is_heat_pump_el?: boolean | null };

/** YYYY-MM-DD + 10 years - both Swedish energideklarationer and UK EPCs are valid 10 years. */
function plus10Years(d: string | null | undefined): string | null {
  if (!d || !/^\d{4}-\d{2}-\d{2}/.test(d)) return null;
  const y = Number(d.slice(0, 4)) + 10;
  const md = d.slice(5, 10) === "02-29" ? "02-28" : d.slice(5, 10);
  return `${y}-${md}`;
}

const EPC_DATE_COLS = [
  { key: "issued", label: "EPC issued",
    title: "When the building's newest energy certificate was issued (Sweden: Boverket approval date; UK: lodgement date)." },
  { key: "expires", label: "EPC expires",
    title: "Issue date + 10 years — energy certificates are valid for 10 years. Red = expired, amber = expires within 12 months." },
] as const;

/* ─────────────────────────────────────────────
   User data import (CSV / JSON) — merge the user's own data onto the loaded
   buildings, overwriting existing values or filling missing ones. Rows are
   matched by Address (or Cadastral ID). Columns are matched either by the
   export labels above or by the raw BuildingRecord field name.
───────────────────────────────────────────── */
const NUMERIC_FIELDS = new Set<string>([
  "year_built", "height_m", "floors", "footprint_m2", "energy_kwh_m2",
  "u_wall", "u_window", "u_roof", "lat", "lon", "atemp",
  "boplats_listings", "boplats_avg_rent_sek", "boplats_avg_rent_per_m2_sek",
]);
const _normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const IMPORT_FIELD_MAP: Record<string, keyof BuildingRecord> = (() => {
  const m: Record<string, keyof BuildingRecord> = {};
  const add = (label: string, field: keyof BuildingRecord) => { m[_normKey(label)] = field; };
  add("Address", "address"); add("Cadastral ID", "cadastral_id"); add("Use", "building_use");
  add("Year", "year_built"); add("Height (m)", "height_m"); add("Floors", "floors");
  add("Footprint (m²)", "footprint_m2"); add("Energy (kWh/m²)", "energy_kwh_m2"); add("EPC", "epc_class");
  add("TABULA Period", "tabula_period"); add("U-Wall", "u_wall"); add("U-Window", "u_window");
  add("U-Roof", "u_roof"); add("Latitude", "lat"); add("Longitude", "lon"); add("Has EPC", "has_epc");
  add("Boplats #", "boplats_listings"); add("Rent/m² (SEK)", "boplats_avg_rent_per_m2_sek");
  add("Avg Rent (SEK)", "boplats_avg_rent_sek");
  (["address", "cadastral_id", "building_use", "year_built", "height_m", "floors", "footprint_m2",
    "energy_kwh_m2", "epc_class", "tabula_period", "u_wall", "u_window", "u_roof", "lat", "lon",
    "has_epc", "atemp", "boplats_listings", "boplats_avg_rent_sek", "boplats_avg_rent_per_m2_sek",
  ] as (keyof BuildingRecord)[]).forEach(k => { m[_normKey(k)] = k; });
  return m;
})();

/* Same idea for a SINGLE building — the single-building lookup uses different
   field names than the bbox record (energy vs energy_kwh_m2, tabula_u_wall vs
   u_wall, …), so an import file / paste maps its columns to these keys. */
const SINGLE_IMPORT_MAP: Record<string, keyof BuildingLookup> = (() => {
  const m: Record<string, keyof BuildingLookup> = {};
  const add = (label: string, field: keyof BuildingLookup) => { m[_normKey(label)] = field; };
  add("Address", "address");
  add("Use", "use_cat"); add("building_use", "use_cat"); add("use_cat", "use_cat");
  add("Year", "year"); add("Year built", "year"); add("year_built", "year");
  add("Floors", "floors");
  add("Height (m)", "height"); add("height_m", "height"); add("height", "height");
  add("Footprint (m²)", "footprint_m2"); add("footprint_m2", "footprint_m2");
  add("Energy (kWh/m²)", "energy"); add("energy_kwh_m2", "energy"); add("Energy", "energy"); add("energy", "energy");
  add("Energy class", "eclass"); add("EPC", "eclass"); add("epc_class", "eclass"); add("eclass", "eclass");
  add("U-wall (W/m²K)", "tabula_u_wall"); add("U-Wall", "tabula_u_wall"); add("u_wall", "tabula_u_wall"); add("tabula_u_wall", "tabula_u_wall");
  add("U-win (W/m²K)", "tabula_u_win"); add("U-Window", "tabula_u_win"); add("u_window", "tabula_u_win"); add("tabula_u_win", "tabula_u_win");
  add("Latitude", "lat"); add("lat", "lat"); add("Longitude", "lon"); add("lon", "lon");
  return m;
})();
const SINGLE_NUMERIC = new Set<string>(["year", "floors", "height", "footprint_m2", "energy", "tabula_u_wall", "tabula_u_win", "lat", "lon"]);

/* Collapsible "how to format your import" guide — shown next to the CSV/JSON
   import controls so the user knows exactly what headers to use. The importer
   is forgiving (many header aliases, any subset of columns), so this shows the
   common shape rather than a rigid schema. */
function ImportFormatGuide() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const cell = "font-mono text-[11px] text-emerald-300/90 bg-black/40 rounded p-2 overflow-x-auto whitespace-pre";
  return (
    <div className="mt-2">
      <button
        onClick={() => setOpen(o => !o)}
        className="text-[11.5px] font-semibold text-violet-300 hover:text-violet-200 transition"
      >
        {open ? "▾" : "▸"} {t("How should my CSV or JSON look?")}
      </button>
      {open && (
        <div className="mt-1.5 rounded-md border border-white/10 bg-[#0d1117] p-2.5 text-[11.5px] text-white/60 space-y-2.5 leading-relaxed">
          <div>
            <b className="text-white/75">{t("One row per building.")}</b> {t("Include only the columns you actually have — any you leave out just stay as they are. Rows are matched to a building by its")} <b className="text-white/75">Address</b>{t("; for a single building, the first row is used if no address matches. Values overwrite what's shown; a blank cell is ignored.")}
          </div>
          <div>
            <div className="text-white/45 font-semibold mb-1">{t("Column headers it understands (use any subset):")}</div>
            <div className="font-mono text-[11px] text-white/70">
              Address · Use · Year · Floors · Height (m) · Footprint (m²) · Energy class · Energy (kWh/m²) · U-wall · U-window
            </div>
            <div className="text-white/35 mt-1">{t("Header matching is flexible —")} <span className="font-mono">energy</span>, <span className="font-mono">energy_kwh_m2</span> {t("and")} <span className="font-mono">Energy (kWh/m²)</span> {t("all work.")}</div>
          </div>
          <div>
            <div className="text-white/45 font-semibold mb-1">{t("CSV example")}</div>
            <div className={cell}>{`Address,Year,Energy (kWh/m²),U-wall,Floors
Storgatan 1,1965,142,0.45,4`}</div>
          </div>
          <div>
            <div className="text-white/45 font-semibold mb-1">{t("JSON example (one object, or an array of them)")}</div>
            <div className={cell}>{`{ "year": 1965, "energy": 142, "tabula_u_wall": 0.45, "floors": 4 }`}</div>
          </div>
          <div className="text-white/40">
            <b className="text-white/60">{t("Excel?")}</b> {t("Use {path}, then import that file — spreadsheets (.xlsx) can't be read directly in the browser.").split("{path}").map((part, i) =>
              i === 0 ? <span key={i}>{part}</span> : <span key={i}><b className="text-white/60">{t("File → Save As → CSV (.csv)")}</b>{part}</span>)}
          </div>
        </div>
      )}
    </div>
  );
}

// Minimal RFC-4180-ish CSV parser (handles quoted fields, embedded commas, "" escapes).
function parseCSV(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let cur: string[] = [], val = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { val += '"'; i++; } else inQ = false; }
      else val += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { cur.push(val); val = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; cur.push(val); rows.push(cur); cur = []; val = ""; }
    else val += c;
  }
  if (val !== "" || cur.length) { cur.push(val); rows.push(cur); }
  const nonEmpty = rows.filter(r => r.some(c => c.trim() !== ""));
  if (nonEmpty.length < 2) return [];
  const header = nonEmpty[0];
  return nonEmpty.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

// Turn uploaded records into {matchKey -> {field: value}} + the set of fields seen.
function normalizeImport(records: Record<string, unknown>[]): {
  byKey: Map<string, Record<string, unknown>>; fields: Set<string>;
} {
  const byKey = new Map<string, Record<string, unknown>>();
  const fields = new Set<string>();
  for (const rec of records) {
    const mapped: Record<string, unknown> = {};
    let key: string | null = null;
    for (const [rawCol, rawVal] of Object.entries(rec)) {
      const field = IMPORT_FIELD_MAP[_normKey(rawCol)];
      if (!field) continue;
      let v: unknown = typeof rawVal === "string" ? rawVal.trim() : rawVal;
      if (v === "" || v === null || v === undefined) continue;
      if (NUMERIC_FIELDS.has(field)) { const n = Number(v); if (Number.isNaN(n)) continue; v = n; }
      mapped[field] = v;
      fields.add(field);
      if ((field === "address" || field === "cadastral_id") && !key) key = _normKey(String(v));
    }
    if (key && Object.keys(mapped).length) byKey.set(key, { ...(byKey.get(key) || {}), ...mapped });
  }
  return { byKey, fields };
}

const EPC_ORDER: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7 };

const COMPARE_COLS: {
  key: keyof BuildingRecord;
  label: string;
  unit?: string;
  asc: boolean;
  betterLabel: string;
}[] = [
  { key: "energy_kwh_m2",               label: "Heat Energy",  unit: "kWh/m²·yr", asc: true,  betterLabel: "lower = better" },
  { key: "epc_class",                   label: "EPC Class",                        asc: true,  betterLabel: "A is best (A→G)" },
  { key: "year_built",                  label: "Year Built",                        asc: false, betterLabel: "newer = better" },
  { key: "u_wall",                      label: "U-Wall",       unit: "W/m²K",      asc: true,  betterLabel: "lower = better" },
  { key: "u_roof",                      label: "U-Roof",       unit: "W/m²K",      asc: true,  betterLabel: "lower = better" },
  { key: "u_window",                    label: "U-Window",     unit: "W/m²K",      asc: true,  betterLabel: "lower = better" },
  { key: "floors",                      label: "Floors",                            asc: false, betterLabel: "more floors"    },
  { key: "footprint_m2",                label: "Footprint",    unit: "m²",          asc: false, betterLabel: "larger = more"  },
];

/** Convert Swedish cadastral IDs like "JÄRNBROTT 134:3" → "Järnbrott 134:3" */
function formatAddress(addr: string | null | undefined): string {
  if (!addr) return "—";
  const m = addr.trim().match(/^(.+)\s+(\d+:\d+)$/);
  if (m) {
    const district = (m[1] ?? "").trim();
    if (district === district.toUpperCase() && /[A-ZÅÄÖ]/.test(district)) {
      const titleCase = district.toLowerCase().replace(/(?:^|\s)\S/g, c => c.toUpperCase());
      return `${titleCase} ${m[2]}`;
    }
  }
  return addr;
}

/** Return true when addr is a Swedish cadastral property designation, not a street address. */
function isCadastralId(addr: string | null | undefined, cadastralId?: string | null): boolean {
  if (!addr) return false;
  const s = addr.trim();
  if (cadastralId && s === cadastralId.trim()) return true;
  return /^.+\s+\d+:\d+\s*$/.test(s);
}

function sortByCol(a: BuildingRecord, b: BuildingRecord, colKey: keyof BuildingRecord, asc: boolean): number {
  const av = a[colKey];
  const bv = b[colKey];
  if (av == null && bv == null) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  let diff: number;
  if (colKey === "epc_class") {
    diff = (EPC_ORDER[String(av).toUpperCase()] ?? 99) - (EPC_ORDER[String(bv).toUpperCase()] ?? 99);
  } else {
    const an = Number(av), bn = Number(bv);
    // Numeric columns compare numerically; text columns (e.g. address) alphabetically.
    diff = (!Number.isNaN(an) && !Number.isNaN(bn) && av !== "" && bv !== "")
      ? an - bn
      : String(av).localeCompare(String(bv));
  }
  return asc ? diff : -diff;
}

function rankBgColor(rank: number, total: number): string {
  if (total <= 1) return "";
  const pos = rank / (total - 1);
  if (pos <= 0.15) return "bg-emerald-900/30";
  if (pos <= 0.40) return "bg-emerald-900/15";
  if (pos >= 0.85) return "bg-red-900/30";
  if (pos >= 0.60) return "bg-amber-900/15";
  return "";
}

function deriveStats(rows: BuildingRecord[]): BboxStats {
  const num = (v: number | null | undefined): v is number => v !== null && v !== undefined && !Number.isNaN(v);
  const avg = (vals: (number | null)[]): number | null => {
    const c = vals.filter(num);
    return c.length ? Math.round((c.reduce((a, b) => a + b, 0) / c.length) * 10) / 10 : null;
  };
  const uses = rows.map(r => r.building_use).filter((u): u is string => !!u);
  const useCounts = uses.reduce<Record<string, number>>((m, u) => { m[u] = (m[u] ?? 0) + 1; return m; }, {});
  const common_use = Object.entries(useCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    count: rows.length,
    with_height:    rows.filter(r => num(r.height_m)).length,
    with_floors:    rows.filter(r => num(r.floors)).length,
    with_year:      rows.filter(r => num(r.year_built)).length,
    with_energy:    rows.filter(r => num(r.energy_kwh_m2)).length,
    with_epc:       rows.filter(r => !!r.epc_class).length,
    with_use:       uses.length,
    with_footprint: rows.filter(r => num(r.footprint_m2)).length,
    avg_height:    avg(rows.map(r => r.height_m)),
    avg_floors:    avg(rows.map(r => r.floors)),
    avg_year:      avg(rows.map(r => r.year_built)),
    avg_energy:    avg(rows.map(r => r.energy_kwh_m2)),
    avg_footprint: avg(rows.map(r => r.footprint_m2)),
    common_use,
  };
}

/* Address / CSV projects: one table row per address. Each point's
   neighbourhood (~80 m) is fetched with the same list endpoint an area uses, and
   the row with the same street address is taken, else the nearest building
   within 100 m. A building matched twice (two entrances of one block) appears
   once. Small per-point boxes, not one box over all points — 50 addresses spread
   over a city would otherwise pull tens of thousands of rows. */
type PointsReport = { merged: { input: string; into: string }[]; missing: string[] };
async function rowsForPoints(points: AddressPoint[], country: string | null | undefined, report?: PointsReport): Promise<BuildingRecord[]> {
  const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  const out: (BuildingRecord | null)[] = new Array(points.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < points.length) {
      const i = next++;
      const p = points[i]!;
      const dLat = 0.0007, dLon = dLat / Math.cos((p.lat * Math.PI) / 180);
      try {
        const rows = await api.buildingsBboxList(p.lat + dLat, p.lat - dLat, p.lon + dLon, p.lon - dLon, undefined, country);
        const want = norm(p.address);
        const byAddr = want ? rows.find((r) => norm(r.address) === want || norm(r.all_addresses).split(" | ").includes(want)) : undefined;
        const dist = (r: BuildingRecord) => Math.hypot((r.lat - p.lat) * 111_320, (r.lon - p.lon) * 111_320 * Math.cos((p.lat * Math.PI) / 180));
        const nearest = [...rows].sort((a, b) => dist(a) - dist(b))[0];
        // Step 1 points are footprint centroids when the address was matched
        // locally, so a building right at the point is the one; the street
        // address decides only for geocoded points that land beside it.
        out[i] = (nearest && dist(nearest) <= 15 ? nearest : null) ?? byAddr ?? (nearest && dist(nearest) <= 100 ? nearest : null);
      } catch { /* backend busy — this address just has no row */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, points.length) }, worker));
  // Say what was merged or not found, so the row count never silently differs
  // from the number of addresses uploaded.
  const seen = new Map<string, string>();
  const label = (i: number) => points[i]!.address || `${points[i]!.lat.toFixed(5)}, ${points[i]!.lon.toFixed(5)}`;
  return out.filter((r, i): r is BuildingRecord => {
    if (!r) { report?.missing.push(label(i)); return false; }
    const k = `${r.lat.toFixed(6)},${r.lon.toFixed(6)}`;
    if (seen.has(k)) { report?.merged.push({ input: label(i), into: seen.get(k)! }); return false; }
    seen.set(k, r.address || label(i));
    return true;
  });
}
type AddressPoint = { lat: number; lon: number; address: string | null };

function BboxDataBanner({
  bboxStats: bboxStatsProp,
  bbox,
  district,
  polygon,
  points,
  onRowsChange,
  onSelectionChange,
}: {
  bboxStats: BboxStats | null;
  bbox: { north: number; south: number; east: number; west: number } | null;
  district?: string | null;
  polygon?: string | null;
  /** Address / CSV mode: the buildings picked in Step 1. */
  points?: AddressPoint[] | null;
  onRowsChange?: (rows: BuildingRecord[]) => void;
  onSelectionChange?: (selected: Set<number>) => void;
}) {
  const t = useT();
  const [loading, setLoading]         = useState(false);
  const [rows, setRows]               = useState<BuildingRecord[] | null>(null);
  const [pointsReport, setPointsReport] = useState<PointsReport | null>(null);
  // Each row's key, fixed when the rows are LOADED: an edited address must not
  // re-key a building and orphan its edits, renovations or façade results.
  const [rowKeys, setRowKeys] = useState<string[]>([]);
  // Owner + past renovations are kept per building under the same keys the
  // façade panel and Step 4 use (makeBuildingKeys over the table's rows).
  const historyKeys = useMemo(() => (rowKeys.length === (rows?.length ?? 0) ? rowKeys : makeBuildingKeys(rows ?? [])), [rows, rowKeys]);

  /* Table edits must reach the simulation and survive a reload of the rows.
     Every changed cell is written to project.buildingEdits (per row key) and
     onto the row as `user_edits`, which Steps 3–4 send to the backend. */
  function recordEdits(prev: BuildingRecord[], next: BuildingRecord[]) {
    const all = { ...(useWizardStore.getState().project.buildingEdits ?? {}) };
    const out = next.map((r, i) => {
      const p = prev[i];
      if (!p || p === r) return r;
      const changed: Record<string, unknown> = {};
      for (const f of Object.keys(r) as (keyof BuildingRecord)[]) {
        if (f === "user_edits") continue;
        if (r[f] !== p[f]) changed[f] = r[f];
      }
      if (!Object.keys(changed).length) return r;
      const key = historyKeys[i] ?? `bldg-${i}`;
      all[key] = { ...(all[key] ?? {}), ...changed };
      return { ...r, user_edits: all[key] };
    });
    useWizardStore.getState().setProject({ buildingEdits: all });
    return out;
  }
  const buildingHistory = useWizardStore((s) => s.project.buildingHistory) ?? {};
  const [viewOpen, setViewOpen]       = useState(false);
  const [page, setPage]               = useState(0);
  const [selected, setSelected]       = useState<Set<number>>(new Set());
  const [compareOpen, setCompareOpen] = useState(false);
  const [sortCol, setSortCol]         = useState<keyof BuildingRecord>("energy_kwh_m2");
  // Sort for the main building table (click a header). Null = original order.
  const [tableSort, setTableSort]     = useState<{ key: keyof BuildingRecord; asc: boolean } | null>(null);
  const [importMsg, setImportMsg]     = useState<string | null>(null);
  const [fillMissingOnly, setFillMissingOnly] = useState(false);
  const [addOpen, setAddOpen]         = useState(false);   // guided add-data panel
  const [showPaste, setShowPaste]     = useState(false);
  const [pasteText, setPasteText]     = useState("");
  const [editing, setEditing]         = useState(false);   // inline table cell editing
  const [showMinor, setShowMinor]     = useState(false);   // show outbuildings / tiny "Other" (isMinorBuilding)
  const [editDraftRows, setEditDraftRows] = useState<BuildingRecord[] | null>(null);
  // Current heating system per building (from the Boverket EPC), keyed by address.
  const [heating, setHeating]         = useState<Record<string, EpcInfo | null>>({});
  const country = useWizardStore(s => s.project.country);

  const isSweden = country === "Sweden" || country == null;
  const projectCity = useWizardStore(s => s.project.city);
  const PAGE_SIZE = 50;

  /* The simulation runs in Step 3 only (2026-12-01, user: removed from this table
     again; Step 3 shows each building's model inputs, viewable and editable). */
  /* Certificate vs outline (2026-12-01, user request): the model simulates the
     OUTLINE (footprint × floors; for Sweden the certificate's Atemp is not used),
     so when the certificate's heated area is far from what the outline can hold,
     the certificate belongs to a bigger building (or several, or the wrong piece)
     and the two heating figures can't be compared. 4,516 of Gothenburg's 27,561
     certified buildings are over 3×. */
  const MISMATCH_RATIO = 3;
  const areaMismatch = (r: BuildingRecord): { atemp: number; outline: number; ratio: number } | null => {
    const fl = r.floors ?? (r.height_m ? Math.max(1, Math.round(r.height_m / 3)) : null);
    if (!r.atemp || !r.footprint_m2 || !fl) return null;
    const outline = r.footprint_m2 * fl;
    const ratio = r.atemp / outline;
    return ratio > MISMATCH_RATIO || ratio < 1 / MISMATCH_RATIO ? { atemp: r.atemp, outline: Math.round(outline), ratio } : null;
  };
  const mismatchNote = (m: { atemp: number; outline: number; ratio: number }, r: BuildingRecord) =>
    t("Not comparable: the certificate covers {a} m² heated floor area, but this outline holds only about {o} m² ({fp} m² × {fl} floors) — {x}× different. The certificate belongs to a larger building, several buildings, or another piece of this one, while the simulation models this outline.",
      { a: Math.round(m.atemp).toLocaleString(), o: m.outline.toLocaleString(), fp: Math.round(r.footprint_m2 ?? 0), fl: r.floors ?? "≈" + Math.max(1, Math.round((r.height_m ?? 3) / 3)),
        x: m.ratio >= 1 ? m.ratio.toFixed(0) : (1 / m.ratio).toFixed(0) });
  /** Declared space heating (kWh/m²) for the row, from the address lookup. */
  const certHeatOf = (r: BuildingRecord): { v: number; hp: boolean } | null => {
    // Only a row that carries the certificate shows its heating: the lookup is by
    // address, and fragments / outbuildings share the address of the building.
    if (r.building_use === "komplement" || !r.address || r.energy_kwh_m2 == null || r.fragment_of_certificate != null) return null;
    const e = heating[r.address];
    return e?.heating_kwh_m2 != null ? { v: e.heating_kwh_m2, hp: !!e.heating_is_heat_pump_el } : null;
  };

  /* Shared renovation records (backend accounts.py): fetched for the loaded
     buildings when signed in, merged into project.buildingHistory as records
     marked `shared`, so the table, Step 4 and every simulation use them like the
     user's own. Re-run when the rows or the sign-in change. */
  const authEmail = useAuth((s) => s.email);
  useEffect(() => {
    if (!rows?.length || !isSweden || !authEmail) return;
    let alive = true;
    const keys = rows.map((r, i) => ({ key: historyKeys[i] ?? `bldg-${i}`, lat: r.lat, lon: r.lon, label: r.address || `Building ${i + 1}` }))
      .filter((p) => typeof p.lat === "number" && typeof p.lon === "number");
    accounts.sharedRenovations(seCityId(projectCity), keys.map(({ key, lat, lon }) => ({ key, lat, lon })))
      .then((res) => {
        if (!alive || !res.signed_in) return;
        const merged = mergeSharedRenovations(useWizardStore.getState().project.buildingHistory ?? {}, res.results, keys);
        if (merged) useWizardStore.getState().setProject({ buildingHistory: merged });
      })
      .catch(() => { /* shared data is a bonus; the table works without it */ });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, historyKeys, authEmail, isSweden, projectCity]);

  // Look up the current heating system for the loaded buildings (Gothenburg EPC).
  // UK rows already carry it from their EPC certificates.
  useEffect(() => {
    if (country === "United Kingdom") {
      const byAddr: Record<string, EpcInfo | null> = {};
      for (const r of rows ?? []) if (r.address && (r.heating_system || r.epc_issued)) {
        byAddr[r.address] = { system: r.heating_system ?? null, issued: r.epc_issued ?? null, expires: plus10Years(r.epc_issued) };
      }
      setHeating(byAddr);
      return;
    }
    // Belgium: no open EPC register to read the heating system from.
    if (country === "Belgium") { setHeating({}); return; }
    const addrs = Array.from(new Set(
      (rows ?? []).map(r => r.address).filter((a): a is string => !!a && !isCadastralId(a)),
    ));
    if (!addrs.length) { setHeating({}); return; }
    let alive = true;
    api.epcHeating(addrs, seCityId(useWizardStore.getState().project.city)).then(res => { if (alive) setHeating(res.results ?? {}); }).catch(() => { if (alive) setHeating({}); });
    return () => { alive = false; };
  }, [rows, country]);

  // UK / Belgian footprints often carry no address and there is no cadastre to
  // look one up in, so ask OpenStreetMap for the rest, one at a time (the backend
  // spaces calls to respect Nominatim's 1 req/s policy and caches every answer).
  // Cap per area so a huge selection can't queue for minutes; the cache means a
  // revisit is instant.
  const [addrProgress, setAddrProgress] = useState<{ done: number; total: number } | null>(null);
  const addrTried = useRef<Set<string>>(new Set());
  useEffect(() => {
    if ((country !== "United Kingdom" && country !== "Belgium") || !rows) return;
    const todo = rows
      .filter(r => !(r.address ?? "").trim() && typeof r.lat === "number" && typeof r.lon === "number")
      .filter(r => !addrTried.current.has(`${r.lat},${r.lon}`))
      .slice(0, 150);
    if (!todo.length) return;
    let alive = true;
    (async () => {
      setAddrProgress({ done: 0, total: todo.length });
      for (let i = 0; i < todo.length; i++) {
        const t = todo[i]!;
        addrTried.current.add(`${t.lat},${t.lon}`);
        try {
          const res = await api.osmAddress(t.lat, t.lon);
          if (!alive) return;
          if (res.address) {
            setRows(prev => prev && prev.map(r =>
              r.lat === t.lat && r.lon === t.lon && !(r.address ?? "").trim()
                ? { ...r, address: res.address!, address_source: res.exact ? "osm" : "osm_street" }
                : r));
          }
        } catch { /* Nominatim busy or offline — leave this building as it was */ }
        if (alive) setAddrProgress({ done: i + 1, total: todo.length });
      }
    })();
    return () => { alive = false; };
  }, [rows?.length, country]); // eslint-disable-line react-hooks/exhaustive-deps

  // In district mode there are no precomputed aggregate stats, so derive them
  // from the fetched rows once they load.
  // Describe EXACTLY the rows in the table below. The server aggregate counts
  // raw EUBUCCO geometries, while the list endpoint collapses duplicates onto
  // one row per address — so the header read "9 buildings · 89% EPC" above a
  // table of 8 rows that all had an EPC. Same denominator, or the numbers lie.
  const bboxStats: BboxStats = rows ? deriveStats(rows) : (bboxStatsProp ?? deriveStats([]));
  const epcPct = bboxStats.count ? Math.round((bboxStats.with_epc / bboxStats.count) * 100) : 0;

  // Notify parent whenever rows or selection changes
  useEffect(() => { onRowsChange?.(rows ?? []); }, [rows, onRowsChange]);
  useEffect(() => { onSelectionChange?.(selected); }, [selected, onSelectionChange]);

  // Auto-fetch rows on mount so downstream steps always have building data,
  // and open the table automatically once they're loaded. District mode
  // additionally auto-selects every building (the whole neighborhood is in scope).
  useEffect(() => {
    if ((bbox || district || points?.length) && !rows) loadRows().then(() => setViewOpen(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function loadRows() {
    if (!bbox && !district && !points?.length) return;
    setLoading(true);
    try {
      const fresh = district
        ? await api.buildingsByDistrict(district)
        : points?.length
        ? await (async () => { const rep: PointsReport = { merged: [], missing: [] }; const r = await rowsForPoints(points, country, rep); setPointsReport(rep); return r; })()
        : await api.buildingsBboxList(bbox!.north, bbox!.south, bbox!.east, bbox!.west, polygon ?? undefined, country);
      // Re-apply the user's earlier table edits on top of the server's rows.
      const keys = makeBuildingKeys(fresh);
      const saved = useWizardStore.getState().project.buildingEdits ?? {};
      const data = fresh.map((r, i) => {
        const e = saved[keys[i]!];
        return e ? ({ ...r, ...e, user_edits: e } as BuildingRecord) : r;
      });
      setRowKeys(keys);
      setRows(data);
      // Auto-select the whole selection (district or drawn shape) so Steps 3-4
      // simulate all of it (the user can still uncheck buildings to narrow).
      // Hidden minor buildings (outbuildings etc.) are left out.
      if (district || polygon || points?.length) setSelected(new Set(data.flatMap((r, i) => (isMinorBuilding(r) ? [] : [i]))));
    } finally {
      setLoading(false);
    }
  }

  async function handleView() {
    if (!rows) await loadRows();
    setViewOpen(v => !v);
    setPage(0);
  }

  function handleDownload() {
    if (!rows) return;
    const escape = (v: unknown) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return s.includes(",") || s.includes('"') || s.includes("\n")
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    };
    const allCols: { key: keyof BuildingRecord; label: string }[] = [
      ...BBOX_CSV_COLS,
      { key: "lat",                        label: "Latitude" },
      { key: "lon",                        label: "Longitude" },
      { key: "has_epc",                    label: "Has EPC" },
      { key: "u_roof",                     label: "U-Roof" },
      { key: "boplats_avg_rent_sek",       label: "Avg Rent (SEK)" },
    ];
    const header = allCols.map(c => c.label).join(",");
    const body   = rows.map(r => allCols.map(c => escape(r[c.key])).join(",")).join("\n");
    const blob   = new Blob([CSV_BOM, `${header}\n${body}`], { type: "text/csv;charset=utf-8;" });
    const url    = URL.createObjectURL(blob);
    const a      = document.createElement("a");
    a.href = url; a.download = `buildings_${bboxStats.count}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  async function handleLoadAndDownload() {
    if (!rows) await loadRows();
    handleDownload();
  }

  function saveSelectedCsv() {
    if (!rows || selected.size === 0) return;
    const escape = (v: unknown) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return s.includes(",") || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const cols: { key: keyof BuildingRecord; label: string }[] = [
      ...BBOX_CSV_COLS,
      { key: "lat",                  label: "Latitude" },
      { key: "lon",                  label: "Longitude" },
      { key: "has_epc",              label: "Has EPC" },
      { key: "u_roof",               label: "U-Roof (W/m²K)" },
      { key: "boplats_avg_rent_sek", label: "Avg Rent (SEK)" },
    ];
    const header = cols.map(c => c.label).join(",");
    const body   = rankedRows.map(({ r }) => cols.map(c => escape(r[c.key])).join(",")).join("\n");
    const blob   = new Blob([CSV_BOM, `${header}\n${body}`], { type: "text/csv;charset=utf-8;" });
    const url    = URL.createObjectURL(blob);
    const a      = document.createElement("a");
    a.href = url; a.download = `selected_${selected.size}_buildings.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  // Parse CSV/JSON TEXT (from a file OR pasted) and merge it onto the loaded
  // buildings — matched by Address (or Cadastral ID), overwriting existing values
  // or (fill-missing mode) only filling blanks. Flows downstream via onRowsChange.
  function applyImportText(text: string, sourceName: string) {
    try {
      const trimmed = text.trim();
      if (!trimmed) { setImportMsg(t("Nothing to apply — paste CSV/JSON or choose a file.")); return; }
      let records: Record<string, unknown>[];
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const j = JSON.parse(text);
        if (Array.isArray(j)) records = j as Record<string, unknown>[];
        else if (j && typeof j === "object") records = Object.entries(j).map(([k, v]) => ({ address: k, ...(v as object) }));
        else records = [];
      } else {
        records = parseCSV(text);
      }
      if (!records.length) { setImportMsg(t("No rows found.")); return; }
      const { byKey, fields } = normalizeImport(records);
      if (!byKey.size) { setImportMsg(t("No usable rows — need an Address (or Cadastral ID) column plus data columns (e.g. Energy, Year, U-Wall).")); return; }
      let matched = 0, changed = 0;
      if (!rows) return;
      setRows(recordEdits(rows, (() => {
        const prev = rows;
        return prev.map(r => {
          const keys = [_normKey(String(r.address ?? "")), _normKey(String(r.cadastral_id ?? ""))].filter(Boolean);
          const upd = keys.map(k => byKey.get(k)).find(Boolean);
          if (!upd) return r;
          matched++;
          const merged: Record<string, unknown> = { ...r };
          for (const [f, v] of Object.entries(upd)) {
            const ex = merged[f];
            const isMissing = ex === null || ex === undefined || ex === "" || ex === false;
            if (fillMissingOnly && !isMissing) continue;
            if (merged[f] !== v) { merged[f] = v; changed++; }
          }
          return merged as unknown as BuildingRecord;
        });
      })()));
      const dataFields = [...fields].filter(f => f !== "address" && f !== "cadastral_id");
      setImportMsg(matched === 0
        ? `⚠ ${t("{src}: matched 0 buildings — check that the Address / Cadastral ID values match the table.", { src: sourceName })}`
        : `✓ ${sourceName}: ${t(matched === 1 ? "matched {n} building" : "matched {n} buildings", { n: matched })}, ${t(changed === 1 ? "{n} value" : "{n} values", { n: changed })} ${fillMissingOnly ? t("filled") : t("updated")}${dataFields.length ? " (" + dataFields.join(", ") + ")" : ""}.`);
    } catch (e) {
      setImportMsg(t("Import failed") + ": " + (e as Error).message);
    }
  }

  async function handleImportFile(file: File) {
    setImportMsg(t("Reading…"));
    try { applyImportText(await readTextFile(file),`"${file.name}"`); }
    catch (e) { setImportMsg(t("Import failed") + ": " + (e as Error).message); }
  }

  function downloadTemplateCsv() {
    const header = "Address,Year,Energy (kWh/m²),U-Wall,Floors";
    const sample = "Herkulesgatan 38,1968,126,0.42,6";
    const blob = new Blob([CSV_BOM, `${header}\n${sample}\n`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "building_data_template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  function startEditMode() {
    if (!rows) return;
    setEditDraftRows(rows.map((r) => ({ ...r })));
    setEditing(true);
    setAddOpen(false);
  }

  function cancelEditMode() {
    setEditing(false);
    setEditDraftRows(null);
  }

  function saveEditMode() {
    if (editDraftRows && rows) setRows(recordEdits(rows, editDraftRows));
    setEditing(false);
    setEditDraftRows(null);
    setImportMsg("✓ " + t("Table edits saved for this session."));
  }

  // Inline table editing: write one cell back into its row (numeric fields coerced,
  // empty → null). Same rows state → same downstream propagation as an import.
  function updateCell(globalIdx: number, field: keyof BuildingRecord, raw: string) {
    setEditDraftRows(prev => {
      if (!prev) return prev;
      const next = prev.slice();
      const r: Record<string, unknown> = { ...next[globalIdx] };
      if (raw.trim() === "") r[field] = null;
      else if (NUMERIC_FIELDS.has(field)) { const n = Number(raw); r[field] = Number.isNaN(n) ? raw : n; }
      else r[field] = raw;
      next[globalIdx] = r as unknown as BuildingRecord;
      return next;
    });
  }

  function toggleRow(idx: number) {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(idx) ? next.delete(idx) : next.add(idx);
      return next;
    });
  }

  // Rows carry their ORIGINAL index (selection is keyed by that), then optionally
  // sorted by the clicked column — so sorting reorders the view without ever
  // scrambling which buildings are selected.
  const orderedRows: { r: BuildingRecord; idx: number }[] = rows
    ? (() => {
        const srcRows = editing ? (editDraftRows ?? rows) : rows;
        const withIdx = srcRows.map((r, idx) => ({ r, idx }))
          // Minor buildings are hidden unless switched on - or already ticked.
          .filter(({ r, idx }) => showMinor || !isMinorBuilding(r) || selected.has(idx));
        // The Swedish certificate column shows declared heating, so it sorts by that
        // (buildings without the split last).
        if (tableSort && tableSort.key === "energy_kwh_m2" && isSweden && !editing) {
          const v = (r: BuildingRecord) => certHeatOf(r)?.v ?? null;
          withIdx.sort((a, b) => {
            const x = v(a.r), y = v(b.r);
            if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
            return tableSort.asc ? x - y : y - x;
          });
        } else if (tableSort) withIdx.sort((a, b) => sortByCol(a.r, b.r, tableSort.key, tableSort.asc));
        return withIdx;
      })()
    : [];
  const minorCount     = rows ? rows.filter(isMinorBuilding).length : 0;
  const pagedRows      = orderedRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const totalPages     = Math.ceil(orderedRows.length / PAGE_SIZE);
  const pageIdxs       = pagedRows.map(p => p.idx);
  const pageAllChecked = pageIdxs.length > 0 && pageIdxs.every(i => selected.has(i));
  const pagePartial    = !pageAllChecked && pageIdxs.some(i => selected.has(i));
  const allRowIdxs     = orderedRows.map(p => p.idx);   // "Select all" = the buildings shown
  const allRowsChecked = allRowIdxs.length > 0 && allRowIdxs.every(i => selected.has(i));

  // Click a header to sort by it; click the same header again to flip asc/desc.
  const toggleSort = (key: keyof BuildingRecord) =>
    setTableSort(s => (s && s.key === key ? { key, asc: !s.asc } : { key, asc: true }));

  // Open the 3D viewer focused on the current Step-1 selection — the bounding box
  // of the selected buildings, or of every building in scope when none are ticked,
  // falling back to the drawn area. Works for a single building, many buildings, a
  // neighborhood/district, or a drawn area alike.
  const viewer3dUrl = (() => {
    const src: BuildingRecord[] = selected.size > 0
      ? [...selected].map(i => rows?.[i]).filter((r): r is BuildingRecord => !!r)
      : (rows ?? []);
    const lats = src.map(r => r.lat).filter((n): n is number => typeof n === "number");
    const lons = src.map(r => r.lon).filter((n): n is number => typeof n === "number");
    let box = "";
    if (lats.length && lons.length) {
      box = [Math.max(...lats), Math.min(...lats), Math.max(...lons), Math.min(...lons)].join(",");
    } else if (bbox) {
      box = [bbox.north, bbox.south, bbox.east, bbox.west].join(",");
    }
    return country === "United Kingdom"
      ? `/uk_3d.html?city=${ukViewerCityId(projectCity)}&bbox=${box}`
      : country === "Belgium"
      ? `/be_3d.html?city=${beViewerCityId(projectCity)}&bbox=${box}`
      : `/gothenburg_3d.html?city=${seCityId(projectCity)}&bbox=${box}`;
  })();

  function togglePageAll() {
    setSelected(prev => {
      const next = new Set(prev);
      if (pageAllChecked) { pageIdxs.forEach(i => next.delete(i)); }
      else                { pageIdxs.forEach(i => next.add(i)); }
      return next;
    });
  }

  function selectAllRows() {
    if (!rows) return;
    setSelected(new Set(allRowIdxs));
  }

  function clearSelection() {
    setSelected(new Set());
    setCompareOpen(false);
  }

  // Build ranked compare list
  const cfg         = (COMPARE_COLS.find(c => c.key === sortCol) ?? COMPARE_COLS[0])!;
  const baseRowsForSelection = editing ? (editDraftRows ?? rows ?? []) : (rows ?? []);
  const selectedRows = baseRowsForSelection.length
    ? [...selected].map(i => ({ i, r: baseRowsForSelection[i] })).filter((x): x is { i: number; r: BuildingRecord } => x.r !== undefined)
    : [];
  const rankedRows   = [...selectedRows].sort((a, b) => sortByCol(a.r, b.r, sortCol, cfg.asc));

  return (
    <div className="rounded-xl border border-white/10 bg-[#0d1117] overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-3 border-b border-white/8 bg-white/5">
        <div className="flex items-center gap-3 min-w-0">
          <Building2 className="w-4 h-4 text-slate-400 shrink-0" />
          <div>
            <span className="text-sm font-semibold text-white/85">{t("{n} buildings", { n: bboxStats.count.toLocaleString() })}</span>
            <span className="text-xs text-white/35 ml-2">{t(points?.length ? "From your address list" : district ? "Neighbourhood" : "Bounding box")}</span>
            {minorCount > 0 && !showMinor && (
              <span className="text-xs text-white/35 ml-2">· {t("{n} outbuildings hidden", { n: minorCount })}</span>
            )}
            {addrProgress && addrProgress.done < addrProgress.total && (
              <span className="text-[12px] text-white/45 ml-3">
                {t("Looking up addresses from OpenStreetMap…")} {addrProgress.done}/{addrProgress.total}
              </span>
            )}
            {pointsReport && (pointsReport.merged.length > 0 || pointsReport.missing.length > 0) && (
              <div className="text-[12px] mt-1" style={{ color: "#E8B10C" }}>
                {t("{a} addresses uploaded → {b} buildings.", { a: (points?.length ?? 0), b: rows?.length ?? 0 })}{" "}
                {pointsReport.merged.length > 0 && <>{t("Entrances of the same building are shown once:")} {pointsReport.merged.map((m) => `${m.input} → ${m.into}`).join(" · ")}. </>}
                {pointsReport.missing.length > 0 && <>{t("No building found at:")} {pointsReport.missing.join(" · ")}.</>}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0 ml-3">
          <button
            onClick={handleView}
            disabled={loading || (!bbox && !district && !points?.length)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 disabled:opacity-40 whitespace-nowrap transition"
          >
            {loading ? t("Loading…") : viewOpen ? <><ChevronUp className="w-3 h-3" /> {t("Hide")}</> : t("Buildings")}
          </button>
          <button
            onClick={rows ? handleDownload : handleLoadAndDownload}
            disabled={loading || (!bbox && !district && !points?.length)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 disabled:opacity-40 whitespace-nowrap transition"
          >
            <Download className="w-3 h-3" /> {t("Export")}
          </button>
          {/* Selection drives what carries into Steps 3-4, so the two bulk
              actions belong next to Export rather than only inside the table. */}
          <button
            onClick={selectAllRows}
            disabled={!rows || !rows.length}
            title={t("Select every loaded building")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 disabled:opacity-40 whitespace-nowrap transition"
          >
            {t("Select all")}
          </button>
          <button
            onClick={clearSelection}
            disabled={selected.size === 0}
            title={t("Clear the current selection")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 disabled:opacity-40 whitespace-nowrap transition"
          >
            {t("Clear")}
          </button>
          <button
            onClick={() => setAddOpen(o => !o)}
            title={t("Open guided add-data panel: template, upload, paste, and formatting help")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 whitespace-nowrap transition"
          >
            <Plus className="w-3.5 h-3.5" /> {t("Add Data")}
          </button>
          {!editing ? (
            <button
              onClick={startEditMode}
              disabled={!rows || loading}
              title={t("Edit the current table values and save them for this session")}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/60 hover:bg-white/8 disabled:opacity-40 whitespace-nowrap transition"
            >
              <Pencil className="w-3 h-3" /> {t("Edit Table")}
            </button>
          ) : (
            <>
              <button
                onClick={saveEditMode}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-semibold bg-emerald-700/30 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-700/45 whitespace-nowrap transition"
              >
                {t("Save changes")}
              </button>
              <button
                onClick={cancelEditMode}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-white/50 hover:bg-white/8 whitespace-nowrap transition"
              >
                {t("Cancel")}
              </button>
            </>
          )}
          <a
            href={withBase(viewer3dUrl)}
            target="_blank" rel="noopener noreferrer"
            title={selected.size > 0
              ? (selected.size === 1 ? t("Open the 3D viewer on the {n} selected building", { n: selected.size }) : t("Open the 3D viewer on the {n} selected buildings", { n: selected.size }))
              : t("Open the 3D viewer on this selection")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-purple-400 hover:bg-purple-900/30 whitespace-nowrap transition"
          >
            <Globe2 className="w-3 h-3" /> {t("3D view")}
          </a>
        </div>
      </div>

      {importMsg && (
        <div className="px-4 py-2 border-t border-white/8 text-[12px]">
          <span className={`${importMsg.startsWith("✓") ? "text-emerald-400" : importMsg.startsWith("⚠") ? "text-amber-400" : importMsg.startsWith(t("Import failed")) ? "text-red-400" : "text-white/40"}`}>
            {importMsg}
          </span>
        </div>
      )}

      {/* Guided add-data modal */}
      {addOpen && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/65 p-4">
          <div className="w-full max-w-3xl rounded-xl border border-white/12 bg-[#0d1117] shadow-2xl shadow-black/60">
            <div className="flex items-center justify-between px-4 py-3 border-b border-white/10">
              <div>
                <div className="text-sm font-semibold text-white/90">{t("Add Data")}</div>
                <div className="text-[12px] text-white/45">{t("Import CSV/JSON with a clear guided flow")}</div>
              </div>
              <button
                onClick={() => setAddOpen(false)}
                className="px-2 py-1 rounded text-white/45 hover:text-white/80 hover:bg-white/10 transition"
                title={t("Close")}
              >
                ×
              </button>
            </div>

            <div className="px-4 py-3 space-y-3">
              <div className="text-[11px] text-white/40 bg-violet-950/20 border border-violet-800/30 rounded-md px-2.5 py-1.5 leading-relaxed">
                <b className="text-violet-300">{t("Where do my edits go?")}</b> {t("Changes are kept in")} <b className="text-white/60">{t("your browser session")}</b> {t("and become the numbers Steps 3–4 (simulation & results) use. They are")} <b className="text-white/60">{t("not written back")}</b> {t("to the cadastral / EUBUCCO / EPC source data, and don't affect other users. Closing the tab clears them.")}
              </div>

              <div className="text-[12px] text-white/65">
                {t("1. Download a template or open the format guide.")}
                {" "}{t("2. Import your CSV/JSON file.")}
                {" "}{t("3. Use Edit Table outside this dialog if you prefer direct cell editing.")}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  onClick={downloadTemplateCsv}
                  className="px-3 py-1.5 rounded-md text-[12px] font-semibold bg-white/8 text-white/75 hover:bg-white/12 transition"
                >
                  {t("Download CSV template")}
                </button>
                <label
                  title={t("Upload your own CSV or JSON to overwrite or fill missing data — matched by Address or Cadastral ID")}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-semibold text-violet-200 bg-violet-600/20 ring-1 ring-violet-500/60 hover:bg-violet-600/35 hover:text-white whitespace-nowrap transition cursor-pointer"
                >
                  <Upload className="w-3 h-3" /> {t("Drop / choose file")}
                  <input
                    type="file" accept=".csv,.json,text/csv,application/json"
                    style={{ display: "none" }}
                    onChange={e => { const f = e.target.files?.[0]; if (f) handleImportFile(f); e.currentTarget.value = ""; }}
                  />
                </label>
              </div>

              <div className="flex items-center justify-between pt-1">
                <button
                  onClick={() => setShowPaste(v => !v)}
                  className="text-[12px] font-medium text-violet-300 hover:text-violet-200 transition"
                >
                  {showPaste ? t("Hide manual paste") : t("Paste data manually")}
                </button>
                <ImportFormatGuide />
              </div>

              {showPaste && (
                <>
                  <div className="text-[11px] text-white/35">{t("Paste CSV / JSON (same columns as Export; rows matched by Address / Cadastral ID):")}</div>
                  <textarea
                    value={pasteText}
                    onChange={e => setPasteText(e.target.value)}
                    placeholder={'Address,Energy (kWh/m²),U-Wall\nHerkulesgatan 38,90,0.30\n\n— or —\n[{"address":"Herkulesgatan 38","energy_kwh_m2":90,"u_wall":0.30}]'}
                    rows={6}
                    className="w-full rounded-md bg-[#0d1117] border border-white/12 px-3 py-2 text-[12px] text-white/80 font-mono resize-y focus:outline-none focus:border-violet-500/60"
                  />
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      onClick={() => applyImportText(pasteText, t("pasted data"))}
                      disabled={!pasteText.trim()}
                      className="px-3 py-1.5 rounded-md text-[12px] font-semibold bg-violet-700 hover:bg-violet-600 text-white disabled:opacity-40 transition"
                    >{t("Apply pasted data")}</button>
                    <button onClick={() => setPasteText("")} className="px-3 py-1.5 rounded-md text-[12px] text-white/45 hover:bg-white/8 transition">{t("Clear")}</button>
                  </div>
                </>
              )}

              <div className="flex justify-end pt-1">
                <button
                  onClick={() => setAddOpen(false)}
                  className="px-3 py-1.5 rounded-md text-[12px] font-medium text-white/60 hover:bg-white/8 transition"
                >
                  {t("Done")}
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={selectAllRows}
                disabled={!rows || allRowsChecked}
                className="px-3 py-1.5 rounded-md border border-white/10 text-[12px] font-medium text-white/70 hover:bg-white/8 disabled:opacity-35 disabled:hover:bg-transparent transition"
                title={t("Select every building in the table")}
              >
                {t("Select all")}
              </button>
              <button
                onClick={clearSelection}
                disabled={selected.size === 0}
                className="px-3 py-1.5 rounded-md border border-white/10 text-[12px] font-medium text-white/70 hover:bg-white/8 disabled:opacity-35 disabled:hover:bg-transparent transition"
                title={t("Clear the current selection")}
              >
                {t("Clear")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Prominent loading state while the buildings list is being fetched */}
      {loading && !rows && (
        <div className="border-t border-white/10 flex flex-col items-center justify-center gap-3 py-12">
          <Loader2 className="w-9 h-9 text-purple-400 animate-spin" />
          <div className="text-sm font-semibold text-white/70">{t("Loading buildings…")}</div>
          <div className="text-xs text-white/35">{t("Fetching {n} buildings in the selected area", { n: bboxStats.count.toLocaleString() })}</div>
        </div>
      )}

      {/* Inline table */}
      {viewOpen && rows && (
        <div className="border-t border-white/10">
          {/* Row count */}
          <div className="flex items-center gap-2 px-4 pt-2 pb-1 text-[12px] text-white/40">
            <span className="text-white/45">{editing
              ? <>{t("Columns marked")} <span style={{ color: "#8B6EAD" }}>⚙</span> {t("are simulation inputs: after Save, Steps 3–4 simulate with your values. Year, certificate energy, energy class and era are for reference only.")}</>
              : t("↕ Tip: click a column header to sort — click again to flip high ↔ low.")}</span>
            {minorCount > 0 && (
              <label className="ml-auto flex items-center gap-1.5 cursor-pointer select-none text-white/55"
                     title={t("Outbuildings (garages, sheds, waste rooms, parking garages) and unclassified buildings under {m} m². They have no energy certificate, are not simulated, and are not carried to Steps 3–4 unless you tick them.", { m: MINOR_OTHER_MAX_M2 })}>
                <input type="checkbox" checked={showMinor} className="w-3 h-3 accent-violet-600"
                       onChange={(e) => { setShowMinor(e.target.checked); setPage(0); }} />
                {t("Show outbuildings ({n})", { n: minorCount })}
              </label>
            )}
            <span className={`${minorCount > 0 ? "ml-3" : "ml-auto"} text-gray-400`}>
              {t("Showing {a}–{b} of {n}", { a: orderedRows.length ? page * PAGE_SIZE + 1 : 0, b: Math.min((page + 1) * PAGE_SIZE, orderedRows.length), n: orderedRows.length })}
            </span>
          </div>
          <div className="overflow-x-auto">
            <OwnerSuggestions />
            <table className="w-full text-[12px] border-collapse">
              <thead>
                <tr className="bg-white/8">
                  {/* Select-all checkbox */}
                  <th className="px-2 py-1 border-b border-white/10 w-6">
                    <input
                      type="checkbox"
                      checked={pageAllChecked}
                      ref={(el: HTMLInputElement | null) => { if (el) el.indeterminate = pagePartial; }}
                      onChange={togglePageAll}
                      className="w-3 h-3 cursor-pointer accent-violet-600"
                      title={t("Select / deselect all on this page")}
                    />
                  </th>
                  {(editing ? BBOX_TABLE_COLS : BBOX_TABLE_COLS.filter((c) => !FOLDED_IN_COMPACT.has(c.key))).map(c => {
                    const active = tableSort?.key === c.key;
                    return (
                      <Fragment key={c.key}>
                      <th
                          onClick={() => toggleSort(c.key)}
                          title={editing
                            ? (MODEL_INPUT_COLS.has(c.key) ? t("Simulation input — an edit here changes the simulation in Steps 3–4") : t("Reference only — an edit here does not change the simulation"))
                            : t("Sort by this column (click again to flip high ↔ low)")}
                          className={`px-1.5 py-1 text-left font-semibold border-b border-white/10 cursor-pointer select-none transition-colors hover:bg-white/10 hover:text-white ${editing ? "whitespace-nowrap" : ""} ${active ? "text-white" : "text-white/60"}`}>
                        {c.key === "energy_kwh_m2" && isSweden
                          ? (editing ? t("Certificate energy (kWh/m²)") : <>{t("Certificate heating")}<span className="block text-[10.5px] font-normal text-white/40">kWh/m²</span></>)
                          : !editing && COMPACT_LABEL[c.key] ? t(COMPACT_LABEL[c.key]!) : t(c.label)}
                        {c.key === "energy_kwh_m2" && isSweden && <HeaderInfo text={t(editing ? SE_EPC_ENERGY_INFO : SE_EPC_HEAT_INFO)} />}
                        {editing && MODEL_INPUT_COLS.has(c.key) && <span className="ml-1 text-[11px]" style={{ color: "#8B6EAD" }} aria-label={t("Simulation input")}>⚙</span>}
                        <span className="ml-1 text-[11px]" style={{ opacity: active ? 1 : 0.55 }}>
                          {active ? (tableSort!.asc ? "▲" : "▼") : "↕"}
                        </span>
                      </th>
                      </Fragment>
                    );
                  })}
                  {(editing ? EPC_DATE_COLS : EPC_DATE_COLS.filter((c) => c.key === "expires")).map(col => (
                    <th
                      key={col.key}
                      className="px-2 py-1 text-left font-semibold border-b border-white/10 whitespace-nowrap text-white/60"
                      title={t(col.title)}
                    >
                      {editing ? t(col.label) : t("Certificate valid until")}
                    </th>
                  ))}
                  <th className="px-2 py-1 text-left font-semibold border-b border-white/10 whitespace-nowrap text-white/60" title={t("Current heating system, inferred from the Boverket EPC (energideklaration)")}>
                    {t("Current heating")}
                    {isSweden && <HeaderInfo text={t(SE_EPC_HEATING_INFO)} />}
                  </th>
                  {/* What no dataset records — entered here, used by Step 4's
                      recommendations and every simulation (BuildingHistoryPanel). */}
                  <th className="px-2 py-1 text-left font-semibold border-b border-white/10 whitespace-nowrap text-white/60"
                      title={t("Who owns the building — no dataset records it")}>{t("Owner")}</th>
                  <th className="px-2 py-1 text-left font-semibold border-b border-white/10 whitespace-nowrap text-white/60"
                      title={t("If you know the U-value after the renovation, add it too: the energy simulations in Steps 3 and 4 then use it instead of the value typical for the building's era (re-run the baseline if it has already run).")}>
                    {t("Past renovations")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {pagedRows.map(({ r, idx: globalIdx }) => {
                  const isSelected = selected.has(globalIdx);
                  return (
                    <tr
                      key={globalIdx}
                      onClick={() => toggleRow(globalIdx)}
                      className={`cursor-pointer border-b border-white/8 transition-colors ${
                        isSelected ? "bg-purple-900/30 hover:bg-purple-900/40" : "hover:bg-white/5"
                      }`}
                    >
                      <td className="px-2 py-1 text-center" onClick={e => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleRow(globalIdx)}
                          className="w-3 h-3 cursor-pointer accent-violet-600"
                        />
                      </td>
                      {(editing ? BBOX_TABLE_COLS : BBOX_TABLE_COLS.filter((c) => !FOLDED_IN_COMPACT.has(c.key))).map(c => {
                        const val     = r[c.key];
                        const present = val !== null && val !== undefined;
                        const isBoplats = (c.key as string).startsWith("boplats_");
                        // Estimates must never read as measured data: a TABULA archetype
                        // energy (no certificate) and, in Belgium, a Statbel-sampled year
                        // (and the era/U-values that follow from it) are marked "≈".
                        // An edited year is the user's own, not an estimate any more.
                        const yearEdited = r.user_edits && "year_built" in r.user_edits;
                        const yearFromNeighbour = r.year_source === "neighbour" && !yearEdited;
                        const yearEstimated = r.year_source === "statbel_prior" || yearFromNeighbour;
                        const estimateNote =
                          c.key === "energy_kwh_m2" && r.energy_source === "tabula_estimate"
                            ? t("No energy certificate for this building — typical value of its TABULA archetype (type × era), not a measurement.")
                          : c.key === "year_built" && yearFromNeighbour
                            ? t("No recorded construction year for this building — copied from the nearest home with one: {from}. An estimate; correct it in Edit Table if you know the year.", { from: r.year_from ?? "—" })
                          : c.key === "year_built" && yearEstimated
                            ? t("No recorded construction year — drawn from Statbel's construction-period mix for this commune and building type. Indicative only.")
                          : (c.key === "tabula_period" || c.key === "u_wall" || c.key === "u_window" || c.key === "u_roof") && yearFromNeighbour
                            ? t("Follows from a construction year copied from a neighbouring home ({from}), not recorded for this building.", { from: r.year_from ?? "—" })
                          : (c.key === "tabula_period" || c.key === "u_wall" || c.key === "u_window" || c.key === "u_roof") && yearEstimated
                            ? t("TABULA archetype value for an ESTIMATED construction era (the year is sampled from Statbel), not measured for this building.")
                          : null;
                        const estimated = present && !!estimateNote;
                        // Sweden, outside Edit Table: the certificate column shows declared
                        // SPACE HEATING (the row's own energy_kwh_m2 is the total).
                        const certHeatCol = c.key === "energy_kwh_m2" && isSweden && !editing;
                        const ch = certHeatCol ? certHeatOf(r) : null;
                        const mm = certHeatCol && ch ? areaMismatch(r) : null;
                        const certHeatNote = certHeatCol
                          ? [mm ? mismatchNote(mm, r) : null,
                             ch?.hp ? t("Heat-pump electricity, not heat: the heat delivered is roughly 2–4 times this.") : null,
                             present ? t("Total declared energy use (heating, hot water, building electricity): {v} kWh/m².", { v: String(val) }) : null,
                             !ch && present ? t("This declaration does not split heating out (declarations before 2019).") : null,
                            ].filter(Boolean).join("\n") || null
                          : null;
                        // U-values after the renovations recorded under "Past renovations":
                        // the user's own U (violet), or one estimated from the year (amber ≈).
                        // Derived, never stored on the row - deleting the record brings the
                        // data's value back.
                        const uParts = [["u_wall", "Walls"], ["u_window", "Windows"], ["u_roof", "Roof"]] as const;
                        // (Edit Table edits the data's own value, so it shows that one.)
                        const renov = c.key === "u_wall" && !editing
                          ? uParts.map(([k, comp]) => ({ k, comp, r: renovatedU(buildingHistory[historyKeys[globalIdx] ?? ""], comp, r.building_use) }))
                          : [];
                        const renovHit = renov.filter((x) => x.r);
                        const renovEstimated = renovHit.some((x) => x.r!.source === "estimated");
                        const renovNote = renovHit.length
                          ? renovHit.map((x) => x.r!.source === "recorded"
                              ? t("{part}: U {u} recorded for the {year} renovation.", { part: t(x.comp), u: x.r!.u, year: x.r!.year })
                              : t("{part}: ≈ U {u}, estimated from the {year} renovation — {basis}. Add the U-value to the renovation if you know it.", { part: t(x.comp), u: x.r!.u, year: x.r!.year, basis: x.r!.basis ?? "" })).join("\n")
                            + "\n" + t("Remove the renovation to go back to the data's value.")
                          : null;
                        const cell = isSelected
                          // Ticked rows drop the cell tints, but a renovated U keeps its
                          // text colour - most rows are ticked when the table loads.
                          ? (renovHit.length ? (renovEstimated ? "text-amber-300 font-semibold" : "text-violet-200 font-semibold") : "")
                          : renovHit.length
                            ? renovEstimated ? "bg-amber-900/20 text-amber-300" : "bg-violet-900/25 text-violet-200"
                          : certHeatCol
                            ? ch ? (mm ? "bg-white/[0.04] text-white/40 line-through decoration-white/30" : ch.hp ? "bg-amber-900/20 text-amber-300" : "bg-emerald-900/15 text-white/70") : "bg-red-900/15 text-white/25"
                          : present
                            ? isBoplats || estimated ? "bg-amber-900/20 text-amber-300" : "bg-emerald-900/15 text-white/70"
                            : "bg-red-900/15 text-white/25";
                        // Use codes are the shared (Swedish-schema) keys — show English
                        // labels outside Sweden, where the Swedish words mean nothing.
                        const nonSE = useWizardStore.getState().project.country !== "Sweden";
                        const fmtV = (v: unknown) => (v === null || v === undefined ? "—" : String(v));
                        const display = certHeatCol
                          ? (ch ? `${mm ? "≠ " : ""}${ch.v}${ch.hp ? " el" : ""}` : "—")
                          : c.key === "address"
                          ? (isCadastralId(val as string, r.cadastral_id) ? "—" : formatAddress(entranceLabel(val as string, r.all_addresses)))
                          : c.key === "building_use" && !editing && present
                            ? t(buildingUseShort(val as string))
                          : c.key === "building_use" && nonSE && present
                            ? buildingUseLabel(val as string)
                          // compact view: folded columns
                          : c.key === "height_m" && !editing
                            ? `${fmtV(r.height_m)}${r.floors != null ? ` · ${r.floors} ${t("fl.")}` : ""}`
                          : c.key === "u_wall" && !editing
                            ? (() => {
                                const v = (k: "u_wall" | "u_window" | "u_roof") => {
                                  const hit = renov.find((x) => x.k === k)?.r;
                                  return hit ? `${hit.source === "estimated" ? "≈" : ""}${hit.u}` : fmtV(r[k]);
                                };
                                if (!renovHit.length && r.u_wall == null && r.u_window == null && r.u_roof == null) return "—";
                                return `${estimated && !renovHit.length ? "≈ " : ""}${v("u_wall")} · ${v("u_window")} · ${v("u_roof")}`;
                              })()
                          : present ? `${estimated ? "≈ " : ""}${String(val)}` : "—";
                        return (
                          <Fragment key={c.key}>
                          <td title={renovNote ?? certHeatNote ?? (estimated ? estimateNote! : c.key === "building_use" && present && !editing ? buildingUseLabel(val as string) : undefined)}
                              className={`px-1.5 py-1 ${editing ? "" : cell} whitespace-nowrap`}
                              onClick={editing ? (e => e.stopPropagation()) : undefined}>
                            {editing ? (
                              <input
                                value={present ? String(val) : ""}
                                onChange={e => updateCell(globalIdx, c.key, e.target.value)}
                                className="w-full min-w-[64px] bg-[#0d1117] border border-white/12 rounded px-1.5 py-0.5 text-[12px] text-white/85 focus:outline-none focus:border-violet-500/60"
                              />
                            ) : display}
                          </td>
                          </Fragment>
                        );
                      })}
                      {(editing ? EPC_DATE_COLS : EPC_DATE_COLS.filter((c) => c.key === "expires")).map(col => {
                        // Looked up by address text, and an outbuilding shares its street
                        // address with the house, so it would show the house's certificate.
                        // Outbuildings never have one of their own.
                        const e = r.address && r.building_use !== "komplement" ? heating[r.address] : null;
                        const val = col.key === "issued" ? e?.issued : e?.expires;
                        // Expiry status: expired / within 12 months / valid.
                        const today = new Date().toISOString().slice(0, 10);
                        const soon = new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10);
                        const exp = e?.expires ?? null;
                        const status = !exp ? null : exp < today ? "expired" : exp <= soon ? "soon" : "valid";
                        const tone = !val ? "bg-white/[0.02] text-white/25"
                          : col.key === "expires" && status === "expired" ? "bg-red-900/20 text-red-300"
                          : col.key === "expires" && status === "soon" ? "bg-amber-900/20 text-amber-300"
                          : "bg-emerald-900/15 text-white/70";
                        return (
                          <td
                            key={col.key}
                            className={`px-1.5 py-1 whitespace-nowrap ${isSelected ? "" : tone}`}
                            title={[
                              col.key === "expires" && status === "expired" ? t("This certificate has expired — its energy figure may be out of date.")
                                : col.key === "expires" && status === "soon" ? t("Expires within 12 months.") : t(col.title),
                              !editing && e?.issued ? `${t("EPC issued")}: ${e.issued}` : "",
                            ].filter(Boolean).join(" · ")}
                            onClick={editing ? (ev => ev.stopPropagation()) : undefined}
                          >
                            {val ?? "—"}{col.key === "expires" && status === "expired" ? ` · ${t("expired")}` : ""}
                          </td>
                        );
                      })}
                      {(() => {
                        const h = r.address && r.building_use !== "komplement" ? heating[r.address] : null;   // see above
                        const sys = h?.system ?? null;
                        return (
                          <td className={`px-1.5 py-1 whitespace-nowrap ${isSelected ? "" : sys ? "bg-sky-900/15 text-sky-300" : "bg-white/[0.02] text-white/25"}`}
                              onClick={editing ? (e => e.stopPropagation()) : undefined}>
                            {sys ?? "—"}
                          </td>
                        );
                      })()}
                      {(() => {
                        const addr = r.address && !isCadastralId(r.address, r.cadastral_id) ? formatAddress(entranceLabel(r.address, r.all_addresses)) : null;
                        const hb = { key: historyKeys[globalIdx] ?? `bldg-${globalIdx}`, label: addr || t("Building {n}", { n: globalIdx + 1 }), yearBuilt: r.year_built, useCat: r.building_use,
                          ...(isSweden ? { lat: r.lat, lon: r.lon, address: r.address, cityId: seCityId(projectCity) } : {}) };
                        return (<>
                          {/* Typing here must not toggle the row's selection. */}
                          <td className="px-2 py-1" onClick={e => e.stopPropagation()}>
                            <OwnerCell b={hb} owner={buildingHistory[hb.key]?.owner} width={editing ? 150 : 104} />
                          </td>
                          <td className="px-2 py-1" onClick={e => e.stopPropagation()}>
                            <RenovationsCell b={hb} renovations={buildingHistory[hb.key]?.renovations ?? []} />
                          </td>
                        </>);
                      })()}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2 py-2 border-t border-white/8 text-[12px]">
              <button
                onClick={() => setPage(p => Math.max(0, p - 1))}
                disabled={page === 0}
                className="px-2 py-0.5 rounded border border-white/15 text-white/50 disabled:opacity-30 hover:bg-white/8"
              >← {t("Prev")}</button>
              <span className="text-white/35">{t("Page {p} / {n}", { p: page + 1, n: totalPages })}</span>
              <button
                onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                disabled={page === totalPages - 1}
                className="px-2 py-0.5 rounded border border-white/15 text-white/50 disabled:opacity-30 hover:bg-white/8"
              >{t("Next")} →</button>
            </div>
          )}
          {/* Selection actions — shown after table rows. */}
          {selected.size > 0 && (
            <div className="flex items-center justify-end gap-3 px-4 py-2 border-t border-white/10 text-[12px]">
              <span className="text-white/40">{t("{n} selected", { n: selected.size })}</span>
              <button
                onClick={clearSelection}
                className="text-gray-400 hover:text-red-500 transition"
                title={t("Clear selection")}
              >
                ✕ {t("Clear")}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Compare panel ── */}
      {compareOpen && selectedRows.length > 0 && (
        <div className="border-t-2 border-violet-700/50 bg-[#0d1117]">
          {/* Panel header */}
          <div className="flex items-center justify-between px-4 py-2.5 bg-purple-900/20 border-b border-purple-700/30">
            <span className="text-xs font-semibold text-purple-300">
              {t("Comparing {n} buildings — ranked best to worst", { n: selectedRows.length })}
            </span>
            <div className="flex items-center gap-3">
              <button
                onClick={saveSelectedCsv}
                className="flex items-center gap-1.5 text-[12px] font-medium text-purple-400 hover:text-purple-300"
                title={t("Download selected buildings as CSV")}
              >
                <Download className="w-3 h-3" /> {t("Export")}
              </button>
              <button
                onClick={() => setCompareOpen(false)}
                className="text-gray-400 hover:text-gray-600 text-sm leading-none"
              >✕</button>
            </div>
          </div>

          {/* Sort-by category pills */}
          <div className="flex flex-wrap items-center gap-1.5 px-4 py-2.5 border-b border-purple-700/20 bg-purple-900/10">
            <span className="text-[11px] text-white/40 mr-1">{t("Sort by:")}</span>
            {COMPARE_COLS.map(c => (
              <button
                key={c.key}
                onClick={() => setSortCol(c.key)}
                title={t(c.betterLabel)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                  sortCol === c.key
                    ? "bg-violet-600 text-white border-violet-600 shadow-sm"
                    : "bg-white/5 text-white/50 border-white/15 hover:border-purple-500 hover:text-purple-300"
                }`}
              >
                {t(c.label)}
              </button>
            ))}
            <span className="ml-1 text-[11px] text-gray-400 italic">({t(cfg.betterLabel)})</span>
          </div>

          {/* Ranked table */}
          <div className="overflow-x-auto px-4 py-3">
            <table className="w-full text-[12px] border-collapse rounded-lg overflow-hidden border border-purple-700/30">
              <thead>
                <tr className="bg-purple-900/30">
                  <th className="px-2 py-1.5 text-left font-semibold text-purple-300 border-b border-purple-700/30 whitespace-nowrap">{t("Address")}</th>
                  {COMPARE_COLS.map(c => (
                    <th
                      key={c.key}
                      onClick={() => setSortCol(c.key)}
                      title={t(c.betterLabel)}
                      className={`px-2 py-1.5 text-left font-semibold border-b border-purple-700/30 whitespace-nowrap cursor-pointer select-none transition ${
                        sortCol === c.key
                          ? "text-purple-300 bg-purple-900/40"
                          : "text-purple-400/70 hover:text-purple-300 hover:bg-purple-900/20"
                      }`}
                    >
                      <div className="leading-tight">{t(c.label)}{sortCol === c.key ? " ▲" : ""}</div>
                      {c.unit && <div className="text-[8px] font-normal text-gray-400">{c.unit}</div>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rankedRows.map(({ i, r }, rank) => {
                  const rowBg  = rankBgColor(rank, rankedRows.length);
                  return (
                    <tr key={i} className={`border-b border-white/6 ${rowBg}`}>
                      {(() => {
                        const cad = isCadastralId(r.address, r.cadastral_id);
                        const label = cad ? "—" : formatAddress(entranceLabel(r.address, r.all_addresses));
                        return (
                          <td className="px-2 py-1.5 font-medium whitespace-nowrap max-w-[220px] text-white/75" title={cad ? (r.cadastral_id ?? "—") : label}>
                            <span className="mr-1.5 text-xs text-white/30">{rank + 1}</span>
                            <span className="truncate">{label}</span>
                          </td>
                        );
                      })()}
                      {COMPARE_COLS.map(c => {
                        const val      = r[c.key];
                        const present  = val !== null && val !== undefined;
                        const isActive = c.key === sortCol;
                        return (
                          <td
                            key={c.key}
                            className={`px-2 py-1.5 whitespace-nowrap ${isActive ? "font-semibold text-white/90" : "text-white/65"} ${!present ? "text-white/25" : ""}`}
                          >
                            {present ? String(val) : "—"}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

        </div>
      )}
    </div>
  );
}

/* ─────────────────────────────────────────────
   Building data summary banner
───────────────────────────────────────────── */
// Fields critical for each project type (maps to BuildingLookup keys)
const BUILDING_CRITICAL: Record<string, Set<keyof BuildingLookup>> = {
  "Renovation Planning":       new Set(["year","eclass","tabula_u_wall","tabula_u_win","use_cat","floors"]),
  "Energy Community Planning": new Set(["footprint_m2","floors","height","use_cat","eclass","energy"]),
  "Renewable Energy Planning": new Set(["footprint_m2","floors","height","use_cat"]),
};

function FieldChip({
  label, value, critical,
}: { label: string; value: string | number | null | undefined; critical: boolean }) {
  const t = useT();
  const hasVal = value !== null && value !== undefined;
  const base = "flex flex-col px-2.5 py-2 rounded-lg border text-[12px]";
  const colors = hasVal
    ? critical ? "bg-purple-900/30 border-purple-700/50 text-purple-300"
               : "bg-emerald-900/30 border-emerald-700/50 text-emerald-300"
    : critical ? "bg-red-900/30 border-red-700/50 text-red-400"
               : "bg-white/5 border-white/10 text-white/30";
  return (
    <div className={`${base} ${colors}`}>
      <span className="font-semibold leading-tight">{hasVal ? String(value) : "—"}</span>
      <span className="text-[11px] opacity-70 mt-0.5">{t(label)}{critical && " ★"}</span>
    </div>
  );
}

function BuildingDataBanner({
  building,
  projectType,
}: {
  building: BuildingLookup;
  projectType: string | null;
}) {
  const t = useT();
  const setProject      = useWizardStore(s => s.setProject);
  const storeBuildings  = useWizardStore(s => s.project.lookedUpBuildings);
  const [editing, setEditing] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [importMsg, setImportMsg] = useState<string | null>(null);
  // Current heating system for this building (inferred from the Boverket EPC).
  const [heating, setHeating] = useState<EpcInfo | null>(null);

  const critical = projectType ? (BUILDING_CRITICAL[projectType] ?? new Set<keyof BuildingLookup>()) : new Set<keyof BuildingLookup>();
  const isUK = building.country === "gb";
  const isBE = building.country === "be";
  const projectCity = useWizardStore(s => s.project.city);
  // The UK viewer takes ?city=<id>&bbox=n,s,e,w (no lat/lon), so frame ~60 m around the building.
  const d = 0.0006;
  const viewerUrl = isUK
    ? `/uk_3d.html?city=${ukViewerCityId(projectCity)}&bbox=${[building.lat + d, building.lat - d, building.lon + d, building.lon - d].join(",")}`
    : isBE
    ? `/be_3d.html?city=${beViewerCityId(projectCity)}&bbox=${[building.lat + d, building.lat - d, building.lon + d, building.lon - d].join(",")}`
    : `/gothenburg_3d.html?city=${seCityId(projectCity)}&lat=${building.lat}&lon=${building.lon}&zoom=17`;

  const fields: { key: keyof BuildingLookup; label: string }[] = [
    { key: "use_cat",       label: "Use" },
    { key: "year",          label: "Year built" },
    { key: "floors",        label: "Floors" },
    { key: "height",        label: "Height (m)" },
    { key: "footprint_m2",  label: "Footprint (m²)" },
    { key: "eclass",        label: isUK && !building.has_epc && building.eclass ? "Energy class (est.)" : isBE ? "Energy class (no open EPC register)" : "Energy class" },
    { key: "energy",        label: (isUK || isBE) && building.energy_source === "tabula_estimate" ? "Energy (kWh/m², TABULA est.)" : "Energy (kWh/m²)" },
    { key: "tabula_u_wall", label: "U-wall (W/m²K)" },
    { key: "tabula_u_win",  label: "U-win (W/m²K)" },
    ...(isUK ? [
      { key: "sap" as const,            label: "SAP rating" },
      { key: "area_atemp" as const,     label: "Floor area (m², EPC)" },
      { key: "property_type" as const,  label: "Dwelling type" },
      { key: "tabula_u_roof" as const,  label: "U-roof (W/m²K)" },
      { key: "tabula_u_floor" as const, label: "U-floor (W/m²K)" },
    ] : []),
    ...(isBE ? [
      { key: "tabula_u_roof" as const,  label: "U-roof (W/m²K)" },
      { key: "tabula_u_floor" as const, label: "U-floor (W/m²K)" },
    ] : []),
  ];
  // Numeric fields get coerced back to numbers on edit; the rest stay strings.
  const NUMERIC = new Set<string>(["year", "floors", "height", "footprint_m2", "energy", "tabula_u_wall", "tabula_u_win", "sap", "area_atemp", "tabula_u_roof", "tabula_u_floor"]);

  const missingCritical = fields.filter(
    f => critical.has(f.key) && (building[f.key] === null || building[f.key] === undefined)
      // Belgium publishes no per-building EPCs, so there is nothing to fill in.
      && !(isBE && f.key === "eclass")
  );

  // Look up the current heating system for this address (skip cadastral-only IDs).
  // UK lookups already carry it from the building's EPC certificates.
  useEffect(() => {
    if (isUK) { setHeating(building.heating_system ? { system: building.heating_system } : null); return; }
    if (isBE) { setHeating(null); return; }
    const addr = building.address;
    // An outbuilding shares the house's address but never has its own certificate.
    if (!addr || isCadastralId(addr) || building.use_cat === "komplement") { setHeating(null); return; }
    let alive = true;
    api.epcHeating([addr], seCityId(useWizardStore.getState().project.city))
      .then(res => { if (alive) setHeating(res.results?.[addr] ?? null); })
      .catch(() => { if (alive) setHeating(null); });
    return () => { alive = false; };
  }, [building.address, building.heating_system, isUK, isBE]);

  // Write an edited field back into the store so Steps 3-4 (which read
  // lookedUpBuilding / lookedUpBuildings) pick up the override.
  const updateField = (key: keyof BuildingLookup, raw: string) => {
    let val: string | number | null = raw;
    if (raw.trim() === "") val = null;
    else if (NUMERIC.has(String(key))) { const n = Number(raw); if (Number.isFinite(n)) val = n; }
    const nextSingle = { ...building, [key]: val } as BuildingLookup;
    const list = (storeBuildings ?? []).slice();
    if (list.length) list[0] = { ...list[0], [key]: val };
    setProject({ lookedUpBuilding: nextSingle, lookedUpBuildings: list });
  };

  // Import the user's own data (CSV / JSON, file or pasted) onto THIS building.
  // Excel: save the sheet as .csv first. Columns map by the field labels above.
  const applySingleImport = (text: string, sourceName: string) => {
    try {
      const trimmed = text.trim();
      if (!trimmed) { setImportMsg(t("Nothing to apply — paste CSV/JSON or choose a file.")); return; }
      let records: Record<string, unknown>[];
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const j = JSON.parse(text);
        records = Array.isArray(j) ? (j as Record<string, unknown>[]) : (j && typeof j === "object" ? [j as Record<string, unknown>] : []);
      } else {
        records = parseCSV(text);
      }
      if (!records.length) { setImportMsg(t("No rows found.")); return; }
      // One building: prefer a row whose Address matches, else take the first row.
      const bKey = _normKey(String(building.address ?? ""));
      const pick = records.find(r => {
        const ra = _normKey(String((r as Record<string, unknown>).address ?? (r as Record<string, unknown>).Address ?? ""));
        return ra && ra === bKey;
      }) ?? records[0];
      const patch: Record<string, unknown> = {};
      let changed = 0;
      for (const [col, v] of Object.entries(pick)) {
        const field = SINGLE_IMPORT_MAP[_normKey(col)];
        if (!field || field === "address") continue;
        if (v === null || v === undefined || v === "") continue;
        let val: unknown = v;
        if (SINGLE_NUMERIC.has(field)) { const n = Number(v); if (Number.isFinite(n)) val = n; }
        patch[field] = val; changed++;
      }
      if (!changed) { setImportMsg(t("No usable columns — headers should match the field labels above (Year, Energy (kWh/m²), U-wall, Floors, …).")); return; }
      const nextSingle = { ...building, ...patch } as BuildingLookup;
      const list = (storeBuildings ?? []).slice();
      if (list.length) list[0] = { ...list[0], ...patch };
      setProject({ lookedUpBuilding: nextSingle, lookedUpBuildings: list });
      setImportMsg(`✓ ${sourceName}: ${t(changed === 1 ? "applied {n} value to this building." : "applied {n} values to this building.", { n: changed })}`);
    } catch (e) {
      setImportMsg(t("Import failed") + ": " + (e as Error).message);
    }
  };
  const handleSingleFile = async (file: File) => {
    setImportMsg(t("Reading…"));
    try { applySingleImport(await readTextFile(file),`"${file.name}"`); }
    catch (e) { setImportMsg(t("Import failed") + ": " + (e as Error).message); }
  };

  return (
    <div className="rounded-xl border border-purple-700/40 bg-[#0d1117] overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-purple-900/25 border-b border-purple-700/30">
        <div className="flex items-center gap-2">
          <span className="text-base">🏗️</span>
          <span className="text-xs font-semibold text-purple-300">{t("Data Available")}</span>
          <span className="px-1.5 py-0.5 rounded-full bg-purple-900/50 text-purple-300 text-[11px] font-semibold border border-purple-600/50">{isUK ? "OSM + EUBUCCO" : isBE ? "UrbIS 3D + TABULA BE" : "EUBUCCO"}</span>
          {building.has_epc && (
            <span title={isUK && building.epc_latest_date ? t("EPC register - newest certificate {d}", { d: building.epc_latest_date }) : undefined}
              className="px-1.5 py-0.5 rounded-full bg-emerald-900/40 text-emerald-400 text-[11px] font-semibold border border-emerald-700/50">EPC</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {building.address && !isCadastralId(building.address) && <span className="text-[11px] text-purple-400/70 truncate max-w-[160px]">{formatAddress(building.address)}</span>}
          <button
            onClick={() => setEditing(e => !e)}
            title={t("Add or correct this building's data — overrides feed Steps 3-4 (stored for this session only, never written back to the source data).")}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-[12px] font-semibold whitespace-nowrap transition ring-1 ${editing
              ? "bg-violet-600/30 text-violet-200 ring-violet-500/60"
              : "bg-white/5 text-white/70 ring-white/15 hover:bg-white/10 hover:text-white"}`}>
            <Plus className="w-3.5 h-3.5" /> {editing ? t("Done") : t("Add / Edit")}
          </button>
        </div>
      </div>

      {editing && (
        <div className="mx-3 mt-3 -mb-1 space-y-2.5">
          <div className="rounded-lg bg-violet-900/20 border border-violet-700/30 px-3 py-2 text-[11.5px] text-violet-200/80">
            {t("Editing overrides for")} <b className="text-violet-100">{t("this session only")}</b> {t("— they feed the simulation and prioritisation in Steps 3-4 and are never written back to the source datasets. Edit the fields below, or import your own file. Leave a field blank to clear it.")}
          </div>
          {/* Import the user's own data onto this one building */}
          <div className="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <label
                title={t("Upload a CSV or JSON file to fill in this building's data. Excel: save the sheet as .csv first.")}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold text-violet-200 bg-violet-600/20 ring-1 ring-violet-500/60 hover:bg-violet-600/35 hover:text-white whitespace-nowrap transition cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" /> {t("Import CSV / JSON file")}
                <input
                  type="file" accept=".csv,.json,text/csv,application/json"
                  style={{ display: "none" }}
                  onChange={e => { const f = e.target.files?.[0]; if (f) handleSingleFile(f); e.currentTarget.value = ""; }}
                />
              </label>
              <span className="text-[11px] text-white/35">{t("Excel? Save it as")} <b className="text-white/55">.csv</b> {t("first.")}</span>
            </div>
            <div className="text-[11px] text-white/35 mt-2">{t("Or paste CSV / JSON — column headers should match the field labels below (Year, Energy (kWh/m²), U-wall, Floors, …):")}</div>
            <textarea
              value={pasteText}
              onChange={e => setPasteText(e.target.value)}
              placeholder={'address,Year,Energy (kWh/m²),U-wall\nStorgatan 1,1965,142,0.45\n\n— or JSON —\n{ "year": 1965, "energy": 142, "tabula_u_wall": 0.45 }'}
              rows={4}
              className="w-full mt-1.5 bg-[#0d1117] border border-white/12 rounded-md px-2.5 py-2 text-[12px] text-white/85 font-mono placeholder:text-white/25 focus:outline-none focus:border-violet-500/60"
            />
            <div className="flex items-center gap-3 mt-2">
              <button
                onClick={() => applySingleImport(pasteText, t("pasted data"))}
                disabled={!pasteText.trim()}
                className="px-3 py-1 rounded-md text-[12px] font-semibold bg-violet-600/25 text-violet-200 ring-1 ring-violet-500/60 hover:bg-violet-600/40 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition"
              >{t("Apply pasted data")}</button>
              {importMsg && <span className="text-[11.5px]" style={{ color: importMsg.startsWith("✓") ? "#2FB477" : importMsg.startsWith("⚠") || importMsg.startsWith(t("Import failed")) ? "#E2483B" : "rgba(255,255,255,0.5)" }}>{importMsg}</span>}
            </div>
            <ImportFormatGuide />
          </div>
        </div>
      )}

      {/* Before any of this building's numbers: whether the model fits it at all */}
      {building.model_scope && (
        <div className="px-3 pt-3">
          <ModelScopeNotice scope={building.model_scope} />
        </div>
      )}

      {/* Fields grid — read-only chips, or editable inputs when Add / Edit is on */}
      <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 p-3">
        {fields.map(f => (
          editing ? (
            <EditableChip
              key={String(f.key)}
              label={f.label}
              value={building[f.key] as string | number | null}
              critical={critical.has(f.key)}
              onChange={v => updateField(f.key, v)}
            />
          ) : (
            <FieldChip
              key={String(f.key)}
              label={f.label}
              value={f.key === "use_cat" && (isUK || isBE) && building.use_cat
                ? buildingUseLabel(building.use_cat)
                : building[f.key] as string | number | null}
              critical={critical.has(f.key)}
            />
          )
        ))}
        {/* Current heating system — inferred from the EPC, read-only */}
        <div className={`flex flex-col px-2.5 py-2 rounded-lg border text-[12px] ${heating ? "bg-sky-900/25 border-sky-700/50 text-sky-300" : "bg-white/5 border-white/10 text-white/30"}`}>
          <span className="font-semibold leading-tight">{heating?.system ?? "—"}</span>
          <span className="text-[11px] opacity-70 mt-0.5">{t("Current heating")}</span>
        </div>
      </div>

      {/* UK: which area is simulated, and how old the certificates are */}
      {isUK && building.heated_area_m2 != null && (
        <div className="mx-3 mb-2 rounded-lg border border-sky-700/30 bg-sky-900/10 px-3 py-2 text-[12px] text-white/70 space-y-1">
          <div title={t("Footprint = OSM outline (may cover a semi pair or terrace row). Heated area = the floor area the energy model simulates, from the homes' EPC total floor areas.")}>
            <b className="text-sky-300">{t("Areas:")}</b>{" "}
            {t("footprint {a} m² (OSM outline)", { a: Math.round(building.footprint_m2 ?? 0).toLocaleString("en-GB") })}
            {building.gross_floor_area_m2 != null && <> · {t("gross {a} m² (footprint × floors)", { a: Math.round(building.gross_floor_area_m2).toLocaleString("en-GB") })}</>}
            {" · "}<b className="text-white/85">{t("heated {a} m²", { a: Math.round(building.heated_area_m2).toLocaleString("en-GB") })}</b>
            {" "}({t(HEATED_AREA_SOURCE_LABEL[building.heated_area_source ?? ""] ?? "source unknown")})
            {building.dwellings_est ? <> · {building.dwellings_est === 1 ? t("{n} home", { n: building.dwellings_est }) : t("{n} homes", { n: building.dwellings_est })}</> : null}
          </div>
          {(building.epc_median_year != null || building.boiler_efficiency_epc != null) && (
            <div>
              {building.epc_median_year != null && <>{t("Certificates from {y}", { y: building.epc_median_year })}
                {building.epc_stale && <span className="text-amber-300"> {t("— older than 2016, fabric and heating may predate later upgrades")}</span>}</>}
              {building.boiler_efficiency_epc != null && <>{building.epc_median_year != null ? " · " : ""}{t("gas boiler efficiency {p}% (from the EPC heating rating, approximate)", { p: Math.round(building.boiler_efficiency_epc * 100) })}</>}
            </div>
          )}
        </div>
      )}

      {/* Wallonia: EPB certificates of similar dwellings - the open data has no
          address, so this is a municipality reference, not this building's certificate */}
      {isBE && building.peb_ref_n != null && (
        <div className="mx-3 mb-2 rounded-lg border border-emerald-700/30 bg-emerald-900/10 px-3 py-2 text-[12px] text-white/70 space-y-1"
          title={t("Open Data Wallonie-Bruxelles EPB certificates (CC BY 4.0). E_spec is the certificate's primary energy per heated m² per year — a calculated rating, not metered use.")}>
          <div>
            <b className="text-emerald-300">{t("EPB certificates of similar homes in {scope}:", { scope: building.peb_ref_scope ?? "" })}</b>{" "}
            {t("median E_spec")} <b className="text-white/85">{building.peb_ref_e_spec_median} kWh/m²·yr</b>
            {" "}({t("middle half {a}–{b}, most common label {l},", { a: building.peb_ref_e_spec_p25 ?? "", b: building.peb_ref_e_spec_p75 ?? "", l: building.peb_ref_label_mode ?? "" })}
            {" "}{t("{n} certificates", { n: building.peb_ref_n.toLocaleString("en-GB") })}, {PEB_GROUP_LABEL[building.peb_ref_group ?? ""] ? t(PEB_GROUP_LABEL[building.peb_ref_group ?? ""]!) : building.peb_ref_group})
          </div>
          {building.peb_period_e_spec_median != null && (
            <div>
              {t("Same construction period: median {m} ({n} certificates)", { m: building.peb_period_e_spec_median, n: building.peb_period_n?.toLocaleString("en-GB") ?? "" })}
              {building.year_source !== "osm" && <span className="text-amber-300"> {t("— this building's period is estimated from Statbel, so indicative only")}</span>}
            </div>
          )}
          <div className="text-white/45">{t("Not this building's own certificate: the open register has no addresses. Primary energy, so higher than the delivered heat the model reports.")}</div>
        </div>
      )}

      {/* UK: measured consumption and non-domestic certificates, read-only */}
      {isUK && (building.desnz_gas_median_kwh != null || building.desnz_electricity_median_kwh != null || building.dec_band || building.nd_epc_band) && (
        <div className="mx-3 mb-3 rounded-lg border border-emerald-700/30 bg-emerald-900/10 px-3 py-2 text-[12px] text-white/70 space-y-1">
          {(building.desnz_gas_median_kwh != null || building.desnz_electricity_median_kwh != null) && (
            <div title={t("DESNZ postcode-level domestic gas and electricity statistics (OGL v3.0). Median metered annual use per meter in this postcode — a neighbourhood figure, not this building's own meter.")}>
              <b className="text-emerald-300">{t("Metered use, postcode {pc} ({y}):", { pc: building.desnz_postcode ?? "", y: building.desnz_year ?? "" })}</b>{" "}
              {building.desnz_gas_median_kwh != null && <>{t("gas {v} kWh/yr per meter ({n} meters)", { v: Math.round(building.desnz_gas_median_kwh).toLocaleString("en-GB"), n: building.desnz_gas_meters ?? "" })}</>}
              {building.desnz_gas_median_kwh != null && building.desnz_electricity_median_kwh != null && " · "}
              {building.desnz_electricity_median_kwh != null && <>{t("electricity {v} kWh/yr per meter ({n} meters)", { v: Math.round(building.desnz_electricity_median_kwh).toLocaleString("en-GB"), n: building.desnz_electricity_meters ?? "" })}</>}
              <span className="text-white/40"> {t("— DESNZ median, not this building's own meter")}</span>
            </div>
          )}
          {building.dec_band && (
            <div>
              <b className="text-emerald-300">{t("Display Energy Certificate:")}</b> {t("band {b}", { b: building.dec_band })}
              {building.dec_name ? ` · ${building.dec_name}` : ""}
              {building.dec_property_type ? ` · ${building.dec_property_type}` : ""}
              {building.dec_metered_kwh && Object.keys(building.dec_metered_kwh).length > 0 && (
                <> · {t("metered")} {Object.entries(building.dec_metered_kwh).map(([f, v]) => `${f.replace(/_/g, " ")} ${Math.round(v).toLocaleString("en-GB")} kWh`).join(", ")}
                  {building.dec_period?.[0] ? ` (${t("{a} to {b}", { a: building.dec_period[0], b: building.dec_period[1] ?? "" })})` : ""}</>
              )}
            </div>
          )}
          {building.nd_epc_band && (
            <div>
              <b className="text-emerald-300">{t("Non-domestic EPC:")}</b> {t("band {b}", { b: building.nd_epc_band })}
              {building.nd_property_type ? ` · ${building.nd_property_type}` : ""}
              {building.nd_floor_area_m2 ? ` · ${Math.round(building.nd_floor_area_m2).toLocaleString("en-GB")} m²` : ""}
              {building.nd_energy_kwh_m2_yr ? ` · ${t("modelled {v} kWh/m²/yr", { v: Math.round(building.nd_energy_kwh_m2_yr) })}` : ""}
            </div>
          )}
        </div>
      )}

      {/* Missing critical data warning */}
      {missingCritical.length > 0 && !editing && (
        <div className="mx-3 mb-3 flex items-start gap-2 rounded-lg bg-red-900/30 border border-red-700/40 px-3 py-2 text-xs text-red-400">
          <span className="text-sm mt-0.5">⚠️</span>
          <span>
            <span className="font-semibold">{t("Missing critical data for {p}:", { p: t(projectType ?? "") })}</span>{" "}
            {missingCritical.map(f => t(f.label)).join(", ")}.
            {" "}{t("Click")} <b>{t("Add / Edit")}</b> {t("above to fill these in, or check the starred (★) rows below for fallback options.")}
          </span>
        </div>
      )}

      {/* 3D Inspector link */}
      <div className="px-3 pb-3">
        <a href={withBase(viewerUrl)} target="_blank" rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-[12px] font-medium text-purple-400 hover:text-purple-300 underline underline-offset-2">
          📷 {isUK ? t("Open UK 3D viewer") : isBE ? t("Open {city} 3D viewer", { city: projectCity === "Liège" ? "Liège" : "Brussels" }) : t("Open Gothenburg 3D")} →
        </a>
      </div>
    </div>
  );
}

/* Editable variant of FieldChip — an inline input that writes back on change. */
function EditableChip({
  label, value, critical, onChange,
}: { label: string; value: string | number | null | undefined; critical: boolean; onChange: (v: string) => void }) {
  const t = useT();
  const hasVal = value !== null && value !== undefined;
  return (
    <div className={`flex flex-col px-2.5 py-2 rounded-lg border text-[12px] ${
      critical ? "bg-purple-900/20 border-purple-700/50" : "bg-white/5 border-white/12"}`}>
      <input
        value={hasVal ? String(value) : ""}
        onChange={e => onChange(e.target.value)}
        placeholder="—"
        className="w-full bg-[#0d1117] border border-white/12 rounded px-1 py-0.5 text-[12px] text-white/90 focus:outline-none focus:border-violet-500/60"
      />
      <span className="text-[11px] opacity-70 mt-1 text-white/50">{t(label)}{critical && " ★"}</span>
    </div>
  );
}

/* ─────────────────────────────────────────────
   Multi-building data summary banner (multiple addresses selected)
───────────────────────────────────────────── */
function MultiBuildingDataBanner({
  buildings,
  projectType,
}: {
  buildings: BuildingLookup[];
  projectType: string | null;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const withEpc = buildings.filter(b => b.has_epc).length;
  const shownBuildings = expanded ? buildings : buildings.slice(0, 3);
  // Current heating system per building, inferred from the Boverket EPC.
  const [heating, setHeating] = useState<Record<string, EpcInfo | null>>({});
  useEffect(() => {
    if (buildings.some(b => b.country === "be")) { setHeating({}); return; }
    if (buildings.some(b => b.country === "gb")) {
      const byAddr: Record<string, EpcInfo | null> = {};
      for (const b of buildings) if (b.address && b.heating_system) byAddr[b.address] = { system: b.heating_system };
      setHeating(byAddr);
      return;
    }
    const addrs = Array.from(new Set(buildings.map(b => b.address).filter((a): a is string => !!a && !isCadastralId(a))));
    if (!addrs.length) { setHeating({}); return; }
    let alive = true;
    api.epcHeating(addrs, seCityId(useWizardStore.getState().project.city)).then(res => { if (alive) setHeating(res.results ?? {}); }).catch(() => { if (alive) setHeating({}); });
    return () => { alive = false; };
  }, [buildings]);

  return (
    <div className="rounded-xl border border-purple-700/40 bg-[#0d1117] overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-purple-900/25 border-b border-purple-700/30">
        <div className="flex items-center gap-2">
          <span className="text-base">🏗️</span>
          <span className="text-xs font-semibold text-purple-300">
            {t("Data Available — {n} buildings", { n: buildings.length })}
          </span>
          <span className="px-1.5 py-0.5 rounded-full bg-purple-900/50 text-purple-300 text-[11px] font-semibold border border-purple-600/50">EUBUCCO</span>
          {withEpc > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-emerald-900/40 text-emerald-400 text-[11px] font-semibold border border-emerald-700/50">
              EPC ({withEpc}/{buildings.length})
            </span>
          )}
        </div>
        <span className="text-[11px] text-purple-400/70">{projectType ? t(projectType) : projectType}</span>
      </div>

      {/* Building list */}
      <div className="divide-y divide-white/6">
        {shownBuildings.map((b, i) => (
          <div key={i} className="flex items-start gap-2 px-3 py-2">
            <span className="text-[11px] text-white/25 font-mono mt-0.5 w-4 flex-shrink-0">{i + 1}</span>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-white/75 truncate">{isCadastralId(b.address) ? t("EUBUCCO building") : (formatAddress(b.address) ?? t("EUBUCCO building"))}</div>
              <div className="flex flex-wrap gap-x-3 mt-0.5 text-[11px] text-white/40">
                {b.use_cat    && <span>{b.country === "gb" || b.country === "be" ? buildingUseLabel(b.use_cat) : b.use_cat}</span>}
                {b.year       && <span>{t("Built {y}", { y: b.year })}</span>}
                {b.floors     && <span>{t("{n} floors", { n: b.floors })}</span>}
                {b.eclass     && <span>{t("Class {c}", { c: b.eclass })}</span>}
                {b.tabula_u_wall && <span>{t("U-wall")} {b.tabula_u_wall} W/m²K</span>}
                {b.address && b.use_cat !== "komplement" && heating[b.address]?.system && (
                  <span className="text-sky-300">🔥 {heating[b.address]!.system}</span>
                )}
              </div>
            </div>
            {b.has_epc && (
              <span className="px-1.5 py-0.5 rounded-full bg-emerald-900/40 text-emerald-400 text-[11px] font-semibold border border-emerald-700/50 mt-0.5 flex-shrink-0">EPC</span>
            )}
          </div>
        ))}
      </div>

      {buildings.length > 3 && (
        <button
          onClick={() => setExpanded(e => !e)}
          className="w-full text-[12px] font-medium text-purple-400 hover:text-purple-300 py-2 border-t border-purple-700/30 hover:bg-purple-900/20 transition-colors"
        >
          {expanded ? `${t("Show less")} ▲` : `${t("Show all {n} buildings", { n: buildings.length })} ▼`}
        </button>
      )}
    </div>
  );
}

/* ─────────────────────────────────────────────
   Component
───────────────────────────────────────────── */
export default function DataCoverage() {
  const t = useT();
  const { project, setProject } = useWizardStore();
  const building   = project.lookedUpBuilding ?? null;
  const buildings  = project.lookedUpBuildings ?? [];
  const bboxStats  = project.bboxStats ?? null;
  const isMulti    = buildings.length > 1;
  // Address / CSV projects get the same editable table as an area (owner,
  // renovations, edits) — one row per address from Step 1.
  const addressPoints = useMemo<AddressPoint[]>(() => (bboxStats || project.district) ? [] :
    // A CSV Name is stored as "Name – Address"; only the address part is matched.
    (project.buildingPoints ?? []).map((p, i) => ({ lat: p.lat, lon: p.lon, address: (p.label ?? "").split(" – ").pop()?.trim() || buildings[i]?.address || null })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [project.buildingPoints, buildings.length, bboxStats, project.district]);
  const tableMode = !!(bboxStats || project.district || addressPoints.length);



  /* ── Auto-retry: if building lookups are missing (backend was down when step 1
     ran) re-run them as soon as DataCoverage mounts. ── */
  useEffect(() => {
    const pts = project.buildingPoints ?? [];
    const bbox = project.currentBbox ?? null;

    // Re-run point lookups when points exist but results are empty
    if (pts.length > 0 && buildings.length === 0 && !bboxStats) {
      (async () => {
        try {
          const results = await Promise.all(pts.map(p => api.lookupBuilding(p.lat, p.lon, project.country)));
          let savedWWRNew = null;
          try {
            const first = pts[0];
            if (first) {
              const wwrRes = await api.lookupWWR(first.lat, first.lon);
              if (wwrRes.found) savedWWRNew = wwrRes.record;
            }
          } catch { /* ignore */ }
          setProject({ lookedUpBuilding: results[0] ?? null, lookedUpBuildings: results, savedWWR: savedWWRNew });
        } catch { /* backend still not ready — silent */ }
      })();
      return;
    }

    // Re-run bbox rows/stats when bbox exists but stats are empty.
    // Use the list endpoint so counts match the table and downstream selection.
    if (bbox && !bboxStats && pts.length === 0) {
      (async () => {
        try {
          const rows = await api.buildingsBboxList(
            bbox.north,
            bbox.south,
            bbox.east,
            bbox.west,
            project.selectionPolygon ?? undefined,
            project.country,
          );
          setBboxRows(rows);
          setProject({ bboxRows: rows, bboxStats: deriveStats(rows) });
        } catch { /* backend still not ready — silent */ }
      })();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const defs = useMemo(
    () => buildDefs(project.projectType, project.systemsInScope, project.ecEnergyFocus ?? []),
    [project.projectType, project.systemsInScope, project.ecEnergyFocus],
  );

  // Bbox table rows + selection (lifted from BboxDataBanner)
  const [bboxRows, setBboxRows]               = useState<BuildingRecord[]>(project.bboxRows ?? []);
  const [bboxSelectedIdx, setBboxSelectedIdx] = useState<Set<number>>(new Set());

  // Continue is only available once buildings are actually loaded — table rows
  // from an area/district, or looked-up addresses. Resets Step 1's gate on entry
  // and on leaving, so it never inherits (or leaks) a disabled button.
  const hasBuildings = bboxRows.length > 0 || buildings.length > 0 || !!building;
  useEffect(() => {
    setWizardCanNext(hasBuildings);
    setWizardNextError(hasBuildings ? null : translate("No buildings loaded yet — select an area or addresses in Step 1."));
  }, [hasBuildings]);
  useEffect(() => () => { setWizardCanNext(true); setWizardNextError(null); }, []);

  // Active rows: the buildings the user CHECKED (or all bbox rows if none are
  // checked yet). These are what coverage is computed on AND what flows to
  // Steps 3-4 - so the user simulates only the buildings they selected here.
  const activeCovRows = useMemo<BuildingRecord[]>(() => {
    if (!bboxRows.length) return [];
    if (bboxSelectedIdx.size > 0) return bboxRows.filter((_, i) => bboxSelectedIdx.has(i));
    // Nothing ticked: every building except the hidden minor ones.
    return bboxRows.filter((r) => !isMinorBuilding(r));
  }, [bboxRows, bboxSelectedIdx]);

  // Persist the SELECTED buildings downstream (Steps 3-4 read project.bboxRows),
  // but don't transiently overwrite Step 1's carried rows with an empty list
  // while Step 2 is still fetching its table data.
  useEffect(() => {
    if (!bboxRows.length) return;
    setProject({ bboxRows: activeCovRows });
  }, [bboxRows, activeCovRows, setProject]);

  // Buildings in scope for the facade-defect panel: the selected coverage rows
  // (canonical carried-forward set), falling back to single/multi address lookups.
  const facadeBuildings = useMemo<FacadeBuilding[]>(() => {
    const rows = activeCovRows.length ? activeCovRows : bboxRows;
    const src: { address: string | null; cadastral_id?: string | null; lat?: number | null; lon?: number | null; address_source?: string | null }[] =
      rows.length ? rows : buildings.map(b => ({ address: b.address, lat: b.lat, lon: b.lon }));
    const keys = makeBuildingKeys(src);
    const country = project.country === "United Kingdom" ? "gb" : project.country === "Belgium" ? "be" : "se";
    return src.map((b, i) => {
      const nice = isCadastralId(b.address, b.cadastral_id) ? null : formatAddress(b.address);
      return { key: keys[i]!, label: nice || t("Building {n}", { n: i + 1 }), lat: b.lat ?? null, lon: b.lon ?? null, country };
    });
  }, [activeCovRows, bboxRows, buildings, project.country]);

  // Same buildings and keys as the façade panel, plus the construction year the
  // renovation dates are checked against.
  const historyBuildings = useMemo<HistoryBuilding[]>(() => {
    const rows = activeCovRows.length ? activeCovRows : bboxRows;
    return facadeBuildings.map((fb, i) => ({
      key: fb.key, label: fb.label,
      yearBuilt: rows.length ? rows[i]?.year_built ?? null : buildings[i]?.year ?? null,
    }));
  }, [facadeBuildings, activeCovRows, bboxRows, buildings]);

  // Comparison with similar buildings needs the Swedish EPC register.
  const peerBuildings = useMemo<PeerBuildingRow[]>(() => {
    if (project.country !== "Sweden") return [];
    const rows = activeCovRows.length ? activeCovRows : bboxRows;
    return facadeBuildings.map((fb, i) => rows.length
      ? { key: fb.key, label: fb.label, building_use: rows[i]?.building_use ?? null, year: rows[i]?.year_built ?? null, energy_kwh_m2: rows[i]?.energy_kwh_m2 ?? null }
      : { key: fb.key, label: fb.label, building_use: buildings[i]?.use_cat ?? null, year: buildings[i]?.year ?? null, energy_kwh_m2: buildings[i]?.energy ?? null });
  }, [facadeBuildings, activeCovRows, bboxRows, buildings, project.country]);

  // Retrofit prioritization operates on the real building rows (bbox / neighborhood
  // selection), aligned 1:1 with facadeBuildings so façade summaries map by key.
  const priorityItems = useMemo<PriorityInput[]>(() => {
    const source = activeCovRows.length ? activeCovRows : bboxRows;
    return source.map((row, i) => ({
      row,
      key: facadeBuildings[i]?.key ?? `bldg-${i}`,
      label: facadeBuildings[i]?.label ?? t("Building {n}", { n: i + 1 }),
    }));
  }, [activeCovRows, bboxRows, facadeBuildings]);

  // Per-parameter coverage from activeCovRows
  const coverageMap = useMemo<Record<string, { count: number; total: number } | null>>(() => {
    if (!activeCovRows.length) return {};
    const map: Record<string, { count: number; total: number } | null> = {};
    defs.forEach(cat => cat.items.forEach(item => {
      map[item.key] = coverageFor(item.key, activeCovRows);
    }));
    return map;
  }, [activeCovRows, defs]);

  /* One honest summary of the selection's data quality — what the old coverage
     table was trying to say, in the two facts that actually change a decision:
     how much of the selection has measured EPC data, and what is missing outright. */


  /* ── 2-way bridge: receive building selection from Cesium viewer ── */
  const [viewerSelection, setViewerSelection] = useState<{
    address?: string; lat?: number; lon?: number;
    use_cat?: string; year?: number; height?: number;
    floors?: number; footprint_m2?: number; energy?: number; eclass?: string;
  } | null>(null);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'ppg_selected_building' && e.newValue) {
        try { setViewerSelection(JSON.parse(e.newValue)); } catch { /* ignore */ }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);


  /* Resolved items (respecting user toggles).
     Where we have the actual buildings, the status reflects REAL coverage
     across the selection — Available ≥75%, Estimated >0, Missing 0 — instead of
     a flat "at least one building has this" boolean. A field the user set by
     hand keeps their value. */
  const resolved = useMemo(
    () => defs.map(cat => ({
      category: cat.category,
      items: cat.items.map(def => {
        const cov = coverageMap[def.key];
        // Availability is derived purely from what the selected buildings
        // actually contain — there is no user "do you have this?" toggle any more.
        const covStatus = cov && cov.total > 0 ? statusFromCoverage(cov.count, cov.total) : null;
        const base = resolve(def, covStatus ? covStatus === "Available" : def.defaultHas);
        if (!cov || covStatus === null) return base;

        // Fields with no estimation path (footprint, height, floors, use, energy
        // class, energy demand) are never "Estimated" — nothing estimates them.
        // They come from cadastral / EUBUCCO / Boverket EPC, or they are absent.
        // The source stays the real one and the n/N fraction carries the nuance.
        const covHas = covStatus === "Available";

        if (def.noFallback) {
          const status: Status = covHas ? "Available" : "Missing";
          return {
            ...base,
            status,
            hasData: covHas,
            source: cov.count > 0
              ? `${def.primarySource}${cov.count < cov.total ? ` — ${cov.count}/${cov.total} buildings` : ""}`
              : base.source,
            confidence: cov.count > 0 ? def.primaryConfidence : base.confidence,
            // Nothing for the user to supply — the value is in the registry or it isn't.
            action: "None" as Action,
          };
        }

        // Otherwise partial coverage is a MIX, not a pure fallback: the buildings
        // that have the field get it from the real source (ATEMP from the EPC) and
        // only the remainder is derived.
        const source = covStatus === "Estimated" && cov.count > 0 && def.fallbackSource
          ? `${def.primarySource} — ${cov.count}/${cov.total} buildings; rest: ${def.fallbackSource}`
          : base.source;
        return { ...base, status: covStatus, hasData: covHas, source };
      }),
    })),
    [defs, coverageMap],
  );

  const allItems       = resolved.flatMap(c => c.items);
  const availableCount = allItems.filter(i => i.status === "Available").length;
  const estimatedCount = allItems.filter(i => i.status === "Estimated").length;
  const totalCount     = allItems.length;
  const confPct = totalCount
    ? Math.round(((availableCount + estimatedCount * 0.5) / totalCount) * 100)
    : 0;

  useEffect(() => {
    setProject({ dataCoveragePct: confPct } as never);
  }, [confPct, setProject]);

  /* Sync resolved items to store so Step 3 can read them */
  useEffect(() => {
    const inputs: Record<string, { available: boolean; proxy: string | null; confidence: number }> = {};
    resolved.forEach(cat => cat.items.forEach(item => {
      const conf = item.confidence === "High" ? 0.9
        : item.confidence === "Medium" ? 0.55
        : item.confidence === "Low"    ? 0.25
        : 0;
      inputs[item.key] = {
        available:  item.hasData,
        proxy:      item.hasData ? null : item.source,
        confidence: conf,
      };
    }));
    setProject({ dataInputs: inputs });
  }, [resolved, setProject]);




  return (
    <div className="space-y-6">

      {/* Header */}
      <div>
        <h2 className="text-2xl font-semibold text-white">{t("Building Data & Prioritisation")}</h2>
        <p className="text-sm text-white/45 mt-1">
          {/* A brief, not a walkthrough — each numbered section below carries its
              own subtitle explaining what it does. */}
          {t("Review each building's data, fill any gaps, and choose which buildings carry forward. Your edits stay in this session and never change the source data.")}
        </p>
      </div>

      {/* Context chips */}
      <div className="flex flex-wrap gap-2">
        {project.projectType && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-purple-900/30 text-purple-300 text-xs font-semibold border border-purple-700/40">
            <Layers className="w-3 h-3" /> {t(project.projectType)}
          </span>
        )}
        {project.scale && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-900/30 text-emerald-400 text-xs font-semibold border border-emerald-700/40">
            <Database className="w-3 h-3" /> {t("{s} scale", { s: t(project.scale) })}
          </span>
        )}
        {project.country && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/5 text-white/50 text-xs font-semibold border border-white/10">
            <MapPin className="w-3 h-3" /> {t(project.country)}
          </span>
        )}
      </div>

      {/* EUBUCCO building data banner (single building) */}
      {!isMulti && building && !tableMode && (
        <BuildingDataBanner
          building={building}
          projectType={project.projectType}
        />
      )}

      {/* EUBUCCO multi-building banner (multiple addresses selected) */}
      {isMulti && !tableMode && (
        <MultiBuildingDataBanner
          buildings={buildings}
          projectType={project.projectType}
        />
      )}

      {/* Nothing to work on yet — say so instead of showing an empty page. Hidden
          while a neighbourhood's rows are still being fetched. */}
      {!hasBuildings && !project.district && (
        <div className="flex items-start gap-2 text-sm rounded-xl px-4 py-3"
          style={{ color: "#fca5a5", background: "rgba(226,72,59,0.10)", border: "1px solid rgba(226,72,59,0.35)" }}>
          <span>⚠</span>
          <span>
            <span className="font-semibold">{t("No buildings loaded.")}</span>{" "}
            {project.city
              ? t("Go back to Step 1 and draw an area over built-up streets in {city}, or add addresses — then they will appear here.", { city: t(project.city) })
              : t("Go back to Step 1 and draw an area over built-up streets, or add addresses — then they will appear here.")}
          </span>
        </div>
      )}

      {/* 🔗 Viewer selection — building highlighted in the 3D viewer */}
      {viewerSelection && (
        <div className="flex items-center gap-3 rounded-lg border border-white/10 bg-[#0d1117] px-4 py-2.5">
          <Globe2 className="w-4 h-4 text-violet-400 shrink-0" />
          <div className="flex-1 min-w-0 text-xs">
            <span className="font-semibold text-white/80">{isCadastralId(viewerSelection.address) ? t("No street address") : (formatAddress(viewerSelection.address) || t("Unknown address"))}</span>
            <span className="text-white/20 mx-2">|</span>
            <span className="text-white/40 space-x-3">
              {viewerSelection.use_cat && <span>{useWizardStore.getState().project.country !== "Sweden" ? buildingUseLabel(viewerSelection.use_cat) : viewerSelection.use_cat}</span>}
              {viewerSelection.year    && <span>{t("Built {y}", { y: viewerSelection.year })}</span>}
              {viewerSelection.height  && <span>{viewerSelection.height} m</span>}
              {viewerSelection.floors  && <span>{t("{n} fl", { n: viewerSelection.floors })}</span>}
              {viewerSelection.energy  && <span>{viewerSelection.energy} kWh/m²</span>}
              {viewerSelection.eclass  && <span>{t("Class {c}", { c: viewerSelection.eclass })}</span>}
            </span>
          </div>
          <span className="text-[11px] font-medium text-violet-400 bg-purple-900/30 px-2 py-0.5 rounded shrink-0">{t("3D Viewer")}</span>
          <button
            onClick={() => { setViewerSelection(null); try { localStorage.removeItem('ppg_selected_building'); } catch { /**/ } }}
            className="text-white/25 hover:text-white/60 shrink-0 text-sm leading-none ml-1"
            title={t("Dismiss")}
          >×</button>
        </div>
      )}

      {/* Step 2 sequential accordion: Overview → History → Facade Detection →
          Renovation Prioritisation. Only one section is open at a time; each
          section auto-scrolls into view when it opens. Façade condition is
          always asked for: Step 4 recommends the scope from it, so there is no
          earlier scope choice to hide it behind. */}
      {(() => {
        return <Step2Sections
          showFacade={facadeBuildings.length > 0}
          facadeBuildings={facadeBuildings}
          historyBuildings={historyBuildings}
          peerBuildings={peerBuildings}
          cityId={seCityId(project.city)}
          priorityItems={priorityItems}
          overview={tableMode ? (
            <BboxDataBanner
              key={addressPoints.length ? `pts-${addressPoints.map((p) => `${p.lat},${p.lon}`).join("|")}` : "area"}
              bboxStats={bboxStats}
              bbox={addressPoints.length ? null : project.currentBbox ?? null}
              district={project.district ?? null}
              polygon={project.selectionPolygon ?? null}
              points={addressPoints.length ? addressPoints : null}
              onRowsChange={setBboxRows}
              onSelectionChange={setBboxSelectedIdx}
            />
          ) : null}
        />;
      })()}

    </div>
  );
}

/* ── Step2Sections ──────────────────────────────────────────────── */
type Sec2Id = "overview" | "peers" | "heat" | "history" | "facade" | "priority";
// Hidden for now (2026-11-14, user request): "Compared with Similar Buildings"
// and "Heat Need — Quick Estimate". Flip to true to bring them back; the
// panels and their endpoints are unchanged.
const SHOW_PEER_SECTION = false;
const SHOW_HEAT_SECTION = false;

function Step2Sections({
  showFacade, facadeBuildings, historyBuildings, peerBuildings, cityId, priorityItems, overview,
}: {
  showFacade: boolean;
  facadeBuildings: FacadeBuilding[];
  historyBuildings: HistoryBuilding[];
  peerBuildings: PeerBuildingRow[];
  cityId: string;
  priorityItems: PriorityInput[];
  /** The buildings table, rendered as section 2.1. Null when no selection has
   *  produced one yet, in which case the section is not shown at all. */
  overview?: React.ReactNode;
}) {
  const t = useT();
  // Single-open accordion. Numbering is derived from which sections are
  // actually visible, so hiding one (facade needs walls in scope) renumbers the
  // rest rather than leaving a gap.
  const showPeers = SHOW_PEER_SECTION && peerBuildings.length > 0;
  // The fast heat model needs Swedish buildings (same rule as the peers).
  const showHeat = SHOW_HEAT_SECTION && peerBuildings.length > 0;
  const visibleSections: Sec2Id[] = [
    ...(overview ? ["overview" as Sec2Id] : []),
    ...(showPeers ? ["peers" as Sec2Id] : []),
    ...(showHeat ? ["heat" as Sec2Id] : []),
    // Owner + renovations are columns of the buildings table; this section is
    // only for address selections, which have no table to put them in.
    ...(historyBuildings.length && !overview ? ["history" as Sec2Id] : []),
    ...(showFacade ? ["facade" as Sec2Id] : []),
    "priority",
  ];
  // Open the buildings table by default - it is the substance of this step and
  // used to be permanently visible. Facade detection starts CLOSED: it is an
  // optional upload workflow, and opening it first pushed the data everyone
  // needs below the fold.
  const firstSection: Sec2Id | null = overview ? "overview" : null;
  // Nullable: the sections used to rely on their inner panels for collapsing,
  // and those panels no longer have their own headers - so the section header
  // itself has to be able to close, not just open.
  const [openSec, setOpenSec] = useState<Sec2Id | null>(firstSection);
  // Facade detection costs Street View + AI calls, so it still waits for the user
  // to open it - but once started it keeps running in the background.
  const [facadeEverOpened, setFacadeEverOpened] = useState(false);
  useEffect(() => { if (openSec === "facade") setFacadeEverOpened(true); }, [openSec]);
  const prevOpen = useRef<string | null>(firstSection);
  const overviewRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const peersRef = useRef<HTMLDivElement>(null);
  const heatRef = useRef<HTMLDivElement>(null);
  const facadeRef = useRef<HTMLDivElement>(null);
  const priorityRef = useRef<HTMLDivElement>(null);

  // The table often arrives after first render (a district picked later, rows
  // still loading). Open it when it turns up, otherwise it would appear already
  // collapsed with nothing indicating the data had loaded.
  const sawOverview = useRef(!!overview);
  useEffect(() => {
    if (overview && !sawOverview.current) {
      sawOverview.current = true;
      setOpenSec((cur) => cur ?? "overview");
    }
  }, [overview]);

  // Auto-scroll to whatever section just opened.
  useEffect(() => {
    if (openSec === prevOpen.current) return;
    prevOpen.current = openSec;
    // Nothing to scroll to when a section was just collapsed.
    if (openSec === null) return;
    const el = openSec === "overview" ? overviewRef.current
             : openSec === "history" ? historyRef.current
             : openSec === "peers" ? peersRef.current
             : openSec === "heat" ? heatRef.current
             : openSec === "facade" ? facadeRef.current
             : priorityRef.current;
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [openSec]);

  // Section header used for both sections.
  function SectionHeader({
    id, label, subtitle, done,
  }: { id: Sec2Id; label: string; subtitle: string; done?: boolean }) {
    const isOpen = openSec === id;
    return (
      <button
        type="button"
        onClick={() => setOpenSec(isOpen ? null : id)}
        style={{
          width: "100%", display: "flex", alignItems: "center", gap: 12,
          padding: "14px 18px", background: "transparent", border: 0, cursor: "pointer",
          textAlign: "left",
        }}
      >
        {/* Section number — a pill, not a circle, so "2.1" fits without clipping */}
        <div style={{
          minWidth: 26, height: 26, padding: "0 7px", borderRadius: 999, flexShrink: 0,
          display: "flex", alignItems: "center", justifyContent: "center",
          background: isOpen ? "#8B6EAD" : done ? "rgba(47,180,119,0.25)" : "rgba(255,255,255,0.07)",
          border: `1.5px solid ${isOpen ? "#8B6EAD" : done ? "rgba(47,180,119,0.5)" : "rgba(255,255,255,0.12)"}`,
          fontSize: 12, fontWeight: 700, letterSpacing: 0.2,
          color: isOpen ? "#0b1220" : done ? "#2FB477" : "rgba(255,255,255,0.4)",
        }}>
          {/* Position within the sections actually on screen, so a hidden
              facade section (walls not in scope) renumbers the rest. */}
          {done && !isOpen ? "✓" : `${STEP_NUMBER}.${visibleSections.indexOf(id) + 1}`}
        </div>
        {/* Labels */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: isOpen ? "#fff" : "rgba(255,255,255,0.55)" }}>
            {t(label)}
          </div>
          <div style={{ fontSize: 12, color: "rgba(255,255,255,0.3)", marginTop: 2 }}>{t(subtitle)}</div>
        </div>
        {/* Chevron */}
        {isOpen
          ? <ChevronUp size={14} color="rgba(255,255,255,0.4)" />
          : <ChevronDown size={14} color="rgba(255,255,255,0.2)" />}
      </button>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* ─ Building Data Overview ─ */}
      {overview && (
        <div
          ref={overviewRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "overview" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="overview"
            label="Building Data Overview"
            subtitle="Every selected building, its data coverage and what you can edit or add"
          />
          {openSec === "overview" && (
            <div style={{ padding: "0 18px 18px" }}>{overview}</div>
          )}
        </div>
      )}

      {/* ─ Compared with similar buildings ─ */}
      {showPeers && (
        <div
          ref={peersRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "peers" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="peers"
            label="Compared with Similar Buildings"
            subtitle="Does each building use more or less energy than others like it?"
          />
          {openSec === "peers" && (
            <div style={{ padding: "0 18px 18px" }}><PeerComparisonPanel buildings={peerBuildings} cityId={cityId} /></div>
          )}
        </div>
      )}

      {/* ─ Heat need from the fast hourly model, selection + whole city ─ */}
      {showHeat && (
        <div
          ref={heatRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "heat" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="heat"
            label="Heat Need — Quick Estimate"
            subtitle="How much heat each building needs, and how it ranks in the whole city"
          />
          {openSec === "heat" && (
            <div style={{ padding: "0 18px 18px" }}><FastHeatModelPanel buildings={facadeBuildings} cityId={cityId} /></div>
          )}
        </div>
      )}

      {/* ─ Owner & renovation history (address selections only, see above) ─ */}
      {historyBuildings.length > 0 && !overview && (
        <div
          ref={historyRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "history" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="history"
            label="Owner & Renovation History"
            subtitle="Who owns each building and which parts have already been renovated"
          />
          {openSec === "history" && (
            <div style={{ padding: "0 18px 18px" }}><BuildingHistoryPanel buildings={historyBuildings} /></div>
          )}
        </div>
      )}

      {/* ─ Facade Detection ─ */}
      {showFacade && (
        <div
          ref={facadeRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "facade" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="facade"
            label="Facade Defect Detection"
            subtitle="Upload photos per facade to detect surface defects"
          />
          {/* Mounted on first open, then only HIDDEN when another section opens.
              Unmounting it stopped the Street View queue mid-run and dropped every
              detection that finished afterwards, so moving on to Prioritisation
              while photos were processing left the façade column empty. */}
          {facadeEverOpened && (
            <div style={{ padding: "0 18px 18px", display: openSec === "facade" ? "block" : "none" }}>
              <FacadeDefectPanel buildings={facadeBuildings} />
            </div>
          )}
        </div>
      )}

      {/* ─ Renovation Prioritisation ─ */}
      {priorityItems.length > 0 && (
        <div
          ref={priorityRef}
          style={{
            borderRadius: 7,
            border: `1px solid ${openSec === "priority" ? "rgba(139,110,173,0.35)" : "rgba(255,255,255,0.08)"}`,
            background: "rgba(255,255,255,0.02)",
            overflow: "hidden",
            transition: "border-color 0.18s",
          }}
        >
          <SectionHeader
            id="priority"
            label="Renovation Prioritisation"
            subtitle="Buildings ranked by energy performance, façade condition and building characteristics"
          />
          {openSec === "priority" && (
            <div style={{ padding: "0 18px 18px" }}>
              <RetrofitPriorityPanel items={priorityItems} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
