/**
 * New Development · Step 1 — Site & Buildings.
 * Name the project, then draw each planned building on the map (its outline)
 * or drop a rectangular block of a given size, and give it a use and storeys.
 * The outline is all the energy model needs: walls, roof and windows follow
 * from it, exactly as for an existing building's footprint.
 */
import { useEffect, useMemo, useState } from "react";
import { MapContainer, TileLayer, Polygon, Polyline, CircleMarker, Tooltip, useMapEvents } from "react-leaflet";
import type { LatLngTuple } from "leaflet";
import "leaflet/dist/leaflet.css";
import { PenTool, Square, Trash2, X, Check, Building2 } from "lucide-react";
import { useWizardStore } from "../../store/wizard";
import { countryCodeFromName, mapCenterFor } from "../../config/countryNav";
import { USES } from "../../config/newDevelopment";
import { outlineGeometry, type NewDevBuilding } from "../../utils/newDevCalc";
import { setWizardCanNext, setWizardNextError } from "../../components/wizardNav";
import { useT } from "../../i18n";
import { useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, inputStyle, fmt, newId, th, td, tdNum } from "./shared";

type Tool = "none" | "outline" | "block";

/** A width × depth rectangle centred on a point, rotated `deg` clockwise from north. */
function blockRing(lat: number, lon: number, widthM: number, depthM: number, deg: number): [number, number][] {
  const mx = 111_320 * Math.cos((lat * Math.PI) / 180), my = 110_540;
  const a = (deg * Math.PI) / 180;
  const corners: [number, number][] = [[-widthM / 2, -depthM / 2], [widthM / 2, -depthM / 2], [widthM / 2, depthM / 2], [-widthM / 2, depthM / 2]];
  return corners.map(([x, y]) => {
    const xr = x * Math.cos(a) + y * Math.sin(a), yr = -x * Math.sin(a) + y * Math.cos(a);
    return [lon + xr / mx, lat + yr / my];
  });
}

function MapClicks({ onClick }: { onClick: (lat: number, lon: number) => void }) {
  useMapEvents({ click: (e) => onClick(e.latlng.lat, e.latlng.lng) });
  return null;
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
    if (tool === "block") {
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
        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "6px 12px", borderRadius: 8, cursor: "pointer",
          background: active ? "#A78DC5" : "rgba(255,255,255,0.05)", color: active ? "#0b1220" : "rgba(255,255,255,0.8)",
          border: `1px solid ${active ? "#A78DC5" : "rgba(255,255,255,0.14)"}` }}>
        <Icon size={14} /> {t(label)}
      </button>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={1} title="Site & Buildings"
        intro="Name the project and draw the planned buildings on the map: trace an outline, or drop a block of a set size. Give each one its use and number of storeys - that is all the energy and carbon models need to start." />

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
          {toolBtn("outline", PenTool, "Draw outline")}
          {toolBtn("block", Square, "Place block")}
          {tool === "outline" && (
            <>
              <span style={{ fontSize: 12, color: "rgba(255,255,255,0.5)" }}>
                {t("Click the corners on the map ({n} so far).", { n: draft.length })}
              </span>
              <button onClick={finishOutline} disabled={draft.length < 3}
                style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600, padding: "5px 10px", borderRadius: 8,
                  cursor: draft.length < 3 ? "not-allowed" : "pointer", opacity: draft.length < 3 ? 0.5 : 1,
                  background: "#2FB477", color: "#0b1220", border: 0 }}>
                <Check size={13} /> {t("Finish outline")}
              </button>
              <button onClick={() => setDraft((d) => d.slice(0, -1))} disabled={!draft.length}
                style={{ fontSize: 12, padding: "5px 10px", borderRadius: 8, background: "rgba(255,255,255,0.05)", color: "rgba(255,255,255,0.7)", border: "1px solid rgba(255,255,255,0.14)", cursor: "pointer" }}>
                {t("Undo point")}
              </button>
              <button onClick={() => { setDraft([]); setTool("none"); }}
                style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, padding: "5px 10px", borderRadius: 8, background: "transparent", color: "rgba(255,255,255,0.5)", border: 0, cursor: "pointer" }}>
                <X size={13} /> {t("Cancel")}
              </button>
            </>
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
        <div style={{ height: 460, cursor: tool === "none" ? undefined : "crosshair" }}>
          <MapContainer center={[center.lat, center.lon] as LatLngTuple} zoom={17} style={{ height: "100%", width: "100%" }} scrollWheelZoom>
            {satellite ? (
              <TileLayer attribution="Esri, Maxar, Earthstar Geographics"
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}" maxZoom={19} />
            ) : (
              <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19} />
            )}
            <MapClicks onClick={onMapClick} />
            {buildings.map((b) => (
              <Polygon key={b.id} positions={b.ring.map(([lon, lat]) => [lat, lon] as LatLngTuple)}
                pathOptions={{ color: selected === b.id ? "#fff" : "#A78DC5", weight: selected === b.id ? 3 : 2, fillColor: "#A78DC5", fillOpacity: 0.45 }}
                eventHandlers={{ click: () => { if (tool === "none") setSelected(b.id); } }}>
                {/* On hover only: a permanent label covered small blocks entirely. */}
                <Tooltip direction="top" opacity={0.9}>{b.name} · {b.floors} {t("fl.")}</Tooltip>
              </Polygon>
            ))}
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
