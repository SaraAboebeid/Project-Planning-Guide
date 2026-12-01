"""
Split EUBUCCO outlines that merge several buildings into Lantmäteriet's own
building outlines, each with its own energy certificate.

EUBUCCO (OSM-based) often draws a row of linked blocks as ONE outline:
Norra Dragspelsgatan / Pianogatan in Järnbrott is a 700 m curve declared as
five buildings (five certificates, built 1963, 1968 and 1993) but one
10,415 m² outline in buildings.json - which then carried one certificate's
data, all 58 entrances, one year, and was simulated as one building.
Lantmäteriet's register draws the five buildings, but its outlines there have
no property designation and no certificate link, so the build could not use
them. The entrance points (belägenhetsadresser) connect them: every outline's
entrances belong to exactly one certificate (Atemp / floor = 0.78-0.81 of each
outline - heated area is measured inside the walls).

For each tool building (not an outbuilding, not already a Lantmäteriet outline):
  1. Lantmäteriet outlines mostly inside it (>= PIECE_INSIDE of their area,
     >= MIN_PIECE_M2, not outbuildings) - at least two, together covering
     >= MIN_COVER of the tool building;
  2. each piece takes the certificate with the most entrances on it
     (entrance points within MAX_DIST_M, each to its nearest piece);
  3. only when the pieces carry at least two DIFFERENT certificates - or are
     all terraced houses ("Småhus radhus": each house its own building, 0-1
     certificates is normal for houses) - is the building replaced by the pieces: each piece keeps the building's height,
     use and district, and gets its certificate's energy, class, year, heated
     area, floors (when they fit the outline) and TABULA U-values; pieces
     without a certificate keep the use but no certificate data.
Then a certificate that now sits on its own piece is taken off any other
building that carried it with a heated area far beyond its outline (> 3x the
outline's floor area: a porch or stair fragment, e.g. Pianogatan 70's 24 m²).

Reads the Lantmäteriet address points from the cached downloads in
data/lm/raw (no login). Gothenburg only for now: its Lantmäteriet outlines
are the `footprints` table in the EPC database.

Writes buildings.json (assets/ and frontend/public/) and
data/analysis/<city>_split_outlines.csv. Records it creates carry
`split_from` (the replaced building's address) and `geom_source:
"lantmateriet_split"`; re-running skips them.

Usage: python tools/se/split_merged_outlines.py gothenburg [--dry-run]
"""
from __future__ import annotations

import copy
import csv
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

import duckdb
import geopandas as gpd
from shapely import wkb
from shapely.geometry import MultiPolygon, Polygon, box
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools" / "se"))
from place_certificates_by_address import ECLASS_COLORS, expand, natural_key, norm, tabula_period  # noqa: E402
from se_cities import get_city  # noqa: E402

EPC_DB = ROOT / "data" / "sensitivity" / "epc_sweden.duckdb"
RAW = ROOT / "data" / "lm" / "raw"
PIECE_INSIDE = 0.6      # share of a Lantmäteriet outline that must lie inside the tool building
MIN_PIECE_M2 = 40.0     # smaller outlines are porches, bins, stair towers
MIN_COVER = 0.7         # the pieces must cover this share of the tool building
MIN_BUILDING_M2 = 150.0 # smaller tool buildings are never merged blocks
MAX_DIST_M = 8.0        # an entrance point sits on or just outside the wall
FRAGMENT_RATIO = 3.0    # heated area > 3x outline floor area → the certificate isn't this building's


def _tabula():
    """(btype, period) → TABULA Sweden archetype values, as the build uses them."""
    import data_pipeline as dp
    return dp._load_tabula_lookup(), dp._use_to_btype


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    city_id = sys.argv[1] if len(sys.argv) > 1 else "gothenburg"
    dry = "--dry-run" in sys.argv
    if city_id != "gothenburg":
        print(f"[split] {city_id}: only Gothenburg is supported (its outlines are the EPC database's footprints table)")
        return 0
    city = get_city(city_id)
    files = [p for p in (ROOT / "assets" / "buildings.json", ROOT / "frontend" / "public" / "buildings.json") if p.exists()]
    recs = json.loads(files[-1].read_text(encoding="utf-8"))
    lo, la, LO, LA = city["bbox4326"]

    # ── Lantmäteriet outlines (not outbuildings) ────────────────────────────────
    con = duckdb.connect(str(EPC_DB), read_only=True)
    con.execute("LOAD spatial;")
    rows = con.execute("""SELECT andamal1, ST_AsWKB(ST_GeomFromWKB(geom)) FROM footprints
                          WHERE ST_Intersects(ST_GeomFromWKB(geom), ST_MakeEnvelope(?, ?, ?, ?))""", [lo, la, LO, LA]).fetchall()
    lm = gpd.GeoDataFrame({"andamal": [r[0] or "" for r in rows]},
                          geometry=[wkb.loads(bytes(r[1])) for r in rows], crs=4326).to_crs(3006)
    lm = lm[~lm["andamal"].str.startswith("Komplement") & lm.is_valid & (lm.area >= MIN_PIECE_M2)].reset_index(drop=True)
    print(f"[split] {len(lm):,} Lantmäteriet outlines (not outbuildings, >= {MIN_PIECE_M2:.0f} m²)", flush=True)

    # ── entrance points → certificate ───────────────────────────────────────────
    area3006 = gpd.GeoSeries([box(lo, la, LO, LA)], crs=4326).to_crs(3006).iloc[0]
    parts = []
    for f in sorted(RAW.glob("belagenhetsadresser_kn*.gpkg")):
        g = gpd.read_file(f, layer="belagenhetsadress", bbox=area3006.bounds)
        if len(g):
            parts.append(g.to_crs(3006))
    pts = gpd.GeoDataFrame(__import__("pandas").concat(parts, ignore_index=True), crs=3006)
    pts = pts[pts["adressomrade_faststalltnamn"].notna() & pts["adressplatsnummer"].notna()].copy()
    pts["label"] = pts["adressomrade_faststalltnamn"] + " " + pts["adressplatsnummer"].astype(str) + pts["bokstavstillagg"].fillna("")
    pts = pts.reset_index(drop=True)
    print(f"[split] {len(pts):,} entrance points", flush=True)

    kommuner = city["region_kommuns"]
    certs = con.execute(f"""
        SELECT FormularId, max(EgenAtemp) atemp, max(EgenAntalPlan) floors, any_value(EgenNybyggAr) built,
               any_value(EgiSpecifikEnergianvandning) energy, any_value(EgiEnergiklass) cls, CAST(max(Godkand) AS VARCHAR) issued,
               list(DISTINCT trim(IdAdr)) FILTER (WHERE trim(IdAdr) NOT IN ('', '-')) addrs
        FROM epc WHERE IdKommun IN ({','.join('?' * len(kommuner))}) AND EgiSpecifikEnergianvandning IS NOT NULL
        GROUP BY 1""", kommuner).fetchdf()
    certs["addrs"] = certs["addrs"].map(lambda v: [str(x) for x in v] if v is not None else [])
    certs = certs.astype(object).where(certs.notna(), None)
    cert = {int(r.FormularId): r for r in certs.itertuples()}
    cert_of_addr: dict[str, int] = {}          # newest declaration per address
    for r in sorted(certs.itertuples(), key=lambda r: r.issued or ""):
        for a in (r.addrs or []):
            for x in expand(str(a)):
                cert_of_addr[norm(x)] = int(r.FormularId)
    addrs_of = {f: {norm(x) for a in (c.addrs or []) for x in expand(str(a))} for f, c in cert.items()}

    tab_lookup, use_to_btype = _tabula()

    # ── tool buildings ──────────────────────────────────────────────────────────
    gdf = gpd.GeoDataFrame({"i": range(len(recs))}, geometry=[Polygon(r["coordinates"][0]) for r in recs], crs=4326).to_crs(3006)
    lm_tree, pt_tree = lm.sindex, pts.sindex
    new_recs: list[dict] = []
    replaced: set[int] = set()
    placed: dict[int, list[int]] = defaultdict(list)     # certificate → new record positions
    report = []
    for i, r in enumerate(recs):
        if r.get("use_cat") == "komplement" or (r.get("geom_source") or "").startswith("lantmateriet") or r.get("split_from"):
            continue
        R = gdf.geometry.iloc[i]
        if not R.is_valid or R.area < MIN_BUILDING_M2:
            continue
        pieces = []
        for j in lm_tree.query(R, predicate="intersects"):
            P = lm.geometry.iloc[j]
            inter = R.intersection(P).area
            if inter >= PIECE_INSIDE * P.area:
                pieces.append(j)
        if len(pieces) < 2:
            continue
        if unary_union([R.intersection(lm.geometry.iloc[j]) for j in pieces]).area < MIN_COVER * R.area:
            continue
        # entrances → nearest piece → certificate
        votes: dict[int, Counter] = defaultdict(Counter)
        labels: dict[int, list[str]] = defaultdict(list)
        for k in pt_tree.query(R.buffer(MAX_DIST_M), predicate="intersects"):
            p = pts.geometry.iloc[k]
            d, j = min((lm.geometry.iloc[j].distance(p), j) for j in pieces)
            if d > MAX_DIST_M:
                continue
            labels[j].append(pts["label"].iloc[k])
            f = cert_of_addr.get(norm(pts["label"].iloc[k]))
            if f:
                votes[j][f] += 1
        piece_cert = {j: (votes[j].most_common(1)[0][0] if votes[j] and
                          (len(votes[j]) == 1 or votes[j].most_common(2)[0][1] > votes[j].most_common(2)[1][1]) else None)
                      for j in pieces}
        distinct = {f for f in piece_cert.values() if f}
        # A terraced row (every piece a Lantmäteriet "Småhus radhus") is split into
        # its houses even with 0-1 certificates: each house is its own building,
        # with walls shared with its neighbours (tools/se/terraced_houses.py).
        row_of_houses = all(lm["andamal"].iloc[j].startswith("Bostad;Småhus radhus") for j in pieces)
        if len(distinct) < 2 and not row_of_houses:
            continue

        replaced.add(i)
        for j in pieces:
            P = lm.geometry.iloc[j]
            P4326 = gpd.GeoSeries([P], crs=3006).to_crs(4326).iloc[0]
            if isinstance(P4326, MultiPolygon):
                P4326 = max(P4326.geoms, key=lambda g: g.area)
            n = copy.deepcopy(r)
            for k in ("energy", "eclass", "eclass_color", "area", "has_epc", "year", "perf_pct", "floors",
                      "cert_addresses", "all_addresses", "address", "cert_by_address",
                      "tabula_period", "tabula_u_wall", "tabula_u_roof", "tabula_u_win", "tabula_heat_z3", "tabula_wall", "tabula_roof"):
                n.pop(k, None)
            n["coordinates"] = [[[round(x, 7), round(y, 7)] for x, y in P4326.exterior.coords]]
            n["footprint_m2"] = round(P.area, 1)
            n["geom_source"] = "lantmateriet_split"
            n["split_from"] = r.get("address") or f"building {i}"
            n["lm_andamal"] = lm["andamal"].iloc[j] or None
            own = sorted(set(labels.get(j, [])), key=natural_key)
            f = piece_cert[j]
            c = cert.get(f) if f else None
            if c is not None:
                addr_list = sorted({str(a) for a in (c.addrs or []) if any(ch.isdigit() for ch in str(a))}, key=natural_key)
                floors_ok = bool(c.floors and c.atemp and 0.5 <= float(c.atemp) / (float(c.floors) * P.area) <= 1.6)
                year = int(c.built) if c.built else None
                period = tabula_period(year) if year else None
                arch = tab_lookup.get((use_to_btype(r.get("use_cat")), period)) if period and period != "post-2005" else None
                n.update({
                    "energy": float(c.energy), "eclass": (c.cls or "").strip().upper() or None,
                    "eclass_color": ECLASS_COLORS.get((c.cls or "").strip().upper()),
                    "year": year, "area": float(c.atemp) if c.atemp else None,
                    "floors": float(c.floors) if floors_ok else None, "has_epc": True,
                    "address": own[0] if own else (addr_list[0] if addr_list else None),
                    "all_addresses": " | ".join(own or addr_list) or None,
                    "cert_addresses": " | ".join(addr_list) or None,
                    "tabula_period": period,
                    "tabula_u_wall": arch["u_wall"] if arch else None, "tabula_u_roof": arch["u_roof"] if arch else None,
                    "tabula_u_win": arch["u_window"] if arch else None, "tabula_heat_z3": arch["heat_z3"] if arch else None,
                    "tabula_wall": arch["constr_wall"] if arch else None, "tabula_roof": arch["constr_roof"] if arch else None,
                    "perf_pct": None, "cert_by_split": f,
                })
            else:
                n.update({"has_epc": False, "address": own[0] if own else None,
                          "all_addresses": " | ".join(own) or None, "floors": None})
            placed[f].append(len(new_recs)) if f else None
            new_recs.append(n)
        report.append({"building": r.get("address"), "footprint_m2": round(R.area), "pieces": len(pieces),
                       "certificates": len(distinct), "pieces_without_certificate": sum(1 for j in pieces if not piece_cert[j]),
                       "certificate_ids": " ".join(str(f) for f in sorted(distinct))})

    # ── fragments that carried a now-placed certificate ─────────────────────────
    stripped = 0
    placed_addrs = {f: addrs_of.get(f, set()) for f in placed}
    for i, r in enumerate(recs):
        if i in replaced or r.get("energy") is None or not r.get("area"):
            continue
        mine = {norm(x) for a in (r.get("cert_addresses") or r.get("all_addresses") or r.get("address") or "").split("|")
                for x in expand(a.strip())}
        hit = next((f for f, A in placed_addrs.items() if mine & A), None)
        if hit is None:
            continue
        fl = r.get("floors") or max(1, round(float(r.get("height") or 3) / 3.2))
        if float(r["area"]) > FRAGMENT_RATIO * float(r.get("footprint_m2") or 0) * float(fl):
            for k in ("energy", "eclass", "eclass_color", "area", "year", "perf_pct", "cert_addresses", "cert_by_address",
                      "tabula_period", "tabula_u_wall", "tabula_u_roof", "tabula_u_win", "tabula_heat_z3", "tabula_wall", "tabula_roof"):
                r[k] = None
            r["has_epc"] = False
            r["cert_moved_to_split"] = hit
            stripped += 1

    out = [r for i, r in enumerate(recs) if i not in replaced] + new_recs
    n_cert = sum(1 for r in new_recs if r.get("cert_by_split"))
    print(f"[split] {len(replaced):,} merged outlines replaced by {len(new_recs):,} Lantmäteriet outlines "
          f"({n_cert:,} with their own certificate); {stripped:,} fragments gave up a certificate that moved; "
          f"buildings {len(recs):,} → {len(out):,}", flush=True)
    rep = ROOT / "data" / "analysis" / f"{city_id}_split_outlines.csv"
    rep.parent.mkdir(parents=True, exist_ok=True)
    if report:
        with open(rep, "w", newline="", encoding="utf-8-sig") as fh:
            w = csv.DictWriter(fh, fieldnames=list(report[0]), delimiter=";")
            w.writeheader(); w.writerows(report)
        print(f"[split] report {rep.relative_to(ROOT)}")
    if dry:
        print("[split] dry run - nothing written")
        return 0
    payload = json.dumps(out, ensure_ascii=False)
    for path in files:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(payload, encoding="utf-8")
        tmp.replace(path)
        print(f"[write] {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
