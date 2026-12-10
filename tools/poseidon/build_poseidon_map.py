"""Link the Poseidon Boplats listings to building outlines for the Poseidon map.

Input
  data/poseidon/boplats_listings_scored.json  (find_poseidon_listings.py)
  assets/buildings.json                        (Gothenburg buildings, EPC-linked)

Listings have no coordinates, so they are matched on address: a building
belongs to Poseidon when one of its entrance addresses (address/all_addresses)
equals a Poseidon listing's address. That is the same rule the 3D viewer uses
to attach Boplats rents to buildings (assets/viewer/js/market.js).

Output: poseidon/public/data/poseidon_map.json
  buildings  every apartment block in Gothenburg (+ any non-residential
             building matched to a Poseidon listing), with a simplified
             outline; `poseidon: true` on the matched ones
  unmatched  Poseidon listing addresses with no building outline

Many entrances (new builds especially) are missing from the address lists,
so an address with no exact match is geocoded through the planner backend's
/api/geocode (Nominatim, ~1 request/s, cached in data/poseidon/geocode_cache.json)
and given the building whose outline contains that point, or the nearest one
within 40 m.

Since 2026-12-09 Poseidon's PROPERTY REGISTER (the same file as Framtiden AB's portfolio:
data/poseidon/poseidon_register.json, copied from framtiden/src/renovation/poseidonRegister.json
on the Framtiden_Byggutveckling branch, built by tools/framtiden/build_poseidon_register.py) also
marks buildings as Poseidon: every building standing on one of Poseidon's 386 properties.
  - drawn with the planner's outline → that outline gets `poseidon: true, register: <designation>`
  - drawn only with Lantmäteriet's outline (north of 57.80° N, new buildings) → added to the file
    as its own building (`lm: true`) with the energy declaration's year / Atemp / energy / class,
    floors from Atemp ÷ footprint, TABULA U-values for its age; the backend simulates exactly
    this outline (poseidon_stock._extra_outlines), not a nearby planner outline.
  - plots without a building are left out.

    .venv/Scripts/python tools/poseidon/build_poseidon_map.py [--api http://127.0.0.1:8010]

THEN ALWAYS run tools/poseidon/split_register_outlines.py (2026-12-10): it splits Poseidon outlines
that merge several buildings (e.g. Mandolingatan 27 = six slab blocks in one outline) into
Lantmäteriet's buildings. Without it those rows get nonsense geometry, heating and costs.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import date
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
LISTINGS = REPO / "data" / "poseidon" / "boplats_listings_scored.json"
BUILDINGS = REPO / "assets" / "buildings.json"
GEOCODE_CACHE = REPO / "data" / "poseidon" / "geocode_cache.json"
OUT = REPO / "poseidon" / "public" / "data" / "poseidon_map.json"
NEAREST_M = 40.0
REGISTER = REPO / "data" / "poseidon" / "poseidon_register.json"


def norm(a: str | None) -> str:
    """'Kaprisgatan  56 B.' -> 'kaprisgatan 56b'"""
    s = (a or "").strip().lower().strip(". ")
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"(\d+)\s+([a-z])$", r"\1\2", s)   # "8 c" -> "8c"
    return s


def strip_letter(a: str) -> str:
    return re.sub(r"(\d+)[a-z]$", r"\1", a)


def ring(coords):
    """Outer ring of a polygon, rounded to ~1 m, as [[lon, lat], ...]."""
    r = coords[0] if coords and isinstance(coords[0][0], list) else coords
    out = []
    for lon, lat, *_ in r:
        p = [round(lon, 5), round(lat, 5)]
        if not out or out[-1] != p:
            out.append(p)
    return out


def geocode(addr: str, api: str, cache: dict):
    if addr in cache:
        return cache[addr]
    q = urllib.parse.urlencode({"address": f"{addr}, Göteborg", "country": "se"})
    try:
        with urllib.request.urlopen(f"{api}/api/geocode?{q}", timeout=30) as r:
            g = json.load(r)
        res = [g["lat"], g["lon"]] if "lat" in g else None
    except Exception:
        res = None
    cache[addr] = res
    time.sleep(1.1)  # Nominatim's 1 request/second policy
    return res


def inside(lon: float, lat: float, poly) -> bool:
    c = False
    for (x1, y1), (x2, y2) in zip(poly, poly[1:] + poly[:1]):
        if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
            c = not c
    return c


def dist_m(lat1, lon1, lat2, lon2) -> float:
    k = math.cos(math.radians(lat1))
    return math.hypot((lat2 - lat1) * 111_320, (lon2 - lon1) * 111_320 * k)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://127.0.0.1:8010", help="planner backend for /api/geocode")
    args = ap.parse_args()
    listings = json.loads(LISTINGS.read_text(encoding="utf-8"))
    pos = [l for l in listings if l.get("poseidon")]
    by_addr: dict[str, list] = defaultdict(list)
    for l in pos:
        if l.get("address") and "site currently closed" not in l["address"].lower():
            by_addr[norm(l["address"])].append(l)

    buildings = json.loads(BUILDINGS.read_text(encoding="utf-8"))
    index: dict[str, list[int]] = defaultdict(list)
    for i, b in enumerate(buildings):
        keys = {norm(b.get("address"))}
        keys.update(norm(a) for a in str(b.get("all_addresses") or "").split("|"))
        for k in keys - {""}:
            index[k].append(i)

    hit: dict[int, list] = defaultdict(list)
    how: dict[int, str] = {}
    pending = []
    for a, ls in by_addr.items():
        idx = index.get(a) or index.get(strip_letter(a))
        if not idx:
            pending.append((a, ls))
            continue
        for i in idx:
            hit[i].extend(ls)
            how[i] = "address"

    # Fallback: geocode → containing / nearest outline. Grid of centroids for speed.
    rings = [ring(b["coordinates"]) for b in buildings]
    cents = [(sum(p[1] for p in r) / len(r), sum(p[0] for p in r) / len(r)) if r else (0, 0) for r in rings]
    grid: dict[tuple, list[int]] = defaultdict(list)
    for i, (la, lo) in enumerate(cents):
        grid[(round(la * 500), round(lo * 250))].append(i)   # ~220 m x ~240 m cells
    cache = json.loads(GEOCODE_CACHE.read_text(encoding="utf-8")) if GEOCODE_CACHE.exists() else {}
    unmatched = []
    for n, (a, ls) in enumerate(pending):
        g = geocode(ls[0]["address"].strip(), args.api, cache)
        best = None
        if g:
            la, lo = g
            gy, gx = round(la * 500), round(lo * 250)
            cand = [i for dy in (-1, 0, 1) for dx in (-1, 0, 1) for i in grid.get((gy + dy, gx + dx), [])]
            cand = [i for i in cand if buildings[i].get("use_cat") not in ("komplement",)]
            within = [i for i in cand if len(rings[i]) >= 3 and inside(lo, la, rings[i])]
            if within:
                best = within[0]
            elif cand:
                i = min(cand, key=lambda i: dist_m(la, lo, *cents[i]))
                if dist_m(la, lo, *cents[i]) <= NEAREST_M:
                    best = i
        if best is None:
            unmatched.append({"address": ls[0]["address"], "listings": len(ls)})
        else:
            hit[best].extend(ls)
            how.setdefault(best, "geocoded")
        if n % 20 == 0:
            GEOCODE_CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    GEOCODE_CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")

    # Poseidon's property register (Framtiden AB's portfolio): buildings on Poseidon's properties.
    reg_hit: dict[int, str] = {}          # buildings.json index → property designation
    lm_extra: list[dict] = []             # Lantmäteriet-only outlines on Poseidon's properties
    if REGISTER.exists():
        register = json.loads(REGISTER.read_text(encoding="utf-8"))
        # TABULA figures by construction year, from the planner's own buildings (multi-family)
        by_year: dict[int, dict] = {}
        for b in buildings:
            if b.get("use_cat") == "bostad_flerfamilj" and b.get("year") and b.get("tabula_period") and b.get("tabula_u_wall"):
                by_year.setdefault(int(b["year"]), {k: b.get(k) for k in ("tabula_period", "tabula_u_wall", "tabula_u_roof", "tabula_u_win")})

        def tabula_for(year):
            if not year or not by_year:
                return {}
            y = min(by_year, key=lambda k: abs(k - int(year)))
            return by_year[y]

        def ring_area_m2(r):
            lat0 = sum(p[1] for p in r) / len(r)
            kx, ky = 111_320 * math.cos(math.radians(lat0)), 111_320
            pts = [((x - r[0][0]) * kx, (y - r[0][1]) * ky) for x, y in r]
            return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(pts, pts[1:] + pts[:1]))) / 2

        def covered_by_planner(la, lo):
            gy, gx = round(la * 500), round(lo * 250)
            cand = [i for dy in (-1, 0, 1) for dx in (-1, 0, 1) for i in grid.get((gy + dy, gx + dx), [])]
            return any(len(rings[i]) >= 3 and inside(lo, la, rings[i]) for i in cand)

        n_planner = n_lm = n_dup = 0
        for prop in register["properties"]:
            decls = {d["id"]: d for d in prop.get("declarations", [])}
            kept = []      # (register building, ring, lat, lon, planner index or None)
            for rb in prop["buildings"]:
                if rb["how"] == "plot":
                    continue
                r = ring(rb["ring"])
                if len(r) < 3:
                    continue
                la = sum(p[1] for p in r) / len(r)
                lo = sum(p[0] for p in r) / len(r)
                if rb["how"] in ("planner", "planner_on_plot"):
                    gy, gx = round(la * 500), round(lo * 250)
                    cand = [i for dy in (-1, 0, 1) for dx in (-1, 0, 1) for i in grid.get((gy + dy, gx + dx), [])]
                    near = [i for i in cand if dist_m(la, lo, *cents[i]) <= 3]
                    if near:
                        i = min(near, key=lambda i: dist_m(la, lo, *cents[i]))
                        reg_hit.setdefault(i, prop["designation"])
                        kept.append((rb, r, la, lo, i))
                        n_planner += 1
                    continue
                # Lantmäteriet's outline: only where no planner outline already covers it (the planner
                # sometimes has one merged outline for a block Lantmäteriet splits - don't count it twice)
                if covered_by_planner(la, lo):
                    n_dup += 1
                    continue
                kept.append((rb, r, la, lo, None))
            fp_of_decl: dict = defaultdict(float)
            planner_of_decl: dict = {}
            for rb, r, la, lo, i in kept:
                if rb.get("decl"):
                    fp_of_decl[rb["decl"]] += buildings[i].get("footprint_m2") or ring_area_m2(r) if i is not None else ring_area_m2(r)
                    if i is not None:
                        planner_of_decl.setdefault(rb["decl"], i)
            for rb, r, la, lo, i in kept:
                if i is not None:
                    continue
                d = decls.get(rb.get("decl")) if rb.get("decl") else None
                fp = ring_area_m2(r)
                atemp = d.get("heated_m2") if d else None
                fl = max(1, min(16, round(atemp / fp_of_decl[rb["decl"]]))) if atemp and fp_of_decl.get(rb.get("decl")) else None
                addrs = (d or {}).get("addresses") or []
                tab = tabula_for(d.get("built") if d else None)
                rec = {
                    "id": f"{la:.5f},{lo:.5f}", "addr": addrs[0] if addrs else prop.get("address"),
                    "addrs": "|".join(addrs) if addrs else None,
                    "year": d.get("built") if d else None, "floors": fl, "atemp": round(atemp) if atemp else None,
                    "energy": d.get("kwh_m2") if d else None, "eclass": d.get("class") if d else None, "use": "bostad_flerfamilj",
                    "height": round(fl * 3.0, 1) if fl else None, "footprint": round(fp, 1), "has_epc": bool(d),
                    "period": tab.get("tabula_period"), "u_wall": tab.get("tabula_u_wall"), "u_roof": tab.get("tabula_u_roof"),
                    "u_win": tab.get("tabula_u_win"), "area": None, "poly": r,
                    "poseidon": True, "register": prop["designation"], "lm": True,
                }
                # the same declaration also on a planner outline: take that outline's certificate figures,
                # so the table merges them into one row and counts the heated area once
                pi = planner_of_decl.get(rb.get("decl"))
                if pi is not None:
                    pb = buildings[pi]
                    rec.update(addr=pb.get("address"), addrs=pb.get("all_addresses"), atemp=pb.get("area"),
                               year=pb.get("year"), energy=pb.get("energy"), eclass=pb.get("eclass"))
                if not d and pi is None:
                    rec["value_year"] = prop.get("value_year")
                lm_extra.append(rec)
                n_lm += 1
        # no energy declaration: year = the register's value year (tax assessment, close to the
        # build year), floors = the typical count of declared register buildings within 400 m
        n_est = 0
        for rec in lm_extra:
            if rec["floors"] is not None:
                continue
            la, lo = map(float, rec["id"].split(","))
            near = sorted(o["floors"] for o in lm_extra if o["floors"] and not o.get("floors_est")
                          and dist_m(la, lo, *map(float, o["id"].split(","))) <= 400)
            fl = near[len(near) // 2] if near else 3
            rec.update(floors=fl, height=round(fl * 3.0, 1), floors_est=True)
            vy = rec.pop("value_year", None)
            if rec["year"] is None and vy and vy <= 2025:
                rec["year"] = vy
                tab = tabula_for(vy)
                rec.update(period=tab.get("tabula_period"), u_wall=tab.get("tabula_u_wall"),
                           u_roof=tab.get("tabula_u_roof"), u_win=tab.get("tabula_u_win"))
            n_est += 1
        for rec in lm_extra:
            rec.pop("value_year", None)
        if n_est:
            print(f"  {n_est} register buildings without an energy declaration: floors estimated from neighbours")
        print(f"Property register: {len(register['properties'])} properties -> {len(reg_hit)} planner outlines "
              f"({n_planner} register buildings), {n_lm} Lantmäteriet-only outlines added, {n_dup} skipped (a planner outline covers them)")

    # Boplats rents per address (every listing, any landlord) for the table.
    import sqlite3
    rents: dict[str, list] = defaultdict(list)
    con = sqlite3.connect(f"file:{REPO / 'boplats_apartments.db'}?mode=ro", uri=True)
    for a, rent, size in con.execute("SELECT address, rent_sek, size_m2 FROM apartments WHERE address IS NOT NULL"):
        rents[norm(a)].append((rent, size))
    con.close()

    def rent_for(addr, addrs):
        keys = {norm(addr)} | {norm(x) for x in str(addrs or "").split("|")}
        ls = [r for k in keys - {""} for r in rents.get(k, [])]
        if not ls:
            return None
        r_sek = [r for r, _ in ls if r]
        r_m2 = [r / s for r, s in ls if r and s]
        return {
            "bp_listings": len(ls),
            "bp_rent": round(sum(r_sek) / len(r_sek)) if r_sek else None,
            "bp_rent_m2": round(sum(r_m2) / len(r_m2), 1) if r_m2 else None,
        }

    # Neighbourhood (Göteborgs Stad primärområde, 96 polygons) for filtering in
    # the wizard — same source and centroid rule as tools/se/ingest_districts.py.
    from shapely.geometry import Point, shape
    from shapely.strtree import STRtree
    gj = json.loads((REPO / "data" / "districts" / "gbg_primaromraden.geojson").read_text(encoding="utf-8"))
    area_polys, area_names = [], []
    for f in gj["features"]:
        name = (f.get("properties") or {}).get("PRIMÄRNAMN")
        if name and f.get("geometry"):
            area_polys.append(shape(f["geometry"]))
            area_names.append(str(name).strip())
    area_tree = STRtree(area_polys)

    def area_of(lat: float, lon: float):
        pt = Point(lon, lat)
        for idx in area_tree.query(pt):
            if area_polys[idx].contains(pt):
                return area_names[idx]
        return None

    out = []
    for i, b in enumerate(buildings):
        is_pos = i in hit
        if not is_pos and i not in reg_hit and b.get("use_cat") != "bostad_flerfamilj":
            continue
        poly = rings[i]
        if len(poly) < 3:
            continue
        lat = sum(p[1] for p in poly) / len(poly)
        lon = sum(p[0] for p in poly) / len(poly)
        rec = {
            "id": f"{lat:.5f},{lon:.5f}",
            "addr": b.get("address"),
            "addrs": b.get("all_addresses"),
            "year": b.get("year"), "floors": b.get("floors"), "atemp": b.get("area"),
            "energy": b.get("energy"), "eclass": b.get("eclass"), "use": b.get("use_cat"),
            # extra columns for the building table (same fields as Step 2's table)
            "height": b.get("height"), "footprint": b.get("footprint_m2"), "has_epc": b.get("has_epc"),
            "period": b.get("tabula_period"),
            "u_wall": b.get("tabula_u_wall"), "u_roof": b.get("tabula_u_roof"), "u_win": b.get("tabula_u_win"),
            "area": area_of(lat, lon),
            "poly": poly,
        }
        rent = rent_for(rec["addr"], rec["addrs"])
        if rent:
            rec.update(rent)
        if is_pos:
            ls = hit[i]
            # Boplats floor plans are info only: Poseidon's buildings = the property register
            rec["listings"] = len({l["id"] for l in ls})
            rec["layouts"] = sorted({l["matched_layout"] for l in ls})
            rec["seen"] = max(l["last_seen"] for l in ls)[:10]
            rec["match"] = how[i]
            rec["listing_addrs"] = sorted({l["address"].strip() for l in ls})[:12]
        if i in reg_hit:
            rec["poseidon"] = True
            rec["register"] = reg_hit[i]
        out.append(rec)
    have = {r["id"] for r in out}
    for rec in lm_extra:
        if rec["id"] in have:
            continue
        have.add(rec["id"])
        la, lo = map(float, rec["id"].split(","))
        rec["area"] = area_of(la, lo)
        rent = rent_for(rec["addr"], rec["addrs"])
        if rent:
            rec.update(rent)
        out.append(rec)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "generated": date.today().isoformat(),
        "source": "Poseidon's property register 2025 (buildings on Poseidon's properties, Lantmäteriet) + Boplats floor plans (Poseidon drawing layouts) matched to assets/buildings.json by address",
        "poseidon_listings": len(pos),
        "poseidon_addresses": len(by_addr),
        "buildings": out,
        "unmatched": sorted(unmatched, key=lambda u: -u["listings"]),
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n_pos = sum(1 for r in out if r.get("poseidon"))
    n_reg = sum(1 for r in out if r.get("register"))
    n_bp = sum(1 for r in out if r.get("listings"))
    print(f"Poseidon buildings: {n_pos} ({n_reg} from the property register, {n_bp} from Boplats, "
          f"{sum(1 for r in out if r.get('listings') and not r.get('register'))} Boplats only)")
    print(f"Poseidon listings {len(pos)} at {len(by_addr)} addresses -> {n_pos} buildings; "
          f"{len(unmatched)} addresses without an outline; {len(out)} buildings in file, "
          f"{OUT.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
