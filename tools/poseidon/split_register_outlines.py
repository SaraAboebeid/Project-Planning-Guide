"""Split Poseidon outlines that merge several buildings into Lantmäteriet's buildings (2026-12-10).

The planner's building data (assets/buildings.json, EUBUCCO-based) sometimes draws a row of
separate blocks as ONE outline. On the Poseidon map that gave nonsense: Mandolingatan 27 was a
1 km staircase of six slab blocks (13 addresses, other owners' blocks included) with 2 storeys,
42 m height and one declaration's heated area, so 35,600 m² of wall for 11,000 m² of floor. The
main planner's own splitter (tools/se/split_merged_outlines.py) only splits where it can place
certificates or terraced houses, so these stayed merged.

This step runs AFTER build_poseidon_map.py and rewrites poseidon/public/data/poseidon_map.json:

  for every Poseidon (register) outline that covers 2+ Lantmäteriet buildings (house types, each
  at least half inside the outline):
    - the outline is replaced by those Lantmäteriet buildings (`lm: true`, so the backend simulates
      each exactly as drawn - backend/poseidon_stock.py _extra_outlines)
    - a building standing on one of Poseidon's properties (Lantmäteriet's property map) stays
      Poseidon (`register`); the others become ordinary background buildings
    - the property's energy declaration goes to the buildings that carry its addresses (address
      points), else - one declaration on the property - to all its buildings there. Each building
      gets the declaration's year, energy and class, its OWN addresses (address points) and its
      SHARE of the heated area by footprint (over all the property's buildings under that
      declaration), so every piece is a row of its own and no heated area is counted twice
    - storeys = declaration's heated area / the footprint of all its buildings on the property (1-16; as
      build_poseidon_map.py does for Lantmäteriet-only buildings; 0.9 x footprint overshot: Mandolingatan's
      towers came out 14 storeys, measured 12), height = 3 m a
      storey; without a declaration: the property's typical declared storeys, else the old outline's
    - the building with the old outline's main address keeps the OLD id, so flags, measures and
      table edits saved on the old row stay with it
  Report: data/poseidon/split_outlines.json (old id -> new ids, what each piece got).

    .venv/Scripts/python tools/poseidon/split_register_outlines.py [--dry-run]

Needs data/lm/raw/{byggnader,fastighetsindelning,belagenhetsadresser}_kn1480.gpkg (Lantmäteriet
open data, CC0; in the main repo's data folder) and data/poseidon/poseidon_register.json.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import warnings
from collections import defaultdict
from datetime import date
from pathlib import Path

import geopandas as gpd
from shapely.geometry import Polygon

warnings.filterwarnings("ignore")
REPO = Path(__file__).resolve().parents[2]
MAP = REPO / "poseidon" / "public" / "data" / "poseidon_map.json"
REGISTER = REPO / "data" / "poseidon" / "poseidon_register.json"
BUILDINGS = REPO / "assets" / "buildings.json"
REPORT = REPO / "data" / "poseidon" / "split_outlines.json"


def lm_raw() -> Path:
    for p in (REPO / "data" / "lm" / "raw", REPO.parent / "Project-Planning-Guide" / "data" / "lm" / "raw"):
        if (p / "byggnader_kn1480.gpkg").exists():
            return p
    raise SystemExit("Lantmäteriet's files (data/lm/raw/*_kn1480.gpkg) not found")


HOUSE_TYPES = {"Bostad", "Verksamhet", "Samhällsfunktion"}   # not Komplementbyggnad (sheds, garages)
MIN_M2 = 40.0          # smaller Lantmäteriet pieces (entrance canopies, stair towers) are not buildings
INSIDE = 0.5           # a Lantmäteriet building belongs to the outline when this share of it is inside
FLOOR_H = 3.0


def norm(a: str | None) -> str:
    s = re.sub(r"\s+", " ", (a or "").strip().lower().strip(". "))
    return re.sub(r"(\d+)\s+([a-z])$", r"\1\2", s)


def ring_of(geom) -> list:
    g = geom if geom.geom_type == "Polygon" else max(geom.geoms, key=lambda x: x.area)
    return [[round(x, 6), round(y, 6)] for x, y in g.exterior.coords]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="report only, do not rewrite the map file")
    args = ap.parse_args()
    raw = lm_raw()
    data = json.loads(MAP.read_text(encoding="utf-8"))
    blds: list[dict] = data["buildings"]
    register = json.loads(REGISTER.read_text(encoding="utf-8"))
    decls = {d["id"]: d for p in register["properties"] for d in p.get("declarations", [])}
    decls_of_prop = {p["designation"].upper(): [d["id"] for d in p.get("declarations", [])] for p in register["properties"]}

    # Poseidon's planner outlines (Lantmäteriet-only records are already single buildings)
    cand = [b for b in blds if b.get("register") and not b.get("lm") and len(b.get("poly") or []) >= 4]
    out = gpd.GeoDataFrame(cand, geometry=[Polygon(b["poly"]) for b in cand], crs=4326).to_crs(3006)
    out = out[out.is_valid]
    plots = gpd.read_file(raw / "fastighetsindelning_kn1480.gpkg", layer="registerenhetsomradesyta", engine="pyogrio",
                          columns=["trakt", "block", "enhet", "objekttyp"]).to_crs(3006)
    plots = plots[plots.objekttyp == "fastighetsområde"]
    plots["d"] = plots.trakt.str.upper() + " " + plots.block.astype(str) + ":" + plots.enhet.astype(str)
    plots = plots[plots.d.isin(decls_of_prop.keys())][["d", "geometry"]]
    b1, b2 = out.buffer(60).total_bounds, plots.total_bounds
    bbox = (min(b1[0], b2[0]), min(b1[1], b2[1]), max(b1[2], b2[2]), max(b1[3], b2[3]))

    lm = gpd.read_file(raw / "byggnader_kn1480.gpkg", layer="byggnad", bbox=bbox, engine="pyogrio",
                       columns=["objektidentitet", "objekttyp", "andamal1"]).to_crs(3006)
    lm = lm[lm.objekttyp.isin(HOUSE_TYPES) & (lm.area >= MIN_M2)].reset_index(drop=True)
    lm["lm_i"] = range(len(lm))
    lm["lm_area"] = lm.area

    on_plot = gpd.sjoin(lm.set_geometry(lm.representative_point())[["lm_i", "geometry"]], plots, predicate="within")
    plot_of = dict(zip(on_plot.lm_i, on_plot.d))

    adr = gpd.read_file(raw / "belagenhetsadresser_kn1480.gpkg", layer="belagenhetsadress", engine="pyogrio", bbox=bbox,
                        columns=["adressomrade_faststalltnamn", "gardsadressomrade_faststalltnamn", "adressplatsnummer", "bokstavstillagg"]).to_crs(3006)
    adr["a"] = (adr.adressomrade_faststalltnamn.fillna(adr.gardsadressomrade_faststalltnamn).fillna("") + " "
                + adr.adressplatsnummer.fillna("").astype(str) + adr.bokstavstillagg.fillna("")).str.strip()
    adr = adr[adr.a.str.contains(r"\d")]
    near_adr = gpd.sjoin(adr[["a", "geometry"]], lm.set_geometry(lm.buffer(4))[["lm_i", "geometry"]], predicate="within")
    addrs_of: dict[int, list[str]] = defaultdict(list)
    for a, i in zip(near_adr.a, near_adr.lm_i):
        if a not in addrs_of[i]:
            addrs_of[i].append(a)

    def decl_for(k: int) -> str | None:
        """A building's declaration: the one whose addresses it carries, else the property's only one."""
        if k not in plot_of:
            return None
        here = decls_of_prop.get(plot_of[k], [])
        mine = {norm(a) for a in addrs_of.get(k, [])}
        d = next((x for x in here if mine & {norm(a) for a in decls[x].get("addresses", [])}), None)
        return d if d is not None else (here[0] if len(here) == 1 else None)
    decl_all = {k: decl_for(k) for k in plot_of}
    fp_of_decl: dict = defaultdict(float)
    for k, d in decl_all.items():
        if d:
            fp_of_decl[d] += float(lm.at[k, "lm_area"])
    fl_of_decl = {d: max(1, min(16, round(decls[d]["heated_m2"] / fp))) for d, fp in fp_of_decl.items()
                  if decls[d].get("heated_m2") and fp > 0}

    # TABULA figures by construction year (multi-family), as build_poseidon_map.py
    by_year: dict[int, dict] = {}
    for b in json.loads(BUILDINGS.read_text(encoding="utf-8")):
        if b.get("use_cat") == "bostad_flerfamilj" and b.get("year") and b.get("tabula_period") and b.get("tabula_u_wall"):
            by_year.setdefault(int(b["year"]), {"period": b["tabula_period"], "u_wall": b["tabula_u_wall"],
                                                "u_roof": b.get("tabula_u_roof"), "u_win": b.get("tabula_u_win")})

    def tabula(year) -> dict:
        if not year or not by_year:
            return {}
        return by_year[min(by_year, key=lambda k: abs(k - int(year)))]

    # Lantmäteriet buildings the map already has as their own record (`lm: true`, added by
    # build_poseidon_map.py) are not created again
    have = [b for b in blds if b.get("lm") and len(b.get("poly") or []) >= 4]
    if have:
        hg = gpd.GeoDataFrame({"hid": [b["id"] for b in have]}, geometry=[Polygon(b["poly"]) for b in have], crs=4326).to_crs(3006)
        dup = gpd.sjoin(lm.set_geometry(lm.representative_point())[["lm_i", "geometry"]], hg, predicate="within")
        lm = lm[~lm.lm_i.isin(set(dup.lm_i))]
        print(f"  {dup.lm_i.nunique()} Lantmäteriet buildings already in the map as their own record: not created again")

    inter = gpd.overlay(out[["id", "geometry"]], lm[["lm_i", "lm_area", "geometry"]], how="intersection", keep_geom_type=True)
    inter = inter[inter.area >= INSIDE * inter.lm_area]
    pieces_of = inter.groupby("id").lm_i.apply(lambda s: sorted(set(s))).to_dict()
    taken: set[int] = set()        # a Lantmäteriet building is used once, by the outline it lies in most
    replace: dict[str, list[dict]] = {}
    report = []
    lm4326 = lm.to_crs(4326)
    used_ids = {b["id"] for b in blds}

    for _, o in out.iterrows():
        ks = [k for k in pieces_of.get(o["id"], []) if k not in taken]
        # Lantmäteriet sometimes has one building twice (two purposes) or a part inside another:
        # keep the bigger of two pieces that mostly overlap
        kept_ks: list[int] = []
        for k in sorted(ks, key=lambda k: -lm.at[k, "lm_area"]):
            gk = lm.at[k, "geometry"]
            if all(gk.intersection(lm.at[j, "geometry"]).area < 0.5 * gk.area for j in kept_ks):
                kept_ks.append(k)
        ks = sorted(kept_ks)
        if len(ks) < 2:
            continue
        poseidon_ks = [k for k in ks if k in plot_of]
        if not poseidon_ks:
            continue     # none of them on a Poseidon property: leave the outline as it is
        old = next(b for b in blds if b["id"] == o["id"])
        decl_of = {k: decl_all.get(k) for k in ks}
        typical = sorted(fl_of_decl[d] for d in {decl_of[k] for k in ks if decl_of[k]} if d in fl_of_decl)
        # the piece that keeps the old id: carries the old outline's main address, else the biggest Poseidon piece
        main_addr = norm(old.get("addr"))
        keep = next((k for k in poseidon_ks if main_addr in {norm(a) for a in addrs_of.get(k, [])}), None)
        if keep is None:
            keep = max(poseidon_ks, key=lambda k: lm.at[k, "lm_area"])
        recs = []
        for k in sorted(ks, key=lambda k: (k != keep, k not in plot_of, -lm.at[k, "lm_area"])):
            g4326 = lm4326.at[k, "geometry"]
            c = g4326.representative_point()
            nid = old["id"] if k == keep else f"{c.y:.5f},{c.x:.5f}"
            while nid in used_ids and k != keep:
                nid = f"{float(nid.split(',')[0]) + 0.00001:.5f},{nid.split(',')[1]}"
            used_ids.add(nid)
            d = decls.get(decl_of[k]) if decl_of[k] else None
            fp = round(float(lm.at[k, "lm_area"]), 1)
            own_addrs = sorted(addrs_of.get(k, []), key=lambda a: [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", a)])
            if k == keep and old.get("addr") and norm(old["addr"]) in {norm(a) for a in own_addrs}:
                own_addrs = [old["addr"]] + [a for a in own_addrs if norm(a) != norm(old["addr"])]
            if d:
                # its own addresses and its SHARE of the declaration's heated area (by footprint), so
                # pieces are rows of their own without counting the heated area twice
                fl = fl_of_decl.get(d["id"])
                addrs = own_addrs
                share = fp / fp_of_decl[d["id"]] if fp_of_decl.get(d["id"]) else 1
                year, energy, eclass = d.get("built"), d.get("kwh_m2"), d.get("class")
                atemp = d["heated_m2"] * share if d.get("heated_m2") else None
            else:
                fl = typical[len(typical) // 2] if typical else (old.get("floors") if (old.get("floors") or 0) >= 1 else 3)
                addrs = own_addrs
                year, atemp, energy, eclass = old.get("year"), None, None, None
            tab = tabula(year) if year != old.get("year") else {"period": old.get("period"), "u_wall": old.get("u_wall"),
                                                                 "u_roof": old.get("u_roof"), "u_win": old.get("u_win")}
            rec = {
                "id": nid, "addr": addrs[0] if addrs else None, "addrs": "|".join(addrs) if addrs else None,
                "year": year, "floors": fl, "atemp": round(atemp) if atemp else None, "energy": energy, "eclass": eclass,
                "use": old.get("use") or "bostad_flerfamilj", "height": round(fl * FLOOR_H, 1) if fl else None,
                "footprint": fp, "has_epc": bool(d), **({"decl": d["id"]} if d else {}), **{k2: tab.get(k2) for k2 in ("period", "u_wall", "u_roof", "u_win")},
                "area": old.get("area"), "poly": ring_of(g4326), "lm": True, "split_from": old["id"],
            }
            if k in plot_of:
                rec.update(poseidon=True, register=plot_of[k])
                for f in ("bp_listings", "bp_rent", "bp_rent_m2", "listings", "layouts", "seen", "match", "listing_addrs"):
                    if k == keep and f in old:
                        rec[f] = old[f]
            if not d and k in plot_of:
                rec["floors_est"] = True
            recs.append(rec)
            taken.add(k)
        replace[old["id"]] = recs
        report.append({
            "old_id": old["id"], "old_addr": old.get("addr"), "old": {f: old.get(f) for f in ("floors", "height", "footprint", "atemp")},
            "pieces": [{f: r.get(f) for f in ("id", "addr", "register", "floors", "height", "footprint", "atemp", "has_epc")} for r in recs],
        })

    n_new = sum(len(v) for v in replace.values())
    n_pos = sum(1 for v in replace.values() for r in v if r.get("register"))
    print(f"{len(replace)} merged Poseidon outlines -> {n_new} Lantmäteriet buildings "
          f"({n_pos} on Poseidon's properties, {n_new - n_pos} neighbours)")
    for r in [x for x in report if re.search(r"Mandolingatan 27|Anders Personsgatan|Rundradiogatan 7|Ånäsvägen", x["old_addr"] or "")] + report[:6]:
        print(f"  {r['old_addr']}: {len(r['pieces'])} buildings, "
              + ", ".join(f"{p['addr'] or '?'} {p['floors']} fl{'' if p['register'] else ' (not Poseidon)'}" for p in r["pieces"][:4])
              + (" …" if len(r["pieces"]) > 4 else ""))
    if args.dry_run:
        return
    backup = MAP.with_name(f"poseidon_map.before-split-{date.today()}.json")
    if not backup.exists():
        shutil.copy2(MAP, backup)
    new_list = []
    for b in blds:
        new_list.extend(replace.get(b["id"], [b]))
    data["buildings"] = new_list
    data["split"] = {"date": str(date.today()), "outlines": len(replace), "buildings": n_new,
                     "how": "tools/poseidon/split_register_outlines.py: merged outlines -> Lantmäteriet's buildings"}
    MAP.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"Wrote {MAP.relative_to(REPO)} ({len(blds)} -> {len(new_list)} buildings); report {REPORT.relative_to(REPO)}; backup {backup.name}")


if __name__ == "__main__":
    main()
