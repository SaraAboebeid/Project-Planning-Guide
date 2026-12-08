"""Poseidon's buildings on the Framtiden AB map (2026-12-08).

Input: Poseidon's property register (Fastighetsförteckning, Årsredovisning 2025, transcribed to
"Poseidon property register 2025.xlsx": one row per property - designation, addresses as printed,
apartments, areas).
Output: framtiden/src/renovation/poseidonRegister.json - per property its figures and the outlines
of the buildings standing on it.

A property's buildings = the buildings standing on its plot (user's choice 2026-12-08, replacing an
address-based match): Lantmäteriet's property boundaries (fastighetsindelning,
registerenhetsomradesyta, all parts of the property) and building outlines (byggnader; homes,
business and public buildings of at least 40 m², a building counts where its inside point lies).
Each building is drawn with the planner's own outline(s) (assets/buildings.json - what Step 1 can
click) when their inside point falls in it, else with Lantmäteriet's outline (the planner's data
stops at 57.80° N, before Gårdsten, and lacks some new buildings). A plot with no such building is
kept as the plot itself ("plot": under construction, or land/parking).

Needs data/lm/raw/{fastighetsindelning,byggnader}_kn1480.gpkg - Lantmäteriet open data (CC0),
downloaded with tools/se/lm_link_city.py's _download (Geotorget login).

Run from the repository root:
    python tools/framtiden/build_poseidon_register.py "<path to the xlsx>"
"""
from __future__ import annotations

import json
import re
import sys
from collections import Counter
from pathlib import Path

import geopandas as gpd
import openpyxl
from shapely.geometry import Polygon

REPO = Path(__file__).resolve().parents[2]
BUILDINGS = REPO / "assets" / "buildings.json"
LM_RAW = REPO / "data" / "lm" / "raw"
OUT = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
EPC_DB = REPO / "data" / "sensitivity" / "epc_sweden.duckdb"
TODAY = "2026-12-08"
MIN_M2 = 40
TYPES = ["Bostad", "Verksamhet", "Samhällsfunktion"]


def ring_of(g) -> list[list[float]]:
    g = max(g.geoms, key=lambda x: x.area) if g.geom_type == "MultiPolygon" else g
    return [[round(x, 6), round(y, 6)] for x, y, *_ in g.exterior.coords]


def load_declarations(designations: list[str]):
    """Energy declarations (Boverket) on the register's properties.

    Returns (by_prop, current_of, by_lm):
      by_prop[DESIGNATION] = current declarations on the property (newest per building)
      current_of[FormularId] = the FormularId that replaces it (itself when current)
      by_lm[objektidentitet] = FormularId linked to that Lantmäteriet building (footprints table)
    A declaration is replaced by a newer one on the same property that covers any of its addresses.
    """
    import duckdb
    c = duckdb.connect(str(EPC_DB), read_only=True)
    c.execute("create temp table d(x varchar)")
    c.executemany("insert into d values (?)", [[x.upper()] for x in designations])
    rows = c.execute("""
        select upper(trim(e.IdFastBet)) des, e.FormularId, e.IdAdr, e.EgiEnergiklass, e.EgiEnergiPrestanda,
               e.EgenAtemp, e.EgenNybyggAr, e.Godkand, e.EgenAntalBolgh, e.EgiVersion,
               e.EgiFjarrvarme, e.VentTypFTX
        from epc e join d on upper(trim(e.IdFastBet)) = d.x
        where e.IdKommun = 'Göteborg'""").fetchall()
    decl: dict[int, dict] = {}
    for des, fid, adr, cls, perf, atemp, year, ok, apts, ver, dh, ftx in rows:
        r = decl.setdefault(fid, {
            "id": fid, "designation": des, "class": cls or None,
            "kwh_m2": float(perf) if perf is not None else None,
            "heated_m2": float(atemp) if atemp is not None else None,
            "built": int(year) if year else None, "approved": str(ok)[:10] if ok else None,
            "apartments": int(apts) if apts else None,
            # Boverket's 2019 rules: the figure is the primary energy number; before, specific energy use
            "measure": "primary" if (ver or 0) >= 2019 else "specific",
            "district_heating": bool(dh and float(dh) > 0), "heat_recovery": bool(ftx),
            "addresses": [],
        })
        if adr and adr not in r["addresses"]:
            r["addresses"].append(adr)
    for r in decl.values():
        r["addresses"].sort()
        r["expired"] = bool(r["approved"]) and r["approved"] < str(int(TODAY[:4]) - 10) + TODAY[4:]
    current_of = {}
    by_prop: dict[str, list] = {}
    for fid, r in decl.items():
        newer = [o for o in decl.values() if o["designation"] == r["designation"] and o["id"] != fid
                 and (o["approved"] or "") > (r["approved"] or "") and set(o["addresses"]) & set(r["addresses"])]
        current_of[fid] = max(newer, key=lambda o: o["approved"])["id"] if newer else fid
    for fid, r in decl.items():
        if current_of[fid] == fid:
            by_prop.setdefault(r["designation"], []).append(r)
    for v in by_prop.values():
        v.sort(key=lambda r: r["addresses"][0] if r["addresses"] else "")
    by_lm = dict(c.execute("select objektidentitet, FormularId from footprints where FormularId is not null").fetchall())
    # follow replacements to the current declaration
    for k in list(by_lm):
        f = by_lm[k]
        for _ in range(5):
            if f not in current_of or current_of[f] == f:
                break
            f = current_of[f]
        by_lm[k] = f if f in current_of else None
    print(f"{len(decl)} declarations on {len({r['designation'] for r in decl.values()})} properties, "
          f"{sum(len(v) for v in by_prop.values())} current")
    return by_prop, current_of, by_lm


def main() -> None:
    wb = openpyxl.load_workbook(Path(sys.argv[1]), read_only=True, data_only=True)
    rows = [r for r in list(wb["Properties"].iter_rows(values_only=True))[1:] if r and r[0]]
    print(f"{len(rows)} properties in the register")

    # 1. the properties' plots
    plots = gpd.read_file(LM_RAW / "fastighetsindelning_kn1480.gpkg", layer="registerenhetsomradesyta",
                          columns=["trakt", "block", "enhet", "objekttyp"])
    plots = plots[plots.objekttyp == "fastighetsområde"]
    plots["d"] = plots.trakt.str.upper() + " " + plots.block.astype(str) + ":" + plots.enhet.astype(str)
    wanted = {r[0].strip().upper() for r in rows}
    plots = plots[plots.d.isin(wanted)].dissolve(by="d").reset_index()[["d", "geometry"]]
    print(f"{len(plots)} plots found in Lantmäteriet's property map")

    # 2. the buildings standing on them (inside point on the plot)
    lm = gpd.read_file(LM_RAW / "byggnader_kn1480.gpkg", layer="byggnad", bbox=tuple(plots.total_bounds),
                       columns=["objektidentitet", "objekttyp", "andamal1"])
    lm = lm[lm.objekttyp.isin(TYPES) & (lm.area >= MIN_M2)].copy()
    lm["lm_id"] = range(len(lm))
    pts = lm.set_geometry(lm.representative_point())
    on = gpd.sjoin(pts[["lm_id", "geometry"]], plots, predicate="within")[["lm_id", "d"]]
    lm = lm.to_crs(4326)

    # 3. the planner's outlines inside each Lantmäteriet building
    pl = json.load(open(BUILDINGS, encoding="utf-8"))
    recs = []
    for i, b in enumerate(pl):
        c = b["coordinates"]
        r = c[0] if c and isinstance(c[0][0], list) else c
        if len(r) >= 3 and b.get("use_cat") != "komplement":
            recs.append({"pi": i, "geometry": Polygon([p[:2] for p in r])})
    plg = gpd.GeoDataFrame(recs, crs=4326)
    plg = plg[plg.is_valid]
    plp = plg.set_geometry(plg.representative_point())
    inside = gpd.sjoin(plp[["pi", "geometry"]], lm[["lm_id", "geometry"]], predicate="within")
    planner_of = inside.groupby("lm_id").pi.apply(list).to_dict()
    # ...and planner outlines standing on a plot themselves (Lantmäteriet's file lacks some new
    # buildings, e.g. Klimatgatan in Västra Biskopsgården, that the planner has)
    big = plg[plg.to_crs(plots.crs).area >= MIN_M2]
    own = gpd.sjoin(big.set_geometry(big.representative_point())[["pi", "geometry"]].to_crs(plots.crs), plots, predicate="within")
    planner_on_plot = own.groupby("d").pi.apply(list).to_dict()
    lm_geom = dict(zip(lm.lm_id, lm.geometry))
    plot_geom = dict(zip(plots.d, plots.to_crs(4326).geometry))
    by_prop = on.groupby("d").lm_id.apply(list).to_dict()
    lm_oid = dict(zip(lm.lm_id, lm.objektidentitet))
    decl_of, _current, decl_by_lm = load_declarations([r[0].strip() for r in rows])

    stats: Counter = Counter()
    props = []
    for r in rows:
        des, addr, apts, res_m2, com_m2, vyear, _check, _rng, carea, tax, _page = (list(r) + [None] * 11)[:11]
        d = des.strip()
        out_b, seen = [], set()
        here = {r["id"]: r for r in decl_of.get(d.upper(), [])}
        for k in by_prop.get(d.upper(), []):
            pis = planner_of.get(k)
            fid = decl_by_lm.get(lm_oid[k])
            fid = fid if fid in here else None
            if pis:
                for i in pis:
                    if i in seen:
                        continue
                    seen.add(i)
                    out_b.append({"address": pl[i].get("address"), "ring": [[round(p[0], 6), round(p[1], 6)] for p in (pl[i]["coordinates"][0] if isinstance(pl[i]["coordinates"][0][0], list) else pl[i]["coordinates"])], "how": "planner", "decl": fid, "pi": i})
                    stats["planner outlines"] += 1
            else:
                out_b.append({"address": None, "ring": ring_of(lm_geom[k]), "how": "lantmateriet", "decl": fid})
                stats["Lantmäteriet outlines"] += 1
        for i in planner_on_plot.get(d.upper(), []):
            if i not in seen:
                seen.add(i)
                out_b.append({"address": pl[i].get("address"), "ring": [[round(p[0], 6), round(p[1], 6)] for p in (pl[i]["coordinates"][0] if isinstance(pl[i]["coordinates"][0][0], list) else pl[i]["coordinates"])], "how": "planner_on_plot", "decl": None, "pi": i})
                stats["planner outlines on the plot (not in Lantmäteriet's file)"] += 1
        # a building with no link of its own gets the property's declaration when it has only one
        by_addr = {a.lower(): r["id"] for r in here.values() for a in r["addresses"]}
        for b in out_b:
            if b["decl"] is None and b.get("pi") is not None:
                for a in (pl[b["pi"]].get("all_addresses") or b["address"] or "").split("|"):
                    if a.strip().lower() in by_addr:
                        b["decl"] = by_addr[a.strip().lower()]
                        b["decl_by"] = "address"
                        break
            b.pop("pi", None)
            if b["decl"] is None and len(here) == 1:
                b["decl"] = next(iter(here))
                b["decl_by"] = "property"
            stats["buildings with a declaration" if b["decl"] else "buildings without a declaration"] += 1
        if out_b:
            stats["properties with buildings"] += 1
        elif d.upper() in plot_geom:
            out_b.append({"address": None, "ring": ring_of(plot_geom[d.upper()]), "how": "plot"})
            stats["properties with no building (plot shown)"] += 1
        else:
            stats["properties not in the property map"] += 1
        props.append({
            "designation": d, "address": addr, "apartments": apts, "residential_m2": res_m2, "commercial_m2": com_m2,
            "value_year": vyear, "city_area": carea, "tax_value_ksek": tax, "buildings": out_b,
            "declarations": list(here.values()),
        })

    OUT.write_text(json.dumps({
        "source": "Bostads AB Poseidon, Årsredovisning 2025, Fastighetsförteckning (pp. 73-80), position 31 Dec 2025; "
                  "buildings on each property from Lantmäteriet's property map and building outlines (open data); "
                  "energy declarations from Boverket's register (approved up to 2025-06-30)",
        "today": TODAY,
        "built": "tools/framtiden/build_poseidon_register.py",
        "properties": props,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    for k, v in stats.items():
        print(f"  {k}: {v}")
    print(f"file {OUT.stat().st_size // 1024} kB")
    for p in props:
        if not p["buildings"] or p["buildings"][0]["how"] == "plot":
            print("  ", "no plot" if not p["buildings"] else "plot only", "|", p["designation"], "|", p["address"])


if __name__ == "__main__":
    main()
