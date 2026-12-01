"""
Validation sample: simulated vs declared SPACE HEATING for buildings across a city.

Draws a stratified random sample (apartment blocks, detached houses, terraced
houses, non-residential) of buildings where the comparison is fair:
  • the energy declaration splits out space heating ("Energianvändning för
    uppvärmning", the *UPPV columns - declarations from 2019 on);
  • heating is district heating or direct electric, where energy bought is
    close to heat delivered (heat pumps, oil, gas and wood are left out);
  • the certificate's heated area fits the building outline (1/3x-3x of
    footprint x floors - otherwise the certificate is another building's);
  • not an outbuilding or an entrance fragment.
Each building is simulated through the app's own path (POST
/api/simulation-batch-submit, package "baseline": same weather, rules and
inputs as Steps 2-3) against a running backend, and its simulated space
heating compared with the declared one (GET /api/epc/heating - the figure the
Step 2 table shows).

Writes data/analysis/<city>_heating_validation.csv and prints, per group:
median simulated/declared ratio, median absolute error, share within ±20 %
and ±30 %.

Usage: python tools/se/validate_heating_sample.py [gothenburg] [--n 200] [--seed 42]
"""
from __future__ import annotations

import csv
import json
import random
import statistics
import sys
import time
import urllib.request
from pathlib import Path

from shapely.geometry import Polygon

ROOT = Path(__file__).resolve().parents[2]
API = "http://localhost:8000/api"
GROUPS = {                     # share of the sample
    "apartment block": 0.30,
    "detached house": 0.225,
    "terraced house": 0.225,
    "non-residential": 0.25,
}
FAIR_SYSTEMS = {"District heating", "Direct electric"}


def group_of(r: dict) -> str | None:
    u = r.get("use_cat")
    if u == "bostad_flerfamilj":
        return "apartment block"
    if u == "bostad_enfamilj":
        return "terraced house" if r.get("terraced") else "detached house"
    if u in ("verksamhet", "samhalle"):
        return "non-residential"
    return None


def post(path: str, body: dict) -> dict:
    req = urllib.request.Request(API + path, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=600))


def get(path: str) -> dict:
    return json.load(urllib.request.urlopen(API + path, timeout=600))


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    args = sys.argv[1:]
    city_id = next((a for a in args if not a.startswith("--") and not a.isdigit()), "gothenburg")
    n_total = int(args[args.index("--n") + 1]) if "--n" in args else 200
    seed = int(args[args.index("--seed") + 1]) if "--seed" in args else 42
    recs = json.loads((ROOT / "frontend" / "public" / "buildings.json").read_text(encoding="utf-8"))

    # ── candidates ──────────────────────────────────────────────────────────────
    cands: dict[str, list[dict]] = {g: [] for g in GROUPS}
    for r in recs:
        g = group_of(r)
        if not g or r.get("energy") is None or r.get("cert_moved_to_split"):
            continue
        addr, area, fp = r.get("address"), float(r.get("area") or 0), float(r.get("footprint_m2") or 0)
        if not addr or ":" in addr or area <= 0 or fp <= 0:
            continue
        # The certificate must fit THIS outline (2026-12-01: 1/3-3x let porches with
        # a block's certificate through): with a floor count 0.5-1.6x footprint x
        # floors (as place_certificates_by_address); without one, the floors the
        # heated area implies must fit the measured height.
        if r.get("floors"):
            if not (0.5 <= area / (fp * float(r["floors"])) <= 1.6):
                continue
        else:
            implied = area / (0.9 * fp)
            if not (0.6 <= implied <= max(1.0, float(r.get("height") or 0) / 2.3)):
                continue
        c = Polygon(r["coordinates"][0]).centroid
        cands[g].append({"group": g, "address": addr, "lat": round(c.y, 7), "lon": round(c.x, 7), "_rec": r,
                         "year": r.get("year"), "floors": r.get("floors"), "footprint_m2": fp, "atemp_m2": area,
                         "declared_total_kwh_m2": r.get("energy"), "terrace_position": r.get("terrace_position")})
    rng = random.Random(seed)
    for g in cands:
        rng.shuffle(cands[g])
    print("candidates:", {g: len(v) for g, v in cands.items()}, flush=True)

    # ── keep those with a fair declared heating figure ──────────────────────────
    sample: list[dict] = []
    for g, share in GROUPS.items():
        want, got, pos = round(n_total * share), [], 0
        while len(got) < want and pos < len(cands[g]):
            chunk = cands[g][pos:pos + 150]; pos += 150
            res = post("/epc/heating", {"addresses": [c["address"] for c in chunk], "city_id": city_id})["results"]
            for c in chunk:
                e = res.get(c["address"]) or {}
                h = e.get("heating_kwh_m2")
                if e.get("system") in FAIR_SYSTEMS and h and 5 <= h <= 400 and not e.get("heating_is_heat_pump_el"):
                    got.append({**c, "heating_system": e["system"], "declared_heating_kwh_m2": h, "declared": e.get("issued")})
                    if len(got) >= want:
                        break
        print(f"  {g}: {len(got)} of {want} (looked at {min(pos, len(cands[g]))})", flush=True)
        sample += got

    # ── simulate through the app's batch endpoint ───────────────────────────────
    for s in range(0, len(sample), 50):
        chunk = sample[s:s + 50]
        sub = post("/simulation-batch-submit", {"country": "se", "city_id": city_id, "package_id": "baseline",
                                                 # the exact record: nearest-point lookup can
                                                 # pick a neighbour in dense blocks
                                                 "buildings": [{"lat": c["lat"], "lon": c["lon"], "address": c["address"],
                                                                "building": c["_rec"]} for c in chunk]})
        while True:
            st = get(f"/simulation-batch-status/{sub['batch_id']}")
            if st["overall_status"] in ("completed", "failed") or sum(st["counts"].get(k, 0) for k in ("completed", "failed")) == st["total"]:
                break
            time.sleep(1.5)
        for c, row in zip(chunk, sorted(st["buildings"], key=lambda b: b["idf_idx"])):
            res = row.get("results") or {}
            c["simulated_heating_kwh_m2"] = res.get("heating_kwh_m2_yr")
            c["simulated_floor_area_m2"] = res.get("total_floor_area_m2")
            c["simulated_floors"] = res.get("floors")
            c["simulated_address"] = row.get("address")
            c["status"] = row.get("status")
        print(f"  simulated {min(s + 50, len(sample))}/{len(sample)}", flush=True)

    for c in sample:
        c.pop("_rec", None)
        sim, dec = c.get("simulated_heating_kwh_m2"), c["declared_heating_kwh_m2"]
        c["ratio_sim_to_declared"] = round(sim / dec, 2) if sim and dec else None
    tag = next((args[args.index("--tag") + 1] for _ in [0] if "--tag" in args), "")
    out = ROOT / "data" / "analysis" / f"{city_id}_heating_validation{('_' + tag) if tag else ''}.csv"
    with open(out, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=list(sample[0]), delimiter=";")
        w.writeheader(); w.writerows(sample)

    print("\ngroup               n   median sim/decl   median |error|   within ±20%   within ±30%")
    def line(name, rows):
        r = [c["ratio_sim_to_declared"] for c in rows if c.get("ratio_sim_to_declared")]
        if not r:
            return
        err = [abs(x - 1) for x in r]
        print(f"{name:18s} {len(r):3d}   {statistics.median(r):10.2f}       {100 * statistics.median(err):8.0f} %"
              f"      {100 * sum(e <= 0.2 for e in err) / len(r):6.0f} %      {100 * sum(e <= 0.3 for e in err) / len(r):6.0f} %")
    for g in GROUPS:
        line(g, [c for c in sample if c["group"] == g])
    line("all", sample)
    print(f"\nfailed: {sum(1 for c in sample if c.get('status') != 'completed')} | report {out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
