"""Who lives in Poseidon's buildings, for Framtiden AB's Residents view (2026-12-16).

Source: GAPSIM, an activity-based synthetic population of Gothenburg's residents for 2019
(Somanath, Thuvander & Hollberg 2024, doi:10.5281/zenodo.10801935, CC BY 4.0). One SQLite file
per neighbourhood (primärområde) with synthetic persons, households, homes and buildings. The
persons are not real people: the population is drawn so that each neighbourhood matches the
census (age, sex, household types).

Only the neighbourhoods with a Poseidon building are downloaded (to data/gapsim/, git-ignored).

Why per neighbourhood and not per building: GAPSIM gives every building in a neighbourhood about
the same number of households whatever its size (Haga: 22-23 in each of 91 buildings), so its
split over buildings is not real. This script therefore keeps, per neighbourhood, the mix of
households living in apartments (adults, children, ages, apartment size), and the Residents view
scales that mix to each energy declaration's own number of apartments (Boverket), or, when the
declaration has none, to its heated area x 0.8 / the neighbourhood's mean apartment size.

Output framtiden/src/portfolio/portfolioPopulation.json:
    areas         per neighbourhood: households and persons in apartments, age groups, people
                  65+/80+ living alone, households with children, single parents, mean apartment
                  size, and the household types [adults, children, apartment m² (10 m² steps), count]
    declarations  per declaration: its neighbourhood and number of apartments (+ where it came from)

Run from the repository root:
    python tools/framtiden/build_portfolio_population.py
"""
from __future__ import annotations

import json
import re
import sqlite3
import sys
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
REPO = Path(__file__).resolve().parents[2]
REGISTER = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
AREAS = REPO / "data" / "districts" / "gbg_primaromraden.geojson"
CACHE = REPO / "data" / "gapsim"
OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioPopulation.json"
RECORD = "13882078"          # Zenodo record of GAPSIM v0.0.2 (concept doi 10.5281/zenodo.10801935)
LIVING_SHARE = 0.8           # living area / heated area (as rent.ts)
AGE_GROUPS = [(0, 5), (6, 17), (18, 64), (65, 79), (80, 200)]


def inside(x: float, y: float, ring: list) -> bool:
    c = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            c = not c
    return c


def area_of(x: float, y: float, areas: list) -> str | None:
    for code, _name, polys in areas:
        if any(inside(x, y, p[0]) and not any(inside(x, y, h) for h in p[1:]) for p in polys):
            return code
    return None


def download(key: str) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    dest = CACHE / re.sub(r"[^\w .-]", "_", key)
    if dest.exists() and dest.stat().st_size > 1_000_000:
        return dest
    url = f"https://zenodo.org/api/records/{RECORD}/files/{urllib.parse.quote(key)}/content"
    tmp = dest.with_suffix(".part")
    with urllib.request.urlopen(url, timeout=600) as r, open(tmp, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    with open(tmp, "rb") as f:
        if f.read(16) != b"SQLite format 3\x00":
            tmp.unlink()
            raise RuntimeError(f"{key}: not a SQLite file")
    tmp.replace(dest)
    return dest


def profile(db: Path) -> dict:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    hh = con.execute("""SELECT h.uuid, h.count_adults, h.count_children, CAST(house.area_square_meters AS REAL)
                        FROM household h LEFT JOIN house ON house.uuid = h.uuid_house
                        WHERE h.type_house = 'Apartment'""").fetchall()
    ages: dict[str, list[int]] = {}
    for uh, age in con.execute("SELECT uuid_household, age FROM person"):
        ages.setdefault(uh, []).append(int(age))
    con.close()
    groups = [0] * len(AGE_GROUPS)
    alone65 = alone80 = with_children = single_parent = persons = 0
    types: Counter = Counter()
    areas_m2 = []
    for uid, adults, children, m2 in hh:
        a = ages.get(uid, [])
        persons += len(a)
        for age in a:
            for i, (lo, hi) in enumerate(AGE_GROUPS):
                if lo <= age <= hi:
                    groups[i] += 1
        if len(a) == 1 and a[0] >= 65:
            alone65 += 1
            alone80 += a[0] >= 80
        with_children += (children or 0) > 0
        single_parent += (adults or 0) == 1 and (children or 0) > 0
        m2 = m2 if m2 and m2 > 0 else None
        if m2:
            areas_m2.append(m2)
        types[(min(adults or 1, 4), min(children or 0, 4), int(round((m2 or 0) / 10) * 10))] += 1
    return {
        "households": len(hh), "persons": persons,
        "age_groups": groups, "alone65": alone65, "alone80": alone80,
        "with_children": with_children, "single_parent": single_parent,
        "mean_m2": round(sum(areas_m2) / len(areas_m2), 1) if areas_m2 else None,
        "types": sorted([a, c, m, n] for (a, c, m), n in types.items()),
    }


def main() -> None:
    reg = json.load(open(REGISTER, encoding="utf-8"))
    g = json.load(open(AREAS, encoding="utf-8"))
    k = list(g["features"][0]["properties"])          # OBJECTID, PRIMÄROMRÅ(DE), PRIMÄRNAMN
    areas = []
    for f in g["features"]:
        geo = f["geometry"]
        polys = geo["coordinates"] if geo["type"] == "MultiPolygon" else [geo["coordinates"]]
        areas.append((str(f["properties"][k[1]]), f["properties"][k[2]], polys))
    names = {c: n for c, n, _ in areas}

    # each declaration's neighbourhood: the centre of its first building outline (as build_portfolio_social.py)
    decl_area: dict[int, str | None] = {}
    decl_info: dict[int, dict] = {}
    for p in reg["properties"]:
        for d in p["declarations"]:
            bs = [b for b in p["buildings"] if b.get("decl") == d["id"] and b.get("ring")] or [b for b in p["buildings"] if b.get("ring")]
            if not bs:
                continue
            ring = bs[0]["ring"]
            decl_area[d["id"]] = area_of(sum(q[0] for q in ring) / len(ring), sum(q[1] for q in ring) / len(ring), areas)
            decl_info[d["id"]] = d

    rec = json.load(urllib.request.urlopen(f"https://zenodo.org/api/records/{RECORD}", timeout=60))
    files = {re.search(r"_got_(\d+) ", f["key"]).group(1): f["key"] for f in rec["files"] if re.search(r"_got_(\d+) ", f["key"])}
    wanted = sorted({a for a in decl_area.values() if a})
    out_areas, missing = {}, []
    for i, code in enumerate(wanted, 1):
        if code not in files:
            missing.append(f"{code} {names.get(code)}")
            continue
        db = download(files[code])
        out_areas[code] = {"name": names.get(code), **profile(db)}
        a = out_areas[code]
        print(f"[{i}/{len(wanted)}] {code} {a['name']}: {a['households']} apartment households, {a['persons']} persons")

    out_decl = {}
    for fid, code in decl_area.items():
        d = decl_info[fid]
        prof = out_areas.get(code) if code else None
        apts, src = d.get("apartments"), "declaration"
        if not apts and prof and prof["mean_m2"] and d.get("heated_m2"):
            apts, src = round(d["heated_m2"] * LIVING_SHARE / prof["mean_m2"]), "estimate"
        out_decl[str(fid)] = {"area": code, "apartments": apts or None, "apartments_from": src if apts else None}

    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_population.py",
        "source": "GAPSIM synthetic population of Gothenburg, 2019 (Somanath, Thuvander & Hollberg 2024, doi:10.5281/zenodo.10801935, CC BY 4.0)",
        "age_groups": [f"{lo}-{hi}" if hi < 200 else f"{lo}+" for lo, hi in AGE_GROUPS],
        "missing_areas": missing,
        "areas": out_areas, "declarations": out_decl,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    placed = sum(1 for v in out_decl.values() if v["area"] in out_areas)
    print(f"{placed}/{len(out_decl)} declarations with a population profile; missing areas: {missing or 'none'}")
    print(f"-> {OUT} ({OUT.stat().st_size // 1024} kB)")


if __name__ == "__main__":
    main()
