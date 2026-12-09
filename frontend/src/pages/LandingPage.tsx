import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useWizardStore } from "../store/wizard";
import TopBar, { HOME_TABS_RIGHT_OFFSET } from "../components/TopBar";
import { COUNTRIES, CITY_COORDS, countryCodeFromName, defaultCityFor, cityEnabled, seCityId, type CountryCode } from "../config/countryNav";
import ChatWidget from "../components/ChatWidget";
import { WorkspaceCard, type PlanningPipeline } from "../components/WorkspacePanel";
import { useT } from "../i18n";
import { withBase } from "../utils/basePath";

/* Housing-company interfaces on the landing page (2026-12-01, user request).
   Poseidon's app runs separately (Poseidon_planner branch, poseidon/, Vite :5174
   locally); on a server set VITE_POSEIDON_URL to where it is hosted. HSB has no
   interface yet. Shown to everyone. */
const POSEIDON_URL: string | null =
  (import.meta.env.VITE_POSEIDON_URL as string | undefined) || (import.meta.env.DEV ? "http://localhost:5174" : null);
/* Framtiden Byggutveckling: its own app on the Framtiden_Byggutveckling branch
   (framtiden/, port 5176 locally); on a server set VITE_FRAMTIDEN_URL. */
const FRAMTIDEN_URL: string | null =
  (import.meta.env.VITE_FRAMTIDEN_URL as string | undefined) || (import.meta.env.DEV ? "http://localhost:5176" : null);
const ORG_INTERFACES: { id: string; name: string; url: string | null; color: string; logo?: string; comingSoon?: boolean }[] = [
  { id: "poseidon", name: "Poseidon", url: POSEIDON_URL, color: "#00505A", logo: "/orgs/poseidon-logo-white.png" },
  { id: "framtiden", name: "Framtiden Byggutveckling", url: FRAMTIDEN_URL, color: "#1F5C4B" },
  /* Framtiden AB (2026-12-08): the Framtiden app's renovation section, at /ab. */
  { id: "framtiden-ab", name: "Framtiden AB", url: FRAMTIDEN_URL ? `${FRAMTIDEN_URL.replace(/\/$/, "")}/ab` : null, color: "#1F5C4B" },
  { id: "hsb", name: "HSB", url: null, color: "", comingSoon: true },
];

// ── Inline SVG icon set ────────────────────────────────────────────────────
function Icon({ d, size = 18 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d={d} />
    </svg>
  );
}
const IC = {
  home:        "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z",
  map:         "M20.5 3l-.16.03L15 5.1 9 3 3.36 4.9c-.21.07-.36.25-.36.48V20.5c0 .28.22.5.5.5l.16-.03L9 18.9l6 2.1 5.64-1.9c.21-.07.36-.25.36-.48V3.5c0-.28-.22-.5-.5-.5zM15 19l-6-2.11V5l6 2.11V19z",
  database:    "M12 3C7.58 3 4 4.79 4 7s3.58 4 8 4 8-1.79 8-4-3.58-4-8-4zM4 9v3c0 2.21 3.58 4 8 4s8-1.79 8-4V9c0 2.21-3.58 4-8 4S4 11.21 4 9zm0 5v3c0 2.21 3.58 4 8 4s8-1.79 8-4v-3c0 2.21-3.58 4-8 4s-8-1.79-8-4z",
  layers:      "M11.99 18.54l-7.37-5.73L3 14.07l9 7 9-7-1.63-1.27zM12 16l7.36-5.73L21 9l-9-7-9 7 1.63 1.27L12 16z",
  deliverable: "M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm4 18H6V4h7v5h5v11z",
  timeline:    "M17 12h-5v5h5v-5zM16 1v2H8V1H6v2H5c-1.11 0-1.99.9-1.99 2L3 19c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2h-1V1h-2zm3 18H5V8h14v11z",
  budget:      "M11.8 10.9c-2.27-.59-3-1.2-3-2.15 0-1.09 1.01-1.85 2.7-1.85 1.78 0 2.44.85 2.5 2.1h2.21c-.07-1.72-1.12-3.3-3.21-3.81V3h-3v2.16c-1.94.42-3.5 1.68-3.5 3.61 0 2.31 1.91 3.46 4.7 4.13 2.5.6 3 1.48 3 2.41 0 .69-.49 1.79-2.7 1.79-2.06 0-2.87-.92-2.98-2.1h-2.2c.12 2.19 1.76 3.42 3.68 3.83V21h3v-2.15c1.95-.37 3.5-1.5 3.5-3.55 0-2.84-2.43-3.81-4.7-4.4z",
  report:      "M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM9 17H7v-7h2v7zm4 0h-2V7h2v10zm4 0h-2v-4h2v4z",
  settings:    "M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z",
  globe:       "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z",
  import:      "M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z",
  compare:     "M10 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h5v2h2V1h-2v2zm0 15H5l5-6v6zm9-15h-5v2h5v13l-5-6v9h5c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z",
  generate:    "M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z",
  wind:        "M3.76 16.88C4.41 16.95 5 16.45 5 15.79v-.38C5 14.63 4.37 14 3.59 14c-1.19 0-1.78 1.42-.94 2.27.19.2.6.57 1.11.61zm9.71-15C12.22 1.31 11 2.44 11 3.78c0 .89.49 1.71 1.28 2.15l.72.41c.39.22.63.64.63 1.09C13.63 8.28 13 8.93 12.21 8.98c-.44.03-.82-.2-1.07-.52l-.82.82C10.79 9.82 11.36 10.12 12 10.12c1.33 0 2.41-1.08 2.41-2.42 0-.89-.49-1.71-1.28-2.15l-.72-.41A1.23 1.23 0 0 1 11.78 4c0-.41.2-.78.52-1.01l-.83-.11zm-5 3C7.22 4.31 6 5.44 6 6.78c0 .89.49 1.71 1.28 2.15l.72.41c.39.22.63.64.63 1.09C8.63 11.28 8 11.93 7.21 11.98c-.44.03-.82-.2-1.07-.52l-.82.82C5.79 12.82 6.36 13.12 7 13.12c1.33 0 2.41-1.08 2.41-2.42 0-.89-.49-1.71-1.28-2.15l-.72-.41A1.23 1.23 0 0 1 6.78 7c0-.41.2-.78.52-1.01l-.83-.11z",
};

type StepStatus = "not-started" | "in-progress" | "review";

// ── Data ───────────────────────────────────────────────────────────────────
// The real Renovation Planning wizard steps — each card matches the page it
// links to (Define Project → Building Data & Prioritisation → Select & Baseline
// → Renovation Calculator → Report), so the home page describes what actually
// happens in the flow. Keep these names in step with the wizard's own STEPS.
const WORKFLOW_STEPS = [
  {
    n: 1,
    shortLabel: "Step 1",
    name: "Define Project",
    desc: "Name the project and pick the buildings: addresses (ranges like 9 A–C too), clicks on the map, a drawn box or shape, a district, or an uploaded building list.",
    status: "not-started" as StepStatus,
    path: "/step/1",
    icon: IC.deliverable,
  },
  {
    n: 2,
    shortLabel: "Step 2",
    name: "Building Data & Prioritisation",
    desc: "Check each building’s data and correct what you know, add owners and past renovations, inspect façade photos for defects, and rank which buildings to renovate first.",
    status: "not-started" as StepStatus,
    path: "/step/2",
    icon: IC.map,
  },
  {
    n: 3,
    shortLabel: "Step 3",
    name: "Select & Baseline",
    desc: "Confirm which buildings to carry forward, open each one to see and edit every input the energy model uses, then simulate today’s heating: the baseline every renovation is compared with.",
    status: "not-started" as StepStatus,
    path: "/step/3",
    icon: IC.database,
  },
  {
    n: 4,
    shortLabel: "Step 4",
    name: "Renovation Calculator",
    desc: "Build renovation packages, compare their energy, cost and carbon, check heating systems and rooftop solar, and plan the work year by year within a budget.",
    status: "not-started" as StepStatus,
    path: "/step/4",
    icon: IC.layers,
  },
  {
    n: 5,
    shortLabel: "Step 5",
    name: "Report",
    desc: "What was analysed, the baseline, façade findings, every package tested, the recommended ones, the city climate target and the staged plan, ready to share or save as PDF.",
    status: "not-started" as StepStatus,
    path: "/step/5",
    icon: IC.report,
  },
];

// Per-city 3D hero camera views (feed the parameterized city_bg.html). Distinct
// per city so Sweden and the UK never show the same skyline.
type BgView = { lat: number; lon: number; height: number; heading: number };
const CITY_BG: Record<string, BgView> = {
  Gothenburg: { lat: 57.698500, lon: 11.957000, height: 360, heading: 45 }, // Feskekôrka — from across the Rosenlund canal (SW) looking NE at the church
  Stockholm:  { lat: 59.325100, lon: 18.071100, height: 700, heading: 30 },
  "Malmö":    { lat: 55.605000, lon: 13.003800, height: 650, heading: 20 },
  // Nacka centrum (Nacka Forum, stadshuset, Järla) seen from the south, looking
  // north - the municipality's centre point put the camera over Saltsjön, so the
  // home page showed water and islands instead of Nacka.
  Nacka:      { lat: 59.302600, lon: 18.163000, height: 450, heading: 0 },
  London:     { lat: 51.503300, lon: -0.078500, height: 700, heading: 345 },
  Rotherham:  { lat: 53.430200, lon: -1.356800, height: 520, heading: 20 },
  "Liège":    { lat: 50.640500, lon: 5.576000, height: 600, heading: 60 },
};
const COUNTRY_BG: Record<CountryCode, BgView> = {
  se: CITY_BG.Gothenburg!,
  gb: CITY_BG.London!,
  be: { lat: 50.8467, lon: 4.3525, height: 700, heading: 20 }, // Brussels
};
function bgUrlFor(country: CountryCode, city: string): string {
  // Municipalities built on demand have map coordinates but no hand-picked camera.
  const c = CITY_COORDS[city];
  const v = CITY_BG[city] || (c ? { lat: c.lat, lon: c.lon, height: 700, heading: 20 } : COUNTRY_BG[country]);
  const p = new URLSearchParams({
    lat: String(v.lat), lon: String(v.lon), height: String(v.height), heading: String(v.heading),
  });
  return `/city_bg.html?${p.toString()}`;
}

// ── Main component ─────────────────────────────────────────────────────────
export default function LandingPage() {
  const navigate = useNavigate();
  const reset = useWizardStore((s) => s.reset);
  const setProject = useWizardStore((s) => s.setProject);
  const t = useT();

  // Seeded from the shared selection so a country/city picked on any other page
  // is still selected here — the top bar is one control, not one per page.
  const storedProject = useWizardStore.getState().project;
  const initialCountry = countryCodeFromName(storedProject.country);
  const [selectedCountry, setSelectedCountry] = useState<CountryCode>(initialCountry);
  const [selectedCity, setSelectedCity]       = useState(() => {
    // Fall back to the enabled default (e.g. Gothenburg) if a stale/disabled city
    // (Stockholm, Malmö) was persisted — never open on a greyed-out city.
    const c = storedProject.city ?? defaultCityFor(initialCountry);
    return cityEnabled(initialCountry, c) ? c : defaultCityFor(initialCountry);
  });
  const [ukStats, setUkStats] = useState<{ buildings: number; withEpc: number; estimated: number; districts: number } | null>(null);
  const [beStats, setBeStats] = useState<{ buildings: number; residential: number; tabula: number; districts: number } | null>(null);
  // Live Sweden KPI counts from /api/country-profile (buildings / epc_match /
  // tabula_match), so the hero pills track the current buildings.json instead of
  // going stale after every pipeline rebuild. Falls back to the last-known values.
  const [seKpis, setSeKpis] = useState<Record<string, number> | null>(null);
  // Per-city Swedish counts (Malmö, municipalities built on demand, ...).
  const [seCity, setSeCity] = useState<{ city: string; buildings: number; epc_match: number; tabula_match: number } | null>(null);

  const country = COUNTRIES.find(c => c.id === selectedCountry)!;

  // Stat pills are country-specific: Sweden shows the Gothenburg dataset totals,
  // the UK shows the summed totals across its built districts (from
  // /api/uk/cities) so the hero numbers match the selected country.
  // Live count from the country-profile KPIs, falling back to the last-known
  // value when the backend is unreachable so a pill never shows a bare "—".
  const seVal = (key: string, fallback: string) =>
    seKpis && seKpis[key] != null ? seKpis[key]!.toLocaleString("en-US") : fallback;

  const statCards = selectedCountry === "be"
    ? [
        { label: "3D buildings",   value: beStats ? beStats.buildings.toLocaleString("en-US") : "—",   color: "#4A90E2" },
        { label: "residential",    value: beStats ? beStats.residential.toLocaleString("en-US") : "—", color: "#2FB477" },
        { label: "TABULA matched", value: beStats ? beStats.tabula.toLocaleString("en-US") : "—",      color: "#8B6EAD" },
        { label: "districts",      value: beStats ? String(beStats.districts) : "—",                  color: "var(--brand)" },
      ]
    : selectedCountry === "gb"
    ? [
        { label: "buildings",      value: ukStats ? ukStats.buildings.toLocaleString("en-US") : "—", color: "#4A90E2" },
        { label: "EPC matched",    value: ukStats ? ukStats.withEpc.toLocaleString("en-US") : "—",   color: "#2FB477" },
        { label: "EHS estimated",  value: ukStats ? ukStats.estimated.toLocaleString("en-US") : "—", color: "#8B6EAD" },
        { label: "districts",      value: ukStats ? String(ukStats.districts) : "—",                 color: "var(--brand)" },
      ]
    : selectedCity !== "Gothenburg"
    ? [
        { label: "3D buildings",     value: seCity?.city === selectedCity ? seCity.buildings.toLocaleString("en-US") : "—",    color: "#4A90E2" },
        { label: "EPC matched",      value: seCity?.city === selectedCity ? seCity.epc_match.toLocaleString("en-US") : "—",    color: "#2FB477" },
        { label: "TABULA matched",   value: seCity?.city === selectedCity ? seCity.tabula_match.toLocaleString("en-US") : "—", color: "#8B6EAD" },
      ]
    : [
        { label: "3D buildings",     value: seVal("buildings", "92,973"),     color: "#4A90E2" },
        { label: "EPC matched",      value: seVal("epc_match", "85,670"),     color: "#2FB477" },
        { label: "TABULA matched",   value: seVal("tabula_match", "26,257"),  color: "#8B6EAD" },
      ];

  // UK district totals for the country-aware stat pills + per-band data for
  // the retrofit card; plus Sweden's coarse class share.
  useEffect(() => {
    let active = true;
    fetch("/api/uk/cities")
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { cities?: (Record<string, number> & { name: string; band_distribution?: Record<string, number> })[] }) => {
        if (!active) return;
        const cities = d.cities ?? [];
        // Show the SELECTED city's own numbers, not the UK total. Match by id
        // prefix: "Rotherham" -> the rotherham district, "London" -> the
        // london_* districts (summed). Falls back to all if nothing matches.
        const key = (selectedCity || "").toLowerCase();
        const sel = key ? cities.filter((c) => String((c as { id?: string }).id || "").toLowerCase().startsWith(key)) : [];
        const use = sel.length ? sel : cities;
        const sum = (k: string) => use.reduce((a, c) => a + (Number(c[k]) || 0), 0);
        setUkStats({ buildings: sum("buildings"), withEpc: sum("with_epc"), estimated: sum("estimated_from_ehs"), districts: use.length });
      })
      .catch(() => { /* stat pills fall back to "—" for the UK */ });

    // Belgium: the selected city's districts (Brussels or Liège; Gent's payload
    // exists but is not offered yet).
    fetch("/api/be/cities")
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { cities?: { name: string; buildings: number; residential?: number; tabula_matched?: number }[] }) => {
        if (!active) return;
        const use = (d.cities ?? []).filter((c) => c.name === (selectedCity || "Brussels"));
        const sum = (f: (c: (typeof use)[number]) => number | undefined) => use.reduce((a, c) => a + (f(c) || 0), 0);
        setBeStats({ buildings: sum((c) => c.buildings), residential: sum((c) => c.residential),
          tabula: sum((c) => c.tabula_matched), districts: use.length });
      })
      .catch(() => { /* stat pills fall back to "—" for Belgium */ });

    if (selectedCountry === "se" && selectedCity && selectedCity !== "Gothenburg") {
      const city = selectedCity;
      fetch(`/api/se/city-stats?city_id=${encodeURIComponent(seCityId(city))}`)
        .then(r => r.ok ? r.json() : Promise.reject())
        .then((d: { buildings: number; epc_match: number; tabula_match: number }) => { if (active) setSeCity({ city, ...d }); })
        .catch(() => { if (active) setSeCity(null); });
    }

    fetch("/api/country-profile?country=se")
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { viewer?: { kpis?: { key: string; value: number }[] } }) => {
        if (!active) return;
        if (d.viewer?.kpis) setSeKpis(Object.fromEntries(d.viewer.kpis.map((k) => [k.key, k.value])));
      })
      .catch(() => { /* SE stat pills fall back to last-known values if absent */ });
    return () => { active = false; };
  }, [selectedCountry, selectedCity]);

  // Country/city are chosen once here on the landing page (the top-bar
  // pickers below), not asked again in the wizard - Step 1 used to have its
  // own separate "Country" question, but now that Sweden/UK/etc already have
  // dedicated pages there's no reason to ask twice. Every entry point into
  // the wizard resets project state first, so country/city must be set
  // *after* reset(), not before.
  const startAt = (path: string, pipeline: PlanningPipeline = "renovation") => {
    reset();
    // Two pipelines: renovation of existing buildings (/step/*) and new
    // development of planned ones (/new/*); buildingDevelopmentType picks the rail.
    setProject({ country: country.name, city: selectedCity || null, projectType: "Renovation Planning",
      buildingDevelopmentType: pipeline === "new" ? "new" : "existing" });
    navigate(path);
  };
  const handleStart = (pipeline: PlanningPipeline) => startAt(pipeline === "new" ? "/new/1" : "/step/1", pipeline);

  // One selection drives the top bar, the workspace card and the 3D camera.
  const chooseCountry = (id: CountryCode) => {
    const city = defaultCityFor(id);
    setSelectedCountry(id);
    setSelectedCity(city);
    setProject({ country: COUNTRIES.find((c) => c.id === id)?.name ?? null, city: city || null });
  };
  const chooseCity = (city: string) => { setSelectedCity(city); setProject({ city }); };

  return (
    <div className="flex h-screen overflow-hidden" style={{ background: "#0a0d14", fontFamily: "'Inter', system-ui, sans-serif" }}>

      {/* The step rail lives only inside the wizard (WizardLayout) — the home
          page is the landing hero, so no left sidebar here. */}

      {/* ══ MAIN AREA ════════════════════════════════════════════════════ */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">

        {/* ── Top header bar ─────────────────────────────────────────── */}
        {/* Shared with every other page — see components/TopBar.tsx. Kept
            controlled here because the hero's 3D camera follows the same
            country/city selection. */}
        <TopBar
          country={selectedCountry}
          city={selectedCity}
          onCountryChange={chooseCountry}
          onCityChange={chooseCity}
          hideLocationPicker
          tabsRightWidth={540}
        />

        {/* ── Hero (3D background) ────────────────────────────────────── */}
        <div className="flex-1 relative overflow-hidden">

          {/* 3D city background iframe — camera follows the selected country/city
              (key forces a reload so the camera actually moves on change) */}
          <iframe
            key={`${selectedCountry}:${selectedCity}`}
            src={withBase(bgUrlFor(selectedCountry, selectedCity))}
            className="absolute inset-0 w-full h-full border-0 pointer-events-none"
            title={t("{place} 3D View", { place: t(selectedCity || country.name) })}
          />

          {/* Gradient overlay: strong left, fade to transparent right */}
          <div className="absolute inset-0 pointer-events-none"
               style={{ background: "linear-gradient(100deg, rgba(10,13,20,0.88) 0%, rgba(10,13,20,0.52) 45%, rgba(10,13,20,0.18) 100%)" }} />
          {/* Bottom gradient for step cards */}
          <div className="absolute bottom-0 left-0 right-0 h-44 pointer-events-none"
               style={{ background: "linear-gradient(to top, rgba(10,13,20,0.75) 0%, transparent 100%)" }} />

          {/* ── Workspace selection (right) — stops above the step strip,
              scrolling inside itself if the window is short. ───────────── */}
          {/* Right edge at the same offset as the top-bar tabs above it, so the two line up. */}
          {/* xl: stops above the step strip (bottom-20 + the cards' ~4 text lines). */}
          <div className="absolute top-4 bottom-4 xl:bottom-[240px] w-[540px] z-20 overflow-y-auto"
               style={{ right: HOME_TABS_RIGHT_OFFSET, maxWidth: `calc(100% - ${HOME_TABS_RIGHT_OFFSET + 16}px)` }}>
            <WorkspaceCard
              country={selectedCountry}
              city={selectedCity}
              metrics={statCards}
              onCountry={chooseCountry}
              onCity={chooseCity}
              onStart={handleStart}
            />
          </div>

          {/* ── Hero content (left side) ─────────────────────────────── */}
          <div className="absolute inset-0 flex flex-col justify-center px-10 z-10 pointer-events-none">
            <div className="max-w-[460px]" style={{ pointerEvents: "auto" }}>

              {/* Badges row */}
              <div className="flex items-center gap-3 mb-5">
                <span className="text-[12px] font-medium text-white/85
                                 bg-black/30 border border-white/20 backdrop-blur-sm
                                 px-2.5 py-1 rounded-md pointer-events-none select-none no-hover-shadow">
                  {t("{place} 3D Viewer", { place: t(selectedCity || country.name) })}
                </span>
                <span className="flex items-center gap-1.5 text-[12px] text-white/60">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#2FB477]" />
                  {t("Live data")}
                </span>
              </div>

              {/* Main heading */}
              <h1 className="text-[2.6rem] font-black text-white leading-[1.08] tracking-tight mb-2">
                {t("Renovation Planning Toolbox + EPBD")}
                <span className="ml-2 align-top relative top-[0.35em] text-[11px] font-semibold tracking-[0.14em] uppercase
                                 text-white/80 border border-white/30 px-1.5 py-[1px] rounded
                                 select-none whitespace-nowrap">
                  {t("Beta")}
                </span>
              </h1>
              <div className="text-[15px] font-semibold mb-3" style={{ color: "#B8A3D0" }}>
                {t("Digital Twin Decision Support")}
              </div>
              <p className="text-[13px] text-white/50 leading-relaxed mb-6 max-w-[400px]">
                {t("A decision-support tool for building renovation planning — explore real building and energy data and compare renovation packages by energy, cost, and carbon.")}
              </p>

              {/* Housing-company interfaces (2026-12-01): Poseidon's own app is a
                  separate front end (Poseidon_planner branch, poseidon/), opened at
                  VITE_POSEIDON_URL; Framtiden and HSB are not built yet. */}
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/45">
                {t("Housing company interfaces")}
              </div>
              <div className="flex flex-wrap gap-2">
                {ORG_INTERFACES.map((o) => o.url ? (
                  // theme-preserve: the company's own colour in the light theme too
                  // (the app-wide inversion would turn Poseidon teal pale cyan).
                  <a key={o.id} href={o.url} target="_blank" rel="noopener noreferrer"
                     title={t("Open the {name} interface in a new tab", { name: o.name })}
                     className="theme-preserve flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12.5px] font-semibold text-white border whitespace-nowrap transition hover:brightness-110"
                     style={{ background: o.color, borderColor: "rgba(255,255,255,0.25)" }}>
                    {o.logo && <img src={withBase(o.logo)} alt="" className="brand-logo h-5 w-auto" />}
                    {o.name}
                    <span aria-hidden className="text-white/70">↗</span>
                  </a>
                ) : (
                  <span key={o.id} aria-disabled="true"
                        title={o.comingSoon ? t("The {name} interface is not available yet", { name: o.name })
                          : t("The {name} interface is not set up on this server", { name: o.name })}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12.5px] font-semibold border whitespace-nowrap cursor-not-allowed select-none no-hover-shadow"
                        style={{ background: "rgba(255,255,255,0.04)", borderColor: "rgba(255,255,255,0.14)", color: "rgba(255,255,255,0.55)" }}>
                    {o.name}
                    <span className="text-[9.5px] font-medium uppercase tracking-wide text-white/40">
                      {o.comingSoon ? t("coming soon") : t("not available")}
                    </span>
                  </span>
                ))}
              </div>


            </div>
          </div>

          {/* ── Step overview strip (desktop) — sits above the "Ask the data"
              chat button (fixed bottom-5 right-5) so step 5 isn't clipped. ── */}
          {/* Lined up with the content above: left edge with the hero text
              (px-10), right edge with the project panel (HOME_TABS_RIGHT_OFFSET). */}
          <div className="absolute bottom-20 z-10 hidden xl:flex gap-2.5"
               style={{ left: 40, right: HOME_TABS_RIGHT_OFFSET }}>
            {WORKFLOW_STEPS.map((step) => {
              return (
                <div
                  key={step.n}
                  className="flex-1 rounded-2xl p-3 text-left border no-hover-shadow"
                  style={{
                    background: "rgba(12,16,24,0.82)",
                    borderColor: "rgba(255,255,255,0.10)",
                    boxShadow: "none",
                    backdropFilter: "blur(12px)",
                  }}
                >
                  <div className="flex items-center gap-2 mb-1.5">
                    <span className="w-6 h-6 rounded-full flex items-center justify-center text-[12px] font-semibold tabular-nums"
                          style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.18)", color: "#fff" }}>
                      {step.n}
                    </span>
                    <span className="text-[12px] font-semibold text-white">{t(step.name)}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-white/60">{t(step.desc)}</p>
                </div>
              );
            })}
          </div>

        </div>{/* end hero */}

      </div>{/* end main area */}

      <ChatWidget />
    </div>
  );
}
