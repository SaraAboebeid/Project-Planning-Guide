"""Heat-pump houses: does epsm_data 0.8.0's field COP (2.75) make them comparable?

Our heating validation (tools/se/validate_heating_sample.py) skips heat-pump
homes, because a certificate's heating figure for them is the ELECTRICITY bought,
not the heat delivered. epsm_data 0.8.0 adds a sourced Swedish field-average
seasonal COP of 2.75 (Haglund Stignor et al. 2015) for converting simulated heat
to bought energy. Most Swedish houses - and most in Nacka - have heat pumps, so
this opens the house model to a far larger check.

Sample: detached + terraced houses whose newest declaration splits out space
heating (2019+) and is mostly a ground-source, air-water or exhaust-air heat pump
(air-air left out: usually beside wood stoves / electric heaters). Same outline
fit filter as the main validation. Simulated through the app (Step 3 path).
ratio = (simulated heat / 2.75) / declared heating electricity.

Usage: python data/analysis/heatpump_houses_test.py gothenburg|nacka [--n 60] [--seed 42]
"""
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
COP = 2.75
HP_SYSTEMS = {"Ground-source heat pump", "Air-water heat pump", "Exhaust-air heat pump"}


def post(path, body):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=600))


def get(path):
    return json.load(urllib.request.urlopen(API + path, timeout=600))


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    args = sys.argv[1:]
    city = next((a for a in args if not a.startswith("--") and not a.isdigit()), "gothenburg")
    n_total = int(args[args.index("--n") + 1]) if "--n" in args else 60
    seed = int(args[args.index("--seed") + 1]) if "--seed" in args else 42
    fname = "buildings.json" if city == "gothenburg" else f"buildings_{city}.json"
    recs = json.loads((ROOT / "frontend" / "public" / fname).read_text(encoding="utf-8-sig"))
    recs = recs if isinstance(recs, list) else recs.get("buildings", [])

    cands = {"detached house": [], "terraced house": []}
    for r in recs:
        if r.get("use_cat") != "bostad_enfamilj" or r.get("energy") is None or r.get("cert_moved_to_split"):
            continue
        g = "terraced house" if r.get("terraced") else "detached house"
        addr, area, fp = r.get("address"), float(r.get("area") or 0), float(r.get("footprint_m2") or 0)
        if not addr or ":" in addr or area <= 0 or fp <= 0:
            continue
        if r.get("floors"):
            if not (0.5 <= area / (fp * float(r["floors"])) <= 1.6):
                continue
        else:
            implied = area / (0.9 * fp)
            if not (0.6 <= implied <= max(1.0, float(r.get("height") or 0) / 2.3)):
                continue
        c = Polygon(r["coordinates"][0]).centroid
        cands[g].append({"group": g, "address": addr, "lat": round(c.y, 7), "lon": round(c.x, 7), "_rec": r,
                         "year": r.get("year"), "atemp_m2": area})
    rng = random.Random(seed)
    for g in cands:
        rng.shuffle(cands[g])
    print(city, "candidates:", {g: len(v) for g, v in cands.items()}, flush=True)

    sample = []
    for g in cands:
        want, got, pos = n_total // 2, [], 0
        while len(got) < want and pos < len(cands[g]):
            chunk = cands[g][pos:pos + 150]; pos += 150
            res = post("/epc/heating", {"addresses": [c["address"] for c in chunk], "city_id": city})["results"]
            for c in chunk:
                e = res.get(c["address"]) or {}
                h = e.get("heating_kwh_m2")
                if e.get("system") in HP_SYSTEMS and e.get("heating_is_heat_pump_el") and h and 3 <= h <= 200:
                    got.append({**c, "heat_pump": e["system"], "declared_heating_el_kwh_m2": h})
                    if len(got) >= want:
                        break
        print(f"  {g}: {len(got)} of {want} (looked at {min(pos, len(cands[g]))})", flush=True)
        sample += got

    for s in range(0, len(sample), 40):
        chunk = sample[s:s + 40]
        sub = post("/simulation-batch-submit", {"country": "se", "city_id": city, "package_id": "baseline",
                                                 "buildings": [{"lat": c["lat"], "lon": c["lon"], "address": c["address"],
                                                                "building": c["_rec"]} for c in chunk]})
        while True:
            st = get(f"/simulation-batch-status/{sub['batch_id']}")
            if sum(st["counts"].get(k, 0) for k in ("completed", "failed")) == st["total"]:
                break
            time.sleep(1.5)
        for c, row in zip(chunk, sorted(st["buildings"], key=lambda b: b["idf_idx"])):
            c["simulated_heat_kwh_m2"] = (row.get("results") or {}).get("heating_kwh_m2_yr")
        print(f"  simulated {min(s + 40, len(sample))}/{len(sample)}", flush=True)

    for c in sample:
        c.pop("_rec", None)
        sim, dec = c.get("simulated_heat_kwh_m2"), c["declared_heating_el_kwh_m2"]
        c["ratio_heat_over_cop"] = round(sim / COP / dec, 2) if sim and dec else None
    out = ROOT / "data" / "analysis" / f"{city}_heatpump_houses_cop275.csv"
    with open(out, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=list(sample[0]), delimiter=";")
        w.writeheader(); w.writerows(sample)

    def line(name, rows):
        r = [c["ratio_heat_over_cop"] for c in rows if c.get("ratio_heat_over_cop")]
        if not r:
            return
        err = [abs(x - 1) for x in r]
        print(f"{name:28s} {len(r):3d}   {statistics.median(r):6.2f}     {100 * statistics.median(err):5.0f} %"
              f"    {100 * sum(e <= 0.2 for e in err) / len(r):5.0f} %   {100 * sum(e <= 0.3 for e in err) / len(r):5.0f} %")
    print(f"\n{city}: (simulated heat ÷ {COP}) ÷ declared heating electricity")
    print(f"{'group':28s}   n   median   |err|     ±20 %    ±30 %")
    for g in cands:
        line(g, [c for c in sample if c["group"] == g])
    for hp in sorted(HP_SYSTEMS):
        line(hp, [c for c in sample if c["heat_pump"] == hp])
    line("all heat-pump houses", sample)
    print("report", out.relative_to(ROOT))


if __name__ == "__main__":
    main()
