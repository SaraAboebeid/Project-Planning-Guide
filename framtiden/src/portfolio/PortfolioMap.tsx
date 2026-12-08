/* The portfolio map: every building, coloured by whatever the view is about (energy class, when
   the declaration runs out, ...). Can be maximised (Esc to go back). Optional choosing mode:
   "pick" = click buildings, "draw" = click points to outline an area; Done hands the outline back. */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CircleMarker, MapContainer, TileLayer, Polygon, Polyline, Tooltip, useMap, useMapEvents } from "react-leaflet";
import type { LatLngBoundsExpression, LatLngTuple } from "leaflet";
import { Check, Maximize2, Minimize2, Undo2, X } from "lucide-react";
import { useT } from "@planner/i18n";
import type { MapBuilding, Property } from "./portfolioData";

export const boundsOf = (rings: [number, number][][]): LatLngBoundsExpression | null => {
  let a = 90, b = 180, c = -90, d = -180;
  for (const r of rings) for (const [x, y] of r) { a = Math.min(a, y); b = Math.min(b, x); c = Math.max(c, y); d = Math.max(d, x); }
  return a <= c ? [[a, b], [c, d]] : null;
};

function FitTo({ bounds, focus, big }: { bounds: LatLngBoundsExpression | null; focus: LatLngBoundsExpression | null; big: boolean }) {
  const map = useMap();
  // the map's box changes size when maximised - let Leaflet re-measure it, keeping the same centre
  useEffect(() => { const c = map.getCenter(); const id = setTimeout(() => { map.invalidateSize(); map.setView(c); }, 50); return () => clearTimeout(id); }, [map, big]);
  useEffect(() => { if (bounds) map.fitBounds(bounds, { padding: [16, 16] }); }, [map, bounds]);
  useEffect(() => { if (focus) map.flyToBounds(focus, { padding: [60, 60], maxZoom: 17, duration: 0.6 }); }, [map, focus]);
  return null;
}

/** Is (lon, lat) inside a lon/lat ring? */
export function insideRing(x: number, y: number, ring: [number, number][]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[j];
    if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) c = !c;
  }
  return c;
}

function DrawClicks({ onAdd }: { onAdd: (p: [number, number]) => void }) {
  useMapEvents({ click: (e) => onAdd([e.latlng.lng, e.latlng.lat]) });
  return null;
}

export type ChooseMode = "pick" | "draw" | null;

export default function PortfolioMap({ buildings, focus, selected, onSelect, fill, dim, info, legend, mode = null, chosenCount, onDone }: {
  buildings: MapBuilding[];
  focus: LatLngBoundsExpression | null;
  selected: Property | null;
  onSelect: (p: Property) => void;
  fill: (b: MapBuilding) => string;
  dim: (b: MapBuilding) => boolean;
  /** The view's own line(s) in the tooltip. */
  info: (b: MapBuilding) => ReactNode;
  legend: { color: string; label: string }[];
  /** Choosing on the map: the mode, how many buildings are chosen, and Done (with the drawn outline, lon/lat; null = cancelled). */
  mode?: ChooseMode; chosenCount?: number; onDone?: (ring: [number, number][] | null) => void;
}) {
  const t = useT();
  const [big, setBig] = useState(false);
  const [pts, setPts] = useState<[number, number][]>([]);
  useEffect(() => { setPts([]); }, [mode]);
  useEffect(() => {
    if (!big) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setBig(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [big]);
  const bounds = useMemo(() => boundsOf(buildings.map((b) => b.ring)), [buildings]);

  return (
    <div className={`ft-card ft-pf-panel ft-pf-mapcard${big ? " ft-pf-mapbig" : ""}${mode === "draw" ? " ft-pf-drawing" : ""}`}>
      {mode && (
        <div className="ft-pf-drawbar">
          <span>{mode === "pick"
            ? t("Click buildings to add or remove them - {n} chosen", { n: chosenCount ?? 0 })
            : pts.length < 3 ? t("Click on the map to outline the area ({n} points, at least 3)", { n: pts.length }) : t("{n} points - click to add more, or press Done", { n: pts.length })}</span>
          {mode === "draw" && <button className="ft-btn" onClick={() => setPts((p) => p.slice(0, -1))} disabled={!pts.length}><Undo2 size={13} /> {t("Undo")}</button>}
          {mode === "draw" && <button className="ft-btn" onClick={() => onDone?.(null)}><X size={13} /> {t("Cancel")}</button>}
          <button className="ft-btn ft-btn-primary" onClick={() => onDone?.(mode === "draw" ? pts : null)} disabled={mode === "draw" && pts.length < 3}><Check size={13} /> {t("Done")}</button>
        </div>
      )}
      <button className="ft-btn ft-pf-maxbtn" onClick={() => setBig((b) => !b)} title={big ? t("Back to the page (Esc)") : t("Maximise the map")}>
        {big ? <Minimize2 size={14} /> : <Maximize2 size={14} />} {big ? t("Close") : t("Maximise")}
      </button>
      <div className="ft-pf-map">
        <MapContainer center={[57.71, 11.97] as LatLngTuple} zoom={12} preferCanvas zoomSnap={0.25} style={{ height: "100%", width: "100%" }} scrollWheelZoom>
          <FitTo bounds={bounds} focus={focus} big={big} />
          {mode === "draw" && <DrawClicks onAdd={(p) => setPts((x) => [...x, p])} />}
          <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19} opacity={0.4} />
          {buildings.map((b) => {
            const sel = selected === b.prop;
            const off = dim(b);
            const f = fill(b);
            return (
              <Polygon key={`${b.key}${sel ? "s" : ""}${off ? "d" : ""}${f}`} positions={b.ring.map(([x, y]) => [y, x] as LatLngTuple)}
                pathOptions={{
                  color: sel ? "#de0069" : f, weight: sel ? 2.5 : 1.5, dashArray: b.plot ? "4 3" : undefined,
                  fillColor: f, fillOpacity: off ? 0.08 : b.plot ? 0.1 : 0.85, opacity: off ? 0.25 : 1,
                }}
                eventHandlers={{ click: () => { if (mode !== "draw") onSelect(b.prop); } }}>
                <Tooltip sticky>
                  <div style={{ fontWeight: 600 }}>{b.prop.designation}</div>
                  <div>{b.decl?.addresses.slice(0, 3).join(", ") || b.prop.address}</div>
                  {info(b)}
                </Tooltip>
              </Polygon>
            );
          })}
          {mode === "draw" && pts.length > 0 && <>
            {pts.length >= 3
              ? <Polygon positions={pts.map(([x, y]) => [y, x] as LatLngTuple)} pathOptions={{ color: "#de0069", weight: 2, dashArray: "6 4", fillColor: "#de0069", fillOpacity: 0.08 }} interactive={false} />
              : <Polyline positions={pts.map(([x, y]) => [y, x] as LatLngTuple)} pathOptions={{ color: "#de0069", weight: 2, dashArray: "6 4" }} interactive={false} />}
            {pts.map(([x, y], i) => <CircleMarker key={i} center={[y, x]} radius={4} pathOptions={{ color: "#de0069", fillColor: "#fff", fillOpacity: 1, weight: 2 }} interactive={false} />)}
          </>}
        </MapContainer>
      </div>
      <div className="ft-pf-legend">
        {legend.map((l) => <span key={l.label}><i style={{ background: l.color }} />{l.label}</span>)}
      </div>
    </div>
  );
}
