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
import re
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
            **o.get("extra", {}),          # richer models (Rhino): rooms, apartments, façades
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


# ── Rhino (.3dm) ──────────────────────────────────────────────────────────────
# Written for architects' massing/design models such as Framtiden's Jättesten
# pilot (2026-12-02): objects named "<Building> Plan <n> …", floor slabs on a
# slab layer ("… grundplatta" = ground slab), rooms on "Rum::<type>" layers with
# the area in the name ("Hus B Plan 2 - 2 ROK - 54.3 m²"), windows and doors on
# their own layers, and surrounding existing buildings on a "Befintlig…" layer.
# Anything the naming does not give falls back to geometry.
_BUILDING_RE = re.compile(r"^((?:Hus|Byggnad|Building|House|Hus\.)\s*[\wÅÄÖåäö-]+)", re.I)
_ROOM_RE = re.compile(r" - (.+?) - ([\d.,]+)\s*m²")
_APT_RE = re.compile(r"(\d+)\s*(ROK|RoK|rok|R\s*o\s*K)")


def _as_brep(geom):
    """Rhino saves simple boxes and profiles as Extrusions (v6 of the Jättesten model,
    2026-12-03); the edge-based readers need a Brep."""
    if not hasattr(geom, "Edges") and hasattr(geom, "ToBrep"):
        try:
            return geom.ToBrep(False) or geom
        except Exception:  # noqa: BLE001
            return geom
    return geom


def _brep_bottom_ring(geom) -> Optional[list[tuple[float, float]]]:
    """A slab's outline: the edges at its lowest z, chained into a ring."""
    geom = _as_brep(geom)
    try:
        bb = geom.GetBoundingBox(); z0 = bb.Min.Z
        edges = geom.Edges
    except Exception:  # noqa: BLE001 - not a Brep (mesh/extrusion): no outline from edges
        return None
    segs = []
    for i in range(len(edges)):
        a, b = edges[i].PointAtStart, edges[i].PointAtEnd
        if abs(a.Z - z0) < 0.02 and abs(b.Z - z0) < 0.02 and math.hypot(a.X - b.X, a.Y - b.Y) > 1e-4:
            segs.append(((a.X, a.Y), (b.X, b.Y)))
    if len(segs) < 3:
        return None
    ring, used = [segs[0][0], segs[0][1]], {0}
    while len(used) < len(segs):
        tail, nxt = ring[-1], None
        for k, (p, q) in enumerate(segs):
            if k in used:
                continue
            if math.dist(p, tail) < 0.05:
                nxt = (k, q); break
            if math.dist(q, tail) < 0.05:
                nxt = (k, p); break
        if nxt is None:
            break
        used.add(nxt[0]); ring.append(nxt[1])
        if math.dist(ring[-1], ring[0]) < 0.05:
            ring.pop(); break
    return ring if len(ring) >= 3 else None


def _shape_of(geom, scale: float) -> Optional[dict]:
    """A roof, balcony or railing as plan hull + height range (+ ridge direction for
    a pitched roof): enough to draw it, light enough to keep in a project."""
    try:
        edges = _as_brep(geom).Edges
    except Exception:  # noqa: BLE001
        return None
    pts, segs = [], []
    for i in range(len(edges)):
        a, b = edges[i].PointAtStart, edges[i].PointAtEnd
        pa, pb = (a.X * scale, a.Y * scale, a.Z * scale), (b.X * scale, b.Y * scale, b.Z * scale)
        pts += [pa, pb]; segs.append((pa, pb))
    if len(pts) < 3:
        return None
    from shapely.geometry import MultiPoint
    hull = MultiPoint([(p[0], p[1]) for p in pts]).convex_hull
    if hull.geom_type != "Polygon":
        hull = hull.buffer(0.02, cap_style=3)
    z0, z1 = min(p[2] for p in pts), max(p[2] for p in pts)
    # Ridge: the longest edge along the top.
    top = [(a, b) for a, b in segs if abs(a[2] - z1) < 0.05 and abs(b[2] - z1) < 0.05 and math.dist(a[:2], b[:2]) > 0.5]
    ridge = None
    if top:
        a, b = max(top, key=lambda s: math.dist(s[0][:2], s[1][:2]))
        L = math.dist(a[:2], b[:2])
        ridge = [round((b[0] - a[0]) / L, 4), round((b[1] - a[1]) / L, 4)]
    coords = list(hull.exterior.coords)[:-1]
    # Height of the top at each hull corner (a dormer's sloping roof).
    tops = [max((p[2] for p in pts if math.dist(p[:2], c) < 0.05), default=z1) for c in coords]
    return {"hull": coords, "z0": z0, "z1": z1, "ridge": ridge, "tops": tops}


def _opening_line(geom, scale: float) -> Optional[list[list[float]]]:
    """A window or door box as the line it makes in the wall (plan): the long axis
    of its smallest enclosing rectangle - right for façades at any angle."""
    try:
        edges = _as_brep(geom).Edges
        pts = [(e.PointAtStart.X * scale, e.PointAtStart.Y * scale) for e in (edges[i] for i in range(len(edges)))]
    except Exception:  # noqa: BLE001
        return None
    from shapely.geometry import MultiPoint
    r = MultiPoint(pts).minimum_rotated_rectangle
    if r.geom_type != "Polygon":
        return None
    c = list(r.exterior.coords)[:4]
    s01, s12 = math.dist(c[0], c[1]), math.dist(c[1], c[2])
    # Midpoints of the two short sides = the ends of the opening's centre line.
    if s01 >= s12:
        a, b = ((c[1][0] + c[2][0]) / 2, (c[1][1] + c[2][1]) / 2), ((c[3][0] + c[0][0]) / 2, (c[3][1] + c[0][1]) / 2)
    else:
        a, b = ((c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2), ((c[2][0] + c[3][0]) / 2, (c[2][1] + c[3][1]) / 2)
    return [[a[0], a[1]], [b[0], b[1]]]


# Interior of the building (v6 of the Jättesten model, 2026-12-03): layer
# "Inredning och stomme::<sub-layer>", object kind by sub-layer then name.
_INTERIOR_KIND = [(r"lägenhetsskilj|lagenhetsskilj|party", "party"), (r"innervägg|innervagg|interior wall", "wall"),
                  (r"innerdörr|innerdorr|interior door", "door"), (r"trapplopp|flight", "flight"),
                  (r"vilplan|landing", "landing"), (r"trappöga|räcke|racke|rail", "stairrail"),
                  (r"hisskorg|lift car", "liftcar"), (r"hisschakt|lift|elevator", "lift"),
                  (r"installationsschakt|schakt|shaft", "shaft"), (r"kök|kok|kitchen|bänk", "kitchen"),
                  (r"garderob|förvaring|forvaring|inredning|wardrobe", "storage")]


def _interior_item(geom, scale: float, kind: str) -> Optional[dict]:
    """A wall, door, stair flight, lift … as its plan outline + height range. A stair
    flight also gets the direction it climbs, so the steps can be drawn."""
    brep = _as_brep(geom)
    try:
        edges = brep.Edges
        pts = []
        for i in range(len(edges)):
            for q in (edges[i].PointAtStart, edges[i].PointAtEnd):
                pts.append((q.X * scale, q.Y * scale, q.Z * scale))
    except Exception:  # noqa: BLE001
        return None
    if len(pts) < 3:
        return None
    from shapely.geometry import MultiPoint
    z0, z1 = min(p[2] for p in pts), max(p[2] for p in pts)
    ring = None
    if kind != "flight":
        r = _brep_bottom_ring(brep)
        if r and len(r) >= 3:
            poly = Polygon([(x * scale, y * scale) for x, y in r]).buffer(0)
            if poly.geom_type == "Polygon" and poly.area > 1e-4:
                ring = list(poly.simplify(0.005).exterior.coords)[:-1]
    if ring is None:
        rr = MultiPoint([(p[0], p[1]) for p in pts]).minimum_rotated_rectangle
        if rr.geom_type != "Polygon":
            return None
        ring = list(rr.exterior.coords)[:-1]
    item = {"k": kind, "ring": ring, "z0": z0, "z1": z1}
    if kind == "flight":
        lo = [p for p in pts if p[2] < z0 + 0.05]; hi = [p for p in pts if p[2] > z1 - 0.05]
        if lo and hi:
            ax, ay = sum(p[0] for p in lo) / len(lo), sum(p[1] for p in lo) / len(lo)
            bx, by = sum(p[0] for p in hi) / len(hi), sum(p[1] for p in hi) / len(hi)
            L = math.hypot(bx - ax, by - ay)
            if L > 0.1:
                ux, uy = (bx - ax) / L, (by - ay) / L
                item["up"] = [round(ux, 3), round(uy, 3)]
                # Walking level at the foot of the flight: the highest point at its low end
                # (the lowest points are the soffit underneath).
                proj = [p[0] * ux + p[1] * uy for p in pts]
                foot = [p for p, d in zip(pts, proj) if d < min(proj) + 0.05]
                item["zs"] = max(p[2] for p in foot)
    return item


_ADDON_KIND = [(r"räcke|racke|railing", "railing"), (r"loftgång|loftgang|access", "deck"),
               (r"entrétak|entretak|canopy", "canopy"), (r"balkong|balcony", "balcony")]


def read_3dm(data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    import rhino3dm as r3
    model = r3.File3dm.FromByteArray(data)
    if model is None:
        raise ValueError("Could not read the Rhino file - save it from Rhino 6 or later and try again.")
    unit = str(model.Settings.ModelUnitSystem).split(".")[-1].lower()
    scale = {"meters": 1.0, "millimeters": 0.001, "centimeters": 0.01, "feet": 0.3048, "inches": 0.0254}.get(unit, 1.0)
    warnings: list[str] = []
    if unit not in ("meters", "millimeters", "centimeters", "feet", "inches"):
        warnings.append(f"Model units '{unit}' not recognised - read as metres.")
    layers = {i: l.FullPath for i, l in enumerate(model.Layers)}

    houses: dict[str, dict] = {}
    context: list[dict] = []
    for obj in model.Objects:
        name = obj.Attributes.Name or ""
        layer = layers.get(obj.Attributes.LayerIndex, "")
        geom = obj.Geometry
        if re.search(r"befintlig|existing", layer, re.I):
            ring = _brep_bottom_ring(geom)
            bb = geom.GetBoundingBox()
            if ring:
                context.append({"ring": [(x * scale, y * scale) for x, y in ring], "height_m": round((bb.Max.Z - bb.Min.Z) * scale, 1)})
            continue
        m = _BUILDING_RE.match(name)
        if not m:
            parts = layer.split("::")
            if len(parts) >= 2 and re.search(r"ny|new", parts[0], re.I):
                key = parts[1]
            else:
                continue
        else:
            key = m.group(1).strip()
        h = houses.setdefault(key, {"slabs": [], "plans": set(), "rooms": [], "openings": [], "roof_pitch": None,
                                    "roofs": [], "dormers": [], "addons": [], "interior": []})
        pm = re.search(r"Plan\s*(\d+)", name, re.I)
        if pm:
            h["plans"].add(int(pm.group(1)))
        bb = geom.GetBoundingBox()
        if re.search(r"bjälklag|bjalklag|slab", layer, re.I):
            h["slabs"].append({"name": name, "z": bb.Min.Z * scale, "ztop": bb.Max.Z * scale, "ring": _brep_bottom_ring(geom),
                               "ground": bool(re.search(r"grundplatta|ground", name, re.I)),
                               "attic": bool(re.search(r"vind|attic|roof", name, re.I))})
        elif re.search(r"inredning|stomme|interior", layer, re.I):
            # Before the window/door and railing branches: "Innerdörrar" and
            # "trappöga/räcke" would otherwise read as façade doors and balcony railings.
            leaf = layer.split("::")[-1]
            # Name first ("hisskorg" sits on the layer "Hisschakt"), then the sub-layer.
            kind = (next((k for pat, k in _INTERIOR_KIND if re.search(pat, re.sub(r"^.*?Plan\s*\d+|^Hus\s*\S+", "", name), re.I)), None)
                    or next((k for pat, k in _INTERIOR_KIND if re.search(pat, leaf, re.I)), None))
            if kind:
                it = _interior_item(geom, scale, kind)
                if it:
                    fm = re.search(r"Plan\s*(\d+)", name, re.I)
                    it["floor"] = int(fm.group(1)) if fm else None
                    it["attic"] = bool(re.search(r"vind|attic", name, re.I))
                    h["interior"].append(it)
        elif re.match(r"(rum|rooms?)(::|$)", layer, re.I) or re.search(r"korridor|entréhall|entrehall|corridor", layer, re.I):
            rm = _ROOM_RE.search(name)
            kind_m2 = (rm.group(1).strip(), rm.group(2)) if rm else None
            if not rm and re.search(r"korridor|corridor", layer, re.I):
                # "Hus A Plan 1 korridor/hall - 12.3 m²": common heated space (v6).
                cm = re.search(r"([\d.,]+)\s*m²", name)
                kind_m2 = ("Korridor/hall", cm.group(1)) if cm else None
            if kind_m2:
                # Each room / apartment volume is also a thermal zone for the
                # per-apartment simulation (2026-12-02): its floor outline and height.
                ring = _brep_bottom_ring(geom)
                fm = re.search(r"Plan\s*(\d+)", name, re.I)
                h["rooms"].append({"kind": kind_m2[0], "m2": float(kind_m2[1].replace(",", ".")),
                                   "attic": bool(re.search(r"vind|attic", name, re.I)), "name": name,
                                   "floor": int(fm.group(1)) if fm else None,
                                   "ring": [(x * scale, y * scale) for x, y in ring] if ring else None,
                                   "z0": bb.Min.Z * scale, "z1": bb.Max.Z * scale})
        elif re.search(r"fönster|fonster|window|dörr|dorr|door", layer, re.I):
            dx, dy, dz = (bb.Max.X - bb.Min.X) * scale, (bb.Max.Y - bb.Min.Y) * scale, (bb.Max.Z - bb.Min.Z) * scale
            if dz <= 0.2:
                continue
            h["openings"].append({"cx": (bb.Min.X + bb.Max.X) / 2 * scale, "cy": (bb.Min.Y + bb.Max.Y) / 2 * scale,
                                  "thin_x": dx < dy, "area": max(dx, dy) * dz,
                                  "door": bool(re.search(r"dörr|dorr|door", name, re.I)),
                                  "attic": bool(re.search(r"frontespis|vind|attic", layer + " " + name, re.I)),
                                  "line": _opening_line(geom, scale), "z0": bb.Min.Z * scale, "z1": bb.Max.Z * scale})
        elif re.search(r"(^|::)(tak|roof)$", layer, re.I) or re.search(r"sadeltak|pulpettak|frontespis|dormer", name, re.I):
            # Roof and dormers (2026-12-02): drawn in the 3D designer.
            s = _shape_of(geom, scale)
            if s:
                (h["dormers"] if re.search(r"frontespis|dormer", name, re.I) else h["roofs"]).append(s)
        else:
            # By the object's own name first ("Hus B Plan 3 balkong platta" sits on the
            # layer "Balkonger och loftgång", which would otherwise read as a deck).
            kind = (next((k for pat, k in _ADDON_KIND if re.search(pat, name, re.I)), None)
                    or next((k for pat, k in _ADDON_KIND if re.search(pat, layer, re.I)), None))
            if kind:
                s = _shape_of(geom, scale)
                if s:
                    h["addons"].append({"kind": kind, **s})
        rp = re.search(r"(\d+)\s*°", name)
        if rp and re.search(r"tak|roof", name, re.I) and h["roof_pitch"] is None:
            h["roof_pitch"] = int(rp.group(1))

    outlines = []
    for key in sorted(houses):
        h = houses[key]
        slabs = sorted((s for s in h["slabs"] if s["ring"]), key=lambda s: s["z"])
        if not slabs:
            warnings.append(f"{key}: no floor slab with an outline - left out.")
            continue
        base = next((s for s in slabs if s["ground"]), slabs[0])
        poly = Polygon([(x * scale, y * scale) for x, y in base["ring"]]).buffer(0)
        storeys = [s for s in slabs if not s["attic"]]
        zs = [s["z"] for s in slabs]
        gaps = sorted(b - a for a, b in zip(zs, zs[1:]) if b - a > 1.5)
        floor_h = round(gaps[len(gaps) // 2], 2) if gaps else None
        floors = len(h["plans"]) or len(storeys) or None
        attic = any(s["attic"] for s in slabs) or any(r["attic"] for r in h["rooms"])
        # Corridor outlines in the attic run over the storage rooms (v6): keep only the
        # part no other room on that level covers, so zones never overlap.
        for r in h["rooms"]:
            if r["kind"] != "Korridor/hall" or not r.get("ring"):
                continue
            pr = Polygon(r["ring"]).buffer(0)
            others = [Polygon(o["ring"]).buffer(0) for o in h["rooms"]
                      if o is not r and o["kind"] != "Korridor/hall" and o.get("ring") and abs(o["z0"] - r["z0"]) < 0.5]
            if others:
                rest = pr.difference(unary_union(others))
                if rest.geom_type == "MultiPolygon":
                    rest = max(rest.geoms, key=lambda g: g.area)
                if rest.geom_type == "Polygon" and rest.area > 0.5 and rest.area < pr.area - 0.1:
                    r["ring"] = [(x, y) for x, y in list(rest.simplify(0.01).exterior.coords)[:-1]]
        storey_rooms = [r for r in h["rooms"] if not r["attic"]]
        attic_rooms = [r for r in h["rooms"] if r["attic"]]
        apartments: dict[str, int] = {}
        living = 0.0
        for r in storey_rooms:
            am = _APT_RE.search(r["kind"])
            if am:
                k = f"{am.group(1)} ROK"
                apartments[k] = apartments.get(k, 0) + 1
                living += r["m2"]
        # Façades: each outline edge with its outward normal (degrees from the
        # model's +y, clockwise) and the windows/doors whose plane faces it.
        ring = _ring(poly)
        cx, cy = poly.centroid.x, poly.centroid.y
        sides = []
        for i in range(len(ring)):
            (x1, y1), (x2, y2) = ring[i], ring[(i + 1) % len(ring)]
            L = math.hypot(x2 - x1, y2 - y1)
            if L < 1.0:
                continue
            nx, ny = (y2 - y1) / L, -(x2 - x1) / L
            mx, my = (x1 + x2) / 2, (y1 + y2) / 2
            if (mx - cx) * nx + (my - cy) * ny < 0:
                nx, ny = -nx, -ny
            sides.append({"normal_deg": round((math.degrees(math.atan2(nx, ny)) + 360) % 360, 1), "length_m": round(L, 2),
                          "mid": (mx, my), "n": (nx, ny), "window_m2": 0.0, "door_m2": 0.0})
        unplaced = 0
        for op in h["openings"]:
            if op["attic"] or not sides:
                continue
            # The opening's plane normal is its thin axis; pick the side with that
            # normal axis whose wall line is nearest the opening.
            cands = [s for s in sides if (abs(s["n"][0]) > 0.7) == op["thin_x"]] or sides
            s = min(cands, key=lambda s: abs((op["cx"] - s["mid"][0]) * s["n"][0] + (op["cy"] - s["mid"][1]) * s["n"][1]))
            if abs((op["cx"] - s["mid"][0]) * s["n"][0] + (op["cy"] - s["mid"][1]) * s["n"][1]) > 3.0:
                unplaced += 1
                continue
            s["door_m2" if op["door"] else "window_m2"] += op["area"]
        if unplaced:
            warnings.append(f"{key}: {unplaced} windows/doors not on the outline's walls (bays, balconies) - left out of the glazing.")
        storey_h = (floors or 1) * (floor_h or 3.0)
        # Heights of roofs and balconies from the ground floor's level (top of the ground slab).
        zref = base.get("ztop", base["z"])
        def rel(s: dict) -> dict:
            return {"hull": s["hull"], "z0": round(s["z0"] - zref, 2), "z1": round(s["z1"] - zref, 2), "ridge": s.get("ridge"),
                    "tops": [round(z - zref, 2) for z in s.get("tops") or []]}
        roof = max(h["roofs"], key=lambda s: Polygon(s["hull"]).area) if h["roofs"] else None
        extra = {
            "heated_m2": round(sum(r["m2"] for r in storey_rooms), 1) if storey_rooms else None,
            "attic_m2": round(sum(r["m2"] for r in attic_rooms), 1) if attic_rooms else None,
            "has_attic": attic, "living_m2": round(living, 1) if living else None, "apartments": apartments,
            "roof_pitch_deg": h["roof_pitch"],
            "sides": [{"normal_deg": s["normal_deg"], "length_m": s["length_m"], "wall_m2": round(s["length_m"] * storey_h, 1),
                       "window_m2": round(s["window_m2"], 1), "door_m2": round(s["door_m2"], 1)} for s in sides],
            # Per-apartment simulation (2026-12-02): rooms as zones, openings as lines in
            # their walls. Heights from this building's ground floor; zref keeps the
            # buildings' levels relative to each other.
            "zref": round(zref, 3),
            "zones": [{"name": r["name"], "kind": r["kind"], "floor": r["floor"], "attic": r["attic"], "m2": r["m2"],
                       "ring": r["ring"], "z0": round(r["z0"] - zref, 2), "z1": round(r["z1"] - zref, 2)}
                      for r in h["rooms"] if r.get("ring")],
            "windows": [{"line": op["line"], "z0": round(op["z0"] - zref, 2), "z1": round(op["z1"] - zref, 2),
                         "door": op["door"], "attic": op["attic"]} for op in h["openings"] if op.get("line")],
            "roof": rel(roof) if roof else None,
            "dormers": [rel(s) for s in h["dormers"]],
            "addons": [{"kind": a["kind"], **rel(a)} for a in h["addons"]],
            "interior": [{"k": it["k"], "ring": it["ring"], "z0": round(it["z0"] - zref, 2), "z1": round(it["z1"] - zref, 2),
                          "floor": it["floor"], "attic": it["attic"],
                          **({"up": it["up"], "zs": round(it["zs"] - zref, 2)} if it.get("up") else {})}
                         for it in h["interior"]],
        }
        outlines.append({"poly": poly, "name": key, "layer": None, "floors": floors, "floor_height_m": floor_h, "extra": extra})
    if not outlines:
        raise ValueError("No buildings found - name objects like 'Hus A Plan 1 …' or put them on a 'Nya byggnader::<name>' layer, with floor slabs on a 'Bjälklag' layer.")

    res = _result("3dm", outlines, None, warnings, model_units=unit)
    # The guide buildings in the same local frame as the outlines (_result centres
    # the group on the new buildings' joint centroid).
    c = unary_union([o["poly"] for o in outlines]).centroid
    res["context"] = [{"local": [[round(x - c.x, 2), round(y - c.y, 2)] for x, y in g["ring"]], "height_m": g["height_m"]}
                      for g in context]
    # Roofs, dormers and balconies into the same local frame.
    def loc(s: Optional[dict]) -> Optional[dict]:
        return None if not s else {**s, "hull": [[round(x - c.x, 2), round(y - c.y, 2)] for x, y in s["hull"]]}
    def lp(pts):
        return [[round(x - c.x, 2), round(y - c.y, 2)] for x, y in pts]
    for o in res["outlines"]:
        o["roof"] = loc(o.get("roof"))
        o["dormers"] = [loc(s) for s in o.get("dormers") or []]
        o["addons"] = [loc(s) for s in o.get("addons") or []]
        o["zones"] = [{**z, "ring": lp(z["ring"])} for z in o.get("zones") or []]
        o["windows"] = [{**w, "line": lp(w["line"])} for w in o.get("windows") or []]
        o["interior"] = [{**it, "ring": lp(it["ring"])} for it in o.get("interior") or []]
    if not res["context"]:
        warnings.append("No existing buildings in the model to line up with - place it by its own outline.")
    return res


def read_design(filename: str, data: bytes, crs: str = "auto", city_lon: Optional[float] = None) -> dict:
    ext = os.path.splitext(filename or "")[1].lower()
    if ext == ".3dm":
        return read_3dm(data, crs, city_lon)
    if ext == ".dxf":
        return read_dxf(data, crs, city_lon)
    if ext == ".ifc":
        return read_ifc(data, crs, city_lon)
    if ext in (".geojson", ".json"):
        return read_geojson(data, crs, city_lon)
    raise ValueError("Unsupported file type - upload a DXF drawing, an IFC or Rhino (.3dm) model, or a GeoJSON file. "
                     "For DWG, save as DXF from your CAD program first.")
