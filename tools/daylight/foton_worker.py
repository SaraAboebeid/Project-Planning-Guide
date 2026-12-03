"""Daylight for one floor of a new development, with Foton (GPU, checked against Radiance).

Framtiden Step 3 (2026-12-03). Runs in its own Python (.venv-foton, see
requirements.txt) so the Ladybug/Honeybee stack stays out of the backend's
environment; backend/newdev_daylight.py starts it as a subprocess:

    python foton_worker.py <spec.json> <out_dir>

Model, per design option:
  * every room on the floor (apartments, stairwells, corridors …) as a Honeybee room,
    from the Rhino model's room volumes; sensor grids (0.5 m, 0.8 m above the floor)
    in the apartments only;
  * the model's own windows on the room walls they sit in, with the option's glass
    (visible transmittance) and reveals as deep as the option's external wall;
  * the model's interior walls, kitchens and wardrobes as indoor shades;
  * outside: balconies, decks and canopies of every building, the other new houses,
    the existing buildings around the site, and the rest of this building above and
    below the floor. Trees are left out (Foton has no translucent foliage).
Results: daylight factor (CIE overcast sky) and the year's hourly illuminance from the
weather file, from which daylight autonomy (300 lx, half the daytime hours).
Progress lines "PROGRESS <done> <total>" go to stdout.
"""
from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path

import numpy as np
from ladybug_geometry.geometry3d import Face3D, Point3D, Polyface3D
from honeybee.aperture import Aperture
from honeybee.model import Model
from honeybee.room import Room
from honeybee.shade import Shade
from honeybee_radiance.modifier.material import Glass

GRID_M, SENSOR_H = 0.5, 0.8


def ccw(r):
    a = sum(r[i][0] * r[(i + 1) % len(r)][1] - r[(i + 1) % len(r)][0] * r[i][1] for i in range(len(r)))
    return r if a > 0 else r[::-1]


def clean(fs):
    """Drop slivers and repeated points: the GPU scene rejects degenerate triangles."""
    good = []
    for f in fs:
        try:
            f = f.remove_colinear_vertices(0.01)
        except Exception:  # noqa: BLE001
            continue
        if f.area > 0.005:
            good.append(f)
    return good


def _good_tri(a, b, c) -> bool:
    """A triangle the GPU scene accepts: real area, not a needle."""
    ab = (b.x - a.x, b.y - a.y, b.z - a.z); ac = (c.x - a.x, c.y - a.y, c.z - a.z)
    cx, cy, cz = ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]
    area = 0.5 * math.sqrt(cx * cx + cy * cy + cz * cz)
    longest = max(math.dist((a.x, a.y, a.z), (b.x, b.y, b.z)), math.dist((b.x, b.y, b.z), (c.x, c.y, c.z)), math.dist((a.x, a.y, a.z), (c.x, c.y, c.z)))
    return area > 1e-3 and area / max(longest, 1e-9) > 0.01


def shade_prism(ring, z0, z1):
    """A block of shading (a neighbour, a balcony, a wall): outline cleaned (repaired, simplified,
    slivers dropped) and its top and bottom split into well-shaped triangles, because the
    outlines of real buildings around a site often have near-collinear points that turn into
    degenerate triangles."""
    import shapely.geometry as sg
    poly = sg.Polygon([tuple(p) for p in ring]).buffer(0)
    if poly.geom_type == "MultiPolygon":
        poly = max(poly.geoms, key=lambda g: g.area)
    if poly.is_empty or poly.area < 0.05:
        return []
    poly = poly.simplify(0.03)
    if poly.is_empty or poly.geom_type != "Polygon" or poly.area < 0.05:
        return []
    r = ccw(list(poly.exterior.coords)[:-1])
    fs = prism(r, z0, z1)
    out = []
    for f in fs:
        if abs(f.normal.z) > 0.9 and len(f.vertices) > 4:
            m = f.triangulated_mesh3d
            for tri in m.faces:
                a, b, c = (m.vertices[i] for i in tri[:3])
                if _good_tri(a, b, c):
                    out.append(Face3D([a, b, c]))
        else:
            vs = f.vertices
            if len(vs) >= 3 and _good_tri(vs[0], vs[1], vs[2]):
                out.append(f)
    return out


def prism(ring, z0, z1):
    r = ccw([tuple(p) for p in ring])
    fs = [Face3D([Point3D(x, y, z1) for x, y in r]), Face3D([Point3D(x, y, z0) for x, y in r[::-1]])]
    for i in range(len(r)):
        (x1, y1), (x2, y2) = r[i], r[(i + 1) % len(r)]
        if math.hypot(x2 - x1, y2 - y1) > 0.02:
            fs.append(Face3D([Point3D(x1, y1, z0), Point3D(x2, y2, z0), Point3D(x2, y2, z1), Point3D(x1, y1, z1)]))
    return clean(fs)


def hull_if_twisted(ring):
    f = Face3D([Point3D(x, y, 0) for x, y in ring])
    if not f.is_self_intersecting:
        return ring
    import shapely.geometry as sg
    return list(sg.MultiPoint([tuple(p) for p in ring]).convex_hull.exterior.coords)[:-1]


def grid_angle(outline) -> float:
    """Direction of the outline's longest side, degrees from +x."""
    best, L = 0.0, 0.0
    for i in range(len(outline)):
        (x1, y1), (x2, y2) = outline[i], outline[(i + 1) % len(outline)]
        l = math.hypot(x2 - x1, y2 - y1)
        if l > L:
            L, best = l, math.degrees(math.atan2(y2 - y1, x2 - x1))
    return best


def build(spec: dict, opt: dict) -> tuple[Model, list[dict]]:
    b, fl = spec["building"], spec["floor"]
    zones = [(i, z) for i, z in enumerate(b["zones"]) if z.get("floor") == fl and len(z.get("ring") or []) >= 3]
    rooms, meta = [], []
    import shapely.geometry as sg
    from shapely.ops import unary_union as _union
    is_corr = lambda z: bool(__import__("re").search(r"korridor|corridor|hall", z.get("kind") or "", __import__("re").I))  # noqa: E731
    solid = _union([sg.Polygon([tuple(q) for q in z["ring"]]).buffer(0) for _, z in zones if not is_corr(z)])
    for i, z in zones:
        # Repair twisted outlines; corridors drawn over other rooms (entrance halls) keep only
        # their own part; slivers (< 1 m²) are left out.
        poly = sg.Polygon([tuple(q) for q in z["ring"]]).buffer(0)
        if is_corr(z) and not solid.is_empty:
            poly = poly.difference(solid).buffer(-0.03, join_style=2)   # a hair clear of its neighbours
        if poly.geom_type == "MultiPolygon":
            poly = max(poly.geoms, key=lambda g: g.area)
        if poly.is_empty or poly.area < 1.0 or len(poly.interiors):   # a hall wrapped round a room: left out
            continue
        ring = list(poly.simplify(0.01).exterior.coords)[:-1]
        try:
            r = Room.from_polyface3d(f"z{i}", Polyface3D.from_faces(prism(ring, z["z0"], z["z1"]), 0.01))
            if not r.geometry.is_solid or r.volume < 0.5:
                continue
        except Exception:  # noqa: BLE001 - a room that does not close: left out
            continue
        r.display_name = z["name"]
        rooms.append(r)
        meta.append({"id": f"z{i}", "zone_index": i, "name": z["name"], "kind": z["kind"], "m2": z.get("m2"),
                     # A home: an apartment volume of 15 m² or more (smaller ones are split-off
                     # parts of a flat, e.g. its entrance on another level).
                     "apartment": "ROK" in (z.get("kind") or "").upper() and (z.get("m2") or 0) >= 15})
    if not rooms:
        raise ValueError("No rooms on this floor.")
    z_lo, z_hi = min(r.geometry.min.z for r in rooms), max(r.geometry.max.z for r in rooms)

    glass = Glass.from_single_transmittance(f"glass_{int(opt['vt'] * 100)}", opt["vt"])
    wall_t = max(0.1, float(opt["wall_t"]))
    reveals: list[Face3D] = []
    # Windows: a model window whose line runs along a room wall (within 0.7 m: the room
    # outline is the wall's inner face, the window line its outer one) opens in that wall.
    wins = [w for w in b["windows"] if not w.get("attic") and w["z0"] < z_hi - 0.3 and w["z1"] > z_lo + 0.3]
    n_ap = 0
    for w in wins:
        (ax, ay), (bx, by) = w["line"]
        best = None
        for r in rooms:
            for f in r.faces:
                if abs(f.normal.z) > 0.1:
                    continue
                lo = [v for v in f.geometry.vertices if abs(v.z - f.geometry.min.z) < 0.01]
                if len(lo) < 2:
                    continue
                p, q = lo[0], lo[1]
                L = math.hypot(q.x - p.x, q.y - p.y)
                if L < 0.3:
                    continue
                ux, uy = (q.x - p.x) / L, (q.y - p.y) / L
                d = max(abs((ax - p.x) * -uy + (ay - p.y) * ux), abs((bx - p.x) * -uy + (by - p.y) * ux))
                t0, t1 = (ax - p.x) * ux + (ay - p.y) * uy, (bx - p.x) * ux + (by - p.y) * uy
                t0, t1 = max(min(t0, t1), 0.05), min(max(t0, t1), L - 0.05)
                if d < 0.7 and t1 - t0 > 0.2 and (best is None or d < best[0]):
                    best = (d, f, p, ux, uy, t0, t1)
        if not best:
            continue
        _, f, p, ux, uy, t0, t1 = best
        zb, zt = max(w["z0"], f.geometry.min.z + 0.05), min(w["z1"], f.geometry.max.z - 0.05)
        if zt - zb < 0.2:
            continue
        P = lambda t, z: Point3D(p.x + ux * t, p.y + uy * t, z)  # noqa: E731
        ap = Aperture(f"w{n_ap}", Face3D([P(t0, zb), P(t1, zb), P(t1, zt), P(t0, zt)]))
        ap.properties.radiance.modifier = glass
        try:
            f.add_aperture(ap)
        except Exception:  # noqa: BLE001
            continue
        n_ap += 1
        # Reveals: the opening's four sides, out through the wall's thickness.
        n = f.normal
        o = lambda pt: Point3D(pt.x + n.x * wall_t, pt.y + n.y * wall_t, pt.z)  # noqa: E731
        c = [P(t0, zb), P(t1, zb), P(t1, zt), P(t0, zt)]
        for k in range(4):
            a1, a2 = c[k], c[(k + 1) % 4]
            reveals.append(Face3D([a1, a2, o(a2), o(a1)]))

    # Interior walls and fittings: indoor shades of the room they stand in.
    k = 0
    for it in spec.get("interior") or []:
        if it.get("k") not in ("wall", "party", "storage", "kitchen", "shaft", "lift") or len(it["ring"]) < 3:
            continue
        cx = sum(q[0] for q in it["ring"]) / len(it["ring"]); cy = sum(q[1] for q in it["ring"]) / len(it["ring"])
        for r in rooms:
            if r.geometry.is_point_inside(Point3D(cx, cy, (r.geometry.min.z + r.geometry.max.z) / 2)):
                top = min(it["z1"], r.geometry.max.z - 0.01)
                for fg in shade_prism(it["ring"], max(it["z0"], r.geometry.min.z) + 0.01, top):
                    r.add_indoor_shade(Shade(f"i{k}", fg)); k += 1
                break

    shades: list[Shade] = [Shade(f"rv{j}", fg) for j, fg in enumerate(clean(reveals)) if _good_tri(*fg.vertices[:3])]
    add = lambda fs: shades.extend(Shade(f"s{len(shades)}", fg) for fg in fs)  # noqa: E731
    for a in spec.get("addons") or []:
        add(shade_prism(a["hull"], a["z0"], a["z1"]))
    for ob in spec.get("others") or []:
        add(shade_prism(ob["outline"], ob["z0"], ob["z1"]))
    for c in spec.get("context") or []:
        add(shade_prism(c["ring"], -1.0, max(3.0, c["height"])))
    # The rest of this building: storeys above and below the floor.
    out = b["outline"]
    if b["top"] > z_hi + 0.3:
        add(shade_prism(out, z_hi + 0.02, b["top"]))
    if z_lo > 0.3:
        add(shade_prism(out, 0.0, z_lo - 0.02))

    model = Model(f"daylight_{fl}", rooms, orphaned_shades=shades, units="Meters", tolerance=0.01, angle_tolerance=1)
    # Floor that is lived on: not under wardrobes, kitchen units, walls or shafts.
    import shapely.geometry as sg
    from shapely.prepared import prep
    from shapely.ops import unary_union
    blocked = [sg.Polygon(hull_if_twisted(it["ring"])).buffer(0) for it in spec.get("interior") or []
               if it.get("k") in ("wall", "party", "storage", "kitchen", "shaft", "lift", "liftcar", "flight", "landing")
               and len(it["ring"]) >= 3]
    blocked_p = prep(unary_union(blocked)) if blocked else None
    from honeybee_radiance.sensorgrid import SensorGrid
    from honeybee_radiance.sensor import Sensor
    # The grid runs along the building's walls (its longest outline side), not the file's axes.
    ang = grid_angle(b["outline"])
    ca, sa = math.cos(math.radians(ang)), math.sin(math.radians(ang))
    for r, m in zip(rooms, meta):
        if not m["apartment"]:
            continue
        # Points every GRID_M along and across the walls, half a step in from the room's edge.
        fl_poly = sg.Polygon([(v.x, v.y) for v in min((f for f in r.faces if f.normal.z < -0.9), key=lambda f: f.geometry.min.z).geometry.vertices]).buffer(0)
        z = r.geometry.min.z + SENSOR_H
        us = [x * ca + y * sa for x, y in fl_poly.exterior.coords]; vs = [-x * sa + y * ca for x, y in fl_poly.exterior.coords]
        pts = []
        u = min(us) + GRID_M / 2
        while u < max(us):
            v = min(vs) + GRID_M / 2
            while v < max(vs):
                x, y = u * ca - v * sa, u * sa + v * ca
                if fl_poly.contains(sg.Point(x, y)):
                    pts.append(Sensor((x, y, z), (0, 0, 1)))
                v += GRID_M
            u += GRID_M
        g = SensorGrid(r.identifier, pts) if pts else None
        if g:
            # Only points inside this room (Foton checks each sits in exactly one room) and not
            # under fittings.
            keep = [s for s in g.sensors if r.geometry.is_point_inside(Point3D(*s.pos))
                    and (blocked_p is None or not blocked_p.contains(sg.Point(s.pos[0], s.pos[1])))]
            g = SensorGrid(g.identifier, keep) if keep else None
        if g:
            g.identifier = r.identifier          # identical flats share a display name
            model.properties.radiance.add_sensor_grid(g)
            m["sensors"] = [[round(s.pos[0], 2), round(s.pos[1], 2)] for s in g.sensors]
    return model, meta


def main(spec_path: str, out_dir: str) -> None:
    from foton.honeybee import run_annual_daylight, run_daylight_factor
    spec = json.loads(Path(spec_path).read_text(encoding="utf-8"))
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    opts = spec["options"]
    total, done = len(opts) * 2, 0
    print(f"PROGRESS 0 {total}", flush=True)
    result: dict = {"floor": spec["floor"], "north_deg": spec["north_deg"], "options": {}, "grids": None, "timings": {},
                    "grid_angle_deg": round(grid_angle(spec["building"]["outline"]), 3), "grid_m": GRID_M}
    sun_hours = None
    # Once per run: the site, the year's solar sky, the sky patches and the sunny hours.
    import daylight_engine as de
    from daylight_engine.honeybee.annual import HoneybeeStudy
    from daylight_engine.honeybee.weather import wea_irradiance_arrays, wea_site
    from ladybug.wea import Wea
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from backend.newdev_daylight import patch_weights, sun_position
    wea = Wea.from_epw_file(spec["epw"])
    dn, dh, hrs = wea_irradiance_arrays(wea)
    lat, lon, tz = wea_site(wea)
    north = float(spec["north_deg"])
    Ms, _, _, _ = de.perez_sky_matrix(lat, lon, tz, dn, dh, basis="tregenza", north=north, hour_of_year=hrs, output="solar")
    S = Ms.mean(axis=2).astype(np.float32)                                     # (146 patches, 8760 h), W/sr/m²
    np.save(out / "solar_sky.npy", S.astype(np.float16))
    S_year = S.sum(axis=1)
    dirs = np.asarray(de.sky_patch_directions("reinhart-mf2"), dtype=np.float64)
    omega = np.asarray(de.sky_patch_solid_angles("reinhart-mf2"), dtype=np.float64)
    np.save(out / "patch_dirs.npy", dirs)
    hh = np.arange(8760)
    alt, az = sun_position(lat, lon, hh // 24 + 1, hh % 24 + 0.5, tz)
    sunny = (np.asarray(dn) >= 120) & (alt > 2)                                  # WMO: direct sun ≥ 120 W/m²
    W_sunny = patch_weights(dirs, alt[sunny], az[sunny], north)
    result.update(lat=lat, lon=lon, tz=tz, sunny_hours=int(sunny.sum()))
    for oi, opt in enumerate(opts):
        model, meta = build(spec, opt)
        if result["grids"] is None:
            result["grids"] = [m for m in meta if m.get("sensors")]
        hb = out / f"model_{oi}.hbjson"
        hb.write_text(json.dumps(model.to_dict()), encoding="utf-8")
        t = time.time()
        dfr = run_daylight_factor(model=str(hb), output_folder=str(out / f"df_{oi}"))
        done += 1; print(f"PROGRESS {done} {total}", flush=True)
        ann = run_annual_daylight(model=str(hb), wea=spec["epw"], output_folder=str(out / f"ann_{oi}"),
                                  north=float(spec["north_deg"]), export_illuminance=True)
        done += 1; print(f"PROGRESS {done} {total}", flush=True)
        result["timings"][opt["id"]] = round(time.time() - t, 1)
        df = {g.identifier: [round(float(v), 2) for v in g.values] for g in dfr.grids}
        da = {g.identifier: [round(float(v), 1) for v in g.da] for g in ann.grids}
        summ = {}
        for g in ann.grids:
            d = np.asarray(df.get(g.identifier, []), dtype=float)
            summ[g.identifier] = {"sda": round(float(g.sda), 1), "da_mean": round(float(np.mean(g.da)), 1),
                                  "df_mean": round(float(d.mean()), 2) if d.size else None,
                                  "df_median": round(float(np.median(d)), 2) if d.size else None,
                                  # Boverket: daylight factor >= 1.0 % over at least half the assessed area.
                                  "df_share_1pct": round(float((d >= 1.0).mean() * 100), 1) if d.size else None}
        # Sun hours and solar radiation from the same scene's light paths (2026-12-03):
        #  * direct only, on the fine (Reinhart, 578-patch) sky: how much of each sky patch a point
        #    sees through the windows → where the sun's patch is visible, the point is in sun;
        #  * all bounces, on the standard sky, combined with Foton's Perez sky in solar terms
        #    (W/m²) instead of light - checked: the light version reproduces Foton's lux exactly.
        st = HoneybeeStudy(str(hb))
        Ct, _, _ = st._coefficients(basis="tregenza", quality="final", direct_samples=256, maximum_samples=65536,
                                    maximum_bounces=8, scene_seed=0)
        Cd, _, _ = st._coefficients(basis="reinhart-mf2", quality="final", direct_samples=256, maximum_samples=0,
                                    maximum_bounces=0, scene_seed=0)
        full = omega * np.maximum(dirs[:, 2], 0) * float(opt["vt"])           # an unobstructed view of each patch
        F = np.where(full > 0, Cd.mean(axis=2) / np.where(full > 0, full, 1), 0)
        F = np.clip(F, 0, 1)
        np.save(out / f"sunfrac_{oi}.npy", np.round(F * 255).astype(np.uint8))
        # Glass passes less of the sun's heat than of its light: total solar transmittance taken as
        # 0.75 × light transmittance (typical low-e units; provisional).
        Crad = (Ct.mean(axis=2) * 0.75).astype(np.float32)
        np.save(out / f"rad_{oi}.npy", Crad)
        rad_year = Crad @ S_year / 1000                                              # kWh/m² a year
        sun_year = ((F.astype(np.float32) @ W_sunny.T) >= 0.5).sum(axis=1)          # hours of sun a year
        sun_h, rad = {}, {}
        a0 = 0
        for g in result["grids"]:
            n = len(g["sensors"])
            sun_h[g["id"]] = [int(v) for v in sun_year[a0:a0 + n]]
            rad[g["id"]] = [round(float(v), 1) for v in rad_year[a0:a0 + n]]
            summ.setdefault(g["id"], {})
            summ[g["id"]]["sun_hours_median"] = int(np.median(sun_year[a0:a0 + n])) if n else None
            summ[g["id"]]["rad_mean"] = round(float(rad_year[a0:a0 + n].mean()), 1) if n else None
            a0 += n
        result["options"][opt["id"]] = {"df": df, "da": da, "sun": sun_h, "rad": rad, "summary": summ}
        # The year's hourly illuminance, all grids stacked in grid order (float16: lux to ~0.1 %).
        res_dir = out / f"ann_{oi}" / "results"
        mats = [np.load(res_dir / "__static_apertures__" / "default" / "total" / f"{g['id']}.npy") for g in result["grids"]]
        np.save(out / f"ill_{oi}.npy", np.vstack(mats).astype(np.float16))
        if sun_hours is None:
            sun_hours = [float(x) for x in (res_dir / "sun-up-hours.txt").read_text().split()]
    result["sun_hours"] = sun_hours
    result["option_order"] = [o["id"] for o in opts]
    (out / "result.json").write_text(json.dumps(result), encoding="utf-8")
    # The per-run folders are only needed for the files kept above.
    import shutil
    for oi in range(len(opts)):
        for sub in (f"df_{oi}", f"ann_{oi}"):
            shutil.rmtree(out / sub, ignore_errors=True)
        (out / f"model_{oi}.hbjson").unlink(missing_ok=True)
    print("DONE", flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
