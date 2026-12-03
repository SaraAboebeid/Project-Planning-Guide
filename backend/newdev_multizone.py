"""Per-apartment EnergyPlus simulation for planned buildings (Framtiden Step 3,
2026-12-02).

One thermal zone per room volume of the architect's model (apartments,
stairwells, technical rooms; the attic when it is heated), with:
  - the real windows and glazed doors of each apartment, on the wall they sit in;
  - shading from the building's own balconies/canopies, the other new houses,
    the existing buildings around the site and the trees (seasonal transmittance);
  - the design option's own layer build-ups (wall, roof, ground slab) and
    windows, air leakage, ventilation and heat recovery;
  - Swedish user values (Sveby Brukarindata bostäder 2.0, the same constants as
    tools/idf/defaults.py): 35 m² per person at 80 W present 17-07, household
    electricity 21 kWh/m²·yr with 70 % as heat, Sveby's monthly profile.

Walls, floors and ceilings between zones are adiabatic: neighbours are heated
to about the same temperature, and the walls still store heat (thermal mass),
which is what matters for summer temperatures. Ground floors sit on the ground;
the top storey's ceiling faces a cold, ventilated attic (outdoor air, no sun).

Four runs per building and option ("scenarios"):
  year     - full year, heating to 21 °C (stairwells 18 °C): heating per zone and
             sun on the windows;
  summer   - May-September, windows closed: hours above 26 °C (the worst case);
  airing   - May-September, residents open windows when it is warmer inside
             than out and above 24 °C (about 3 air changes per hour);
  cooling  - May-September, ideal cooling to 26 °C: the cooling an apartment
             would need (with future-climate weather, the cooling of the future).
The summer runs bypass the heat recovery, as real units do; otherwise the
recovered heat warms the supply air all summer.

Railings and the other houses' balconies are left out of the shading (railings
are mostly see-through, and each one is a surface the shadow calculation has to
clip against every window: they made a run ten times slower).
"""
from __future__ import annotations

import math
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Optional

from shapely.geometry import Point, Polygon

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools" / "idf"))
import defaults as D  # noqa: E402  (Sveby constants shared with the other simulations)

EPLUS_DIR = Path(os.environ.get("ENERGYPLUS_DIR", r"C:\EnergyPlusV26-1-0"))
EPLUS_EXE = EPLUS_DIR / ("energyplus.exe" if os.name == "nt" else "energyplus")
IDF_VERSION = "26.1"

OVERHEAT_C = 26.0           # Folkhälsomyndigheten guide value for indoor (operative) temperature
APT_HEAT_C, STAIR_HEAT_C = 21.0, 18.0
COOL_C = 26.0
AIRING_ACH, AIRING_MIN_INDOOR_C = 3.0, 24.0
SHGC, VT = 0.5, 0.7         # triple glazing with low-e, typical
# Temperature of the ground under a heated, insulated slab, Jan..Dec (provisional).
GROUND_C = [15.0, 14.5, 14.5, 15.0, 16.0, 17.0, 18.0, 18.5, 18.0, 17.0, 16.0, 15.5]
CONTEXT_RADIUS_M, TREE_RADIUS_M = 80.0, 60.0
SCENARIOS = ("year", "summer", "airing", "cooling")

# Interior walls and floors by frame (thermal mass for the adiabatic surfaces).
INTERIOR = {
    "concrete": {"wall": [("concrete", 0.18, 1.7, 2350, 1000)], "floor": [("concrete", 0.25, 1.7, 2350, 1000)]},
    "clt": {"wall": [("gypsum", 0.025, 0.25, 710, 1000), ("clt", 0.10, 0.13, 465, 1600), ("gypsum", 0.025, 0.25, 710, 1000)],
            "floor": [("gypsum", 0.025, 0.25, 710, 1000), ("clt", 0.20, 0.13, 465, 1600), ("screed", 0.05, 1.4, 1750, 1000)]},
    "timber_frame": {"wall": [("gypsum", 0.026, 0.25, 710, 1000), ("mineral wool", 0.07, 0.037, 29, 850), ("gypsum", 0.026, 0.25, 710, 1000)],
                     "floor": [("gypsum", 0.013, 0.25, 710, 1000), ("mineral wool", 0.2, 0.037, 29, 850), ("particle board", 0.022, 0.13, 700, 1600)]},
}


def _f(x: float) -> str:
    return f"{x:.4f}".rstrip("0").rstrip(".") if abs(x) < 1e7 else str(x)


def _obj(kind: str, *fields) -> str:
    vals = ["" if v is None else (v if isinstance(v, str) else _f(float(v))) for v in fields]
    return f"{kind},\n  " + ",\n  ".join(vals) + ";\n"


def _ccw(ring: list) -> list:
    pts = [tuple(p) for p in ring]
    if len(pts) > 1 and math.dist(pts[0], pts[-1]) < 1e-6:
        pts = pts[:-1]
    a = sum(pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1] for i in range(len(pts)))
    return pts if a > 0 else pts[::-1]


def _safe(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_ .-]", "", s)[:90]


class Idf:
    def __init__(self):
        self.parts: list[str] = []

    def add(self, kind: str, *fields):
        self.parts.append(_obj(kind, *fields))

    def text(self) -> str:
        return "".join(self.parts)


def _materials(idf: Idf, cname: str, layers: list[tuple]) -> None:
    """layers: (name, thickness m, conductivity, density, specific heat), outside first."""
    names = []
    for i, (nm, t, k, rho, cp) in enumerate(layers):
        if t <= 0.0005:
            continue
        mn = f"{cname} L{i + 1} {_safe(nm)}"[:95]
        idf.add("Material", mn, "MediumRough", t, max(0.005, k), max(1.0, rho), max(100.0, cp), 0.9, 0.7, 0.7)
        names.append(mn)
    if not names:   # never an empty construction
        mn = f"{cname} placeholder"
        idf.add("Material", mn, "MediumRough", 0.1, 1.0, 1000, 1000, 0.9, 0.7, 0.7)
        names.append(mn)
    idf.add("Construction", cname, *names)


def build_idf(job: dict) -> tuple[str, dict]:
    """The EnergyPlus model for one building, one option, one scenario.

    job = {
      building: {name, zones[{name, kind, floor, attic, m2, ring, z0, z1}], windows[{line, z0, z1, door, attic}],
                 outline[[x,y]], addons[{kind, hull, z0, z1}], include_attic, zref},
      others:   [{outline, zref, eave, ridge, addons}],          # the other new houses, same frame
      context:  {buildings: [{ring, height}], trees: [{x, y, h, crown}]},   # model frame, ground = 0
      north_deg: float,                                          # the model's +y, clockwise from true north
      option:   {id, frame, layers: {wall, roof, floor: [[name, t, k, rho, cp]...]}, u_win,
                 infiltration_ach, ventilation_ach, heat_recovery},
      scenario: "year" | "airing" | "cooling",
    }
    Returns (idf text, zone map {zone id: {name, kind, floor, m2, heated}}).
    """
    b, opt, scen = job["building"], job["option"], job["scenario"]
    idf = Idf()
    idf.add("Version", IDF_VERSION)
    idf.add("SimulationControl", "No", "No", "No", "No", "Yes")
    idf.add("Building", _safe(b["name"]), job.get("north_deg", 0.0), "Suburbs", 0.04, 0.4, "FullExterior", 25, 6)
    idf.add("Timestep", 4)
    if scen not in SCENARIOS:
        raise ValueError(f"unknown scenario {scen}")
    if scen == "year":
        idf.add("RunPeriod", "Year", 1, 1, None, 12, 31, None, None, "Yes", "Yes", "No", "Yes", "Yes")
    else:
        idf.add("RunPeriod", "Summer", 5, 1, None, 9, 30, None, None, "Yes", "Yes", "No", "Yes", "Yes")
    idf.add("Site:GroundTemperature:BuildingSurface", *GROUND_C)
    idf.add("ShadowCalculation", "PolygonClipping", "Periodic", 20, 30000)
    idf.add("SurfaceConvectionAlgorithm:Inside", "TARP")
    idf.add("SurfaceConvectionAlgorithm:Outside", "DOE-2")
    idf.add("HeatBalanceAlgorithm", "ConductionTransferFunction")
    idf.add("GlobalGeometryRules", "UpperLeftCorner", "Counterclockwise", "World")
    for n, lo, hi, kind in (("Fraction", 0, 1, "Continuous"), ("Temperature", -60, 200, "Continuous"), ("Any", None, None, "Continuous"),
                            ("Control", 0, 4, "Discrete")):
        idf.add("ScheduleTypeLimits", n, lo, hi, kind)
    idf.add("Schedule:Constant", "AlwaysOn", "Fraction", 1)
    idf.add("Schedule:Constant", "Activity", "Any", D.SVEBY_PERSON_W)
    idf.add("Schedule:Constant", "DualControl", "Control", 4)
    idf.add("Schedule:Constant", "HeatApt", "Temperature", APT_HEAT_C)
    idf.add("Schedule:Constant", "HeatStair", "Temperature", STAIR_HEAT_C)
    idf.add("Schedule:Constant", "Cool", "Temperature", COOL_C if scen == "cooling" else 99)
    # People present 17:00-07:00 (Sveby 2.0).
    idf.add("Schedule:Compact", "Presence", "Fraction", "Through: 12/31", "For: AllDays",
            "Until: 07:00", 1, "Until: 17:00", 0, "Until: 24:00", 1)
    # Household electricity: Sveby's monthly shape, scaled to the annual figure.
    shape = D.SVEBY_HOUSEHOLD_EL_MONTHLY_W_M2
    days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    mean_w_m2 = D.SVEBY_HOUSEHOLD_EL_KWH_M2_YR * 1000 / 8760
    level = mean_w_m2 * max(shape) / (sum(s * d for s, d in zip(shape, days)) / 365)
    ends = ["1/31", "2/28", "3/31", "4/30", "5/31", "6/30", "7/31", "8/31", "9/30", "10/31", "11/30", "12/31"]
    comp = []
    for e, s in zip(ends, shape):
        comp += [f"Through: {e}", "For: AllDays", "Until: 24:00", s / max(shape)]
    idf.add("Schedule:Compact", "Household", "Fraction", *comp)
    # Deciduous trees: leaves May-October.
    idf.add("Schedule:Compact", "TreeTrans", "Fraction", "Through: 4/30", "For: AllDays", "Until: 24:00", 0.75,
            "Through: 10/31", "For: AllDays", "Until: 24:00", 0.3, "Through: 12/31", "For: AllDays", "Until: 24:00", 0.75)
    idf.add("Schedule:Constant", "RailingTrans", "Fraction", 0.5)

    # Constructions.
    lay = opt["layers"]
    _materials(idf, "ExtWall", [tuple(x) for x in lay["wall"]])
    _materials(idf, "Roof", [tuple(x) for x in lay["roof"]])
    _materials(idf, "GroundFloor", [tuple(x) for x in lay["floor"]])
    inter = INTERIOR.get(opt.get("frame") or "concrete", INTERIOR["concrete"])
    _materials(idf, "IntWall", inter["wall"])
    _materials(idf, "IntFloor", inter["floor"])
    idf.add("WindowMaterial:SimpleGlazingSystem", "Glazing", max(0.4, float(opt.get("u_win") or 0.9)), SHGC, VT)
    idf.add("Construction", "Window", "Glazing")

    footprint = Polygon(_ccw(b["outline"])).buffer(0)
    include_attic = bool(b.get("include_attic"))
    usable = [(i, z) for i, z in enumerate(b["zones"]) if z.get("ring") and len(z["ring"]) >= 3 and (not z.get("attic") or include_attic)]
    storey_floors = [z["floor"] for _, z in usable if z.get("floor") is not None]
    f_min, f_max = (min(storey_floors), max(storey_floors)) if storey_floors else (1, 1)
    # One apartment on its own (2026-12-02): the walls and floors between zones are
    # adiabatic, so simulating just that zone gives the same answer for it - in
    # seconds instead of the whole building's minutes.
    only = job.get("only_zone")
    if only is not None:
        usable = [(i, z) for i, z in usable if i == int(only)]
        if not usable:
            raise ValueError("That room cannot be simulated (no outline in the model).")
    north = float(job.get("north_deg") or 0.0)
    zone_map: dict[str, dict] = {}
    walls: list[dict] = []       # exterior walls, for placing windows

    for i, z in usable:
        zid = f"Z{i + 1:03d}"
        kind = z.get("kind") or ""
        apt = bool(re.search(r"ROK|rok", kind))
        stair = bool(re.search(r"trapp|stair", kind, re.I))
        heated = apt or not z.get("attic") or include_attic
        zone_map[zid] = {"name": z["name"], "kind": kind, "floor": z.get("floor"), "attic": bool(z.get("attic")),
                         "m2": z.get("m2"), "apartment": apt, "heated": heated, "index": i,
                         # what the one-zone RC model needs, from the same geometry
                         "geom": {"floor_m2": round(Polygon(_ccw(z["ring"])).area, 2), "height_m": round(float(z["z1"]) - float(z["z0"]), 2),
                                  "ext_wall_m2": 0.0, "ground": None, "roof": None}}
        idf.add("Zone", zid, 0, 0, 0, 0, 1, 1, "autocalculate", "autocalculate")
        ring = _ccw(z["ring"])
        z0, z1 = float(z["z0"]), float(z["z1"])
        n = len(ring)
        # The roof is over the attic when it is heated, else over the top storey.
        top = bool(z.get("attic")) if include_attic else z.get("floor") == f_max
        bottom = z.get("floor") == f_min
        zone_map[zid]["geom"]["ground"], zone_map[zid]["geom"]["roof"] = bool(bottom), bool(top)
        # Floor (viewed from below: clockwise from above) and ceiling.
        idf.add("BuildingSurface:Detailed", f"{zid} Floor", "Floor", "GroundFloor" if bottom else "IntFloor", zid, None,
                "Ground" if bottom else "Adiabatic", None, "NoSun", "NoWind", "autocalculate", n,
                *[c for p in ring[::-1] for c in (p[0], p[1], z0)])
        idf.add("BuildingSurface:Detailed", f"{zid} Ceiling", "Roof" if top else "Ceiling", "Roof" if top else "IntFloor", zid, None,
                "Outdoors" if top else "Adiabatic", None, "NoSun", "NoWind" if not top else "WindExposed", "autocalculate", n,
                *[c for p in ring for c in (p[0], p[1], z1)])
        for k in range(n):
            a, c = ring[k], ring[(k + 1) % n]
            L = math.dist(a, c)
            if L < 0.05:
                continue
            nx, ny = (c[1] - a[1]) / L, -(c[0] - a[0]) / L          # outward (right of a→c in a CCW ring)
            mid = ((a[0] + c[0]) / 2, (a[1] + c[1]) / 2)
            probe = Point(mid[0] + nx * 0.8, mid[1] + ny * 0.8)
            exterior = not footprint.buffer(-0.05).contains(probe)
            name = f"{zid} W{k + 1}"
            idf.add("BuildingSurface:Detailed", name, "Wall", "ExtWall" if exterior else "IntWall", zid, None,
                    "Outdoors" if exterior else "Adiabatic", None, "SunExposed" if exterior else "NoSun",
                    "WindExposed" if exterior else "NoWind", "autocalculate", 4,
                    a[0], a[1], z1, a[0], a[1], z0, c[0], c[1], z0, c[0], c[1], z1)
            if exterior:
                # Compass direction the wall faces: model angle of the outward normal + the model's turn.
                compass = (math.degrees(math.atan2(nx, ny)) + north) % 360
                walls.append({"name": name, "zid": zid, "a": a, "c": c, "L": L, "z0": z0, "z1": z1, "used": [], "compass": compass})
                zone_map[zid]["geom"]["ext_wall_m2"] += L * (z1 - z0)

    # Windows: each onto the exterior wall it sits in.
    placed, unplaced = 0, 0
    win_map: dict[str, str] = {}
    win_info: dict[str, dict] = {}
    for j, w in enumerate(b.get("windows") or []):
        if w.get("attic") and not include_attic:
            continue
        (p, q) = w["line"]
        m = ((p[0] + q[0]) / 2, (p[1] + q[1]) / 2)
        dlen = math.dist(p, q) or 1
        d = ((q[0] - p[0]) / dlen, (q[1] - p[1]) / dlen)
        best, bd = None, 1e9
        for wl in walls:
            if w["z1"] <= wl["z0"] + 0.1 or w["z0"] >= wl["z1"] - 0.1:
                continue
            e = ((wl["c"][0] - wl["a"][0]) / wl["L"], (wl["c"][1] - wl["a"][1]) / wl["L"])
            if abs(d[0] * e[1] - d[1] * e[0]) > 0.26:      # not parallel (> 15°)
                continue
            t = (m[0] - wl["a"][0]) * e[0] + (m[1] - wl["a"][1]) * e[1]
            if t < -0.2 or t > wl["L"] + 0.2:
                continue
            dist = abs((m[0] - wl["a"][0]) * e[1] - (m[1] - wl["a"][1]) * e[0])
            if dist < 0.9 and dist < bd:
                best, bd = (wl, e), dist
        if not best:
            unplaced += 1
            continue
        wl, e = best
        tp = (p[0] - wl["a"][0]) * e[0] + (p[1] - wl["a"][1]) * e[1]
        tq = (q[0] - wl["a"][0]) * e[0] + (q[1] - wl["a"][1]) * e[1]
        s0, s1 = max(0.05, min(tp, tq)), min(wl["L"] - 0.05, max(tp, tq))
        zs, ze = max(wl["z0"] + 0.05, w["z0"]), min(wl["z1"] - 0.05, w["z1"])
        if s1 - s0 < 0.2 or ze - zs < 0.3 or any(s0 < u1 and s1 > u0 for u0, u1 in wl["used"]):
            unplaced += 1
            continue
        wl["used"].append((s0 - 0.02, s1 + 0.02))
        P = lambda s: (wl["a"][0] + e[0] * s, wl["a"][1] + e[1] * s)  # noqa: E731
        A, B = P(s0), P(s1)
        wn = f"{wl['zid']} Win{j + 1}"
        idf.add("FenestrationSurface:Detailed", wn, "Window", "Window", wl["name"], None, "autocalculate", None, 1, 4,
                A[0], A[1], ze, A[0], A[1], zs, B[0], B[1], zs, B[0], B[1], ze)
        win_map[wn] = wl["zid"]
        win_info[wn] = {"area": round((s1 - s0) * (ze - zs), 3), "compass": round(wl["compass"], 1)}
        placed += 1

    # Shading: own balconies / canopies / railings, other houses, existing buildings, trees.
    sh = 0
    def shade(name, pts3, trans=None):
        nonlocal sh
        sh += 1
        idf.add("Shading:Building:Detailed", f"S{sh} {name}"[:90], trans, len(pts3), *[c for p in pts3 for c in p])

    def flat(hull, z, name, trans=None):
        h = _ccw(hull)
        if len(h) >= 3:
            shade(name, [(x, y, z) for x, y in h], trans)

    def walls_of(ring, z0, z1, name, trans=None):
        r = _ccw(ring)
        for k in range(len(r)):
            a, c = r[k], r[(k + 1) % len(r)]
            if math.dist(a, c) > 0.3:
                shade(name, [(a[0], a[1], z1), (a[0], a[1], z0), (c[0], c[1], z0), (c[0], c[1], z1)], trans)

    for ad in b.get("addons") or []:
        if ad["kind"] != "railing":            # balconies, decks and canopies over the windows below
            flat(ad["hull"], ad["z1"], ad["kind"])
    zref = float(b.get("zref") or 0)
    for o in job.get("others") or []:          # the other new houses, as volumes
        dz = float(o.get("zref") or zref) - zref
        eave = float(o.get("eave") or 15) + dz
        walls_of(o["outline"], dz, eave, "house")
        flat(o["outline"], eave, "house roof")
    cx, cy = footprint.centroid.x, footprint.centroid.y
    ctx = job.get("context") or {}
    for cb in ctx.get("buildings") or []:
        ring = cb.get("ring") or []
        if len(ring) < 3:
            continue
        px, py = sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)
        if math.hypot(px - cx, py - cy) > CONTEXT_RADIUS_M:
            continue
        h = float(cb.get("height") or 9)
        walls_of(ring, 0, h, "existing")
        flat(ring, h, "existing roof")
    for t in ctx.get("trees") or []:
        if math.hypot(t["x"] - cx, t["y"] - cy) > TREE_RADIUS_M or t["h"] < 2:
            continue
        r = max(1.0, min(6.0, t.get("crown") or 2.5))
        sq = [(t["x"] - r, t["y"] - r), (t["x"] + r, t["y"] - r), (t["x"] + r, t["y"] + r), (t["x"] - r, t["y"] + r)]
        bot = max(1.5, t["h"] - 2.2 * r)
        walls_of(sq, bot, t["h"], "tree", "TreeTrans")
        flat(sq, t["h"], "tree top", "TreeTrans")

    # People, household electricity, air leakage, ventilation with heat recovery, heating (and cooling).
    vent_m3s_m2 = float(opt.get("ventilation_ach") or 0.5) * 2.5 / 3600
    # Heat recovery in the heating year only; summer runs bypass it.
    hr = float(opt.get("heat_recovery") or 0) if scen == "year" else 0.0
    for zid, zm in zone_map.items():
        if not zm["heated"]:
            continue
        m2 = float(zm["m2"] or 30)
        if zm["apartment"]:
            idf.add("People", f"{zid} People", zid, "Presence", "People", m2 / D.SE_HOME_M2_PER_PERSON, None, None, 0.3,
                    D.SVEBY_PERSON_SENSIBLE_FRACTION, "Activity")
            idf.add("ElectricEquipment", f"{zid} Household", zid, "Household", "EquipmentLevel", level * m2, None, None, 0, 0.3,
                    1 - D.SVEBY_HOUSEHOLD_EL_HEAT_FRACTION, "Household")
        idf.add("ZoneInfiltration:DesignFlowRate", f"{zid} Leakage", zid, "AlwaysOn", "AirChanges/Hour", None, None, None,
                float(opt.get("infiltration_ach") or 0.1), 1, 0, 0, 0)
        # Mechanical ventilation as outdoor air straight into the zone. (Through the
        # ideal-load system it would arrive at room temperature, so summer air
        # could never cool a flat.) Heat recovery: only the unrecovered share of
        # the air is a heat loss - in the heating year; summer runs bypass it.
        idf.add("ZoneVentilation:DesignFlowRate", f"{zid} Mech", zid, "AlwaysOn", "Flow/Area", None, vent_m3s_m2 * (1 - hr),
                None, None, "Balanced", 0, 1, 1, 0, 0, 0, -100, None, 100, None, -100, None, -100, None, 100, None, 40)
        idf.add("ZoneHVAC:IdealLoadsAirSystem", f"{zid} Ideal", None, f"{zid} Inlet", None, None, 50, 13, 0.015, 0.009,
                "NoLimit", None, None, "NoLimit", None, None,       # no cooling unless its setpoint (26 °C) is on
                None, None, "None", None, "None", None, None, "None", "NoEconomizer", "None", 0, 0)
        idf.add("ZoneHVAC:EquipmentList", f"{zid} Equip", "SequentialLoad", "ZoneHVAC:IdealLoadsAirSystem", f"{zid} Ideal", 1, 1, None, None)
        idf.add("ZoneHVAC:EquipmentConnections", zid, f"{zid} Equip", f"{zid} Inlet", None, f"{zid} Node", f"{zid} Return")
        idf.add("ThermostatSetpoint:DualSetpoint", f"{zid} SP", "HeatApt" if zm["apartment"] else "HeatStair", "Cool")
        idf.add("ZoneControl:Thermostat", f"{zid} Tstat", zid, "DualControl", "ThermostatSetpoint:DualSetpoint", f"{zid} SP")
        if scen == "airing" and zm["apartment"]:
            idf.add("ZoneVentilation:DesignFlowRate", f"{zid} Airing", zid, "AlwaysOn", "AirChanges/Hour", None, None, None,
                    AIRING_ACH, "Natural", 0, 1, 1, 0, 0, 0, AIRING_MIN_INDOOR_C, None, 100, None, 1, None, 12, None, 100, None, 40)

    idf.add("Output:SQLite", "SimpleAndTabular")
    idf.add("Output:Variable", "*", "Zone Operative Temperature", "Hourly")
    idf.add("Output:Variable", "Environment", "Site Outdoor Air Drybulb Temperature", "Hourly")
    idf.add("Output:Variable", "*", "Zone Ideal Loads Supply Air Total Heating Energy", "Monthly")
    idf.add("Output:Variable", "*", "Zone Ideal Loads Supply Air Total Cooling Energy", "Monthly")
    if scen == "year":
        for wn in win_map:
            idf.add("Output:Variable", wn, "Surface Outside Face Sunlit Fraction", "Hourly")
            idf.add("Output:Variable", wn, "Surface Outside Face Incident Solar Radiation Rate per Area", "Monthly")
    idf.add("Output:Diagnostics", "DisplayExtraWarnings")
    meta = {"zones": zone_map, "windows": win_map, "win_info": win_info, "placed_windows": placed, "unplaced_windows": unplaced, "shading_surfaces": sh}
    return idf.text(), meta


def run(job: dict, epw: str, keep_dir: Optional[str] = None, timeout_s: int = 1800) -> dict:
    """Build, run and read one model. Returns per-zone results."""
    text, meta = build_idf(job)
    work = Path(keep_dir) if keep_dir else Path(tempfile.mkdtemp(prefix="ndmz_"))
    work.mkdir(parents=True, exist_ok=True)
    (work / "in.idf").write_text(text, encoding="utf-8")
    proc = subprocess.run([str(EPLUS_EXE), "-w", epw, "-d", str(work), str(work / "in.idf")],
                          capture_output=True, text=True, timeout=timeout_s)
    err = (work / "eplusout.err").read_text(encoding="utf-8", errors="replace") if (work / "eplusout.err").exists() else ""
    sql = work / "eplusout.sql"
    if proc.returncode != 0 or not sql.exists():
        fatal = [ln for ln in err.splitlines() if "** Severe" in ln or "**  Fatal" in ln][:8]
        raise RuntimeError("EnergyPlus failed: " + (" | ".join(fatal) or proc.stdout[-400:]))
    out = _read(sql, meta, job["scenario"])
    out["warnings"] = sum(1 for ln in err.splitlines() if "** Warning" in ln)
    if not keep_dir:
        shutil.rmtree(work, ignore_errors=True)
    return out


def _read(sql: Path, meta: dict, scen: str) -> dict:
    con = sqlite3.connect(str(sql))
    cur = con.cursor()
    dic = {(k, n, f): i for i, k, n, f in cur.execute(
        "SELECT ReportDataDictionaryIndex, KeyValue, Name, ReportingFrequency FROM ReportDataDictionary")}
    times = {ti: (mo, dy, hr) for ti, mo, dy, hr in cur.execute("SELECT TimeIndex, Month, Day, Hour FROM Time")}

    def series(key: str, name: str, freq: str) -> list[tuple]:
        idx = dic.get((key.upper(), name, freq)) or dic.get((key, name, freq))
        if idx is None:
            return []
        return [(times.get(t), v) for t, v in cur.execute(
            "SELECT TimeIndex, Value FROM ReportData WHERE ReportDataDictionaryIndex=? ORDER BY TimeIndex", (idx,))]

    # One week for the "how it feels" charts, the same for every zone and run with
    # this weather: the warmest week (summer runs) or the coldest (the year run).
    outdoor_s = series("Environment", "Site Outdoor Air Drybulb Temperature", "Hourly")
    outdoor = [v for _, v in outdoor_s]
    week = None
    if len(outdoor) >= 168:
        means = {s: sum(outdoor[s:s + 168]) for s in range(0, len(outdoor) - 168, 24)}
        wk = (min if scen == "year" else max)(means, key=means.get)
        week = {"start": outdoor_s[wk][0], "index": wk, "outdoor": [round(v, 1) for v in outdoor[wk:wk + 168]]}

    zones = {}
    for zid, zm in meta["zones"].items():
        top = series(zid, "Zone Operative Temperature", "Hourly")
        temps = [v for _, v in top]
        heat = series(f"{zid} IDEAL", "Zone Ideal Loads Supply Air Total Heating Energy", "Monthly")
        cool = series(f"{zid} IDEAL", "Zone Ideal Loads Supply Air Total Cooling Energy", "Monthly")
        r = {"hours_over_26": sum(1 for v in temps if v > OVERHEAT_C), "hours_over_27": sum(1 for v in temps if v > OVERHEAT_C + 1),
             "max_c": round(max(temps), 1) if temps else None, "mean_c": round(sum(temps) / len(temps), 1) if temps else None}
        if week and len(temps) >= week["index"] + 168:
            r["week"] = [round(v, 1) for v in temps[week["index"]:week["index"] + 168]]
        if scen == "year":
            r["heating_kwh"] = round(sum(v for _, v in heat) / 3.6e6, 1)
            r["heating_monthly_kwh"] = [round(v / 3.6e6, 1) for _, v in heat]
        if scen == "cooling":
            r["cooling_kwh"] = round(sum(v for _, v in cool) / 3.6e6, 1)
        zones[zid] = r
    if scen == "year":
        for wn, zid in meta["windows"].items():
            sun = [v for _, v in series(wn, "Surface Outside Face Sunlit Fraction", "Hourly")]
            rad = [v for _, v in series(wn, "Surface Outside Face Incident Solar Radiation Rate per Area", "Monthly")]
            if not sun:
                continue
            # Hours with the window at least half in sun; and on the spring equinox (20 March).
            eq = [v for (t, v) in series(wn, "Surface Outside Face Sunlit Fraction", "Hourly") if t and t[0] == 3 and t[1] == 20]
            z = zones[zid].setdefault("windows", [])
            z.append({**meta["win_info"].get(wn, {}),
                      "sun_hours_year": sum(1 for v in sun if v >= 0.5), "sun_hours_equinox": sum(1 for v in eq if v >= 0.5),
                      "radiation_kwh_m2": round(sum(v * h for v, h in zip(rad, [744, 672, 744, 720, 744, 720, 744, 744, 720, 744, 720, 744])) / 1000, 0)})
    con.close()
    return {"zones": zones, "week": ({k: v for k, v in week.items() if k != "index"} if week else None),
            "meta": {k: v for k, v in meta.items() if k not in ("windows", "win_info")}}


# ── All options × buildings × scenarios, in parallel, cached ────────────────────
CACHE_DIR = ROOT / "data" / "newdev_units"


def _merge(runs: dict) -> dict:
    """One record per zone from the four runs."""
    year = runs.get("year") or {}
    meta = year.get("meta") or next(iter(runs.values()))["meta"]
    out = []
    for zid, zm in meta["zones"].items():
        y = (year.get("zones") or {}).get(zid, {})
        s = (runs.get("summer") or {}).get("zones", {}).get(zid, {})
        a = (runs.get("airing") or {}).get("zones", {}).get(zid, {})
        c = (runs.get("cooling") or {}).get("zones", {}).get(zid, {})
        m2 = float(zm.get("m2") or 0) or None
        wins = y.get("windows") or []
        out.append({
            "id": zid, **{k: zm[k] for k in ("name", "kind", "floor", "attic", "m2", "apartment")},
            "heating_kwh": y.get("heating_kwh"), "heating_kwh_m2": round(y["heating_kwh"] / m2, 1) if m2 and y.get("heating_kwh") is not None else None,
            "heating_monthly_kwh": y.get("heating_monthly_kwh"),
            "hours_over_26_closed": s.get("hours_over_26"), "max_c_closed": s.get("max_c"),
            "hours_over_26_airing": a.get("hours_over_26"), "hours_over_27_airing": a.get("hours_over_27"), "max_c_airing": a.get("max_c"),
            "cooling_kwh": c.get("cooling_kwh"), "cooling_kwh_m2": round(c["cooling_kwh"] / m2, 1) if m2 and c.get("cooling_kwh") is not None else None,
            "windows": len(wins),
            "sun_hours_equinox": max((w["sun_hours_equinox"] for w in wins), default=None),
            "sun_hours_year": max((w["sun_hours_year"] for w in wins), default=None),
            "window_radiation_kwh_m2": round(sum(w["radiation_kwh_m2"] for w in wins) / len(wins)) if wins else None,
            "week_winter": y.get("week"), "week_summer_closed": s.get("week"), "week_summer_airing": a.get("week"),
        })
    return {"zones": out,
            "weeks": {"winter": (year.get("week") or None), "summer": ((runs.get("airing") or runs.get("summer") or {}).get("week"))},
            "windows_placed": meta.get("placed_windows"), "windows_unplaced": meta.get("unplaced_windows")}


# ── One apartment: EnergyPlus + EPSM RC side by side ────────────────────────────
# Thermal mass per m² of floor for the one-zone RC model, ISO 13790 Table 12
# classes by frame: concrete "heavy", CLT "medium", light timber frame "light".
RC_CAPACITANCE = {"concrete": 260_000.0, "clt": 165_000.0, "timber_frame": 110_000.0}
SUMMER = slice(sum([31, 28, 31, 30]) * 24, sum([31, 28, 31, 30, 31, 30, 31, 31, 30]) * 24)   # 1 May - 30 Sep


def _compass4(deg: float) -> str:
    return ("north", "east", "south", "west")[int(((deg % 360) + 45) // 90) % 4]


def rc_apartment(geom: dict, windows: list[dict], option: dict, epw: str, m2: float) -> dict:
    """EPSM's 5R1C RC model for one apartment with exactly the EnergyPlus zone's
    exposed walls, windows by direction, roof and ground. It cannot see shading
    geometry: each direction's sun is reduced by the share EnergyPlus found
    reaching that direction's windows (balconies, the other houses, surroundings,
    trees), compared with the unshaded sun on the same direction."""
    import warnings
    import numpy as np
    from epsm_rc import Building5R1C
    from backend import rc_engine as RC

    w = RC._weather(str(epw))
    u = option.get("u") or {}
    win_by = {o: 0.0 for o in RC.ORIENTS}
    shaded_kwh = {o: 0.0 for o in RC.ORIENTS}
    for x in windows:
        o = _compass4(x.get("compass", 0.0))
        win_by[o] += float(x.get("area") or 0)
        shaded_kwh[o] += float(x.get("area") or 0) * float(x.get("radiation_kwh_m2") or 0)
    shading = {}
    for o in RC.ORIENTS:
        free = float(w["win"][o].sum()) / 1000.0           # unshaded sun on 1 m² facing o, kWh/yr
        shading[o] = round(max(0.05, min(1.0, (shaded_kwh[o] / win_by[o]) / free)), 2) if win_by[o] > 0 and free > 0 else 1.0
    window_area = sum(win_by.values())
    area = float(geom.get("floor_m2") or m2 or 50)
    h = float(geom.get("height_m") or 2.5)
    presence = RC._day_pattern_hourly(D.SVEBY_PRESENCE_PATTERN)
    shape = D.SVEBY_HOUSEHOLD_EL_MONTHLY_W_M2
    frac = [s / max(shape) for s in shape]
    full_load_h = sum(f * d * 24 for f, d in zip(frac, RC._MONTH_DAYS))
    equip_w = D.SVEBY_HOUSEHOLD_EL_KWH_M2_YR * area * 1000.0 / full_load_h * RC._monthly_hourly(frac)
    gains = area / D.SE_HOME_M2_PER_PERSON * D.SVEBY_PERSON_W * D.SVEBY_PERSON_SENSIBLE_FRACTION * presence \
        + equip_w * D.SVEBY_HOUSEHOLD_EL_HEAT_FRACTION
    t_out = w["t_out"]
    ext_wall = max(0.0, float(geom.get("ext_wall_m2") or 0) - window_area)

    def model(hr: float, t_cool: float, airing: bool):
        b = Building5R1C(
            floor_area_m2=area, thermal_capacitance_j_m2k=RC_CAPACITANCE.get(option.get("frame") or "concrete", 260_000.0),
            u_walls=float(u.get("wall") or 0.2), u_roof=float(u.get("roof") or 0.15), u_floor=float(u.get("floor") or 0.2),
            u_windows=float(option.get("u_win") or 0.9),
            wall_area_m2=ext_wall, roof_area_m2=area if geom.get("roof") else 0.0,
            floor_area_ground_m2=area if geom.get("ground") else 0.0, window_area_m2=window_area,
            window_area_north=win_by["north"], window_area_east=win_by["east"], window_area_south=win_by["south"], window_area_west=win_by["west"],
            building_height_m=h, ceiling_height_m=h,
            ach_infiltration=float(option.get("infiltration_ach") or 0.1), ach_ventilation=float(option.get("ventilation_ach") or 0.5),
            heat_recovery_efficiency=hr, g_value=SHGC, frame_factor=1.0,
            t_set_heating=APT_HEAT_C, t_set_cooling=t_cool,
            ventilation_behaviour=1.0 if airing else 0.0, ach_window_open=AIRING_ACH,
            # The option's floor U already includes the ground under it (ISO 13370),
            # so it works against the year's mean outdoor temperature (as rc_engine).
            ground_temps_monthly=[float(t_out.mean())] * 12, latitude=w["lat"], longitude=w["lon"],
        )
        solar = sum(w["win"][o] * win_by[o] * shading[o] for o in RC.ORIENTS) * SHGC * b.non_perpendicular_incidence_factor
        opaque = 0.7 * (w["wall"] * ext_wall * float(u.get("wall") or 0.2))
        return b, solar, opaque

    def run(hr: float, t_cool: float, airing: bool, cool: bool):
        b, solar, opaque = model(hr, t_cool, airing)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return b.simulate(t_outdoor=t_out, solar_gains=solar, internal_gains=gains, solar_gains_opaque=opaque,
                              dt_hours=1.0, max_cooling_power=np.inf if cool else 0.0)

    year = run(float(option.get("heat_recovery") or 0), 99.0, False, False)           # heating year, heat recovery on
    closed = run(0.0, 99.0, False, False)                                                # summer bypass, windows shut
    airing = run(0.0, AIRING_MIN_INDOOR_C, True, False)                                  # open windows above 24 °C
    cooling = run(0.0, COOL_C, False, True)                                              # cool to 26 °C
    heat = np.maximum(np.asarray(year["heating_demand"], dtype=float), 0.0).sum() / 1000.0
    cool = np.maximum(-np.asarray(cooling["heating_demand"], dtype=float)[SUMMER], 0.0).sum() / 1000.0
    t_cl = np.asarray(closed["t_operative"], dtype=float)[SUMMER]
    t_ai = np.asarray(airing["t_operative"], dtype=float)[SUMMER]
    return {
        "engine": "EPSM RC 5R1C (one zone)",
        "heating_kwh_m2": round(heat / area, 1),
        "hours_over_26_closed": int((t_cl > OVERHEAT_C).sum()), "max_c_closed": round(float(t_cl.max()), 1),
        "hours_over_26_airing": int((t_ai > OVERHEAT_C).sum()), "max_c_airing": round(float(t_ai.max()), 1),
        "cooling_kwh_m2": round(cool / area, 1),
        "inputs": {"floor_m2": round(area, 1), "exposed_wall_m2": round(ext_wall, 1), "window_m2": round(window_area, 1),
                   "window_by_direction": {k: round(v, 1) for k, v in win_by.items()}, "sun_reaching_windows": shading,
                   "ground": bool(geom.get("ground")), "roof": bool(geom.get("roof")),
                   "thermal_mass_j_m2k": RC_CAPACITANCE.get(option.get("frame") or "concrete", 260_000.0)},
    }


def run_apartment(payload: dict, epw: str, building_id: str, zone_index: int, progress=None) -> dict:
    """Every option × the four EnergyPlus runs for one zone, in parallel, then the
    RC model for the same zone and option."""
    from concurrent.futures import ThreadPoolExecutor, as_completed
    blds = payload["buildings"]
    b = next(x for x in blds if x["id"] == building_id)
    others = [{"outline": o["outline"], "zref": o.get("zref"), "eave": o.get("eave")} for o in blds if o["id"] != building_id]
    tasks = [(opt, scen, {"building": b, "others": others, "context": payload.get("context") or {}, "only_zone": zone_index,
                          "north_deg": payload.get("north_deg", 0.0), "option": opt, "scenario": scen})
             for opt in payload["options"] for scen in SCENARIOS]
    runs: dict = {}
    errors: list[str] = []
    done = 0
    with ThreadPoolExecutor(max_workers=max(1, (os.cpu_count() or 2) - 1)) as ex:
        futs = {ex.submit(run, job, epw): (opt["id"], scen) for opt, scen, job in tasks}
        for f in as_completed(futs):
            oid, scen = futs[f]
            try:
                runs.setdefault(oid, {})[scen] = f.result()
            except Exception as e:  # noqa: BLE001
                errors.append(f"{oid}/{scen}: {e}")
            done += 1
            if progress:
                progress(done, len(tasks) + len(payload["options"]))
    out = {}
    for opt in payload["options"]:
        r = runs.get(opt["id"])
        if not r:
            continue
        merged = _merge(r)
        zone = merged["zones"][0] if merged["zones"] else None
        year = (r.get("year") or {})
        zid = next(iter((year.get("meta") or {}).get("zones", {})), None)
        zm = (year.get("meta") or {}).get("zones", {}).get(zid, {}) if zid else {}
        wins = ((year.get("zones") or {}).get(zid) or {}).get("windows") or []
        rc = None
        if zm.get("geom"):
            try:
                rc = rc_apartment(zm["geom"], wins, opt, epw, float(zm.get("m2") or 0))
            except Exception as e:  # noqa: BLE001
                errors.append(f"{opt['id']}/rc: {e}")
        if progress:
            done += 1
            progress(done, len(tasks) + len(payload["options"]))
        out[opt["id"]] = {"ep": zone, "rc": rc, "weeks": merged["weeks"]}
    return {"results": out, "errors": errors, "building_id": building_id, "zone_index": zone_index}


def run_all(payload: dict, epw: str, progress=None) -> dict:
    """payload = {buildings: [...], others built from them, context, north_deg, options: [...]}.
    Results {option id: {building id: merged}} - every run in parallel."""
    from concurrent.futures import ThreadPoolExecutor, as_completed
    blds = payload["buildings"]
    tasks = []
    for opt in payload["options"]:
        for b in blds:
            others = [{"outline": o["outline"], "zref": o.get("zref"), "eave": o.get("eave")} for o in blds if o["id"] != b["id"]]
            for scen in SCENARIOS:
                tasks.append((opt["id"], b["id"], scen, {
                    "building": b, "others": others, "context": payload.get("context") or {},
                    "north_deg": payload.get("north_deg", 0.0), "option": opt, "scenario": scen}))
    # Biggest first: the year runs of the buildings with most zones.
    tasks.sort(key=lambda t: -(len(t[3]["building"]["zones"]) * (3 if t[2] == "year" else 1)))
    results: dict = {}
    errors: list[str] = []
    done = 0
    workers = max(1, (os.cpu_count() or 2) - 1)
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(run, job, epw): (oid, bid, scen) for oid, bid, scen, job in tasks}
        for f in as_completed(futs):
            oid, bid, scen = futs[f]
            try:
                results.setdefault(oid, {}).setdefault(bid, {})[scen] = f.result()
            except Exception as e:  # noqa: BLE001 - one failed run must not lose the rest
                errors.append(f"{oid}/{bid}/{scen}: {e}")
            done += 1
            if progress:
                progress(done, len(tasks))
    merged = {oid: {bid: _merge(r) for bid, r in per_b.items() if r} for oid, per_b in results.items()}
    return {"results": merged, "errors": errors, "runs": len(tasks)}
