"""Do epsm_data 0.8.0's EPC comparison terms improve simulated-vs-declared heating?

Applies the terms to the stored 200-building validation (residential_best run,
2026-12-01) without re-simulating: a declared "heating" figure includes energy a
building model does not simulate (epsm_data docs/validation.md, profiles/
epc_comparison_v1.json):
  • window airing: 4 kWh/m² Atemp·yr × Fgeo (BFS 2026:9; Göteborg 1480 = 0.9);
  • hot-water circulation losses: BEN normal hot water × (1/0.75 − 1)
    (BEN BFS 2016:12 3 §: flats 25, houses 20 kWh/m²·yr → 8.3 / 6.7).
epsm_data applies both to multifamily only; single-family airing was tested by
them and not accepted. Here every combination is tested on our own model.

Usage: python data/analysis/epsm080_terms_test.py
"""
import csv
import statistics
from pathlib import Path

CSV = Path(__file__).with_name("gothenburg_heating_validation_residential_best.csv")
FGEO = 0.9
AIRING = 4.0 * FGEO
CIRC = {"apartment block": 25 * (1 / 0.75 - 1), "detached house": 20 * (1 / 0.75 - 1), "terraced house": 20 * (1 / 0.75 - 1)}

rows = [r for r in csv.DictReader(open(CSV, encoding="utf-8-sig"), delimiter=";")
        if r["simulated_heating_kwh_m2"] and r["declared_heating_kwh_m2"]]

def stats(rs, add):
    ratios = [(float(r["simulated_heating_kwh_m2"]) + add(r)) / float(r["declared_heating_kwh_m2"]) for r in rs]
    err = [abs(x - 1) for x in ratios]
    return (len(ratios), statistics.median(ratios), 100 * statistics.median(err),
            100 * sum(e <= 0.2 for e in err) / len(err), 100 * sum(e <= 0.3 for e in err) / len(err))

variants = {
    "current model (no terms)": lambda r, g: 0.0,
    "+ airing": lambda r, g: AIRING,
    "+ circulation": lambda r, g: CIRC.get(g, 0.0),
    "+ airing + circulation": lambda r, g: AIRING + CIRC.get(g, 0.0),
}
groups = ["apartment block", "detached house", "terraced house"]
print(f"{'group':16s} {'variant':26s}   n   median ratio   median |err|   ±20 %   ±30 %")
for g in groups + ["all homes"]:
    rs = [r for r in rows if (r["group"] == g if g != "all homes" else r["group"] in groups)]
    for name, f in variants.items():
        n, med, e, w20, w30 = stats(rs, lambda r: f(r, r["group"]))
        print(f"{g:16s} {name:26s} {n:3d}   {med:8.2f}      {e:8.0f} %   {w20:5.0f} % {w30:6.0f} %")
    print()
