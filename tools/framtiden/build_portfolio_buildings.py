"""Per building of Poseidon's: its share of its energy declaration and its overheating, for Framtiden
AB's Residents view (2026-12-16).

Overheating = the energy model's cooling need: the heat that would have to be removed to keep indoors
at most 25 °C (kWh per m² a year). Poseidon's homes have no cooling, so this is heat the residents
live with. It comes from the Climate goal's runs (EPSM RC 5R1C, backend/rc_engine.py), cached per
building body by build_portfolio_climate.py in data/framtiden_climate_cache.json, for today's
weather and four future climates, as today and with each envelope part renewed.

    after renovation = base + Σ over windows, walls, roof, ground floor (part − base)   (as climate.ts)
    Heat-recovery ventilation is left out: the RC model reduces the ventilation all year (no summer
    bypass), which would overstate summer overheating.

A building the planner has no outline for (Lantmäteriet-only) has no model of its own: it gets its
declaration's modelled buildings' average per m², marked "declaration".

Share of the declaration (to split its residents over its buildings): modelled floor area; a
building without a model gets footprint × the declaration's modelled floor-to-footprint ratio
(else 3 storeys).

Addresses: the register's address, plus every OpenStreetMap address point (addr:street +
addr:housenumber, nodes and building centres) inside the building's outline - so buildings that
Lantmäteriet drew without an address get theirs. Overpass queries for the portfolio's box,
cached in data/osm_addresses_poseidon.json. If Overpass is down, or a building has no address point
inside it, the nearest address from OpenStreetMap's Nominatim (reverse geocoding at the building's
centre, one request a second as its usage policy asks), cached in data/osm_reverse_poseidon.json
and marked "nearest". © OpenStreetMap contributors, ODbL.

Output framtiden/src/portfolio/portfolioBuildings.json, keyed like portfolioData.ts (first three
ring points). Run from the repository root after build_portfolio_climate.py:
    python tools/framtiden/build_portfolio_buildings.py
"""
from __future__ import annotations

import json
import re
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_portfolio_models import ring_metrics  # noqa: E402  (same body ids as the climate runs)

REGISTER = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
CACHE = REPO / "data" / "framtiden_climate_cache.json"
OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioBuildings.json"
OSM_CACHE = REPO / "data" / "osm_addresses_poseidon.json"
REVERSE_CACHE = REPO / "data" / "osm_reverse_poseidon.json"
NOMINATIM = "https://nominatim.openstreetmap.org/reverse"
UA = {"User-Agent": "planning-tool-portfolio-builder/1.0"}
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
CLIMATES = ["today", "2050m", "2050h", "2080m", "2080h"]
PARTS = ["win", "wall", "roof", "floor"]


def cool_m2(res: dict) -> dict:
    """Per climate: [as today, after the envelope renovation], kWh per m² a year."""
    m2 = res.get("m2") or 0
    out = {}
    for w in CLIMATES:
        if w not in res or not m2:
            continue
        base = res[w]["base"][1]
        after = base + sum(res[w][p][1] - base for p in PARTS if p in res[w])
        out[w] = [round(base / m2, 1), round(max(0.0, after) / m2, 1)]
    return out


def inside(x: float, y: float, ring: list) -> bool:
    c = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            c = not c
    return c


def osm_addresses(reg: dict) -> list[tuple[float, float, str]]:
    """(lon, lat, "Street 12A") for every OSM address point in the portfolio's box (cached)."""
    if not OSM_CACHE.exists():
        pts = [q for p in reg["properties"] for b in p["buildings"] for q in b["ring"]]
        s, w, n, e = min(q[1] for q in pts) - 0.002, min(q[0] for q in pts) - 0.002, max(q[1] for q in pts) + 0.002, max(q[0] for q in pts) + 0.002
        js = {"elements": []}
        nx = ny = 3                                             # tiles: one big query is refused at busy times
        for i in range(nx):
            for j in range(ny):
                ts, tn = s + (n - s) * j / ny, s + (n - s) * (j + 1) / ny
                tw, te = w + (e - w) * i / nx, w + (e - w) * (i + 1) / nx
                query = (f'[out:json][timeout:180];(node["addr:housenumber"]["addr:street"]({ts},{tw},{tn},{te});'
                         f'way["addr:housenumber"]["addr:street"]({ts},{tw},{tn},{te}););out center tags;')
                for url in OVERPASS:
                    try:
                        req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": query}).encode(),
                                                     headers={"User-Agent": "planning-tool-portfolio-builder"})
                        with urllib.request.urlopen(req, timeout=240) as r:
                            js["elements"] += json.load(r)["elements"]
                        break
                    except Exception as exc:  # noqa: BLE001
                        print(f"  {url}: {exc}")
                else:
                    print("  Overpass did not answer - using the nearest address (Nominatim) instead")
                    return []
        rows = []
        for el in js["elements"]:
            lon, lat = (el.get("lon"), el.get("lat")) if el["type"] == "node" else ((el.get("center") or {}).get("lon"), (el.get("center") or {}).get("lat"))
            if lon is None:
                continue
            tg = el["tags"]
            rows.append([round(lon, 6), round(lat, 6), f'{tg["addr:street"]} {tg["addr:housenumber"]}'.strip()])
        OSM_CACHE.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    return [tuple(r) for r in json.loads(OSM_CACHE.read_text(encoding="utf-8"))]


def nearest_address(lon: float, lat: float, cache: dict) -> str | None:
    """The nearest OpenStreetMap address to a point (Nominatim reverse geocoding, cached)."""
    k = f"{lat:.6f},{lon:.6f}"
    if k not in cache:
        import time
        time.sleep(1.1)
        url = f"{NOMINATIM}?{urllib.parse.urlencode({'format': 'jsonv2', 'lat': lat, 'lon': lon, 'zoom': 18, 'addressdetails': 1})}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                a = json.load(r).get("address") or {}
            cache[k] = f"{a['road']} {a['house_number']}" if a.get("road") and a.get("house_number") else ""
        except Exception as exc:  # noqa: BLE001
            print(f"  Nominatim {k}: {exc}")
            return None
        REVERSE_CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    return cache[k] or None


def addr_key(a: str) -> tuple:
    m = re.match(r"(.*?)\s+(\d+)\s*([A-Za-z]?)$", a.strip())
    return (m.group(1), int(m.group(2)), m.group(3).upper()) if m else (a, 0, "")


def main() -> None:
    reg = json.load(open(REGISTER, encoding="utf-8"))
    osm = osm_addresses(reg)
    print(f"{len(osm)} OpenStreetMap address points in the box")
    rev = json.loads(REVERSE_CACHE.read_text(encoding="utf-8")) if REVERSE_CACHE.exists() else {}
    cache = json.loads(CACHE.read_text(encoding="utf-8"))
    out: dict[str, dict] = {}
    for p in reg["properties"]:
        by_decl = defaultdict(list)
        for b in p["buildings"]:
            if b["how"] != "plot" and b.get("decl") is not None:
                by_decl[b["decl"]].append(b)
        for fid, bs in by_decl.items():
            rows = []
            for b in bs:
                lon, lat, fp = ring_metrics(b["ring"])
                res = cache.get(f"{lat:.5f},{lon:.5f}") if b["how"] != "lantmateriet" else None
                ok = res and "error" not in res and res.get("m2")
                rows.append({"b": b, "fp": fp, "m2": res["m2"] if ok else None, "cool": cool_m2(res) if ok else None})
            modelled = [r for r in rows if r["m2"]]
            ratio = (sum(r["m2"] for r in modelled) / sum(r["fp"] for r in modelled)) if modelled and sum(r["fp"] for r in modelled) else 3.0
            for r in rows:
                r["floor"] = r["m2"] or r["fp"] * ratio
            total = sum(r["floor"] for r in rows) or 1
            # the declaration's average per m² for buildings without a model
            avg = {}
            for w in CLIMATES:
                xs = [(r["cool"][w], r["m2"]) for r in modelled if r["cool"] and w in r["cool"]]
                if xs:
                    a = sum(m for _, m in xs)
                    avg[w] = [round(sum(c[0] * m for c, m in xs) / a, 1), round(sum(c[1] * m for c, m in xs) / a, 1)]
            for r in rows:
                b = r["b"]
                key = ";".join(",".join(str(v) for v in q) for q in b["ring"][:3])
                ring = b["ring"]
                bx = (min(q[0] for q in ring), max(q[0] for q in ring), min(q[1] for q in ring), max(q[1] for q in ring))
                found = {a for x, y, a in osm if bx[0] <= x <= bx[1] and bx[2] <= y <= bx[3] and inside(x, y, ring)}
                own = b.get("address")
                addrs = sorted(found | ({own} if own else set()), key=addr_key)
                near = None if own or addrs else nearest_address(*ring_metrics(ring)[:2], rev)
                out[key] = {
                    "decl": fid, "address": own or (addrs[0] if addrs else near), "addresses": addrs or ([near] if near else []),
                    "address_from": "register" if own else ("osm" if addrs else ("nearest" if near else None)),
                    "share": round(r["floor"] / total, 4),
                    "floor_m2": round(r["floor"]),
                    "cool": r["cool"] or (avg or None), "cool_from": "model" if r["cool"] else ("declaration" if avg else None),
                }
    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_buildings.py",
        "climates": CLIMATES,
        "cool_unit": "kWh per m² a year to keep indoors at most 25 °C; [as today, after windows + walls + roof + ground floor]",
        "buildings": out,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n = len(out)
    print(f"{n} buildings: {sum(1 for v in out.values() if v['cool_from'] == 'model')} with their own model, "
          f"{sum(1 for v in out.values() if v['cool_from'] == 'declaration')} from their declaration, "
          f"{sum(1 for v in out.values() if not v['cool'])} without; addresses: {sum(1 for v in out.values() if v['address_from'] == 'register')} register, "
          f"{sum(1 for v in out.values() if v['address_from'] == 'osm')} OpenStreetMap inside, {sum(1 for v in out.values() if v['address_from'] == 'nearest')} nearest, {sum(1 for v in out.values() if not v['address'])} none -> {OUT} ({OUT.stat().st_size // 1024} kB)")


if __name__ == "__main__":
    main()
