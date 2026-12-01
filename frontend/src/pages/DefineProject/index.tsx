import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useWizardStore } from "../../store/wizard";
import { api } from "../../api/client";
import {
  PROJECT_TYPES,
  PROJECT_TYPE_DESCRIPTIONS,
  SYSTEMS_BY_PROJECT_TYPE,
  DISABLED_SYSTEMS,
  FOLLOW_UP_SYSTEMS,
  EC_FOLLOW_UP_QUESTIONS,
  EC_FOCUS_OPTIONS,
  UNIVERSAL_KPIS,
  EXPLORATION_OPTIONS,
  EXPLORATION_CONSTRAINTS,
  SCALE_OPTIONS_BY_TYPE,
  PORTFOLIO_OWNERS,
  RE_ELECTRICITY_THRESHOLDS,
  BUILDING_DEVELOPMENT_OPTIONS,
  type ProjectType,
} from "../../config/projectConfig";

import LocationMap from "../../components/LocationMap";
import { useWizardStepNav, setWizardCanNext, setWizardNextError } from "../../components/wizardNav";
import { useT, translate } from "../../i18n";
import { geocodeQuery, parseBuildingCsv, readTextFile, type CsvBuildingRow } from "../../utils/buildingCsv";
import { seCityId } from "../../config/countryNav";

/** Most buildings one building-list CSV may hold. */
const MAX_CSV_BUILDINGS = 500;

/* ── tiny reusable bits ─────────────────────────────────────────── */

function SectionDivider() {
  return <hr className="my-5 border-t border-gray-200" />;
}

function Label({ children, required }: { children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block text-[0.98rem] font-semibold text-dark mb-1">
      {children}
      {required && <span className="text-red-600 ml-0.5">*</span>}
    </label>
  );
}

function Card({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`ppg-card mb-4 ${className}`}>
      {children}
    </div>
  );
}

/* Project types temporarily switched off. They (and every EC/RE page) are kept
   for future use — this just makes them non-selectable in Step 1, so no EC/RE
   project can be created and their downstream pages stay unreachable. To bring
   one back, remove it from this set. */
const DISABLED_PROJECT_TYPES = new Set<string>([
  "Energy Community Planning",
  "Renewable Energy Planning",
]);

/* ════════════════════════════════════════════════════════════════════
   MAIN COMPONENT
   ════════════════════════════════════════════════════════════════════ */

// Temporarily hide the Project Type selector and lock the tool to Renovation
// Planning, so Step 1 starts at Project name → exploration approach. The
// selector markup below is kept (behind this flag) so it can be re-enabled.
const HIDE_PROJECT_TYPE = true;

// "How would you like to explore this?" is hidden for now. Every approach is
// recorded as chosen (Steps 3–5 offer all three anyway; only the report lists
// them), and the question markup stays behind this flag to bring it back.
const HIDE_EXPLORATION = true;
const ALL_EXPLORATION = ["Baseline Assessment", "Comparison of Renovation Packages", "Multi-objective Optimization"];

// "Key Performance Indicators" is hidden too (2026-11-24, user request). Every KPI
// is recorded as chosen, because Steps 4–5 read them (optimiser axes, material
// recommendations, report); the question stays behind this flag to bring it back.
const HIDE_KPIS = true;

/** Example project name that follows the selected city, so the hint never names
 *  somewhere other than where the user is planning. */
const PROJECT_NAME_EXAMPLE: Record<string, string> = {
  Gothenburg: "Lindholmen Retrofit Study",
  Malmö: "Rosengård Retrofit Study",
  Ystad: "Ystad Centrum Retrofit Study",
  Alingsås: "Alingsås Centrum Retrofit Study",
  Askersund: "Askersund Retrofit Study",
  Stockholm: "Hammarby Retrofit Study",
  Rotherham: "Rotherham Terraced Housing Retrofit",
  Brussels: "Ixelles Retrofit Study",
  Liège: "Liège Retrofit Study",
  Gent: "Gent Retrofit Study",
};
function projectNamePlaceholder(city: string | null | undefined): string {
  if (!city) return translate("e.g. {name}", { name: translate("Neighbourhood Retrofit Study") });
  const example = PROJECT_NAME_EXAMPLE[city];
  return translate("e.g. {name}", {
    name: example ? translate(example) : translate("{city} Retrofit Study", { city }),
  });
}

/** Example district names for the free-text "District" field, per city. Real
 *  districts/neighbourhoods only; a city without a list gets a neutral hint
 *  rather than another city's names (Nacka used to be shown Rotherham's). */
const DISTRICT_EXAMPLE: Record<string, string> = {
  Gothenburg: "Askim, Backa, Eriksberg",
  Malmö: "Västra Hamnen, Limhamn, Rosengård",
  Stockholm: "Södermalm, Kungsholmen, Vasastan",
  "Stockholm (central)": "Södermalm, Kungsholmen, Vasastan",
  Nacka: "Kvarnholmen, Fisksätra, Orminge",
  Helsingborg: "Tågaborg, Råå, Drottninghög",
  Rotherham: "Eastwood, Kimberworth, Rawmarsh",
  Brussels: "Saint-Gilles, Schaerbeek",
  Liège: "Outremeuse, Saint-Léonard",
};
function districtPlaceholder(city: string | null | undefined): string {
  const example = city ? DISTRICT_EXAMPLE[city] : undefined;
  if (example) return translate("e.g. {name}", { name: example });
  return city ? translate("e.g. a neighbourhood in {city}", { city }) : translate("e.g. the neighbourhood's name");
}

export default function DefineProject() {
  const t = useT();
  const { project, setProject, setStep } = useWizardStore();
  const navigate = useNavigate();

  // Leave the type unselected so Step 1 reveals questions sequentially (user
  // picks it first). Only clear a since-disabled (EC/RE) persisted type, so an
  // old project doesn't stay stuck on a track that can no longer be created —
  // the user then re-picks from the enabled options. Runs once.
  useEffect(() => {
    if (HIDE_PROJECT_TYPE) {
      if (project.projectType !== "Renovation Planning") setProject({ projectType: "Renovation Planning" });
      return;
    }
    if (project.projectType && DISABLED_PROJECT_TYPES.has(project.projectType)) {
      setProject({ projectType: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  // Location validity (e.g. address outside the Gothenburg municipality) → gates Continue.
  const [locationValid, setLocationValid] = useState(true);
  const [locationMsg, setLocationMsg] = useState<string | null>(null);
  const [buildingLoading, setBuildingLoading] = useState(false);
  // Set when a drawn box/shape matched no buildings (the backend 404s). Without
  // it the map showed no result at all and Step 2 opened empty.
  const [areaEmpty, setAreaEmpty] = useState(false);
  const lookupDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const areaLookupSeq = useRef(0);
  // For auto-scrolling to each newly revealed question.
  const rootRef = useRef<HTMLDivElement>(null);
  const didMountRef = useRef(false);
  const prevRevealRef = useRef(0);

  /* ── Named neighborhoods (Gothenburg primärområden) for the picker ─── */
  const [districts, setDistricts] = useState<{ name: string; count: number }[]>([]);
  const [districtQuery, setDistrictQuery] = useState("");
  const [districtOpen, setDistrictOpen] = useState(false);
  const [districtExactCounts, setDistrictExactCounts] = useState<Record<string, number>>({});
  const [addressUploadMessage, setAddressUploadMessage] = useState<string | null>(null);
  const districtCountSeq = useRef(0);
  const isBE = project.country === "Belgium";
  // Gothenburg's primärområden are the only named-district list; other Swedish cities
  // (Malmö, ...) select by address or by drawing, like the UK and Belgium.
  const hasDistrictList = project.country !== "United Kingdom" && !isBE
    && (!project.city || project.city === "Gothenburg");

  useEffect(() => {
    if (project.scale === "Neighborhood" && hasDistrictList && districts.length === 0) {
      api.listDistricts("se").then(r => setDistricts(r.districts)).catch(() => {});
    }
  }, [project.scale, hasDistrictList, districts.length]);

  const districtMatches = districtQuery.trim()
    ? districts.filter(d => d.name.toLowerCase().includes(districtQuery.trim().toLowerCase()))
    : districts;

  const selectedDistrict = districts.find(x => x.name === project.district) ?? null;
  const selectedDistrictCount = selectedDistrict
    ? (districtExactCounts[selectedDistrict.name] ?? selectedDistrict.count)
    : null;
  const districtTriggerLabel = selectedDistrict ? selectedDistrict.name : t("Select a district");

  function pickDistrict(name: string) {
    setDistrictQuery("");
    setDistrictOpen(false);
    setAddressUploadMessage(null);
    setProject({
      neighborhoodName: name,
      district: name,
      bboxStats: null,
      currentBbox: null,
      buildingPoints: [],
    });

    // Keep Step 1's neighborhood count in sync with Step 2's actual row source.
    if (districtExactCounts[name] !== undefined) return;
    const reqId = ++districtCountSeq.current;
    void api.buildingsByDistrict(name)
      .then((rows) => {
        if (reqId !== districtCountSeq.current) return;
        setDistrictExactCounts((prev) => ({ ...prev, [name]: rows.length }));
        setProject({ bboxRows: rows });
      })
      .catch(() => {
        // Fallback to cached district aggregate if this lookup fails.
      });
  }

  async function handleAddressCsvUpload(file: File | null) {
    if (!file) return;

    try {
      // One row per building: Address (or property designation), optional Postcode/City,
      // optional Lat/Lon, optional Name — see utils/buildingCsv.ts and the example file.
      const { rows } = parseBuildingCsv(await readTextFile(file));
      if (rows.length === 0) {
        setAddressUploadMessage(t("No buildings found in the file. Use a column called Address (or Lat and Lon), or one address per line."));
        return;
      }
      const seen = new Set<string>();
      const list = rows.filter((r) => {
        const k = r.lat != null && r.lon != null ? `${r.lat.toFixed(5)},${r.lon.toFixed(5)}` : (r.address ?? "").toLowerCase();
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      }).slice(0, MAX_CSV_BUILDINGS);
      const label = (r: CsvBuildingRow, fallback: string) => r.name && r.address ? `${r.name} – ${r.address}` : r.name ?? r.address ?? fallback;

      const points: { lat: number; lon: number; label: string }[] = [];
      const notFound: string[] = [];
      // 1) rows with coordinates need no lookup
      for (const r of list) if (r.lat != null && r.lon != null) points.push({ lat: r.lat, lon: r.lon, label: label(r, `${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}`) });
      let todo = list.filter((r) => !(r.lat != null && r.lon != null) && r.address);
      // 2) Sweden: match against the city's own building data (instant, also property designations)
      if (todo.length && project.country === "Sweden") {
        setAddressUploadMessage(t("Matching {n} addresses with the building data…", { n: todo.length }));
        try {
          const m = await api.matchAddresses(todo.map((r) => r.address!), seCityId(project.city));
          const left: CsvBuildingRow[] = [];
          todo.forEach((r, i) => {
            const hit = m.results[i];
            if (hit && hit.lat != null && hit.lon != null) {
              points.push({ lat: hit.lat, lon: hit.lon, label: label(r, hit.address ?? r.address!) });
              for (const x of hit.more ?? []) points.push({ lat: x.lat, lon: x.lon, label: label(r, x.address) });
            } else left.push(r);
          });
          todo = left;
        } catch { /* fall back to the geocoder for everything */ }
      }
      // 3) the rest through the public geocoder, one at a time (its limit is one request a second)
      for (let i = 0; i < todo.length; i++) {
        const r = todo[i]!;
        setAddressUploadMessage(t("Looking up address {i} of {n} on the map…", { i: i + 1, n: todo.length }));
        try {
          const geo = await api.geocode(geocodeQuery(r), project.country);
          points.push({ lat: geo.lat, lon: geo.lon, label: label(r, r.address!) });
        } catch { notFound.push(`${r.address} (${t("row")} ${r.line})`); }
        if (i < todo.length - 1) await new Promise((res) => setTimeout(res, 1100));
      }

      if (points.length === 0) {
        setAddressUploadMessage(t("No uploaded addresses could be matched. Check the spelling or use full street addresses."));
        return;
      }
      // Rows for entrances of one building ("9A", "9B", "9C") resolve to the same
      // point; keep the building once.
      const atPoint = new Set<string>();
      points.splice(0, points.length, ...points.filter((p) => {
        const k = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
        return atPoint.has(k) ? false : (atPoint.add(k), true);
      }));

      setProject({
        district: null,
        neighborhoodName: "",
        bboxStats: null,
        bboxRows: [],
        currentBbox: null,
        selectionPolygon: null,
        buildingPoints: points,
      });
      setDistrictQuery("");
      setDistrictOpen(false);
      const loaded = points.length === 1
        ? t("Loaded {n} address from the CSV. They will appear in Step 2.", { n: points.length })
        : t("Loaded {n} addresses from the CSV. They will appear in Step 2.", { n: points.length });
      const capped = rows.length > MAX_CSV_BUILDINGS ? ` ${t("Only the first {n} rows were read.", { n: MAX_CSV_BUILDINGS })}` : "";
      setAddressUploadMessage(notFound.length
        ? `${loaded}${capped} ${t("Not found ({n}):", { n: notFound.length })} ${notFound.join("; ")}`
        : `${loaded}${capped}`);
    } catch {
      setAddressUploadMessage(t("The file could not be processed. Please use a plain CSV or text file with one address per row."));
    }
  }

  /* ── Bbox lookup — fires when user finishes drawing a bbox ──── */
  async function handleBboxChange(bbox: { north: number; south: number; east: number; west: number } | null) {
    if (!bbox) {
      areaLookupSeq.current += 1;
      setProject({ bboxStats: null, lookedUpBuilding: null, lookedUpBuildings: [], bboxRows: [] });
      setBuildingLoading(false);
      setAreaEmpty(false);
      return;
    }
    const reqId = ++areaLookupSeq.current;
    setBuildingLoading(true);
    setAreaEmpty(false);
    try {
      const [stats, rows] = await Promise.all([
        api.lookupBuildingsBbox(bbox.north, bbox.south, bbox.east, bbox.west, undefined, project.country),
        api.buildingsBboxList(bbox.north, bbox.south, bbox.east, bbox.west, undefined, project.country),
      ]);
      if (reqId !== areaLookupSeq.current) return;
      // A rectangle supersedes any previously drawn free-form polygon.
      setProject({
        bboxStats: { ...stats, count: rows.length, with_epc: rows.filter((r) => !!r.has_epc).length },
        bboxRows: rows,
        lookedUpBuilding: null,
        lookedUpBuildings: [],
        // A drawn selection replaces a named district. Leaving the district set
        // meant Step 2 kept loading the district's buildings and quietly ignored
        // the box the user had just drawn.
        district: null,
        currentBbox: bbox,
        selectionPolygon: null,
      });
      // Sync bbox to 3D viewer via localStorage
      try { localStorage.setItem('ppg_bbox', JSON.stringify(bbox)); } catch { /* ignore */ }
    } catch {
      if (reqId !== areaLookupSeq.current) return;
      setProject({ bboxStats: null, bboxRows: [], currentBbox: null });
      setAreaEmpty(true);
    } finally {
      if (reqId === areaLookupSeq.current) setBuildingLoading(false);
    }
  }

  /* ── Polygon (any-shape) lookup — fires when a shape is finished/cleared ── */
  async function handlePolygonChange(
    polygon: string | null,
    bbox: { north: number; south: number; east: number; west: number } | null,
  ) {
    if (!polygon || !bbox) {
      areaLookupSeq.current += 1;
      setProject({ bboxStats: null, selectionPolygon: null, bboxRows: [] });
      setBuildingLoading(false);
      setAreaEmpty(false);
      return;
    }
    const reqId = ++areaLookupSeq.current;
    setBuildingLoading(true);
    setAreaEmpty(false);
    try {
      const [stats, rows] = await Promise.all([
        api.lookupBuildingsBbox(bbox.north, bbox.south, bbox.east, bbox.west, polygon, project.country),
        api.buildingsBboxList(bbox.north, bbox.south, bbox.east, bbox.west, polygon, project.country),
      ]);
      if (reqId !== areaLookupSeq.current) return;
      setProject({
        bboxStats: { ...stats, count: rows.length, with_epc: rows.filter((r) => !!r.has_epc).length },
        bboxRows: rows,
        lookedUpBuilding: null,
        lookedUpBuildings: [],
        // A drawn selection replaces a named district. Leaving the district set
        // meant Step 2 kept loading the district's buildings and quietly ignored
        // the box the user had just drawn.
        district: null,
        currentBbox: bbox,
        selectionPolygon: polygon,
      });
      try { localStorage.setItem('ppg_bbox', JSON.stringify(bbox)); } catch { /* ignore */ }
    } catch {
      if (reqId !== areaLookupSeq.current) return;
      setProject({ bboxStats: null, selectionPolygon: null, bboxRows: [], currentBbox: null });
      setAreaEmpty(true);
    } finally {
      if (reqId === areaLookupSeq.current) setBuildingLoading(false);
    }
  }

  /* ── Building lookup — fires when buildingPoints changes ─────── */
  useEffect(() => {
    const pts = project.buildingPoints;
    if (!pts || pts.length === 0) {
      setProject({ lookedUpBuilding: null, lookedUpBuildings: [] });
      return;
    }
    if (lookupDebounce.current) clearTimeout(lookupDebounce.current);
    lookupDebounce.current = setTimeout(async () => {
      setBuildingLoading(true);
      try {
        const results = await Promise.all(
          pts.map((p) => api.lookupBuilding(p.lat, p.lon, project.country))
        );
        // Also check the WWR database for the first building
        let savedWWR = null;
        try {
          const first = pts[0];
          if (first) {
            const wwrRes = await api.lookupWWR(first.lat, first.lon);
            if (wwrRes.found) savedWWR = wwrRes.record;
          }
        } catch { /* ignore — backend may not be running */ }
        setProject({ lookedUpBuilding: results[0] ?? null, lookedUpBuildings: results, savedWWR });
      } catch {
        setProject({ lookedUpBuilding: null, lookedUpBuildings: [] });
      } finally {
        setBuildingLoading(false);
      }
    }, 400);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.buildingPoints]);

  // Country/city normally arrive already set from the landing page's
  // startAt() (see LandingPage.tsx) - this only covers reaching Step 1
  // directly (a bookmark, a refresh) without that handoff.
  useEffect(() => {
    if (!project.country) setProject({ country: "Sweden", city: "Gothenburg" });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pt = project.projectType;

  /* ── derived lists ───────────────────────────────────────────── */
  const allSystems = pt ? SYSTEMS_BY_PROJECT_TYPE[pt] : [];
  const disabledSystems = (pt && DISABLED_SYSTEMS[pt]) || [];
  const selectableSystems = allSystems.filter(
    (s) => !disabledSystems.includes(s)
  );

  const scaleOptions = pt ? SCALE_OPTIONS_BY_TYPE[pt] : ["Building", "Neighborhood", "City"];
  const orderedScaleOptions = ["Building", "Neighborhood", "City", "Portfolio"].filter((opt) => scaleOptions.includes(opt));
  // Not available yet: shown greyed out and not clickable (no "Soon" tag).
  const disabledScales = new Set(["City", "Portfolio"]);

  /* ── handlers ────────────────────────────────────────────────── */

  function handleTypeChange(newType: ProjectType) {
    // Reset dependent fields when project type changes
    setProject({
      projectType: newType,
      buildingDevelopmentType: null,
      systemsInScope: [],
      selectedKpis: [],
      explorationApproaches: [],
      followUpAnswers: {},
      renovationEnvelopeComponents: [],
      ecEnergyFocus: [],
      scale: null,
      buildingUses: [],
    });
  }

  function toggleSystem(system: string) {
    const current = project.systemsInScope;
    const next = current.includes(system)
      ? current.filter((s) => s !== system)
      : [...current, system];
    // Also clean KPIs that depend on removed systems
    setProject({ systemsInScope: next });
  }

  function toggleKpi(kpi: string) {
    const next = project.selectedKpis.includes(kpi)
      ? project.selectedKpis.filter((k) => k !== kpi)
      : [...project.selectedKpis, kpi];
    setProject({ selectedKpis: next });
  }

  function toggleExploration(approach: string) {
    let next = project.explorationApproaches.includes(approach)
      ? project.explorationApproaches.filter((a) => a !== approach)
      : [...project.explorationApproaches, approach];
    // Selecting Optimization automatically includes the two prerequisite steps.
    if (approach === "Multi-objective Optimization" && !project.explorationApproaches.includes(approach)) {
      const required = ["Baseline Assessment", "Comparison of Renovation Packages"];
      required.forEach((r) => { if (!next.includes(r)) next = [...next, r]; });
    }
    setProject({ explorationApproaches: next });
  }

  function toggleBuildingUse(use: string) {
    const next = project.buildingUses.includes(use)
      ? project.buildingUses.filter((u) => u !== use)
      : [...project.buildingUses, use];
    setProject({ buildingUses: next });
  }

  // What still needs filling in before Step 1 can advance (human-readable).
  function getMissing(): string[] {
    const missing: string[] = [];
    if (!project.projectName.trim()) missing.push("a project name");
    if (!pt) missing.push("a project type");
    // Renovation has no scope question: Step 4 recommends the components.
    if (pt !== "Renovation Planning" && !project.systemsInScope.length) {
      missing.push("at least one system in scope");
    }
    if (!HIDE_EXPLORATION && !project.explorationApproaches.length) missing.push("at least one exploration approach");
    if (!HIDE_KPIS && !project.selectedKpis.length) missing.push("at least one KPI");
    if (!project.scale) missing.push("a project scale");
    if (pt === "Energy Community Planning" && !project.ecEnergyFocus.length) {
      missing.push("an energy focus");
    }
    return missing;
  }

  const [triedContinue, setTriedContinue] = useState(false);

  // Why Continue is blocked by the location/buildings, if it is. Null = buildings
  // have been found (a drawn area, a district, or looked-up addresses).
  const hasBuildings = (project.bboxStats?.count ?? 0) > 0
    || (project.lookedUpBuildings?.length ?? 0) > 0
    || !!project.lookedUpBuilding
    || !!project.district;
  // The questions are revealed in order and the map comes last, so the buildings
  // rule only applies once everything before it is answered; until then Continue
  // stays clickable and lists what is still missing.
  const locationBlock: string | null =
    getMissing().length > 0 ? null
    : !locationValid ?t("Pick a location inside the covered area to continue.")
    : areaEmpty ? t("No buildings found in the area you drew — redraw it over built-up streets.")
    : buildingLoading ? t("Looking up buildings…")
    : !hasBuildings ? t("Select buildings on the map (an address, a box or a shape) to continue.")
    : null;
  const missingMessage = (missing: string[]) =>
    t("Add {items} to continue.", { items: missing.map((m) => t(m)).join(", ") });

  function handleContinue() {
    setTriedContinue(true);
    const missing = getMissing();
    if (missing.length) {
      setValidationErrors(missing);
      setWizardNextError(missingMessage(missing));
      return;
    }
    if (locationBlock) { setWizardNextError(locationBlock); return; }
    setValidationErrors([]);
    setWizardNextError(null);
    setStep(2);
    navigate("/step/2");
  }

  // The footer message and the Continue button follow the same rule: Continue is
  // disabled (with the reason shown) until buildings have actually been found —
  // and after the user has tried Continue, the missing-field list stays in sync
  // as they fill things in.
  useEffect(() => {
    setWizardCanNext(!locationBlock);
    if (locationBlock) { setWizardNextError(locationBlock); return; }
    if (!triedContinue) { setWizardNextError(null); return; }
    const missing = getMissing();
    setValidationErrors(missing);
    setWizardNextError(missing.length ? missingMessage(missing) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationBlock, triedContinue, project.projectName, project.systemsInScope, project.explorationApproaches,
      project.selectedKpis, project.scale, project.ecEnergyFocus, pt]);

  // The wizard footer's Continue runs this page's validation + advance.
  useWizardStepNav({ onNext: handleContinue });

  // Always re-enable Continue (and clear its message) when leaving Step 1.
  useEffect(() => () => { setWizardCanNext(true); setWizardNextError(null); }, []);

  /* ── follow-up helpers ───────────────────────────────────────── */
  const followUps = (pt && FOLLOW_UP_SYSTEMS[pt]) || {};
  const systemsSet = new Set(project.systemsInScope);

  // Check if any PV trigger is selected (for RE and EC follow-ups)
  const pvTriggers = new Set(["Rooftop PV", "Community PV", "Facade PV"]);
  const hasPvSelected = [...pvTriggers].some((t) => systemsSet.has(t));

  /* ── strict single-open stage conditions ──────────────────────── */
  // For Renovation Planning, Building Envelope is always in scope — auto-select it
  // In an effect: setting store state during render warned in every component
  // subscribed to the store (top bar, save control).
  const envelopeMissing = pt === "Renovation Planning" && !systemsSet.has("Building Envelope (Windows, Roof, Walls, Floors)");
  useEffect(() => {
    if (envelopeMissing) setProject({ systemsInScope: ["Building Envelope (Windows, Roof, Walls, Floors)"] });
  }, [envelopeMissing, setProject]);

  const needsBuildingDevType = pt === "Energy Community Planning" || pt === "Renewable Energy Planning";
  const projectTypeReady = !!pt;
  const projectNameReady = !!project.projectName.trim();
  const buildingTypeReady = !needsBuildingDevType || !!project.buildingDevelopmentType;
  // Renovation skips the scope question entirely — the components are
  // recommended in Step 4 from what Steps 1–2 learn about the buildings.
  const systemsChosen = pt === "Renovation Planning" || project.systemsInScope.length > 0;
  const ecFocusReady = pt !== "Energy Community Planning" || project.ecEnergyFocus.length > 0;
  const explorationReady = HIDE_EXPLORATION || project.explorationApproaches.length > 0;
  useEffect(() => {
    if (HIDE_EXPLORATION && project.explorationApproaches.length === 0) setProject({ explorationApproaches: ALL_EXPLORATION });
  }, [project.explorationApproaches.length, setProject]);
  // With the question hidden there is no way to change the choice, so every
  // project (saved ones with a subset too) uses all KPIs.
  const kpisIncomplete = HIDE_KPIS && UNIVERSAL_KPIS.some((k) => !project.selectedKpis.includes(k));
  useEffect(() => {
    if (kpisIncomplete) setProject({ selectedKpis: [...UNIVERSAL_KPIS] });
  }, [kpisIncomplete, setProject]);
  const kpisReady = HIDE_KPIS || project.selectedKpis.length > 0;
  const scaleReady = !!project.scale;
  const locationReady = !!project.address.trim();

  type Step1Stage = "projectType" | "projectName" | "buildingType" | "systems" | "ecFocus" | "exploration" | "kpis" | "scale" | "location" | "complete";

  let activeStage: Step1Stage = "complete";
  if (!HIDE_PROJECT_TYPE && !projectTypeReady) activeStage = "projectType";
  else if (!projectNameReady) activeStage = "projectName";
  else if (needsBuildingDevType && !buildingTypeReady) activeStage = "buildingType";
  else if (!systemsChosen) activeStage = "systems";
  else if (pt === "Energy Community Planning" && !ecFocusReady) activeStage = "ecFocus";
  else if (!explorationReady) activeStage = "exploration";
  else if (!kpisReady) activeStage = "kpis";
  else if (!scaleReady) activeStage = "scale";
  else if (!locationReady) activeStage = "location";

  /* Canonical question order; drives both the accordion and the auto-scroll. */
  const stageOrder: Step1Stage[] = [
    ...(HIDE_PROJECT_TYPE ? [] : ["projectType"] as Step1Stage[]),
    "projectName",
    ...(needsBuildingDevType ? ["buildingType"] as Step1Stage[] : []),
    ...(pt === "Renovation Planning" ? [] : ["systems"] as Step1Stage[]),
    ...(pt === "Energy Community Planning" ? ["ecFocus"] as Step1Stage[] : []),
    ...(HIDE_EXPLORATION ? [] : ["exploration"] as Step1Stage[]),
    ...(HIDE_KPIS ? [] : ["kpis"] as Step1Stage[]),
    "scale",
    "location",
    "complete",
  ];

  /* ── progressive reveal ───────────────────────────────────────────
     Answer a question and the next one appears below it - but every question
     already reached STAYS on the page, fully open, showing what was chosen or
     typed. Each `show*` used to be `activeStage === "x"`, which unmounted a
     question the instant it was answered; since a text answer counts as
     answered on the first keystroke, typing one letter of the project name made
     the field vanish mid-word. Rendering is now driven by "have we reached this
     question", so nothing that has been answered disappears. */
  const stageIndex = (st: Step1Stage) => stageOrder.indexOf(st);
  // Monotonic: answering an earlier question again must not hide the later ones
  // the user has already filled in.
  const [maxReached, setMaxReached] = useState(0);
  useEffect(() => {
    setMaxReached((m) => Math.max(m, stageIndex(activeStage)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStage]);
  const reached = (st: Step1Stage) => {
    const i = stageIndex(st);
    return i >= 0 && i <= Math.max(maxReached, stageIndex(activeStage));
  };

  const showProjectName = reached("projectName");
  const showBuildingDevType = reached("buildingType");
  const showSystems = reached("systems");
  const showEcFocus = reached("ecFocus");
  const showExploration = reached("exploration");
  const showKpis = reached("kpis");
  const showScale = reached("scale");
  const showLocation = reached("location");

  /* ── auto-scroll to each newly revealed question ──────────────── */
  const revealCount = Math.max(0, stageOrder.indexOf(activeStage));

  useEffect(() => {
    if (didMountRef.current && revealCount > prevRevealRef.current && rootRef.current) {
      // Questions render in stage order and all of them stay on the page, so the
      // last card is the one that was just revealed.
      const cards = rootRef.current.querySelectorAll<HTMLElement>(".animate-fadeIn");
      cards[cards.length - 1]?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    prevRevealRef.current = revealCount;
    didMountRef.current = true;
  }, [revealCount]);

  /* ════════════════════════════════════════════════════════════════
     RENDER
     ════════════════════════════════════════════════════════════════ */

  return (
    <div ref={rootRef} className="space-y-2">

      {/* ── PROJECT TYPE ── */}
      {!HIDE_PROJECT_TYPE && <Card>
        {HIDE_PROJECT_TYPE ? (
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "1.4px", textTransform: "uppercase", color: "rgba(255,255,255,0.4)", marginBottom: 6 }}>{t("Project type")}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
              <svg width="34" height="34" viewBox="0 0 52 52" fill="none" style={{ flexShrink: 0 }}>
                <rect x="10" y="18" width="32" height="26" rx="1" stroke="var(--brand-deep)" strokeWidth="1.5" fill="none"/>
                <path d="M6 20L26 6l20 14" stroke="var(--brand-deep)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                <rect x="20" y="30" width="12" height="14" rx="1" stroke="var(--brand-deep)" strokeWidth="1.5" fill="none"/>
                <rect x="13" y="24" width="8" height="8" rx="0.5" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                <rect x="31" y="24" width="8" height="8" rx="0.5" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
              </svg>
              <div style={{ fontSize: 18, fontWeight: 700, color: "#fff" }}>{t("Renovation Planning")}</div>
            </div>
          </div>
        ) : (<>
        <Label required>{t("Project Type")}</Label>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-2">
          {PROJECT_TYPES.map((t) => {
            const disabled = DISABLED_PROJECT_TYPES.has(t);
            const selected = pt === t && !disabled;
            const ICONS: Record<string, React.ReactNode> = {
              "Energy Community Planning": (
                <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
                  <rect x="6" y="28" width="10" height="16" rx="1" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                  <rect x="21" y="20" width="10" height="24" rx="1" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                  <rect x="36" y="24" width="10" height="20" rx="1" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                  <path d="M2 44h48" stroke="#8B6EAD" strokeWidth="1.5" strokeLinecap="round"/>
                  <circle cx="26" cy="10" r="5" stroke="#2FB477" strokeWidth="1.5" fill="none"/>
                  <path d="M26 5v-3M26 18v-3M17 10h-3M38 10h-3" stroke="#2FB477" strokeWidth="1.5" strokeLinecap="round"/>
                  <path d="M19.5 7.5l-2-2M34.5 12.5l-2-2M19.5 12.5l-2 2M34.5 7.5l-2 2" stroke="#2FB477" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
              ),
              "Renovation Planning": (
                <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
                  <rect x="10" y="18" width="32" height="26" rx="1" stroke="var(--brand-deep)" strokeWidth="1.5" fill="none"/>
                  <path d="M6 20L26 6l20 14" stroke="var(--brand-deep)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  <rect x="20" y="30" width="12" height="14" rx="1" stroke="var(--brand-deep)" strokeWidth="1.5" fill="none"/>
                  <rect x="13" y="24" width="8" height="8" rx="0.5" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                  <rect x="31" y="24" width="8" height="8" rx="0.5" stroke="#8B6EAD" strokeWidth="1.5" fill="none"/>
                </svg>
              ),
              "Renewable Energy Planning": (
                <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
                  <path d="M26 8v6M26 38v6M8 26H2M50 26h-6" stroke="#2FB477" strokeWidth="1.5" strokeLinecap="round"/>
                  <circle cx="26" cy="26" r="10" stroke="#2FB477" strokeWidth="1.5" fill="none"/>
                  <path d="M32 14c2-4 6-6 8-4s0 6-4 8" stroke="#8B6EAD" strokeWidth="1.5" strokeLinecap="round" fill="none"/>
                  <path d="M38 32c4 2 6 6 4 8s-6 0-8-4" stroke="#8B6EAD" strokeWidth="1.5" strokeLinecap="round" fill="none"/>
                  <path d="M14 32c-4 2-6 6-4 8s6 0 8-4" stroke="#8B6EAD" strokeWidth="1.5" strokeLinecap="round" fill="none"/>
                </svg>
              ),
            };
            return (
              <button
                key={t}
                onClick={() => { if (!disabled) handleTypeChange(t); }}
                disabled={disabled}
                title={disabled ? translate("Coming soon — not available yet") : undefined}
                style={{
                  background: selected ? "#8B6EAD" : "rgba(13,17,40,0.85)",
                  border: `2px solid ${selected ? "#8B6EAD" : "rgba(255,255,255,0.10)"}`,
                  borderRadius: 16,
                  padding: "24px 20px",
                  textAlign: "center",
                  cursor: disabled ? "not-allowed" : "pointer",
                  opacity: disabled ? 0.5 : 1,
                  position: "relative",
                  transition: "all 0.18s",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 12,
                  boxShadow: selected ? "0 0 0 1px #8B6EAD, 0 4px 20px rgba(139,110,173,0.18)" : "none",
                }}
                onMouseEnter={e => {
                  if (!selected && !disabled) (e.currentTarget as HTMLButtonElement).style.borderColor = "rgba(139,110,173,0.35)";
                }}
                onMouseLeave={e => {
                  if (!selected && !disabled) (e.currentTarget as HTMLButtonElement).style.borderColor = "rgba(255,255,255,0.10)";
                }}
              >
                {/* Indicator top-right — a "Soon" pill for disabled types */}
                {disabled ? (
                  <span style={{
                    position: "absolute", top: 12, right: 12,
                    fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase",
                    padding: "3px 8px", borderRadius: 999,
                    background: "rgba(255,255,255,0.08)", color: "rgba(255,255,255,0.55)",
                    border: "1px solid rgba(255,255,255,0.14)",
                  }}>{translate("Soon")}</span>
                ) : (
                  <div style={{
                    position: "absolute", top: 12, right: 12,
                    width: 22, height: 22, borderRadius: "50%",
                    border: `2px solid ${selected ? "#8B6EAD" : "rgba(255,255,255,0.25)"}`,
                    background: selected ? "#8B6EAD" : "transparent",
                    display: "flex", alignItems: "center", justifyContent: "center",
                  }}>
                    {selected && (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="#0b1220">
                        <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                      </svg>
                    )}
                  </div>
                )}

                {/* Icon */}
                {ICONS[t]}

                {/* Label + desc */}
                <div>
                  <div style={{
                    fontSize: 14, fontWeight: 600,
                    color: selected ? "#0b1220" : "rgba(255,255,255,0.85)",
                    marginBottom: 8, lineHeight: 1.3,
                  }}>
                    {translate(t)}
                  </div>
                  <p style={{
                    fontSize: 12, color: "rgba(255,255,255,0.45)",
                    lineHeight: 1.55, margin: 0,
                  }}>
                    {translate(PROJECT_TYPE_DESCRIPTIONS[t])}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
        </>)}
      </Card>}

      {/* ── PROJECT NAME (first, when the project type is fixed) ── */}
      {HIDE_PROJECT_TYPE && showProjectName && (() => {
        const nameMissing = validationErrors.includes("a project name") && !project.projectName.trim();
        return (
          <Card className="animate-fadeIn">
            <Label required>{t("Project Name")}</Label>
            <input
              type="text"
              value={project.projectName}
              onChange={(e) => setProject({ projectName: e.target.value })}
              placeholder={projectNamePlaceholder(project.city)}
              className={`w-full rounded-lg border px-4 py-2 text-sm focus:ring-2 focus:ring-teal focus:border-teal mt-1 ${
                nameMissing ? "border-red-400" : "border-gray-300"}`}
            />
            {nameMissing && (
              <p className="mt-1 text-[12px]" style={{ color: "#fca5a5" }}>
                {t("A project name is required — it's used to label your project and any data you edit in Step 2.")}
              </p>
            )}
          </Card>
        );
      })()}

      {/* ── BUILDING DEVELOPMENT TYPE (EC + RE only) ── */}
      {showBuildingDevType && (
        <Card className="animate-fadeIn">
          <Label required>{t("Are the buildings existing or new development?")}</Label>
          <div className="flex flex-wrap gap-2 mt-2">
            {BUILDING_DEVELOPMENT_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setProject({ buildingDevelopmentType: opt.value })}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border transition ${
                  project.buildingDevelopmentType === opt.value
                    ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                    : "bg-white text-gray-600 border-gray-300 hover:border-gray-400"
                }`}
              >
                {t(opt.label)}
              </button>
            ))}
          </div>
        </Card>
      )}

      {/* ── SYSTEMS IN SCOPE ── */}
      {showSystems && (
        <Card className="animate-fadeIn">
          <Label required>
            {pt === "Energy Community Planning"
              ? t("Entities in Scope")
              : t("Systems in Scope")}
          </Label>
          <div className="flex flex-wrap gap-2 mt-2">
            {selectableSystems.map((sys) => (
              <button
                key={sys}
                onClick={() => toggleSystem(sys)}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border transition ${
                  systemsSet.has(sys)
                    ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                    : "bg-white text-gray-600 border-gray-300 hover:border-gray-400"
                }`}
              >
                {t(sys)}
              </button>
            ))}
          </div>
          {disabledSystems.length > 0 && (
            <p className="text-xs text-gray-400 mt-2">
              🔒 {t("Coming soon: {items}", { items: disabledSystems.map((s) => t(s)).join(", ") })}
            </p>
          )}

          {/* Follow-up: Battery for RE PV systems */}
          {Object.entries(followUps).map(([fuSystem, cfg]) => {
            const triggered = cfg.triggers.some((t) => systemsSet.has(t));
            if (!triggered) return null;
            const answer = project.followUpAnswers[fuSystem] ?? false;
            return (
              <div key={fuSystem} className="mt-4 p-3 bg-gray-50 rounded-lg">
                <p className="text-sm font-medium">{t(cfg.question)}</p>
                <p className="text-xs text-gray-500 mb-2">{t(cfg.help)}</p>
                <div className="flex gap-3">
                  {["Yes", "No"].map((opt) => (
                    <button
                      key={opt}
                      onClick={() =>
                        setProject({
                          followUpAnswers: {
                            ...project.followUpAnswers,
                            [fuSystem]: opt === "Yes",
                          },
                          systemsInScope:
                            opt === "Yes" && !systemsSet.has(fuSystem)
                              ? [...project.systemsInScope, fuSystem]
                              : opt === "No"
                              ? project.systemsInScope.filter((s) => s !== fuSystem)
                              : project.systemsInScope,
                        })
                      }
                      className={`px-4 py-1 rounded-lg text-sm font-medium border ${
                        (opt === "Yes") === answer
                          ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                          : "bg-white border-gray-300"
                      }`}
                    >
                      {t(opt)}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}



          {/* EC follow-ups: existing PV / battery */}
          {pt === "Energy Community Planning" && (
            <>
              {hasPvSelected && (
                <div className="mt-4 p-3 bg-gray-50 rounded-lg">
                  <p className="text-sm font-medium">
                    {EC_FOLLOW_UP_QUESTIONS.existing_pv?.question}
                  </p>
                  <p className="text-xs text-gray-500 mb-2">
                    {EC_FOLLOW_UP_QUESTIONS.existing_pv?.help}
                  </p>
                  <div className="flex gap-3">
                    {[true, false].map((val) => (
                      <button
                        key={String(val)}
                        onClick={() => setProject({ ecExistingPv: val })}
                        className={`px-4 py-1 rounded-lg text-sm font-medium border ${
                          project.ecExistingPv === val
                            ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                            : "bg-white border-gray-300"
                        }`}
                      >
                        {val ? t("Yes") : t("No")}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {systemsSet.has("Battery System") && (
                <div className="mt-4 p-3 bg-gray-50 rounded-lg">
                  <p className="text-sm font-medium">
                    {EC_FOLLOW_UP_QUESTIONS.existing_battery?.question}
                  </p>
                  <p className="text-xs text-gray-500 mb-2">
                    {EC_FOLLOW_UP_QUESTIONS.existing_battery?.help}
                  </p>
                  <div className="flex gap-3">
                    {[true, false].map((val) => (
                      <button
                        key={String(val)}
                        onClick={() => setProject({ ecExistingBattery: val })}
                        className={`px-4 py-1 rounded-lg text-sm font-medium border ${
                          project.ecExistingBattery === val
                            ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                            : "bg-white border-gray-300"
                        }`}
                      >
                        {val ? t("Yes") : t("No")}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {/* RE electricity threshold */}
          {pt === "Renewable Energy Planning" && hasPvSelected && (
            <div className="mt-4">
              <SectionDivider />
              <Label>{t("What is your electricity target?")}</Label>
              <p className="text-xs text-gray-500 mb-2">
                {t("Energy balance — PV covers 100% of annual demand. Surplus — PV exceeds demand. Partial coverage — PV covers a share.")}
              </p>
              <div className="flex gap-2">
                {RE_ELECTRICITY_THRESHOLDS.map((opt) => (
                  <button
                    key={opt}
                    onClick={() =>
                      setProject({ reElectricityThreshold: opt })
                    }
                    className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${
                      project.reElectricityThreshold === opt
                        ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                        : "bg-white border-gray-300"
                    }`}
                  >
                    {t(opt)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </Card>
      )}

      {/* ── EC ENERGY FOCUS ── */}
      {showEcFocus && (
        <Card>
          <Label required>{t("Energy System in Scope")}</Label>
          <div className="flex gap-2 mt-2">
            {EC_FOCUS_OPTIONS.map((opt) => (
              <button
                key={opt}
                onClick={() => {
                  const next = project.ecEnergyFocus.includes(opt)
                    ? project.ecEnergyFocus.filter((f) => f !== opt)
                    : [...project.ecEnergyFocus, opt];
                  setProject({ ecEnergyFocus: next });
                }}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border ${
                  project.ecEnergyFocus.includes(opt)
                    ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                    : "bg-white text-gray-600 border-gray-300"
                }`}
              >
                {t(opt)}
              </button>
            ))}
          </div>
        </Card>
      )}

      {/* ── EXPLORATION APPROACHES ── */}
      {showExploration && (
        <Card className="animate-fadeIn">
          <Label required>{t("How would you like to explore this?")}</Label>
          <div className="space-y-2 mt-2">
            {EXPLORATION_OPTIONS.map((approach) => {
              const cfg = EXPLORATION_CONSTRAINTS[approach];
              if (!cfg) return null;
              const selected = project.explorationApproaches.includes(approach);
              return (
                <button
                  key={approach}
                  onClick={() => toggleExploration(approach)}
                  className={`w-full text-left rounded-xl border-2 px-4 py-3 transition ${
                    selected
                      ? "border-[#8B6EAD] bg-[#8B6EAD]"
                      : "border-gray-200 hover:border-gray-300"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`font-semibold text-sm ${selected ? "text-[#0b1220]" : "text-dark"}`}>
                      {t(approach)}
                    </span>
                  </div>
                  <p className={`text-xs mt-1 ${selected ? "text-[#0b1220]/80" : "text-gray-500"}`}>
                    {t(cfg.description)}
                  </p>
                </button>
              );
            })}
          </div>
        </Card>
      )}

      {/* ── KPIs ── */}
      {!HIDE_KPIS && showKpis && (
        <Card className="animate-fadeIn">
          <Label required>{t("Key Performance Indicators")}</Label>
          <div className="flex flex-wrap gap-2 mt-2">
            {UNIVERSAL_KPIS.map((kpi) => (
              <button
                key={kpi}
                onClick={() => toggleKpi(kpi)}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border transition ${
                  project.selectedKpis.includes(kpi)
                    ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                    : "bg-white text-gray-600 border-gray-300 hover:border-gray-400"
                }`}
                style={{ color: project.selectedKpis.includes(kpi) ? "#0b1220" : "rgba(255,255,255,0.80)" }}
              >
                {t(kpi)}
              </button>
            ))}
          </div>
        </Card>
      )}

      {/* ── SCALE ── */}
      {showScale && <Card className={`animate-fadeIn ${districtOpen ? "relative z-40" : ""}`}>
        <Label required>{t("Scale")}</Label>
        {pt === "Energy Community Planning" && (
          <p className="text-xs text-gray-500 mb-2">
            {t("Energy Community Planning is available at Districts, City, or Portfolio scale")}
          </p>
        )}
        <div className="flex gap-3 mt-1">
          {orderedScaleOptions.map((opt) => (
            <button
              key={opt}
              onClick={() => {
                if (disabledScales.has(opt)) return;
                setProject({ scale: opt, buildingUses: [] });
              }}
              disabled={disabledScales.has(opt)}
              title={disabledScales.has(opt) ? t("Not available yet") : undefined}
              className={`px-4 py-2 rounded-lg text-sm font-medium border ${
                project.scale === opt
                  ? "bg-[#8B6EAD] text-[#0b1220] border-[#8B6EAD]"
                  : disabledScales.has(opt)
                    ? "bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed opacity-50 no-hover-shadow"
                    : "bg-white border-gray-300 hover:border-gray-400"
              }`}
            >
              {opt === "Building"
                ? t("Building(s)")
                : opt === "Neighborhood"
                  ? t("Districts")
                  : t(opt)}
            </button>
          ))}
        </div>

        {/* District selector — use a real dropdown for Gothenburg districts
            so the user can pick from a list instead of typing and deleting text. */}
        {project.scale === "Neighborhood" && (
          <div className="mt-4">
            <Label>{t("District")}</Label>
            {hasDistrictList && districts.length > 0 ? (
              <div className="relative mt-1">
                <button
                  type="button"
                  onClick={() => {
                    setDistrictOpen((open) => !open);
                    setDistrictQuery("");
                  }}
                  onFocus={() => {
                    setDistrictOpen(true);
                    setDistrictQuery("");
                  }}
                  className="flex w-full items-center justify-between rounded-xl border border-gray-300 bg-[#0f1721] px-4 py-3 text-left text-sm text-white shadow-sm transition hover:border-[#8B6EAD] focus:outline-none focus:ring-2 focus:ring-teal focus:ring-offset-0"
                >
                  <span className={selectedDistrict ? "text-white" : "text-white/60"}>
                    {districtTriggerLabel}
                  </span>
                  <svg
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    className={`h-4 w-4 text-white/60 transition-transform ${districtOpen ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  >
                    <path d="M5 7.5 10 12.5 15 7.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>

                {districtOpen && (
                  <div className="absolute z-50 mt-1 w-full rounded-xl border border-white/10 bg-[#11161d] p-2 shadow-2xl shadow-black/40">
                    <input
                      type="text"
                      value={districtQuery}
                      onChange={(e) => {
                        setDistrictQuery(e.target.value);
                        setDistrictOpen(true);
                        if (project.district) setProject({ district: null });
                      }}
                      onFocus={() => setDistrictOpen(true)}
                      placeholder={t("Search district")}
                      className="w-full rounded-lg border border-white/10 bg-[#0b1118] px-3 py-2 text-sm text-white placeholder:text-white/40 focus:border-[#8B6EAD] focus:outline-none"
                    />
                    {districtMatches.length > 0 ? (
                      <ul className="mt-2 max-h-64 overflow-auto">
                        {districtMatches.map((d) => (
                          <li key={d.name}>
                            <button
                              type="button"
                              onMouseDown={(e) => { e.preventDefault(); pickDistrict(d.name); }}
                              className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-white/85 hover:bg-white/10"
                            >
                              <span>{d.name}</span>
                              <span className="text-xs text-white/40">{t("{n} buildings", { n: d.count.toLocaleString() })}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-2 px-2 py-2 text-xs text-white/50">{t("No matching districts found.")}</p>
                    )}
                  </div>
                )}
                {selectedDistrict ? (
                  <p className="text-xs text-emerald-700 mt-2">
                    ✓ <span className="font-semibold">{selectedDistrict.name}</span> — {t("all {n} buildings will be loaded in Step 2.", { n: (selectedDistrictCount ?? selectedDistrict.count).toLocaleString() })}
                  </p>
                ) : (
                  <p className="text-xs text-gray-500 mt-2">{t("Pick a Gothenburg district to auto-select every building within it.")}</p>
                )}

                <div className="mt-3 rounded-xl border border-white/10 bg-[#0b1118] p-3">
                  <div className="text-[12px] font-semibold uppercase tracking-wide text-white/70">{t("Or upload a list of addresses")}</div>
                  <input
                    type="file"
                    accept=".csv,.txt,text/csv,text/plain"
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      void handleAddressCsvUpload(file);
                      e.target.value = "";
                    }}
                    className="mt-2 block w-full text-xs text-white/80 file:mr-3 file:rounded-lg file:border-0 file:bg-[#8B6EAD] file:px-3 file:py-2 file:text-xs file:font-semibold file:text-[#0b1220] file:cursor-pointer"
                  />
                  <p className="mt-2 text-[12px] text-white/50">
                    {t("Use one column named")} <span className="font-mono text-emerald-300">Address</span> {t("or put one address per line. Excel: save as CSV first.")}
                  </p>
                  <div className="mt-2 rounded-lg border border-white/10 bg-black/20 p-2 font-mono text-[11px] text-emerald-300 whitespace-pre-wrap">
                    Address
                    Storgatan 1, Gothenburg
                    Kungsgatan 10, Göteborg
                  </div>
                  {addressUploadMessage && (
                    <p className="mt-2 text-[12px] text-violet-300">{addressUploadMessage}</p>
                  )}
                </div>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  value={project.neighborhoodName}
                  onChange={(e) => setProject({ neighborhoodName: e.target.value })}
                  placeholder={districtPlaceholder(project.city)}
                  className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm focus:ring-2 focus:ring-teal focus:border-teal mt-1"
                />
                <p className="text-xs text-gray-500 mt-1">{t("Name the district or neighborhood this project covers.")}</p>
              </>
            )}
          </div>
        )}

        {/* Property owner — shown at Portfolio scale. Placeholder registry for
            now; the building→owner mapping is filled in later. */}
        {project.scale === "Portfolio" && (
          <div className="mt-4">
            <Label>{t("Property owner")}</Label>
            <select
              value={project.propertyOwner ?? ""}
              onChange={(e) => setProject({ propertyOwner: e.target.value || null })}
              className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm focus:ring-2 focus:ring-teal focus:border-teal mt-1"
              style={{ backgroundColor: "#11161d", color: "#fff" }}
            >
              <option value="" style={{ backgroundColor: "#11161d", color: "#fff" }}>{t("Property-owner portfolios coming soon…")}</option>
              {PORTFOLIO_OWNERS.map((owner) => (
                <option key={owner} value={owner} disabled style={{ backgroundColor: "#11161d", color: "#7c8597" }}>{owner}</option>
              ))}
            </select>
            <p className="text-xs text-gray-500 mt-1">
              {t("Coming soon — the portfolio owner list is visible for preview, but owner selection is not enabled yet.")}
            </p>
          </div>
        )}
      </Card>}

      {/* ── PROJECT NAME (legacy position — only in the full project-type flow) ── */}
      {!HIDE_PROJECT_TYPE && showProjectName && (() => {
        const nameMissing = validationErrors.includes("a project name") && !project.projectName.trim();
        return (
          <Card className="animate-fadeIn">
            <Label required>{t("Project Name")}</Label>
            <input
              type="text"
              value={project.projectName}
              onChange={(e) => setProject({ projectName: e.target.value })}
              placeholder={projectNamePlaceholder(project.city)}
              className={`w-full rounded-lg border px-4 py-2 text-sm focus:ring-2 focus:ring-teal focus:border-teal mt-1 ${
                nameMissing ? "border-red-400" : "border-gray-300"}`}
            />
            {nameMissing && (
              <p className="mt-1 text-[12px]" style={{ color: "#fca5a5" }}>
                {t("A project name is required — it's used to label your project and any data you edit in Step 2.")}
              </p>
            )}
          </Card>
        );
      })()}

      {/* ── LOCATION ── */}
      {/* District-by-name (SE primärområde) selects buildings directly. Keep
          the map visible so users can verify municipality + district boundary. */}
      {showLocation && project.scale === "Neighborhood" && (
        <Card className="animate-fadeIn">
          <Label>{t("Project Location")}</Label>
          <p className="text-sm text-white/65">
            {hasDistrictList
              ? t("District scale uses the district selection above. The map below shows Gothenburg and the selected district boundary.")
              : t("There is no named-district list for this city yet, so a district name can't load buildings on its own.")}
          </p>
          <p className="text-xs text-white/45 mt-2">
            {hasDistrictList
              ? t("Pick a Gothenburg district above to load its buildings in Step 2.")
              : t("To analyse a whole area, switch the scale to Building and use \u201cDraw box\u201d or \u201cDraw shape\u201d on the map \u2014 every building inside is loaded in Step 2.")}
          </p>
          <div className="mt-3">
            <LocationMap
              scale={project.scale}
              country={project.country}
              city={project.city}
              selectedDistrict={project.district}
              onAddressChange={(addr) => setProject({ address: addr })}
              onPointsChange={(pts) => setProject({ buildingPoints: pts })}
              onBboxChange={handleBboxChange}
              onPolygonChange={handlePolygonChange}
              initialSelection={{ mode: project.selectionMode, points: project.buildingPoints, bbox: project.currentBbox, polygon: project.selectionPolygon }}
              onModeChange={(m) => setProject({ selectionMode: m })}
              onLocationValidityChange={(valid, message) => { setLocationValid(valid); setLocationMsg(message); }}
            />
          </div>
        </Card>
      )}

      {showLocation && project.scale !== "Neighborhood" && !(project.scale === "Neighborhood" && hasDistrictList && project.district) && (
        <Card className="animate-fadeIn">
          <Label>{t("Project Location")}</Label>
          <LocationMap
            scale={project.scale}
            country={project.country}
            city={project.city}
            selectedDistrict={project.district}
            onAddressChange={(addr) => setProject({ address: addr })}
            onPointsChange={(pts) => setProject({ buildingPoints: pts })}
            onBboxChange={handleBboxChange}
            onPolygonChange={handlePolygonChange}
            initialSelection={{ mode: project.selectionMode, points: project.buildingPoints, bbox: project.currentBbox, polygon: project.selectionPolygon }}
            onModeChange={(m) => setProject({ selectionMode: m })}
            onBuildingListCsvUpload={handleAddressCsvUpload}
            buildingListCsvMessage={addressUploadMessage}
            onLocationValidityChange={(valid, message) => { setLocationValid(valid); setLocationMsg(message); }}
          />

          {/* Out-of-area warning — shown here (below the map, where the buildings-
              found status appears) and gates Continue. Hides the "found" messages. */}
          {!locationValid && locationMsg && (
            <div className="mt-3 flex items-start gap-2 text-xs rounded-lg px-3 py-2"
              style={{ color: "#fca5a5", background: "rgba(226,72,59,0.10)", border: "1px solid rgba(226,72,59,0.35)" }}>
              <span>⚠</span>
              <span>
                <span className="font-semibold">{locationMsg}</span>{" "}
                {project.city && project.city !== "Gothenburg"
                  ? <>{t("Building data for")} <b>{project.city}</b> {t("covers only the highlighted area —")}</>
                  : <>{t("This tool currently covers the")} <b>{t("Gothenburg municipality")}</b> —</>}
                {" "}{t("pick a location inside the highlighted area to continue.")}
              </span>
            </div>
          )}

          {/* Building lookup status */}
          {locationValid && buildingLoading && (
            <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
              <svg className="animate-spin w-3.5 h-3.5 text-purple-500" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"/>
              </svg>
              {t("Looking up building data…")}
            </div>
          )}
          {locationValid && !buildingLoading && project.lookedUpBuildings && project.lookedUpBuildings.length > 1 && (
            <div className="theme-preserve mt-2 flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
              <span>✓</span>
              {(() => {
                // Entrances of one block (Mandolingatan 80, 84, 90 …) resolve to
                // the same building — say so instead of letting Step 2 look short.
                const n = project.lookedUpBuildings.length;
                const d = new Set(project.lookedUpBuildings.map((b, i) => b.address ?? `#${i}`)).size;
                return d < n
                  ? <span><span className="font-semibold">{t("{n} addresses found — {d} buildings", { n, d })}</span> ({t("entrances of the same building count once")}). {t("Full data shown in Step 2.")}</span>
                  : <span><span className="font-semibold">{t("{n} buildings found", { n })}</span>. {t("Full data shown in Step 2.")}</span>;
              })()}
            </div>
          )}
          {locationValid && !buildingLoading && project.lookedUpBuilding && (!project.lookedUpBuildings || project.lookedUpBuildings.length <= 1) && (
            <div className="theme-preserve mt-2 flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
              <span>✓</span>
              <span>{t("Building found —")} <span className="font-semibold">{project.lookedUpBuilding.address ?? t("EUBUCCO match")}</span>. {t("Full data shown in Step 2.")}</span>
            </div>
          )}
          {locationValid && !buildingLoading && areaEmpty && (
            <div className="mt-2 flex items-start gap-2 text-xs rounded-lg px-3 py-2"
              style={{ color: "#fca5a5", background: "rgba(226,72,59,0.10)", border: "1px solid rgba(226,72,59,0.35)" }}>
              <span>⚠</span>
              <span>
                <span className="font-semibold">{t("No buildings found in the area you drew.")}</span>{" "}
                {project.city ? <>{t("Building data for")} <b>{project.city}</b> {t("only covers part of the map.")}</> : null}{" "}
                {t("Redraw the shape over a built-up area (or use an address) to continue.")}
              </span>
            </div>
          )}
          {locationValid && !buildingLoading && project.bboxStats && (
            <div className="theme-preserve mt-2 flex items-center gap-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
              <span>✓</span>
              <span><span className="font-semibold">{t("{n} buildings", { n: project.bboxStats.count.toLocaleString() })}</span> {t("found in area.")} {t("Full data shown in Step 2.")}</span>
            </div>
          )}
        </Card>
      )}

      {/* ── VALIDATION ERRORS ── */}
      {validationErrors.length > 0 && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          <p className="font-semibold mb-1">{t("Please complete the following:")}</p>
          <ul className="list-disc list-inside">
            {validationErrors.map((e) => (
              <li key={e}>{t(e)}</li>
            ))}
          </ul>
        </div>
      )}

    </div>
  );
}