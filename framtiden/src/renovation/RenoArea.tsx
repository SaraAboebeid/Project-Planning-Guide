/* Renovation Step 1 - the area and its buildings (2026-12-04; 2026-12-07: draw an area, and the
   editable data table, BuildingTable.tsx, moved here from Step 2).
   Any buildings in Gothenburg, as the planner's Step 1: click them on the map, draw an area,
   find an address, or take a whole neighbourhood. A saved project can instead carry an area model
   (Jättesten: the architect's Rhino model with the school, centre and planned new buildings).
   Each building is joined to the planner's own row (energy declaration, heated area, era
   U-values); the table adds the heating system from the declaration and the renovations
   already carried out (stored as the planner's Step 2 stores them). Map and table are
   linked: hover or click a building in either; a building can be left out of the plan. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { MapContainer, TileLayer, Polygon, Polyline, CircleMarker, Tooltip, useMap, useMapEvents } from "react-leaflet";
import type { LatLngTuple, LatLngBoundsExpression, Map as LeafletMap } from "leaflet";
import { Loader2, Search, Check, X } from "lucide-react";
import { useT } from "@planner/i18n";
import { api } from "@planner/api/client";
import { useWizardStore } from "@planner/store/wizard";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import { seCityId } from "@planner/config/countryNav";
import { Card, Notice, Pill, inputStyle, fmt } from "../newdev/shared";
import { useSurroundings } from "../newdev/surroundings";
import Area3D, { type Area3DBuilding } from "./Area3D";
import { RAMP } from "./planData";
import { useRenovation } from "./model";
import BuildingTable from "./BuildingTable";
import AddressCsv from "./AddressCsv";
import { outlinesIn, toCandidate, type Candidate } from "./candidates";
import { FRAMTIDEN_CITY } from "../Shell";
import ProjectPicker from "../ProjectPicker";
import { AREA, bboxOf, inside } from "./jattesten";
import { usePoseidonStock, poseidonAt, POSEIDON_COLOR, type PoseidonBuilding } from "./poseidonStock";

const SITE_STYLE: Record<string, { fill: string; line: string; label: string }> = {
  school: { fill: "#d9d5cc", line: "#a9a398", label: "School" },
  preschool: { fill: "#d9d5cc", line: "#a9a398", label: "Preschool" },
  commercial: { fill: "#d9d5cc", line: "#a9a398", label: "Centre" },
  mixed_use: { fill: "#d9d5cc", line: "#a9a398", label: "Centre" },
  green: { fill: "#cfe3c8", line: "#cfe3c8", label: "Green area" },
};
const NEW_COLOR = "#2a78d6";
const GOTHENBURG: LatLngTuple = [57.7089, 11.9746];
/** Outlines are loaded for the map view from this zoom (a city-wide view would be thousands). */
const PICK_ZOOM = 16;

/** Drawing an area: each map click adds a corner. */
function DrawClicks({ onPoint }: { onPoint: (p: [number, number]) => void }) {
  useMapEvents({ click: (e) => onPoint([e.latlng.lng, e.latlng.lat]) });
  return null;
}

/** Loads the outlines in view while picking. */
function ViewOutlines({ onLoad, onZoom }: { onLoad: (c: Candidate[], tooMany: boolean) => void; onZoom: (z: number) => void }) {
  const map = useMap();
  const timer = useRef<number | null>(null);
  const load = () => {
    onZoom(map.getZoom());
    if (map.getZoom() < PICK_ZOOM) { onLoad([], false); return; }
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const b = map.getBounds();
      api.newDevExisting({ north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() }, seCityId(FRAMTIDEN_CITY))
        .then((r) => onLoad(r.buildings.filter((x) => x.ring?.length > 2).map(toCandidate), r.too_many))
        .catch(() => onLoad([], false));
    }, 350);
  };
  useMapEvents({ moveend: load });
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  return null;
}

function MapRef({ set }: { set: (m: LeafletMap) => void }) {
  const map = useMap();
  useEffect(() => set(map), [map, set]);
  return null;
}

export default function RenoArea() {
  const t = useT();
  const m = useRenovation({ run: false });
  const { project, setProject, area, isPilot, buildings, included, rows, error, energyOf, addressOf, heightOf, e0, e1, colorOf, writeArea, toggle } = m;
  const engineByPlan = new Map(rows.map((r) => [r.planId, r]));
  const [focus, setFocus] = useState<string | null>(null);
  const [map, setMap] = useState<LeafletMap | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [tooMany, setTooMany] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [mode, setModeRaw] = useState<"pick" | "draw" | "district" | "csv">("pick");
  const [drawPts, setDrawPts] = useState<[number, number][]>([]);
  const [drawBusy, setDrawBusy] = useState(false);
  const [drawMsg, setDrawMsg] = useState<string | null>(null);
  const [flatsOnly, setFlatsOnly] = useState(true);
  /* 3D by default; the map for adding buildings (a new project starts there). */
  const [view, setView] = useState<"3d" | "map">(isPilot || buildings.length ? "3d" : "map");
  /* Poseidon's buildings from its property register, highlighted on the map (2026-12-08). */
  const [showPoseidon, setShowPoseidon] = useState(true);
  const stock = usePoseidonStock(showPoseidon && view === "map");
  const setMode = (md: "pick" | "draw" | "district" | "csv") => { setModeRaw(md); setDrawPts([]); setDrawMsg(null); if (md === "pick" || md === "draw") setView("map"); };
  /** Add buildings found elsewhere (an area, a neighbourhood) and show them on the map. */
  const addMany = (cs: Candidate[], district?: string) => {
    const a = useWizardStore.getState().project.renovationArea!;
    const cur = a.buildings ?? [];
    const add = cs.filter((c) => !cur.some((b) => b.id === c.id));
    writeArea({ buildings: [...cur, ...add], included: [...a.included, ...add.map((c) => c.id)], ...(district ? { district } : {}) });
    if (map && add.length) { const b = bboxOf(add.map((c) => c.outline), 0); map.fitBounds([[b.south, b.west], [b.north, b.east]], { padding: [24, 24] }); }
    return add.length;
  };
  /** The buildings whose centre lies in the drawn area (outbuildings never; optionally apartment buildings only). */
  const takeArea = async () => {
    if (drawPts.length < 3) return;
    setDrawBusy(true); setDrawMsg(null);
    try {
      const all = await outlinesIn(bboxOf([drawPts], 0.0003));
      const cs = all.filter((c) => inside(c.centroid[0], c.centroid[1], drawPts) && c.use !== "komplement" && (!flatsOnly || c.use === "bostad_flerfamilj"));
      const n = addMany(cs);
      setDrawMsg(cs.length ? t("{n} buildings added from the area.", { n }) : flatsOnly ? t("No apartment buildings in the area.") : t("No buildings in the area."));
      setDrawPts([]);
    } catch { setDrawMsg(t("Too many buildings in the area - draw a smaller one.")); }
    finally { setDrawBusy(false); }
  };
  /** Picking: add a building to the project (and the plan), or take it out again. */
  const pick = (c: Candidate) => {
    const cur = useWizardStore.getState().project.renovationArea!;
    const list = cur.buildings ?? [];
    if (list.some((b) => b.id === c.id)) writeArea({ buildings: list.filter((b) => b.id !== c.id), included: cur.included.filter((x) => x !== c.id) });
    else writeArea({ buildings: [...list, c], included: [...cur.included, c.id] });
  };
  // Surroundings for the 3D view: neighbouring buildings and trees around the project's buildings.
  const surround = useSurroundings(useMemo(() => buildings.map((b) => ({ ring: b.outline }) as unknown as NewDevBuilding), [buildings]), [], seCityId(FRAMTIDEN_CITY));
  const b3d = useMemo<Area3DBuilding[]>(() => buildings.map((b) => ({
    id: b.id, outline: b.outline, heightM: engineByPlan.get(b.id)?.v.height_m ?? heightOf(b), roofPitchDeg: b.model?.roof_pitch_deg ?? null,
    color: colorOf(energyOf(b)), included: included.has(b.id),
    label: `${isPilot ? b.name : addressOf(b) ?? b.name}${energyOf(b) != null ? ` · ${fmt(energyOf(b)!)} kWh/m²·yr` : ""}
${included.has(b.id) ? t("In the plan - click to leave it out") : t("Left out - click to include")}`,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  })), [buildings, area.included, rows, isPilot, t]);
  const site3d = useMemo(() => (isPilot ? AREA.site.map((s) => ({ kind: s.kind, outline: s.outline, heightM: s.height_m })) : []), [isPilot]);

  // Map view: the project's buildings, else Gothenburg.
  const bounds = useMemo<LatLngBoundsExpression | null>(() => {
    const rings = [...buildings.map((b) => b.outline), ...(isPilot ? AREA.site.filter((s) => s.kind === "new_building").map((s) => s.outline) : [])];
    if (!rings.length) return null;
    const b = bboxOf(rings, 0);
    return [[b.south, b.west], [b.north, b.east]];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPilot]);
  const ll = (ring: [number, number][]) => ring.map(([lon, lat]) => [lat, lon] as LatLngTuple);
  const newBuildings = isPilot ? AREA.site.filter((s) => s.kind === "new_building") : [];
  const mine = new Set(buildings.map((b) => b.id));
  const picking = !isPilot && mode === "pick";
  const drawing = !isPilot && mode === "draw";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 12, flexWrap: "wrap" }}>
          <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 1 })}</div>
          <div style={{ marginLeft: "auto" }}><ProjectPicker kind="renovation" /></div>
        </div>
        <h1 className="ft-h1">{isPilot ? t("Jättesten: the area and its buildings") : t("The area and its buildings")}</h1>
        <p className="ft-lead">{isPilot
          ? t("The existing homes at Jättesten, from the area model and each building's energy declaration. Choose which buildings go into the renovation plan; the next steps work on these.")
          : t("Choose the buildings to renovate, anywhere in Gothenburg: click them on the map, find an address, or take a whole neighbourhood. Each building's energy declaration is joined in.")}</p>
      </header>

      {!isPilot && (
        <Card>
          <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "flex-start" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--muted)", width: 300 }}>
              {t("Project name")}
              <input value={project.projectName} onChange={(e) => setProject({ projectName: e.target.value })}
                placeholder={t("e.g. Biskopsgården renovation 2027")} style={inputStyle} />
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("Add buildings")}</span>
              <span style={{ display: "flex", gap: 6 }}>
                <Pill active={mode === "pick"} onClick={() => setMode("pick")}>{t("Click buildings")}</Pill>
                <Pill active={mode === "draw"} onClick={() => setMode("draw")}>{t("Draw an area")}</Pill>
                <Pill active={mode === "district"} onClick={() => setMode("district")}>{t("A whole neighbourhood")}</Pill>
                <Pill active={mode === "csv"} onClick={() => setMode("csv")}>{t("Upload a list (CSV)")}</Pill>
              </span>
            </div>
            {mode === "csv" ? <AddressCsv onAdd={(cs) => { setView("map"); return addMany(cs); }} /> : mode !== "district" ? <AddressSearch map={map} /> : <DistrictPicker onAdd={(cs, name) => {
              addMany(cs, name);
              if (!useWizardStore.getState().project.projectName.trim()) setProject({ projectName: t("{d} renovation", { d: name }) });
            }} />}
            {drawing && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("The area: {n} corners", { n: drawPts.length })}</span>
                <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <button className="ft-btn ft-btn-primary" style={{ padding: "6px 12px", fontSize: 13 }} disabled={drawPts.length < 3 || drawBusy} onClick={() => void takeArea()}>
                    {drawBusy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} {t("Take the buildings in this area")}</button>
                  <button className="ft-btn" style={{ padding: "6px 10px", fontSize: 13 }} disabled={!drawPts.length} onClick={() => setDrawPts([])}><X size={14} /> {t("Clear")}</button>
                </span>
                <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, color: "var(--ink-2)" }}>
                  <input type="checkbox" checked={flatsOnly} onChange={(e) => setFlatsOnly(e.target.checked)} />{t("Apartment buildings only")}
                </label>
              </div>
            )}
          </div>
          {drawing && (
            <p style={{ margin: "10px 0 0", fontSize: 12.5, color: drawMsg ? "var(--ink-2)" : "var(--muted)" }}>
              {drawMsg ?? t("Click on the map to place the area's corners, then take the buildings whose centre lies inside it.")}
            </p>
          )}
          {picking && (
            <p style={{ margin: "10px 0 0", fontSize: 12.5, color: "var(--muted)" }}>
              {zoom < PICK_ZOOM ? t("Zoom in to see the buildings, then click one to add it; click it again to take it out.")
                : tooMany ? t("Too many buildings in view - zoom in a little.")
                : t("Click a building to add it; click it again to take it out.")}
            </p>
          )}
        </Card>
      )}

      {error && <Notice tone="warn">{t("The buildings' data could not be loaded from the server ({e}).", { e: error })}</Notice>}

      {/* 3D view or map */}
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ height: 620, position: "relative" }}>
          <div style={{ position: "absolute", top: 12, right: 12, zIndex: 600, display: "flex", gap: 0, background: "#fff", border: "1px solid var(--line-strong)" }}>
            {(["3d", "map"] as const).map((v) => (
              <button key={v} onClick={() => setView(v)} style={{ border: 0, padding: "6px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer",
                background: view === v ? "var(--ink)" : "#fff", color: view === v ? "#fff" : "var(--ink-2)" }}>{v === "3d" ? t("3D") : t("Map")}</button>
            ))}
          </div>
          {view === "3d" ? (
            buildings.length ? <Area3D buildings={b3d} site={site3d} surroundings={surround.data} onToggle={toggle} focus={focus} onFocus={setFocus} height={620} />
              : <div style={{ height: "100%", display: "grid", placeItems: "center", color: "var(--muted)", fontSize: 14 }}>{t("No buildings yet - add them on the map.")}</div>
          ) : (
          <MapContainer {...(bounds ? { bounds, boundsOptions: { padding: [24, 24] as [number, number] } } : { center: GOTHENBURG, zoom: 13 })}
            zoomSnap={0.25} zoomDelta={0.5} style={{ height: "100%", width: "100%" }} scrollWheelZoom>
            <MapRef set={setMap} />
            <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19} opacity={0.45} />
            {picking && <ViewOutlines onLoad={(c, many) => { setCandidates(c); setTooMany(many); }} onZoom={setZoom} />}
            {drawing && <DrawClicks onPoint={(p) => setDrawPts((ps) => [...ps, p])} />}
            {drawing && drawPts.length > 0 && <>
              {drawPts.length >= 3
                ? <Polygon positions={ll(drawPts)} pathOptions={{ color: "#1f5c4b", weight: 2, dashArray: "6 4", fillColor: "#1f5c4b", fillOpacity: 0.08 }} />
                : <Polyline positions={ll(drawPts)} pathOptions={{ color: "#1f5c4b", weight: 2, dashArray: "6 4" }} />}
              {drawPts.map((p, i) => <CircleMarker key={i} center={[p[1], p[0]]} radius={4} pathOptions={{ color: "#1f5c4b", fillColor: "#fff", fillOpacity: 1, weight: 2 }} />)}
            </>}
            {isPilot && AREA.site.filter((s) => s.kind === "green").map((s, i) => (
              <Polygon key={`g${i}`} positions={ll(s.outline)} pathOptions={{ weight: 0, fillColor: SITE_STYLE.green!.fill, fillOpacity: 0.55 }} />
            ))}
            {isPilot && AREA.site.filter((s) => s.kind !== "green" && s.kind !== "new_building").map((s, i) => (
              <Polygon key={`s${i}`} positions={ll(s.outline)} pathOptions={{ color: SITE_STYLE[s.kind]!.line, weight: 1, fillColor: SITE_STYLE[s.kind]!.fill, fillOpacity: 0.9 }}>
                <Tooltip sticky>{s.name ?? t(SITE_STYLE[s.kind]!.label)}</Tooltip>
              </Polygon>
            ))}
            {newBuildings.map((s, i) => (
              <Polygon key={`n${i}`} positions={ll(s.outline)} pathOptions={{ color: NEW_COLOR, weight: 2, dashArray: "6 4", fillColor: NEW_COLOR, fillOpacity: 0.12 }}>
                <Tooltip sticky>{t("Planned new building")}{s.name ? ` (${s.name})` : ""}</Tooltip>
              </Polygon>
            ))}
            {/* buildings in view that are not in the project yet (picking) */}
            {picking && candidates.filter((c) => !mine.has(c.id)).map((c) => {
              const pb = poseidonAt(stock, c.centroid[0], c.centroid[1]);
              return (
                <Polygon key={`c${c.id}`} positions={ll(c.outline)} pathOptions={{ color: "#8a857a", weight: 1, fillColor: "#ffffff", fillOpacity: 0.5 }}
                  eventHandlers={{ click: () => pick(c) }}>
                  <Tooltip sticky>{c.name}{pb && <><br /><PoseidonLines b={pb} /></>}<br />{t("Click to add")}</Tooltip>
                </Polygon>
              );
            })}
            {/* Poseidon's buildings: on top of the clickable outlines but letting clicks through
                while picking (their details are then in the outline's own label). */}
            {stock?.buildings.map((b) => {
              const through = drawing || (picking && zoom >= PICK_ZOOM);
              return (
                <Polygon key={`p${b.key}${through ? "t" : ""}`} positions={ll(b.ring)} interactive={!through}
                  pathOptions={b.plot ? { color: POSEIDON_COLOR, weight: 1.6, dashArray: "5 4", fillColor: POSEIDON_COLOR, fillOpacity: 0.06 }
                    : { color: POSEIDON_COLOR, weight: through ? 2.2 : 1.6, fillColor: POSEIDON_COLOR, fillOpacity: through ? 0.4 : 0.5 }}>
                  {!through && <Tooltip sticky><PoseidonLines b={b} /></Tooltip>}
                </Polygon>
              );
            })}
            {buildings.map((b) => {
              const on = included.has(b.id), hot = focus === b.id;
              return (
                <Polygon key={b.id} positions={ll(b.outline)}
                  pathOptions={{ color: hot ? "#16211f" : on ? "#5b3a1a" : "#9a958a", weight: hot ? 3 : 1.2,
                    fillColor: on ? colorOf(energyOf(b)) : "#e9e6df", fillOpacity: on ? 0.92 : 0.7, dashArray: on ? undefined : "4 3" }}
                  eventHandlers={{ click: () => (picking ? pick(b as Candidate) : toggle(b.id)), mouseover: () => setFocus(b.id), mouseout: () => setFocus(null) }}>
                  <Tooltip sticky>
                    <b>{addressOf(b) ?? b.name}</b>{energyOf(b) != null ? ` · ${fmt(energyOf(b)!)} kWh/m²·yr` : ""}<br />
                    {picking ? t("Click to take it out of the project") : on ? t("In the plan - click to leave it out") : t("Left out - click to include")}
                  </Tooltip>
                </Polygon>
              );
            })}
          </MapContainer>
          )}
          {/* Loading: finding the drawn area's buildings, then their data (2026-12-07). */}
          {(drawBusy || (buildings.length > 0 && (m.rowsLoading || m.rowsFetching))) && (
            <div style={{ position: "absolute", inset: 0, zIndex: 700, display: "grid", placeItems: "center", background: "rgba(246,245,241,0.55)", pointerEvents: "none" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, background: "#fff", border: "1px solid var(--line-strong)", padding: "12px 18px", fontSize: 14, fontWeight: 600, color: "var(--ink)", boxShadow: "var(--shadow)" }}>
                <Loader2 size={20} className="animate-spin" color="var(--accent)" />
                {drawBusy ? t("Finding the buildings in the area…") : t("Loading the buildings' data…")}
              </div>
            </div>
          )}
          {view === "map" && (
            <div style={{ position: "absolute", left: 56, top: 12, zIndex: 500, background: "rgba(255,255,255,0.95)", border: "1px solid var(--line)",
              padding: "8px 12px", fontSize: 12, color: "var(--ink-2)", display: "flex", flexDirection: "column", gap: 4, maxWidth: 320 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 7, cursor: "pointer", fontWeight: 600 }}>
                <input type="checkbox" checked={showPoseidon} onChange={(e) => setShowPoseidon(e.target.checked)} />
                <span style={{ width: 16, height: 10, background: "rgba(0,80,90,0.45)", border: `1.5px solid ${POSEIDON_COLOR}` }} />
                {t("Poseidon's buildings")}
                {showPoseidon && !stock && <Loader2 size={12} className="animate-spin" />}
              </label>
              {showPoseidon && stock && (
                <span style={{ color: "var(--muted)", lineHeight: 1.4 }}>
                  {t("{n} of the {m} properties in Poseidon's property register 2025 ({b} buildings), from Lantmäteriet's property map.", {
                    n: stock.properties.length - stock.unplaced.length - stock.plotOnly.length, m: stock.properties.length, b: stock.buildings.filter((x) => !x.plot).length })}
                  {stock.plotOnly.length > 0 && <span style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                    <span style={{ width: 16, height: 10, flex: "none", border: `1.5px dashed ${POSEIDON_COLOR}` }} />
                    {t("{n} properties with no building registered yet (new, or land and parking).", { n: stock.plotOnly.length })}</span>}
                  {stock.unplaced.length > 0 && <span title={stock.unplaced.map((p) => `${p.designation} - ${p.address ?? ""}`).join("\n")} style={{ textDecoration: "underline dotted", cursor: "help" }}>
                    {" "}{t("{n} could not be placed.", { n: stock.unplaced.length })}</span>}
                </span>
              )}
            </div>
          )}
          {buildings.length > 0 && (
            <div style={{ position: "absolute", right: 12, bottom: 12, zIndex: 500, background: "rgba(255,255,255,0.95)", border: "1px solid var(--line)",
              padding: "10px 12px", fontSize: 12, color: "var(--ink-2)", display: "flex", flexDirection: "column", gap: 6, minWidth: 210 }}>
              <div style={{ fontWeight: 600 }}>{t("Energy use today, kWh/m²·yr")}</div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span>{fmt(e0)}</span>
                <span style={{ display: "flex", flex: 1, height: 10 }}>{RAMP.map((c) => <span key={c} style={{ flex: 1, background: c }} />)}</span>
                <span>{fmt(e1)}</span>
              </div>
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ width: 16, height: 10, background: "#e9e6df", border: "1px dashed #9a958a" }} />{t("Left out of the plan")}</span>
              {isPilot && <>
                <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 16, height: 10, background: "rgba(42,120,214,0.12)", border: `1.5px dashed ${NEW_COLOR}` }} />{t("Planned new building")}</span>
                <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 16, height: 10, background: "#d9d5cc", border: "1px solid #a9a398" }} />{t("School, preschool, centre")}</span>
              </>}
              {picking && (
                <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 16, height: 10, background: "#fff", border: "1px solid #8a857a" }} />{t("Not in the project - click to add")}</span>
              )}
            </div>
          )}
        </div>
      </Card>

      {buildings.length > 0 && (
        <p style={{ margin: "-6px 0 0", fontSize: 13, color: "var(--muted)" }}>
          {t("{n} of {m} buildings in the plan. Click a building to leave it out or take it back; each building's data is in the next step.", { n: included.size, m: buildings.length })}
          {view === "3d" && " " + t("Drag to turn the view, scroll to zoom.")}
        </p>
      )}

      {newBuildings.length > 0 && (
        <Notice tone="info">
          {t("The {n} planned new buildings are shown for context only. To test them - design options, energy, carbon and cost - open the new-development section.", { n: newBuildings.length })}{" "}
          <Link to="/" style={{ color: "var(--accent)", fontWeight: 600 }}>{t("Open the projects")}</Link>
        </Notice>
      )}

      {buildings.length > 0 && <BuildingTable m={m} />}

      {!isPilot && buildings.length === 0 && (
        <Notice tone="info">{t("No buildings yet. Zoom in on the map and click the buildings to renovate, or take a whole neighbourhood.")}</Notice>
      )}
    </div>
  );
}

/** A Poseidon building's label: its property (or properties) from the register. */
function PoseidonLines({ b }: { b: PoseidonBuilding }) {
  const t = useT();
  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 2 }}>
      {b.props.map((p) => (
        <span key={p.designation}>
          <b style={{ color: POSEIDON_COLOR }}>Poseidon · {p.designation}</b><br />
          {p.address && <>{p.address}<br /></>}
          {[p.apartments != null ? t("{n} apartments", { n: p.apartments }) : null,
            p.residential_m2 != null ? t("{a} m² homes", { a: fmt(p.residential_m2) }) : null,
            p.city_area].filter(Boolean).join(" · ")}
        </span>
      ))}
      {b.plot && <span style={{ color: "#6b6358", maxWidth: 260, whiteSpace: "normal" }}>{t("No building registered on this property yet - it may be under construction, or be land or parking.")}</span>}
      {!b.plot && b.props[0]?.buildings.length > 1 && <span style={{ color: "#6b6358" }}>{t("The property has {n} buildings.", { n: b.props[0]!.buildings.length })}</span>}
    </span>
  );
}

/** Find an address and fly the map there. */
function AddressSearch({ map }: { map: LeafletMap | null }) {
  const t = useT();
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const go = async () => {
    if (!q.trim() || !map) return;
    setBusy(true); setMsg(null);
    try {
      const m = (await api.matchAddresses([q.trim()], seCityId(FRAMTIDEN_CITY))).results[0];
      if (m?.lat != null && m.lon != null) map.flyTo([m.lat, m.lon], 17.5);
      else setMsg(t("Address not found in Gothenburg."));
    } catch { setMsg(t("Address not found in Gothenburg.")); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("Go to an address")}</span>
      <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void go(); }}
          placeholder={t("e.g. Jättestensgatan 5")} style={{ ...inputStyle, width: 240 }} />
        <button className="ft-btn" style={{ padding: "6px 12px" }} onClick={() => void go()} disabled={busy} aria-label={t("Go to an address")}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}</button>
      </span>
      {msg && <span style={{ fontSize: 12, color: "var(--warn)" }}>{msg}</span>}
    </div>
  );
}

/** Take the buildings of a whole neighbourhood (Gothenburg's primary areas): its apartment
 *  buildings (default), or every heated building - outbuildings always left out. */
function DistrictPicker({ onAdd }: { onAdd: (c: Candidate[], name: string) => void }) {
  const t = useT();
  const [list, setList] = useState<{ name: string; count: number }[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [flatsOnly, setFlatsOnly] = useState(true);
  useEffect(() => { api.listDistricts("se").then((r) => setList([...r.districts].sort((a, b) => a.name.localeCompare(b.name, "sv")))).catch(() => setList([])); }, []);
  const add = async () => {
    if (!name) return;
    setBusy(true); setMsg(null);
    try {
      const rows = (await api.buildingsByDistrict(name)).filter((r) => r.lat != null && r.lon != null
        && r.building_use !== "komplement" && r.fragment_of_certificate == null
        && (flatsOnly ? r.building_use === "bostad_flerfamilj" : (r.has_epc || (r.atemp ?? 0) > 0 || /bostad/.test(r.building_use ?? ""))));
      if (!rows.length) { setMsg(flatsOnly ? t("No apartment buildings found in {d}.", { d: name }) : t("No heated buildings found in {d}.", { d: name })); return; }
      const b = bboxOf([rows.map((r) => [r.lon, r.lat] as [number, number])], 0.0008);
      let all: Candidate[];
      try { all = await outlinesIn(b); }
      catch { setMsg(t("{d} is too large to take at once - click its buildings on the map instead.", { d: name })); return; }
      const cs = all.filter((c) => rows.some((r) => inside(r.lon, r.lat, c.outline)));
      onAdd(cs, name);
      setMsg(t("{n} buildings added from {d}.", { n: cs.length, d: name }));
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("Neighbourhood")}</span>
      <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <select value={name} onChange={(e) => setName(e.target.value)} style={{ ...inputStyle, width: 240 }}>
          <option value="">{list == null ? t("Loading…") : t("Choose a neighbourhood")}</option>
          {(list ?? []).map((d) => <option key={d.name} value={d.name}>{d.name} ({d.count})</option>)}
        </select>
        <button className="ft-btn ft-btn-primary" style={{ padding: "6px 12px", fontSize: 13 }} onClick={() => void add()} disabled={!name || busy}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : null} {t("Add its buildings")}</button>
      </span>
      <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, color: "var(--ink-2)" }}>
        <input type="checkbox" checked={flatsOnly} onChange={(e) => setFlatsOnly(e.target.checked)} />
        {t("Apartment buildings only")}
      </label>
      {msg && <span style={{ fontSize: 12, color: "var(--muted)" }}>{msg}</span>}
    </div>
  );
}
