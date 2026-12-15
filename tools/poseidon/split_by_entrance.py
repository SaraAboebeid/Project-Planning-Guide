"""Split Poseidon buildings with several entrances into one building per entrance (2026-12-15).

A slab like Mandolingatan 27-31 is ONE building in Lantmäteriet's map and in the energy
declaration, but Poseidon plans (and the user asked for) each entrance - "only 27, not the whole
row". This step runs AFTER split_register_outlines.py and rewrites poseidon/public/data/poseidon_map.json:

  for every Poseidon (register) building whose outline carries 2+ of Lantmäteriet's address points
  (belägenhetsadresser, the entrances; inside the outline, or within 4 m when it is one of the
  building's own addresses; distinct addresses, at least MIN_GAP m apart):
    - the outline is cut halfway between neighbouring entrances (each entrance gets the part of the
      building nearest to it: Voronoi cells of the entrance points, clipped to the outline). For a
      slab with its entrances along one façade the cuts are straight, across the slab.
    - each piece: its OWN address, its footprint, the SHARE of the building's heated area by
      footprint (so nothing is counted twice), the same storeys/height and the same declaration
      figures (energy per m², class, year - the declaration covers the whole building). `lm: true`
      so the backend simulates each piece exactly as drawn; `entrance_of` = the old id.
    - the piece with the old main address keeps the OLD id, so flags, measures and table edits
      saved on the old row stay with it (e.g. Mandolingatan 27); the other entrances get new ids
      and are not on the user's list until added.
    - a building is left whole when a piece would be smaller than MIN_PIECE m² (address points
      bunched in one corner, or a point at the building's centre).
  Report: data/poseidon/split_entrances.json (old id -> pieces).

    .venv/Scripts/python tools/poseidon/split_by_entrance.py [--dry-run] [--only "Mandolingatan 27"]

Needs data/lm/raw/belagenhetsadresser_kn1480.gpkg (Lantmäteriet open data, CC0).
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import warnings
from datetime import date
from pathlib import Path

import geopandas as gpd
from shapely.geometry import MultiPoint, Polygon
from shapely.ops import voronoi_diagram

warnings.filterwarnings("ignore")
REPO = Path(__file__).resolve().parents[2]
MAP = REPO / "poseidon" / "public" / "data" / "poseidon_map.json"
REPORT = REPO / "data" / "poseidon" / "split_entrances.json"
NEAR = 4.0         # m: an address point belongs to the outline within this distance
MIN_GAP = 6.0      # m: entrances closer than this are one entrance (A/B doors of one stair)
MIN_PIECE = 60.0   # m²: smaller pieces mean the points do not describe the entrances


def lm_raw() -> Path:
    for p in (REPO / "data" / "lm" / "raw", REPO.parent / "Project-Planning-Guide" / "data" / "lm" / "raw"):
        if (p / "belagenhetsadresser_kn1480.gpkg").exists():
            return p
    raise SystemExit("Lantmäteriet's address file (data/lm/raw/belagenhetsadresser_kn1480.gpkg) not found")


def norm(a: str | None) -> str:
    s = re.sub(r"\s+", " ", (a or "").strip().lower().strip(". "))
    return re.sub(r"(\d+)\s+([a-z])$", r"\1\2", s)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="report only, do not rewrite the map file")
    ap.add_argument("--only", action="append", default=[], help="only buildings with this main address (repeatable)")
    args = ap.parse_args()
    data = json.loads(MAP.read_text(encoding="utf-8"))
    blds: list[dict] = data["buildings"]

    cand_i = [i for i, b in enumerate(blds) if b.get("register") and len(b.get("poly") or []) >= 4
              and not b.get("entrance_of") and (not args.only or norm(b.get("addr")) in {norm(x) for x in args.only})]
    cand = gpd.GeoDataFrame({"i": cand_i}, geometry=[Polygon(blds[i]["poly"]) for i in cand_i], crs=4326).to_crs(3006)
    cand = cand[cand.is_valid & (cand.area > 2 * MIN_PIECE)]
    if cand.empty:
        raise SystemExit("no candidate buildings")
    x0, y0, x1, y1 = cand.total_bounds
    adr = gpd.read_file(lm_raw() / "belagenhetsadresser_kn1480.gpkg", layer="belagenhetsadress", engine="pyogrio",
                        bbox=(x0 - 50, y0 - 50, x1 + 50, y1 + 50),
                        columns=["adressomrade_faststalltnamn", "gardsadressomrade_faststalltnamn", "adressplatsnummer", "bokstavstillagg"]).to_crs(3006)
    adr["a"] = (adr.adressomrade_faststalltnamn.fillna(adr.gardsadressomrade_faststalltnamn).fillna("") + " "
                + adr.adressplatsnummer.fillna("").astype(str) + adr.bokstavstillagg.fillna("")).str.strip()
    adr = adr[adr.a.str.contains(r"\d")]
    hits = gpd.sjoin(adr[["a", "geometry"]], cand.set_geometry(cand.buffer(NEAR))[["i", "geometry"]], predicate="within")

    # each address point belongs to ONE building: the outline it lies in, else the nearest one -
    # a point between two terrace rows is otherwise listed as an entrance of both
    polys = dict(zip(cand.i, cand.geometry))
    owner = {}
    for pid, grp in hits.groupby(level=0):
        g = grp.geometry.iloc[0]
        owner[pid] = min(grp.i, key=lambda j: (not polys[j].contains(g), polys[j].distance(g)))
    hits = hits[[owner[pid] == i for pid, i in zip(hits.index, hits.i)]]

    report: dict[str, dict] = {}
    new_blds: list[dict] = []
    replaced: set[int] = set()
    used_ids = {b["id"] for b in blds}
    for i, grp in hits.groupby("i"):
        b = blds[i]
        poly = cand.loc[cand.i == i].geometry.iloc[0]
        own = {norm(x) for x in re.split(r"\s*\|\s*", b.get("addrs") or b.get("addr") or "") if x}
        pts: list[tuple[str, object]] = []
        for a, g in zip(grp.a, grp.geometry):
            # a point just outside the outline is only ours when it is one of the building's own
            # addresses - in a city block the neighbour's entrance is often within 4 m
            if not poly.contains(g) and norm(a) not in own:
                continue
            if any(norm(a) == norm(x) for x, _ in pts) or any(g.distance(p) < MIN_GAP for _, p in pts):
                continue
            pts.append((a, g))
        if len(pts) < 2:
            continue
        cells = voronoi_diagram(MultiPoint([p for _, p in pts]), envelope=poly.buffer(100))
        pieces = []
        for a, p in pts:
            cell = next((c for c in cells.geoms if c.contains(p)), None)
            piece = cell.intersection(poly) if cell is not None else None
            if piece is not None and piece.geom_type == "MultiPolygon":
                piece = max(piece.geoms, key=lambda g: g.area)
            pieces.append((a, piece))
        if any(pc is None or pc.is_empty or pc.area < MIN_PIECE for _, pc in pieces):
            report[b["id"]] = {"addr": b.get("addr"), "kept_whole": "a piece would be under %d m²" % MIN_PIECE,
                               "entrances": [a for a, _ in pts]}
            continue
        total = sum(pc.area for _, pc in pieces)
        main = next((k for k, (a, _) in enumerate(pieces) if norm(a) == norm(b.get("addr"))),
                    max(range(len(pieces)), key=lambda k: pieces[k][1].area))
        g4326 = gpd.GeoSeries([pc for _, pc in pieces], crs=3006).to_crs(4326)
        out = []
        for k, ((a, pc), g) in enumerate(zip(pieces, g4326)):
            share = pc.area / total
            nb = dict(b)
            nb["poly"] = [[round(x, 6), round(y, 6)] for x, y in g.exterior.coords]
            nb["addr"] = a
            nb["addrs"] = a
            nb["footprint"] = round(pc.area, 1)
            if b.get("atemp"):
                nb["atemp"] = round(b["atemp"] * share)
            nb["lm"] = True
            nb["entrance_of"] = b["id"]
            nb["entrance_share"] = round(share, 3)
            la = [x for x in (b.get("listing_addrs") or []) if norm(x) == norm(a)]
            for key in ("listings", "bp_listings", "listing_addrs", "layouts", "seen", "match"):
                nb.pop(key, None)
            if la:
                nb.update(listing_addrs=la, listings=len(la))
                for key in ("layouts", "seen", "match"):
                    if b.get(key) is not None:
                        nb[key] = b[key]
            if k == main:
                nb["id"] = b["id"]
            else:
                c = g.representative_point()
                # ids are read back as "lat,lon" - stay numeric, add decimals until unique
                nid = next(x for d in range(5, 12) if (x := f"{c.y:.{d}f},{c.x:.{d}f}") not in used_ids)
                used_ids.add(nid)
                nb["id"] = nid
            out.append(nb)
        replaced.add(i)
        new_blds.extend(out)
        report[b["id"]] = {"addr": b.get("addr"), "atemp": b.get("atemp"), "footprint": b.get("footprint"),
                           "pieces": [{"id": x["id"], "addr": x["addr"], "footprint": x["footprint"], "atemp": x.get("atemp"),
                                       "share": x["entrance_share"]} for x in out]}

    split = [v for v in report.values() if "pieces" in v]
    whole = [v for v in report.values() if "kept_whole" in v]
    print(f"{len(split)} buildings split into {sum(len(v['pieces']) for v in split)} entrances; {len(whole)} left whole")
    for v in split[:60]:
        print(f"  {v['addr']}: " + ", ".join(f"{p['addr']} {p['footprint']:.0f} m²" + (f" / {p['atemp']} m² heated" if p['atemp'] else "") for p in v["pieces"]))
    for v in whole:
        print(f"  whole: {v['addr']} ({v['kept_whole']}; {', '.join(v['entrances'])})")
    if args.dry_run:
        return
    backup = MAP.with_name(f"poseidon_map.before-entrances-{date.today().isoformat()}.json")
    if not backup.exists():
        shutil.copy2(MAP, backup)
    data["buildings"] = [b for k, b in enumerate(blds) if k not in replaced] + new_blds
    MAP.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    prev = json.loads(REPORT.read_text(encoding="utf-8")) if REPORT.exists() else {}
    REPORT.write_text(json.dumps({**prev, **report}, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {MAP} (backup {backup.name}) and {REPORT}")


if __name__ == "__main__":
    main()
