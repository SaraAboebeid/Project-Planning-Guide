/**
 * LocationMap — interactive address picker with Leaflet map.
 *
 * Modes:
 *  - Building scale  : single address input + autocomplete + marker on map
 *  - Neighborhood / Portfolio, "addresses" mode : multiple address inputs + markers
 *  - Neighborhood / Portfolio, "bbox" mode      :
 *      1. Pan/zoom freely to find your area
 *      2. Click "Draw Area" → click-drag on map to create rectangle
 *      3. Drag the 8 corner/edge handles to resize precisely
 *      4. "Redraw" to start over, map returns to normal pan/zoom
 */

import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  Tooltip,
  Rectangle,
  Polygon,
  CircleMarker,
  GeoJSON,
  useMap,
  useMapEvents,
} from "react-leaflet";
import L from "leaflet";
import type { LatLngTuple } from "leaflet";
import "leaflet/dist/leaflet.css";
import { MapPin, Search, Square, PenTool, X, Maximize2, Minimize2, MousePointerClick, Loader2 } from "lucide-react";
import { countryCodeFromName, mapCenterFor, seCityId } from "../config/countryNav";
import { useT } from "../i18n";
import { api } from "../api/client";

// ── Fix Leaflet default icon paths broken by Vite bundling ──────────────────
import markerIcon2x from "leaflet/dist/images/marker-icon-2x.png";
import markerIcon from "leaflet/dist/images/marker-icon.png";
import markerShadow from "leaflet/dist/images/marker-shadow.png";
import { withBase } from "../utils/basePath";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

// ── Municipality boundary (Gothenburg) — highlight + inside/outside test ─────
type Ring = [number, number][];                       // [lon, lat] pairs
interface BoundaryGeom { type: "Polygon" | "MultiPolygon"; coordinates: Ring[] | Ring[][]; }
interface BoundaryFeature { type: "Feature"; properties?: Record<string, unknown>; geometry: BoundaryGeom; }

function pointInRing(lat: number, lon: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0], yi = ring[i]![1];
    const xj = ring[j]![0], yj = ring[j]![1];
    const hit = (yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}
function pointInPoly(lat: number, lon: number, poly: Ring[]): boolean {
  if (!poly.length || !pointInRing(lat, lon, poly[0]!)) return false;
  for (let k = 1; k < poly.length; k++) if (pointInRing(lat, lon, poly[k]!)) return false; // in a hole
  return true;
}
/** Is (lat, lon) inside the boundary geometry (Polygon or MultiPolygon)? */
function pointInBoundary(lat: number, lon: number, geom: BoundaryGeom): boolean {
  if (geom.type === "Polygon") return pointInPoly(lat, lon, geom.coordinates as Ring[]);
  return (geom.coordinates as Ring[][]).some((poly) => pointInPoly(lat, lon, poly));
}

// ── Location modes (Building scale): the one clear choice a user makes ────────
type LocationMode = "addresses" | "area" | "bbox" | "polygon" | "pick";
const LOCATION_MODES: {
  key: LocationMode;
  label: string;
  icon: typeof MapPin;
  desc: string;
}[] = [
  { key: "addresses", label: "Address", icon: MapPin,
    desc: "Pin one or more specific buildings by address." },
  { key: "pick", label: "Pick buildings", icon: MousePointerClick,
    desc: "Click buildings on the map to add them one by one - they can be anywhere in the city." },
  { key: "bbox", label: "Draw box", icon: Square,
    desc: "Drag a rectangle on the map to grab everything inside it." },
  { key: "polygon", label: "Draw shape", icon: PenTool,
    desc: "Click points on the map to outline any shape around your area." },
];

// ── Types ────────────────────────────────────────────────────────────────────

interface NominatimResult {
  place_id: number;
  display_name: string;
  lat: string;
  lon: string;
  /** [south, north, west, east] as strings — Nominatim returns this for every
      result. For a street or a suburb it covers the whole feature, which is what
      "select every building on this street / in this area" is built on. */
  boundingbox?: string[];
  type?: string;
  class?: string;
  addresstype?: string;
}

interface GeoPoint {
  address: string;
  lat: number;
  lon: number;
  label: string;
  /** Further buildings at the same address: "Antenngatan 37" is two buildings
   *  (37A–B and 37C–F, each with its own energy certificate). */
  more?: { lat: number; lon: number; label: string }[];
}

/** Every building the address rows stand for, extra buildings included. */
const flatPoints = (pts: GeoPoint[]) =>
  pts.flatMap((p) => [{ lat: p.lat, lon: p.lon, label: p.label }, ...(p.more ?? [])]);

interface BboxCoords {
  north: number;
  south: number;
  east: number;
  west: number;
}

const MIN_BBOX_SPAN = 0.0004;

function normalizeBbox(box: BboxCoords): BboxCoords {
  let north = Math.max(box.north, box.south);
  let south = Math.min(box.north, box.south);
  let east = Math.max(box.east, box.west);
  let west = Math.min(box.east, box.west);

  if (north - south < MIN_BBOX_SPAN) {
    const mid = (north + south) / 2;
    north = mid + MIN_BBOX_SPAN / 2;
    south = mid - MIN_BBOX_SPAN / 2;
  }
  if (east - west < MIN_BBOX_SPAN) {
    const mid = (east + west) / 2;
    east = mid + MIN_BBOX_SPAN / 2;
    west = mid - MIN_BBOX_SPAN / 2;
  }

  return { north, south, east, west };
}

const _bboxCornerIcon = L.divIcon({
  className: "",
  html: '<div style="width:12px;height:12px;border-radius:9999px;background:var(--brand-deep);border:2px solid #fff;box-shadow:0 1px 6px rgba(15,23,42,0.35)"></div>',
  iconSize: [12, 12],
  iconAnchor: [6, 6],
});

const _bboxEdgeIcon = L.divIcon({
  className: "",
  html: '<div style="width:10px;height:10px;border-radius:9999px;background:#6A4B8D;border:2px solid #fff;box-shadow:0 1px 6px rgba(15,23,42,0.30)"></div>',
  iconSize: [10, 10],
  iconAnchor: [5, 5],
});

const _bboxCenterIcon = L.divIcon({
  className: "",
  html: '<div style="width:14px;height:14px;border-radius:9999px;background:#644587;border:2px solid #fff;box-shadow:0 1px 6px rgba(15,23,42,0.35)"></div>',
  iconSize: [14, 14],
  iconAnchor: [7, 7],
});

// ── Nominatim autocomplete hook ──────────────────────────────────────────────


function useNominatim(query: string, countryCode = "se") {
  const [results, setResults] = useState<NominatimResult[]>([]);
  const [loading, setLoading] = useState(false);
  // Distinguish "searched, nothing matched" from "the search call failed"
  // (Nominatim rate-limits at 1 req/s and returns 429/503) so the UI can say
  // which — silently swallowing the error is what made search look "broken".
  const [error, setError] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (query.trim().length < 3) {
      setResults([]);
      setError(false);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(async () => {
      setLoading(true);
      setError(false);
      try {
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
          query
        )}&countrycodes=${countryCode}&format=json&limit=5&addressdetails=1`;
        const res = await fetch(url, {
          headers: { "Accept-Language": "en" },
        });
        if (!res.ok) throw new Error(`Nominatim ${res.status}`);
        const data = await res.json();
        setResults(data as NominatimResult[]);
      } catch {
        setResults([]);
        setError(true);
      } finally {
        setLoading(false);
      }
    }, 500);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [query, countryCode]);

  return { results, loading, error };
}

// ── Map: auto-fit to markers / bbox ──────────────────────────────────────────

function MapFitBounds({
  points,
  bbox,
}: {
  points: GeoPoint[];
  bbox: BboxCoords | null;
}) {
  const map = useMap();
  // Move the view only when the points or box actually CHANGE. `points` is a new
  // array on every render, so keying the effect on it re-centred the map after
  // every click - while drawing a shape, each click snapped back to zoom 15.
  const key = bbox
    ? `b:${bbox.south},${bbox.west},${bbox.north},${bbox.east}`
    : `p:${points.map((p) => `${p.lat},${p.lon}`).join("|")}`;
  useEffect(() => {
    if (bbox) {
      map.fitBounds(
        [
          [bbox.south, bbox.west],
          [bbox.north, bbox.east],
        ],
        { padding: [20, 20] }
      );
    } else if (points.length === 1 && points[0]) {
      map.setView([points[0].lat, points[0].lon], 15);
    } else if (points.length > 1) {
      const bounds = L.latLngBounds(
        points.map((p) => [p.lat, p.lon] as LatLngTuple)
      );
      map.fitBounds(bounds, { padding: [40, 40] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, map]);
  return null;
}

/** Frame these points once (on mount) - for a selection restored from the project. */
function FitOnce({ points }: { points: LatLngTuple[] }) {
  const map = useMap();
  useEffect(() => {
    const go = () => {
      if (points.length === 1) map.setView(points[0]!, 17);
      else map.fitBounds(L.latLngBounds(points), { padding: [40, 40], maxZoom: 17 });
    };
    // Step 1 reveals the map card with an animation; wait for a real size.
    const t = window.setTimeout(() => { map.invalidateSize(); go(); }, 350);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

// Fit the view to the municipality boundary (once it loads, before any address
// is picked) so the highlighted area is visible on first render.
// It waits until the map has a real size: Step 1 reveals the map card with an
// animation, and fitting into a still-0px box zoomed all the way in to street
// level instead of showing the whole municipality.
function FitToBoundary({ boundary }: { boundary: BoundaryFeature }) {
  const map = useMap();
  useEffect(() => {
    let bounds: L.LatLngBounds;
    try { bounds = L.geoJSON(boundary as never).getBounds(); } catch { return; }
    if (!bounds.isValid()) return;
    const el = map.getContainer();
    let done = false;
    const fit = () => {
      if (done || el.clientWidth < 50 || el.clientHeight < 50) return;
      done = true;
      map.invalidateSize();
      map.fitBounds(bounds, { padding: [16, 16] });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [boundary, map]);
  return null;
}

// Leaflet measures its container once; tell it to re-measure after the map is
// maximized or restored, otherwise tiles only fill the old 256px box.
function MapResizeOnToggle({ trigger }: { trigger: boolean }) {
  const map = useMap();
  useEffect(() => {
    const t = setTimeout(() => map.invalidateSize(), 60);
    return () => clearTimeout(t);
  }, [trigger, map]);
  return null;
}

// ── Map: click-and-drag bounding box drawing ────────────────────────────────

function BboxDragHandler({
  onDraw,
}: {
  onDraw: (preview: BboxCoords | null, done: boolean) => void;
}) {
  const map = useMap();
  const drawing = useRef(false);
  const startLatLng = useRef<L.LatLng | null>(null);

  useMapEvents({
    mousedown(e) {
      drawing.current = true;
      startLatLng.current = e.latlng;
      map.dragging.disable();
      map.getContainer().style.cursor = "crosshair";
      onDraw(null, false);
    },
    mousemove(e) {
      if (!drawing.current || !startLatLng.current) return;
      const s = startLatLng.current;
      const c = e.latlng;
      onDraw(
        {
          north: Math.max(s.lat, c.lat),
          south: Math.min(s.lat, c.lat),
          east: Math.max(s.lng, c.lng),
          west: Math.min(s.lng, c.lng),
        },
        false
      );
    },
    mouseup(e) {
      if (!drawing.current || !startLatLng.current) return;
      drawing.current = false;
      map.dragging.enable();
      map.getContainer().style.cursor = "";
      const s = startLatLng.current;
      const c = e.latlng;
      // Ignore trivial drags (just a click with no movement)
      if (Math.abs(s.lat - c.lat) < 0.0001 && Math.abs(s.lng - c.lng) < 0.0001) {
        onDraw(null, true);
        return;
      }
      onDraw(
        {
          north: Math.max(s.lat, c.lat),
          south: Math.min(s.lat, c.lat),
          east: Math.max(s.lng, c.lng),
          west: Math.min(s.lng, c.lng),
        },
        true
      );
      startLatLng.current = null;
    },
  });
  return null;
}

function BboxEditHandles({
  bbox,
  onPreview,
  onCommit,
}: {
  bbox: BboxCoords;
  onPreview: (bbox: BboxCoords) => void;
  onCommit: (bbox: BboxCoords) => void;
}) {
  const centerLat = (bbox.north + bbox.south) / 2;
  const centerLng = (bbox.east + bbox.west) / 2;

  const handles: Array<{
    key: string;
    lat: number;
    lng: number;
    icon: L.DivIcon;
    move: (lat: number, lng: number) => BboxCoords;
  }> = [
    { key: "nw", lat: bbox.north, lng: bbox.west, icon: _bboxCornerIcon, move: (lat, lng) => ({ ...bbox, north: lat, west: lng }) },
    { key: "n", lat: bbox.north, lng: centerLng, icon: _bboxEdgeIcon, move: (lat) => ({ ...bbox, north: lat }) },
    { key: "ne", lat: bbox.north, lng: bbox.east, icon: _bboxCornerIcon, move: (lat, lng) => ({ ...bbox, north: lat, east: lng }) },
    { key: "e", lat: centerLat, lng: bbox.east, icon: _bboxEdgeIcon, move: (_lat, lng) => ({ ...bbox, east: lng }) },
    { key: "se", lat: bbox.south, lng: bbox.east, icon: _bboxCornerIcon, move: (lat, lng) => ({ ...bbox, south: lat, east: lng }) },
    { key: "s", lat: bbox.south, lng: centerLng, icon: _bboxEdgeIcon, move: (lat) => ({ ...bbox, south: lat }) },
    { key: "sw", lat: bbox.south, lng: bbox.west, icon: _bboxCornerIcon, move: (lat, lng) => ({ ...bbox, south: lat, west: lng }) },
    { key: "w", lat: centerLat, lng: bbox.west, icon: _bboxEdgeIcon, move: (_lat, lng) => ({ ...bbox, west: lng }) },
  ];

  const previewHandlers = (move: (lat: number, lng: number) => BboxCoords) => ({
    drag: (e: L.LeafletEvent) => {
      const marker = e.target as L.Marker;
      onPreview(normalizeBbox(move(marker.getLatLng().lat, marker.getLatLng().lng)));
    },
    dragend: (e: L.LeafletEvent) => {
      const marker = e.target as L.Marker;
      onCommit(normalizeBbox(move(marker.getLatLng().lat, marker.getLatLng().lng)));
    },
  });

  return (
    <>
      {handles.map((h) => (
        <Marker
          key={h.key}
          position={[h.lat, h.lng]}
          icon={h.icon}
          draggable
          eventHandlers={previewHandlers(h.move)}
        />
      ))}
      <Marker
        position={[centerLat, centerLng]}
        icon={_bboxCenterIcon}
        draggable
        eventHandlers={{
          drag: (e: L.LeafletEvent) => {
            const marker = e.target as L.Marker;
            const { lat, lng } = marker.getLatLng();
            const halfH = (bbox.north - bbox.south) / 2;
            const halfW = (bbox.east - bbox.west) / 2;
            onPreview({ north: lat + halfH, south: lat - halfH, east: lng + halfW, west: lng - halfW });
          },
          dragend: (e: L.LeafletEvent) => {
            const marker = e.target as L.Marker;
            const { lat, lng } = marker.getLatLng();
            const halfH = (bbox.north - bbox.south) / 2;
            const halfW = (bbox.east - bbox.west) / 2;
            onCommit({ north: lat + halfH, south: lat - halfH, east: lng + halfW, west: lng - halfW });
          },
        }}
      />
    </>
  );
}

// ── Pick mode: each map click adds the building under the cursor ────────────
function PickClickHandler({ onPick }: { onPick: (lat: number, lng: number) => void }) {
  useMapEvents({ click(e) { onPick(e.latlng.lat, e.latlng.lng); } });
  return null;
}

/** A click further than this from the nearest building's centre is treated as
 *  "not on a building" rather than silently picking a neighbour. Generous enough
 *  for the far end of a long slab block (the lookup measures to the centre). */
const PICK_MAX_DIST_M = 60;

// ── Polygon (any-shape) draw handler: click to add each vertex ──────────────
function PolygonClickHandler({
  onAddVertex,
}: {
  onAddVertex: (lat: number, lng: number) => void;
}) {
  const map = useMap();
  useEffect(() => {
    map.getContainer().style.cursor = "crosshair";
    return () => { map.getContainer().style.cursor = ""; };
  }, [map]);
  useMapEvents({
    click(e) { onAddVertex(e.latlng.lat, e.latlng.lng); },
  });
  return null;
}

// ── Address input with dropdown autocomplete ─────────────────────────────────

function AddressInput({
  value,
  onChange,
  onGeocode,
  onSelectResult,
  placeholder,
  countryCode = "se",
}: {
  value: string;
  onChange: (v: string) => void;
  /** `typed`: what the user wrote before choosing the hit ("antenngatan 37"). */
  onGeocode: (lat: number, lon: number, label: string, typed: string) => void;
  /** Receives the whole Nominatim hit (incl. boundingbox) — used by area mode. */
  onSelectResult?: (r: NominatimResult) => void;
  placeholder?: string;
  countryCode?: string;
}) {
  const t = useT();
  const [query, setQuery] = useState(value);
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const { results, loading, error } = useNominatim(query, countryCode);
  const containerRef = useRef<HTMLDivElement>(null);
  const trimmed = query.trim();

  // Sync external value changes (e.g. when parent resets)
  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    function handleOutsideClick(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  function handleSelect(r: NominatimResult) {
    const typed = query;
    setQuery(r.display_name);
    onChange(r.display_name);
    onGeocode(parseFloat(r.lat), parseFloat(r.lon), r.display_name, typed);
    onSelectResult?.(r);
    setOpen(false);
  }

  // A message row shows under the input for every non-result state, so the
  // search never just silently does nothing (which read as "broken").
  const showPanel = open && trimmed.length >= 3;
  const hasResults = results.length > 0;

  return (
    <div ref={containerRef} className="relative flex-1">
      <div className="relative">
        <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onChange(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            // Enter picks the top hit — so the search feels like a search box,
            // not only a hover-and-click dropdown.
            if (e.key === "Enter" && hasResults) {
              e.preventDefault();
              handleSelect(results[0]!);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
          placeholder={placeholder ?? t("Type an address in Sweden…")}
          autoComplete="off"
          className="w-full rounded-lg border border-white/15 bg-white/5 text-white placeholder:text-white/40 pl-9 pr-9 py-2 text-sm focus:ring-2 focus:ring-teal focus:border-teal"
        />
        {loading ? (
          <span className="absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 border-gray-300 border-t-teal animate-spin pointer-events-none" />
        ) : query ? (
          <button
            type="button"
            onMouseDown={(e) => { e.preventDefault(); setQuery(""); onChange(""); setOpen(false); }}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            title={t("Clear")}
          >
            <X size={15} />
          </button>
        ) : null}
      </div>

      {showPanel && (hasResults || error || (!loading && trimmed.length >= 3)) && (
        // theme-preserve: drawn as authored (white, dark text) in both themes -
        // bright mode's app-wide inversion was turning it black.
        <div
          className="theme-preserve absolute z-[10000] w-full mt-1 rounded-lg text-sm overflow-hidden"
          style={{
            backgroundColor: "#fff",
            border: "1px solid #e5e7eb",
            boxShadow: "0 12px 32px rgba(15,23,42,0.18)",
          }}
        >
          {hasResults ? (
            <ul className="max-h-56 overflow-auto">
              {results.map((r, i) => (
                <li
                  key={r.place_id}
                  onMouseDown={() => handleSelect(r)}
                  onMouseEnter={() => setHovered(i)}
                  onMouseLeave={() => setHovered(null)}
                  className="flex items-start gap-2 px-3 py-2 cursor-pointer leading-snug"
                  style={{
                    color: hovered === i ? "#111827" : "#374151",
                    background: hovered === i ? "rgba(var(--brand-rgb),0.08)" : "transparent",
                    borderBottom: i < results.length - 1 ? "1px solid #f1f5f9" : "none",
                  }}
                >
                  <MapPin size={14} className="mt-0.5 flex-shrink-0" style={{ color: "var(--brand-deep)" }} />
                  <span>{r.display_name}</span>
                </li>
              ))}
            </ul>
          ) : error ? (
            <div className="px-3 py-2.5 text-xs" style={{ color: "#b45309", background: "#fffbeb" }}>
              {t("Search is temporarily unavailable (rate-limited). Wait a moment and try again.")}
            </div>
          ) : loading ? null : (
            <div className="px-3 py-2.5 text-xs" style={{ color: "#6b7280" }}>
              {t("No matches for “{q}”. Try a street or area name, or add the city.", { q: trimmed })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

interface LocationMapProps {
  scale: string | null;
  /** Country name as stored in project.country (e.g. "Sweden"/"United Kingdom") - determines
   * which country's addresses Nominatim searches and where the map centers by default. */
  country?: string | null;
  /** City name as stored in project.city (e.g. "Gothenburg"/"London") - narrows the default
   * map center further than country alone; falls back to the country's overview center. */
  city?: string | null;
  /** Selected Gothenburg district (primärområde) to highlight on the map. */
  selectedDistrict?: string | null;
  onAddressChange: (addressString: string) => void;
  onPointsChange?: (points: { lat: number; lon: number; label: string }[]) => void;
  onBboxChange?: (bbox: { north: number; south: number; east: number; west: number } | null) => void;
  /** Fires when a free-form polygon is drawn/cleared. `polygon` is "lon,lat;…"
   *  and `bbox` is the polygon's bounding box (so downstream stays bbox-driven). */
  onPolygonChange?: (
    polygon: string | null,
    bbox: { north: number; south: number; east: number; west: number } | null,
  ) => void;
  onBuildingListCsvUpload?: (file: File | null) => void;
  buildingListCsvMessage?: string | null;
  /** The selection already made (from the project), so coming back to Step 1
   *  shows it instead of an empty map - and never clears it on mount. */
  initialSelection?: {
    mode?: LocationMode;
    points?: { lat: number; lon: number; label: string }[];
    bbox?: BboxCoords | null;
    polygon?: string | null;
  };
  /** Fires when the user switches mode, so it can be stored with the project. */
  onModeChange?: (mode: LocationMode) => void;
  /** Fires when the selected location's validity changes (e.g. an address falls
   *  outside the Gothenburg municipality). `valid=false` should block Continue. */
  onLocationValidityChange?: (valid: boolean, message: string | null) => void;
}

export default function LocationMap({
  scale,
  country,
  city,
  selectedDistrict,
  onAddressChange,
  onPointsChange,
  onBboxChange,
  onPolygonChange,
  onBuildingListCsvUpload,
  buildingListCsvMessage,
  onLocationValidityChange,
  initialSelection,
  onModeChange,
}: LocationMapProps) {
  // ── Restore what was selected before (coming back to Step 1 from a later step) ──
  // Everything below starts from the project's stored selection. Read once, on
  // mount; afterwards the map's own state is the source of truth.
  const [init] = useState(() => {
    const s = initialSelection ?? {};
    const polyVertsInit: LatLngTuple[] = (s.polygon ?? "").split(";").map((pair) => {
      const [lon, lat] = pair.split(",").map(Number);
      return [lat, lon] as LatLngTuple;
    }).filter((v) => Number.isFinite(v[0]) && Number.isFinite(v[1]));
    const pts: GeoPoint[] = (s.points ?? []).map((p) => ({ address: p.label ?? "", lat: p.lat, lon: p.lon, label: p.label ?? "" }));
    const mode: LocationMode = s.mode
      ?? (polyVertsInit.length >= 3 ? "polygon" : s.bbox ? "bbox" : "addresses");
    return { mode, pts, bbox: s.bbox ?? null, polyVerts: polyVertsInit };
  });
  const t = useT();
  const isBuilding = scale === "Building";
  const countryCode = countryCodeFromName(country);
  const mapCenter = mapCenterFor(countryCode, city);
  // Boundary highlight + address validation apply where the app knows the
  // covered area: Gothenburg (SE) and the built Belgian cities (Brussels' focus
  // districts, the whole Liège municipality).
  const isGothenburg = countryCode === "se" && (city ?? "").toLowerCase().includes("gothenburg");
  // Every city with generated building data gets its covered area outlined:
  // Gothenburg's municipality, the footprint hull of other built Swedish cities,
  // and the built UK / Belgian districts. Cities with no data have no outline.
  const seId = seCityId(city);
  const coverageUrl = isGothenburg
    ? "/api/se/gothenburg-boundary"
    : countryCode === "se" && seId !== "gothenburg"
      ? `/api/se/coverage?city_id=${encodeURIComponent(seId)}`
      : (countryCode === "be" || countryCode === "gb") && city
        ? `/api/${countryCode === "be" ? "be" : "uk"}/coverage?city=${encodeURIComponent(city)}`
        : null;
  const coverageName = isGothenburg
    ? t("the Gothenburg municipality")
    : city === "Liège" ? t("the Liège municipality") : t("the {city} area with building data", { city: city ?? "" });
  const [boundary, setBoundary] = useState<BoundaryFeature | null>(null);
  const [districtBoundary, setDistrictBoundary] = useState<BoundaryFeature | null>(null);

  // Points to frame once on mount when a pick list or a shape is restored.
  const [restoredFit] = useState<LatLngTuple[]>(() =>
    init.mode === "pick" ? init.pts.map((p) => [p.lat, p.lon] as LatLngTuple)
      : init.mode === "polygon" && init.polyVerts.length >= 3 ? init.polyVerts : []);
  const [locationMode, setLocationModeState] = useState<LocationMode>(init.mode);
  const setLocationMode = (m: LocationMode) => { setLocationModeState(m); onModeChange?.(m); };
  // Pick mode: buildings clicked on the map (snapped to each building's centre).
  const [picked, setPicked] = useState<GeoPoint[]>(init.mode === "pick" ? init.pts : []);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickMsg, setPickMsg] = useState<string | null>(null);
  // CSV formatting rules start hidden: uploading is one option among several, and
  // the rules only matter to someone actually preparing a file.
  const [csvHelpOpen, setCsvHelpOpen] = useState(false);
  // Street/area search: the label of the feature whose bounds are selected.
  const [areaLabel, setAreaLabel] = useState<string | null>(null);
  const restoreAddr = init.mode === "addresses" && init.pts.length > 0;
  const [addressInputs, setAddressInputs] = useState<string[]>(restoreAddr ? init.pts.map((p) => p.label) : [""]);
  const [geoPoints, setGeoPoints] = useState<(GeoPoint | null)[]>(restoreAddr ? init.pts : [null]);

  const restoreBox = (init.mode === "bbox" || init.mode === "area") && !!init.bbox;
  const [bbox, setBbox] = useState<BboxCoords | null>(restoreBox ? init.bbox : null);
  const [bboxPreview, setBboxPreview] = useState<BboxCoords | null>(null);
  const [bboxDone, setBboxDone] = useState(restoreBox);
  const [bboxRedrawMode, setBboxRedrawMode] = useState(false);

  // Free-form polygon vertices ([lat, lng] for Leaflet); done = closed & applied
  const restorePoly = init.mode === "polygon" && init.polyVerts.length >= 3;
  const [polyVerts, setPolyVerts] = useState<LatLngTuple[]>(restorePoly ? init.polyVerts : []);
  const [polyDone, setPolyDone] = useState(restorePoly);

  // Maximized map: fills the screen so an area is easier to find and draw.
  const [mapMaximized, setMapMaximized] = useState(false);
  // The Step 1 cards keep a CSS transform from their fade-in, which would trap a
  // position:fixed overlay inside the card. So the map renders into its own node
  // that is moved to <body> when maximized and back to its slot after — moving
  // the node (not re-rendering) keeps the Leaflet map, its view and any drawing.
  const [mapHost] = useState(() => document.createElement("div"));
  const mapSlotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = mapMaximized ? document.body : mapSlotRef.current;
    if (target && mapHost.parentNode !== target) target.appendChild(mapHost);
    // In <body> it sits outside #root, so it takes #root's bright-mode inversion
    // itself (index.css .ppg-map-portal); fixed full-screen so that filter's
    // containing block is the viewport.
    mapHost.className = mapMaximized ? "ppg-map-portal" : "";
    mapHost.style.cssText = mapMaximized ? "position:fixed;inset:0;z-index:2000" : "";
  }, [mapMaximized, mapHost]);
  useEffect(() => () => mapHost.remove(), [mapHost]);
  useEffect(() => {
    if (!mapMaximized) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMapMaximized(false); };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prevOverflow; };
  }, [mapMaximized]);

  function resetBbox(redraw: boolean) {
    setBbox(null);
    setBboxPreview(null);
    setBboxDone(false);
    setBboxRedrawMode(redraw);
    onBboxChange?.(null);
    onAddressChange("");
  }

  function switchLocationMode(next: LocationMode) {
    if (next === locationMode) return;
    setLocationMode(next);

    // Keep whichever mode the user chose as the only active location source.
    if (next === "bbox") {
      setAreaLabel(null);
      setPolyVerts([]);
      setPolyDone(false);
      onPolygonChange?.(null, null);
      setBbox(null);
      setBboxPreview(null);
      setBboxDone(false);
      setBboxRedrawMode(false);
      onBboxChange?.(null);
      onAddressChange("");
      onPointsChange?.([]);
    }

    if (next === "polygon") {
      setAreaLabel(null);
      setBbox(null);
      setBboxPreview(null);
      setBboxDone(false);
      setBboxRedrawMode(false);
      onBboxChange?.(null);
      onAddressChange("");
      onPointsChange?.([]);
    }

    // Pick and Address each own a list of buildings; switching shows (and
    // selects) that mode's list, and drops any drawn area.
    if (next === "pick" || next === "addresses") {
      setAreaLabel(null);
      setBbox(null);
      setBboxPreview(null);
      setBboxDone(false);
      setBboxRedrawMode(false);
      setPolyVerts([]);
      setPolyDone(false);
      onBboxChange?.(null);
      onPolygonChange?.(null, null);
      setPickMsg(null);
      const pts = next === "pick" ? picked : geoPoints.filter((p): p is GeoPoint => p !== null && !!p.lat);
      onPointsChange?.(next === "pick" ? pts.map((p) => ({ lat: p.lat, lon: p.lon, label: p.label })) : flatPoints(pts));
      onAddressChange(next === "pick" ? picked.map((p) => p.label).join("; ") : addressInputs.filter(Boolean).join("; "));
    }
  }

  // ── Pick handlers ──────────────────────────────────────────────────────────
  function publishPicked(next: GeoPoint[]) {
    setPicked(next);
    onPointsChange?.(next.map((p) => ({ lat: p.lat, lon: p.lon, label: p.label })));
    onAddressChange(next.map((p) => p.label).join("; "));
  }
  async function pickAt(lat: number, lon: number) {
    if (pickBusy) return;
    setPickBusy(true);
    setPickMsg(null);
    try {
      const b = await api.lookupBuilding(lat, lon, country);
      if (!b || typeof b.lat !== "number" || (b.dist_m ?? 0) > PICK_MAX_DIST_M) {
        setPickMsg(t("No building there - click directly on a building."));
        return;
      }
      const key = (p: { lat: number; lon: number }) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
      // Clicking a building that is already picked (or its dot) removes it - a toggle.
      if (picked.some((p) => key(p) === key(b))) {
        publishPicked(picked.filter((p) => key(p) !== key(b)));
        setPickMsg(t("{name} removed.", { name: b.address ?? t("This building") }));
        return;
      }
      const label = b.address ?? t("Building at {lat}, {lon}", { lat: b.lat.toFixed(5), lon: b.lon.toFixed(5) });
      publishPicked([...picked, { address: label, lat: b.lat, lon: b.lon, label }]);
    } catch {
      setPickMsg(t("No building there - click directly on a building."));
    } finally {
      setPickBusy(false);
    }
  }

  // Reset when the scale CHANGES. Not on mount: this effect used to run when Step 1
  // remounted (coming back from a later step) and reported an empty selection
  // upwards, which wiped the drawn area and the loaded buildings.
  // (Compared with the previous value, not a "first run" flag: React's
  // development mode runs effects twice on mount.)
  const prevScale = useRef(scale);
  useEffect(() => {
    if (prevScale.current === scale) return;
    prevScale.current = scale;
    setLocationMode("addresses");
    setAddressInputs([""]);
    setGeoPoints([null]);
    setBbox(null);
    setBboxPreview(null);
    setBboxDone(false);
    setBboxRedrawMode(false);
    setPolyVerts([]);
    setPolyDone(false);
    setAreaLabel(null);
    setPicked([]);
    setPickMsg(null);
    onAddressChange("");
    onBboxChange?.(null);
    onPolygonChange?.(null, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale]);

  // Fetch the covered-area boundary once (for the map highlight + the
  // "inside the area?" check). Other cities: no boundary, no restriction.
  useEffect(() => {
    setBoundary(null);   // drop the previous city's outline straight away
    if (!coverageUrl) return;
    let alive = true;
    fetch(coverageUrl)
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => { if (alive && b?.geometry) setBoundary(b as BoundaryFeature); })
      .catch(() => { /* boundary optional — no restriction if it fails */ });
    return () => { alive = false; };
  }, [coverageUrl]);

  // Fetch the selected district polygon (primärområde) for visual confirmation.
  useEffect(() => {
    const name = (selectedDistrict ?? "").trim();
    if (!isGothenburg || !name) { setDistrictBoundary(null); return; }
    let alive = true;
    fetch(`/api/se/district-boundary?name=${encodeURIComponent(name)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d?.geometry) setDistrictBoundary(d as BoundaryFeature); })
      .catch(() => { if (alive) setDistrictBoundary(null); });
    return () => { alive = false; };
  }, [isGothenburg, selectedDistrict]);

  // Re-check that the selection is inside the municipality — covering ALL modes:
  // typed addresses, a drawn/searched bbox, and a drawn polygon. Report validity
  // up so Continue can gate. (Addresses are tested per-point; a bbox by its centre;
  // a polygon by its centroid.)
  useEffect(() => {
    if (!coverageUrl || !boundary) { onLocationValidityChange?.(true, null); return; }
    const geom = boundary.geometry;
    const addrPts = locationMode === "pick" ? picked
      : geoPoints.filter((p): p is GeoPoint => !!p && typeof p.lat === "number");
    const tests: { lat: number; lon: number; kind: "address" | "area" }[] =
      addrPts.map((p) => ({ lat: p.lat, lon: p.lon, kind: "address" as const }));
    if (bbox) tests.push({ lat: (bbox.north + bbox.south) / 2, lon: (bbox.east + bbox.west) / 2, kind: "area" });
    if (polyDone && polyVerts.length >= 3) {
      tests.push({
        lat: polyVerts.reduce((s, v) => s + v[0], 0) / polyVerts.length,
        lon: polyVerts.reduce((s, v) => s + v[1], 0) / polyVerts.length,
        kind: "area",
      });
    }
    if (tests.length === 0) { onLocationValidityChange?.(true, null); return; }
    const outside = tests.filter((t) => !pointInBoundary(t.lat, t.lon, geom));
    if (outside.length > 0) {
      const anyArea = outside.some((o) => o.kind === "area");
      const msg = anyArea
        ? t("The selected area is outside {area}.", { area: coverageName })
        : addrPts.length > 1
          ? t("{n} of {total} addresses are outside {area}.", { n: outside.length, total: addrPts.length, area: coverageName })
          : t("This address is outside {area}.", { area: coverageName });
      onLocationValidityChange?.(false, msg);
    } else {
      onLocationValidityChange?.(true, null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geoPoints, picked, locationMode, bbox, polyVerts, polyDone, boundary, coverageUrl, coverageName]);

  /* Street / area search → select every building inside the feature's bounds.
     Nominatim returns a boundingbox for each hit: for "Jättestensgatan" that is
     the whole street, for a suburb the whole suburb. Feeding it through the same
     bbox path the draw tools use means Step 2 loads every building inside it,
     instead of a single pin. */
  function selectAreaFromResult(r: NominatimResult) {
    const bb = r.boundingbox;
    if (!bb || bb.length < 4) return;
    const south = parseFloat(bb[0]!), north = parseFloat(bb[1]!);
    const west  = parseFloat(bb[2]!), east  = parseFloat(bb[3]!);
    if (![south, north, west, east].every(Number.isFinite)) return;

    // A house-number hit collapses to a point; pad it to a small block so the
    // selection is still an area rather than one building.
    const MIN_SPAN = 0.0008; // ~90 m
    const latPad = Math.max(0, (MIN_SPAN - (north - south)) / 2);
    const lonPad = Math.max(0, (MIN_SPAN - (east - west)) / 2);
    const box: BboxCoords = {
      north: north + latPad, south: south - latPad,
      east:  east  + lonPad, west:  west  - lonPad,
    };

    setBbox(box);
    setBboxPreview(null);
    setBboxDone(true);
    setBboxRedrawMode(false);
    setAreaLabel(r.display_name.split(",").slice(0, 2).join(",").trim());
    onBboxChange?.(box);
    onPolygonChange?.(null, null);
  }

  // ── Polygon handlers ───────────────────────────────────────────────────────
  function addPolyVertex(lat: number, lng: number) {
    if (polyDone) return;
    setPolyVerts((prev) => [...prev, [lat, lng] as LatLngTuple]);
  }
  function clearPolygon() {
    setPolyVerts([]);
    setPolyDone(false);
    onPolygonChange?.(null, null);
    onBboxChange?.(null);
    onAddressChange("");
    onPointsChange?.([]);
  }
  function finishPolygon() {
    if (polyVerts.length < 3) return;
    setPolyDone(true);
    const lats = polyVerts.map((v) => v[0]);
    const lngs = polyVerts.map((v) => v[1]);
    const box = {
      north: Math.max(...lats), south: Math.min(...lats),
      east: Math.max(...lngs), west: Math.min(...lngs),
    };
    // Encode as "lon,lat;lon,lat;…" for the backend point-in-polygon filter.
    const encoded = polyVerts.map((v) => `${v[1].toFixed(6)},${v[0].toFixed(6)}`).join(";");
    onAddressChange(`SHAPE: ${polyVerts.length} points`);
    onPointsChange?.([]);
    onPolygonChange?.(encoded, box);
  }

  // ── Address handlers ─────────────────────────────────────────────────────

  function setGeoPoint(index: number, point: GeoPoint) {
    setGeoPoints((prev) => {
      const next = [...prev];
      next[index] = point;
      onPointsChange?.(flatPoints(next.filter((p): p is GeoPoint => p !== null && !!p.lat)));
      return next;
    });
  }

  function updateGeoPoint(index: number, lat: number, lon: number, label: string, typed = "") {
    const point: GeoPoint = { address: addressInputs[index] ?? "", lat, lon, label };
    setGeoPoint(index, point);
    if (countryCode !== "se") return;
    // The map search only gives one point, so Step 2 would take the one building
    // nearest to it. Ask our own building data what the address stands for:
    // a bare number the user wrote ("antenngatan 37") takes every building at that
    // number; a chosen entrance ("37F, Antenngatan, …" → "Antenngatan 37F") its own.
    const parts = label.split(",").map((s) => s.trim());
    const chosen = parts.length > 1 && /^\d+\s*[A-Za-zÅÄÖåäö]?$/.test(parts[0]!) ? `${parts[1]} ${parts[0]}` : parts[0] ?? "";
    const want = /\d\s*$/.test(typed.split(",")[0] ?? "") ? typed : chosen;
    if (!want) return;
    api.matchAddresses([want], seId).then((m) => {
      const hit = m.results[0];
      if (!hit || hit.lat == null || hit.lon == null) return;
      setGeoPoint(index, {
        ...point,
        lat: hit.lat, lon: hit.lon,
        more: (hit.more ?? []).map((x) => ({ lat: x.lat, lon: x.lon, label: x.address })),
      });
    }).catch(() => { /* keep the map-search point */ });
  }

  function removeAddress(index: number) {
    const nextInputs = addressInputs.filter((_, j) => j !== index);
    const nextPoints = geoPoints.filter((_, j) => j !== index);
    const updatedInputs = nextInputs.length ? nextInputs : [""];
    const updatedPoints = nextPoints.length ? nextPoints : [null];
    setAddressInputs(updatedInputs);
    setGeoPoints(updatedPoints);
    onAddressChange(updatedInputs.filter(Boolean).join("; "));
    const valid = updatedPoints.filter((p): p is GeoPoint => p !== null && !!p.lat);
    onPointsChange?.(flatPoints(valid));
  }

  // ── Bbox drag handler ────────────────────────────────────────────────────

  function handleBboxDraw(preview: BboxCoords | null, done: boolean) {
    setBboxPreview(preview);
    if (done) {
      setBboxDone(true);
      if (preview) {
        const next = normalizeBbox(preview);
        setBbox(next);
        setBboxRedrawMode(false);
        onAddressChange(
          `BBOX: N${next.north.toFixed(4)} S${next.south.toFixed(4)} E${next.east.toFixed(4)} W${next.west.toFixed(4)}`
        );
        // Notify parent with the raw bbox so it can query ALL buildings inside it;
        // clear any single-building points so the two modes don't conflict.
        onBboxChange?.(next);
        onPointsChange?.([]);
      } else {
        // trivial drag — keep existing box
      }
    } else {
      setBboxDone(false);
    }
  }

  function commitBboxEdit(next: BboxCoords) {
    const box = normalizeBbox(next);
    setBbox(box);
    setBboxPreview(null);
    setBboxDone(true);
    setBboxRedrawMode(false);
    onAddressChange(`BBOX: N${box.north.toFixed(4)} S${box.south.toFixed(4)} E${box.east.toFixed(4)} W${box.west.toFixed(4)}`);
    onBboxChange?.(box);
    onPointsChange?.([]);
  }

  // ── Derived ───────────────────────────────────────────────────────────────

  const validPoints = geoPoints.filter((p): p is GeoPoint => p !== null && !!p.lat);
  // Show preview while dragging, finalized box after
  const displayBbox = bboxDone ? bbox : bboxPreview;
  const bboxBounds: [[number, number], [number, number]] | null = displayBbox
    ? [
        [displayBbox.south, displayBbox.west],
        [displayBbox.north, displayBbox.east],
      ]
    : null;

  // Default map center: the project's own country/city (falls back to a
  // Sweden overview if neither is set - see mapCenterFor).
  const defaultCenter: LatLngTuple = [mapCenter.lat, mapCenter.lon];

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-3 mt-2">
      {/* Mode picker — one clear choice: search by address, search a whole
          street/area, or draw a box / any shape. A segmented control (not four
          loose buttons) + a one-line description of the active mode. */}
      {isBuilding && (
        <div className="space-y-2">
          <div>
            <div className="inline-flex flex-wrap gap-1 p-1 rounded-xl bg-gray-100 border border-gray-200">
              {LOCATION_MODES.map((m) => {
                const active = locationMode === m.key;
                const Icon = m.icon;
                return (
                  <button
                    key={m.key}
                    onClick={() => switchLocationMode(m.key)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition ${
                      active
                        ? "bg-white text-navy shadow-sm border border-gray-200"
                        : "text-gray-500 hover:text-gray-800 border border-transparent"
                    }`}
                  >
                    <Icon size={15} className={active ? "text-purple-600" : ""} />
                    {t(m.label)}
                  </button>
                );
              })}
            </div>
            <p className="text-xs text-gray-500 mt-1.5">
              {t(LOCATION_MODES.find((m) => m.key === locationMode)?.desc ?? "")}
            </p>
          </div>

          <div className="rounded-xl border border-white/10 bg-[#0b1118] p-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="text-[12px] font-semibold uppercase tracking-wide text-white/70">{t("Building list CSV")}</div>
              <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={() => setCsvHelpOpen((v) => !v)}
                className="text-[12px] text-white/45 hover:text-white/80 underline underline-offset-2"
              >
                {csvHelpOpen ? t("Hide format") : t("File format")}
              </button>
              <label className="flex items-center gap-2 rounded-lg border border-[#8B6EAD]/50 bg-[#8B6EAD]/10 px-2.5 py-1.5 text-[12px] font-semibold text-[#CCBEDD] hover:bg-[#8B6EAD]/20 cursor-pointer">
                <span>{t("Upload CSV")}</span>
                <input
                  type="file"
                  accept=".csv,.txt,text/csv,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    onBuildingListCsvUpload?.(file);
                    e.target.value = "";
                  }}
                />
              </label>
              </div>
            </div>
            {/* Uploading is one option among several, so its formatting rules do
                not need to occupy the panel permanently - they are one click away
                for whoever is actually preparing a file. */}
            {csvHelpOpen && (
              <>
                <p className="mt-2 text-[12px] text-white/50">
                  {t("One row per building, first row = column names (English or Swedish). Each row needs an")} <span className="font-mono text-emerald-300">Address</span> {t("(street address or property designation, e.g. JÄRNBROTT 155:1) or")} <span className="font-mono text-emerald-300">Lat</span>+<span className="font-mono text-emerald-300">Lon</span>. {t("Optional:")} <span className="font-mono text-emerald-300">City</span>, <span className="font-mono text-emerald-300">Postcode</span>, <span className="font-mono text-emerald-300">Name</span> {t("(your own label — shown only in the Step 1 list; leave it out if you like)")}.
                </p>
                <div className="mt-2 text-[11.5px] text-white/60 rounded-md border border-white/10 bg-[#0d1117] p-2.5 leading-relaxed">
                  <div className="flex items-center gap-2"><b className="text-white/75">{t("Example:")}</b>
                    <a href={withBase("/examples/building_list_example.csv")} download className="ml-auto text-[#CCBEDD] underline underline-offset-2">{t("Download example CSV")}</a></div>
                  {/* A string, not JSX text: JSX folds the line breaks into spaces. */}
                  <div className="mt-1 font-mono text-[11px] text-emerald-300/90 whitespace-pre overflow-x-auto">{"Address,City\nTunnlandsgatan 13,Göteborg\nAdventsvägen 29,Göteborg\nMandolingatan 20,Göteborg\nJÄRNBROTT 155:1,Göteborg"}</div>
                  <ul className="mt-2 list-disc pl-4 space-y-0.5">
                    <li>{t("Excel: File → Save as → CSV. Semicolons (;) with decimal commas, as Swedish Excel saves, or commas (,) with decimal points — both work. Å, ä and ö are read correctly whichever way Excel saves the file.")}</li>
                    <li>{t("Swedish addresses are first matched against the planner's own building data (instant); only the rest are looked up on the map, about one per second.")}</li>
                    <li>{t("Optional Lat and Lon columns (WGS84, e.g. 57.65735 and 11.91671) skip the address lookup. Up to 500 buildings per file.")}</li>
                    <li>{t("Several entrances of one building (e.g. Mandolingatan 80 and 84) become one building.")}</li>
                  </ul>
                </div>
              </>
            )}
            {buildingListCsvMessage && (
              <p className="mt-2 text-[12px] text-violet-300">{buildingListCsvMessage}</p>
            )}
          </div>
        </div>
      )}

      {/* Street / area search — one search box that selects a whole feature */}
      {isBuilding && locationMode === "area" && (
        <div className="space-y-2">
          <AddressInput
            value=""
            onChange={() => {}}
            onGeocode={() => {}}
            onSelectResult={selectAreaFromResult}
            countryCode={countryCode}
            placeholder={t("Search a street or area, e.g. Jättestensgatan or Lindholmen…")}
          />
          {areaLabel ? (
            <div className="rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white/70 flex items-center gap-3 flex-wrap">
              <span>
                ✓ <strong>{areaLabel}</strong> — {t("every building inside its bounds is selected.")}
              </span>
              <button
                onClick={() => {
                  setAreaLabel(null); setBbox(null); setBboxDone(false); onBboxChange?.(null);
                }}
                className="ml-auto px-2.5 py-1 rounded-md border border-white/15 text-white/70 text-xs font-medium hover:border-white/30"
              >
                {t("Clear")}
              </button>
            </div>
          ) : (
            <p className="text-xs text-white/50">
              {t("Picks the whole street or area, not a single building. Fine-tune afterwards by unticking buildings in Step 2.")}
            </p>
          )}
        </div>
      )}

      {/* Address inputs — the default for every scale; at Building(s) they hide
          when the user switches to a draw mode. */}
      {scale !== "Neighborhood" && scale !== "Portfolio" && (!isBuilding || locationMode === "addresses") && (
        <div className="space-y-2">
          {addressInputs.map((addr, i) => (
            <div key={i} className="flex gap-2 items-start">
              <AddressInput
                value={addr}
                onChange={(v) => {
                  const next = [...addressInputs];
                  next[i] = v;
                  setAddressInputs(next);
                  onAddressChange(next.filter(Boolean).join("; "));
                }}
                onGeocode={(lat, lon, label, typed) =>
                  updateGeoPoint(i, lat, lon, label, typed)
                }
                countryCode={countryCode}
                placeholder={
                  isBuilding
                    ? t("Address {n} in {country} — type to search", { n: i + 1, country: t(country ?? "Sweden") })
                    : t("Address {n} — type to search", { n: i + 1 })
                }
              />
              {addressInputs.length > 1 && (
                <button
                  onClick={() => removeAddress(i)}
                  className="mt-0.5 px-2.5 py-2 rounded-lg border border-white/15 text-white/50 hover:text-red-400 hover:border-red-400/50 text-sm"
                >
                  ✕
                </button>
              )}
            </div>
          ))}
          {/* Both Building(s) and area scales can list several buildings. */}
          <button
            onClick={() => {
              setAddressInputs([...addressInputs, ""]);
              setGeoPoints([...geoPoints, null]);
            }}
            className="text-sm text-teal hover:underline"
          >
            + {t("Add another building")}
          </button>
        </div>
      )}

      {/* Picked buildings — click on the map to add, ✕ to remove. */}
      {isBuilding && locationMode === "pick" && (
        <div className="rounded-lg border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white/75">
          <div className="flex items-center gap-2 flex-wrap">
            {pickBusy ? <Loader2 size={14} className="animate-spin text-white/60" /> : <MousePointerClick size={14} className="text-white/60" />}
            <span>
              {picked.length === 0
                ? t("Click a building on the map to add it. Zoom in to see the buildings.")
                : t("{n} buildings selected - click a building again (or ✕) to remove it.", { n: picked.length })}
            </span>
            {picked.length > 0 && (
              <button onClick={() => { publishPicked([]); setPickMsg(null); }}
                className="ml-auto px-2.5 py-1 rounded-md border border-white/15 text-white/70 text-xs font-medium hover:border-white/30">
                {t("Clear all")}
              </button>
            )}
          </div>
          {pickMsg && <p className="mt-1.5 text-xs text-amber-300">{pickMsg}</p>}
          {picked.length > 0 && (
            <ul className="mt-2 space-y-1 max-h-48 overflow-y-auto pr-1">
              {picked.map((p, i) => (
                <li key={`${p.lat},${p.lon}`} className="flex items-center gap-2 text-[13px]">
                  <span className="w-5 text-right tabular-nums text-white/40">{i + 1}.</span>
                  <span className="truncate" title={p.label}>{p.label}</span>
                  <button onClick={() => publishPicked(picked.filter((_, j) => j !== i))} aria-label={t("Remove {name}", { name: p.label })}
                    className="ml-auto px-1.5 text-white/45 hover:text-red-400">✕</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Bbox draw instructions */}
      {isBuilding && locationMode === "bbox" && (
        <div className="flex items-center gap-2 text-xs text-white/80 bg-[var(--brand-deep)]/15 border border-[var(--brand-deep)]/35 rounded-lg px-3 py-2">
          <span>🖱️</span>
          <span>
            {bboxDone
              ? t("Area drawn. Drag handles to resize, drag the center to move, or click Redraw to draw a new box.")
              : t("Click and drag on the map to draw your area.")}
          </span>
          {bboxDone && (
            <>
              <button
                onClick={() => resetBbox(true)}
                className="ml-auto text-xs text-teal hover:underline whitespace-nowrap"
              >
                {t("Redraw")}
              </button>
              <button
                onClick={() => resetBbox(false)}
                className="text-xs text-white/70 hover:underline whitespace-nowrap"
              >
                {t("Clear")}
              </button>
            </>
          )}
        </div>
      )}

      {/* Bbox coordinates summary — only when finalized */}
      {isBuilding && locationMode === "bbox" && bboxDone && bbox && (
        <div className="grid grid-cols-2 gap-2 text-xs text-white/70 bg-white/5 border border-white/10 rounded-lg px-3 py-2.5">
          <div><span className="font-medium">{t("North:")}</span> {bbox.north.toFixed(5)}°</div>
          <div><span className="font-medium">{t("South:")}</span> {bbox.south.toFixed(5)}°</div>
          <div><span className="font-medium">{t("East:")}</span> {bbox.east.toFixed(5)}°</div>
          <div><span className="font-medium">{t("West:")}</span> {bbox.west.toFixed(5)}°</div>
        </div>
      )}

      {/* Leaflet Map — with the polygon draw controls docked to its bottom edge.
          Maximized, the same map fills the screen with its own draw toolbar. */}
      <div ref={mapSlotRef} />
      {createPortal(<>
      {mapMaximized && (
        <div className="fixed inset-0 z-[1999] bg-black/60" onClick={() => setMapMaximized(false)} />
      )}
      <div className={mapMaximized
        ? "fixed inset-3 sm:inset-6 z-[2000] flex flex-col rounded-xl overflow-hidden border border-white/15 bg-[#0b1118] shadow-2xl"
        : "rounded-xl overflow-hidden border border-gray-200"}>
        {mapMaximized && (
          <div className="flex items-center gap-2 flex-wrap px-3 py-2 border-b border-white/10">
            <span className="text-sm font-semibold text-white mr-1">{t("Select your area")}</span>
            {isBuilding && LOCATION_MODES.filter((m) => m.key === "pick" || m.key === "bbox" || m.key === "polygon").map((m) => {
              const active = locationMode === m.key;
              const Icon = m.icon;
              return (
                <button key={m.key} onClick={() => switchLocationMode(m.key)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition ${
                    active ? "bg-[var(--brand-deep)]/35 border-[var(--brand-deep)] text-white" : "border-white/15 text-white/65 hover:text-white hover:border-white/30"}`}>
                  <Icon size={13} />
                  {t(m.label)}
                </button>
              );
            })}
            <span className="text-xs text-white/55">
              {!isBuilding
                ? t("Pan and zoom to explore the area.")
                : locationMode === "bbox"
                  ? (bboxDone ? t("Area drawn. Drag the handles to resize or the centre to move.") : t("Click and drag on the map to draw your area."))
                  : locationMode === "polygon"
                    ? t("Click on the map to drop each corner of your area.")
                    : locationMode === "pick"
                      ? (picked.length ? t("{n} buildings selected - click more to add.", { n: picked.length }) : t("Click buildings to add them."))
                      : t("Choose Draw box or Draw shape to select an area.")}
            </span>
            {isBuilding && locationMode === "bbox" && bboxDone && (
              <span className="flex gap-3">
                <button onClick={() => resetBbox(true)} className="text-xs text-teal hover:underline">{t("Redraw")}</button>
                <button onClick={() => resetBbox(false)} className="text-xs text-white/70 hover:underline">{t("Clear")}</button>
              </span>
            )}
            <button onClick={() => setMapMaximized(false)}
              className="ml-auto flex items-center gap-1.5 px-3 py-1 rounded-lg bg-teal text-white text-xs font-semibold hover:brightness-110">
              <Minimize2 size={13} />
              {t("Done")}
            </button>
          </div>
        )}
        <div className={mapMaximized ? "relative flex-1 min-h-0" : "relative h-64"}>
        {!mapMaximized && (
          <button type="button" onClick={() => setMapMaximized(true)} title={t("Maximize the map")}
            className="absolute top-2 right-2 z-[1000] flex items-center gap-1.5 px-3 py-1 rounded-lg bg-teal text-white text-xs font-semibold shadow hover:brightness-110">
            <Maximize2 size={13} />
            {t("Maximize")}
          </button>
        )}
        <MapContainer
          center={defaultCenter}
          zoom={mapCenter.zoom}
          className="h-full w-full"
          scrollWheelZoom
          // Quarter steps let the municipality fill the wide, low map box; the
          // +/− buttons still move a whole level (zoomDelta).
          zoomSnap={0.25}
          zoomDelta={1}
        >
          <MapResizeOnToggle trigger={mapMaximized} />
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />

          {/* Gothenburg municipality boundary — highlights the working area.
              Two layers: a soft white halo under a bold purple line so the outline
              reads clearly over the map's greens/greys, plus a light fill. */}
          {boundary && (
            <>
              <GeoJSON
                key={`halo:${coverageUrl}`}
                data={boundary as never}
                interactive={false}
                style={() => ({ color: "#ffffff", weight: 7, opacity: 0.7, fill: false })}
              />
              <GeoJSON
                key={`boundary:${coverageUrl}`}
                data={boundary as never}
                interactive={false}
                style={() => ({ color: "var(--brand-deep)", weight: 3.5, opacity: 1, fillColor: "var(--brand-deep)", fillOpacity: 0.10 })}
              />
            </>
          )}
          {/* Coming back to Step 1 with picked buildings or a drawn shape: show them. */}
          {restoredFit.length > 0 && <FitOnce points={restoredFit} />}
          {boundary && validPoints.length === 0 && !bbox && restoredFit.length === 0 && <FitToBoundary boundary={boundary} />}

          {/* Selected district boundary — highlighted on top of municipality so
              users can confirm exactly which primärområde is selected. */}
          {districtBoundary && (
            <>
              <GeoJSON
                key="district-halo"
                data={districtBoundary as never}
                interactive={false}
                style={() => ({ color: "#ffffff", weight: 6, opacity: 0.8, fill: false })}
              />
              <GeoJSON
                key="district-boundary"
                data={districtBoundary as never}
                interactive={false}
                style={() => ({ color: "#8B6EAD", weight: 3.5, opacity: 1, fillColor: "#8B6EAD", fillOpacity: 0.20 })}
              />
            </>
          )}
          {districtBoundary && validPoints.length === 0 && !bbox && restoredFit.length === 0 && <FitToBoundary boundary={districtBoundary} />}

          {/* Auto-fit bounds when points or bbox changes */}
          {/* Address points steer the view only in address mode - a point left
              over from an earlier search must not pull the map while drawing. */}
          <MapFitBounds points={locationMode === "addresses" ? validPoints : []} bbox={bbox} />

          {/* Address markers */}
          {locationMode === "addresses" &&
            validPoints.map((p, i) => (
              <Marker key={i} position={[p.lat, p.lon]}>
                <Popup>
                  <span className="text-sm">{p.label || p.address}</span>
                </Popup>
              </Marker>
            ))}

          {/* Pick mode: click to add the building there; picked ones are dots
              with their address on hover. */}
          {isBuilding && locationMode === "pick" && <PickClickHandler onPick={pickAt} />}
          {isBuilding && locationMode === "pick" &&
            picked.map((p) => (
              <CircleMarker key={`${p.lat},${p.lon}`} center={[p.lat, p.lon]} radius={7}
                pathOptions={{ color: "#ffffff", weight: 2, fillColor: "var(--brand-deep)", fillOpacity: 1 }}>
                <Tooltip>{p.label}</Tooltip>
              </CircleMarker>
            ))}

          {/* Bbox drag-draw handler */}
          {isBuilding && locationMode === "bbox" && (!bboxDone || bboxRedrawMode) && (
            <BboxDragHandler onDraw={handleBboxDraw} />
          )}

          {/* Bounding box rectangle */}
          {bboxBounds && (
            <>
              <Rectangle
                bounds={bboxBounds}
                pathOptions={{
                  color: "var(--brand-deep)",
                  weight: 2,
                  fillColor: "#6A4B8D",
                  fillOpacity: 0.12,
                }}
              />
              {isBuilding && locationMode === "bbox" && bboxDone && bbox && !bboxRedrawMode && (
                <BboxEditHandles
                  bbox={bbox}
                  onPreview={(next) => setBbox(normalizeBbox(next))}
                  onCommit={commitBboxEdit}
                />
              )}
            </>
          )}

          {/* Free-form polygon: click handler + shape + vertex dots */}
          {isBuilding && locationMode === "polygon" && !polyDone && (
            <PolygonClickHandler onAddVertex={addPolyVertex} />
          )}
          {isBuilding && locationMode === "polygon" && polyVerts.length >= 2 && (
            <Polygon
              positions={polyVerts}
              pathOptions={{ color: "#4f376a", weight: 2, fillColor: "#644587", fillOpacity: 0.14 }}
            />
          )}
          {isBuilding && locationMode === "polygon" &&
            polyVerts.map((v, i) => (
              <CircleMarker key={i} center={v} radius={4}
                pathOptions={{ color: "#4f376a", fillColor: "#fff", fillOpacity: 1, weight: 2 }} />
            ))}
        </MapContainer>
        </div>

        {/* Docked polygon draw controls — sit right where you finish drawing,
            attached under the map and just above the wizard's Continue. */}
        {isBuilding && locationMode === "polygon" && (
          <div className="border-t border-white/10 bg-white/5 px-3 py-2 text-sm text-white/70 flex items-center gap-3 flex-wrap">
            <span>
              {polyDone
                ? t("✓ Shape with {n} points — buildings inside are selected.", { n: polyVerts.length })
                : polyVerts.length === 0
                ? t("Click on the map to drop each corner of your area.")
                : polyVerts.length >= 3
                  ? t("{n} points added — click “Finish shape” to close it.", { n: polyVerts.length })
                  : polyVerts.length > 1
                    ? t("{n} points added (need at least 3).", { n: polyVerts.length })
                    : t("{n} point added (need at least 3).", { n: polyVerts.length })}
            </span>
            <span className="flex gap-2 ml-auto">
              {!polyDone && polyVerts.length >= 3 && (
                <button onClick={finishPolygon} className="px-2.5 py-1 rounded-md bg-teal text-white text-xs font-semibold hover:brightness-110">
                  {t("Finish shape")}
                </button>
              )}
              {polyVerts.length > 0 && (
                <button onClick={clearPolygon} className="px-2.5 py-1 rounded-md border border-white/15 text-white/70 text-xs font-medium hover:border-white/30">
                  {t("Clear")}
                </button>
              )}
            </span>
          </div>
        )}
      </div>
      </>, mapHost)}
    </div>
  );
}