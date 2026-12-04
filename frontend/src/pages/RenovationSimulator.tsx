import { useState, useMemo, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useWizardStore, type RenovationCalcPackage, type RenovationCalcBuildingResult, type RenovationCalcSelection } from "../store/wizard";
import HeatingSystemPanel from "../components/HeatingSystemPanel";
import { ukHvacCatalogue, type UkRetailTariffs } from "../config/hvacSystemsUK";
import { computeRegret, annuityFactor, type RegretOptionInput } from "../utils/regretAnalysis";
import { reportedTotalKwhM2 } from "../utils/energyTotals";
import DecisionAnalysisPanel from "../components/DecisionAnalysisPanel";
import { api } from "../api/client";
import { seCityId } from "../config/countryNav";
import { lineItemsFor, type AreaLineItem } from "../config/componentAreaLineItems";
import { resolveBuildingGeometry, computeAreaForLineItem, quantityUnitLabel, effectiveWwr, wwrRecordWithPhotos, type ResolvedBuildingGeometry } from "../utils/componentAreas";
import { filterToBaselineShortlist } from "../utils/baselineShortlist";
import type { BuildingLookup, BuildingRecord } from "../types";
import { itemsForLineItem, estimateCarbon, recommendationsForLineItem, type RecTag } from "../utils/materialRecommendation";
import { computePriorities, makeBuildingKeys, DEFAULT_WEIGHTS } from "../utils/retrofitPriority";
import {
  loadUkArchetypes, loadBeArchetypes, findUkArchetype, REFURB_TIERS,
  type TabulaArchetypeGB, type RefurbTierKey,
} from "../utils/ukArchetype";
import { fmtGBP, ukTierCostCarbon, ukMeasureOptions, UK_COST_CARBON_SOURCE_NOTE, UK_COST_PRICE_BASIS, type UkQuantities, type UkMeasureOption } from "../config/ukCostCarbon";
import { useWizardStepNav, setWizardNextInfo } from "../components/wizardNav";
import OptimizerPanel from "../components/OptimizerPanel";
import ComponentValuePanel from "../components/ComponentValuePanel";
import AssemblyBuilder from "../components/AssemblyBuilder";
import RecommendedMeasuresPanel, { ComponentScopeList } from "../components/RecommendedMeasuresPanel";
import PvOptimizerPanel from "../components/PvOptimizerPanel";
import PeakDemandPanel from "../components/PeakDemandPanel";
import { recommendComponents, effectiveScope, recordedUForSimulation, type RecBuilding } from "../utils/renovationRecommendations";
import { ASSUMPTIONS, MODEL_ASSUMPTIONS, STUDY_PERIOD_YR } from "../config/optimizationAssumptions";
import { measureLifeYears, replacementsWithin } from "../config/serviceLifeSE";
import { computeAssemblyU, MATERIAL_BY_ID, type AssemblyLayer, type ComponentKind } from "../config/assemblyLayers";
import { computeAssemblyCarbon, nearestWikellsAssembly } from "../utils/assemblyCosting";
import { useWikellsLayers, wikellsLayersCost, wikellsLayerNote } from "../config/wikellsLayers";
import { parseAssemblyParts } from "../config/materialProperties";
import type { OptimizeComponentInput, OptimizeParams, OptimizePoint, OptimizeResponse } from "../api/client";
import type { WikellsItem } from "../config/wikellsData";
import {
  catalogueAssembliesFor, catalogueNote, layerMaterialsFor, layerPresetsFor,
  catalogueLayerCostCarbon, catalogueLayerNote, catalogueLayerInfo, type CatalogueAssembly,
  EXISTING_LAYER_ID,
} from "../config/materialCatalogue";
import type { BoverketResource, WWRRecord } from "../types";
import { translate } from "../i18n";
import { useEngineT } from "../utils/engineName";
import {
  Loader2, CheckCircle2, XCircle, Plus, RefreshCw, ChevronDown, ChevronRight, Play, Layers, Settings,
  ScatterChart, BarChart3, SlidersHorizontal, Info, CalendarClock,
} from "lucide-react";
import StagedPlan from "./StagedPlan";

/* Sweden/Gothenburg is the only geometry+cost+carbon-complete dataset - UK
 * buildings resolve via /api/uk/building and get real EPSM energy
 * simulation. There's no UK per-component catalogue equivalent to
 * Wikells, so UK packages use TABULA GB's whole-building refurbishment tiers
 * in place of a material picker, costed per measure from openly licensed
 * sources (see config/ukCostCarbon.ts).
 *
 * Every package here is submitted as ONE EPSM batch across every building
 * selected in Step 2 (see backend's /api/simulation-batch-submit) - not
 * just the first one - so a package's cost/carbon/energy are per-building
 * (footprint/wall area differ per building) and the comparison table shows
 * portfolio aggregates with a per-building breakdown on expand. */
const UK_TIER_SELECTIONS_KEY = "UK::RefurbTier";

const COMPONENT_COLORS: Record<string, string> = {
  "Walls": "var(--brand)", "Windows": "#E8880C", "Doors": "#8B6EAD", "Floor": "#4A90E2",
  "Roof": "#8B6EAD", "Balcony": "#2FB477", "Vertical Extension (New Floor)": "#F97316",
};

/* Package totals run to millions, where every digit past the first few is false
   precision - the unit rates are catalogue averages and the quantities come from
   a shoebox. Show MSEK to one decimal above a million, kSEK above ten thousand,
   and exact SEK only for the per-m2 rates where the digits are real. */
/* Step 4 keeps every cost in the `costSEK` fields whatever the country, and the
   page sets the currency they actually hold (SEK, or GBP / EUR from the UK and
   Belgian catalogues) once per render - see the component body. */
let MONEY: "SEK" | "GBP" | "EUR" = "SEK";
function fmtSEK(n: number): string {
  const abs = Math.abs(n);
  if (MONEY !== "SEK") {
    const sym = MONEY === "GBP" ? "£" : "€";
    const loc = MONEY === "GBP" ? "en-GB" : "nl-BE";
    if (abs >= 1_000_000) return `${sym}${(n / 1_000_000).toFixed(1)}M`;
    if (abs >= 10_000) return `${sym}${Math.round(n / 1_000).toLocaleString(loc)}k`;
    return sym + n.toLocaleString(loc, { maximumFractionDigits: 0 });
  }
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MSEK`;
  if (abs >= 10_000) return `${Math.round(n / 1_000).toLocaleString("sv-SE")} kSEK`;
  return n.toLocaleString("sv-SE", { maximumFractionDigits: 0 }) + " SEK";
}

/* Comparison-table layout. Cooling is deliberately absent: the single-zone
   shoebox never reaches the 25 °C setpoint, so it always reports 0 and a column
   of zeros just reads as a broken number. */
// expand · package · cost · carbon · 50-yr cost · 50-yr carbon · heating · total · status
/** Package names are build-up names joined with " + "; build-ups ADDED to the
 *  existing construction are themselves named "+ …", which gave "+ a + + b".
 *  Also drops the " · address" suffix when the view is already that building. */
function cleanPkgName(name: string, address?: string): string {
  let s = name.replace(/(^|\s)\+\s+\+\s/g, "$1+ ").replace(/^\+\s*/, "").replace(/\s\+\s\+\s/g, " + ");
  if (address) s = s.replace(` · ${address}`, "");
  return s;
}
const TABLE_COLS     = "24px minmax(240px, 2.6fr) 96px 96px 104px 108px 88px 116px 84px 92px";
const BREAKDOWN_COLS = "minmax(240px, 2.6fr) 96px 96px 104px 108px 88px 116px 84px 92px";

/** A designed package not simulated yet: the optimizer's estimate. */
type EstRow = {
  kind: "est"; id: string; pt: OptimizePoint; key: string;
  parts: [string, string][];
  cost: number | null; carbon: number | null;
  total: number | null; heat: number | null; pareto: boolean;
  /** B4 replacements within the study period (cost discounted, carbon not). */
  repl: { cost: number; carbon: number };
};

const ROW_TAG_STYLE: Record<string, { bg: string; fg: string }> = {
  "Cheapest":          { bg: "rgba(47,180,119,0.16)", fg: "#2FB477" },
  "Lowest 50-yr cost": { bg: "rgba(184,163,208,0.18)", fg: "#9F86BB" },
  "Lowest carbon":     { bg: "rgba(139,110,173,0.16)", fg: "#664A86" },
  "Lowest energy":     { bg: "rgba(74,144,226,0.16)", fg: "#4A90E2" },
};

/** Change against the baseline, shown under a value. Down = less energy = good. */
function vsBaseline(value: number | null, base: number | null, isBaseline: boolean) {
  if (isBaseline) {
    return <span style={{ display: "block", fontSize: 11, color: "rgba(255,255,255,0.3)", marginTop: 2 }}>{translate("baseline")}</span>;
  }
  if (value == null || base == null || base === 0) return null;
  const pct = Math.round(((value - base) / base) * 100);
  if (pct === 0) {
    return <span style={{ display: "block", fontSize: 11, color: "rgba(255,255,255,0.35)", marginTop: 2 }}>{translate("±0% vs baseline")}</span>;
  }
  const better = pct < 0;
  return (
    <span style={{ display: "block", fontSize: 11, fontWeight: 600, marginTop: 2, color: better ? "#2FB477" : "#E2483B" }}>
      {better ? "▼" : "▲"} {translate("{pct}% vs baseline", { pct: Math.abs(pct) })}
    </span>
  );
}

/* One saved build-up for one component. The library holds as many as you like
   per component — 2 wall configs x 3 floor configs = 6 packages. */
interface ComponentConfig {
  id: string;
  componentKey: string;
  name: string;
  source: "catalogue" | "layers";
  wikellsCode?: string;
  layers?: AssemblyLayer[];
  uValue: number | null;
  costPerM2: number | null;
  costFromCode?: string;
  costDeltaU?: number;
  /** Sweden, layer build-ups (2026-12-04): priced layer by layer from the Wikells material
   *  register; true when a layer's thickness had to be interpolated. */
  costFromLayers?: boolean;
  costApprox?: boolean;
  carbonPerM2: number | null;
  carbonUnmatched?: string[];
  /** Added to the existing component, or replacing it (see RenovationCalcSelection.mode). */
  mode?: "add" | "replace";
}

/* Step 4 is a sequence — buildings, then designs, then packages, then results.
   Numbering it makes that legible; without it the page reads as five unrelated
   cards of equal weight and you can't tell what to do first. `state` dims a
   stage that isn't reachable yet and says what unlocks it. */
/* This page IS wizard step 4. Section badges are numbered against it ("4.1",
   "4.2", …) rather than "1", "2", … which collided visually with the step
   number itself - a circled "3" next to "Results" while the breadcrumb read
   "Step 4". A module constant rather than the store's currentStep: the page is
   fixed to its step, so it should not depend on transient navigation state. */
const STEP_NUMBER = 4;

/* Step 4 is four views, not one long page: Materials & packages, Optimisation,
   Results, Systems. On arrival they show as cards (title, what it is for, and a
   live status line - what has been done, or why a view is not usable yet); once
   one is open they shrink to a strip so switching is one click. */
interface Step4View {
  n: number; title: string; desc: string; icon: React.ReactNode;
  status: string; disabled?: boolean;
  /** Not finished: tagged "Coming soon" (greyed out too when also disabled). */
  soon?: boolean;
}
function Step4Hub({ views, active, onSelect }: {
  views: Step4View[]; active: number | null; onSelect: (n: number | null) => void;
}) {
  // Always a slim bar (the 2×2 card overview read as a separate page). Each
  // view's status is its tooltip; the active view's status shows under the bar.
  const TEAL = "#8B6EAD";
  const current = views.find((v) => v.n === active);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: 4, borderRadius: 6,
      background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}>
      {views.map((v, pos) => {
        const on = v.n === active;
        return (
          <button key={v.n} type="button" onClick={() => !v.disabled && onSelect(v.n)} title={v.status}
            style={{ display: "flex", alignItems: "center", gap: 7, padding: "7px 12px", borderRadius: 5,
              cursor: v.disabled ? "not-allowed" : "pointer", opacity: v.disabled ? 0.45 : 1,
              border: `1px solid ${on ? `${TEAL}88` : "transparent"}`,
              background: on ? `${TEAL}1c` : "transparent",
              color: on ? "#fff" : "rgba(255,255,255,0.6)", fontSize: 12, fontWeight: on ? 800 : 600 }}>
            <span style={{ color: on ? TEAL : "rgba(255,255,255,0.45)", display: "flex" }}>{v.icon}</span>
            <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.4)" }}>{`${STEP_NUMBER}.${pos + 1}`}</span>
            {v.title}
            {v.soon && (
              <span style={{ fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 99, marginLeft: 2,
                color: "rgba(255,255,255,0.5)", background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.12)" }}>
                {translate("Coming soon")}
              </span>
            )}
          </button>
        );
      })}
    </div>
    {current && (
      <div style={{ fontSize: 12, color: "rgba(255,255,255,0.45)", padding: "0 6px" }}>
        {current.desc} · <span style={{ color: TEAL, fontWeight: 600 }}>{current.status}</span>
      </div>
    )}
    </div>
  );
}

/** Which components can be composed from layers (windows/doors cannot). */
function kindForKey(key: string): ComponentKind | null {
  if (key === "Walls" || key === "VertExt::Walls") return "wall";
  if (key === "Roof" || key === "VertExt::Roof") return "roof";
  if (key === "Floor" || key === "VertExt::Floor") return "floor";
  return null;
}
/** U of a complete catalogue assembly built ONTO the existing construction:
 *  the two in series, with the inside+outside surface resistances counted once
 *  (EN ISO 6946: walls 0.13+0.04, roofs 0.10+0.04, floors 0.17+0.04 m²K/W). */
const SURFACE_R_TOTAL: Record<ComponentKind, number> = { wall: 0.17, roof: 0.14, floor: 0.21 } as Record<ComponentKind, number>;
function uAddedToExisting(existingU: number | null, addedU: number | null | undefined, kind: ComponentKind): number | null {
  if (addedU == null) return null;
  if (existingU == null || existingU <= 0) return addedU;
  const r = 1 / existingU + 1 / addedU - (SURFACE_R_TOTAL[kind] ?? 0.17);
  return r > 0 ? Math.round((1 / r) * 1000) / 1000 : addedU;
}
function uLabel(u?: number) {
  if (!u) return null;
  if (u <= 0.13) return { label: translate("Excellent"), color: "#2FB477" };
  if (u <= 0.20) return { label: translate("Good"), color: "#8B6EAD" };
  if (u <= 0.30) return { label: translate("Standard"), color: "#E8880C" };
  return { label: translate("Basic"), color: "#E2483B" };
}

function ukOverridesFromTier(tier: TabulaArchetypeGB[RefurbTierKey] | undefined | null): Record<string, number> {
  const overrides: Record<string, number> = {};
  if (!tier) return overrides;
  if (tier.u_wall != null) overrides.u_wall_override = tier.u_wall;
  if (tier.u_roof != null) overrides.u_roof_override = tier.u_roof;
  if (tier.u_window != null) overrides.u_win_override = tier.u_window;
  if (tier.u_floor != null) overrides.u_floor_override = tier.u_floor;
  // u_door has no counterpart: the EnergyPlus shoebox models no door surface.
  return overrides;
}

function overridesFromSeSelections(
  selections: Record<string, RenovationCalcSelection>,
  itemByCode: Record<string, WikellsItem>
): Record<string, number> {
  const overrides: Record<string, number> = {};
  let newRoofU: number | undefined;
  for (const [key, sel] of Object.entries(selections)) {
    // A layer-composed assembly wins: its U comes from the actual build-up
    // (EN ISO 6946) rather than a catalogue row, so it REPLACES the catalogue
    // U-value when rebuilding the shoebox IDF.
    const u = sel.customUValue ?? itemByCode[sel.wikellsCode]?.uValue;
    if (key.startsWith("VertExt::")) {
      // Any new-storey item means the building is simulated one storey taller.
      overrides.extension_storeys = 1;
      if (!u) continue;
      // New walls/windows cover only the new storey's share of the facade (the
      // backend weights them by height); the new roof becomes the building's
      // roof; the new floor slab sits between two heated floors - no heat loss.
      if (key === "VertExt::Walls") overrides.u_ext_wall = u;
      if (key === "VertExt::Windows") overrides.u_ext_win = u;
      if (key === "VertExt::Roof") newRoofU = u;
      continue;
    }
    if (!u) continue;
    if (key === "Walls") overrides.u_wall_override = u;
    if (key === "Roof") overrides.u_roof_override = u;
    if (key === "Windows") overrides.u_win_override = u;
    if (key === "Floor") overrides.u_floor_override = u;
  }
  // With a storey on top, the old roof is an internal ceiling: the new one counts.
  if (newRoofU != null) overrides.u_roof_override = newRoofU;
  return overrides;
}

/** Components a package REPLACES rather than adds to - windows always, and any
 *  build-up designed in "replace" mode. Sent with the U overrides so the backend
 *  applies the designed U as is (no UK/BE never-worse clamp). */
function replacedComponents(selections: Record<string, RenovationCalcSelection>): string[] {
  const out = new Set<string>();
  for (const [key, sel] of Object.entries(selections)) {
    const comp = key.replace("VertExt::", "");
    // New-storey windows are added glass, not a replacement of the existing ones.
    if (key === "Windows") out.add("window");
    // The new storey's roof is new construction: apply its U as designed.
    else if (key === "VertExt::Roof") out.add("roof");
    else if (key.startsWith("VertExt::")) continue;
    else if (sel.mode === "replace") {
      if (comp === "Walls") out.add("wall");
      if (comp === "Roof") out.add("roof");
      if (comp === "Floor") out.add("floor");
    }
  }
  return [...out];
}

/** The envelope U-values a package actually applies to the shoebox, for display
 *  in the results table. Surfacing these makes an uninsulated pick self-evident:
 *  a "timber stud 95 M0" wall (U 1.75) or a bare "standing seam metal roof"
 *  (U 2.86) is a WORSE envelope than the building already has, so its energy
 *  goes UP — the override replaces the baseline U, it never adds to it. Without
 *  this line a +130% result looks like a bug instead of the physics it is. */
/** The per-component assembly a package applies, resolved to readable names +
 *  U-values — feeds the expandable "what's in this package" breakdown so a wall
 *  of look-alike truncated labels ("145 mm ins. · U 0.18 + 1…") can be opened. */
function packageMaterials(
  pkg: RenovationCalcPackage,
  itemByCode: Record<string, WikellsItem>,
): { component: string; material: string; u: number | null; layers?: { name: string; thicknessMm: number; category?: string }[] }[] {
  const pretty = (key: string) =>
    key.startsWith("VertExt::") ? translate("New {part}", { part: translate(key.slice("VertExt::".length)).toLowerCase() }) : translate(key);
  return Object.entries(pkg.selections).map(([key, sel]) => {
    const it = itemByCode[sel.wikellsCode];
    // Layer-composed assemblies carry their full build-up; resolve each layer's
    // material name + thickness so "which insulation?" is answered in full.
    const layers = sel.layers?.length
      ? sel.layers.map((l) => ({
          name: MATERIAL_BY_ID[l.materialId]?.label ?? catalogueLayerInfo(l.materialId)?.label ?? l.materialId,
          thicknessMm: l.thicknessMm,
          category: MATERIAL_BY_ID[l.materialId]?.category ?? catalogueLayerInfo(l.materialId)?.category,
        }))
      : undefined;
    return {
      component: pretty(key),
      material: sel.customLabel ?? it?.description ?? sel.wikellsCode,
      u: sel.customUValue ?? it?.uValue ?? null,
      layers,
    };
  });
}

function appliedUValues(
  pkg: RenovationCalcPackage,
  itemByCode: Record<string, WikellsItem>,
): { label: string; u: number }[] {
  const o = overridesFromSeSelections(pkg.selections, itemByCode);
  return [
    { label: translate("wall"), u: o.u_wall_override },
    { label: translate("roof"), u: o.u_roof_override },
    { label: translate("window"), u: o.u_win_override },
    { label: translate("floor"), u: o.u_floor_override },
    { label: translate("new-storey wall"), u: o.u_ext_wall },
    { label: translate("new-storey window"), u: o.u_ext_win },
  ].filter((x): x is { label: string; u: number } => x.u != null);
}

/* Baseline (as-built) U-values the shoebox falls back to when a building has no
   per-component U — mirrors tools/idf/defaults.py (DEFAULT_U_*). Maps a Sweden
   area-line-item key to the U-override component's baseline U-value; null means
   the line item isn't a U-override component (e.g. Doors, Balcony). */
/** Shared empty list so "no configurations yet" keeps a stable identity. */
const EMPTY_CONFIGS: ComponentConfig[] = [];

/** Wikells writes assemblies in trade shorthand. Expand the parts that are not
 *  guessable — "EW" (exterior wall), "CLT" (cross-laminated timber) and the
 *  M-number, which materialProperties.ts already decodes as the nominal
 *  insulation thickness in mm. The original string stays in the tooltip. */
/** The building type (use_cat) of the building at lat/lon, from the stored
 *  Step 2 rows or lookups - picks house vs multi-family values for a
 *  renovation U estimated from its year (config/renovationUEstimate). */
function useCatAt(p: { bboxRows: { lat: number; lon: number; building_use: string | null }[]; lookedUpBuildings: { lat: number; lon: number; use_cat?: string | null }[] },
                  lat: number, lon: number): string | null {
  const near = (a: { lat: number; lon: number }) => Math.abs(a.lat - lat) < 1e-5 && Math.abs(a.lon - lon) < 1e-5;
  return p.bboxRows.find(near)?.building_use ?? p.lookedUpBuildings.find(near)?.use_cat ?? null;
}

function readableAssembly(description: string): string {
  return description
    .replace(/^EW/, translate("Exterior wall:"))
    .replace(/^IW/, translate("Interior wall:"))
    .replace(/CLT (\d+)/g, translate("$1 mm cross-laminated timber (CLT)"))
    .replace(/M(\d+)\+(\d+)/g, translate("$1+$2 mm insulation"))
    .replace(/M(\d+)/g, translate("$1 mm insulation"));
}

function baselineUForKey(key: string, geo?: ResolvedBuildingGeometry | null): number | null {
  // The building's own TABULA U where it has one; the shoebox defaults
  // (tools/idf/defaults.py) only as a fallback. Scoring every building against
  // the same generic baseline made the "recommended for this building"
  // shortlist identical everywhere, which is not what it claims to be.
  // A vertical extension's parts are NEW construction with nothing existing to
  // improve on, so they have no baseline: no "worse than existing" flags, and the
  // degree-day optimiser leaves them out (an added storey is not an insulation
  // measure it can estimate) - EnergyPlus simulates the taller building instead.
  if (key === "Walls") return geo?.tabulaUWall ?? 0.40;
  if (key === "Roof") return geo?.tabulaURoof ?? 0.30;
  if (key === "Windows") return geo?.tabulaUWin ?? 1.80;
  if (key === "Floor") return 0.40;
  return null;
}

/** Where a package's cost and carbon come from, for the Results footnotes:
 *  a TABULA tier or a DESNZ-optimiser pick (installed costs), or materials picked
 *  from the UK/BE catalogue (material only), or Sweden's Wikells. */
function pkgCostSource(p: RenovationCalcPackage): "desnz" | "catalogue" | "wikells" | null {
  if (p.isBaseline) return null;
  const sels = Object.entries(p.selections);
  if (sels.some(([k, s]) => k === UK_TIER_SELECTIONS_KEY || s.wikellsCode?.startsWith("uk:"))) return "desnz";
  if (sels.some(([, s]) => /^(gb|be):/.test(s.wikellsCode ?? "")
    || (s.layers ?? []).some((l) => l.materialId === "existing" || l.materialId.startsWith("cat:")))) return "catalogue";
  return "wikells";
}

function assumptionValue(country: "SE" | "UK" | "BE", key: string): number | null {
  return ASSUMPTIONS[country].find((a) => a.key === key)?.value ?? null;
}

/** Is this row still in flight - i.e. is a batch actively working on it? */
/** Batches sent to the backend at the same time (see submitSlots). */
const MAX_PARALLEL_SUBMITS = 2;
/** Status checks kept failing although the batch may well have finished. */
const LOST_CONTACT_MSG = "Could not reach the server to check this run - press retry to pick up its results.";
/** The server no longer has the batch (404): retry has to simulate again. */
const BATCH_GONE_MSG = "This run is no longer on the server - press retry to run it again.";
/** Before 2026-11-27 every polling failure got this text, mostly with the batch
 *  finished on the server - retry reconnects those too. */
const LEGACY_LOST_MSG = "Lost contact with this simulation batch - re-run it.";

function isBuildingRunning(b: RenovationCalcBuildingResult) {
  return b.status === "queued" || b.status === "running";
}

/** A row is done when the backend said so, or when it already carries simulated
 * numbers and nothing is actively re-running it. The status string alone is not
 * enough: the baseline rehydrated from Step 3 results is never pushed to
 * "completed" by a poll, so a leftover "idle" would keep the Results row
 * spinning forever even though the numbers were right there. */
function isBuildingSettled(b: RenovationCalcBuildingResult) {
  return b.status === "completed"
    || (b.status !== "failed" && !isBuildingRunning(b) && b.totalKwhM2Yr != null);
}

/** Aggregate a package's per-building rows into portfolio-level figures for
 * the comparison table - energy is averaged (it's a per-m² rate, comparable
 * across differently-sized buildings), cost/carbon are summed (portfolio
 * totals, not rates). */
function pkgAggregate(pkg: RenovationCalcPackage) {
  const n = pkg.buildings.length;
  const completed = pkg.buildings.filter(isBuildingSettled).length;
  const failed = pkg.buildings.filter((b) => b.status === "failed").length;
  // Unfinished rows split two ways, and the Status column must not conflate
  // them: a package with a live batch really is simulating (spinner), while one
  // that was never submitted is simply not run yet (no spinner - there is
  // nothing to wait for).
  const running = pkg.buildings.filter((b) => isBuildingRunning(b) || (pkg.batchId != null && !isBuildingSettled(b) && b.status !== "failed")).length;
  const avg = (xs: (number | null)[]) => {
    const vals = xs.filter((x): x is number => x != null);
    return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
  };
  const sumOrNull = (xs: (number | null)[]) =>
    xs.some((x) => x != null) ? Math.round(xs.reduce((a: number, x) => a + (x ?? 0), 0)) : null;
  return {
    n, completed, failed, running, pending: n - completed - failed,
    avgHeatingKwhM2Yr: avg(pkg.buildings.map((b) => b.heatingKwhM2Yr)),
    avgCoolingKwhM2Yr: avg(pkg.buildings.map((b) => b.coolingKwhM2Yr)),
    avgTotalKwhM2Yr: avg(pkg.buildings.map((b) => b.totalKwhM2Yr)),
    totalCostSEK: sumOrNull(pkg.buildings.map((b) => b.costSEK)),
    totalCarbonKgCO2e: sumOrNull(pkg.buildings.map((b) => b.carbonKgCO2e)),
    /** Simulated floor area of all buildings, when every row reports one. */
    floorAreaM2: pkg.buildings.length && pkg.buildings.every((b) => b.floorAreaM2 != null)
      ? pkg.buildings.reduce((s, b) => s + (b.floorAreaM2 ?? 0), 0) : null,
  };
}

/* ─── Material picker for one area line item (single-select) ──────────────────
   Two tiers: a short "Recommended for this building" shortlist (improvers that
   match the project's KPIs, or the best U when no KPI is set), then the full
   catalogue. Every row is scored against the building's own baseline U so an
   assembly that would WORSEN the envelope (the M0 / bare-cladding trap that
   produced the +130% result) is flagged red before it can be picked, not after
   the simulation comes back. */
function LineItemPicker({
  item, items, selectedCodes, onToggle, recommendations, boverketResources, baselineU,
}: {
  item: AreaLineItem;
  /** Codes already saved as configurations — the tick shows real state. */
  selectedCodes: string[];
  items: WikellsItem[];
  onToggle: (code: string) => void;
  recommendations: Record<string, RecTag[]>;
  boverketResources: BoverketResource[];
  /** The building's current U for this component; drives improve/worsen flags. */
  baselineU: number | null;
}) {
  const color = COMPONENT_COLORS[item.parentComponent] ?? "var(--brand)";
  const [hoveredCode, setHoveredCode] = useState<string | null>(null);
  const t = useEngineT();
  if (items.length === 0) {
    return <p style={{ fontSize: 12, color: "rgba(255,255,255,0.3)" }}>{t("No catalogue materials found for this item.")}</p>;
  }

  // Recommended shortlist: whatever the KPI logic tagged (already filtered to
  // improvers), plus — as a floor — the single best-U improver, so the section
  // is never empty when a sensible upgrade exists.
  const improvers = baselineU != null
    ? items.filter((i) => i.uValue != null && i.uValue <= baselineU)
    : items.filter((i) => i.uValue != null);
  const bestImprover = improvers.length
    ? [...improvers].sort((a, b) => (a.uValue! - b.uValue!))[0]
    : null;
  const recCodes = new Set(Object.keys(recommendations));
  if (bestImprover) recCodes.add(bestImprover.code);
  const worsensOf = (i: WikellsItem) =>
    (baselineU != null && i.uValue != null && i.uValue > baselineU ? 1 : 0);
  const recommended = items.filter((i) => recCodes.has(i.code)).sort((a, b) => (a.uValue ?? 99) - (b.uValue ?? 99));
  // Improvers first (by U), then the worse-than-baseline "red" rows pushed to the
  // very end — you never want a worsening option sitting above a genuine upgrade.
  const rest = items.filter((i) => !recCodes.has(i.code))
    .sort((a, b) => worsensOf(a) - worsensOf(b) || (a.uValue ?? 99) - (b.uValue ?? 99));

  const Row = (it: WikellsItem) => {
    const carbon = estimateCarbon(it, boverketResources);
    const ul = uLabel(it.uValue);
    const tags = recommendations[it.code] ?? [];
    const p = parseAssemblyParts(it.description);
    // Relative to THIS building: does the pick help or hurt? worsens is the guard.
    const worsens = baselineU != null && it.uValue != null && it.uValue > baselineU;
    const improves = baselineU != null && it.uValue != null && it.uValue <= baselineU;
    const chips: { label: string; color: string }[] = [];
    if (p.frame) chips.push({ label: p.frame, color: "#E8880C" });
    if (p.insulationMm != null) {
      chips.push(p.insulationMm === 0
        ? { label: t("no insulation"), color: "#E2483B" }
        : { label: `${p.insulationMm} mm ${p.insulationType ?? t("insulation")}`, color: "#8B6EAD" });
    }
    if (p.cladding) chips.push({ label: p.cladding, color: "#4A90E2" });
    const hovered = hoveredCode === it.code;
    const checked = selectedCodes.includes(it.code);
    const isRec = recCodes.has(it.code);
    return (
      // The tick means "saved as one of my configurations" — ticking creates
      // it, unticking removes it.
      <button
        key={it.code}
        onClick={() => onToggle(it.code)}
        onMouseEnter={() => setHoveredCode(it.code)}
        onMouseLeave={() => setHoveredCode(null)}
        onFocus={() => setHoveredCode(it.code)}
        onBlur={() => setHoveredCode(null)}
        title={checked ? t("Remove this configuration")
          : worsens ? `${it.description}\n\n⚠ ${t("U {u} is worse than the building's current ~{base} — this would RAISE energy use.", { u: String(it.uValue), base: String(baselineU) })}`
          : (it as CatalogueAssembly).sourceNote ? `${it.description}\n\n${(it as CatalogueAssembly).sourceNote}`
          : it.description}
        style={{
          width: "100%", display: "grid",
          gridTemplateColumns: "18px 34px minmax(0,1fr) 96px 58px 74px",
          gap: 8, alignItems: "center", textAlign: "left",
          padding: "6px 9px", borderRadius: 5, cursor: "pointer",
          border: `1px solid ${checked ? "rgba(139,110,173,0.45)" : worsens ? "rgba(226,72,59,0.32)" : isRec ? "rgba(47,180,119,0.4)" : hovered ? `${color}55` : "transparent"}`,
          background: checked ? "rgba(139,110,173,0.12)" : hovered ? `${color}18` : worsens ? "rgba(226,72,59,0.06)" : isRec ? "rgba(47,180,119,0.07)" : "rgba(255,255,255,0.02)",
        }}
      >
        <span style={{
          width: 15, height: 15, borderRadius: 4, display: "flex", alignItems: "center",
          justifyContent: "center", fontSize: 11, fontWeight: 900, color: "#0b1220",
          border: `2px solid ${checked ? "#8B6EAD" : hovered ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.2)"}`,
          background: checked ? "#8B6EAD" : "transparent",
        }}>{checked ? "✓" : ""}</span>
        <span style={{ fontSize: 11, fontFamily: "monospace", color: "rgba(255,255,255,0.3)", overflow: "hidden" }}>{it.code.replace(/^(gb|be):/, "")}</span>

        <span style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: 12, color: hovered ? "#fff" : "rgba(255,255,255,0.7)", lineHeight: 1.25,
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            title={it.description}>{readableAssembly(it.description)}</span>
          <span style={{ display: "flex", gap: 3, overflow: "hidden", whiteSpace: "nowrap", alignItems: "center" }}>
            {tags.map((tag) => {
              const bal = tag === "Balanced";
              const c = bal ? "#E9B949" : "#2FB477";
              return (
                <span key={tag} style={{ fontSize: 8.5, fontWeight: 700, color: c, background: `${c}24`,
                  border: `1px solid ${c}66`, borderRadius: 6, padding: "0 4px", flexShrink: 0 }}>★ {t(tag)}</span>
              );
            })}
            {worsens && (
              <span style={{ fontSize: 8.5, fontWeight: 700, color: "#E2483B", background: "rgba(226,72,59,0.14)",
                border: "1px solid rgba(226,72,59,0.4)", borderRadius: 6, padding: "0 4px", flexShrink: 0 }}>▲ {t("raises energy")}</span>
            )}
            {improves && !tags.length && (
              <span style={{ fontSize: 8.5, fontWeight: 600, color: "#8B6EAD", flexShrink: 0 }}>{t("improves")}</span>
            )}
            {chips.map((c) => (
              <span key={c.label} style={{
                fontSize: 8.5, fontWeight: 600, color: c.color, background: `${c.color}1e`,
                border: `1px solid ${c.color}44`, borderRadius: 6, padding: "0 4px", flexShrink: 0,
              }}>{c.label}</span>
            ))}
          </span>
        </span>

        <span style={{ fontSize: 11.5, fontWeight: 600, color: "rgba(255,255,255,0.5)", textAlign: "right" }}>
          {(it as CatalogueAssembly).costMissing
            ? <span style={{ color: "rgba(255,255,255,0.3)", fontWeight: 600 }} title={t("No price in the materials catalogue")}>{t("price n/a")}</span>
            : `${fmtSEK(it.costSEK)}/${item.quantityKind === "area" ? "m²" : "st"}`}
        </span>
        <span style={{ textAlign: "right" }}>
          {ul && (
            <span style={{ fontSize: 11, fontWeight: 600, color: worsens ? "#E2483B" : ul.color, background: `${worsens ? "#E2483B" : ul.color}22`, borderRadius: 4, padding: "1px 5px" }}>
              U {it.uValue}
            </span>
          )}
        </span>
        <span style={{ fontSize: 11, fontWeight: 600, color: "#4A90E2", textAlign: "right" }}
          title={carbon.a1a3 != null
            ? `${t("{v} kg CO₂e/m² (A1–A5) = {a13} production (A1–A3) + {a45} transport & installation incl. waste (A4–A5).", { v: carbon.value, a13: carbon.a1a3, a45: String(carbon.a4a5) })} ${carbon.basis ?? ""}`
            : t("{v} kg CO₂e per unit (A1–A3, materials catalogue)", { v: carbon.value })}>
          ~{carbon.value} kg
        </span>
      </button>
    );
  };

  const SectionLabel = ({ children }: { children: ReactNode }) => (
    <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: "rgba(255,255,255,0.35)", margin: "8px 2px 4px" }}>
      {children}
    </div>
  );

  // Column names, on the same grid as Row. Outside the scrolling list (so they
  // stay put without an opaque background); the same scrollbar gutter on both
  // keeps the right-hand columns aligned.
  const unit = item.quantityKind === "area" ? "m²" : t("unit");
  const ColumnHeader = (
    <div style={{
      display: "grid", overflowY: "hidden", scrollbarGutter: "stable",
      gridTemplateColumns: "18px 34px minmax(0,1fr) 96px 58px 74px", gap: 8, alignItems: "end",
      padding: "4px 10px 5px", borderBottom: "1px solid rgba(255,255,255,0.1)",
      fontSize: 10, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: "rgba(255,255,255,0.4)",
    }}>
      <span title={t("Tick to save as one of your configurations")}>✓</span>
      <span title={t("Code in the materials catalogue")}>{t("Code")}</span>
      <span>{t("Construction")}</span>
      <span style={{ textAlign: "right" }} title={t("Material price per {unit}, after your supplier discount", { unit })}>{t("Price")} / {unit}</span>
      <span style={{ textAlign: "right" }} title={t("Thermal transmittance of the whole construction, W/m²K — lower is better")}>{t("U-value")}</span>
      <span style={{ textAlign: "right" }} title={t("Embodied carbon per {unit}, kg CO₂e. Sweden: production, transport and installation (A1–A5); elsewhere production only (A1–A3).", { unit })}>{t("Carbon")} / {unit}</span>
    </div>
  );

  return (
    <div>
    {ColumnHeader}
    <div style={{ display: "flex", flexDirection: "column", maxHeight: 320, overflowY: "auto", overflowX: "hidden", scrollbarGutter: "stable" }}>
      {baselineU != null && (
        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.4)", margin: "0 2px 4px", lineHeight: 1.5 }}>
          {t("This building's current {part} ≈", { part: t(item.label).toLowerCase() })} <strong style={{ color: "#fff" }}>U {baselineU.toFixed(2)}</strong>.
          {" "}<span style={{ color: "#8B6EAD" }}>{t("Lower U = better.")}</span>{" "}
          <span style={{ color: "#E2483B" }}>{t("Red rows are worse than what's already there.")}</span>
        </div>
      )}
      {recommended.length > 0 && (
        <>
          <SectionLabel>✦ {t("Recommended for this building")}</SectionLabel>
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>{recommended.map(Row)}</div>
        </>
      )}
      <SectionLabel>{t("All materials ({n})", { n: items.length })}</SectionLabel>
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>{rest.map(Row)}</div>
    </div>
    </div>
  );
}

/** Element areas a UK tier is costed on: opaque wall, roof (footprint) and glazing. */
function ukQuantitiesFor(g: ResolvedBuildingGeometry, wwr: WWRRecord | null): UkQuantities {
  const r = effectiveWwr(g, wwr);
  return {
    wallNetM2: g.wallAreaM2 != null ? g.wallAreaM2 * (1 - r) : null,
    roofM2: g.footprintM2,
    windowM2: g.wallAreaM2 != null ? g.wallAreaM2 * r : null,
  };
}

/** UK optimiser element areas, measured on the building as SIMULATED: the
 *  footprint is scaled to the heated area (tools/idf/generate_idf.py), so walls
 *  shrink with the square root of that factor and roof/floor with the factor. */
function ukOptimiserAreas(g: ResolvedBuildingGeometry, wwr: WWRRecord | null) {
  const floors = Math.max(1, g.floors ?? 1);
  const footprint = g.footprintM2 ?? 0;
  const heated = g.heatedAreaM2 ?? footprint * floors;
  const scale = footprint > 0 ? heated / (footprint * floors) : 1;
  const r = effectiveWwr(g, wwr);
  const wallGross = (g.wallAreaM2 ?? 0) * Math.sqrt(scale);
  return { heated, Walls: wallGross * (1 - r), Windows: wallGross * r, Roof: heated / floors, Floor: heated / floors };
}

const UK_OPT_COMPONENTS = ["Walls", "Roof", "Windows", "Floor"] as const;

function ukOptionsFor(g: ResolvedBuildingGeometry, wwr: WWRRecord | null): Record<string, UkMeasureOption[]> {
  const a = ukOptimiserAreas(g, wwr);
  const cur = g.currentU ?? { wall: null, roof: null, win: null, floor: null };
  const current: Record<string, number> = {
    Walls: cur.wall ?? g.tabulaUWall ?? 1.6, Roof: cur.roof ?? g.tabulaURoof ?? 2.3,
    Windows: cur.win ?? g.tabulaUWin ?? 2.8, Floor: cur.floor ?? g.tabulaUFloor ?? 0.7,
  };
  // Cavity walls were standard from about 1930; earlier houses are mostly solid brick.
  const cavity = (g.yearBuilt ?? 1950) >= 1930;
  return Object.fromEntries(UK_OPT_COMPONENTS.map((k) => [k, ukMeasureOptions(k, current[k]!, a[k], cavity)]));
}

/* ─── UK refurbishment-tier picker (whole-building, not per-component) ────── */
function UkTierPicker({
  archetype, selectedTier, onSelect, quantities, buildingCount, uSource, country = "gb",
}: {
  archetype: TabulaArchetypeGB | null;
  selectedTier: RefurbTierKey | null;
  onSelect: (tier: RefurbTierKey) => void;
  quantities: UkQuantities | null;
  buildingCount: number;
  uSource: string | null;
  /** "be": TABULA Belgium tiers - no open Belgian cost data, so no £/€ estimate. */
  country?: "gb" | "be";
}) {
  const isBE = country === "be";
  const t = useEngineT();
  if (!archetype && isBE) {
    return (
      <div style={{ borderRadius: 6, padding: "14px 16px", background: "rgba(232,136,12,0.1)", border: "1px solid rgba(232,136,12,0.25)" }}>
        <p style={{ fontSize: 12, color: "#E8880C", margin: 0 }}>
          {t("No TABULA Belgium archetype matched this building (TABULA BE covers dwellings only) - envelope U-value overrides aren't available, but a baseline EnergyPlus simulation can still run on the as-built defaults.")}
        </p>
      </div>
    );
  }
  if (!archetype) {
    return (
      <div style={{ borderRadius: 6, padding: "14px 16px", background: "rgba(232,136,12,0.1)", border: "1px solid rgba(232,136,12,0.25)" }}>
        <p style={{ fontSize: 12, color: "#E8880C", margin: 0 }}>
          {t("No TABULA GB archetype matched this building's type/era - envelope U-value overrides aren't available, but a baseline EnergyPlus simulation can still run on the as-built defaults.")}
        </p>
      </div>
    );
  }
  const eraLabel = uSource === "known_year" ? t("known construction year") : uSource === "ehs_sampled_period" ? t("estimated era")
    : uSource === "statbel_sampled_period" ? t("estimated era (Statbel)") : t("era unknown");
  const eraColor = uSource === "known_year" ? "#2FB477" : "#E8880C";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ borderRadius: 5, padding: "10px 14px", background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.07)" }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.35)", textTransform: "uppercase", letterSpacing: 1, marginBottom: 4, display: "flex", alignItems: "center", gap: 8 }}>
          <span>{t("As-built (TABULA {type}, {period}) - matched from building 1", { type: archetype.type_label, period: archetype.period_label })}{buildingCount > 1 ? ` ${t("of {n}", { n: buildingCount })}` : ""}</span>
          <span style={{ color: eraColor, background: `${eraColor}22`, padding: "1px 7px", borderRadius: 5, fontWeight: 600, textTransform: "none", letterSpacing: 0 }}>
            {eraLabel}
          </span>
        </div>
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
          {(["u_wall", "u_roof", "u_window", "u_floor"] as const).map((k) => (
            archetype.as_built[k] != null && (
              <span key={k} style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
                {k.replace("u_", "U-")}: <b style={{ color: "rgba(255,255,255,0.8)" }}>{archetype.as_built[k]}</b>
              </span>
            )
          ))}
          <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
            {t("TABULA estimate:")} <b style={{ color: "rgba(255,255,255,0.8)" }}>{archetype.as_built.kwh_m2_yr} kWh/m²/yr</b>
          </span>
        </div>
      </div>

      {REFURB_TIERS.map(({ key, label }) => {
        const tier = archetype[key];
        if (!tier) return null;  // TABULA BE omits some tiers for recent periods
        const checked = selectedTier === key;
        const color = "var(--brand)";
        const est = quantities && !isBE ? ukTierCostCarbon(archetype.as_built, tier, quantities) : null;
        const estCost = est?.costGbp ?? null;
        const estCarbon = est?.carbonKgCo2e ?? null;
        return (
          <button
            key={key}
            onClick={() => onSelect(key)}
            style={{
              width: "100%", textAlign: "left", padding: "12px 14px", borderRadius: 5, cursor: "pointer",
              border: `1px solid ${checked ? `${color}55` : "rgba(255,255,255,0.08)"}`,
              background: checked ? `${color}18` : "rgba(255,255,255,0.03)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <div style={{
                width: 15, height: 15, borderRadius: "50%", flexShrink: 0,
                border: `2px solid ${checked ? color : "rgba(255,255,255,0.2)"}`,
                background: checked ? color : "transparent",
              }} />
              <span style={{ fontSize: 13, fontWeight: 600, color: checked ? "#fff" : "rgba(255,255,255,0.75)" }}>{t(label)}</span>
            </div>
            <div style={{ display: "flex", gap: 14, flexWrap: "wrap", paddingLeft: 23 }}>
              {(["u_wall", "u_roof", "u_window", "u_door"] as const).map((k) => (
                tier[k] != null && (
                  <span key={k} style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
                    {k.replace("u_", "U-")}: <b style={{ color: "rgba(255,255,255,0.8)" }}>{tier[k]}</b>
                  </span>
                )
              ))}
              <span style={{ fontSize: 12, color: "#4A90E2" }}>
                {t("TABULA estimate:")} <b>{tier.kwh_m2_yr} kWh/m²/yr</b>
              </span>
              {estCost != null && estCarbon != null && (
                <span style={{ fontSize: 12, color: "#E8880C" }}>
                  ~{fmtGBP(estCost)} · ~{estCarbon.toLocaleString("en-GB")} kg CO₂e <i>({t("building 1")}, {UK_COST_PRICE_BASIS})</i>
                </span>
              )}
            </div>
            {est && est.lines.length > 0 && (
              <div style={{ paddingLeft: 23, marginTop: 5, display: "flex", flexDirection: "column", gap: 1 }}>
                {est.lines.map((l) => (
                  <span key={l.element} style={{ fontSize: 11, color: "rgba(255,255,255,0.4)" }}>
                    {l.element}: {l.measure}
                    {l.quantityM2 != null ? ` · ${Math.round(l.quantityM2).toLocaleString("en-GB")} m²` : ""}
                    {l.costGbp != null ? ` · ${fmtGBP(l.costGbp)}` : ""}
                    {l.carbonKgCo2e != null ? ` · ${Math.round(l.carbonKgCo2e).toLocaleString("en-GB")} kg CO₂e` : ""}
                    {l.note ? ` (${l.note})` : ""}
                  </span>
                ))}
              </div>
            )}
          </button>
        );
      })}
      {isBE ? (
      <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", margin: 0 }}>
        {t("TABULA Belgium (VITO): standard = upgrade towards EPBD new-build requirements, ambitious = towards a low-energy standard. No open Belgian retrofit cost dataset is wired in yet, so packages show no cost.")}
        {" "}{t("The energy columns below come from an EnergyPlus simulation using this tier's U-values, applied to every selected building.")}
      </p>
      ) : (
      <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", margin: 0 }}>
        {UK_COST_CARBON_SOURCE_NOTE} {t("Quantities come from the building's footprint, wall area and window-to-wall ratio.")}
        {" "}{t("The energy columns below come from an EnergyPlus simulation using this tier's U-values, applied to every selected building.")}
      </p>
      )}
    </div>
  );
}

/* ─── Main page ───────────────────────────────────────────────────────────── */
export default function RenovationSimulator() {
  const navigate = useNavigate();
  const { project, setProject } = useWizardStore();
  const t = useEngineT();

  const isUK = project.country === "United Kingdom";
  // Belgium reuses the UK's TABULA-tier flow; UK-only parts (DESNZ £, tariffs,
  // HVAC catalogue, optimiser) stay behind isUK.
  const isBE = project.country === "Belgium";
  const COUNTRY = isUK ? "gb" : isBE ? "be" : "se";
  MONEY = isUK ? "GBP" : isBE ? "EUR" : "SEK";   // what fmtSEK prints for this project

  /* Every building selected in Step 2 - not just the first one. For a bbox /
     neighbourhood selection they are ordered by MCDA retrofit priority (energy +
     façade condition + characteristics + potential) so EPSM runs — and results
     list — the highest-priority buildings first. */
  const buildings = useMemo(() => {
    // The Step 2 table wins (it holds the selection and edits), as in Step 3.
    const rows = project.bboxRows;
    if (!rows.length && project.lookedUpBuildings.length > 0) return project.lookedUpBuildings;
    if (!rows.length && project.lookedUpBuilding) return [project.lookedUpBuilding];
    if (rows.length <= 1) return rows;
    const keys = makeBuildingKeys(rows);
    const items = rows.map((row, i) => ({ row, key: keys[i]!, label: row.address || `Building ${i + 1}` }));
    const ranked = computePriorities(items, project.facadeDefects ?? {}, DEFAULT_WEIGHTS);
    return ranked.map(r => r.row);
  }, [project.lookedUpBuildings, project.lookedUpBuilding, project.bboxRows, project.facadeDefects]);

  /* Step 3 decides which buildings the project is about; Step 4 must not widen
     that. Running every package over the whole Step 2 selection meant 39
     EnergyPlus runs per package where the user had shortlisted 3. */
  // Explicit type argument: `buildings` is BuildingLookup[] | BuildingRecord[]
  // (a union of arrays), which generic inference cannot unify on its own.
  const shortlisted = useMemo(
    () => filterToBaselineShortlist<BuildingLookup | BuildingRecord>(
      buildings as (BuildingLookup | BuildingRecord)[],
      project.renovationBaselineResults,
    ),
    [buildings, project.renovationBaselineResults],
  );

  /* The component scope is no longer asked in Step 1: it is recommended here
     from each building's age, recorded renovations, façade defects and U-values,
     and the user's include/exclude choices override it. Keys must match the
     ones Step 2 stored facadeDefects / buildingHistory under, so they are made
     over the same list in the same order (bboxRows, else the address lookups). */
  const recBuildings = useMemo<RecBuilding[]>(() => {
    const lookups = project.bboxRows.length ? []
      : project.lookedUpBuildings.length > 0 ? project.lookedUpBuildings
      : project.lookedUpBuilding ? [project.lookedUpBuilding] : [];
    const source: (BuildingLookup | BuildingRecord)[] = lookups.length ? lookups : project.bboxRows;
    const keys = makeBuildingKeys(lookups.length
      ? lookups.map((b) => ({ address: b.address, lat: b.lat, lon: b.lon }))
      : project.bboxRows);
    const keyOf = new Map<object, string>(source.map((b, i) => [b, keys[i]!]));
    return shortlisted.map((b, i) => {
      const rec = "year_built" in b ? b : null;
      const look = rec ? null : (b as BuildingLookup);
      return {
        key: keyOf.get(b) ?? `bldg-${i}`,
        label: b.address || t("Building {n}", { n: i + 1 }),
        yearBuilt: rec ? rec.year_built : look!.year,
        floors: b.floors ?? null,
        heightM: rec ? rec.height_m : look!.height,
        u: rec
          ? { Walls: rec.u_wall_epc ?? rec.u_wall, Roof: rec.u_roof_epc ?? rec.u_roof, Windows: rec.u_win_epc ?? rec.u_window, Floor: rec.u_floor_epc ?? rec.u_floor ?? null }
          : { Walls: look!.tabula_u_wall, Roof: look!.tabula_u_roof, Windows: look!.tabula_u_win },
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shortlisted, project.lookedUpBuildings, project.lookedUpBuilding, project.bboxRows]);

  // Geometry → Step 2 key, for anything keyed per building (recorded U-values).
  const recKeyByLatLon = useMemo(
    () => new Map(shortlisted.map((b, i) => [`${b.lat},${b.lon}`, recBuildings[i]?.key ?? ""])),
    [shortlisted, recBuildings],
  );

  const editsByLatLon = useMemo(
    () => new Map(shortlisted.flatMap((b) => {
      // Table rows carry their edits; buildings from the Step 1 lookups keep the
      // Step 3 inputs-panel edits under their key in project.buildingEdits.
      const e = (b as BuildingRecord).user_edits
        ?? project.buildingEdits?.[recKeyByLatLon.get(`${b.lat},${b.lon}`) ?? ""];
      return e ? [[`${b.lat},${b.lon}`, e] as const] : [];
    })),
    [shortlisted, project.buildingEdits, recKeyByLatLon],
  );

  const componentRecs = useMemo(
    () => recommendComponents(recBuildings, project.facadeDefects ?? {}, project.buildingHistory ?? {},
      { useBbrTargets: project.country === "Sweden" || project.country == null }),
    [recBuildings, project.facadeDefects, project.buildingHistory, project.country],
  );
  const scopeOverrides = project.renovationScopeOverrides ?? {};
  const components = useMemo(
    () => effectiveScope(componentRecs, scopeOverrides),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [componentRecs, JSON.stringify(scopeOverrides)],
  );
  // Steps 2, 5 and the report still read the scope from the store.
  useEffect(() => {
    if (components.join("|") !== project.renovationEnvelopeComponents.join("|")) {
      setProject({ renovationEnvelopeComponents: components });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [components]);
  const lineItems = useMemo(() => lineItemsFor(components), [components]);

  /* What's actually in scope decides which Step-4 sections render. "Heating
     system" has no envelope line item, so a heating-only scope has an empty
     lineItems — in that case we hide the whole envelope flow (design configs,
     packages, Pareto optimizer, results) and show only the HVAC comparison.
     Conversely the HVAC panel appears only when heating is in scope. */
  const hasEnvelope = lineItems.length > 0;
  const hasHeating  = components.includes("Heating system");

  // A U-value recorded for a past renovation (Step 2) is today's value, so it
  // replaces the era-typical one everywhere Step 4 reads "current U": the
  // optimiser's starting point, "add to existing" build-ups and the hints.
  const geometries = useMemo(
    () => shortlisted.map((b) => {
      const g = resolveBuildingGeometry(b);
      if (!g) return null;
      const key = recKeyByLatLon.get(`${b.lat},${b.lon}`);
      const rec = key ? recordedUForSimulation(project.buildingHistory?.[key], "use_cat" in b ? b.use_cat : b.building_use) : undefined;
      if (!rec) return g;
      const cur = g.currentU ?? { wall: null, roof: null, win: null, floor: null };
      return {
        ...g,
        tabulaUWall: rec.wall ?? g.tabulaUWall, tabulaURoof: rec.roof ?? g.tabulaURoof,
        tabulaUWin: rec.win ?? g.tabulaUWin, tabulaUFloor: rec.floor ?? g.tabulaUFloor,
        currentU: { wall: rec.wall ?? cur.wall, roof: rec.roof ?? cur.roof, win: rec.win ?? cur.win, floor: rec.floor ?? cur.floor },
      };
    }).filter((g): g is ResolvedBuildingGeometry => g !== null),
    [shortlisted, recKeyByLatLon, project.buildingHistory]
  );

  // The 3D viewer's saved glazing estimate per building...
  const [viewerWwrByIndex, setWwrByIndex] = useState<Record<number, WWRRecord | null>>({});
  // ...overridden by the Step 2 façade-photo glazing where there is some, so
  // window areas priced here match the glazing the packages are simulated with.
  const wwrByIndex = useMemo<Record<number, WWRRecord | null>>(() => Object.fromEntries(
    geometries.map((g, i) => {
      const key = recKeyByLatLon.get(`${g.lat},${g.lon}`);
      return [i, wwrRecordWithPhotos(g, viewerWwrByIndex[i] ?? null, key ? project.facadeWwr?.[key] : undefined)] as const;
    })), [geometries, recKeyByLatLon, viewerWwrByIndex, project.facadeWwr]);
  const [manualOverrides, setManualOverrides] = useState<Record<string, number>>({});
  const [boverketByComponent, setBoverketByComponent] = useState<Record<string, BoverketResource[]>>({});
  const [activeItemKey, setActiveItemKey] = useState<string>(lineItems[0]?.key ?? "");
  // Kept for the UK tier flow and for scoping the optimizer's candidate set; the
  // Sweden package flow is driven by the saved configuration library instead.
  const [draftSelection, setDraftSelection] = useState<Record<string, string[]>>({});
  // How many packages the current selection will generate (product of counts).
  const packageCombos = useMemo(() => {
    const withSel = lineItems.filter((li) => (draftSelection[li.key]?.length ?? 0) > 0);
    return withSel.reduce((n, li) => n * (draftSelection[li.key]?.length ?? 1), withSel.length ? 1 : 0);
  }, [lineItems, draftSelection]);
  /* ── Configuration library ────────────────────────────────────────────────
     Named build-ups the user designs per component. Packages are the cartesian
     product across components that have at least one configuration. */
  // Build-from-layers leads: composing an assembly from real layers (with a live
  // U-value) is the honest way to design a retrofit; the catalogue is the "or
  // pick a ready-made assembly" fallback. Windows/doors can't be layer-composed,
  // so effectiveDraftMode below falls back to catalogue for them.
  const [draftMode, setDraftMode] = useState<"layers" | "catalogue">("catalogue");
  const [draftLayers, setDraftLayers] = useState<AssemblyLayer[]>([]);
  const [draftName, setDraftName] = useState("");
  const [excludedCombos, setExcludedCombos] = useState<Set<string>>(new Set());

  const [ukArchetype, setUkArchetype] = useState<TabulaArchetypeGB | null>(null);
  const [ukTier, setUkTier] = useState<RefurbTierKey | null>(null);
  // Live day-ahead spot price (SE) for the optimizer's operating-cost term;
  // falls back to the documented assumption value if the feed is unavailable.
  const [livePriceSek, setLivePriceSek] = useState<number | null>(null);
  // UK: price-cap retail tariffs for the city's region (Octopus Energy API), GBP/kWh incl. VAT.
  const [ukTariffs, setUkTariffs] = useState<(UkRetailTariffs & { zone: string | null }) | null>(null);
  const [packageName, setPackageName] = useState("");
  const [expandedPkg, setExpandedPkg] = useState<string | null>(null);
  // Which Step 4 view is open: 1 Materials & packages · 2 Optimisation ·
  // 3 Results · 4 Systems, picked from the bar at the top of the step.
  // Coming BACK from Step 5 reopens the view the user left from (saved by
  // handleSaveAndContinue); arriving from Step 3 opens the first view.
  const firstView = hasEnvelope ? 1 : hasHeating ? 4 : 3;
  const [openStage, setOpenStage] = useState<number | null>(() => {
    try {
      const v = sessionStorage.getItem("step4.returnView");
      return v ? Number(v) : firstView;
    } catch { return firstView; }
  });
  // Consumed once (in an effect: StrictMode runs state initialisers twice).
  useEffect(() => { try { sessionStorage.removeItem("step4.returnView"); } catch { /* ignore */ } }, []);
  const justRanRef = useRef(false);
  const [discountOpen, setDiscountOpen] = useState(false);
  // Results can be read two ways: by package (portfolio aggregate per design) or
  // by building (every address as a row, baseline next to each package so you can
  // compare a single building across all designs). The matrix is what a user means
  // by "show me each building by name and how each package changes it".
  const [resultView, setResultView] = useState<"package" | "building">("package");
  // A ref, not state: React StrictMode double-invokes effects in dev without
  // an intervening re-render, so a useState guard here would let both
  // invocations see the same stale "not yet initialized" value and both
  // submit a baseline batch. A ref mutation is synchronous and immediately
  // visible to the second invocation.
  const initializedRef = useRef(false);
  const pollHandles = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  /* At most MAX_PARALLEL_SUBMITS batches in flight (2026-11-27). The RC model
     runs inside the one backend process, so 15 batches at once are not faster
     than 2 at a time (8 parallel: ~40 s each vs ~9 s alone) - they only pile up
     long requests in the browser, which then starts rejecting the status polls
     and the packages were marked failed although every run had finished. */
  const submitSlots = useRef<{ active: number; queue: (() => void)[] }>({ active: 0, queue: [] });
  const acquireSubmitSlot = () => new Promise<void>((resolve) => {
    const s = submitSlots.current;
    if (s.active < MAX_PARALLEL_SUBMITS) { s.active++; resolve(); }
    else s.queue.push(() => { s.active++; resolve(); });
  });
  const releaseSubmitSlot = () => {
    const s = submitSlots.current;
    s.active = Math.max(0, s.active - 1);
    s.queue.shift()?.();
  };

  const packages = project.renovationCalcPackages;

  // Which building(s) a new package applies to: "all" or a specific index.
  // Entries carry the ORIGINAL building index so per-building lookups (wwr,
  // cost/carbon) stay correct even when a package targets a single building.
  // Which buildings a package is built for: every building in the Step 3
  // shortlist, or one of them. Chosen in 4.1 next to the assemblies, because it
  // changes what the quantities and costs below refer to.
  const [targetIdx, setTargetIdxRaw] = useState<number | "all">("all");
  /* Packages are designed one building at a time by default (2026-11-24): a
     single "all buildings" package was optimised on the first building only,
     so a 1960s block and a 2000s house got the same recommendation. "All
     buildings" stays available as a shortcut. Large shortlists start on "all"
     so nobody has to click through dozens of buildings. */
  const targetTouched = useRef(false);
  const setTargetIdx = (v: number | "all") => { targetTouched.current = true; setTargetIdxRaw(v); };
  // Default changed 2026-11-24 (user request): "Same package for all" is
  // selected first; designing one building at a time is a click away.

  /* Saved build-ups are per building: the assemblies that suit a 1960s block are
     not the ones that suit its neighbour, and a single shared list meant
     switching building in 4.1 still showed - and still had ticked - the previous
     building's configurations. "All buildings" keeps its own set. */
  // Restored from the project, and written back on every change: they used to
  // live only in this page, so leaving Step 4 and returning wiped every saved
  // build-up and only the already-simulated packages survived.
  const [configsByBuilding, setConfigsByBuilding] = useState<Record<string, ComponentConfig[]>>(
    () => (useWizardStore.getState().project.renovationConfigs ?? {}) as Record<string, ComponentConfig[]>);
  useEffect(() => {
    setProject({ renovationConfigs: configsByBuilding });
  }, [configsByBuilding]); // eslint-disable-line react-hooks/exhaustive-deps
  const cfgKey = targetIdx === "all" ? "all" : String(targetIdx);
  /* Stable identity matters here: `?? []` handed back a NEW array on every
     render for a building with no saved configs, which invalidated every memo
     downstream — including the optimizer's `input`. Its effect keys off that
     object, so the Pareto front was re-requested (after a 450 ms debounce) on
     each render, making the curve slow to settle and the Run button feel like it
     needed several clicks while the tree re-rendered underneath it. */
  /* A building with no build-ups of its own starts from the ones already saved
     (for all buildings, else for another building), so moving to the next
     building does not mean picking every material again. Its first edit makes
     them its own copy. The optimiser still runs on THIS building's areas,
     U-values and baseline, so the recommendation differs per building. */
  const inheritedFrom = (prev: Record<string, ComponentConfig[]>, key: string): string | null => {
    if (key === "all" || (prev[key]?.length ?? 0) > 0) return null;
    if ((prev.all?.length ?? 0) > 0) return "all";
    return Object.keys(prev).find((k) => k !== key && (prev[k]?.length ?? 0) > 0) ?? null;
  };
  const configsSource = inheritedFrom(configsByBuilding, cfgKey);
  const configs = useMemo(
    () => configsByBuilding[cfgKey]?.length ? configsByBuilding[cfgKey]!
      : configsSource ? configsByBuilding[configsSource]! : EMPTY_CONFIGS,
    [configsByBuilding, cfgKey, configsSource],
  );
  const setConfigs = (updater: ComponentConfig[] | ((prev: ComponentConfig[]) => ComponentConfig[])) =>
    setConfigsByBuilding((prev) => {
      const src = inheritedFrom(prev, cfgKey);
      const cur = prev[cfgKey]?.length ? prev[cfgKey]! : src ? prev[src]! : [];
      const next = typeof updater === "function" ? updater(cur) : updater;
      // A no-op update (e.g. the carbon refresh below finding nothing to change)
      // must not turn inherited build-ups into this building's own copy.
      if (next === cur) return prev;
      return { ...prev, [cfgKey]: next };
    });
  type GeoEntry = { g: ResolvedBuildingGeometry; idx: number };
  const allEntries: GeoEntry[] = useMemo(() => geometries.map((g, i) => ({ g, idx: i })), [geometries]);
  const targetEntries: GeoEntry[] = targetIdx === "all" ? allEntries : (geometries[targetIdx] ? [{ g: geometries[targetIdx]!, idx: targetIdx }] : allEntries);
  const targetSuffix = () => targetIdx === "all" ? "" : ` · ${geometries[targetIdx]?.address ?? t("Building {n}", { n: targetIdx + 1 })}`;

  const stopPoll = useCallback((packageId: string) => {
    const h = pollHandles.current[packageId];
    if (h) { clearInterval(h); delete pollHandles.current[packageId]; }
  }, []);

  const pollBatch = useCallback((packageId: string, batchId: string) => {
    stopPoll(packageId);
    let consecutiveErrors = 0;
    // One status request at a time per package: a 1 s interval that fired
    // regardless stacked hundreds of pending requests while the backend was busy.
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const status = await api.simulationBatchStatus(batchId);
        consecutiveErrors = 0;
        setProject({
          renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) => {
            if (p.id !== packageId) return p;
            return {
              ...p,
              buildings: p.buildings.map((b, i) => {
                const row = status.buildings[i];
                if (!row) return b;
                return {
                  ...b,
                  status: (row.status as RenovationCalcBuildingResult["status"]) ?? b.status,
                  heatingKwhM2Yr: row.results?.heating_kwh_m2_yr ?? b.heatingKwhM2Yr,
                  coolingKwhM2Yr: row.results?.cooling_kwh_m2_yr ?? b.coolingKwhM2Yr,
                  // Same basis as the Step 3 baseline (utils/energyTotals): Sweden
                  // leaves household/business electricity out of the total.
                  totalKwhM2Yr: reportedTotalKwhM2(row.results, useWizardStore.getState().project.country) ?? b.totalKwhM2Yr,
                  totalGasKwh: row.results?.total_gas_kwh ?? b.totalGasKwh ?? null,
                  floorAreaM2: row.results?.total_floor_area_m2 ?? b.floorAreaM2 ?? null,
                  dwellings: row.results?.dwellings ?? b.dwellings ?? null,
                  error: row.error ?? b.error,
                };
              }),
            };
          }),
        });
        // Stop on "nothing is still in flight" rather than on an explicit
        // completed/failed list - an unrecognised status from the backend would
        // otherwise poll (and spin) forever.
        if (status.buildings.every((b) => b.status !== "queued" && b.status !== "running")) {
          stopPoll(packageId);
        }
      } catch (err) {
        // A hiccup or two is normal and worth riding out, but a batch the
        // backend no longer knows about (404 after the sim database was reset)
        // never recovers - polling it forever just spins the Status column with
        // no way for the user to tell anything is wrong. Surface it instead.
        // A 404 means the batch is gone (Retry re-runs it); anything else is a
        // connection problem and Retry reconnects to the same batch.
        if (++consecutiveErrors >= 5) {
          stopPoll(packageId);
          const gone = /^API 404/.test((err as Error)?.message ?? "");
          setProject({
            renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
              p.id !== packageId ? p : {
                ...p,
                buildings: p.buildings.map((b) => isBuildingSettled(b) ? b : {
                  ...b, status: "failed" as const,
                  error: translate(gone ? BATCH_GONE_MSG : LOST_CONTACT_MSG),
                }),
              }
            ),
          });
        }
      } finally {
        inFlight = false;
      }
    };
    tick();
    pollHandles.current[packageId] = setInterval(tick, 1000);   // was 4 s, on a ~5 s run
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopPoll]);

  const submitBatch = useCallback(async (packageId: string, overrides: Record<string, number>, packageLabel: string | undefined, entries: GeoEntry[]) => {
    // Waiting for a free slot counts as queued, so the row spins and the
    // progress banner counts it, instead of reading "not run".
    setProject({
      renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
        p.id === packageId ? { ...p, buildings: p.buildings.map((b) => ({ ...b, status: "queued" as const, error: null })) } : p
      ),
    });
    await acquireSubmitSlot();
    try {
      // Which components this package replaces (windows; "replace"-mode build-ups),
      // read from the package itself - every caller stores it before submitting.
      const pkgSel = useWizardStore.getState().project.renovationCalcPackages.find((p) => p.id === packageId)?.selections;
      const replace = pkgSel ? replacedComponents(pkgSel) : [];
      const { batch_id } = await api.simulationBatchSubmit({
        country: COUNTRY,
        ...(isUK || isBE ? {} : { city_id: seCityId(project.city) }),
        // Recorded renovations describe the building today, so every package is
        // simulated on top of them (the backend applies a package's own U last).
        buildings: entries.map(({ g }) => {
          const key = recKeyByLatLon.get(`${g.lat},${g.lon}`);
          const st = useWizardStore.getState().project;
          const recorded = key ? recordedUForSimulation(st.buildingHistory?.[key], useCatAt(st, g.lat, g.lon)) : undefined;
          // Step 2 table corrections (floors, height, U-values …) for this building.
          const edits = editsByLatLon.get(`${g.lat},${g.lon}`);
          // Glazing read from this building's Street View / uploaded façade photos
          // (Step 2), exactly as the Step 3 baseline sends it - otherwise every
          // package ran on default glazing and its saving was measured against a
          // baseline with different windows.
          const measured = key ? st.facadeWwr?.[key] : undefined;
          const wwrBy = Object.fromEntries(Object.entries(measured ?? {}).map(([dir, v]) => [dir, v!.wwr]));
          return { lat: g.lat, lon: g.lon, address: g.address,
            ...(Object.keys(wwrBy).length ? { wwr_by_orientation: wwrBy } : {}),
            ...(recorded ? { recorded_u: recorded } : {}), ...(edits ? { edits } : {}) };
        }),
        package_id: packageId, package_label: packageLabel ?? null,
        ...overrides,
        ...(replace.length ? { replace_components: replace } : {}),
      });
      // Flip the rows to "queued" in the SAME update that stores the batch id.
      // Leaving them "idle" opened a hole: if the tab closed before the first
      // poll landed, the resume-on-mount check (which looked for queued/running)
      // skipped the package and nothing ever polled it again - the batch would
      // finish in EPSM while the Results row span forever.
      setProject({
        renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
          p.id === packageId
            ? { ...p, batchId: batch_id, buildings: p.buildings.map((b) => ({ ...b, status: "queued" as const })) }
            : p
        ),
      });
      pollBatch(packageId, batch_id);
    } catch (err) {
      setProject({
        renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
          p.id === packageId
            ? { ...p, buildings: p.buildings.map((b) => ({ ...b, status: "failed" as const, error: (err as Error).message })) }
            : p
        ),
      });
    } finally {
      releaseSubmitSlot();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometries, isUK, isBE, pollBatch]);

  function makeBuildingRows(
    entries: GeoEntry[],
    costCarbonFor?: (g: ResolvedBuildingGeometry, i: number) => { costSEK: number | null; carbonKgCO2e: number | null }
  ): RenovationCalcBuildingResult[] {
    return entries.map(({ g, idx }) => {
      const cc = costCarbonFor ? costCarbonFor(g, idx) : { costSEK: null, carbonKgCO2e: null };
      return {
        address: g.address ?? `Building ${idx + 1}`, lat: g.lat, lon: g.lon, status: "idle",
        heatingKwhM2Yr: null, coolingKwhM2Yr: null, totalKwhM2Yr: null,
        costSEK: cc.costSEK, carbonKgCO2e: cc.carbonKgCO2e, error: null,
      };
    });
  }

  /** Copy Step 3's finished baseline across when it covers these buildings.
   *  Returns false when there is nothing to copy. Never submits anything. */
  const seedBaselineFromStep3 = useCallback(() => {
    if (geometries.length === 0) return false;
    const entries = geometries.map((g, i) => ({ g, idx: i }));

    // Prefer Step 3 baseline results — they're already simulated; no need to
    // re-submit a new EPSM batch. Match by position (Step 3 iterates the same
    // geometry list in the same order).
    const step3 = useWizardStore.getState().project.renovationBaselineResults;
    // Matched by COORDINATES, not position: Step 3's list is not always in the
    // geometry order (incremental runs merge rows), and a positional match gave
    // a building its neighbour's baseline (16A showed 12A's 140.5 instead of
    // its own 117.4). Position is only the fallback for rows without coordinates.
    const step3For = (g: ResolvedBuildingGeometry, idx: number) =>
      step3?.find((r) => r.lat != null && r.lon != null && Math.abs(r.lat - g.lat) < 1e-6 && Math.abs(r.lon - g.lon) < 1e-6)
      ?? (step3?.some((r) => r.lat != null) ? undefined : step3?.[idx]);
    if (step3 && step3.length === geometries.length && entries.every(({ g, idx }) => step3For(g, idx))) {
      const pkg: RenovationCalcPackage = {
        id: "baseline", name: "Baseline (as-built)", color: "rgba(255,255,255,0.4)", isBaseline: true,
        selections: {}, batchId: null,
        buildings: entries.map(({ g, idx }) => {
          const r = step3For(g, idx);
          return {
            address: g.address ?? `Building ${idx + 1}`,
            lat: g.lat, lon: g.lon,
            status: "completed" as const,
            heatingKwhM2Yr: r?.heating ?? null,
            coolingKwhM2Yr: r?.cooling ?? null,
            totalKwhM2Yr: r?.energyUse ?? null,
            floorAreaM2: r?.heatedAreaM2 ?? null,
            costSEK: null, carbonKgCO2e: null, error: null,
          };
        }),
      };
      setProject({ renovationCalcPackages: [...useWizardStore.getState().project.renovationCalcPackages.filter((p) => p.id !== "baseline"), pkg] });
      return true;
    }
    return false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometries]);

  /** Explicit user action only - this is what starts an EnergyPlus batch. */
  const submitBaseline = useCallback(() => {
    if (geometries.length === 0) return;
    const entries = geometries.map((g, i) => ({ g, idx: i }));

    // Submits a fresh EPSM batch — only ever reached from the Run button.
    const pkg: RenovationCalcPackage = {
      id: "baseline", name: "Baseline (as-built)", color: "rgba(255,255,255,0.4)", isBaseline: true,
      selections: {}, batchId: null, buildings: makeBuildingRows(entries),
    };
    setProject({ renovationCalcPackages: [...useWizardStore.getState().project.renovationCalcPackages.filter((p) => p.id !== "baseline"), pkg] });
    submitBatch("baseline", {}, undefined, entries);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometries, submitBatch]);

  /* ── fetch WWR (per building) + Boverket/TABULA data + submit baseline ── */
  useEffect(() => {
    if (geometries.length === 0 || initializedRef.current) return;
    initializedRef.current = true;

    Promise.all(
      geometries.map((g) => api.lookupWWR(g.lat, g.lon).then((r) => (r.found ? r.record : null)).catch(() => null))
    ).then((records) => setWwrByIndex(Object.fromEntries(records.map((r, i) => [i, r] as const))));

    if (isUK || isBE) {
      (isBE ? loadBeArchetypes() : loadUkArchetypes()).then((archetypes) => {
        // tabulaPeriodUsed (not tabulaPeriod) always carries whichever period actually
        // drove the backend's own TABULA lookup - real known year OR an EHS-sampled
        // era - so this matches the SAME archetype the building's as-built u-values
        // came from, rather than falling back to an arbitrary one when the era was
        // sampled (the common case - tabulaPeriod itself stays null for those).
        const g0 = geometries[0]!;
        setUkArchetype(findUkArchetype(archetypes, g0.useCat, g0.tabulaPeriodUsed ?? g0.tabulaPeriod,
          { u_wall: g0.tabulaUWall, u_roof: g0.tabulaURoof, u_window: g0.tabulaUWin, u_floor: g0.tabulaUFloor }));
      }).catch(() => { /* no archetype match available */ });
    } else {
      const uniqueComponents = Array.from(new Set(lineItems.map((li) => li.boverketComponent)));
      Promise.all(uniqueComponents.map((c) => api.boverketMaterials(c).then((res) => [c, res] as const).catch(() => [c, []] as const)))
        .then((pairs) => setBoverketByComponent(Object.fromEntries(pairs)));
    }

    const existing = useWizardStore.getState().project.renovationCalcPackages;
    const baseline = existing.find((p) => p.isBaseline);
    // A baseline carried over from an earlier visit can be stranded: no batchId
    // to poll and rows still missing results. Nothing would ever move it, so the
    // status column spun indefinitely. Re-seed it - from Step 3's results if they
    // exist by now, otherwise a fresh EPSM batch.
    const stranded = baseline != null && baseline.batchId === null
      && baseline.buildings.some((b) => b.totalKwhM2Yr == null && b.status !== "failed");
    // A baseline copied from Step 3 (no batch of its own) is re-copied on every
    // visit, so one seeded by the old positional match corrects itself.
    if (!baseline || stranded || baseline.batchId === null) {
      // Reusing Step 3's finished numbers is free; STARTING a batch is not, and
      // must never happen just because the page was opened. The fallback that
      // submits one now sits behind the explicit "Run baseline" button below.
      seedBaselineFromStep3();
    }
    // A package still waiting for a submit slot when the page was left was never
    // sent: show it as not run (its Simulate / retry button) instead of a
    // spinner nothing will ever stop.
    const waiting = useWizardStore.getState().project.renovationCalcPackages
      .filter((p) => !p.isBaseline && !p.batchId && p.buildings.some(isBuildingRunning));
    if (waiting.length) {
      const ids = new Set(waiting.map((p) => p.id));
      setProject({
        renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
          ids.has(p.id) ? { ...p, buildings: p.buildings.map((b) => isBuildingRunning(b) ? { ...b, status: "idle" as const } : b) } : p),
      });
    }
    // Resume polling for every package with a live batch that has not settled.
    // Keyed on "not settled" rather than "queued || running" so a package left
    // in any other in-between state still gets picked back up - the backend only
    // reconciles finished EPSM results while this endpoint is being polled, so a
    // package nobody polls stays queued in the database indefinitely.
    for (const pkg of existing) {
      if (pkg.batchId && pkg.buildings.some((b) => !isBuildingSettled(b) && b.status !== "failed")) {
        pollBatch(pkg.id, pkg.batchId);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometries.length]);

  useEffect(() => {
    const handles = pollHandles.current;
    return () => { Object.values(handles).forEach(clearInterval); };
  }, []);

  useEffect(() => {
    let active = true;
    if (isUK) {
      api.energyPrice("gb", project.city).then((r) => {
        if (!active || !r.retail) return;
        setUkTariffs({
          electricityGbpPerKwh: r.retail.electricity.unit_gbp_per_kwh,
          gasGbpPerKwh: r.retail.gas.unit_gbp_per_kwh,
          zone: r.zone ?? null,
        });
      }).catch(() => {});
    } else if (!isBE) {
      api.energyPrice("se").then((r) => {
        if (active && r.live && r.average_price != null) setLivePriceSek(r.average_price);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [isUK, isBE, project.city]);
  const ukHvac = useMemo(() => (isUK ? ukHvacCatalogue(ukTariffs) : undefined), [isUK, ukTariffs]);

  /* ── derived: items/areas/recommendations for the active line item (Sweden only) ── */
  const activeItem = lineItems.find((li) => li.key === activeItemKey) ?? lineItems[0];
  // Supplier discount the owner gets off catalogue material prices — deducted from
  // every material cost downstream (picker display, saved configs, packages, optimizer)
  // because we discount the catalogue at the source here.
  const discountMul = 1 - Math.min(90, Math.max(0, project.supplierDiscountPct || 0)) / 100;
  const discountItems = (items: WikellsItem[]) =>
    project.supplierDiscountPct ? items.map((it) => ({ ...it, costSEK: it.costSEK != null ? it.costSEK * discountMul : it.costSEK })) : items;
  /* Everything in the picker describes the building selected in 4.1: its
     quantities, its as-built U, and therefore its recommendations. "All
     buildings" uses the first as the representative one. */
  const pickedIdx = targetIdx === "all" ? 0 : targetIdx;
  const pickedGeo = geometries[pickedIdx] ?? geometries[0] ?? null;
  /* Sweden picks complete Wikells assemblies. The UK and Belgium pick from their
     own materials catalogues, turned into options for THIS building: the
     insulation added to its current U, priced and carbon-rated per m² from the
     workbook (config/materialCatalogue.ts). Same item shape, so everything
     downstream - picker, recommendations, build-ups, packages - is shared. */
  const catalogueFor = (li: AreaLineItem): WikellsItem[] =>
    isUK || isBE
      ? catalogueAssembliesFor(isUK ? "gb" : "be", li.key, baselineUForKey(li.key, pickedGeo))
      : itemsForLineItem(li);
  const activeCatalogue = activeItem ? discountItems(catalogueFor(activeItem)) : [];
  // UK / Belgium layer builder: the catalogue's materials plus this building's
  // existing construction as the first layer (config/materialCatalogue.ts).
  const layerCountry = isUK ? "gb" as const : isBE ? "be" as const : null;
  const activeLayerKind = activeItem ? kindForKey(activeItem.key) : null;
  /* Two ways to renovate a wall/roof/floor, in every country: ADD to what is
     there (the existing construction is the first layer, so the U includes it),
     or REPLACE it with a new build-up (U from the new layers alone). Both reach
     EnergyPlus as that component's U; "replace" also lifts the UK/BE clamp. */
  const [layerMode, setLayerMode] = useState<"add" | "replace">("add");
  // A vertical extension's walls/roof/floor are NEW - there is nothing to add to,
  // so the add/replace choice does not apply: always built from new layers.
  const isNewBuild = !!activeItem?.key.startsWith("VertExt::");
  const effLayerMode: "add" | "replace" = isNewBuild ? "replace" : layerMode;
  // A draft begun on an existing component carries its "existing construction"
  // layer; a new storey has none, so drop it on switching there.
  useEffect(() => {
    if (isNewBuild) setDraftLayers((ls) => ls.some((l) => l.materialId === EXISTING_LAYER_ID)
      ? ls.filter((l) => l.materialId !== EXISTING_LAYER_ID) : ls);
  }, [isNewBuild]);
  // Sweden: the Wikells material register - its products as layers and a price per layer.
  const wikellsLayers = useWikellsLayers();
  const activeLayerMaterials = useMemo(
    () => (activeItem && activeLayerKind
      ? layerMaterialsFor(layerCountry ?? "se", activeLayerKind, baselineUForKey(activeItem.key, pickedGeo), effLayerMode, wikellsLayers?.materials)
      : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layerCountry, activeItem?.key, activeLayerKind, pickedGeo, effLayerMode, wikellsLayers]);
  const activeBoverket = activeItem ? (boverketByComponent[activeItem.boverketComponent] ?? []) : [];

  const activeRecommendations = useMemo(
    () => (activeItem ? recommendationsForLineItem(activeCatalogue, activeBoverket, project.selectedKpis, baselineUForKey(activeItem.key, pickedGeo)) : {}),
    // pickedGeo included: the recommendations are scored against THAT building's
    // as-built U, so they must recompute when the 4.1 selection changes.
    [activeItem, activeCatalogue, activeBoverket, project.selectedKpis, pickedGeo]
  );
  const activeQuantity = activeItem && pickedGeo
    ? computeAreaForLineItem(activeItem, pickedGeo, wwrByIndex[pickedIdx] ?? null, manualOverrides)
    : null;

  const itemByCode = useMemo(() => {
    const mul = 1 - Math.min(90, Math.max(0, project.supplierDiscountPct || 0)) / 100;
    const all = lineItems.flatMap((li) =>
      catalogueFor(li).map((it) => ({ ...it, costSEK: it.costSEK != null ? it.costSEK * mul : it.costSEK })));
    return Object.fromEntries(all.map((i) => [i.code, i]));
    // catalogueFor depends on the country and (UK/BE) on the picked building's U.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineItems, project.supplierDiscountPct, isUK, isBE, pickedGeo]);

  const boverketAll = useMemo(() => Object.values(boverketByComponent).flat(), [boverketByComponent]);

  // Sweden: embodied carbon is A1–A5 since 2026-10-16 (was A1–A3). Configurations
  // store their carbon when saved, so bring older ones - and any saved before the
  // Boverket rows loaded - up to date once the data is here. UK/BE keep A1–A3.
  useEffect(() => {
    if (isUK || isBE || boverketAll.length === 0) return;
    setConfigs((cs) => {
      let changed = false;
      const next = cs.map((c) => {
        const v = c.source === "layers" && c.layers?.length
          ? computeAssemblyCarbon(c.layers, boverketAll).total
          : c.source === "catalogue" && c.wikellsCode && itemByCode[c.wikellsCode]
            ? estimateCarbon(itemByCode[c.wikellsCode]!, boverketAll).value
            : undefined;
        if (v === undefined || v === null || (c.carbonPerM2 != null && Math.abs(v - c.carbonPerM2) < 0.05)) return c;
        changed = true;
        return { ...c, carbonPerM2: Math.round(v * 10) / 10 };
      });
      return changed ? next : cs;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boverketAll, isUK, isBE]);


  /* ── Configuration library: save / delete / derive packages ─────────────── */
  const allItems = useMemo(() => Object.values(itemByCode), [itemByCode]);

  function saveCatalogueConfig(code: string) {
    if (!activeItem) return;
    const it = itemByCode[code];
    if (!it) return;
    // Sweden: an existing wall/roof/floor can take the Wikells assembly ON TOP of
    // what is there (Add) or be replaced by it (Replace) - the switch above the
    // list. UK/BE catalogue options are insulation measures, always added; windows
    // and new-storey items are always new.
    const kind = kindForKey(activeItem.key);
    const seChoice = !isUK && !isBE && !isNewBuild && kind != null;
    const mode: "add" | "replace" = activeItem.key === "Windows" || isNewBuild ? "replace"
      : (isUK || isBE) ? "add" : seChoice ? layerMode : "replace";
    const uValue = seChoice && mode === "add"
      ? uAddedToExisting(baselineUForKey(activeItem.key, pickedGeo), it.uValue, kind!)
      : (it.uValue ?? null);
    setConfigs((cs) => [...cs, {
      id: `cfg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      componentKey: activeItem.key,
      name: draftName.trim() || (seChoice && mode === "add" ? `+ ${matShort(it)}` : matShort(it)),
      source: "catalogue", wikellsCode: code,
      // Price and carbon are the assembly's own in both modes (no demolition cost);
      // the mode changes only the U-value and so the energy.
      mode,
      uValue,
      // A UK/BE material with no price in the catalogue stays "cost —", never free.
      costPerM2: (it as CatalogueAssembly).costMissing ? null : (it.costSEK ?? null),
      carbonPerM2: estimateCarbon(it, boverketAll).value ?? null,
    }]);
    setDraftName("");
  }

  function saveLayerConfig() {
    if (!activeItem) return;
    const kind = kindForKey(activeItem.key);
    if (!kind || draftLayers.length === 0) return;
    // UK / Belgium: layers come from the country catalogue and are priced and
    // carbon-rated layer by layer from it (structural layers in "replace" mode are
    // not in the workbook and are listed as such).
    const verb = effLayerMode === "add" ? "+" : t("new");
    if (layerCountry && activeLayerMaterials) {
      const byId = Object.fromEntries(activeLayerMaterials.map((m) => [m.id, m]));
      const u = computeAssemblyU(draftLayers, kind, byId);
      const cc = catalogueLayerCostCarbon(layerCountry, draftLayers);
      const added = draftLayers.filter((l) => byId[l.materialId]?.category === "insulation")
        .map((l) => `${l.thicknessMm} mm ${byId[l.materialId]!.label.toLowerCase()}`).join(" + ") || t("custom");
      setConfigs((cs) => [...cs, {
        id: `cfg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        componentKey: activeItem.key,
        name: draftName.trim() || `${verb} ${added} · U ${u.uValue?.toFixed(2) ?? "—"}`,
        source: "layers", layers: draftLayers, uValue: u.uValue, mode: effLayerMode,
        costPerM2: cc.costPerM2, carbonPerM2: cc.carbonPerM2,
        carbonUnmatched: [...cc.unpriced.map((n) => `${n} (${t("no price")})`), ...cc.noCarbon.map((n) => `${n} (${t("no carbon")})`)],
      }]);
      setDraftLayers([]); setDraftName("");
      return;
    }
    // Sweden: U from the stack (with the existing construction in "add" mode);
    // carbon per layer from Boverket (the existing layer adds none).
    const byIdSE = activeLayerMaterials ? Object.fromEntries(activeLayerMaterials.map((m) => [m.id, m])) : undefined;
    const u = computeAssemblyU(draftLayers, kind, byIdSE);
    const carbon = computeAssemblyCarbon(draftLayers, boverketAll);
    // Cost (2026-12-04): each NEW layer from the Wikells material register at its
    // thickness, incl. Wikells' overhead on labour (config/wikellsLayers.ts). The
    // existing construction is excluded, so the same materials cost the same whether
    // added or used to rebuild; add/replace changes U and energy only. Only when the
    // register is not on the server: the nearest REAL Wikells assembly, as before.
    const newLayers = draftLayers.filter((l) => l.materialId !== EXISTING_LAYER_ID);
    const layerCost = wikellsLayersCost(newLayers, wikellsLayers);
    const uNew = newLayers.length ? computeAssemblyU(newLayers, kind, byIdSE).uValue : null;
    const cost = layerCost.costPerM2 == null ? nearestWikellsAssembly(uNew, kind, allItems) : null;
    // Name the actual insulation (mineral wool, EPS, wood fibre …) not a generic
    // "mm ins." — with look-alike U-values the material is what tells packages apart.
    const insLayers = draftLayers.filter((l) => l.materialId.startsWith("mw_")
      || ["eps", "xps", "pir", "cellulose", "wood_fibre"].includes(l.materialId)
      || (l.materialId.startsWith("wk:") && MATERIAL_BY_ID[l.materialId]?.category === "insulation"));
    const insName = insLayers.length
      ? insLayers.map((l) => `${l.thicknessMm} mm ${(MATERIAL_BY_ID[l.materialId]?.label ?? t("insulation")).toLowerCase()}`).join(" + ")
      : t("custom");
    setConfigs((cs) => [...cs, {
      id: `cfg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      componentKey: activeItem.key,
      name: draftName.trim() || `${verb} ${insName} · U ${u.uValue?.toFixed(2) ?? "—"}`,
      source: "layers", layers: draftLayers, uValue: u.uValue, mode: effLayerMode,
      costPerM2: layerCost.costPerM2 ?? cost?.costSEK ?? null, costFromCode: cost?.code, costDeltaU: cost?.deltaU,
      costFromLayers: layerCost.costPerM2 != null, costApprox: layerCost.approx,
      carbonPerM2: carbon.total,
      carbonUnmatched: [...(layerCost.costPerM2 != null ? layerCost.unpriced.map((n) => `${n} (${t("no Wikells price")})`) : []),
        ...carbon.unmatched.map((n) => `${n} (${t("no Boverket data")})`)],
    }]);
    setDraftLayers([]); setDraftName("");
  }

  const removeConfig = (id: string) => setConfigs((cs) => cs.filter((c) => c.id !== id));

  /** Tick = save this catalogue assembly as a configuration; untick = remove it. */
  function toggleCatalogueConfig(code: string) {
    if (!activeItem) return;
    const existing = configs.find(
      (c) => c.componentKey === activeItem.key && c.source === "catalogue" && c.wikellsCode === code,
    );
    if (existing) removeConfig(existing.id);
    else saveCatalogueConfig(code);
  }

  /** Catalogue codes already saved for the active component — drives the ticks. */
  const activeCatalogueCodes = useMemo(
    () => (activeItem
      ? configs.filter((c) => c.componentKey === activeItem.key && c.source === "catalogue")
               .map((c) => c.wikellsCode!).filter(Boolean)
      : []),
    [configs, activeItem],
  );

  /* Packages = cartesian product across components that have configurations. */
  const configuredComponents = useMemo(
    () => lineItems
      .map((item) => ({ item, cfgs: configs.filter((c) => c.componentKey === item.key) }))
      .filter((x) => x.cfgs.length > 0),
    [lineItems, configs],
  );

  const packageCombosList = useMemo(() => {
    let combos: ComponentConfig[][] = [[]];
    for (const { cfgs } of configuredComponents) {
      combos = combos.flatMap((c) => cfgs.map((cfg) => [...c, cfg]));
    }
    return configuredComponents.length ? combos : [];
  }, [configuredComponents]);

  /** Every building that has saved build-ups, with its own package combinations.
   *  4.1 designs one building at a time; 4.2 has to show the whole picture. */
  const combosByBuilding = useMemo(() => {
    const combosFor = (cfgs: ComponentConfig[]) => {
      const grouped = lineItems
        .map((item) => cfgs.filter((c) => c.componentKey === item.key))
        .filter((a) => a.length > 0);
      if (!grouped.length) return [] as ComponentConfig[][];
      let combos: ComponentConfig[][] = [[]];
      for (const g of grouped) combos = combos.flatMap((c) => g.map((cfg) => [...c, cfg]));
      return combos;
    };
    return Object.entries(configsByBuilding)
      .filter(([, cfgs]) => cfgs.length > 0)
      .map(([key, cfgs]) => ({
        key,
        label: key === "all"
          ? t("All buildings ({n})", { n: geometries.length })
          : geometries[Number(key)]?.address ?? t("Building {n}", { n: Number(key) + 1 }),
        combos: combosFor(cfgs),
      }))
      .filter((b) => b.combos.length > 0);
  }, [configsByBuilding, lineItems, geometries]);

  const totalCombosAllBuildings = combosByBuilding.reduce((n, b) => n + b.combos.length, 0);

  // Stage section refs for auto-scrolling when a view opens
  const stageRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const prevOpenStage = useRef(openStage);

  // (There is no auto-advance between views any more: with four views chosen from
  // the overview, moving the user on its own - which once collapsed the Pareto
  // chart a second after it drew - only ever surprised them. The one deliberate
  // move left is Run → Results.)

  // Auto-scroll to the newly opened stage
  useEffect(() => {
    if (openStage !== prevOpenStage.current) {
      prevOpenStage.current = openStage;
      if (openStage !== null) {
        const el = stageRefs.current[openStage];
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  }, [openStage]);

  const comboKey = (combo: ComponentConfig[]) => combo.map((c) => c.id).join("+");
  const activeCombos = packageCombosList.filter((c) => !excludedCombos.has(comboKey(c)));

  /* ── add a new package ─────────────────────────────────────────────────── */
  const PACKAGE_COLORS = ["#721CB8", "#4ECDC4", "#E8880C", "#2FB477", "#F97316", "#5FA5FF"];

  // Short material label for auto-naming, e.g. "300 blown glass wool".
  function matShort(it?: WikellsItem): string {
    if (!it) return "?";
    return it.description
      .replace(/^(EW |IW |Intermediate floor |Attic floor |Ground floor |Terrace slab )/i, "")
      .replace(/\s+with .*$/i, "")
      .trim()
      .slice(0, 30);
  }

  // Build ONE package per combination of the materials selected across
  // components (cartesian product). Pick 2 walls + 2 roofs → 4 packages, each
  // auto-named from the chosen materials.
  function addPackage() {
    if (geometries.length === 0) return;
    if (isUK || isBE) {
      addUkPackage();
      return;
    }
    const chosen = lineItems
      .map((item) => ({ item, codes: draftSelection[item.key] ?? [] }))
      .filter((c) => c.codes.length > 0);
    if (chosen.length === 0) return;

    let combos: Array<Record<string, string>> = [{}];
    for (const { item, codes } of chosen) {
      combos = combos.flatMap((combo) => codes.map((code) => ({ ...combo, [item.key]: code })));
    }

    const existing = packages.filter((p) => !p.isBaseline).length;
    const prefix = packageName.trim();
    const stamp = Date.now();

    const newPkgs: RenovationCalcPackage[] = combos.map((combo, k) => {
      const selections: Record<string, RenovationCalcSelection> = Object.fromEntries(
        Object.entries(combo).map(([key, code]) => [key, { wikellsCode: code, quantity: 0 } as RenovationCalcSelection]),
      );
      const autoName = chosen.map(({ item }) => matShort(itemByCode[combo[item.key]!])).join(" + ");
      const name = (prefix ? `${prefix} — ${autoName}` : autoName) + targetSuffix();
      const color = PACKAGE_COLORS[(existing + k) % PACKAGE_COLORS.length]!;
      const buildingRows = makeBuildingRows(targetEntries, (g, i) => {
        let costSEK = 0, carbonKgCO2e = 0, any = false;
        for (const { item } of chosen) {
          const sel = selections[item.key];
          if (!sel) continue;
          const quantity = computeAreaForLineItem(item, g, wwrByIndex[i] ?? null, manualOverrides);
          if (quantity == null) continue;
          const wikellsItem = itemByCode[sel.wikellsCode];
          if (wikellsItem) {
            any = true;
            costSEK += wikellsItem.costSEK * quantity;
            carbonKgCO2e += estimateCarbon(wikellsItem, boverketAll).value * quantity;
          }
        }
        return any ? { costSEK: Math.round(costSEK), carbonKgCO2e: Math.round(carbonKgCO2e) } : { costSEK: null, carbonKgCO2e: null };
      });
      return { id: `pkg-${stamp}-${k}-${Math.round(Math.random() * 1e6)}`, name, color, isBaseline: false, selections, batchId: null, buildings: buildingRows };
    });

    setProject({ renovationCalcPackages: [...packages, ...newPkgs] });
    // Pressing Run means "show me the outcome" - open Results and scroll to it,
    // instead of leaving the user on the builder wondering where the run went.
    justRanRef.current = true;
    setOpenStage(3);
    setTimeout(() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    setPackageName("");
    setDraftSelection({});
    newPkgs.forEach((pkg) => submitBatch(pkg.id, overridesFromSeSelections(pkg.selections, itemByCode), pkg.name, targetEntries));
  }

  /** Simulate every selected combination: one EPSM batch per package, across all
   *  targeted buildings. A layer-composed configuration passes its computed U
   *  through `customUValue`, which replaces the catalogue U in the IDF. */
  function simulateAllBuildings() {
    if (!combosByBuilding.length) return;
    const stamp = Date.now();
    let seq = packages.filter((p) => !p.isBaseline).length;
    const newPkgs: RenovationCalcPackage[] = [];
    const entriesFor = (key: string): GeoEntry[] =>
      key === "all" ? allEntries : (geometries[Number(key)] ? [{ g: geometries[Number(key)]!, idx: Number(key) }] : allEntries);

    for (const b of combosByBuilding) {
      const entries = entriesFor(b.key);
      for (const combo of b.combos) {
        const selections: Record<string, RenovationCalcSelection> = Object.fromEntries(
          combo.map((c) => [c.componentKey, {
            wikellsCode: c.wikellsCode ?? "", quantity: 0,
            ...(c.uValue != null ? { customUValue: c.uValue } : {}),
            ...(c.name ? { customLabel: c.name } : {}),
            ...(c.layers ? { layers: c.layers } : {}),
            ...(c.mode ? { mode: c.mode } : {}),
          } as RenovationCalcSelection]),
        );
        const name = `${cleanPkgName(combo.map((c) => c.name).join(" + "))} · ${b.label}`;
        newPkgs.push({
          id: `pkg-${stamp}-${seq}-${Math.round(Math.random() * 1e6)}`,
          name, color: PACKAGE_COLORS[seq % PACKAGE_COLORS.length]!, isBaseline: false,
          selections, batchId: null,
          buildings: makeBuildingRows(entries, (g, i) => configsCostCarbon(combo, g, i)),
        });
        seq++;
      }
    }

    setProject({ renovationCalcPackages: [...packages, ...newPkgs] });
    justRanRef.current = true;
    setOpenStage(3);
    setTimeout(() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    newPkgs.forEach((pkg, k) => {
      const key = combosByBuilding.flatMap((b) => b.combos.map(() => b.key))[k]!;
      submitBatch(pkg.id, overridesFromSeSelections(pkg.selections, itemByCode), pkg.name, entriesFor(key));
    });
  }

  /** Cost and carbon of a set of saved build-ups on one building. A material
   *  with no price makes the package cost UNKNOWN (null → "—"), never £0 — a
   *  missing catalogue price must not make a package look free. */
  function configsCostCarbon(cfgs: ComponentConfig[], g: ResolvedBuildingGeometry, i: number) {
    let cost = 0, carbon = 0, anyQty = false, anyCarbon = false, unpriced = false;
    for (const cfg of cfgs) {
      const li = lineItems.find((l) => l.key === cfg.componentKey);
      if (!li) continue;
      const qty = computeAreaForLineItem(li, g, wwrByIndex[i] ?? null, manualOverrides);
      if (qty == null) continue;
      anyQty = true;
      if (cfg.costPerM2 != null) cost += cfg.costPerM2 * qty; else unpriced = true;
      if (cfg.carbonPerM2 != null) { carbon += cfg.carbonPerM2 * qty; anyCarbon = true; }
    }
    return {
      costSEK: anyQty && !unpriced ? Math.round(cost) : null,
      carbonKgCO2e: anyCarbon ? Math.round(carbon) : null,
    };
  }

  /** The package selection for one saved build-up. A layer-composed build-up
   *  passes its computed U through customUValue (replacing the catalogue U in
   *  the model); a catalogue assembly ADDED to the existing construction passes
   *  the combined U. */
  function selectionForConfig(cfg: ComponentConfig): RenovationCalcSelection {
    return {
      wikellsCode: cfg.wikellsCode ?? "",
      quantity: 0,
      configId: cfg.id,
      ...(cfg.source === "layers" && cfg.uValue != null
        ? { customUValue: cfg.uValue, customLabel: cfg.name, layers: cfg.layers }
        : cfg.source === "catalogue" && cfg.mode === "add" && cfg.uValue != null
          ? { customUValue: cfg.uValue }
          : {}),
      ...(cfg.mode ? { mode: cfg.mode } : {}),
    } as RenovationCalcSelection;
  }

  /** onlyNew: submit just the designed combinations that have no run yet
   *  (the Results view's button), instead of re-running all of them. */
  function simulateConfiguredPackages(onlyNew = false) {
    const combos = onlyNew ? unsimulatedCombos : activeCombos;
    if (geometries.length === 0 || combos.length === 0) return;
    const existing = packages.filter((p) => !p.isBaseline).length;
    const stamp = Date.now();

    const newPkgs: RenovationCalcPackage[] = combos.map((combo, k) => {
      const selections: Record<string, RenovationCalcSelection> = {};
      combo.forEach((cfg) => {
        selections[cfg.componentKey] = {
          wikellsCode: cfg.wikellsCode ?? "",
          quantity: 0,
          configId: cfg.id,
          ...(cfg.source === "layers" && cfg.uValue != null
            ? { customUValue: cfg.uValue, customLabel: cfg.name, layers: cfg.layers }
            // A catalogue assembly ADDED to the existing construction: the
            // combined U, not the assembly's own, is what is simulated.
            : cfg.source === "catalogue" && cfg.mode === "add" && cfg.uValue != null
              ? { customUValue: cfg.uValue }
              : {}),
          ...(cfg.mode ? { mode: cfg.mode } : {}),
        };
      });
      const name = cleanPkgName(combo.map((c) => c.name).join(" + ")) + targetSuffix();
      const color = PACKAGE_COLORS[(existing + k) % PACKAGE_COLORS.length]!;
      const buildingRows = makeBuildingRows(targetEntries, (g, i) => configsCostCarbon(combo, g, i));
      return {
        id: `pkg-${stamp}-${k}-${Math.round(Math.random() * 1e6)}`,
        name, color, isBaseline: false, selections, batchId: null, buildings: buildingRows,
      };
    });

    setProject({ renovationCalcPackages: [...packages, ...newPkgs] });
    // Pressing Run means "show me the outcome" - open Results and scroll to it,
    // instead of leaving the user on the builder wondering where the run went.
    justRanRef.current = true;
    setOpenStage(3);
    setTimeout(() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    newPkgs.forEach((pkg) =>
      submitBatch(pkg.id, overridesFromSeSelections(pkg.selections, itemByCode), pkg.name, targetEntries));
  }

  function addUkPackage() {
    if (geometries.length === 0 || !ukArchetype || !ukTier) return;
    const tier = ukArchetype[ukTier];
    const tierMeta = REFURB_TIERS.find((t) => t.key === ukTier)!;

    const id = `pkg-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    const name = (packageName.trim() || t(tierMeta.label)) + targetSuffix();
    const color = PACKAGE_COLORS[packages.filter((p) => !p.isBaseline).length % PACKAGE_COLORS.length]!;

    // UK money is GBP; the package row's field is still named costSEK (shared
    // with Sweden) and every UK display formats it as £.
    const buildingRows = makeBuildingRows(targetEntries, (g, idx) => {
      // Belgium: no open retrofit cost/carbon source wired in yet - show "—", not a UK figure.
      if (isBE) return { costSEK: null, carbonKgCO2e: null };
      const est = ukTierCostCarbon(ukArchetype.as_built, tier, ukQuantitiesFor(g, wwrByIndex[idx] ?? null));
      return { costSEK: est.costGbp, carbonKgCO2e: est.carbonKgCo2e };
    });

    const pkg: RenovationCalcPackage = {
      id, name, color, isBaseline: false,
      selections: { [UK_TIER_SELECTIONS_KEY]: { wikellsCode: ukTier, quantity: 1 } },
      batchId: null, buildings: buildingRows,
    };
    setProject({ renovationCalcPackages: [...packages, pkg] });
    setPackageName("");
    setUkTier(null);
    // Same as the Swedish Run: open Results so the run is visible.
    justRanRef.current = true;
    setOpenStage(3);
    setTimeout(() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    submitBatch(id, ukOverridesFromTier(tier), name, targetEntries);
  }

  function retryPackage(pkg: RenovationCalcPackage) {
    if (geometries.length === 0) return;
    // The batch itself finished (or is still running) and only the page lost
    // track of it: pick the results up again instead of simulating twice.
    const lost = new Set([translate(LOST_CONTACT_MSG), translate(LEGACY_LOST_MSG), LEGACY_LOST_MSG]);
    if (pkg.batchId && pkg.buildings.some((b) => b.status === "failed")
        && pkg.buildings.every((b) => b.status !== "failed" || lost.has(b.error ?? ""))) {
      setProject({
        renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
          p.id === pkg.id ? { ...p, buildings: p.buildings.map((b) => b.status === "failed" ? { ...b, status: "queued" as const, error: null } : b) } : p
        ),
      });
      pollBatch(pkg.id, pkg.batchId);
      return;
    }
    let overrides: Record<string, number> = {};
    if (isUK || isBE) {
      const sel = pkg.selections[UK_TIER_SELECTIONS_KEY];
      const tierKey = sel?.wikellsCode as RefurbTierKey | undefined;
      const tier = tierKey && ukArchetype ? ukArchetype[tierKey] : null;
      overrides = ukOverridesFromTier(tier);
    } else {
      overrides = overridesFromSeSelections(pkg.selections, itemByCode);
    }
    // Retry the SAME buildings this package targets (matched back to their geometry).
    const entries: GeoEntry[] = pkg.buildings
      .map((b) => {
        const idx = geometries.findIndex((g) => g.lat === b.lat && g.lon === b.lon);
        return idx >= 0 ? { g: geometries[idx]!, idx } : null;
      })
      .filter((e): e is GeoEntry => e !== null);
    if (entries.length === 0) return;
    setProject({
      renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.map((p) =>
        p.id === pkg.id ? { ...p, buildings: p.buildings.map((b) => ({ ...b, status: "queued" as const, error: null })) } : p
      ),
    });
    submitBatch(pkg.id, overrides, pkg.name, entries);
  }

  const saved = project.selectedPackageByBuilding ?? {};
  const baselinePkg = packages.find((p) => p.isBaseline);
  const baselineRunning = !!baselinePkg?.buildings.some(isBuildingRunning);
  const baselineAgg = baselinePkg ? pkgAggregate(baselinePkg) : null;

  // The city climate target is assessed in Step 5 (Report), from the packages
  // simulated here - see config/climateGoals.ts.

  /* ── Regret / robustness decision analysis (shown in the Results view) ───────
     Score each package + the do-nothing baseline by its study-period net benefit under
     Low/Medium/High energy-price scenarios, then rank by minimax regret, range
     and Hurwicz. Uncertain future prices → no single "best"; these rules help. */
  // Start from the prices / decision style the user last chose (saved in the store).
  const savedRegretSettings = useWizardStore.getState().project.regretInputs?.settings;
  const [regretAlpha, setRegretAlpha] = useState<number>(savedRegretSettings?.alpha ?? 0.5);
  const [regretPrices, setRegretPrices] = useState<number[]>(savedRegretSettings?.prices ?? [0.5, 1.0, 2.0]); // SEK/kWh Low/Med/High (GBP for UK)
  /* UK homes mostly heat with gas, so one electricity price would overvalue
     heating savings ~3x. Blend the two retail tariffs by the baseline's heating
     share of total energy: heating at the gas price, the rest at electricity. */
  const ukBlend = useMemo(() => {
    if (!isUK || !ukHvac) return null;
    const total = baselineAgg?.avgTotalKwhM2Yr, heat = baselineAgg?.avgHeatingKwhM2Yr;
    if (total == null || heat == null || total <= 0) return null;
    const share = Math.min(1, Math.max(0, heat / total));
    const gas = ukHvac.carriers.gas!.tariffSek, elec = ukHvac.carriers.electricity!.tariffSek;
    return { price: Math.round((share * gas + (1 - share) * elec) * 1000) / 1000, share, gas, elec };
  }, [isUK, ukHvac, baselineAgg?.avgTotalKwhM2Yr, baselineAgg?.avgHeatingKwhM2Yr]);
  const ukScenarioSeeded = useRef(!!savedRegretSettings?.prices);
  useEffect(() => {
    if (!ukBlend || ukScenarioSeeded.current) return;
    ukScenarioSeeded.current = true;
    const p = ukBlend.price;
    setRegretPrices([0.5, 1, 2].map((m) => Math.round(p * m * 100) / 100));
  }, [ukBlend]);
  const floorAreaOf = (g: ResolvedBuildingGeometry) => (g.footprintM2 ?? 0) * Math.max(1, Math.round((g.height ?? 3.2) / 3.2));
  const totalFloorAreaM2 = useMemo(
    () => geometries.reduce((a, g) => a + floorAreaOf(g), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [geometries],
  );
  /** Floor area of just the buildings a package covers (a one-building package
   *  must not be charged the energy bill of the whole portfolio). */
  const areaOfPkg = (pkg: RenovationCalcPackage) => pkg.buildings.reduce((a, b) => {
    const g = geometries.find((x) => Math.abs(x.lat - b.lat) < 1e-6 && Math.abs(x.lon - b.lon) < 1e-6);
    return a + (g ? floorAreaOf(g) : 0);
  }, 0);
  /** The as-built baseline over the same buildings as a package — a package for
   *  one building is compared with THAT building, not the portfolio average. */
  const baselineAggFor = (pkg: RenovationCalcPackage) => {
    if (!baselinePkg) return null;
    if (pkg.isBaseline || pkg.buildings.length === baselinePkg.buildings.length) return baselineAgg;
    const rows = baselinePkg.buildings.filter((b) => pkg.buildings.some((x) => Math.abs(x.lat - b.lat) < 1e-6 && Math.abs(x.lon - b.lon) < 1e-6));
    return rows.length ? pkgAggregate({ ...baselinePkg, buildings: rows }) : baselineAgg;
  };
  /* Packages whose build-ups have since been removed in Materials & packages.
     They stayed in the project (and in every table and chart) after the user
     narrowed the build-ups down, so the results never "updated". A package is
     stale when one of its build-ups is no longer saved for the building(s) it
     was made for; packages without build-up ids (UK tiers, older runs) and any
     package chosen for a building are always kept. */
  const effectiveConfigsFor = (key: string) => {
    const src = inheritedFrom(configsByBuilding, key);
    return configsByBuilding[key]?.length ? configsByBuilding[key]! : src ? configsByBuilding[src]! : [];
  };
  const chosenIds = new Set(Object.values(saved));
  /** Out of sync with 4.1: it uses a part that is no longer ticked, or a
   *  build-up that is no longer saved for its building(s). */
  const inScopeKeys = new Set(lineItems.map((li) => li.key));
  const isOutOfSync = (p: RenovationCalcPackage) => {
    if (p.isBaseline) return false;
    const keys = Object.keys(p.selections).filter((k) => k !== UK_TIER_SELECTIONS_KEY);
    if (keys.some((k) => !inScopeKeys.has(k))) return true;
    const ids = Object.values(p.selections).map((s) => s.configId).filter((x): x is string => !!x);
    if (!ids.length) return false;
    const key = p.buildings.length === geometries.length ? "all"
      : String(geometries.findIndex((g) => Math.abs(g.lat - p.buildings[0]!.lat) < 1e-6 && Math.abs(g.lon - p.buildings[0]!.lon) < 1e-6));
    const live = new Set(effectiveConfigsFor(key).map((c) => c.id));
    return ids.some((id) => !live.has(id));
  };
  // Hidden when out of sync - except a package chosen for a building, which
  // stays (flagged) so a choice never silently disappears.
  const isStalePkg = (p: RenovationCalcPackage) => !chosenIds.has(p.id) && isOutOfSync(p);
  const stalePackages = packages.filter(isStalePkg);
  const livePackages = stalePackages.length ? packages.filter((p) => !isStalePkg(p)) : packages;

  /* The price-scenario comparison is for the building(s) being designed for:
     their own baseline, and every package that covers them cut down to their
     rows. It used to put one-building packages next to the all-building
     baseline, which made them look far better than they are. */
  const regretTargetIdx = useMemo(
    () => (targetIdx === "all" ? geometries.map((_, i) => i) : geometries[targetIdx] ? [targetIdx] : []),
    [targetIdx, geometries]);
  const regretAreaM2 = regretTargetIdx.reduce((a, i) => a + floorAreaOf(geometries[i]!), 0);
  const regretOptions = useMemo<RegretOptionInput[]>(() => {
    if (!baselinePkg || !regretTargetIdx.length) return [];
    const near = (b: { lat: number; lon: number }, i: number) =>
      Math.abs(b.lat - geometries[i]!.lat) < 1e-6 && Math.abs(b.lon - geometries[i]!.lon) < 1e-6;
    const rowsFor = (p: RenovationCalcPackage) => regretTargetIdx.map((i) => p.buildings.find((b) => near(b, i)));
    const baseRows = rowsFor(baselinePkg);
    if (baseRows.some((r) => r?.totalKwhM2Yr == null)) return [];
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const base = avg(baseRows.map((r) => r!.totalKwhM2Yr!));
    const opts: RegretOptionInput[] = [{ id: "baseline", label: t("Keep as-built (do nothing)"), energyKwhM2: base, investmentSek: 0, isBaseline: true }];
    for (const p of livePackages) {
      if (p.isBaseline) continue;
      const rows = rowsFor(p);
      if (rows.some((r) => r?.totalKwhM2Yr == null)) continue; // must cover them all, with a result
      const energy = avg(rows.map((r) => r!.totalKwhM2Yr!));
      // Per baseline m² - only a new storey adds floor area.
      const ext = Object.keys(p.selections).some((k) => k.startsWith("VertExt::"));
      const pa = rows.reduce((s, r) => s + (r!.floorAreaM2 ?? 0), 0), ba = baseRows.reduce((s, r) => s + (r!.floorAreaM2 ?? 0), 0);
      const scale = ext && pa > 0 && ba > 0 ? pa / ba : 1;
      // Investment over the study period = upfront + discounted replacements (B4).
      opts.push({ id: p.id, label: cleanPkgName(p.name, targetIdx === "all" ? undefined : geometries[targetIdx]?.address ?? undefined),
        energyKwhM2: energy * scale,
        investmentSek: rows.reduce((s, r) => s + (r!.costSEK ?? 0), 0) + replacementsOf(p.selections, regretTargetIdx).cost });
    }
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePackages, baselinePkg, regretTargetIdx, geometries, configs, lineItems]);
  const regretResult = useMemo(() => {
    if (regretOptions.length < 2 || regretAreaM2 <= 0) return null;
    if (isUK && !ukBlend) return null;
    if (isBE) return null;
    const scenarios = [
      { key: "low", label: t("Low"), priceSek: regretPrices[0]! },
      { key: "med", label: t("Medium"), priceSek: regretPrices[1]! },
      { key: "high", label: t("High"), priceSek: regretPrices[2]! },
    ];
    const af = annuityFactor(assumptionValue(isUK ? "UK" : "SE", "discount_rate") ?? 0.03, STUDY_PERIOD_YR);
    const res = computeRegret(regretOptions, scenarios,
      { baselineEnergyKwhM2: regretOptions[0]!.energyKwhM2, totalFloorAreaM2: regretAreaM2, annuityFactor: af }, regretAlpha, STUDY_PERIOD_YR, "");
    if (!isUK || !ukBlend) return res;
    return {
      ...res, currency: "GBP" as const,
      priceBasis: t("Blended £/kWh: {pct}% of baseline energy is heating at the gas price (£{gas}/kWh), the rest at electricity (£{elec}/kWh) — Ofgem price cap, {zone}. Package costs are 2020 prices, ex VAT.",
        { pct: Math.round(ukBlend.share * 100), gas: ukBlend.gas, elec: ukBlend.elec, zone: ukTariffs?.zone ?? "Yorkshire" }),
    };
  }, [isUK, isBE, ukBlend, ukTariffs?.zone, regretOptions, regretAreaM2, regretPrices, regretAlpha]);
  const regretCurrentPrice = isUK ? (ukBlend?.price ?? 0) : (livePriceSek ?? assumptionValue("SE", "energy_price") ?? 0.8);
  // Persist the result and its inputs (incl. the user's prices + alpha) so they
  // survive reloads. Only when the content changes, to avoid store loops.
  const regretSigRef = useRef<string>("");
  useEffect(() => {
    if (!regretResult) return;
    const af = annuityFactor(assumptionValue(isUK ? "UK" : "SE", "discount_rate") ?? 0.03, STUDY_PERIOD_YR);
    const inputs = {
      options: regretOptions,
      config: { baselineEnergyKwhM2: regretOptions[0]?.energyKwhM2 ?? 0, totalFloorAreaM2: regretAreaM2, annuityFactor: af },
      defaultPrices: regretPrices,
      currentPrice: regretCurrentPrice,
      currency: (isUK ? "GBP" : "SEK") as "SEK" | "GBP",
      priceBasis: regretResult.priceBasis,
      studyPeriodYr: STUDY_PERIOD_YR,
      settings: { prices: regretPrices, alpha: regretAlpha },
    };
    const sig = JSON.stringify(inputs);
    if (sig === regretSigRef.current) return;
    regretSigRef.current = sig;
    setProject({
      regretAnalysis: { ...regretResult, generatedAt: new Date().toISOString() },
      regretInputs: inputs,
    });
  }, [regretResult, regretOptions, regretPrices, regretAlpha, baselineAgg?.avgTotalKwhM2Yr, totalFloorAreaM2,
      isUK, regretCurrentPrice, setProject]);

  /* ── Multi-objective optimizer input (Sweden) ────────────────────────────
     Build the per-component option matrix + economy/climate params from the
     already-resolved geometry, cost, carbon and EPSM baseline. The optimizer
     searches every combination on the fast physics; winners are validated in
     EPSM via validateOptimizerPick below. */
  /* Components THIS building does not need (recommendation "ok": recent,
     no defects, U already at the renovation target). The project-wide scope is
     the union over all buildings, so without this every building was offered
     every part. A part the user explicitly ticked stays in. */
  const skipForBuilding = useMemo(() => {
    if (targetIdx === "all") return new Set<string>();
    const g = geometries[targetIdx];
    const key = g ? recKeyByLatLon.get(`${g.lat},${g.lon}`) : undefined;
    if (!key) return new Set<string>();
    return new Set(componentRecs
      .filter((r) => scopeOverrides[r.component] !== true && r.buildings.find((b) => b.key === key)?.level === "ok")
      .map((r) => r.component));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetIdx, geometries, recKeyByLatLon, componentRecs, JSON.stringify(scopeOverrides)]);

  const optimizerInput = useMemo((): { input: { components: OptimizeComponentInput[]; params: OptimizeParams } | null; disabledReason?: string; note?: string } => {
    const repIdx = targetIdx === "all" ? 0 : targetIdx;
    // UK with no saved build-ups: the DESNZ measure set (installed costs). Once
    // materials are picked from the catalogue, the UK optimises over those -
    // the same as Sweden and Belgium, further down.
    if (isUK && configs.length === 0) {
      const g = geometries[repIdx];
      if (!g) return { input: null, disabledReason: t("No building resolved yet.") };
      const baseTotal = baselinePkg?.buildings[repIdx]?.totalKwhM2Yr ?? null;
      if (baseTotal == null) return { input: null, disabledReason: t("Waiting for the baseline EnergyPlus run to finish…") };
      const areas = ukOptimiserAreas(g, wwrByIndex[repIdx] ?? null);
      if (!areas.heated) return { input: null, disabledReason: t("Heated floor area unknown for this building.") };
      const opts = ukOptionsFor(g, wwrByIndex[repIdx] ?? null);
      const cur = g.currentU;
      const baseU: Record<string, number> = {
        Walls: cur?.wall ?? g.tabulaUWall ?? 1.6, Roof: cur?.roof ?? g.tabulaURoof ?? 2.3,
        Windows: cur?.win ?? g.tabulaUWin ?? 2.8, Floor: cur?.floor ?? g.tabulaUFloor ?? 0.7,
      };
      const comps: OptimizeComponentInput[] = UK_OPT_COMPONENTS
        .filter((k) => (opts[k] ?? []).length > 0 && areas[k] > 0 && !skipForBuilding.has(k))
        .map((k) => ({
          key: k, area_m2: Math.round(areas[k]), baseline_u: baseU[k]!,
          options: opts[k]!.map((o) => ({ code: `uk:${o.code}`, label: o.label, u_value: o.uValue, cost: o.costGbp, carbon: o.carbonKgCo2e,
            service_life_yr: measureLifeYears(k, o.label).years })),
        }));
      if (comps.length === 0) return { input: null, disabledReason: t("This building's certificates already describe insulated fabric - no measure would lower its U-values.") };
      // The optimiser values USEFUL heat: a gas-heated home pays gas / boiler efficiency per kWh of heat.
      const eff = assumptionValue("UK", "boiler_efficiency") ?? 0.85;
      const gas = ukHvac?.carriers.gas;
      const params: OptimizeParams = {
        f_dh: (24 * (assumptionValue("UK", "degree_days") ?? 2108)) / 1000,
        energy_price: Math.round(((gas?.tariffSek ?? assumptionValue("UK", "gas_price") ?? 0.079) / eff) * 1000) / 1000,
        carbon_factor_heat: Math.round(((gas?.carbonKgPerKwh ?? assumptionValue("UK", "carbon_factor_heat") ?? 0.213) / eff) * 1000) / 1000,
        discount_rate: assumptionValue("UK", "discount_rate") ?? 0.035,
        study_period_yr: STUDY_PERIOD_YR,
        floor_area_m2: Math.round(areas.heated),
        baseline_total_kwh_m2_yr: baseTotal,
        baseline_heating_kwh_m2_yr: baselinePkg?.buildings[repIdx]?.heatingKwhM2Yr ?? undefined,
      };
      return { input: { components: comps, params } };
    }
    const repGeo = geometries[repIdx];
    if (!repGeo) return { input: null, disabledReason: t("No building resolved yet.") };
    const baseTotal = baselinePkg?.buildings[repIdx]?.totalKwhM2Yr ?? null;
    if (baseTotal == null) return { input: null, disabledReason: t("Waiting for the baseline EnergyPlus run to finish…") };
    const footprint = repGeo.footprintM2 ?? 0;
    const floors = Math.max(1, Math.round((repGeo.height ?? 3.2) / 3.2));
    const floorArea = footprint * floors;
    if (!floorArea) return { input: null, disabledReason: t("Building floor area unknown for this building.") };

    const comps: OptimizeComponentInput[] = [];
    const unpricedNames: string[] = [];
    let hasExtension = false;
    const notNeeded: string[] = [];
    for (const li of lineItems) {
      if (skipForBuilding.has(li.parentComponent)) { notNeeded.push(t(li.label)); continue; }
      // Vertical-extension items have no as-built U. They enter with U 0 on both
      // sides - cost and carbon counted, no change to the degree-day heat loss -
      // so extension packages can be listed and sent to EnergyPlus, which then
      // simulates the taller building properly. The estimate shows no energy effect.
      const isExt = li.key.startsWith("VertExt::");
      const baseU = isExt ? 0 : baselineUForKey(li.key, geometries[repIdx] ?? pickedGeo);
      if (baseU == null) continue; // not a U-override component
      const area = computeAreaForLineItem(li, repGeo, wwrByIndex[repIdx] ?? null, manualOverrides);
      if (area == null || area <= 0) continue;
      // Vary over EVERY saved configuration for this component — both single
      // catalogue rows AND layer-composed assemblies — exactly the same set that
      // the packages are built from, so the optimizer evaluates all combinations
      // (3 walls × 5 roofs = 15), not just the catalogue subset. Each config
      // already carries its own U / cost / carbon (per m²), computed when saved.
      // A build-up with no price can't be traded off on cost (it would enter as
      // free and win "Cheapest") — leave it out and say so under the chart.
      const compConfigs = configs.filter((c) => c.componentKey === li.key && c.uValue != null && c.costPerM2 != null);
      for (const c of configs) if (c.componentKey === li.key && c.costPerM2 == null) unpricedNames.push(c.name);
      if (compConfigs.length === 0) continue;
      const options = compConfigs.map((c) => ({
        code: c.id,                         // config id — unique; assemblies have no single Wikells code
        label: c.name,
        u_value: isExt ? 0 : c.uValue!,
        cost: Math.round((c.costPerM2 ?? 0) * area),
        carbon: Math.round((c.carbonPerM2 ?? 0) * area),
        // IVL life of what this build-up installs → B4 replacements in the totals.
        service_life_yr: measureLifeYears(li.key, `${c.name} ${c.wikellsCode ? itemByCode[c.wikellsCode]?.description ?? "" : ""}`).years,
      }));
      if (isExt) hasExtension = true;
      comps.push({ key: li.key, area_m2: Math.round(area), baseline_u: baseU, options });
    }
    const unpricedNote = [
      unpricedNames.length
        ? t("Left out of the trade-off — no price in the materials catalogue: {names}. They can still be simulated in EnergyPlus for energy and carbon.", { names: unpricedNames.join(" · ") })
        : "",
      hasExtension
        ? t("Vertical-extension options show their cost and carbon here but no energy effect — the fast model cannot add a storey. Simulate them in EnergyPlus for the taller building's real energy.")
        : "",
      notNeeded.length
        ? t("Not offered for this building — already in good condition: {names}. Tick it under Recommended measures to include it anyway.", { names: notNeeded.join(" · ") })
        : "",
    ].filter(Boolean).join(" ") || undefined;
    if (comps.length === 0)
      return { input: null, disabledReason: unpricedNote ?? t("Save build-ups per component in the builder above — the trade-off curve appears here and updates as you go.") };

    // The rest of the heat loss, kept as-built: envelope parts with no build-up
    // saved, plus air leakage/ventilation. Without them ALL of the simulated
    // heating was blamed on the walls/roof being retrofitted, and the curve
    // promised savings (−57 %) that EnergyPlus then didn't find (−26 %).
    // New-storey items do not touch the existing walls/roof/floor, whose heat loss stays.
    const present = new Set(comps.filter((c) => !c.key.startsWith("VertExt::")).map((c) => c.key));
    const allAreas = ukOptimiserAreas(repGeo, wwrByIndex[repIdx] ?? null);
    const cur = repGeo.currentU;
    const fallbackU: Record<string, number | null | undefined> = {
      Walls: cur?.wall ?? repGeo.tabulaUWall, Roof: cur?.roof ?? repGeo.tabulaURoof,
      Windows: cur?.win ?? repGeo.tabulaUWin, Floor: cur?.floor ?? repGeo.tabulaUFloor,
    };
    for (const k of UK_OPT_COMPONENTS) {
      if (present.has(k) || !(allAreas[k] > 0)) continue;
      const u = baselineUForKey(k, repGeo) ?? fallbackU[k];
      if (u == null) continue;
      comps.push({ key: k, area_m2: Math.round(allAreas[k]), baseline_u: u, options: [] });
    }
    // Ventilation + infiltration as a fixed conductance: 0.34 Wh/m³K × 0.5 ach × volume.
    const volume = (repGeo.heatedAreaM2 ?? floorArea) * 2.5;
    if (volume > 0) comps.push({ key: "Air leakage (kept)", area_m2: Math.round(volume), baseline_u: 0.34 * (MODEL_ASSUMPTIONS.find((a) => a.key === "air_change")?.value ?? 0.5), options: [] });

    // Economy + climate of the project's own country. UK and Belgian homes mostly
    // burn gas: the price and carbon of USEFUL heat are the gas figures over an
    // 85% boiler efficiency, as in the UK DESNZ branch above.
    const eff = assumptionValue(isUK ? "UK" : "BE", "boiler_efficiency") ?? 0.85;
    const ukGas = ukHvac?.carriers.gas;
    const params: OptimizeParams = isUK ? {
      f_dh: (24 * (assumptionValue("UK", "degree_days") ?? 2108)) / 1000,
      energy_price: Math.round(((ukGas?.tariffSek ?? assumptionValue("UK", "gas_price") ?? 0.079) / eff) * 1000) / 1000,
      carbon_factor_heat: Math.round(((ukGas?.carbonKgPerKwh ?? assumptionValue("UK", "carbon_factor_heat") ?? 0.183) / eff) * 1000) / 1000,
      discount_rate: assumptionValue("UK", "discount_rate") ?? 0.035,
      study_period_yr: STUDY_PERIOD_YR,
      floor_area_m2: Math.round(repGeo.heatedAreaM2 ?? floorArea),
      baseline_total_kwh_m2_yr: baseTotal,
      baseline_heating_kwh_m2_yr: baselinePkg?.buildings[repIdx]?.heatingKwhM2Yr ?? undefined,
    } : isBE ? {
      f_dh: (24 * (project.city === "Liège" ? 2001 : (assumptionValue("BE", "degree_days") ?? 1820))) / 1000,
      energy_price: Math.round(((assumptionValue("BE", "energy_price") ?? 0.078) / eff) * 1000) / 1000,
      carbon_factor_heat: Math.round(((assumptionValue("BE", "carbon_factor_heat") ?? 0.202) / eff) * 1000) / 1000,
      discount_rate: assumptionValue("BE", "discount_rate") ?? 0.03,
      study_period_yr: STUDY_PERIOD_YR,
      floor_area_m2: Math.round(repGeo.heatedAreaM2 ?? floorArea),
      baseline_total_kwh_m2_yr: baseTotal,
      baseline_heating_kwh_m2_yr: baselinePkg?.buildings[repIdx]?.heatingKwhM2Yr ?? undefined,
    } : {
      f_dh: (24 * (assumptionValue("SE", "degree_days") ?? 3300)) / 1000,
      energy_price: livePriceSek ?? assumptionValue("SE", "energy_price") ?? 0.8,
      carbon_factor_heat: assumptionValue("SE", "carbon_factor_heat") ?? 0.022,
      discount_rate: assumptionValue("SE", "discount_rate") ?? 0.03,
      study_period_yr: STUDY_PERIOD_YR,
      floor_area_m2: Math.round(floorArea),
      baseline_total_kwh_m2_yr: baseTotal,
      baseline_heating_kwh_m2_yr: baselinePkg?.buildings[repIdx]?.heatingKwhM2Yr ?? undefined,
    };
    return { input: { components: comps, params }, note: unpricedNote };
  }, [isUK, isBE, project.city, ukHvac, targetIdx, geometries, baselinePkg, lineItems, configs, wwrByIndex, manualOverrides, boverketAll, livePriceSek, skipForBuilding]);

  // Life-cycle cost for the Results table (STUDY_PERIOD_YR), on the SAME energy price and
  // discount rate as the optimizer: material cost today + the simulated energy
  // bill over the study period, discounted (annuity factor), plus B4 replacements. The price scenarios vary the price.
  const lccPrice: number | null = optimizerInput.input?.params.energy_price
    ?? (isUK ? (ukBlend?.price ?? null)
      : isBE ? (assumptionValue("BE", "energy_price") ?? 0.078) / (assumptionValue("BE", "boiler_efficiency") ?? 0.85)
      : (livePriceSek ?? assumptionValue("SE", "energy_price") ?? 0.8));
  const lccRate = optimizerInput.input?.params.discount_rate
    ?? assumptionValue(isUK ? "UK" : isBE ? "BE" : "SE", "discount_rate") ?? 0.03;
  const lccAF = annuityFactor(lccRate, STUDY_PERIOD_YR);
  // Life-cycle carbon on the optimizer's own factor: embodied + the period's energy.
  const lcCarbonFactor: number | null = optimizerInput.input?.params.carbon_factor_heat
    ?? (isUK ? (assumptionValue("UK", "carbon_factor_heat") ?? 0.213) / (assumptionValue("UK", "boiler_efficiency") ?? 0.85)
      : isBE ? (assumptionValue("BE", "carbon_factor_heat") ?? 0.202) / (assumptionValue("BE", "boiler_efficiency") ?? 0.85)
      : (assumptionValue("SE", "carbon_factor_heat") ?? 0.022));
  const lcCarbon30 = (embodied: number | null, kwhM2: number | null, area: number = totalFloorAreaM2): number | null =>
    embodied == null || kwhM2 == null || lcCarbonFactor == null || area <= 0
      ? null
      : Math.round(embodied + kwhM2 * area * lcCarbonFactor * STUDY_PERIOD_YR);

  // The optimizer runs here (not inside the chart panel) so the Results table
  // can list every not-yet-simulated package with its estimate, whichever view
  // is open. Debounced: it re-runs as build-ups are saved.
  const [optResult, setOptResult] = useState<OptimizeResponse | null>(null);
  const [optLoading, setOptLoading] = useState(false);
  const [optError, setOptError] = useState<string | null>(null);
  // The input the current result was computed from: right after switching
  // building the result on screen is still the previous building's, and the
  // auto-run must not simulate THAT building's winners for this one.
  const [optFor, setOptFor] = useState<unknown>(null);
  useEffect(() => {
    const inp = optimizerInput.input;
    if (!inp || optimizerInput.disabledReason) { setOptResult(null); setOptFor(null); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      setOptLoading(true); setOptError(null);
      try {
        const res = await api.optimize({ ...inp, max_results: 24 });
        if (!cancelled) { setOptResult(res); setOptFor(inp); }
      } catch (e) {
        if (!cancelled) setOptError((e as Error).message);
      } finally {
        if (!cancelled) setOptLoading(false);
      }
    }, 450);
    return () => { cancelled = true; clearTimeout(t); };
  }, [optimizerInput]);

  const lcc30 = (costNow: number | null, kwhM2: number | null, area: number = totalFloorAreaM2): number | null =>
    costNow == null || kwhM2 == null || lccPrice == null || area <= 0
      ? null
      : Math.round(costNow + kwhM2 * area * lccPrice * lccAF);

  /** B4: what re-installing a package's measures within the study period adds —
   *  cost discounted to today, carbon not (EN 15978, as EPSM's LCA counts it).
   *  Each measure's life comes from IVL by part + material (measureLifeYears);
   *  insulation and cladding outlast 50 years and add nothing. Existing parts of
   *  the building are never replaced here (their remaining life is unknown). */
  function replacementsOf(
    selections: Record<string, { configId?: string; wikellsCode?: string; customLabel?: string }>,
    buildingIdx: number[],
  ): { cost: number; carbon: number } {
    // Read here, not from lccRate: the price scenarios call this earlier in render.
    const rate = assumptionValue(isUK ? "UK" : isBE ? "BE" : "SE", "discount_rate") ?? 0.03;
    let cost = 0, carbon = 0;
    for (const [key, sel] of Object.entries(selections)) {
      const li = lineItems.find((l) => l.key === key);
      if (!li) continue;
      const cfg = sel.configId ? configs.find((c) => c.id === sel.configId) : undefined;
      const item = !cfg && sel.wikellsCode ? itemByCode[sel.wikellsCode] : undefined;
      const years = replacementsWithin(STUDY_PERIOD_YR,
        measureLifeYears(key, `${sel.customLabel ?? ""} ${cfg?.name ?? ""} ${item?.description ?? ""}`).years);
      if (!years.length) continue;
      const pv = years.reduce((s, y) => s + 1 / Math.pow(1 + rate, y), 0);
      for (const i of buildingIdx) {
        const g = geometries[i];
        if (!g) continue;
        let c = 0, co2 = 0;
        if (sel.wikellsCode?.startsWith("uk:")) {
          const m = (ukOptionsFor(g, wwrByIndex[i] ?? null)[key] ?? []).find((x) => `uk:${x.code}` === sel.wikellsCode);
          if (m) { c = m.costGbp; co2 = m.carbonKgCo2e; }
        } else {
          const qty = computeAreaForLineItem(li, g, wwrByIndex[i] ?? null, manualOverrides);
          if (qty == null) continue;
          if (cfg) { c = (cfg.costPerM2 ?? 0) * qty; co2 = (cfg.carbonPerM2 ?? 0) * qty; }
          else if (item) { c = item.costSEK * qty; co2 = estimateCarbon(item, boverketAll).value * qty; }
        }
        cost += c * pv;
        carbon += co2 * years.length;
      }
    }
    return { cost: Math.round(cost), carbon: Math.round(carbon) };
  }

  // Which optimizer picks are already validated (as a package) — keyed by the
  // touched (non-"keep") component→material selections, matching the panel.
  // Key a validated package by the config ids it used (matching the optimizer
  // option codes) so the panel can flag which Pareto points are already run.
  const pkgKey = (p: RenovationCalcPackage) =>
    Object.entries(p.selections)
      .filter(([k]) => baselineUForKey(k) != null || k.startsWith("VertExt::"))
      .map(([k, s]) => `${k}=${s.configId ?? s.wikellsCode}`)
      .sort()
      .join("|");
  // Running = queued/running in EPSM, or just created and still being submitted
  // (batchId not back yet) — otherwise the row flashed "✓ Simulated" on click.
  const isPkgRunning = (p: RenovationCalcPackage) =>
    p.buildings.some((b) => b.status === "queued" || b.status === "running")
    || (p.batchId === null && p.buildings.some((b) => b.status !== "completed" && b.status !== "failed"));
  /** Was this package built for the building(s) currently being designed for?
   *  "Already simulated" must be judged per building: the same materials run
   *  for building A say nothing about building B. */
  const pkgCoversTarget = (p: RenovationCalcPackage) => {
    if (targetIdx === "all") return p.buildings.length === geometries.length;
    const g = geometries[targetIdx];
    return !!g && p.buildings.length === 1
      && Math.abs(p.buildings[0]!.lat - g.lat) < 1e-6
      && Math.abs(p.buildings[0]!.lon - g.lon) < 1e-6;
  };
  const validatedKeys = useMemo(
    () => new Set(packages.filter((p) => !p.isBaseline && pkgCoversTarget(p)).map(pkgKey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [packages, targetIdx, geometries]
  );
  const runningKeys = useMemo(
    () => new Set(packages.filter((p) => !p.isBaseline && pkgCoversTarget(p) && isPkgRunning(p)).map(pkgKey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [packages, targetIdx, geometries]
  );
  // Packages simulated before unpriced materials were treated as unknown stored
  // £0 — clear that cost once so the table says "—" instead of "free".
  useEffect(() => {
    const cfgById = new Map(Object.values(configsByBuilding).flat().map((c) => [c.id, c]));
    let changed = false;
    const next = packages.map((p) => {
      if (p.isBaseline || p.buildings.every((b) => b.costSEK == null)) return p;
      const unpriced = Object.values(p.selections).some((s) => {
        const c = s.configId ? cfgById.get(s.configId) : undefined;
        return !!c && c.costPerM2 == null;
      });
      if (!unpriced) return p;
      changed = true;
      return { ...p, buildings: p.buildings.map((b) => ({ ...b, costSEK: null })) };
    });
    if (changed) setProject({ renovationCalcPackages: next });
  }, [packages, configsByBuilding, setProject]);

  // Same key for a designed (saved) combination, so Results can list the ones
  // not simulated yet and Run can submit only those.
  const comboSimKey = (combo: ComponentConfig[]) =>
    combo.filter((c) => baselineUForKey(c.componentKey) != null)
      .map((c) => `${c.componentKey}=${c.id}`).sort().join("|");
  const unsimulatedCombos = activeCombos.filter((c) => !validatedKeys.has(comboSimKey(c)));

  /* Turn one Pareto winner into a package for the building(s) being designed
     for. The optimizer's option codes are ComponentConfig ids, so each resolves
     back to its saved build-up (single Wikells row OR layer-composed assembly);
     UK with no saved build-ups optimises over the DESNZ measures ("uk:" codes).
     Built separately from submitting, so several picks can be added in ONE
     store update (calling the old one-at-a-time version in a loop overwrote
     each previous pick with a stale package list). */
  type BuiltPkg = { pkg: RenovationCalcPackage; overrides: Record<string, number> };
  function buildPickPackage(point: OptimizePoint, opts: { auto?: boolean } | undefined, seq: number): BuiltPkg | null {
    if (geometries.length === 0) return null;
    const id = `pkg-opt-${Date.now()}-${seq}-${Math.round(Math.random() * 1e6)}`;
    const color = PACKAGE_COLORS[seq % PACKAGE_COLORS.length]!;
    let selections: Record<string, RenovationCalcSelection>;
    let name: string;
    let buildingRows: RenovationCalcBuildingResult[];
    if (isUK && configs.length === 0) {
      const repIdx = targetIdx === "all" ? 0 : targetIdx;
      const rep = geometries[repIdx];
      if (!rep) return null;
      const repOpts = ukOptionsFor(rep, wwrByIndex[repIdx] ?? null);
      const touched = Object.entries(point.selections)
        .filter(([, code]) => code.startsWith("uk:"))
        .map(([key, code]) => [key, (repOpts[key] ?? []).find((o) => `uk:${o.code}` === code)] as const)
        .filter((e): e is readonly [string, UkMeasureOption] => !!e[1]);
      if (touched.length === 0) return null;
      selections = Object.fromEntries(
        touched.map(([key, o]) => [key, { wikellsCode: `uk:${o.code}`, quantity: 0, customUValue: o.uValue, customLabel: o.label }]),
      );
      name = touched.map(([, o]) => o.label).join(" + ") + targetSuffix();
      buildingRows = makeBuildingRows(targetEntries, (g, i) => {
        const own = ukOptionsFor(g, wwrByIndex[i] ?? null);
        let cost = 0, carbon = 0, any = false;
        for (const [key, o] of touched) {
          const m = (own[key] ?? []).find((x) => x.code === o.code);
          if (m) { cost += m.costGbp; carbon += m.carbonKgCo2e; any = true; }
        }
        return any ? { costSEK: Math.round(cost), carbonKgCO2e: Math.round(carbon) } : { costSEK: null, carbonKgCO2e: null };
      });
    } else {
      const cfgById = new Map(configs.map((c) => [c.id, c]));
      const touched = Object.entries(point.selections)
        .filter(([, code]) => code !== "__keep__")
        .map(([key, code]) => [key, cfgById.get(code)] as const)
        .filter((e): e is readonly [string, ComponentConfig] => !!e[1]);
      if (touched.length === 0) return null;
      selections = Object.fromEntries(touched.map(([key, cfg]) => [key, selectionForConfig(cfg)]));
      name = cleanPkgName(touched.map(([, cfg]) => cfg.name).join(" + ")) + targetSuffix();
      buildingRows = makeBuildingRows(targetEntries, (g, i) => configsCostCarbon(touched.map(([, cfg]) => cfg), g, i));
    }
    const pkg: RenovationCalcPackage = { id, name, color, isBaseline: false, selections, batchId: null, buildings: buildingRows, ...(opts?.auto ? { auto: true } : {}) };
    return { pkg, overrides: overridesFromSeSelections(selections, itemByCode) };
  }

  /** One saved combination of build-ups as a package for the current target. */
  function buildComboPackage(combo: ComponentConfig[], seq: number): BuiltPkg {
    const selections: Record<string, RenovationCalcSelection> = {};
    combo.forEach((cfg) => { selections[cfg.componentKey] = selectionForConfig(cfg); });
    const pkg: RenovationCalcPackage = {
      id: `pkg-${Date.now()}-${seq}-${Math.round(Math.random() * 1e6)}`,
      name: cleanPkgName(combo.map((c) => c.name).join(" + ")) + targetSuffix(),
      color: PACKAGE_COLORS[seq % PACKAGE_COLORS.length]!, isBaseline: false, selections, batchId: null,
      buildings: makeBuildingRows(targetEntries, (g, i) => configsCostCarbon(combo, g, i)),
    };
    return { pkg, overrides: overridesFromSeSelections(selections, itemByCode) };
  }

  const chosenPkgIds = useMemo(() => new Set(Object.values(project.selectedPackageByBuilding ?? {})), [project.selectedPackageByBuilding]);

  // A click on a chart point / "Simulate" in the table.
  function validateOptimizerPick(point: OptimizePoint, opts?: { auto?: boolean }) {
    const current = useWizardStore.getState().project.renovationCalcPackages;
    const built = buildPickPackage(point, opts, current.filter((p) => !p.isBaseline).length);
    if (!built) return;
    // Auto picks replace this building's previous auto picks (never one the user
    // chose for a building); manual picks always add.
    const kept = opts?.auto ? current.filter((p) => !p.auto || !pkgCoversTarget(p) || chosenPkgIds.has(p.id)) : current;
    justRanRef.current = true;
    setProject({ renovationCalcPackages: [...kept, built.pkg] });
    submitBatch(built.pkg.id, built.overrides, built.pkg.name, targetEntries);
  }

  /* ── Automatic simulation (2026-11-24) ──────────────────────────────────────
     Opening Packages & results runs, for the building being designed for:
       • the optimiser's tagged winners (lowest 50-year cost / carbon / energy);
       • in Sweden, every saved combination too — the EPSM RC model takes a few
         seconds per batch. UK/Belgium run EnergyPlus (minutes), so only the
         three winners run there; the rest keep their Simulate button.
     Each package is tried once per building: a failed run is not resubmitted
     in a loop, it shows its error and retry button instead. */
  const autoTried = useRef<Set<string>>(new Set());
  const inPackagesView = openStage === 2 || openStage === 3;
  useEffect(() => {
    if (!inPackagesView || !optResult || optLoading || optFor !== optimizerInput.input) return;
    if (geometries.length === 0 || baselineAgg?.avgTotalKwhM2Yr == null) return;
    const tk = String(targetIdx);
    const tried = (k: string) => autoTried.current.has(`${tk}|${k}`);
    const combos = !isUK && !isBE && unsimulatedCombos.length <= 40
      ? unsimulatedCombos.filter((c) => !tried(comboSimKey(c))) : [];
    const comboKeys = new Set(combos.map(comboSimKey));
    const picks = optResult.pareto
      .filter((pt) => (pt.tags?.length ?? 0) > 0)
      .filter((pt) => { const k = optPointKey(pt); return !!k && !validatedKeys.has(k) && !comboKeys.has(k) && !tried(k); });
    if (!picks.length && !combos.length) return;
    const h = setTimeout(() => {
      picks.forEach((pt) => autoTried.current.add(`${tk}|${optPointKey(pt)}`));
      combos.forEach((c) => autoTried.current.add(`${tk}|${comboSimKey(c)}`));
      const current = useWizardStore.getState().project.renovationCalcPackages;
      // Earlier auto picks for this building that are no longer on the curve
      // (the build-ups changed) go, unless the user chose one for a building.
      const onCurve = new Set(optResult.pareto.map(optPointKey));
      const kept = current.filter((p) => !p.auto || !pkgCoversTarget(p) || chosenPkgIds.has(p.id) || onCurve.has(pkgKey(p)));
      let seq = kept.filter((p) => !p.isBaseline).length;
      const built: BuiltPkg[] = [];
      for (const pt of picks) { const b = buildPickPackage(pt, { auto: true }, seq++); if (b) built.push(b); }
      for (const c of combos) built.push(buildComboPackage(c, seq++));
      if (!built.length) return;
      setProject({ renovationCalcPackages: [...kept, ...built.map((b) => b.pkg)] });
      built.forEach((b) => submitBatch(b.pkg.id, b.overrides, b.pkg.name, targetEntries));
    }, 400);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inPackagesView, optResult, optFor, optLoading, targetIdx, unsimulatedCombos.length, baselineAgg?.avgTotalKwhM2Yr]);

  function handleSaveAndContinue() {
    setProject({
      renovationSimResults: packages.filter((p) => !p.isBaseline).map((p, i) => {
        const agg = pkgAggregate(p);
        const total = agg.avgTotalKwhM2Yr ?? baselineAgg?.avgTotalKwhM2Yr ?? 0;
        const baseTotal = baselineAgg?.avgTotalKwhM2Yr ?? total;
        const saving = Math.max(0, Math.round(baseTotal - total));
        // Operational CO2e saved per m² a year, on the same heat carbon factor as
        // the 50-yr carbon column (Gothenburg district heating 0.022 kg/kWh) - it
        // was a flat 0.2, ~9x too high for Gothenburg. Always this one unit
        // (2026-12-01): it used to switch to "baseline minus package EMBODIED
        // carbon" whenever material carbon was known - a different quantity in a
        // different unit under the same report heading. Embodied carbon now
        // travels separately (embodiedKgCO2e).
        const carbonSaving = Math.round(saving * (lcCarbonFactor ?? 0.022) * 10) / 10;
        return {
          packageIndex: i + 1,
          name: p.name,
          buildingLabel: p.buildings.length === 1 ? (p.buildings[0]?.address ?? null) : null,
          components: Object.fromEntries(Object.entries(p.selections).map(([k, s]) => {
            if (isBE && k === UK_TIER_SELECTIONS_KEY) {
              const tier = REFURB_TIERS.find((t) => t.key === s.wikellsCode);
              const u = ukArchetype?.[s.wikellsCode as RefurbTierKey];
              return ["Envelope", {
                code: s.wikellsCode,
                description: `${tier?.label ? t(tier.label) : s.wikellsCode} (TABULA Belgium${ukArchetype ? `, ${ukArchetype.type_label}` : ""})`,
                costSEK: 0,
                uValue: u?.u_wall,
              }];
            }
            const it = itemByCode[s.wikellsCode];
            const layers = s.layers?.length
              ? s.layers.map((l) => ({
                  name: MATERIAL_BY_ID[l.materialId]?.label ?? catalogueLayerInfo(l.materialId)?.label ?? l.materialId,
                  thicknessMm: l.thicknessMm,
                  category: MATERIAL_BY_ID[l.materialId]?.category ?? catalogueLayerInfo(l.materialId)?.category,
                }))
              : undefined;
            return [k, {
              code: s.wikellsCode,
              // Layer-composed assemblies carry their name/U on the selection, not
              // in the Wikells catalogue — prefer those so the report isn't blank.
              description: s.customLabel ?? it?.description ?? s.wikellsCode,
              costSEK: it?.costSEK ?? 0,
              uValue: s.customUValue ?? it?.uValue,
              layers,
            }];
          })),
          energyUse: total, saving, carbonSaving,
          embodiedKgCO2e: agg.totalCarbonKgCO2e ?? null,
          cost: agg.totalCostSEK ?? 0,
        };
      }),
    });
    try { sessionStorage.setItem("step4.returnView", String(openStage ?? 3)); } catch { /* storage blocked */ }
    navigate("/step/5");
  }

  /* ── One table for every package ─────────────────────────────────────────
     Simulated packages (EnergyPlus figures) and every designed package that
     hasn't run yet (the optimizer's degree-day estimate, marked "≈"), with the
     same columns: cost, carbon, 50-yr cost, 50-yr carbon, heating, total. */
  const optPointKey = (pt: OptimizePoint) =>
    Object.entries(pt.selections).filter(([, v]) => v !== "__keep__").sort().map(([k, v]) => `${k}=${v}`).join("|");
  /** The as-built baseline over just the building(s) being designed for. */
  const targetBaseAgg = useMemo(() => {
    if (!baselinePkg) return null;
    if (targetIdx === "all") return baselineAgg;
    const g = geometries[targetIdx];
    const rows = g ? baselinePkg.buildings.filter((b) => Math.abs(b.lat - g.lat) < 1e-6 && Math.abs(b.lon - g.lon) < 1e-6) : [];
    return rows.length ? pkgAggregate({ ...baselinePkg, buildings: rows }) : baselineAgg;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baselinePkg, targetIdx, geometries]);
  const targetAreaM2 = targetEntries.reduce((a, e) => a + floorAreaOf(e.g), 0);

  const estimateRows: EstRow[] = useMemo(() => {
    const baseTot = targetBaseAgg?.avgTotalKwhM2Yr ?? null;
    if (!optResult || baseTot == null) return [];
    const baseOpt = optResult.baseline.energy_kwh_m2_yr;
    const baseHeat = targetBaseAgg?.avgHeatingKwhM2Yr ?? null;
    const paretoKeys = new Set(optResult.pareto.map(optPointKey));
    const pts = optResult.all_points?.length ? optResult.all_points : optResult.pareto;
    const cfgById = new Map(configs.map((c) => [c.id, c]));
    const out: EstRow[] = [];
    const seen = new Set<string>();
    for (const pt of pts) {
      const key = optPointKey(pt);
      if (!key || seen.has(key) || validatedKeys.has(key)) continue;
      seen.add(key);
      const touched = Object.entries(pt.selections).filter(([, c]) => c !== "__keep__");
      // Cost/carbon summed over the same buildings a run would cover, exactly as
      // the package row will show them once simulated.
      let cost: number | null = 0, carbon: number | null = 0;
      const cfgs = touched.map(([, c]) => cfgById.get(c)).filter((c): c is ComponentConfig => !!c);
      if (cfgs.length === touched.length) {
        for (const { g, idx } of targetEntries) {
          const r = configsCostCarbon(cfgs, g, idx);
          cost = cost == null || r.costSEK == null ? null : cost + r.costSEK;
          carbon = carbon == null || r.carbonKgCO2e == null ? null : carbon + r.carbonKgCO2e;
        }
      } else if (touched.every(([, c]) => c.startsWith("uk:"))) {
        for (const { g, idx } of targetEntries) {
          const own = ukOptionsFor(g, wwrByIndex[idx] ?? null);
          for (const [k, c] of touched) {
            const m = (own[k] ?? []).find((x) => `uk:${x.code}` === c);
            if (m) { cost = (cost ?? 0) + m.costGbp; carbon = (carbon ?? 0) + m.carbonKgCo2e; }
          }
        }
      } else { cost = null; carbon = null; }
      // The estimate's saving, applied to the simulated baseline (the optimizer
      // models one representative building; the table averages all of them).
      const total = baseOpt > 0 ? Math.round((baseTot * pt.energy_kwh_m2_yr / baseOpt) * 10) / 10 : null;
      const heat = total != null && baseHeat != null ? Math.max(0, Math.round((baseHeat - (baseTot - total)) * 10) / 10) : null;
      out.push({
        kind: "est", id: `est:${key}`, pt, key,
        parts: touched.map(([k]) => [k.replace("VertExt::", ""), pt.selection_labels[k] ?? k] as [string, string]),
        cost: cost == null ? null : Math.round(cost), carbon: carbon == null ? null : Math.round(carbon),
        total, heat, pareto: paretoKeys.has(key),
        repl: replacementsOf(Object.fromEntries(touched.map(([k, c]) => [k, c.startsWith("uk:") ? { wikellsCode: c } : { configId: c }])),
          targetEntries.map((e) => e.idx)),
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optResult, validatedKeys, configs, targetEntries, targetBaseAgg?.avgTotalKwhM2Yr, targetBaseAgg?.avgHeatingKwhM2Yr, wwrByIndex]);

  const [resultSort, setResultSort] = useState<"default" | "energy" | "cost" | "lcc" | "lcCarbon">("default");
  // Results is about EnergyPlus-verified outcomes; unsimulated estimates are
  // opt-in (they live in Optimisation & Screening, next to the chart).
  const [includeEstimates, setIncludeEstimates] = useState(false);
  const shownEstimates = includeEstimates ? estimateRows : [];
  type PkgRow = { kind: "pkg"; id: string; pkg: RenovationCalcPackage };
  // Life-cycle figures include the B4 replacements of the package's own measures.
  const plus = (v: number | null, add: number) => (v == null ? null : v + add);
  const pkgReplacements = (pkg: RenovationCalcPackage) => replacementsOf(pkg.selections,
    pkg.buildings.map((b) => geometries.findIndex((g) => g.lat === b.lat && g.lon === b.lon)).filter((i) => i >= 0));
  const rowMetrics = (r: PkgRow | EstRow) => {
    if (r.kind === "est") return { cost: r.cost, carbon: r.carbon, total: r.total, repl: r.repl,
      lcc: plus(lcc30(r.cost, r.total, targetAreaM2), r.repl.cost), lcc_c: plus(lcCarbon30(r.carbon, r.total, targetAreaM2), r.repl.carbon) };
    const a = pkgAggregate(r.pkg);
    const cost = r.pkg.isBaseline ? 0 : a.totalCostSEK;
    const carbon = r.pkg.isBaseline ? 0 : a.totalCarbonKgCO2e;
    // A vertical extension is simulated with more floor area, so its per-m² rate
    // applies to more m²: scale the energy by its area relative to the baseline's.
    // ONLY for a new storey: the simulated area and the baseline's area come from
    // different sources (model floor area vs the declaration's heated area), so
    // for any other package their ratio is noise - it once multiplied a package's
    // 50-year energy bill by ~19 (406.8 MSEK against a 43.3 MSEK baseline).
    const base = baselineAggFor(r.pkg);
    const hasExtension = Object.keys(r.pkg.selections).some((k) => k.startsWith("VertExt::"));
    const areaScale = hasExtension && a.floorAreaM2 && base?.floorAreaM2
      ? a.floorAreaM2 / base.floorAreaM2 : 1;
    const kwhEq = a.avgTotalKwhM2Yr == null ? null : a.avgTotalKwhM2Yr * areaScale;
    // The baseline keeps its existing parts — nothing of it is "replaced" here.
    const repl = r.pkg.isBaseline ? { cost: 0, carbon: 0 } : pkgReplacements(r.pkg);
    const area = areaOfPkg(r.pkg) || totalFloorAreaM2;
    return { cost, carbon, total: a.avgTotalKwhM2Yr, repl,
      lcc: plus(lcc30(cost, kwhEq, area), repl.cost), lcc_c: plus(lcCarbon30(carbon, kwhEq, area), repl.carbon) };
  };
  /* With one building selected, the table shows THAT building: every package
     that covers it, cut down to its own row, against its own baseline. */
  const sliceToTarget = (p: RenovationCalcPackage): RenovationCalcPackage | null => {
    if (targetIdx === "all") return p;
    const g = geometries[targetIdx];
    if (!g) return p;
    const rows = p.buildings.filter((b) => Math.abs(b.lat - g.lat) < 1e-6 && Math.abs(b.lon - g.lon) < 1e-6);
    if (!rows.length) return null;
    return rows.length === p.buildings.length ? p : { ...p, buildings: rows };
  };
  const tableRows: (PkgRow | EstRow)[] = (() => {
    const slice = (ps: RenovationCalcPackage[]) => ps.map(sliceToTarget).filter((p): p is RenovationCalcPackage => p != null);
    const base = slice(packages.filter((p) => p.isBaseline)).map((pkg): PkgRow => ({ kind: "pkg", id: pkg.id, pkg }));
    const sims = slice(livePackages.filter((p) => !p.isBaseline)).map((pkg): PkgRow => ({ kind: "pkg", id: pkg.id, pkg }));
    const ests = [...shownEstimates].sort((a, b) => (a.total ?? 1e9) - (b.total ?? 1e9));
    let rest: (PkgRow | EstRow)[] = [...sims, ...ests];
    if (resultSort !== "default") {
      const k = resultSort === "energy" ? "total" : resultSort === "cost" ? "cost" : resultSort === "lcc" ? "lcc" : "lcc_c";
      rest = [...rest].sort((a, b) => (rowMetrics(a)[k] ?? Infinity) - (rowMetrics(b)[k] ?? Infinity));
    }
    return [...base, ...rest];
  })();
  // Tags compare PACKAGES only — "do nothing" is the baseline, never "cheapest".
  const rowTags: Record<string, string[]> = (() => {
    const cands = tableRows.filter((r) => !(r.kind === "pkg" && r.pkg.isBaseline));
    const out: Record<string, string[]> = {};
    const tag = (k: "cost" | "lcc" | "lcc_c" | "total", label: string) => {
      let best: { id: string; v: number } | null = null;
      for (const r of cands) {
        const v = rowMetrics(r)[k];
        if (v != null && (!best || v < best.v)) best = { id: r.id, v };
      }
      if (best && cands.length > 1) (out[best.id] ??= []).push(label);
    };
    tag("cost", "Cheapest"); tag("lcc", "Lowest 50-yr cost"); tag("lcc_c", "Lowest carbon"); tag("total", "Lowest energy");
    return out;
  })();

  /* ── Choosing a package per building (Choose column in Results) ── */
  const bkOf = (lat: number, lon: number) => `${lat.toFixed(6)},${lon.toFixed(6)}`;
  const chooseTargets: ResolvedBuildingGeometry[] = targetIdx === "all" ? geometries : geometries[targetIdx] ? [geometries[targetIdx]!] : [];
  const targetLabel = targetIdx === "all" ? t("all {n} buildings", { n: geometries.length })
    : geometries[targetIdx]?.address ?? t("Building {n}", { n: targetIdx + 1 });
  const covers = (p: RenovationCalcPackage, g: ResolvedBuildingGeometry) =>
    p.buildings.find((b) => Math.abs(b.lat - g.lat) < 1e-6 && Math.abs(b.lon - g.lon) < 1e-6);
  const chosenForTarget = (() => {
    const ids = new Set(chooseTargets.map((g) => saved[bkOf(g.lat, g.lon)]));
    if (ids.size !== 1) return null;
    const id = [...ids][0];
    return id ? packages.find((p) => p.id === id) ?? null : null;
  })();
  const pendingForTarget = packages.filter((p) => !p.isBaseline && chooseTargets.length > 0
    && chooseTargets.every((g) => !!covers(p, g))
    && chooseTargets.some((g) => { const r = covers(p, g)!; return isBuildingRunning(r) || (p.batchId == null && r.status === "idle"); })).length;
  const canChoose = (p: RenovationCalcPackage) => !p.isBaseline && chooseTargets.length > 0
    && chooseTargets.every((g) => { const r = covers(p, g); return !!r && isBuildingSettled(r) && r.totalKwhM2Yr != null; });
  const choosePkg = (pkgId: string) => {
    const next = { ...(useWizardStore.getState().project.selectedPackageByBuilding ?? {}) };
    const all = chooseTargets.every((g) => next[bkOf(g.lat, g.lon)] === pkgId);
    for (const g of chooseTargets) { if (all) delete next[bkOf(g.lat, g.lon)]; else next[bkOf(g.lat, g.lon)] = pkgId; }
    setProject({ selectedPackageByBuilding: next });
  };
  const nextBuildingIdx = targetIdx === "all" || geometries.length < 2 ? null : (() => {
    for (let k = 1; k < geometries.length; k++) {
      const j = (targetIdx + k) % geometries.length;
      if (!saved[bkOf(geometries[j]!.lat, geometries[j]!.lon)]) return j;
    }
    return targetIdx + 1 < geometries.length ? targetIdx + 1 : null;
  })();

  const canAddPackage = isUK || isBE ? ukTier != null : packageCombos > 0;

  // Inside a Step 4 view, the footer's Continue walks to the next view
  // (Materials → Optimisation → Results → Systems) and Back walks back through
  // them; only past the last / first view does it leave Step 4.
  // Systems = heating-system comparison and, in Sweden, rooftop solar — so in
  // Sweden it is worth opening even when heating is not in scope.
  const systemsAvailable = !isBE && baselineAgg?.avgHeatingKwhM2Yr != null;
  // Optimisation (2) and Results (3) are one view since 2026-11-24: the
  // shortlist simulates itself, so the trade-off chart and the simulated
  // results belong on the same page. Stage 3 is kept as an alias of 2.
  const toStaged = { n: 5, label: t("Staged Plan"), hint: t("work in progress — for now, which measure to do first on a limited budget.") };
  const toSystems = systemsAvailable ? { n: 4, label: t("Systems"), hint: t("compare heating-system alternatives for the selected renovation scenarios.") } : toStaged;
  const VIEW_NEXT: Record<number, { n: number; label: string; hint: string } | null> = {
    1: { n: 2, label: t("Packages & results"), hint: t("the best combinations are simulated automatically - compare them and choose one per building.") },
    2: toSystems,
    3: toSystems,
    4: toStaged,
    5: null,
  };
  const nextView = openStage != null ? VIEW_NEXT[openStage] ?? null : null;
  useEffect(() => {
    setWizardNextInfo(nextView ? { label: nextView.label, hint: nextView.hint } : null);
  }, [nextView?.label, nextView?.hint]);
  useEffect(() => () => setWizardNextInfo(null), []);
  const onFooterNext = useCallback(() => {
    if (nextView) { setOpenStage(nextView.n); return; }
    handleSaveAndContinue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextView?.n, handleSaveAndContinue]);
  const onFooterBack = useCallback(() => {
    const cur = openStage === 3 ? 2 : openStage;
    const prev = Object.entries(VIEW_NEXT).find(([k, v]) => v?.n === cur && k !== "3")?.[0];
    if (prev != null && cur !== (firstView === 3 ? 2 : firstView)) { setOpenStage(Number(prev)); return; }
    navigate("/step/3");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openStage, firstView, navigate, hasEnvelope]);
  useWizardStepNav({ onNext: onFooterNext, onBack: onFooterBack });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 24, width: "100%" }}>
      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>

      <div>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.6, color: "rgba(255,255,255,0.3)", marginBottom: 6, textTransform: "uppercase" }}>
          {t("Renovation Planning · Step 4")}
        </div>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: "#fff", margin: "0 0 6px" }}>{t("Renovation Calculator")}</h1>
        <p style={{ fontSize: 13, color: "rgba(255,255,255,0.45)", margin: 0, lineHeight: 1.6 }}>
          <>{t("Pick materials per component, combine them into packages, and simulate each against the baseline to compare energy, cost and carbon")}
            {geometries.length > 1 ? ` — ${t("across the {n} buildings from Step 3.", { n: geometries.length })}` : "."}</>
        </p>
      </div>

      {geometries.length === 0 && (
        <div style={{ borderRadius: 6, padding: "14px 16px", background: "rgba(232,136,12,0.1)", border: "1px solid rgba(232,136,12,0.25)" }}>
          <p style={{ fontSize: 12, color: "#E8880C", margin: 0 }}>{t("No buildings resolved yet — go back to Step 1/2 and select a location.")}</p>
        </div>
      )}

      {/* Decides the scope everything below designs for, so it sits above the
          views — shown on the first view (or when nothing envelope-wise is in
          scope, so the user can always get back to it). */}
      {/* Only when nothing to design is ticked: otherwise the same list (with the
          reasons) is the sidebar of Materials & packages. */}
      {geometries.length > 0 && !hasEnvelope && (
        <RecommendedMeasuresPanel
          recs={componentRecs}
          scope={components}
          overrides={scopeOverrides}
          buildingCount={recBuildings.length}
          showBbr={project.country === "Sweden" || project.country == null}
          onToggle={(c, include) => setProject({ renovationScopeOverrides: { ...(useWizardStore.getState().project.renovationScopeOverrides ?? {}), [c]: include } })}
          onReset={() => setProject({ renovationScopeOverrides: {} })}
        />
      )}

      {geometries.length > 0 && (
        <>
          <div ref={(el) => { stageRefs.current[1] = el; }} style={{ scrollMarginTop: 80 }} />
          {/* The four views of Step 4 - cards on arrival, a slim strip once inside one. */}
          <Step4Hub
            active={openStage === 3 ? 2 : openStage}
            onSelect={setOpenStage}
            views={(() => {
              const designed = livePackages.filter((p) => !p.isBaseline);
              const done = designed.filter((p) => pkgAggregate(p).avgTotalKwhM2Yr != null);
              const base = baselineAgg?.avgTotalKwhM2Yr ?? null;
              const best = base ? Math.max(...done.map((p) => Math.round(((base - (pkgAggregate(p).avgTotalKwhM2Yr ?? base)) / base) * 100)), -Infinity) : -Infinity;
              const running = designed.some((p) => p.buildings.some((b) => b.status === "queued" || b.status === "running"));
              return [
                { n: 1, title: t("Materials & Packages"), desc: t("Choose materials and build combinations"), icon: <Layers size={19} />,
                  status: base == null ? t("Baseline not run yet — run it here first")
                    : configs.length ? t(packageCombosList.length === 1 ? "{list} saved · {n} package" : "{list} saved · {n} packages", { list: configuredComponents.map((c) => `${c.cfgs.length} ${t(c.item.label).toLowerCase()}`).join(" · "), n: packageCombosList.length })
                    : t("As-built {base} kWh/m²·yr · pick materials per component", { base }) },
                { n: 2, title: t("Packages & results"), desc: t("Trade-offs, simulated automatically — choose a package per building"), icon: <BarChart3 size={19} />,
                  disabled: base == null || (!hasEnvelope && designed.length === 0),
                  status: running ? t("Simulations running — results fill in automatically")
                    : done.length ? `${t(done.length === 1 ? "{n} package vs baseline" : "{n} packages vs baseline", { n: done.length })}${best > -Infinity ? ` · ${t("best −{pct}% energy", { pct: best })}` : ""}`
                    : !hasEnvelope ? t("No envelope components ticked under Recommended measures")
                    : optimizerInput.disabledReason ?? t("Opens the trade-offs and simulates the best packages") },
                { n: 4, title: t("Systems"), desc: t(isUK ? "Heating-system alternatives for the selected scenarios" : "Heating-system alternatives and rooftop solar"), icon: <SlidersHorizontal size={19} />,
                  disabled: isBE || base == null,
                  status: isBE ? t("Not available for Belgium yet")
                    : base == null ? t("Needs the baseline")
                    : isUK ? t("Compare heating systems on this building's demand") : t("Compare heating systems and size rooftop solar") },
                { n: 5, title: t("Staged Plan"), desc: t("Spread the chosen packages over the years within a budget"), icon: <CalendarClock size={19} />,
                  // Work in progress (2026-11-24): opens, keeps its "Coming soon"
                  // tag, and for now holds the future-energy-prices comparison.
                  disabled: base == null, soon: true,
                  status: t("Work in progress — for now: which measure to do first on a limited budget") },
              ];
            })()}
          />
        </>
      )}

      {/* Which building the materials, trade-offs and simulations are for. One
          building at a time is the default: each gets its own recommendation
          and its own chosen package (✓), which Step 5 and the report use. */}
      {geometries.length > 1 && (openStage === 1 || inPackagesView || openStage === 4 || openStage === 5) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "rgba(255,255,255,0.45)", marginRight: 4 }}>{t("Designing for")}</span>
            <button type="button" onClick={() => setTargetIdx("all")}
              style={{ padding: "4px 10px", borderRadius: 99, fontSize: 12, cursor: "pointer",
                fontWeight: targetIdx === "all" ? 700 : 500,
                border: `1px dashed ${targetIdx === "all" ? "#8B6EAD" : "rgba(255,255,255,0.18)"}`,
                background: targetIdx === "all" ? "rgba(139,110,173,0.18)" : "transparent",
                color: targetIdx === "all" ? "#fff" : "rgba(255,255,255,0.55)" }}>
              {t("Same package for all ({n})", { n: geometries.length })}
            </button>
            {geometries.map((g, i) => {
              const on = targetIdx === i;
              const chosen = !!saved[`${g.lat.toFixed(6)},${g.lon.toFixed(6)}`];
              return (
                <button key={`${g.lat},${g.lon}`} type="button" onClick={() => setTargetIdx(i)}
                  title={chosen ? t("A package is chosen for this building") : t("No package chosen yet")}
                  style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px", borderRadius: 99,
                    fontSize: 12, fontWeight: on ? 700 : 500, cursor: "pointer", maxWidth: 230,
                    border: `1px solid ${on ? "#8B6EAD" : "rgba(255,255,255,0.12)"}`,
                    background: on ? "rgba(139,110,173,0.18)" : "transparent",
                    color: on ? "#fff" : "rgba(255,255,255,0.65)" }}>
                  {chosen ? <CheckCircle2 size={12} color="#2FB477" style={{ flexShrink: 0 }} />
                    : <span style={{ width: 12, height: 12, borderRadius: "50%", border: "1px solid rgba(255,255,255,0.3)", flexShrink: 0 }} />}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.address ?? t("Building {n}", { n: i + 1 })}</span>
                </button>
              );
            })}
          </div>
          <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.4)" }}>
            {targetIdx === "all"
              ? t("One package for every building. The trade-offs are estimated on {address}; pick a building above to get its own recommendation.", { address: geometries[0]?.address ?? t("the first building") })
              : t("{done} of {n} buildings have a chosen package.", { done: geometries.filter((g) => saved[`${g.lat.toFixed(6)},${g.lon.toFixed(6)}`]).length, n: geometries.length })}
          </div>
        </div>
      )}

      {/* Nothing to compare against until a baseline exists. It is copied from
          Step 3 when that covers these buildings; otherwise running it is an
          explicit choice, because it starts an EnergyPlus batch. */}
      {geometries.length > 0 && openStage === 1 && baselineAgg?.avgTotalKwhM2Yr == null && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "13px 16px", borderRadius: 6,
          background: "rgba(232,136,12,0.08)", border: "1px solid rgba(232,136,12,0.28)" }}>
          <span style={{ fontSize: 12.5, color: "rgba(255,255,255,0.7)", flex: 1, minWidth: 240 }}>
            {t("No as-built baseline for these buildings yet — run it in Step 3, or run it here.")}
          </span>
          <button
            onClick={submitBaseline}
            disabled={baselineRunning}
            style={{ display: "flex", alignItems: "center", gap: 7, padding: "9px 18px", borderRadius: 5, border: 0,
              background: baselineRunning ? "rgba(255,255,255,0.08)" : "linear-gradient(135deg,#5a9e1e,#2FB477)",
              color: baselineRunning ? "rgba(255,255,255,0.35)" : "#0a0d14",
              fontSize: 12.5, fontWeight: 700, cursor: baselineRunning ? "not-allowed" : "pointer" }}>
            {baselineRunning
              ? <><Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} /> {t("Running baseline…")}</>
              : <><Play size={13} /> {t("Run baseline energy simulation (EPSM)")}</>}
          </button>
        </div>
      )}

      {geometries.length > 0 && hasEnvelope && (
        <>

          {/* Supplier discount — the % the property owner gets off catalogue material
              prices; deducted from every material cost (Wikells is Sweden-only). */}
          {openStage === 1 && (<>
          {/* (The "These assemblies are for" select moved up into the building
              strip under the view bar, shared by Materials and Packages & results.) */}
          {configsSource && targetIdx !== "all" && (
            <div style={{ fontSize: 12, color: "rgba(255,255,255,0.5)", marginBottom: 10, lineHeight: 1.5 }}>
              {t("Starting from the build-ups saved for {source}. Add or remove any to make them this building's own; the trade-offs are always worked out for this building.",
                { source: configsSource === "all" ? t("all buildings") : geometries[Number(configsSource)]?.address ?? t("Building {n}", { n: Number(configsSource) + 1 }) })}
            </div>
          )}

          {/* Supplier discount sits behind a gear rather than as a banner at the top
              of the stage: it only applies to owners with negotiated Swedish supplier
              rates, and it was the first thing in the way of the material-picking
              flow. It now sits with the prices it modifies. */}
          {!isUK && !isBE && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, marginBottom: 8, position: "relative" }}>
              {(project.supplierDiscountPct || 0) > 0 && (
                <span style={{ fontSize: 11.5, color: "#2FB477", fontWeight: 600 }}>
                  {t("prices net of −{pct}%", { pct: project.supplierDiscountPct })}
                </span>
              )}
              <button
                onClick={() => setDiscountOpen((o) => !o)}
                title={t("Supplier discount — deducted from catalogue material prices")}
                style={{ display: "flex", alignItems: "center", gap: 5, background: "transparent", border: 0, cursor: "pointer",
                  color: (project.supplierDiscountPct || 0) > 0 ? "#2FB477" : "rgba(255,255,255,0.35)", fontSize: 12, padding: 2 }}>
                <Settings size={13} /> {t("Supplier discount")}
              </button>
              {discountOpen && (
                <>
                  <div onClick={() => setDiscountOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 30 }} />
                  <div style={{ position: "absolute", top: 24, right: 0, zIndex: 40, width: 290, padding: "12px 14px", borderRadius: 5,
                    background: "#0d1117", border: "1px solid rgba(255,255,255,0.15)", boxShadow: "0 12px 30px rgba(0,0,0,0.5)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "#fff", flex: 1 }}>{t("Supplier discount")}</div>
                      <button onClick={() => setDiscountOpen(false)} title={t("Close")}
                        style={{ background: "transparent", border: 0, cursor: "pointer", color: "rgba(255,255,255,0.45)", padding: 0, lineHeight: 1 }}>
                        <XCircle size={14} />
                      </button>
                    </div>
                    <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.5)", marginBottom: 9, lineHeight: 1.5 }}>
                      {t("Deducted from every catalogue material price (cost only — carbon is unaffected). Re-pick materials or rebuild packages to apply it to existing ones.")}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <input
                        type="number" min={0} max={90} step={1}
                        value={project.supplierDiscountPct || 0}
                        onChange={(e) => setProject({ supplierDiscountPct: Math.min(90, Math.max(0, Number(e.target.value) || 0)) })}
                        style={{ width: 78, padding: "6px 8px", borderRadius: 5, textAlign: "right",
                          background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.15)", color: "#fff", fontSize: 13, fontWeight: 600 }}
                      />
                      <span style={{ fontSize: 14, fontWeight: 700, color: "#2FB477" }}>%</span>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Component tabs + material picker (quantities shown are for building 1; each
              building's own quantity is computed at submission time from its own geometry) */}
          <div style={{ display: "grid", gridTemplateColumns: "260px 1fr", gap: 16 }}>
            {/* One list for what to renovate (the recommendation, with its reasons)
                and which part's materials are being picked — it used to be a
                separate "Recommended measures" box above this sidebar. */}
            <ComponentScopeList
              recs={componentRecs}
              scope={components}
              overrides={scopeOverrides}
              onToggle={(c, include) => setProject({ renovationScopeOverrides: { ...(useWizardStore.getState().project.renovationScopeOverrides ?? {}), [c]: include } })}
              onReset={() => setProject({ renovationScopeOverrides: {} })}
              targetKey={targetIdx === "all" ? null : (() => { const g = geometries[targetIdx]; return g ? recKeyByLatLon.get(`${g.lat},${g.lon}`) ?? null : null; })()}
              buildingCount={recBuildings.length}
              showBbr={project.country === "Sweden" || project.country == null}
              lineItems={lineItems}
              activeItemKey={activeItem?.key ?? null}
              onSelectItem={setActiveItemKey}
              savedCount={(k) => configs.filter((c) => c.componentKey === k).length}
              colorFor={(c) => COMPONENT_COLORS[c] ?? "var(--brand)"}
            />

            {activeItem && (
              <div style={{ borderRadius: 7, padding: "18px 20px", background: "rgba(255,255,255,0.03)", border: `1px solid ${COMPONENT_COLORS[activeItem.parentComponent] ?? "var(--brand)"}33` }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                  <h3 style={{ fontSize: 14, fontWeight: 600, color: "#fff", margin: 0 }}>{t(activeItem.label)}</h3>
                  <span style={{ fontSize: 12, color: "rgba(255,255,255,0.4)" }}>
                    {activeQuantity != null
                      ? `${activeQuantity.toLocaleString("sv-SE", { maximumFractionDigits: 1 })} ${t(quantityUnitLabel(activeItem.quantityKind))}${geometries.length > 1 ? ` (${pickedGeo?.address ?? t("building {n}", { n: pickedIdx + 1 })})` : ""}`
                      : t("quantity: manual entry needed")}
                  </span>
                </div>
                {activeQuantity == null && (
                  <div style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>
                    <input
                      type="number"
                      placeholder={t("Enter {unit}", { unit: t(quantityUnitLabel(activeItem.quantityKind)) })}
                      onChange={(e) => setManualOverrides((m) => ({ ...m, [activeItem.key]: Number(e.target.value) || 0 }))}
                      style={{ width: 140, padding: "6px 10px", borderRadius: 5, border: "1px solid rgba(255,255,255,0.15)", background: "rgba(255,255,255,0.05)", color: "#fff", fontSize: 12 }}
                    />
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.3)" }}>
                      {activeItem.key === "Doors" ? t("no automatic signal — enter a door count (applied to every building)") : t("no data source for this building yet")}
                    </span>
                  </div>
                )}
                {/* ── Design a new configuration ── */}
                <div style={{ borderBottom: "1px solid rgba(255,255,255,0.08)", paddingBottom: 12 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                    {(() => {
                      // Sweden costs a layer build-up from the nearest Wikells assembly;
                      // UK/BE price it layer by layer from their own catalogue.
                      const canLayers = !!kindForKey(activeItem.key);
                      const effective = draftMode === "layers" && !canLayers ? "catalogue" : draftMode;
                      // Catalogue first — pick a ready-made assembly to start, then
                      // switch to Build-from-layers to compose one from real layers.
                      return (["catalogue", "layers"] as const).map((m) => {
                        const disabled = m === "layers" && !canLayers;
                        const active = effective === m;
                        return (
                          <button key={m} disabled={disabled} onClick={() => setDraftMode(m)}
                            title={disabled ? t("Windows and doors are picked as whole units, not layer-composed") : undefined}
                            style={{ fontSize: 12, fontWeight: 600, padding: "4px 11px", borderRadius: 5,
                              cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.35 : 1,
                              border: `1px solid ${active ? "#8B6EAD" : "rgba(255,255,255,0.12)"}`,
                              background: active ? "#8B6EAD" : "transparent",
                              color: active ? "#0b1220" : "rgba(255,255,255,0.55)" }}>
                            {m === "catalogue" ? t("Catalogue assembly") : t("Build from layers")}
                          </button>
                        );
                      });
                    })()}
                    <input value={draftName} onChange={(e) => setDraftName(e.target.value)}
                      placeholder={t("Name (optional)")}
                      style={{ marginLeft: "auto", width: 180, padding: "5px 10px", borderRadius: 5,
                        border: "1px solid rgba(255,255,255,0.15)", background: "rgba(255,255,255,0.05)", color: "#fff", fontSize: 12 }} />
                  </div>

                  {(isUK || isBE) && (
                    <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.42)", lineHeight: 1.5, margin: "-2px 0 10px" }}>
                      {catalogueNote(isUK ? "gb" : "be")} {t("Hover an option for its price and carbon sources.")}
                    </div>
                  )}
                  {(draftMode === "layers" && kindForKey(activeItem.key)) ? (
                    <>
                      {/* Add to what is there, or build it new - same in every country.
                          Not for a new storey: there is nothing there to add to. */}
                      {isNewBuild ? (
                        <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", lineHeight: 1.5, marginBottom: 8 }}>
                          {t("New construction for the added storey — the U-value comes from these layers alone.")}
                        </div>
                      ) : (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                        <div style={{ display: "inline-flex", padding: 3, borderRadius: 5, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }}>
                          {([["add", "Add to existing"], ["replace", "Replace with new"]] as const).map(([m, label]) => (
                            <button key={m} type="button"
                              onClick={() => { if (m !== layerMode) { setLayerMode(m); setDraftLayers([]); } }}
                              style={{ padding: "5px 12px", borderRadius: 4, border: 0, cursor: "pointer", fontSize: 12, fontWeight: 600,
                                background: layerMode === m ? "#8B6EAD" : "transparent",
                                color: layerMode === m ? "#0b1220" : "rgba(255,255,255,0.6)" }}>
                              {t(label)}
                            </button>
                          ))}
                        </div>
                        <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", lineHeight: 1.5, flex: 1, minWidth: 220 }}>
                          {layerMode === "add"
                            ? <>{t("The existing {part} stays (first layer) — add insulation and finishes to it. The U-value includes what is already there.", { part: t(activeItem.label).toLowerCase() })}</>
                            : <>{t("The existing {part} is removed and built new — the U-value comes from the new layers alone. Demolition is not costed.", { part: t(activeItem.label).toLowerCase() })}</>}
                        </span>
                      </div>
                      )}
                      {!isNewBuild && baselineUForKey(activeItem.key, pickedGeo) != null && (
                        <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", marginBottom: 8, lineHeight: 1.5 }}>
                          {t("Compose the assembly layer by layer — the live U-value updates as you go.")}
                          {" "}{t("Aim")} <strong style={{ color: "#8B6EAD" }}>{t("below U {u}", { u: baselineUForKey(activeItem.key, pickedGeo)!.toFixed(2) })}</strong> {t("to improve this building's {part}.", { part: t(activeItem.label).toLowerCase() })}
                        </div>
                      )}
                      <AssemblyBuilder
                        key={effLayerMode}
                        kind={kindForKey(activeItem.key)!}
                        layers={draftLayers}
                        onChange={setDraftLayers}
                        materials={activeLayerMaterials}
                        presets={layerPresetsFor(layerCountry ?? "se", kindForKey(activeItem.key)!, effLayerMode)}
                        layerNote={layerCountry ? (l) => catalogueLayerNote(layerCountry, l)
                          : wikellsLayers ? (l) => { const n = wikellsLayerNote(l, wikellsLayers); return n ? t(n) : null; } : undefined}
                      />
                      <button onClick={saveLayerConfig} disabled={draftLayers.length === 0}
                        style={{ marginTop: 10, display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 15px",
                          borderRadius: 5, fontSize: 12, fontWeight: 600,
                          cursor: draftLayers.length ? "pointer" : "not-allowed", opacity: draftLayers.length ? 1 : 0.45,
                          border: "1px solid rgba(139,110,173,0.5)", background: "rgba(139,110,173,0.15)", color: "#8B6EAD" }}>
                        <Plus size={13} /> {t("Save as configuration")}
                      </button>
                    </>
                  ) : (
                    <>
                      {/* Sweden: a Wikells assembly can go ON the existing wall/roof/floor or
                          replace it. Not windows, not the new storey (always new). */}
                      {!isUK && !isBE && !isNewBuild && kindForKey(activeItem.key) && (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                          <div style={{ display: "inline-flex", padding: 3, borderRadius: 5, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }}>
                            {([["add", "Add to existing"], ["replace", "Replace with new"]] as const).map(([m, label]) => (
                              <button key={m} type="button" onClick={() => setLayerMode(m)}
                                style={{ padding: "5px 12px", borderRadius: 4, border: 0, cursor: "pointer", fontSize: 12, fontWeight: 600,
                                  background: layerMode === m ? "#8B6EAD" : "transparent",
                                  color: layerMode === m ? "#0b1220" : "rgba(255,255,255,0.6)" }}>
                                {t(label)}
                              </button>
                            ))}
                          </div>
                          <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", lineHeight: 1.5, flex: 1, minWidth: 220 }}>
                            {layerMode === "add"
                              ? <>{t("The existing {part} stays and the assembly is built onto it — the U-value combines both. Ticked items are saved this way.", { part: t(activeItem.label).toLowerCase() })}</>
                              : <>{t("The existing {part} is removed and the assembly replaces it — its own U-value applies. Demolition is not costed.", { part: t(activeItem.label).toLowerCase() })}</>}
                          </span>
                        </div>
                      )}
                      <LineItemPicker
                        item={activeItem}
                        items={activeCatalogue}
                        selectedCodes={activeCatalogueCodes}
                        onToggle={toggleCatalogueConfig}
                        recommendations={activeRecommendations}
                        boverketResources={activeBoverket}
                        baselineU={baselineUForKey(activeItem.key, pickedGeo)}
                      />
                    </>
                  )}
                </div>

                {/* ── Saved configurations for this component ── */}
                {(() => {
                  const mine = configs.filter((c) => c.componentKey === activeItem.key);
                  if (!mine.length) return null;
                  return (
                    <div style={{ marginTop: 14 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: "rgba(255,255,255,0.35)", marginBottom: 6 }}>
                        {t("Saved ({n}) — each becomes a package option", { n: mine.length })}
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {mine.map((c) => (
                          <div key={c.id} style={{ minWidth: 190, padding: "9px 11px", borderRadius: 5,
                            background: "rgba(139,110,173,0.07)", border: "1px solid rgba(139,110,173,0.28)" }}>
                            <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                              <span style={{ fontSize: 12, fontWeight: 600, color: "#fff", flex: 1 }}>{c.name}</span>
                              <button onClick={() => removeConfig(c.id)} title={t("Delete configuration")}
                                style={{ background: "transparent", border: 0, cursor: "pointer", color: "rgba(226,72,59,0.75)", padding: 0 }}>
                                <XCircle size={13} />
                              </button>
                            </div>
                            <div style={{ fontSize: 12, color: "#8B6EAD", fontWeight: 600, marginTop: 3 }}>
                              U {c.uValue?.toFixed(2) ?? "—"} W/m²K
                              {c.mode && kindForKey(c.componentKey) && !c.componentKey.startsWith("VertExt::") && (
                                <span style={{ fontWeight: 600, color: "rgba(255,255,255,0.5)" }}>
                                  {" · "}{c.mode === "add" ? t("added to existing") : t("replaces existing")}
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.5)", marginTop: 2 }}>
                              {c.costPerM2 != null ? `${fmtSEK(c.costPerM2)}/${activeItem.quantityKind === "area" ? "m²" : t("unit")}` : t("cost —")}
                              {" · "}
                              {c.carbonPerM2 != null ? `${c.carbonPerM2.toFixed(1)} kg CO₂e/m²` : t("carbon —")}
                            </div>
                            {c.costFromLayers && (
                              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.32)", marginTop: 3 }}>
                                {c.costApprox ? t("cost: Wikells material register, layer by layer (≈ some thicknesses interpolated), incl. overhead")
                                  : t("cost: Wikells material register, layer by layer, incl. overhead")}
                              </div>
                            )}
                            {c.costFromCode && (
                              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.32)", marginTop: 3 }}>
                                {t("cost from Wikells {code} (nearest, ΔU {du})", { code: c.costFromCode, du: c.costDeltaU?.toFixed(2) ?? "—" })}
                              </div>
                            )}
                            {c.carbonUnmatched && c.carbonUnmatched.length > 0 && (
                              <div style={{ fontSize: 11, color: "#E8880C", marginTop: 3 }}>
                                {layerCountry ? t("missing in the catalogue") : c.costFromLayers ? t("missing") : t("no Boverket data")}: {c.carbonUnmatched.join(", ")}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </>
          )}

          {/* UK / Belgium: the TABULA refurbishment tier stays as a one-click
              alternative to designing component by component above. */}
          {(isUK || isBE) && openStage === 1 && (
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase", color: "rgba(255,255,255,0.3)", margin: "6px 0 -4px" }}>
              {t("Or, in one click: a TABULA refurbishment tier")}
            </div>
          )}
          {(isUK || isBE) && openStage === 1 && (
            <div style={{ borderRadius: 7, padding: "18px 20px", background: "rgba(255,255,255,0.03)", border: "1px solid rgba(104,72,140,0.2)" }}>
              <UkTierPicker
                country={isBE ? "be" : "gb"}
                archetype={ukArchetype} selectedTier={ukTier} onSelect={setUkTier}
                quantities={geometries[0] ? ukQuantitiesFor(geometries[0], wwrByIndex[0] ?? null) : null} buildingCount={geometries.length}
                uSource={geometries[0]?.tabulaUSource ?? null}
              />
            </div>
          )}
          {/* The tier package is named after the tier; the builder above has its
              own name field, so no second name box here. */}
          {(isUK || isBE) && openStage === 1 && canAddPackage && (
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button onClick={() => addPackage()}
                style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 16px", borderRadius: 5, fontSize: 12, fontWeight: 600,
                  border: "1px solid rgba(47,180,119,0.4)", background: "rgba(47,180,119,0.12)", color: "#2FB477", cursor: "pointer" }}>
                <Plus size={13} /> {t("Simulate this tier as a package")}
              </button>
            </div>
          )}


          <div ref={(el) => { stageRefs.current[2] = el; }} style={{ scrollMarginTop: 80 }} />
        </>) }

      {geometries.length > 0 && (
        <>
          {/* The Packages card (combination list + Run buttons) was removed: packages are
              simulated from the Optimisation table's rows, which open Results when done. */}

          {/* ══ OPTIMISATION view ══ Pareto front over the fast degree-day
              physics, from the saved build-ups (UK with none saved: the DESNZ
              measure set). Each validated winner runs in EPSM and lands in Results. */}
          {hasEnvelope && inPackagesView && (
            <OptimizerPanel
              input={optimizerInput.input}
              disabledReason={optimizerInput.disabledReason}
              note={optimizerInput.note}
              onValidate={validateOptimizerPick}
              onShowResults={() => {
                setOpenStage(3);
                setTimeout(() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
              }}
              currency={isUK && configs.length === 0 ? "GBP" : MONEY}
              validatedKeys={validatedKeys}
              runningKeys={runningKeys}
              selectedKpis={project.selectedKpis}
              result={optResult}
              loading={optLoading}
              error={optError}
              scopeLabel={geometries.length > 1
                ? targetIdx === "all"
                  ? `${geometries[0]?.address ?? t("the first building")} (${t("standing in for all {n} buildings", { n: geometries.length })})`
                  : geometries[targetIdx]?.address ?? undefined
                : undefined}
              onOpenTable={() => stageRefs.current[3]?.scrollIntoView({ behavior: "smooth", block: "start" })}
            />
          )}
          {/* (Best value per component moved to 4.4 Staged plan, 2026-11-24.) */}

          {(<>
          <div ref={(el) => { stageRefs.current[3] = el; }} style={{ scrollMarginTop: 80 }} />

          {inPackagesView && (
          <>
          {/* Choosing happens in the table below (Choose column); this bar says
              for which building and moves on to the next one. (A separate
              "Choose the package" card listed the same packages again - removed
              2026-11-24 at the user's request.) */}
          {chooseTargets.length > 0 && baselinePkg && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12, padding: "10px 14px", borderRadius: 6,
              background: "rgba(139,110,173,0.06)", border: "1px solid rgba(139,110,173,0.3)" }}>
              <span style={{ fontSize: 13, color: "#fff", flex: 1, minWidth: 240 }}>
                {chosenForTarget && isOutOfSync(chosenForTarget)
                  ? <span style={{ color: "#E8880C" }}>⚠ {t("The package chosen for {target} uses build-ups or parts you changed in 4.1 — choose again below.", { target: targetLabel })}</span>
                  : chosenForTarget
                  ? <><CheckCircle2 size={13} color="#2FB477" style={{ verticalAlign: "-2px", marginRight: 5 }} />
                      {t("Chosen for {target}: {name}", { target: targetLabel, name: cleanPkgName(chosenForTarget.name) })}</>
                  : t("Choose a package for {target} in the table below.", { target: targetLabel })}
              </span>
              {pendingForTarget > 0 && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "#E8880C" }}>
                  <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} />
                  {t(pendingForTarget === 1 ? "{n} package still simulating" : "{n} packages still simulating", { n: pendingForTarget })}
                </span>
              )}
              {nextBuildingIdx != null && (
                <button type="button" onClick={() => { setTargetIdx(nextBuildingIdx); stageRefs.current[1]?.scrollIntoView({ behavior: "smooth", block: "start" }); }}
                  style={{ padding: "6px 13px", borderRadius: 5, fontSize: 12, fontWeight: 700, cursor: "pointer",
                    border: "1px solid #8B6EAD", background: chosenForTarget ? "#8B6EAD" : "transparent",
                    color: chosenForTarget ? "#0b1220" : "#8B6EAD" }}>
                  {t("Next building: {address} →", { address: geometries[nextBuildingIdx]?.address ?? t("Building {n}", { n: nextBuildingIdx + 1 }) })}
                </button>
              )}
            </div>
          )}

          {/* Prominent "EnergyPlus is running" banner so it's obvious a simulation
              is in flight and results will appear on their own (no click needed). */}
          {(() => {
            // Only show the banner for packages with active jobs
            let running = 0, done = 0, total = 0;
            for (const p of packages.filter((pk) => !pk.isBaseline && pk.buildings.some((b) => b.status === "queued" || b.status === "running"))) {
              for (const b of p.buildings) {
                total++;
                if (b.status === "completed" || b.status === "failed") done++;
                if (b.status === "queued" || b.status === "running") running++;
              }
            }
            if (running === 0) return null;
            return (
              <div style={{ display: "flex", alignItems: "center", gap: 11, margin: "0 0 12px", padding: "11px 14px", borderRadius: 5,
                background: "rgba(232,136,12,0.10)", border: "1px solid rgba(232,136,12,0.32)" }}>
                <span style={{ width: 15, height: 15, borderRadius: "50%", border: "2px solid rgba(232,136,12,0.3)",
                  borderTopColor: "#E8880C", display: "inline-block", animation: "spin 0.9s linear infinite", flexShrink: 0 }} />
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "#E8880C" }}>
                  {t("Running EnergyPlus simulations… {done}/{total} runs done", { done, total })}
                  {geometries.length ? ` (${t(Math.round(total / geometries.length) === 1 ? "{n} package" : "{n} packages", { n: Math.max(1, Math.round(total / geometries.length)) })} × ${t(geometries.length === 1 ? "{n} building" : "{n} buildings", { n: geometries.length })})` : ""}.
                  <span style={{ fontWeight: 500, color: "rgba(255,255,255,0.6)", marginLeft: 6 }}>
                    {t("This can take a minute — results fill in below automatically, no need to click.")}
                  </span>
                </span>
              </div>
            );
          })()}

          {/* Run the saved packages in EnergyPlus from here too — Results is where
              people look for them, not only the Materials view. */}
          {unsimulatedCombos.length > 0 && (
            <div style={{ borderRadius: 6, padding: "12px 16px", margin: "0 0 12px",
              background: "rgba(255,255,255,0.03)", border: "1px dashed rgba(255,255,255,0.18)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "#fff", flex: 1 }}>
                  {t(activeCombos.length === 1 ? "{n} of {total} designed package not simulated yet" : "{n} of {total} designed packages not simulated yet", { n: unsimulatedCombos.length, total: activeCombos.length })}
                </span>
                <button onClick={() => simulateConfiguredPackages(true)}
                  style={{ display: "flex", alignItems: "center", gap: 7, padding: "8px 16px", borderRadius: 5,
                    fontSize: 12.5, fontWeight: 700, border: "1px solid rgba(47,180,119,0.45)",
                    background: "rgba(47,180,119,0.14)", color: "#2FB477", cursor: "pointer" }}>
                  <Play size={14} /> {t("Run EnergyPlus")} · {t(unsimulatedCombos.length === 1 ? "{n} package" : "{n} packages", { n: unsimulatedCombos.length })}
                </button>
              </div>
              {/* With optimiser estimates they're rows in the table below. */}
              {estimateRows.length === 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {unsimulatedCombos.map((combo) => (
                  <div key={comboKey(combo)} style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>
                    · {combo.map((c) => c.name).join("  +  ")}
                  </div>
                ))}
              </div>
              )}
            </div>
          )}

          {/* Two read-outs of the same batch: per-package aggregates, or a
              per-building matrix (baseline vs every package, one row per address). */}
          <div style={{ borderRadius: 7, background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)", padding: "16px 18px" }}>
            {/* Titled like the HVAC panel below it: this table is the envelope /
                component-material side of the comparison, and without a heading
                it was not obvious which half of the retrofit it covered. */}
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <span style={{ padding: 6, borderRadius: 5, background: "rgba(139,110,173,0.16)", color: "#8B6EAD", display: "flex" }}>
                <Layers size={16} />
              </span>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: "#fff" }}>{t("Simulated packages · EnergyPlus")}</span>
                <span style={{ display: "block", fontSize: 12, color: "rgba(255,255,255,0.4)" }}>
                  {t("Verified outcomes against the as-built baseline: heating and total energy per package and building, cost and carbon upfront and over 50 years.")}
                </span>
              </span>
            </div>
            {stalePackages.length > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 10, padding: "8px 12px", borderRadius: 5,
                fontSize: 12, color: "rgba(255,255,255,0.6)", background: "rgba(255,255,255,0.03)", border: "1px dashed rgba(255,255,255,0.15)" }}>
                <span style={{ flex: 1 }}>
                  {t(stalePackages.length === 1
                    ? "{n} earlier package is hidden — it uses a part or build-up no longer selected in Materials & packages."
                    : "{n} earlier packages are hidden — they use parts or build-ups no longer selected in Materials & packages.", { n: stalePackages.length })}
                </span>
                <button type="button" onClick={() => {
                  const gone = new Set(stalePackages.map((p) => p.id));
                  setProject({ renovationCalcPackages: useWizardStore.getState().project.renovationCalcPackages.filter((p) => !gone.has(p.id)) });
                }} style={{ padding: "4px 10px", borderRadius: 5, fontSize: 12, fontWeight: 600, cursor: "pointer",
                  border: "1px solid rgba(255,255,255,0.18)", background: "transparent", color: "rgba(255,255,255,0.7)" }}>
                  {t("Delete them")}
                </button>
              </div>
            )}
            {(baselinePkg?.buildings.length ?? 0) > 1 && (
              <div style={{ display: "flex", gap: 4, marginBottom: 12 }}>
                {([["package", "By package"], ["building", "By building"]] as const).map(([v, label]) => (
                  <button key={v} onClick={() => setResultView(v)}
                    style={{ padding: "5px 12px", borderRadius: 4, fontSize: 12, fontWeight: 600, cursor: "pointer",
                      border: `1px solid ${resultView === v ? "#8B6EAD" : "rgba(255,255,255,0.12)"}`,
                      background: resultView === v ? "#8B6EAD" : "transparent",
                      color: resultView === v ? "#0b1220" : "rgba(255,255,255,0.5)" }}>
                    {t(label)}
                  </button>
                ))}
              </div>
            )}
            {resultView === "package" ? (
            <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
              <span style={{ fontSize: 12, color: "rgba(255,255,255,0.4)" }}>{t("Sort by:")}</span>
              {([["default", "Simulated first"], ["energy", "Energy"], ["cost", "Cost"], ["lcc", "50-yr cost"], ["lcCarbon", "50-yr carbon"]] as const).map(([k, lbl]) => (
                <button key={k} onClick={() => setResultSort(k)} style={{
                  fontSize: 12, fontWeight: 600, padding: "3px 10px", borderRadius: 5, cursor: "pointer",
                  border: `1px solid ${resultSort === k ? "#8B6EAD" : "rgba(255,255,255,0.12)"}`,
                  background: resultSort === k ? "#8B6EAD" : "transparent",
                  color: resultSort === k ? "#0b1220" : "rgba(255,255,255,0.55)" }}>{t(lbl)}</button>
              ))}
              {estimateRows.length > 0 && (
                <label style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 7, cursor: "pointer",
                  fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.6)" }}>
                  <input type="checkbox" checked={includeEstimates} onChange={(e) => setIncludeEstimates(e.target.checked)}
                    style={{ accentColor: "#E8880C" }} />
                  {t(estimateRows.length === 1 ? "Include {n} unsimulated package (estimates)" : "Include {n} unsimulated packages (estimates)", { n: estimateRows.length })}
                </label>
              )}
            </div>
            {includeEstimates && estimateRows.length > 0 && (
              <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", marginBottom: 8, lineHeight: 1.5 }}>
                {t("Rows marked")} <b style={{ color: "#E8880C" }}>{t("≈ estimate")}</b> {t("are not simulated yet — quick degree-day figures from the optimiser, usually somewhat optimistic.")}
                {" "}{t("Press")} <b>{t("Simulate")}</b> {t("to replace them with EnergyPlus results.")}
              </div>
            )}
            <div style={{ display: "grid", gridTemplateColumns: TABLE_COLS, gap: 10, padding: "0 4px 8px", borderBottom: "1px solid rgba(255,255,255,0.07)", marginBottom: 8 }}>
              {(() => {
                // Plain-language explanations behind the ⓘ on each heading, using the
                // same discount rate and carbon factor the columns are computed with.
                const rate = Math.round((optimizerInput.input?.params.discount_rate
                  ?? assumptionValue(isUK ? "UK" : isBE ? "BE" : "SE", "discount_rate") ?? 0.03) * 1000) / 10;
                const cf = lcCarbonFactor != null ? t("{v} kg CO₂e per kWh", { v: Math.round(lcCarbonFactor * 1000) / 1000 }) : t("the heating carbon factor");
                return [
                { k: "exp", l: "" },
                { k: "pkg", l: t("Package") },
                { k: "cost", l: t("Cost"), sub: (isUK
                  ? t("tiers & DESNZ optimiser: installed, {basis} · catalogue picks: materials incl. VAT, excl. labour", { basis: UK_COST_PRICE_BASIS })
                  : isBE ? t("catalogue picks: materials incl. VAT, excl. labour · TABULA tiers: no cost data")
                  : t("installed — materials + labour (Wikells), one-off")),
                  info: t("What the renovation itself costs, paid once when you renovate: the new materials plus the labour to install them. Doing nothing (the baseline) costs 0 here.") },
                { k: "carbon", l: t("Carbon"), sub: isUK || isBE ? t("embodied A1-A3 (materials catalogue)") : t("embodied A1–A5: production, transport, installation"),
                  info: isUK || isBE
                    ? t("The emissions from making the new materials (the production stage, A1–A3), released once when you renovate. Doing nothing emits 0 here.")
                    : t("The emissions caused by the renovation itself, released once: making the new materials (A1–A3), transporting them to the site (A4), and installing them, including the material wasted on site (A5). Values from Boverket's climate database. Demolition of removed layers and later replacements are not included. Doing nothing emits 0 here.") },
                { k: "lcc", l: t("50-yr cost"), sub: t("cost + replacements + 50 yrs of energy at today's price, discounted"),
                  info: t("The upfront cost, PLUS replacing parts that wear out within 50 years (e.g. windows after 40), PLUS 50 years of energy bills at today's energy price. Later costs are discounted by {rate}% a year, because money spent in the future counts for less than money spent today. Compare with the baseline: if a package's 50-year cost is higher, its energy savings do not pay back what it costs.", { rate }) },
                { k: "lcco2", l: t("50-yr carbon"), sub: t("embodied + replacements + 50 yrs of energy"),
                  info: t("The material emissions, PLUS the materials of replacements within 50 years, PLUS 50 years of emissions from the energy the building uses ({cf}). Compare with the baseline: if a package's 50-year carbon is higher, making its materials emits more than its energy savings avoid in 50 years.", { cf }) },
                { k: "heat", l: t("Heating"), sub: "kWh/m²·yr",
                  info: t("The heat the building needs per m² of heated floor area per year, from the EnergyPlus simulation.") },
                { k: "total", l: t("Total energy"), sub: isUK || isBE
                    ? t("heating + hot water + cooling + lighting + equipment, kWh/m²·yr")
                    : t("heating + hot water + cooling, kWh/m²·yr (household electricity excluded, as in energy declarations)"),
                  info: isUK || isBE
                    ? t("All simulated energy per m² per year: heating, hot water, cooling, lighting and equipment.")
                    : t("Simulated heating + hot water + cooling per m² per year. Household electricity (appliances, lighting in flats) is simulated for the heat it gives off, but not counted here - the same rule as Swedish energy declarations.") },
                { k: "status", l: t("Status") },
                { k: "choose", l: t("Choose"), info: t("Choose the package for the building(s) selected above. Each building can have a different one; Step 5 and the report use them.") },
              ] as { k: string; l: string; sub?: string; info?: string }[];
              })().map((h) => (
                <span key={h.k} style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.35)", textTransform: "uppercase", letterSpacing: 1 }}>
                  {h.l}
                  {h.info && (
                    <span title={h.info} aria-label={h.info} tabIndex={0}
                      style={{ display: "inline-flex", verticalAlign: "-1px", marginLeft: 4, cursor: "help", color: "rgba(255,255,255,0.45)" }}>
                      <Info size={11} />
                    </span>
                  )}
                  {h.sub && (
                    <span style={{ display: "block", fontSize: 8.5, fontWeight: 600, letterSpacing: 0, textTransform: "none", color: "rgba(255,255,255,0.22)", lineHeight: 1.3, marginTop: 2 }}>
                      {h.sub}
                    </span>
                  )}
                </span>
              ))}
            </div>
            {tableRows.map((row) => {
              if (row.kind === "est") {
                const m = rowMetrics(row);
                const running = runningKeys.has(row.key);
                return (
                  <div key={row.id} style={{ display: "grid", gridTemplateColumns: TABLE_COLS, gap: 10, padding: "8px 4px", alignItems: "center",
                    borderBottom: "1px solid rgba(255,255,255,0.04)", borderLeft: "2px dashed rgba(232,136,12,0.45)" }}>
                    <span />
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.85)" }}>
                      {(rowTags[row.id] ?? []).length > 0 && (
                        <span style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 3 }}>
                          {rowTags[row.id]!.map((tag) => (
                            <span key={tag} style={{ fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 99, background: ROW_TAG_STYLE[tag]?.bg, color: ROW_TAG_STYLE[tag]?.fg }}>{t(tag)}</span>
                          ))}
                        </span>
                      )}
                      {row.parts.map(([k, v]) => (
                        <span key={k} style={{ display: "block", fontSize: 12 }}>
                          <span style={{ color: "rgba(255,255,255,0.45)" }}>{t(k)}:</span> {v}
                        </span>
                      ))}
                      <span style={{ display: "inline-block", marginTop: 3, fontSize: 11, fontWeight: 700, padding: "1px 6px", borderRadius: 99,
                        color: "#E8880C", background: "rgba(232,136,12,0.12)" }}>{t("≈ estimate · not simulated")}</span>
                    </span>
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.6)" }}>{m.cost == null ? "—" : fmtSEK(m.cost)}</span>
                    <span style={{ fontSize: 12, color: "#4A90E2" }}>{m.carbon == null ? "—" : `${m.carbon.toLocaleString(isUK ? "en-GB" : "sv-SE")} kg`}</span>
                    <span style={{ fontSize: 12, color: "#B8A3D0" }}>{m.lcc == null ? "—" : `≈ ${fmtSEK(m.lcc)}`}
                      {m.lcc != null && m.repl.cost > 0 && <span style={{ display: "block", fontSize: 11, color: "rgba(255,255,255,0.45)" }}>{t("incl. {v} replacements", { v: fmtSEK(m.repl.cost) })}</span>}
                    </span>
                    <span style={{ fontSize: 12, color: "#4A90E2" }}>{m.lcc_c == null ? "—" : `≈ ${m.lcc_c.toLocaleString(isUK ? "en-GB" : "sv-SE")} kg`}
                      {m.lcc_c != null && m.repl.carbon > 0 && <span style={{ display: "block", fontSize: 11, color: "rgba(255,255,255,0.45)" }}>{t("incl. {v} kg replacements", { v: m.repl.carbon.toLocaleString(isUK ? "en-GB" : "sv-SE") })}</span>}
                    </span>
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>{row.heat == null ? "—" : `≈ ${row.heat}`}</span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.7)" }}>
                      {row.total == null ? "—" : `≈ ${row.total}`}
                      {vsBaseline(row.total, targetBaseAgg?.avgTotalKwhM2Yr ?? null, false)}
                    </span>
                    <span>
                      {running ? (
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600, color: "#E8880C" }}>
                          <Loader2 size={11} style={{ animation: "spin 1s linear infinite" }} /> {t("Running…")}
                        </span>
                      ) : (
                        <button onClick={() => validateOptimizerPick(row.pt)}
                          style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600,
                            padding: "5px 10px", borderRadius: 5, cursor: "pointer",
                            border: "1px solid rgba(47,180,119,0.45)", background: "rgba(47,180,119,0.14)", color: "#2FB477" }}>
                          <Play size={11} /> {t("Simulate")}
                        </button>
                      )}
                    </span>
                    <span />
                  </div>
                );
              }
              const pkg = row.pkg;
              const agg = pkgAggregate(pkg);
              const expanded = expandedPkg === pkg.id;
              return (
                <div key={pkg.id}>
                  <div style={{
                    display: "grid", gridTemplateColumns: TABLE_COLS, gap: 10, padding: "8px 4px", alignItems: "center",
                    borderBottom: "1px solid rgba(255,255,255,0.04)",
                    // The baseline is the reference every other row is measured against — mark it.
                    background: pkg.isBaseline ? "rgba(255,255,255,0.035)" : undefined,
                    borderLeft: pkg.isBaseline ? "2px solid rgba(255,255,255,0.25)" : "2px solid transparent",
                  }}>
                    <button
                      onClick={() => setExpandedPkg(expanded ? null : pkg.id)}
                      style={{ background: "transparent", border: 0, cursor: "pointer", color: "rgba(255,255,255,0.4)", padding: 0 }}
                      title={expanded ? t("Hide per-building breakdown") : t("Show per-building breakdown")}
                    >
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                    <span style={{ fontSize: 12, fontWeight: 600, color: pkg.isBaseline ? "rgba(255,255,255,0.5)" : "#fff", minWidth: 0 }}>
                      {(rowTags[row.id] ?? []).length > 0 && (
                        <span style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 3 }}>
                          {rowTags[row.id]!.map((tag) => (
                            <span key={tag} style={{ fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 99, background: ROW_TAG_STYLE[tag]?.bg, color: ROW_TAG_STYLE[tag]?.fg }}>{t(tag)}</span>
                          ))}
                        </span>
                      )}
                      <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: pkg.color, marginRight: 6 }} />
                      {pkg.isBaseline ? t(pkg.name) : cleanPkgName(pkg.name, targetIdx === "all" ? undefined : geometries[targetIdx]?.address)}{agg.n > 1 ? ` (${t("{n} buildings", { n: agg.n })})` : ""}
                      {/* Applied envelope U-values — makes an uninsulated pick (which
                          replaces, never adds to, the baseline U) explain its own result. */}
                      {!pkg.isBaseline && isOutOfSync(packages.find((x) => x.id === pkg.id) ?? pkg) && (
                        <span style={{ display: "block", fontSize: 11, marginTop: 3, color: "#E8880C", fontWeight: 600 }}>
                          ⚠ {t("Uses build-ups or parts you have since changed in 4.1 — kept because it is chosen for a building.")}
                        </span>
                      )}
                      {!pkg.isBaseline && ((!isUK && !isBE) || pkgCostSource(pkg) === "catalogue") && (() => {
                        const us = appliedUValues(pkg, itemByCode);
                        if (!us.length) return null;
                        return (
                          <span style={{ display: "block", fontSize: 11, marginTop: 3, color: "rgba(255,255,255,0.4)", fontWeight: 500 }}>
                            {t("applies")}{" "}
                            {us.map((x, i) => (
                              <span key={x.label}>
                                {i > 0 ? " · " : ""}{x.label} U{" "}
                                {/* Windows are judged on window scales (triple ≈ 0.8 is good). */}
                                <span style={{ fontWeight: 600, color: /window|fönster/i.test(x.label)
                                  ? (x.u > 1.6 ? "#E2483B" : x.u > 1.2 ? "#E8880C" : "#2FB477")
                                  : (x.u > 0.4 ? "#E2483B" : x.u > 0.3 ? "#E8880C" : "#2FB477") }}>
                                  {x.u.toFixed(2)}
                                </span>
                              </span>
                            ))}
                          </span>
                        );
                      })()}
                      {/* Worse-than-baseline guardrail: if the package's average total
                          energy exceeds the as-built baseline, say why in plain terms. */}
                      {!pkg.isBaseline && agg.avgTotalKwhM2Yr != null && baselineAggFor(pkg)?.avgTotalKwhM2Yr != null
                        && agg.avgTotalKwhM2Yr > baselineAggFor(pkg)!.avgTotalKwhM2Yr! && (
                        <span style={{ display: "block", fontSize: 11, marginTop: 3, color: "#E2483B", fontWeight: 600, lineHeight: 1.4 }}>
                          ⚠ {t("Less insulated than the current building — this raises energy use. Choose an assembly with insulation (e.g. M95 / M145 walls, or an insulated roof).")}
                        </span>
                      )}
                    </span>
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.65)" }} title={isUK && agg.totalCostSEK != null ? t("DESNZ install costs, {basis}; doors not costed", { basis: UK_COST_PRICE_BASIS }) : undefined}>
                      {agg.totalCostSEK == null ? "—" : fmtSEK(agg.totalCostSEK)}
                      {!pkg.isBaseline && agg.totalCostSEK == null && pkgCostSource(pkg) === "catalogue" && (
                        <span style={{ display: "block", fontSize: 11, color: "#E8880C", marginTop: 2 }}>
                          {t("a material has no price in the catalogue")}
                        </span>
                      )}
                    </span>
                    <span style={{ fontSize: 12, color: "#4A90E2" }} title={pkgCostSource(pkg) === "catalogue" ? t("Materials catalogue, embodied carbon A1-A3") : isUK && agg.totalCarbonKgCO2e != null ? t("DESNZ insulation factor + Boverket window proxy") : undefined}>
                      {agg.totalCarbonKgCO2e == null ? "—"
                        : `${agg.totalCarbonKgCO2e.toLocaleString(isUK ? "en-GB" : "sv-SE")} kg${pkgCostSource(pkg) === "desnz" ? "*" : pkgCostSource(pkg) === "catalogue" && (isUK || isBE) ? "†" : ""}`}
                    </span>
                    {(() => {
                      const m = rowMetrics(row);
                      return (<>
                        <span style={{ fontSize: 12, color: "#B8A3D0", fontWeight: 600 }}
                          title={t("Cost today + replacements within 50 years + 50 years of energy at {price} per kWh, discounted (same price and rate as the optimiser). The future energy prices panel below tests other prices.", { price: lccPrice?.toFixed(3) ?? "—" })}>
                          {m.lcc == null ? "—" : fmtSEK(m.lcc)}
                          {m.lcc != null && m.repl.cost > 0 && (
                            <span style={{ display: "block", fontSize: 11, fontWeight: 500, color: "rgba(255,255,255,0.45)" }}>
                              {t("incl. {v} replacements", { v: fmtSEK(m.repl.cost) })}
                            </span>
                          )}
                        </span>
                        <span style={{ fontSize: 12, color: "#4A90E2" }}
                          title={t("Embodied carbon + replacements + 50 years of energy at {v} kg CO₂e per kWh", { v: lcCarbonFactor?.toFixed(3) ?? "—" })}>
                          {m.lcc_c == null ? "—" : `${m.lcc_c.toLocaleString(isUK ? "en-GB" : "sv-SE")} kg`}
                          {m.lcc_c != null && m.repl.carbon > 0 && (
                            <span style={{ display: "block", fontSize: 11, color: "rgba(255,255,255,0.45)" }}>
                              {t("incl. {v} kg replacements", { v: m.repl.carbon.toLocaleString(isUK ? "en-GB" : "sv-SE") })}
                            </span>
                          )}
                        </span>
                      </>);
                    })()}
                    <span style={{ fontSize: 12, color: "rgba(255,255,255,0.65)" }}>
                      {agg.avgHeatingKwhM2Yr ?? "—"}
                      {vsBaseline(agg.avgHeatingKwhM2Yr, baselineAggFor(pkg)?.avgHeatingKwhM2Yr ?? null, pkg.isBaseline)}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: pkg.isBaseline ? "rgba(255,255,255,0.6)" : "#2FB477" }}>
                      {agg.avgTotalKwhM2Yr ?? "—"}
                      {vsBaseline(agg.avgTotalKwhM2Yr, baselineAggFor(pkg)?.avgTotalKwhM2Yr ?? null, pkg.isBaseline)}
                    </span>
                    <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      {agg.running > 0 && <Loader2 size={13} color="#E8880C" style={{ animation: "spin 1s linear infinite" }} />}
                      {/* Pending but nothing in flight = never submitted. A spinner
                          here claims work is happening when none is. */}
                      {agg.running === 0 && agg.pending > 0 && (
                        <span title={t("Not simulated yet")} style={{ fontSize: 12, color: "rgba(255,255,255,0.3)" }}>{t("not run")}</span>
                      )}
                      {agg.pending === 0 && agg.failed === 0 && <CheckCircle2 size={13} color="#2FB477" />}
                      {agg.failed > 0 && <XCircle size={13} color="#E2483B" />}
                      {(agg.failed > 0 || agg.pending > 0) && (
                        <button onClick={() => retryPackage(packages.find((p) => p.id === pkg.id) ?? pkg)}
                          title={agg.failed > 0 ? t("Retry failed buildings") : t("Re-run stuck buildings")}
                          style={{ background: "transparent", border: 0, cursor: "pointer",
                            color: agg.failed > 0 ? "#E2483B" : "rgba(255,255,255,0.35)" }}>
                          <RefreshCw size={12} />
                        </button>
                      )}
                      <span style={{ fontSize: 11, color: "rgba(255,255,255,0.3)" }}>{agg.completed}/{agg.n}</span>
                    </span>
                    <span>
                      {canChoose(pkg) && (() => {
                        const on = chosenForTarget?.id === pkg.id;
                        return (
                          <button type="button" onClick={() => choosePkg(pkg.id)}
                            title={on ? t("Chosen — click again to undo") : t("Choose this package for {target}", { target: targetLabel })}
                            style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 9px", borderRadius: 5, fontSize: 11.5, fontWeight: 700, cursor: "pointer",
                              border: `1px solid ${on ? "#2FB477" : "rgba(139,110,173,0.6)"}`,
                              background: on ? "rgba(47,180,119,0.16)" : "transparent", color: on ? "#2FB477" : "#B8A3D0" }}>
                            {on ? <><CheckCircle2 size={11} /> {t("Chosen")}</> : t("Choose")}
                          </button>
                        );
                      })()}
                    </span>
                  </div>
                  {expanded && (
                    <div style={{ padding: "6px 4px 10px 34px", display: "flex", flexDirection: "column", gap: 4 }}>
                      {pkg.buildings.map((b) => (
                        <div key={`${pkg.id}-${b.address}-${b.lat}-${b.lon}`} style={{ display: "grid", gridTemplateColumns: BREAKDOWN_COLS, gap: 10, fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.address}</span>
                          <span>{b.costSEK == null ? "—" : fmtSEK(b.costSEK)}</span>
                          <span>{b.carbonKgCO2e == null ? "—" : `${b.carbonKgCO2e.toLocaleString(isUK ? "en-GB" : "sv-SE")} kg`}</span>
                          <span /><span />
                          <span>{b.heatingKwhM2Yr ?? "—"}</span>
                          <span>
                            {b.totalKwhM2Yr ?? "—"}
                            {/* UK gas-boiler runs: what a household's gas meter would read. */}
                            {isUK && b.totalGasKwh != null && (
                              <span style={{ display: "block", fontSize: 11, color: "#E8880C" }}>
                                {t("gas {v} kWh/yr per home", { v: Math.round(b.totalGasKwh / Math.max(1, b.dwellings ?? 1)).toLocaleString("en-GB") })}
                              </span>
                            )}
                          </span>
                          {(() => {
                            const done = isBuildingSettled(b);
                            return (
                              <span style={{ color: b.status === "failed" ? "#fca5a5" : done ? "#2FB477" : "#E8880C" }} title={b.error ?? undefined}>
                                {done ? t("completed") : t(b.status)}
                              </span>
                            );
                          })()}
                          <span />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {packages.length === 0 && (
              <p style={{ fontSize: 12, color: "rgba(255,255,255,0.3)", padding: "8px 4px" }}>{t("No packages yet.")}</p>
            )}
            {isUK && packages.some((p) => pkgCostSource(p) === "desnz" && pkgAggregate(p).totalCostSEK != null) && (
              <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", padding: "6px 4px 0" }}>
                * {UK_COST_CARBON_SOURCE_NOTE}
              </p>
            )}
            {(isUK || isBE) && packages.some((p) => pkgCostSource(p) === "catalogue") && (
              <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", padding: "6px 4px 0" }}>
                † {catalogueNote(isUK ? "gb" : "be")} {t("Package cost = material per m² × each building's own area; labour and installation are not included.")}
              </p>
            )}
            </>
            ) : (
              /* Per-building matrix — every address as a row, baseline total next
                 to each package's total, so one building can be read across all
                 designs (and a package that WORSENS a building shows red per row). */
              <div style={{ overflowX: "auto" }}>
                {(() => {
                  const others = packages.filter((p) => !p.isBaseline);
                  const rows = baselinePkg?.buildings ?? [];
                  const cols = `minmax(150px,1.6fr) 92px ${others.map(() => "minmax(96px,1fr)").join(" ")}`;
                  const findTotal = (pkg: RenovationCalcPackage, b: RenovationCalcBuildingResult) =>
                    pkg.buildings.find((x) => x.address === b.address && x.lat === b.lat && x.lon === b.lon)?.totalKwhM2Yr ?? null;
                  const delta = (v: number | null, base: number | null) => {
                    if (v == null || base == null || base === 0) return null;
                    const pct = Math.round(((v - base) / base) * 100);
                    return (
                      <span style={{ fontSize: 11, fontWeight: 600, marginLeft: 4, color: pct < 0 ? "#2FB477" : pct > 0 ? "#E2483B" : "rgba(255,255,255,0.35)" }}>
                        {pct === 0 ? "±0%" : `${pct < 0 ? "▼" : "▲"}${Math.abs(pct)}%`}
                      </span>
                    );
                  };
                  const th = { fontSize: 11, fontWeight: 600, textTransform: "uppercase" as const, letterSpacing: 1 };
                  // Buildings are identified by rounded coordinates, the same basis
                  // Step 3 uses to match its shortlist — addresses are not unique
                  // and are sometimes just "Building 3".
                  const bKeyOf = (b: RenovationCalcBuildingResult) => `${b.lat.toFixed(6)},${b.lon.toFixed(6)}`;
                  const savedFor = (b: RenovationCalcBuildingResult) => saved[bKeyOf(b)];
                  const savePick = (b: RenovationCalcBuildingResult, pkgId: string) => {
                    const key = bKeyOf(b);
                    const next = { ...saved };
                    if (next[key] === pkgId) delete next[key]; else next[key] = pkgId;
                    setProject({ selectedPackageByBuilding: next });
                  };
                  return (
                    <div style={{ minWidth: 460 }}>
                      <div style={{ display: "grid", gridTemplateColumns: cols, gap: 10, padding: "0 4px 8px", borderBottom: "1px solid rgba(255,255,255,0.07)", marginBottom: 6 }}>
                        <span style={{ ...th, color: "rgba(255,255,255,0.35)" }}>{t("Building")}</span>
                        <span style={{ ...th, color: "rgba(255,255,255,0.35)" }}>{t("Baseline")}</span>
                        {others.map((p) => (
                          <span key={p.id} style={{ ...th, letterSpacing: 0.4, color: "rgba(255,255,255,0.55)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={p.name}>
                            <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: p.color, marginRight: 5 }} />
                            {p.name}
                          </span>
                        ))}
                      </div>
                      {rows.length === 0 && <p style={{ fontSize: 12, color: "rgba(255,255,255,0.3)", padding: "8px 4px" }}>{t("Run a package to compare buildings.")}</p>}
                      {rows.map((b) => (
                        <div key={`${b.address}-${b.lat}-${b.lon}`} style={{ display: "grid", gridTemplateColumns: cols, gap: 10, padding: "7px 4px", alignItems: "center", borderBottom: "1px solid rgba(255,255,255,0.04)" }}>
                          <span style={{ fontSize: 12, color: "#fff", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={b.address}>{b.address}</span>
                          <span style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>{b.totalKwhM2Yr ?? "—"}</span>
                          {others.map((p) => {
                            const v = findTotal(p, b);
                            const isSaved = savedFor(b) === p.id;
                            return (
                              <button key={p.id}
                                onClick={() => v != null && savePick(b, p.id)}
                                disabled={v == null}
                                title={v == null ? t("Run this package first") : isSaved ? t("Saved for {address} — click to unsave", { address: b.address }) : t("Save {name} for {address}", { name: p.name, address: b.address })}
                                style={{ display: "flex", alignItems: "center", gap: 4, textAlign: "left",
                                  fontSize: 12, color: "rgba(255,255,255,0.85)", padding: "3px 6px", borderRadius: 4,
                                  background: isSaved ? "rgba(47,180,119,0.16)" : "transparent",
                                  border: `1px solid ${isSaved ? "#2FB477" : "transparent"}`,
                                  cursor: v == null ? "default" : "pointer" }}>
                                {isSaved && <CheckCircle2 size={11} color="#2FB477" style={{ flexShrink: 0 }} />}
                                <span>{v ?? "—"}{delta(v, b.totalKwhM2Yr)}</span>
                              </button>
                            );
                          })}
                        </div>
                      ))}
                      <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", padding: "8px 4px 0", lineHeight: 1.5 }}>
                        {t("Total energy, kWh/m²·yr.")} <span style={{ color: "#2FB477" }}>▼ {t("green")}</span> {t("= less energy than as-built")} · <span style={{ color: "#E2483B" }}>▲ {t("red")}</span> {t("= more.")}
                        <br />{t("Click a value to")} <b style={{ color: "rgba(255,255,255,0.5)" }}>{t("save that package for that building")}</b> {t("— each building can keep a different one, and Step 5 reports them per building. Click again to unsave.")}
                      </p>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {/* (The future-energy-prices comparison moved to 4.4 Staged plan.) */}

          </>)}

          {/* ══ SYSTEMS view ══ heating-system swap comparison - always shown in
              4.3 (2026-11-24: it used to need "Heating system" ticked in 4.1, so
              it often seemed to be missing), for the building(s) selected under
              "Designing for", on their simulated as-built heating demand. */}
          {openStage === 4 && !hasHeating && !isBE && (
            <div style={{ fontSize: 12, color: "rgba(255,255,255,0.5)", lineHeight: 1.5 }}>
              {t("“Heating system” is not ticked in Materials & packages, so it is not part of the renovation scope — the comparison below is for information.")}
            </div>
          )}
          {openStage === 4 && !isBE && targetBaseAgg?.avgHeatingKwhM2Yr != null && targetAreaM2 > 0 && (
            <HeatingSystemPanel
              heatingDemandKwhM2Yr={targetBaseAgg.avgHeatingKwhM2Yr}
              floorAreaM2={targetAreaM2}
              discountRate={assumptionValue(isUK ? "UK" : "SE", "discount_rate") ?? 0.03}
              catalogue={ukHvac}
            />
          )}

          {/* Peak demand, baseline vs every finished package (Results view).
              Climate-scenario copies (`__<scenario>`) run on other weather and
              would not be a like-for-like comparison, so they are left out. */}
          {inPackagesView && (() => {
            const baseBatch = packages.find((p) => p.isBaseline && p.batchId)?.batchId ?? project.baselineBatchId;
            // Same buildings on both sides: the building(s) being designed for,
            // and only packages that cover all of them. A one-building package
            // against the all-building baseline showed a "−76 %" peak cut.
            const done = livePackages.filter((p) => !p.isBaseline && p.batchId && !p.id.includes("__")
              && chooseTargets.length > 0 && chooseTargets.every((g) => { const r = covers(p, g); return !!r && r.status === "completed"; }));
            if (!baseBatch || done.length === 0) return null;
            const addr = targetIdx === "all" ? undefined : geometries[targetIdx]?.address ?? undefined;
            return (
              <PeakDemandPanel
                scenarios={[{ label: t("Today (no renovation)"), batchId: baseBatch }, ...done.map((p) => ({ label: cleanPkgName(p.name, addr), batchId: p.batchId! }))]}
                points={chooseTargets.map((g) => ({ lat: g.lat, lon: g.lon }))}
                preferredBatchId={chosenForTarget?.batchId ?? null}
              />
            );
          })()}

          {/* Future energy prices: the packages compared across low / medium /
              high price futures - last in Packages & results (2026-11-24). */}
          {inPackagesView && regretResult && regretResult.options.length >= 2 && (
            <DecisionAnalysisPanel
              result={regretResult}
              alpha={regretAlpha}
              setAlpha={setRegretAlpha}
              prices={regretPrices}
              setPrices={setRegretPrices}
              currentPrice={regretCurrentPrice}
            />
          )}

          {/* Rooftop PV — Sweden only: the prices, tax rules and EPC property
              electricity it rests on are Swedish. Independent of the heating
              system, so it shows whether or not heating is in scope. */}
          {openStage === 4 && !isUK && !isBE && baselineAgg?.avgTotalKwhM2Yr != null && (
            <PvOptimizerPanel
              buildings={geometries.map((g) => ({ address: g.address, lat: g.lat, lon: g.lon, footprintM2: g.footprintM2 }))}
              cityId={seCityId(project.city)}
              discountRate={assumptionValue("SE", "discount_rate") ?? 0.03}
            />
          )}

          {/* ══ 4.4 STAGED PLAN (work in progress) ══ For now it holds "Best value
              per component" - which measure to do first when the budget is
              limited (moved here from Packages & results, 2026-11-24). The
              year-by-year budget plan (StagedPlan) stays off until finished. */}
          {openStage === 5 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ padding: "10px 14px", borderRadius: 6, fontSize: 12.5, lineHeight: 1.55,
                background: "rgba(255,255,255,0.03)", border: "1px dashed rgba(255,255,255,0.18)", color: "rgba(255,255,255,0.6)" }}>
                <b style={{ color: "#fff" }}>{t("Work in progress.")}</b>{" "}
                {t("The staged plan — spreading the chosen packages over the years within a budget — is coming. For now this view ranks the measures by value, to see what to do first when the budget is limited.")}
              </div>
              {hasEnvelope && !isBE ? (
                <ComponentValuePanel
                  input={optimizerInput.disabledReason ? null : optimizerInput.input}
                  currency={isUK && configs.length === 0 ? "GBP" : MONEY}
                  scopeLabel={geometries.length > 1 ? geometries[targetIdx === "all" ? 0 : targetIdx]?.address ?? undefined : undefined}
                />
              ) : (
                <div style={{ fontSize: 12.5, color: "rgba(255,255,255,0.5)" }}>
                  {t(isBE ? "Not available for Belgium yet." : "Save build-ups in Materials & packages to rank them here.")}
                </div>
              )}
            </div>
          )}

          </>
          )}

          {/* The climate target moved to Step 5 (Report); it is still computed
              here from the results and saved to the store for Step 5. */}

        </>
      )}
    </div>
  );
}
