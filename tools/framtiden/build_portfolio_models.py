"""Energy models of Poseidon's declared buildings for Framtiden AB's Climate goal tab (2026-12-08).

For every current energy declaration on Poseidon's properties (framtiden/src/renovation/
poseidonRegister.json, built by build_poseidon_register.py):

  declared   the declaration's delivered energy by use and carrier (Boverket's register):
             district heating for space heating / hot water, electricity for heating, hot water
             and the building's own services (fastighetsel), heated area, ventilation type.
             Declarations made before 2019 give district heating as one figure: hot water is
             then the energy model's hot water (per m²) and the rest is space heating.
  model      the envelope the renovation measures are costed and calculated on - wall, window,
             roof and ground-floor areas and today's U-values - from the EPSM RC model (the same
             run as the renovation wizard's Step 2: /api/renovation/rc-run, backend/reno_stock.py),
             summed over the declaration's buildings. A declaration whose buildings the planner
             has no outline for (Lantmäteriet-only, e.g. Gårdsten) gets a typical envelope:
             the median per-m² areas and U-values of the modelled buildings of the same decade.

The browser (framtiden/src/portfolio/climate.ts) calibrates each building's heat-loss model to
its declared space heating, so every option starts from the real figure.

Run from the repository root (takes ~10 minutes the first time; results are cached in
data/framtiden_renovation.sqlite3, so later runs and the wizard's Step 2 reuse them):
    python tools/framtiden/build_portfolio_models.py
"""
from __future__ import annotations

import json
import math
import statistics
import sys
import time
from collections import defaultdict
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
REGISTER = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
EPC_DB = REPO / "data" / "sensitivity" / "epc_sweden.duckdb"
OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioModels.json"
BATCH = 50

EL_HEAT = ["EgiElDirekt", "EgiElVatten", "EgiElLuft", "EgiPumpMark", "EgiPumpFranluft", "EgiPumpLuftLuft", "EgiPumpLuftVatten"]
FUELS = ["EgiOlja", "EgiGas", "EgiVed", "EgiFlis", "EgiOvrBiobransle"]
# Forms from 2019 give heating energy per use: "...UPPV" = space heating, "...VV" = hot water
EL_HEAT_U = [k + "UPPV" for k in EL_HEAT]
FUELS_U = [k + "UPPV" for k in FUELS] + [k + "VV" for k in FUELS]


def ring_metrics(ring):
    """Centroid (lon, lat) and area (m²) of a lon/lat ring, local equirectangular projection."""
    lat0 = sum(p[1] for p in ring) / len(ring)
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110540
    pts = [((x - ring[0][0]) * kx, (y - ring[0][1]) * ky) for x, y in ring]
    a = cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(pts, pts[1:] + pts[:1]):
        c = x1 * y2 - x2 * y1
        a += c; cx += (x1 + x2) * c; cy += (y1 + y2) * c
    a /= 2
    if abs(a) < 1e-6:
        return ring[0][0], ring[0][1], 0.0
    cx, cy = cx / (6 * a), cy / (6 * a)
    return ring[0][0] + cx / kx, ring[0][1] + cy / ky, abs(a)


def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else 0.0
    except (TypeError, ValueError):
        return 0.0


def declared(ids):
    import duckdb
    c = duckdb.connect(str(EPC_DB), read_only=True)
    c.execute("create temp table i(x bigint)")
    c.executemany("insert into i values (?)", [[x] for x in ids])
    cols = ["FormularId", "EgiVersion", "EgenAtemp", "EgiFjarrvarme", "EgiFjarrvarmeUPPV", "EgiFjarrvarmeVV", "EgiElVV",
            "EgiFastighet", "EgiPrimarenergital2019", "EgiPrimarenergital2020", "EgiEnergiPrestanda",
            "VentTypFTX", "VentTypFT", "VentTypF", "VentTypSjalvdrag", "EgenNybyggAr"] + EL_HEAT + FUELS + EL_HEAT_U + FUELS_U
    rows = c.execute(f"select distinct on (FormularId) {','.join(cols)} from epc join i on FormularId = x").fetchall()
    out = {}
    for r in rows:
        d = dict(zip(cols, r))
        vent = "FTX" if d["VentTypFTX"] == "Ja" else "FT" if d["VentTypFT"] == "Ja" else "F" if d["VentTypF"] == "Ja" else "S" if d["VentTypSjalvdrag"] == "Ja" else None
        dh_heat, dh_dhw = num(d["EgiFjarrvarmeUPPV"]), num(d["EgiFjarrvarmeVV"])
        out[d["FormularId"]] = {
            "version": int(d["EgiVersion"] or 0),
            "atemp": num(d["EgenAtemp"]),
            # district heating: split by use from 2019; one figure before
            "dh_heat": dh_heat or None, "dh_dhw": dh_dhw or None,
            "dh_total": (dh_heat + dh_dhw) or num(d["EgiFjarrvarme"]),
            "el_heat": sum(num(d[k]) for k in EL_HEAT + EL_HEAT_U), "el_dhw": num(d["EgiElVV"]),
            "heat_pump": any(num(d[k]) > 0 for k in EL_HEAT[3:] + EL_HEAT_U[3:]),
            "fuel": sum(num(d[k]) for k in FUELS + FUELS_U),
            "prop_el": num(d["EgiFastighet"]),
            "pet2020": num(d["EgiPrimarenergital2020"]) or None,
            "vent": vent,
        }
    return out


def collect(reg: dict):
    """Declarations → the planner building bodies they cover (one body per outline, first declaration wins)."""
    decls, bodies, lm_only = {}, [], defaultdict(float)
    for p in reg["properties"]:
        here = {d["id"]: d for d in p["declarations"]}
        groups = defaultdict(list)
        for b in p["buildings"]:
            if b.get("decl") in here and b["how"] != "plot":
                groups[b["decl"]].append(b)
        for fid, d in here.items():
            decls[fid] = {"id": fid, "designation": p["designation"], "built": d["built"], "atemp": d["heated_m2"], "bodies": []}
            ms = [(b, *ring_metrics(b["ring"])) for b in groups.get(fid, [])]
            fp_total = sum(m[3] for m in ms) or 1
            for b, lon, lat, fp in ms:
                if b["how"] == "lantmateriet":
                    lm_only[fid] += fp
                    continue
                bid = f"{lat:.5f},{lon:.5f}"
                decls[fid]["bodies"].append(bid)
                bodies.append({"id": bid, "lat": lat, "lon": lon, "address": b.get("address"), "edits": {},
                               "atemp": round((d["heated_m2"] or 0) * fp / fp_total) or None})
    # one body can carry one declaration only - keep the first
    seen, uniq = set(), []
    for b in bodies:
        if b["id"] not in seen:
            seen.add(b["id"]); uniq.append(b)
    return decls, uniq, lm_only


def _summary(decls, uniq):
    print(f"{len(decls)} declarations, {len(uniq)} building bodies to model, "
          f"{sum(1 for f in decls if not decls[f]['bodies'])} declarations with no planner outline")


def main() -> None:
    reg = json.load(open(REGISTER, encoding="utf-8"))
    decls, uniq, lm_only = collect(reg)
    _summary(decls, uniq)

    from backend import reno_stock as rs
    res: dict = {}
    t0 = time.time()
    for i in range(0, len(uniq), BATCH):
        part = uniq[i:i + BATCH]
        out = rs._rc_run(rs.RcRun(bodies=[rs.RcBody(**b) for b in part]))
        res.update(out["results"])
        print(f"  {min(i + BATCH, len(uniq))}/{len(uniq)}  {time.time() - t0:.0f} s", flush=True)
    errors = {k: v["error"] for k, v in res.items() if v.get("error")}
    print(f"RC done: {len(res) - len(errors)} ok, {len(errors)} errors")

    dec = declared(list(decls))
    out, ratios, peak_per_h = [], defaultdict(list), []
    for fid, d in decls.items():
        rcs = [res[b] for b in d["bodies"] if b in res and not res[b].get("error") and res[b].get("floor_area_m2")]
        model = None
        if rcs:
            area = {k: sum(r.get(f"{k}_area_m2") or 0 for r in rcs) for k in ("wall", "window", "roof")}
            area["floor"] = area["roof"]
            u = {}
            for part, ak in (("wall", "wall"), ("roof", "roof"), ("win", "window"), ("floor", "floor")):
                w = [((r.get("u_used") or {}).get(part), r.get(f"{'roof' if ak == 'floor' else ak}_area_m2") or 0) for r in rcs]
                w = [(x, a) for x, a in w if x and a]
                u[part] = round(sum(x * a for x, a in w) / sum(a for _, a in w), 3) if w else None
            model = {"source": "rc" if not lm_only.get(fid) else "rc_part",
                     "area": {k: round(v, 1) for k, v in area.items()}, "u": u,
                     "rc_heat": round(sum(r["heating_kwh"] or 0 for r in rcs)), "rc_dhw": round(sum(r.get("dhw_kwh") or 0 for r in rcs)),
                     # peak space-heating demand (kW) at the weather file's coldest hour, EPSM RC
                     "rc_peak": round(sum(r.get("peak_heating_kw") or 0 for r in rcs), 1),
                     "model_m2": round(sum(r["floor_area_m2"] for r in rcs)),
                     "archetype": next((r.get("archetype") for r in rcs if r.get("archetype")), None)}
            # a declaration partly on Lantmäteriet-only outlines: scale the envelope up to its whole area
            if lm_only.get(fid) and d["atemp"]:
                f = d["atemp"] / max(model["model_m2"], 1)
                if f > 1.05:
                    model["area"] = {k: round(v * f, 1) for k, v in model["area"].items()}
                    model["rc_peak"] = round(model["rc_peak"] * f, 1)
            h = sum(model["area"][k] * (u.get(pk) or 0) for k, pk in (("wall", "wall"), ("window", "win"), ("roof", "roof"), ("floor", "floor")))                 + 0.42 * (d["atemp"] or model["model_m2"])
            if h > 0 and model["rc_peak"]:
                peak_per_h.append(model["rc_peak"] * 1000 / h)      # the model's effective design temperature difference, K
            if d["atemp"]:
                dec_ = (d["built"] or 0) // 10 * 10
                ratios[dec_].append((model["area"]["wall"] / d["atemp"], model["area"]["window"] / d["atemp"],
                                     model["area"]["roof"] / d["atemp"], u, model["rc_dhw"] / max(model["model_m2"], 1)))
        out.append({**{k: d[k] for k in ("id", "designation", "built", "atemp")}, "declared": dec.get(fid), "model": model})

    # typical envelope for the rest: median per-m² of the same decade (else all)
    allr = [x for v in ratios.values() for x in v]
    def typical(built, atemp):
        rs_ = ratios.get((built or 0) // 10 * 10) or allr
        if len(rs_) < 5:
            rs_ = allr
        med = lambda i: statistics.median(x[i] for x in rs_)
        u = {p: round(statistics.median([x[3][p] for x in rs_ if x[3].get(p)]), 3) for p in ("wall", "roof", "win", "floor")}
        return {"source": "typical", "area": {"wall": round(med(0) * atemp, 1), "window": round(med(1) * atemp, 1),
                "roof": round(med(2) * atemp, 1), "floor": round(med(2) * atemp, 1)}, "u": u,
                "rc_heat": None, "rc_dhw": round(med(4) * atemp), "model_m2": None, "archetype": None,
                # peak: the envelope's heat-loss coefficient × the modelled buildings' median effective ΔT
                "rc_peak": round((med(0) * atemp * u["wall"] + med(1) * atemp * u["win"] + med(2) * atemp * (u["roof"] + u["floor"]) + 0.42 * atemp)
                                 * statistics.median(peak_per_h) / 1000, 1)}
    for o in out:
        if not o["model"] and o["atemp"]:
            o["model"] = typical(o["built"], o["atemp"])

    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_models.py", "date": "2026-12-08",
        "engine": "EPSM RC (epsm_rc 5R1C) via backend/reno_stock.py, Gothenburg weather",
        "declarations": out,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    src = defaultdict(int)
    for o in out:
        src[(o["model"] or {}).get("source", "none")] += 1
    print(dict(src), f"→ {OUT} {OUT.stat().st_size // 1024} kB")
    if errors:
        print("errors (first 10):", list(errors.items())[:10])


if __name__ == "__main__":
    main()
