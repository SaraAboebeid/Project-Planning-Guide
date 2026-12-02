/**
 * New Development · Step 1 — Site & Buildings.
 * Name the project, then draw each planned building on the map (its outline)
 * or drop a rectangular block of a given size, and give it a use and storeys.
 * The outline is all the energy model needs: walls, roof and windows follow
 * from it, exactly as for an existing building's footprint.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { MapContainer, TileLayer, Polygon, Polyline, CircleMarker, Tooltip, useMap, useMapEvents } from "react-leaflet";
import type { LatLngTuple } from "leaflet";
import "leaflet/dist/leaflet.css";
import { PenTool, Square, Trash2, X, Check, Building2, Upload, Loader2, Eraser, Undo2, Copy } from "lucide-react";
import { api, type DesignImport } from "../../api/client";
import { useWizardStore, type NewDevExisting } from "../../store/wizard";
import { countryCodeFromName, mapCenterFor, seCityId } from "../../config/countryNav";
import { USES } from "../../config/newDevelopment";
import { outlineGeometry, type NewDevBuilding } from "../../utils/newDevCalc";
import { setWizardCanNext, setWizardNextError } from "../../components/wizardNav";
import { useT } from "../../i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, inputStyle, fmt, newId, th, td, tdNum } from "./shared";

type Tool = "none" | "outline" | "block" | "import" | "remove";

/** Existing buildings are fetched only this close in - a whole district would be
 *  thousands of outlines (the backend refuses more than 2 500). */
const EXISTING_MIN_ZOOM = 16;

/** Reports the map view (on load and after every pan / zoom). */
function ViewWatcher({ onView }: { onView: (b: { north: number; south: number; east: number; west: number }, zoom: number) => void }) {
  const map = useMap();
  const report = () => {
    const b = map.getBounds();
    onView({ north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() }, map.getZoom());
  };
  useMapEvents({ moveend: report });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { report(); }, []);
  return null;
}

type ExistingRow = Awaited<ReturnType<typeof api.newDevExisting>>["buildings"][number];
const toDemolished = (e: ExistingRow): NewDevExisting => ({
  key: e.key, address: e.address, ring: e.ring, use: e.use_cat, year: e.year, floors: e.floors, heightM: e.height_m,
  footprintM2: e.footprint_m2, atempM2: e.atemp_m2, energyKwhM2: e.energy_kwh_m2, eclass: e.eclass,
});

/** Local metres (x east, y north) placed at a point, rotated `deg` clockwise. */
function placeLocal(lat: number, lon: number, pts: [number, number][], deg: number): [number, number][] {
  const mx = 111_320 * Math.cos((lat * Math.PI) / 180), my = 110_540;
  const a = (deg * Math.PI) / 180;
  return pts.map(([x, y]) => {
    const xr = x * Math.cos(a) + y * Math.sin(a), yr = -x * Math.sin(a) + y * Math.cos(a);
    return [lon + xr / mx, lat + yr / my];
  });
}

/** A width × depth rectangle centred on a point, rotated `deg` clockwise from north. */
function blockRing(lat: number, lon: number, widthM: number, depthM: number, deg: number): [number, number][] {
  return placeLocal(lat, lon, [[-widthM / 2, -depthM / 2], [widthM / 2, -depthM / 2], [widthM / 2, depthM / 2], [-widthM / 2, depthM / 2]], deg);
}

function MapClicks({ onClick }: { onClick: (lat: number, lon: number) => void }) {
  useMapEvents({ click: (e) => onClick(e.latlng.lat, e.latlng.lng) });
  return null;
}

/** Fly to an imported design once its position is known. */
function FitTo({ rings, token }: { rings: [number, number][][]; token: string }) {
  const map = useMap();
  useEffect(() => {
    const pts = rings.flat();
    if (!pts.length) return;
    map.fitBounds(pts.map(([lon, lat]) => [lat, lon] as LatLngTuple), { padding: [60, 60], maxZoom: 18 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  return null;
}

/** SWEREF 99 local zones, offered when a drawing's coordinates were not recognised. */
const SWEREF_LOCAL: [number, string][] = [
  [3007, "SWEREF 99 12 00 (Göteborg)"], [3008, "SWEREF 99 13 30 (Malmö)"], [3009, "SWEREF 99 15 00"],
  [3010, "SWEREF 99 16 30"], [3011, "SWEREF 99 18 00 (Stockholm)"], [3012, "SWEREF 99 14 15"],
  [3013, "SWEREF 99 15 45"], [3014, "SWEREF 99 17 15"], [3015, "SWEREF 99 18 45"],
  [3016, "SWEREF 99 20 15"], [3017, "SWEREF 99 21 45"], [3018, "SWEREF 99 23 15"],
];

interface ImportState {
  res: DesignImport;
  file: File;
  selected: Set<string>;
  crsChoice: string;               // "auto" | "local" | "EPSG:…"
  origin: { lat: number; lon: number } | null;   // where a by-hand placement goes
  rotation: number;                // extra clockwise rotation, degrees
}

export default function NewDevSite() {
  const t = useT();
  const project = useWizardStore((s) => s.project);
  const setProject = useWizardStore((s) => s.setProject);
  const [nd, update] = useNewDev();
  const center = mapCenterFor(countryCodeFromName(project.country), project.city);
  const [tool, setTool] = useState<Tool>("none");
  const [draft, setDraft] = useState<[number, number][]>([]);       // [lon, lat]
  const [block, setBlock] = useState({ width: 14, depth: 40, rotation: 0 });
  const [defaults, setDefaults] = useState({ floors: 5, floorHeightM: 3.0, use: "bostad_flerfamilj" });
  const [satellite, setSatellite] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const isSweden = project.country === "Sweden";

  /* ── Existing buildings: shown for context, and picked to demolish ── */
  const [existing, setExisting] = useState<ExistingRow[]>([]);
  const [existingNote, setExistingNote] = useState<string | null>(null);
  const viewSeq = useRef(0);
  const onView = (b: { north: number; south: number; east: number; west: number }, zoom: number) => {
    const seq = ++viewSeq.current;
    if (zoom < EXISTING_MIN_ZOOM) {
      setExisting([]);
      setExistingNote(t("Zoom in to see the existing buildings."));
      return;
    }
    api.newDevExisting(b, isSweden ? seCityId(project.city) : null)
      .then((r) => {
        if (seq !== viewSeq.current) return;          // a newer view has been asked for
        setExisting(r.buildings);
        setExistingNote(r.too_many ? t("Zoom in to see the existing buildings.") : null);
      })
      .catch(() => { if (seq === viewSeq.current) setExistingNote(t("Existing buildings could not be loaded.")); });
  };
  const demolished = nd.demolished ?? [];
  const demolishedKeys = useMemo(() => new Set(demolished.map((d) => d.key)), [demolished]);
  const toggleDemolish = (e: ExistingRow) =>
    update({ demolished: demolishedKeys.has(e.key) ? demolished.filter((d) => d.key !== e.key) : [...demolished, toDemolished(e)] });
  const keep = (key: string) => update({ demolished: demolished.filter((d) => d.key !== key) });

  /* ── Import from a drawing or model ── */
  const fileRef = useRef<HTMLInputElement>(null);
  const [imp, setImp] = useState<ImportState | null>(null);
  const [impBusy, setImpBusy] = useState(false);
  const [impError, setImpError] = useState<string | null>(null);
  const loadImport = async (file: File, crsChoice: string, prev?: ImportState | null) => {
    setImpBusy(true); setImpError(null);
    try {
      const res = await api.importDesign(file, file.name, crsChoice, center.lon);
      if (!res.outlines.length) throw new Error(res.warnings[0] ?? t("No building outlines were found in the file."));
      const ids = new Set(res.outlines.map((o) => o.id));
      // A drawing holds many closed shapes (rooms, plots, symbols): start with the
      // largest. A model or map file is the buildings themselves: take them all.
      const start = res.format === "dxf" ? [res.outlines[0]!.id] : [...ids];
      const kept = prev ? [...prev.selected].filter((id) => ids.has(id)) : [];
      setImp({ res, file, crsChoice, selected: new Set(kept.length ? kept : start),
               origin: prev?.origin ?? null, rotation: prev?.rotation ?? 0 });
      setTool("import");
      setDraft([]);
    } catch (e) {
      setImpError(e instanceof Error ? e.message : String(e));
    } finally {
      setImpBusy(false);
    }
  };
  const impMode: "geo" | "anchor" | "manual" | null = !imp ? null
    : imp.res.outlines.some((o) => o.lonlat) ? "geo" : imp.res.anchor ? "anchor" : "manual";
  const preview = useMemo(() => {
    if (!imp) return [];
    const sel = imp.res.outlines.filter((o) => imp.selected.has(o.id));
    if (impMode === "geo") return sel.filter((o) => o.lonlat).map((o) => ({ o, ring: o.lonlat! }));
    if (impMode === "anchor") {
      const a = imp.res.anchor!;
      const [ox, oy] = a.origin_offset_m;
      return sel.map((o) => ({ o, ring: placeLocal(a.lat, a.lon, o.local.map(([x, y]) => [x - ox, y - oy] as [number, number]), a.rotation_deg + imp.rotation) }));
    }
    if (!imp.origin) return [];
    return sel.map((o) => ({ o, ring: placeLocal(imp.origin!.lat, imp.origin!.lon, o.local, imp.rotation) }));
  }, [imp, impMode]);
  const confirmImport = () => {
    if (!imp || !preview.length) return;
    const added: NewDevBuilding[] = preview.map(({ o, ring }, i) => ({
      id: newId("bld"),
      name: imp.res.format === "dxf" ? t("Building {n}", { n: buildings.length + i + 1 }) : o.name,
      ring,
      floors: o.floors ?? defaults.floors,
      floorHeightM: o.floor_height_m ?? defaults.floorHeightM,
      use: defaults.use,
    }));
    setBuildings([...buildings, ...added]);
    setSelected(added[0]!.id);
    setImp(null);
    setTool("none");
  };

  const buildings = nd.buildings;
  const setBuildings = (bs: NewDevBuilding[]) => update({ buildings: bs, sim: nd.sim });   // results go stale via inputSig

  // Continue needs a name and at least one building.
  useEffect(() => {
    const missing = !project.projectName?.trim() ? t("Give the project a name to continue.")
      : !buildings.length ? t("Draw at least one building to continue.")
      : !isSweden ? t("New development is available for Swedish cities only for now.") : null;
    setWizardCanNext(!missing);
    setWizardNextError(missing);
    return () => { setWizardCanNext(true); setWizardNextError(null); };
  }, [project.projectName, buildings.length, isSweden, t]);

  const addBuilding = (ring: [number, number][]) => {
    const n = buildings.length + 1;
    const b: NewDevBuilding = { id: newId("bld"), name: t("Building {n}", { n }), ring, ...defaults };
    setBuildings([...buildings, b]);
    setSelected(b.id);
  };

  const onMapClick = (lat: number, lon: number) => {
    if (tool === "import") {
      if (imp && impMode === "manual") setImp({ ...imp, origin: { lat, lon } });
    } else if (tool === "block") {
      addBuilding(blockRing(lat, lon, block.width, block.depth, block.rotation));
    } else if (tool === "outline") {
      setDraft((d) => [...d, [lon, lat]]);
    }
  };
  const finishOutline = () => {
    if (draft.length >= 3) addBuilding(draft);
    setDraft([]);
    setTool("none");
  };

  /** Replace a removed building with a new one on exactly its outline (its use
   *  and storeys where the new-building options allow, else the defaults). */
  const buildOnOutline = (d: NewDevExisting) => {
    const use = USES.some((u) => u.value === d.use) ? d.use! : defaults.use;
    const b: NewDevBuilding = {
      id: newId("bld"), name: d.address ? t("New {address}", { address: d.address }) : t("Building {n}", { n: buildings.length + 1 }),
      ring: d.ring, floors: d.floors && d.floors > 0 ? d.floors : defaults.floors, floorHeightM: defaults.floorHeightM, use,
    };
    setBuildings([...buildings, b]);
    setSelected(b.id);
  };

  const patch = (id: string, p: Partial<NewDevBuilding>) => setBuildings(buildings.map((b) => (b.id === id ? { ...b, ...p } : b)));
  const remove = (id: string) => setBuildings(buildings.filter((b) => b.id !== id));

  const totals = useMemo(() => buildings.reduce((a, b) => {
    const g = outlineGeometry(b.ring);
    return { fp: a.fp + g.footprintM2, bta: a.bta + g.footprintM2 * b.floors };
  }, { fp: 0, bta: 0 }), [buildings]);

  const toolBtn = (key: Tool, icon: typeof PenTool, label: string) => {
    const Icon = icon;
    const active = tool === key;
    return (
      <button onClick={() => { setTool(active ? "none" : key); setDraft([]); }}
        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "6px 12px", borderRadius: 5, cursor: "pointer",
          background: active ? "#A78DC5" : "rgba(255,255,255,0.05)", color: active ? "#0b1220" : "rgba(255,255,255,0.8)",
          border: `1px solid ${active ? "#A78DC5" : "rgba(255,255,255,0.14)"}` }}>
        <Icon size={14} /> {t(label)}
      </button>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={1} title="Site & Buildings"
        intro="Name the project, mark any existing buildings the development removes, and add the planned buildings: trace an outline, drop a block of a set size, or upload a drawing. Give each one its use and number of storeys - that is all the energy and carbon models need to start." />

      {!isSweden && (
        <Notice tone="warn">{t("New development uses Swedish data (Boverket's climate database, BBR energy rules and Swedish weather files), so it is available for Swedish cities only for now.")}</Notice>
      )}

      <Card>
        <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12, color: "rgba(255,255,255,0.55)", maxWidth: 480 }}>
          {t("Project name")}
          <input value={project.projectName} onChange={(e) => setProject({ projectName: e.target.value })}
            placeholder={t("e.g. {name}", { name: t("Kvarter Norra, new housing") })} style={inputStyle} />
        </label>
      </Card>

      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 14px", flexWrap: "wrap", borderBottom: "1px solid rgba(255,255,255,0.07)" }}>
          {toolBtn("remove", Eraser, "Remove existing")}
          <span style={{ width: 1, alignSelf: "stretch", background: "rgba(255,255,255,0.1)", margin: "0 2px" }} />
          {toolBtn("outline", PenTool, "Draw outline")}
          {toolBtn("block", Square, "Place block")}
          <button onClick={() => fileRef.current?.click()} disabled={impBusy}
            title={t("A CAD drawing (DXF), a BIM model (IFC) or a GeoJSON map file")}
            style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "6px 12px", borderRadius: 5, cursor: impBusy ? "wait" : "pointer",
              background: tool === "import" ? "#A78DC5" : "rgba(255,255,255,0.05)", color: tool === "import" ? "#0b1220" : "rgba(255,255,255,0.8)",
              border: `1px solid ${tool === "import" ? "#A78DC5" : "rgba(255,255,255,0.14)"}` }}>
            {impBusy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {t("Upload drawing or BIM")}
          </button>
          <input ref={fileRef} type="file" accept=".dxf,.ifc,.geojson,.json" style={{ display: "none" }}
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void loadImport(f, "auto"); }} />
          {tool === "outline" && (
            <>
              <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
                {t("Click the corners on the map ({n} so far).", { n: draft.length })}
              </span>
              <button onClick={finishOutline} disabled={draft.length < 3}
                style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600, padding: "5px 10px", borderRadius: 5,
                  cursor: draft.length < 3 ? "not-allowed" : "pointer", opacity: draft.length < 3 ? 0.5 : 1,
                  background: "#2FB477", color: "#0b1220", border: 0 }}>
                <Check size={13} /> {t("Finish outline")}
              </button>
              <button onClick={() => setDraft((d) => d.slice(0, -1))} disabled={!draft.length}
                style={{ fontSize: 12, padding: "5px 10px", borderRadius: 5, background: "rgba(255,255,255,0.05)", color: "rgba(255,255,255,0.7)", border: "1px solid rgba(255,255,255,0.14)", cursor: "pointer" }}>
                {t("Undo point")}
              </button>
              <button onClick={() => { setDraft([]); setTool("none"); }}
                style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, padding: "5px 10px", borderRadius: 5, background: "transparent", color: "rgba(255,255,255,0.5)", border: 0, cursor: "pointer" }}>
                <X size={13} /> {t("Cancel")}
              </button>
            </>
          )}
          {tool === "remove" && (
            <span style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>
              {existingNote ?? t("Click existing buildings to remove them (red); click again to keep one. Then draw, place or upload what replaces them.")}
            </span>
          )}
          {tool === "block" && (
            <div style={{ display: "flex", alignItems: "flex-end", gap: 8 }}>
              <NumField label={t("Width")} value={block.width} step={1} min={4} suffix="m" width={78} onChange={(v) => setBlock({ ...block, width: v })} />
              <NumField label={t("Depth")} value={block.depth} step={1} min={4} suffix="m" width={78} onChange={(v) => setBlock({ ...block, depth: v })} />
              <NumField label={t("Rotation")} value={block.rotation} step={5} suffix="°" width={78} onChange={(v) => setBlock({ ...block, rotation: v })} />
              <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)", paddingBottom: 6 }}>{t("Click the map where the block's centre goes.")}</span>
            </div>
          )}
          <label style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "rgba(255,255,255,0.6)", cursor: "pointer" }}>
            <input type="checkbox" checked={satellite} onChange={(e) => setSatellite(e.target.checked)} /> {t("Aerial photo")}
          </label>
        </div>
        {impError && <div style={{ padding: "10px 14px" }}><Notice tone="error">{impError}</Notice></div>}
        {tool === "import" && imp && (
          <div style={{ padding: "12px 14px", borderBottom: "1px solid rgba(255,255,255,0.07)", display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 12, flexWrap: "wrap" }}>
              <div style={{ fontSize: 13, color: "#fff", fontWeight: 600 }}>
                {imp.res.file_name}
                <span style={{ fontWeight: 400, color: "rgba(255,255,255,0.5)" }}>
                  {" · "}{imp.res.format === "dxf" ? t("CAD drawing") : imp.res.format === "ifc" ? t("BIM model ({s})", { s: imp.res.schema ?? "IFC" }) : t("Map file")}
                </span>
              </div>
              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "rgba(255,255,255,0.5)", width: 230 }}>
                {t("Position on the map")}
                <select value={imp.crsChoice} disabled={impBusy}
                  onChange={(e) => void loadImport(imp.file, e.target.value, imp)} style={{ ...inputStyle, padding: "5px 7px" }}>
                  <option value="auto">{t("From the file (detect)")}</option>
                  <option value="local">{t("Place by hand")}</option>
                  <option value="EPSG:3006">SWEREF 99 TM</option>
                  {SWEREF_LOCAL.map(([code, label]) => <option key={code} value={`EPSG:${code}`}>{label}</option>)}
                </select>
              </label>
              {impMode !== "geo" && (
                <NumField label={t("Rotation")} value={imp.rotation} step={1} suffix="°" width={86}
                  onChange={(v) => setImp({ ...imp, rotation: v })} />
              )}
              <span style={{ fontSize: 12, color: impMode === "manual" && !imp.origin ? "#E8880C" : "rgba(255,255,255,0.55)", paddingBottom: 6, maxWidth: 420 }}>
                {impMode === "geo" ? t("Placed with the file's own coordinates ({c}).", { c: imp.res.crs_label ?? imp.res.crs ?? "" })
                  : impMode === "anchor" ? t("Placed at the model's site location; adjust the rotation if north is off.")
                  : imp.origin ? t("Click the map again to move it.") : t("The file has no map position - click the map where it goes.")}
              </span>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {imp.res.outlines.map((o) => {
                const on = imp.selected.has(o.id);
                return (
                  <label key={o.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "4px 9px", borderRadius: 5, cursor: "pointer",
                    background: on ? "rgba(47,180,119,0.12)" : "rgba(255,255,255,0.03)", border: `1px solid ${on ? "rgba(47,180,119,0.5)" : "rgba(255,255,255,0.1)"}`,
                    color: "rgba(255,255,255,0.8)" }}>
                    <input type="checkbox" checked={on} onChange={() => {
                      const s = new Set(imp.selected); if (on) s.delete(o.id); else s.add(o.id);
                      setImp({ ...imp, selected: s });
                    }} />
                    {o.name}{o.layer && o.layer !== o.name ? ` (${o.layer})` : ""} · {fmt(o.area_m2)} m²{o.floors ? ` · ${o.floors} ${t("fl.")}` : ""}
                  </label>
                );
              })}
            </div>

            {imp.res.format === "ifc" && (
              <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>
                {t("From the model: {f} storeys above ground, {h} m floor to floor{w}.", {
                  f: imp.res.floors ?? "—", h: imp.res.floor_height_m != null ? fmt(imp.res.floor_height_m, 2) : "—",
                  w: imp.res.wwr != null ? t(", glazing share {p} % (set it on the design options in Step 2)", { p: fmt(imp.res.wwr * 100) }) : "" })}
              </div>
            )}
            {imp.res.warnings.map((w, i) => <div key={i} style={{ fontSize: 12, color: "#E8880C" }}>⚠ {w}</div>)}

            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={confirmImport} disabled={!preview.length}
                style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "6px 14px", borderRadius: 5, border: 0,
                  background: "#2FB477", color: "#0b1220", cursor: preview.length ? "pointer" : "not-allowed", opacity: preview.length ? 1 : 0.5 }}>
                <Check size={14} /> {preview.length === 1 ? t("Add 1 building") : t("Add {n} buildings", { n: preview.length })}
              </button>
              <button onClick={() => { setImp(null); setTool("none"); }}
                style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, padding: "6px 10px", borderRadius: 5, background: "transparent", color: "rgba(255,255,255,0.55)", border: 0, cursor: "pointer" }}>
                <X size={13} /> {t("Cancel")}
              </button>
            </div>
          </div>
        )}
        <div style={{ height: 460, cursor: tool === "none" || (tool === "import" && impMode !== "manual") ? undefined : "crosshair" }}>
          <MapContainer center={[center.lat, center.lon] as LatLngTuple} zoom={17} style={{ height: "100%", width: "100%" }} scrollWheelZoom>
            {satellite ? (
              <TileLayer attribution="Esri, Maxar, Earthstar Geographics"
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}" maxZoom={19} />
            ) : (
              <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19} />
            )}
            <MapClicks onClick={onMapClick} />
            <ViewWatcher onView={onView} />
            {/* Existing buildings: grey for context; red = to be demolished.
                Clickable only with "Remove existing" on. */}
            {existing.filter((e) => !demolishedKeys.has(e.key)).map((e) => (
              <Polygon key={`ex-${e.key}`} positions={e.ring.map(([lon, lat]) => [lat, lon] as LatLngTuple)}
                pathOptions={{ color: tool === "remove" ? "#cbd5e1" : "#94a3b8", weight: tool === "remove" ? 1.5 : 1,
                  fillColor: "#94a3b8", fillOpacity: tool === "remove" ? 0.25 : 0.12 }}
                eventHandlers={{ click: () => { if (tool === "remove") toggleDemolish(e); } }}>
                {tool === "remove" && <Tooltip direction="top" opacity={0.9}>{e.address ?? t("Building")}{e.year ? ` · ${e.year}` : ""}</Tooltip>}
              </Polygon>
            ))}
            {demolished.map((d) => (
              <Polygon key={`dm-${d.key}`} positions={d.ring.map(([lon, lat]) => [lat, lon] as LatLngTuple)}
                pathOptions={{ color: "#E2483B", weight: 2, dashArray: "5 4", fillColor: "#E2483B", fillOpacity: 0.3 }}
                eventHandlers={{ click: () => { if (tool === "remove") keep(d.key); } }}>
                <Tooltip direction="top" opacity={0.9}>{t("To be demolished")}: {d.address ?? t("Building")}</Tooltip>
              </Polygon>
            ))}
            {buildings.map((b) => (
              <Polygon key={b.id} positions={b.ring.map(([lon, lat]) => [lat, lon] as LatLngTuple)}
                pathOptions={{ color: selected === b.id ? "#fff" : "#A78DC5", weight: selected === b.id ? 3 : 2, fillColor: "#A78DC5", fillOpacity: 0.45 }}
                eventHandlers={{ click: () => { if (tool === "none") setSelected(b.id); } }}>
                {/* On hover only: a permanent label covered small blocks entirely. */}
                <Tooltip direction="top" opacity={0.9}>{b.name} · {b.floors} {t("fl.")}</Tooltip>
              </Polygon>
            ))}
            {tool === "import" && preview.map(({ o, ring }) => (
              <Polygon key={`imp-${o.id}`} positions={ring.map(([lon, lat]) => [lat, lon] as LatLngTuple)}
                pathOptions={{ color: "#2FB477", weight: 2, dashArray: "6 4", fillColor: "#2FB477", fillOpacity: 0.25 }}>
                <Tooltip direction="top" opacity={0.9}>{o.name} · {fmt(o.area_m2)} m²</Tooltip>
              </Polygon>
            ))}
            {tool === "import" && imp && impMode !== "manual" && (
              <FitTo rings={preview.map((p) => p.ring)} token={`${imp.res.file_name}|${imp.crsChoice}`} />
            )}
            {draft.length > 0 && (
              <>
                <Polyline positions={draft.map(([lon, lat]) => [lat, lon] as LatLngTuple)} pathOptions={{ color: "#2FB477", weight: 2, dashArray: "5 5" }} />
                {draft.map(([lon, lat], i) => (
                  <CircleMarker key={i} center={[lat, lon]} radius={i === 0 ? 6 : 4}
                    pathOptions={{ color: "#2FB477", fillColor: "#2FB477", fillOpacity: 1 }}
                    eventHandlers={i === 0 && draft.length >= 3 ? { click: (e) => { e.originalEvent.stopPropagation(); finishOutline(); } } : undefined} />
                ))}
              </>
            )}
          </MapContainer>
        </div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 10, padding: "10px 14px", flexWrap: "wrap", borderTop: "1px solid rgba(255,255,255,0.07)" }}>
          <span style={{ fontSize: 12, color: "rgba(255,255,255,0.45)", paddingBottom: 6 }}>{t("New buildings start as:")}</span>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "rgba(255,255,255,0.5)", width: 190 }}>
            {t("Use")}
            <select value={defaults.use} onChange={(e) => setDefaults({ ...defaults, use: e.target.value })} style={{ ...inputStyle, padding: "5px 7px" }}>
              {USES.map((u) => <option key={u.value} value={u.value}>{t(u.label)}</option>)}
            </select>
          </label>
          <NumField label={t("Storeys")} value={defaults.floors} step={1} min={1} max={40} width={78} onChange={(v) => setDefaults({ ...defaults, floors: Math.round(v) })} />
          <NumField label={t("Floor-to-floor")} value={defaults.floorHeightM} step={0.1} min={2.4} max={6} suffix="m" width={96} onChange={(v) => setDefaults({ ...defaults, floorHeightM: v })} />
        </div>
      </Card>

      {demolished.length > 0 && (
        <Card>
          <SectionTitle right={
            <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
              {t("{n} to remove · {fp} m² footprint · {a} m² heated area", {
                n: demolished.length,
                fp: fmt(demolished.reduce((a, d) => a + (d.footprintM2 ?? 0), 0)),
                a: fmt(demolished.reduce((a, d) => a + (d.atempM2 ?? 0), 0)) })}
            </span>}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}><Eraser size={15} color="#E2483B" /> {t("Existing buildings to remove")}</span>
          </SectionTitle>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>
                <th style={th}>{t("Address")}</th><th style={th}>{t("Use")}</th><th style={th}>{t("Built")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Storeys")}</th><th style={{ ...th, textAlign: "right" }}>{t("Footprint (m²)")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Heated area (m²)")}</th><th style={{ ...th, textAlign: "right" }}>{t("Energy (kWh/m²·yr)")}</th>
                <th style={th} />
              </tr></thead>
              <tbody>
                {demolished.map((d) => {
                  // By coordinates, not object identity: a saved project reloads new arrays.
                  const outline = JSON.stringify(d.ring);
                  const replaced = buildings.some((b) => JSON.stringify(b.ring) === outline);
                  return (
                    <tr key={d.key}>
                      <td style={td}>{d.address ?? "—"}</td>
                      <td style={td}>{t(USES.find((u) => u.value === d.use)?.label ?? (d.use ?? "—"))}</td>
                      <td style={td}>{d.year ?? "—"}</td>
                      <td style={tdNum}>{d.floors ?? "—"}</td>
                      <td style={tdNum}>{fmt(d.footprintM2)}</td>
                      <td style={tdNum}>{fmt(d.atempM2)}</td>
                      <td style={tdNum}>{fmt(d.energyKwhM2)}{d.eclass ? ` (${d.eclass})` : ""}</td>
                      <td style={{ ...td, display: "flex", gap: 6, justifyContent: "flex-end" }}>
                        <button onClick={() => buildOnOutline(d)} disabled={replaced}
                          title={replaced ? t("A new building already stands on this outline") : t("Add a new building with exactly this outline")}
                          style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600, padding: "4px 9px", borderRadius: 5,
                            cursor: replaced ? "default" : "pointer", opacity: replaced ? 0.45 : 1,
                            background: "rgba(167,141,197,0.12)", color: "#c4b0dc", border: "1px solid rgba(167,141,197,0.4)" }}>
                          <Copy size={12} /> {replaced ? t("Replaced") : t("Build on the same outline")}
                        </button>
                        <button onClick={() => keep(d.key)} title={t("Keep this building (undo the removal)")}
                          style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, padding: "4px 8px", borderRadius: 5,
                            background: "transparent", color: "rgba(255,255,255,0.55)", border: "1px solid rgba(255,255,255,0.12)", cursor: "pointer" }}>
                          <Undo2 size={12} /> {t("Keep")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p style={{ fontSize: 12, color: "rgba(255,255,255,0.4)", margin: "8px 0 0" }}>
            {t("Replace them with Build on the same outline, or draw, place or upload new buildings anywhere on the site.")}
          </p>
        </Card>
      )}

      <Card>
        <SectionTitle right={buildings.length ? (
          <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
            {t("{n} buildings · {fp} m² footprint · {bta} m² gross floor area", { n: buildings.length, fp: fmt(totals.fp), bta: fmt(totals.bta) })}
          </span>) : undefined}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}><Building2 size={15} color="#A78DC5" /> {t("Planned buildings")}</span>
        </SectionTitle>
        {!buildings.length ? (
          <p style={{ fontSize: 13, color: "rgba(255,255,255,0.45)", margin: 0 }}>{t("No buildings yet - use Draw outline or Place block above.")}</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>
                <th style={th}>{t("Name")}</th><th style={th}>{t("Use")}</th><th style={th}>{t("Storeys")}</th>
                <th style={th}>{t("Floor-to-floor (m)")}</th><th style={{ ...th, textAlign: "right" }}>{t("Footprint (m²)")}</th>
                <th style={{ ...th, textAlign: "right" }}>{t("Gross floor area (m²)")}</th><th style={{ ...th, textAlign: "right" }}>{t("Height (m)")}</th><th style={th} />
              </tr></thead>
              <tbody>
                {buildings.map((b) => {
                  const g = outlineGeometry(b.ring);
                  return (
                    <tr key={b.id} onClick={() => setSelected(b.id)} style={{ background: selected === b.id ? "rgba(167,141,197,0.08)" : undefined }}>
                      <td style={td}><input value={b.name} onChange={(e) => patch(b.id, { name: e.target.value })} style={{ ...inputStyle, width: 150, padding: "4px 7px" }} /></td>
                      <td style={td}>
                        <select value={b.use} onChange={(e) => patch(b.id, { use: e.target.value })} style={{ ...inputStyle, width: 200, padding: "4px 7px" }}>
                          {USES.map((u) => <option key={u.value} value={u.value}>{t(u.label)}</option>)}
                        </select>
                      </td>
                      <td style={td}><input type="number" min={1} max={40} value={b.floors}
                        onChange={(e) => { const v = parseInt(e.target.value, 10); if (v > 0) patch(b.id, { floors: Math.min(40, v) }); }}
                        style={{ ...inputStyle, width: 64, padding: "4px 7px" }} /></td>
                      <td style={td}><input type="number" step={0.1} min={2.4} max={6} value={b.floorHeightM}
                        onChange={(e) => { const v = parseFloat(e.target.value); if (v > 0) patch(b.id, { floorHeightM: v }); }}
                        style={{ ...inputStyle, width: 70, padding: "4px 7px" }} /></td>
                      <td style={tdNum}>{fmt(g.footprintM2)}</td>
                      <td style={tdNum}>{fmt(g.footprintM2 * b.floors)}</td>
                      <td style={tdNum}>{fmt(b.floors * b.floorHeightM, 1)}</td>
                      <td style={td}>
                        <button onClick={(e) => { e.stopPropagation(); remove(b.id); }} title={t("Remove")}
                          style={{ background: "transparent", border: 0, color: "rgba(255,255,255,0.45)", cursor: "pointer" }}><Trash2 size={14} /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
