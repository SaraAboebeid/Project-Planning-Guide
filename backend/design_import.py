"""
New development: read building outlines from an uploaded design.

  DXF      (CAD drawings)  closed polylines in model space; the user picks which
                           are buildings. Units from $INSUNITS (or guessed).
  IFC      (BIM)           footprint = plan projection of walls, slabs, columns and
                           roofs; storeys and storey heights from IfcBuildingStorey;
                           glazing share from the windows' size. Placed from
                           IfcMapConversion when the model has one, else the site's
                           latitude/longitude and true north, else by hand.
  GeoJSON                  polygons in WGS84 (or the CRS the file names).

Every outline comes back in two forms: `local`, metres around the group's own
centre (for placing it by hand on the map), and `lonlat` when the file's
position on the earth is known. Coordinates that look like Swedish SWEREF 99
(the national TM grid or a municipality's local zone) are recognised.
"""

from __future__ import annotations

import json
import math
import os
import tempfile
from typing import Optional

from pyproj import Transformer
from shapely.geometry import MultiPoint, Polygon, shape
from shapely.ops import unary_union

MIN_AREA_M2 = 20.0      # smaller closed shapes are symbols, columns, furniture
MAX_OUTLINES = 60

# SWEREF 99 local zones (EPSG:3007–3018): central meridian of each. Municipal
# drawings in Sweden usually use the zone of their own municipality.
SWEREF_ZONES = {3007: 12.00, 3008: 13.50, 3009: 15.00, 3010: 16.50, 3011: 18.00, 3012: 14.25,
                3013: 15.75, 3014: 17.25, 3015: 18.75, 3016: 20.25, 3017: 21.75, 3018: 23.25}
CRS_LABEL = {3006: "SWEREF 99 TM", **{k: f"SWEREF 99 {int(v):02d} {int(round((v % 1) * 60)):02d}" for k, v in SWEREF_ZONES.items()}}


def _zone_for(lon: Optional[float]) -> int:
    if lon is None:
        return 3007
    return min(SWEREF_ZONES, key=lambda k: abs(SWEREF_ZONES[k] - lon))


def _guess_crs(pts: list[tuple[float, float]], city_lon: Optional[float]) -> Optional[int]:
    """EPSG code when the coordinates are plainly Swedish map coordinates."""
    if not pts:
        return None
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    x, y = sum(xs) / len(xs), sum(ys) / len(ys)
    if 6_100_000 <= y <= 7_700_000:
        if 250_000 <= x <= 950_000:
            return 3006
        if 50_000 <= x < 250_000:
            return _zone_for(city_lon)
    return None


def _to_lonlat(ring: list[tuple[float, float]], epsg: int) -> list[list[float]]:
    tr = Transformer.from_crs(f"EPSG:{epsg}", "EPSG:4326", always_xy=True)
    return [[round(lon, 7), round(lat, 7)] for lon, lat in (tr.transform(x, y) for x, y in ring)]


def _ring(poly: Polygon) -> list[tuple[float, float]]:
    c = list(poly.exterior.coords)
    return [(float(x), float(y)) for x, y, *_ in (c[:-1] if c[0] == c[-1] else c)]


def _result(fmt: str, outlines: list[dict], crs: Optional[int], warnings: list[str], **extra) -> dict:
    """Centre the group, attach lon/lat when the CRS is known, sort big → small."""
    outlines = [o for o in outlines if o["poly"].area >= MIN_AREA_M2]
    outlines.sort(key=lambda o: -o["poly"].area)
    if len(outlines) > MAX_OUTLINES:
        warnings.append(f"{len(outlines)} closed shapes found - showing the {MAX_OUTLINES} largest.")
        outlines = outlines[:MAX_OUTLINES]
    if outlines:
        c = unary_union([o["poly"] for o in outlines]).centroid
        cx, cy = c.x, c.y
    else:
        cx = cy = 0.0
    out = []
    for i, o in enumerate(outlines):
        ring = _ring(o["poly"])
        out.append({
            "id": f"o{i + 1}", "name": o.get("name") or f"Outline {i + 1}", "layer": o.get("layer"),
            "area_m2": round(o["poly"].area, 1),
            "local": [[round(x - cx, 3), round(y - cy, 3)] for x, y in ring],
            "lonlat": o.get("lonlat") or (_to_lonlat(ring, crs) if crs else None),
            "floors": o.get("floors"), "floor_height_m": o.get("floor_height_m"), "wwr": o.get("wwr"),
        })
    return {"format": fmt, "crs": f"EPSG:{crs}" if crs else None, "crs_label": CRS_LABEL.get(crs) if crs else None,
            "outlines": out, "warnings": warnings, **extra}


# ── DXF ───────────────────────────────────────────────────────────────────────
_DXF_UNITS = {1: 0.0254, 2: 0.3048, 4: 0.001, 5: 0.01, 6: 1.0, 14: 0.1}   # $INSUNITS → metres


def read_dxf(data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    import ezdxf
    from ezdxf import recover
    warnings: list[str] = []
    with tempfile.NamedTemporaryFile(suffix=".dxf", delete=False) as fh:
        fh.write(data); path = fh.name
    try:
        doc, auditor = recover.readfile(path)
    finally:
        os.unlink(path)
    if auditor.has_errors:
        warnings.append("The drawing had errors; they were repaired while reading.")
    units = int(doc.header.get("$INSUNITS", 0) or 0)
    raw: list[tuple[list[tuple[float, float]], str]] = []
    msp = doc.modelspace()
    for e in msp.query("LWPOLYLINE POLYLINE"):
        try:
            pts = [(float(p[0]), float(p[1])) for p in (e.get_points("xy") if e.dxftype() == "LWPOLYLINE" else e.points())]
        except Exception:  # noqa: BLE001 — 3D meshes etc.
            continue
        closed = bool(getattr(e, "closed", False) or getattr(e, "is_closed", False)) or (len(pts) > 3 and pts[0] == pts[-1])
        if closed and len(pts) >= 3:
            raw.append((pts, e.dxf.layer))
    for e in msp.query("HATCH"):
        for bp in e.paths:
            vs = getattr(bp, "vertices", None)
            if vs and len(vs) >= 3:
                raw.append(([(float(v[0]), float(v[1])) for v in vs], e.dxf.layer))
    if not raw:
        return _result("dxf", [], None, warnings + ["No closed outlines (closed polylines or hatches) were found in the drawing's model space."])

    scale = _DXF_UNITS.get(units)
    if scale is None:
        # Unitless: a building drawn in millimetres is millions of square units.
        biggest = max(Polygon(pts).area for pts, _ in raw if len(pts) >= 3)
        scale = 0.001 if biggest > 1e6 else 1.0
        warnings.append(f"The drawing has no units set; read as {'millimetres' if scale == 0.001 else 'metres'}.")
    pts_m = [([(x * scale, y * scale) for x, y in pts], layer) for pts, layer in raw]
    epsg = _pick_crs(crs, [p for ps, _ in pts_m for p in ps], city_lon)
    outlines = []
    for pts, layer in pts_m:
        poly = Polygon(pts).buffer(0)
        if poly.is_empty:
            continue
        if poly.geom_type == "MultiPolygon":
            poly = max(poly.geoms, key=lambda g: g.area)
        outlines.append({"poly": poly, "layer": layer, "name": layer})
    return _result("dxf", outlines, epsg, warnings, units="metres" if scale == 1 else f"×{scale} → metres")


def _pick_crs(crs: str, pts: list[tuple[float, float]], city_lon: Optional[float]) -> Optional[int]:
    if crs == "local":
        return None
    if crs and crs.upper().startswith("EPSG:"):
        return int(crs.split(":")[1])
    return _guess_crs(pts, city_lon)


# ── IFC ───────────────────────────────────────────────────────────────────────
def _dms(v) -> Optional[float]:
    """IfcCompoundPlaneAngleMeasure (deg, min, sec, millionths) → decimal degrees."""
    if not v:
        return None
    parts = list(v) + [0] * (4 - len(v))
    sign = -1 if any(p < 0 for p in parts[:4]) else 1
    d, m, s, u = (abs(p) for p in parts[:4])
    return sign * (d + m / 60 + (s + u / 1e6) / 3600)


def read_ifc(data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    import ifcopenshell
    import ifcopenshell.geom
    import ifcopenshell.util.unit
    warnings: list[str] = []
    with tempfile.NamedTemporaryFile(suffix=".ifc", delete=False) as fh:
        fh.write(data); path = fh.name
    try:
        f = ifcopenshell.open(path)
    finally:
        os.unlink(path)
    unit = ifcopenshell.util.unit.calculate_unit_scale(f)          # model length unit → metres

    # Storeys: above-ground count and typical height.
    storeys = sorted({round(float(s.Elevation or 0) * unit, 2) for s in f.by_type("IfcBuildingStorey")})
    above = [e for e in storeys if e > -0.5]
    floors = len(above) or None
    heights = [b - a for a, b in zip(above, above[1:]) if 2.0 <= b - a <= 8.0]
    floor_h = round(sorted(heights)[len(heights) // 2], 2) if heights else None

    # Footprint: plan projection of the building's structure, element by element
    # (convex hull of each element's vertices is enough for walls, columns and
    # slab pieces), merged and with small gaps closed.
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    # by_type includes subtypes (IfcWall → IfcWallStandardCase), in every schema.
    elems = [e for k in ("IfcWall", "IfcSlab", "IfcColumn", "IfcRoof", "IfcCurtainWall") for e in f.by_type(k)]
    hulls = []
    zmin = None
    for el in {e.id(): e for e in elems}.values():
        try:
            sh = ifcopenshell.geom.create_shape(settings, el)
        except Exception:  # noqa: BLE001 — elements without body geometry
            continue
        v = sh.geometry.verts
        if len(v) < 9:
            continue
        xy = [(v[i], v[i + 1]) for i in range(0, len(v), 3)]
        zs = v[2::3]
        zmin = min(zs) if zmin is None else min(zmin, min(zs))
        h = MultiPoint(xy).convex_hull
        if h.geom_type == "Polygon" and h.area > 0.01:
            hulls.append(h)
    if not hulls:
        return _result("ifc", [], None, warnings + ["The model has no walls, slabs or roofs with geometry to take a footprint from."],
                       floors=floors, floor_height_m=floor_h)
    merged = unary_union(hulls).buffer(0.3, join_style=2).buffer(-0.3, join_style=2)
    polys = list(merged.geoms) if merged.geom_type == "MultiPolygon" else [merged]
    polys = [Polygon(p.exterior) for p in polys if p.area >= MIN_AREA_M2]
    if len(polys) > 1:
        warnings.append(f"The model's plan has {len(polys)} separate parts; each is listed as a building.")

    # Glazing share: window area over the facade area (perimeter × height above ground).
    win_area = 0.0
    for w in f.by_type("IfcWindow"):
        try:
            win_area += float(w.OverallWidth or 0) * float(w.OverallHeight or 0) * unit * unit
        except (TypeError, ValueError):
            pass
    total_h = (above[-1] - above[0] + (floor_h or 3.0)) if above else None
    facade = sum(p.length for p in polys) * total_h if total_h else None
    wwr = round(win_area / facade, 3) if facade and win_area > 0 else None

    # Position on the earth.
    epsg, anchor = None, None
    mc = f.by_type("IfcMapConversion") if f.schema != "IFC2X3" else []
    if crs != "local" and mc:
        m = mc[0]
        target = (m.TargetCRS.Name or "") if m.TargetCRS else ""
        code = int(target.split(":")[-1]) if target.upper().startswith("EPSG:") and target.split(":")[-1].isdigit() else None
        if code:
            ang = math.atan2(float(m.XAxisOrdinate or 0), float(m.XAxisAbscissa or 1))
            sc = float(m.Scale or 1)
            e0, n0 = float(m.Eastings) * unit, float(m.Northings) * unit
            conv = lambda x, y: (e0 + sc * (x * math.cos(ang) - y * math.sin(ang)), n0 + sc * (x * math.sin(ang) + y * math.cos(ang)))
            polys = [Polygon([conv(x, y) for x, y in _ring(p)]) for p in polys]
            epsg = code
        else:
            warnings.append(f"The model's map conversion names an unknown coordinate system ('{target}').")
    elif crs != "local":
        site = next(iter(f.by_type("IfcSite")), None)
        lat, lon = (_dms(site.RefLatitude), _dms(site.RefLongitude)) if site else (None, None)
        if lat is not None and lon is not None and (abs(lat) > 0.01 or abs(lon) > 0.01):
            north = 0.0
            for ctx in f.by_type("IfcGeometricRepresentationContext"):
                tn = getattr(ctx, "TrueNorth", None)
                if tn is not None and tn.DirectionRatios:
                    dx, dy = tn.DirectionRatios[0], tn.DirectionRatios[1]
                    north = math.degrees(math.atan2(-dx, dy))       # model y-axis → true north, clockwise
                    break
            anchor = {"lon": lon, "lat": lat, "rotation_deg": round(north, 2),
                      "note": "Placed at the site's latitude/longitude in the model (IfcSite)."}
    if crs and crs.upper().startswith("EPSG:") and not epsg:
        epsg = int(crs.split(":")[1])
    outlines = [{"poly": p, "name": (f.by_type("IfcBuilding")[0].Name if f.by_type("IfcBuilding") else None) or "Building",
                 "floors": floors, "floor_height_m": floor_h, "wwr": wwr} for p in polys]
    res = _result("ifc", outlines, epsg, warnings, floors=floors, floor_height_m=floor_h, wwr=wwr,
                  storeys=len(storeys), schema=f.schema)
    if anchor and not epsg:
        # `local` is centred on the outlines; the anchor is the model origin, so
        # say where that origin sits relative to the centre.
        c = unary_union(polys).centroid
        anchor["origin_offset_m"] = [round(-c.x, 3), round(-c.y, 3)]
        res["anchor"] = anchor
    return res


# ── GeoJSON ───────────────────────────────────────────────────────────────────
_FLOOR_KEYS = ("floors", "storeys", "stories", "levels", "building:levels", "antal_vaningar", "vaningar")


def read_geojson(data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    gj = json.loads(data.decode("utf-8-sig"))
    feats = gj.get("features") if gj.get("type") == "FeatureCollection" else [gj if gj.get("type") == "Feature" else {"geometry": gj, "properties": {}}]
    named = ((gj.get("crs") or {}).get("properties") or {}).get("name", "")
    file_epsg = None
    for tok in ("3006", "3007", "3008", "3009", "3010", "3011", "3012", "3013", "3014", "3015", "3016", "3017", "3018"):
        if named.endswith(tok) or f"EPSG::{tok}" in named:
            file_epsg = int(tok)
    outlines, warnings = [], []
    polys_src = []
    for ft in feats or []:
        g = ft.get("geometry")
        if not g or g.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        geom = shape(g)
        props = ft.get("properties") or {}
        floors = next((int(float(props[k])) for k in _FLOOR_KEYS if props.get(k) not in (None, "")), None)
        for p in (geom.geoms if geom.geom_type == "MultiPolygon" else [geom]):
            polys_src.append((p, props.get("name") or props.get("namn"), floors))
    if not polys_src:
        return _result("geojson", [], None, ["No polygons found in the file."])
    sample = [(x, y) for p, _, _ in polys_src[:5] for x, y in list(p.exterior.coords)[:4]]
    epsg = file_epsg or (int(crs.split(":")[1]) if crs.upper().startswith("EPSG:") else None) or _guess_crs(sample, city_lon)
    if epsg:
        to_m = None
    else:
        # WGS84: work in metres with an equirectangular projection around the data.
        lon0 = sum(p[0] for p in sample) / len(sample); lat0 = sum(p[1] for p in sample) / len(sample)
        mx, my = 111_320 * math.cos(math.radians(lat0)), 110_540
        to_m = lambda x, y: ((x - lon0) * mx, (y - lat0) * my)
    for p, name, floors in polys_src:
        ring = _ring(p)
        lonlat = [[round(x, 7), round(y, 7)] for x, y in ring] if to_m else None
        poly = Polygon([to_m(x, y) for x, y in ring]) if to_m else p
        outlines.append({"poly": poly, "name": name, "floors": floors, "lonlat": lonlat})
    res = _result("geojson", outlines, epsg, warnings)
    if to_m:
        res["crs"], res["crs_label"] = "EPSG:4326", "WGS 84 (longitude/latitude)"
    return res


def read_design(filename: str, data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    ext = os.path.splitext(filename or "")[1].lower()
    if ext == ".dxf":
        return read_dxf(data, crs, city_lon)
    if ext == ".ifc":
        return read_ifc(data, crs, city_lon)
    if ext in (".geojson", ".json"):
        return read_geojson(data, crs, city_lon)
    raise ValueError("Unsupported file type - upload a DXF drawing, an IFC model or a GeoJSON file. "
                     "For DWG, save as DXF from your CAD program first.")
