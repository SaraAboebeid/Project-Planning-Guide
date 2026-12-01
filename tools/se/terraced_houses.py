"""
Mark terraced houses and the walls they share with their neighbours.

A terraced house (radhus) loses heat through its front, back and roof, not
through the walls it shares with the houses next door - but the energy model
treated every wall as an outside wall. Radiomastgatan 48 (mid-terrace, 1956):
290 m² of "outside" wall in the model against ~123 m² in reality, and heating
136 kWh/m² against 77 declared (2026-12-01).

A house (use_cat bostad_enfamilj) is terraced when
  • the Lantmäteriet outline it sits on is a "Småhus radhus", or
  • it shares a wall with another house (an edge of >= MIN_EDGE_M whose
    midpoint lies within TOUCH_M of another house's outline).
For a terraced house the record gets
  terraced: "radhus" | "touching"
  terrace_position: "end" (one neighbour) | "mid" (two or more) | None
  party_wall_midpoints: [[lon, lat], …]  - the shared walls; the RC model and the
      EnergyPlus shoebox treat walls with these midpoints as adiabatic (as for
      Belgium and the UK)
Only walls shared with another HOUSE count: a wall against a garage or shed is
still an outside wall (unheated on the other side).

The model side (backend _with_height_fix) also treats a terraced house's attic
as unheated: walls only up to the eaves (floors x 3.2 m), not to the ridge.

Gothenburg only (Lantmäteriet outlines = EPC database `footprints`). Re-running
recomputes the fields. Run after split_merged_outlines.py.

Usage: python tools/se/terraced_houses.py gothenburg [--dry-run]
"""
from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

import duckdb
import geopandas as gpd
from shapely import wkb
from shapely.geometry import LineString, Point, Polygon

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "se"))
from se_cities import get_city  # noqa: E402

EPC_DB = ROOT / "data" / "sensitivity" / "epc_sweden.duckdb"
TOUCH_M = 0.6        # an edge this close to a neighbour's outline is shared
MIN_EDGE_M = 2.0     # shorter edges are corners / jogs, not walls
RADHUS = "Bostad;Småhus radhus"
HOUSE = "bostad_enfamilj"


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    city_id = sys.argv[1] if len(sys.argv) > 1 else "gothenburg"
    dry = "--dry-run" in sys.argv
    if city_id != "gothenburg":
        print(f"[terraced] {city_id}: only Gothenburg is supported")
        return 0
    city = get_city(city_id)
    lo, la, LO, LA = city["bbox4326"]
    files = [p for p in (ROOT / "assets" / "buildings.json", ROOT / "frontend" / "public" / "buildings.json") if p.exists()]
    recs = json.loads(files[-1].read_text(encoding="utf-8"))

    con = duckdb.connect(str(EPC_DB), read_only=True)
    con.execute("LOAD spatial;")
    rows = con.execute("""SELECT ST_AsWKB(ST_GeomFromWKB(geom)) FROM footprints
                          WHERE andamal1 = ? AND ST_Intersects(ST_GeomFromWKB(geom), ST_MakeEnvelope(?, ?, ?, ?))""",
                       [RADHUS, lo, la, LO, LA]).fetchall()
    radhus = gpd.GeoSeries([wkb.loads(bytes(r[0])) for r in rows], crs=4326).to_crs(3006)
    radhus = radhus[radhus.is_valid].reset_index(drop=True)
    print(f"[terraced] {len(radhus):,} Lantmäteriet terraced-house outlines", flush=True)

    houses = [i for i, r in enumerate(recs) if r.get("use_cat") == HOUSE]
    g = gpd.GeoSeries([Polygon(recs[i]["coordinates"][0]) for i in houses], crs=4326).to_crs(3006)
    ok = g.is_valid.values
    rad_tree, house_tree = radhus.sindex, g.sindex

    stats = Counter()
    for k, i in enumerate(houses):
        r = recs[i]
        for f in ("terraced", "terrace_position", "party_wall_midpoints"):
            r.pop(f, None)
        if not ok[k]:
            continue
        P = g.iloc[k]
        # on a Lantmäteriet terraced-house outline (>= half of this house)?
        on_radhus = any(P.intersection(radhus.iloc[j]).area >= 0.5 * P.area
                        for j in rad_tree.query(P, predicate="intersects"))
        # walls shared with other houses
        near = [j for j in house_tree.query(P.buffer(TOUCH_M), predicate="intersects") if j != k and ok[j]]
        mids, neighbours = [], set()
        ring_m = list(P.exterior.coords)
        ring_ll = recs[i]["coordinates"][0]
        if len(ring_ll) == len(ring_m):
            for e in range(len(ring_m) - 1):
                (x0, y0), (x1, y1) = ring_m[e], ring_m[e + 1]
                if LineString([(x0, y0), (x1, y1)]).length < MIN_EDGE_M:
                    continue
                mid = Point((x0 + x1) / 2, (y0 + y1) / 2)
                hit = [j for j in near if g.iloc[j].distance(mid) <= TOUCH_M]
                if hit:
                    neighbours.update(hit)
                    (a0, b0), (a1, b1) = ring_ll[e], ring_ll[e + 1]
                    mids.append([round((a0 + a1) / 2, 7), round((b0 + b1) / 2, 7)])
        if not (on_radhus or mids):
            continue
        r["terraced"] = "radhus" if on_radhus else "touching"
        r["terrace_position"] = ("mid" if len(neighbours) >= 2 else "end") if neighbours else None
        if mids:
            r["party_wall_midpoints"] = mids
        stats[r["terraced"]] += 1
        stats[f"position_{r['terrace_position']}"] += 1
        stats["with_shared_walls"] += bool(mids)

    print(f"[terraced] houses: {len(houses):,} | terraced: {stats['radhus'] + stats['touching']:,} "
          f"(Lantmäteriet radhus {stats['radhus']:,}, sharing a wall {stats['touching']:,}) | "
          f"mid {stats['position_mid']:,}, end {stats['position_end']:,}, no house neighbour {stats['position_None']:,} | "
          f"with shared walls {stats['with_shared_walls']:,}", flush=True)
    if dry:
        print("[terraced] dry run - nothing written")
        return 0
    payload = json.dumps(recs, ensure_ascii=False)
    for path in files:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(payload, encoding="utf-8")
        tmp.replace(path)
        print(f"[write] {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
