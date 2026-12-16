"""Neighbourhood income for Poseidon's buildings, for Framtiden AB's rent view (2026-12-08).

Each energy declaration is placed in its DeSO area (SCB's demographic statistical areas, about
700-2,700 residents each) by the centre of its first building outline, and gets that area's
median equivalised disposable income per person (SEK a year) - the figure the 3D viewer's
"Household economy" layer shows (backend /api/scb/deso-income) - and, since 2026-12-16, the mean,
so the Residents view can model how incomes spread around the median (a log-normal with
sigma = sqrt(2 ln(mean / median))).

Sources (both CC0 1.0, SCB):
    areas   geodata.scb.se WFS, layer stat:DeSO_2025
    income  statistikdatabasen table TAB6684, median (000008AB) and mean (000008AA), the year asked for

Output framtiden/src/portfolio/portfolioSocial.json. Run from the repository root:
    python tools/framtiden/build_portfolio_social.py [year]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx

REPO = Path(__file__).resolve().parents[2]
REGISTER = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioSocial.json"
WFS = "https://geodata.scb.se/geoserver/stat/wfs"
TAB = "https://api.scb.se/OV0104/v2beta/api/v2/tables/TAB6684/data"


def inside(x: float, y: float, ring: list) -> bool:
    c = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            c = not c
    return c


def in_feature(x: float, y: float, geom: dict) -> bool:
    polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    for poly in polys:
        if inside(x, y, poly[0]) and not any(inside(x, y, h) for h in poly[1:]):
            return True
    return False


def main() -> None:
    year = sys.argv[1] if len(sys.argv) > 1 else "2024"
    reg = json.load(open(REGISTER, encoding="utf-8"))
    pts = {}
    for p in reg["properties"]:
        for d in p["declarations"]:
            bs = [b for b in p["buildings"] if b.get("decl") == d["id"] and b.get("ring")] or [b for b in p["buildings"] if b.get("ring")]
            if bs:
                ring = bs[0]["ring"]
                pts[d["id"]] = (sum(q[0] for q in ring) / len(ring), sum(q[1] for q in ring) / len(ring))
    xs, ys = [p[0] for p in pts.values()], [p[1] for p in pts.values()]
    bbox = f"{min(xs) - 0.01},{min(ys) - 0.01},{max(xs) + 0.01},{max(ys) + 0.01},EPSG:4326"

    with httpx.Client(timeout=120) as cl:
        fc = cl.get(WFS, params={"service": "WFS", "version": "1.1.0", "request": "GetFeature", "typeName": "stat:DeSO_2025",
                                 "outputFormat": "application/json", "srsName": "EPSG:4326", "maxFeatures": 10000, "bbox": bbox}).json()
        js = cl.get(TAB, params={"lang": "en", "valueCodes[ContentsCode]": "000008AB,000008AA", "valueCodes[Tid]": year,
                                 "valueCodes[Region]": "*", "outputFormat": "json-stat2"}).json()
    # json-stat2: one flat value array, last dimension fastest
    dims, size = js["id"], js["size"]
    def at(**want):
        i = 0
        for d, n in zip(dims, size):
            i = i * n + js["dimension"][d]["category"]["index"][want[d]] if d in want else i * n
        return js["value"][i]
    tid = next(iter(js["dimension"]["Tid"]["category"]["index"]))
    regions = [c for c in js["dimension"]["Region"]["category"]["index"] if c.endswith("_DeSO2025")]
    income, mean = {}, {}
    for code in regions:
        v = at(Region=code, ContentsCode="000008AB", Tid=tid)
        if v is not None:
            income[code.split("_")[0]] = v
            mean[code.split("_")[0]] = at(Region=code, ContentsCode="000008AA", Tid=tid)
    feats = [(f["properties"]["desokod"], f["geometry"]) for f in fc["features"]]
    print(f"{len(feats)} DeSO areas in the box, income for {len(income)} areas in Sweden ({year})")

    out, found = {}, 0
    for fid, (x, y) in pts.items():
        code = next((c for c, g in feats if in_feature(x, y, g)), None)
        if code:
            found += 1
            v = income.get(code)
            mv = mean.get(code)
            out[str(fid)] = {"deso": code, "income": round(v * 1000) if v is not None else None,
                             "mean": round(mv * 1000) if mv is not None else None}
    vals = sorted(v for v in income.values() if v is not None)
    gbg = sorted(v for c, v in income.items() if c.startswith("1480") and v is not None)
    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_social.py", "year": year,
        "indicator": "Median (and mean) equivalised disposable income per person, SEK a year (SCB TAB6684, CC0 1.0)",
        "gothenburg_median": round(gbg[len(gbg) // 2] * 1000) if gbg else None,
        "sweden_median_of_areas": round(vals[len(vals) // 2] * 1000) if vals else None,
        "declarations": out,
    }, separators=(",", ":")), encoding="utf-8")
    print(f"{found}/{len(pts)} declarations placed → {OUT}")


if __name__ == "__main__":
    main()
