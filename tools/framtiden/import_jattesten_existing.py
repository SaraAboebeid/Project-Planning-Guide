"""Jättesten - the EXISTING buildings for Framtiden's renovation section (2026-12-04).

Reads the area model (Framtiden/Jattesten16022025.3dm, Rhino, metres) and writes
framtiden/src/pilots/jattesten_existing.json:

  buildings   the 22 residential slab blocks of layer "Residential blocks": outline
              (lon/lat), the model's own data (address, floors, height, basement,
              roof pitch, window share per facade direction) and the planner's building
              it is (buildings.json: energy declaration, year, heated area, all addresses,
              the lat/lon key Steps 2-5 use)
  site        the other layers as outlines for the map: school, preschool, commercial,
              mixed use, the proposed new buildings, parking, green areas

Placing it: the model's earth anchor points at central Gothenburg and is wrong. The model
is SWEREF 99 TM shifted by a constant: fitted here from the 22 addresses against the
planner's outlines (rotation and scale are solved too and come out ~0° / ~1.000; the
median centre offset is ~1 m). The fit is printed; the script stops if it is poor.

    python tools/framtiden/import_jattesten_existing.py [path/to/model.3dm]
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

import numpy as np
import rhino3dm
from pyproj import Transformer
from shapely.geometry import MultiPoint, Polygon

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from backend.design_import import _brep_bottom_ring  # noqa: E402

MODEL = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT.parent / "Framtiden" / "Jattesten16022025.3dm"
OUT = ROOT / "framtiden" / "src" / "pilots" / "jattesten_existing.json"
BUILDINGS = ROOT / "frontend" / "public" / "buildings.json"
STREETS = r"(Jättestensgatan|Baltzersgatan|Sunnerviksgatan)"
SITE_LAYERS = {
    "School": "school", "forskola": "preschool", "Commercial": "commercial", "Mixeduse_blocks": "mixed_use",
    "new_buildings": "new_building", "Parking": "parking", "greenareas_curves": "green",
}

to_ll = Transformer.from_crs(3006, 4326, always_xy=True)
to_tm = Transformer.from_crs(4326, 3006, always_xy=True)


def num(v):
    try:
        return float(str(v).replace(",", "."))
    except (TypeError, ValueError):
        return None


def attr(us: dict, *names):
    """The model's user text is typed by hand: same field, different spellings."""
    low = {k.strip().lower(): v for k, v in us.items()}
    for n in names:
        if n in low:
            return low[n]
    return None


def ring_of(geom) -> list[tuple[float, float]] | None:
    if isinstance(geom, rhino3dm.PolylineCurve):
        pts = [(geom.Point(i).X, geom.Point(i).Y) for i in range(geom.PointCount)]
        if len(pts) > 3 and math.dist(pts[0], pts[-1]) < 0.05:
            pts = pts[:-1]
        return pts if len(pts) >= 3 else None
    r = _brep_bottom_ring(geom)
    if r:
        return r
    try:  # fall back to the hull of every edge end
        g = geom if hasattr(geom, "Edges") else geom.ToBrep(False)
        pts = [(g.Edges[i].PointAtStart.X, g.Edges[i].PointAtStart.Y) for i in range(len(g.Edges))]
        hull = MultiPoint(pts).convex_hull
        return list(hull.exterior.coords)[:-1] if hull.geom_type == "Polygon" else None
    except Exception:  # noqa: BLE001
        return None


def main() -> None:
    m = rhino3dm.File3dm.Read(str(MODEL))
    layer = {i: l.FullPath for i, l in enumerate(m.Layers)}

    # ── the residential blocks ─────────────────────────────────────────────
    model = []
    for o in m.Objects:
        if layer[o.Attributes.LayerIndex] != "Residential blocks":
            continue
        us = dict(o.Attributes.GetUserStrings()) if o.Attributes.UserStringCount else {}
        name = (us.get("name") or "").strip()
        ring = ring_of(o.Geometry)
        if not name or name.lower() == "chimney" or not ring or Polygon(ring).area < 50:
            continue
        model.append({"name": name, "ring": ring, "us": us})

    # ── the planner's buildings at these addresses ─────────────────────────
    raw = json.loads(BUILDINGS.read_text(encoding="utf-8-sig"))
    base = lambda a: re.sub(r"(\d+)\s*[A-Z]?$", r"\1", a.strip())
    by_addr: dict[str, list[dict]] = {}
    for b in raw:
        for a in (b.get("all_addresses") or b.get("address") or "").split("|"):
            a = a.strip()
            if re.match(STREETS + r" \d+\s*[A-Z]?$", a) and b.get("coordinates"):
                by_addr.setdefault(base(a), []).append(b)

    def outline_tm(b):
        c = b["coordinates"]
        ring = c[0] if isinstance(c[0][0], list) else c
        return Polygon([to_tm.transform(x, y) for x, y in ring]), ring

    pairs = []
    for mb in model:
        cands = by_addr.get(mb["name"], [])
        if cands:
            pb = max(cands, key=lambda x: x.get("footprint_m2") or 0)
            pairs.append((mb, pb, outline_tm(pb)[0]))

    # ── fit model → SWEREF 99 TM (similarity transform, least squares) ─────
    A = np.array([Polygon(mb["ring"]).centroid.coords[0] for mb, _, _ in pairs])
    B = np.array([P.centroid.coords[0] for _, _, P in pairs])
    ca, cb = A.mean(0), B.mean(0)
    U, S, Vt = np.linalg.svd((A - ca).T @ (B - cb))
    R = Vt.T @ U.T
    if np.linalg.det(R) < 0:
        Vt[1] *= -1
        R = Vt.T @ U.T
    sc = S.sum() / ((A - ca) ** 2).sum()
    t = cb - sc * R @ ca
    place = lambda p: tuple(sc * R @ np.array(p[:2]) + t)
    offs = [math.dist(place(Polygon(mb["ring"]).centroid.coords[0]), P.centroid.coords[0]) for mb, _, P in pairs]
    rot = math.degrees(math.atan2(R[1, 0], R[0, 0]))
    print(f"fit: {len(pairs)} buildings, rotation {rot:.2f}°, scale {sc:.4f}, median offset {np.median(offs):.2f} m, max {max(offs):.2f} m")
    if len(pairs) < 5 or np.median(offs) > 5:
        sys.exit("The model could not be placed reliably - check the addresses.")
    lonlat = lambda ring: [[round(v, 7) for v in to_ll.transform(*place(p))] for p in ring]

    # ── buildings ─────────────────────────────────────────────────────────
    out_b = []
    for mb in model:
        us = mb["us"]
        pb = next((p for m_, p, _ in pairs if m_ is mb), None)
        P_model = Polygon([place(p) for p in mb["ring"]])
        iou = None
        if pb is not None:
            P = outline_tm(pb)[0]
            iou = round(P_model.intersection(P).area / P_model.union(P).area, 2)
        c_ll = to_ll.transform(*P_model.centroid.coords[0])
        floors = attr(us, "number of floors")
        out_b.append({
            "id": "jt-" + re.sub(r"[^a-z0-9]+", "-", mb["name"].lower().replace("ä", "a").replace("ö", "o").replace("å", "a")).strip("-"),
            "name": mb["name"],
            "outline": lonlat(mb["ring"]),
            "centroid": [round(c_ll[0], 7), round(c_ll[1], 7)],
            "footprint_m2": round(P_model.area, 1),
            "model": {
                "floors": int(num(floors)) if num(floors) else None,
                "height_m": num(attr(us, "height")),
                "roof_pitch_deg": num(attr(us, "roof_angle")),
                "basement": (attr(us, "basement") or "").lower() == "yes" or None,
                "basement_m2": num(attr(us, "basement area", "basement ares")),
                "length_m": num(attr(us, "building length", "length")),
                "width_m": num(attr(us, "building width", "width")),
                "wwr": {d: num(us.get(f"wwr_{d}")) for d in ("north", "east", "south", "west")},
                "block": attr(us, "block"),
            },
            "planner": None if pb is None else {
                "address": pb.get("address"), "all_addresses": pb.get("all_addresses"),
                "year": pb.get("year"), "floors": pb.get("floors"), "heated_m2": pb.get("area"),
                "energy_kwh_m2": pb.get("energy"), "energy_class": pb.get("eclass"),
                "footprint_m2": pb.get("footprint_m2"), "outline_iou": iou,
                "coordinates": pb.get("coordinates"),
            },
        })
    out_b.sort(key=lambda b: (b["name"].split(" ")[0], int(re.search(r"\d+", b["name"]).group())))

    # ── the rest of the site, for the map ─────────────────────────────────
    site = []
    for o in m.Objects:
        kind = SITE_LAYERS.get(layer[o.Attributes.LayerIndex])
        if not kind:
            continue
        ring = ring_of(o.Geometry)
        if not ring or Polygon(ring).area < (5 if kind == "green" else 15):
            continue
        us = dict(o.Attributes.GetUserStrings()) if o.Attributes.UserStringCount else {}
        site.append({"kind": kind, "name": (us.get("name") or "").strip() or None,
                     "height_m": num(us.get("height")), "outline": lonlat(ring)})
    # the same outline is often drawn twice (curve + surface): keep one
    seen, uniq = set(), []
    for s in site:
        k = (s["kind"], tuple(round(v, 5) for v in s["outline"][0]), len(s["outline"]))
        if k not in seen:
            seen.add(k); uniq.append(s)

    res = {"source": MODEL.name, "placement": {"crs": "EPSG:3006", "rotation_deg": round(rot, 3), "scale": round(sc, 5),
                                               "offset_m": [round(t[0], 2), round(t[1], 2)],
                                               "median_error_m": round(float(np.median(offs)), 2)},
           "buildings": out_b, "site": uniq}
    OUT.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    kinds = {}
    for s in uniq:
        kinds[s["kind"]] = kinds.get(s["kind"], 0) + 1
    print(f"wrote {OUT.relative_to(ROOT)}: {len(out_b)} buildings ({sum(1 for b in out_b if b['planner'])} linked), site {kinds}, {OUT.stat().st_size // 1024} kB")


if __name__ == "__main__":
    main()
