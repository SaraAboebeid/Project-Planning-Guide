/* The portfolio map: every building, coloured by whatever the view is about (energy class, when
   the declaration runs out, ...). Can be maximised (Esc to go back). */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { MapContainer, TileLayer, Polygon, Tooltip, useMap } from "react-leaflet";
import type { LatLngBoundsExpression, LatLngTuple } from "leaflet";
import { Maximize2, Minimize2 } from "lucide-react";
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

export default function PortfolioMap({ buildings, focus, selected, onSelect, fill, dim, info, legend }: {
  buildings: MapBuilding[];
  focus: LatLngBoundsExpression | null;
  selected: Property | null;
  onSelect: (p: Property) => void;
  fill: (b: MapBuilding) => string;
  dim: (b: MapBuilding) => boolean;
  /** The view's own line(s) in the tooltip. */
  info: (b: MapBuilding) => ReactNode;
  legend: { color: string; label: string }[];
}) {
  const t = useT();
  const [big, setBig] = useState(false);
  useEffect(() => {
    if (!big) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setBig(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [big]);
  const bounds = useMemo(() => boundsOf(buildings.map((b) => b.ring)), [buildings]);

  return (
    <div className={`ft-card ft-pf-panel ft-pf-mapcard${big ? " ft-pf-mapbig" : ""}`}>
      <button className="ft-btn ft-pf-maxbtn" onClick={() => setBig((b) => !b)} title={big ? t("Back to the page (Esc)") : t("Maximise the map")}>
        {big ? <Minimize2 size={14} /> : <Maximize2 size={14} />} {big ? t("Close") : t("Maximise")}
      </button>
      <div className="ft-pf-map">
        <MapContainer center={[57.71, 11.97] as LatLngTuple} zoom={12} preferCanvas zoomSnap={0.25} style={{ height: "100%", width: "100%" }} scrollWheelZoom>
          <FitTo bounds={bounds} focus={focus} big={big} />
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
                eventHandlers={{ click: () => onSelect(b.prop) }}>
                <Tooltip sticky>
                  <div style={{ fontWeight: 600 }}>{b.prop.designation}</div>
                  <div>{b.decl?.addresses.slice(0, 3).join(", ") || b.prop.address}</div>
                  {info(b)}
                </Tooltip>
              </Polygon>
            );
          })}
        </MapContainer>
      </div>
      <div className="ft-pf-legend">
        {legend.map((l) => <span key={l.label}><i style={{ background: l.color }} />{l.label}</span>)}
      </div>
    </div>
  );
}
