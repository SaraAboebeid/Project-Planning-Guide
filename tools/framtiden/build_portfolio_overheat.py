"""Overheating above 26 °C in Poseidon's buildings, today and in future climates, for Framtiden AB's
Residents view (2026-12-16).

Same building bodies, weather files and renovation U-values as build_portfolio_climate.py, with the
EPSM RC model's cooling limit at 26 °C (the Public Health Agency of Sweden's guide value for indoor
temperature in summer, FoHMFS 2014:17) instead of 25 °C: the cooling need is then the heat that would
have to be removed to keep indoors at most 26 °C. The homes have no cooling, so it measures how much
heat above 26 °C the residents live with.

Why not hours above 26 °C: run free-floating (no cooling), the one-zone RC model gives 1,200-2,000
hours a year above 26 °C today even with windows opened whenever it is cooler outside, against
20-135 hours in EnergyPlus for comparable flats - its hour counts are not credible, while its
cooling need ranks buildings consistently.

Two envelopes per climate: as today, and with new windows + insulated walls, roof and ground floor
(BBR 9:92 renovation U-values; heat-recovery ventilation left out - no summer bypass in the model).
Stored per body and climate: [cooling kWh as today, cooling kWh after renovation], and m2.

Cache data/framtiden_overheat_cache.json (a stopped run resumes). Run from the repository root:
    python tools/framtiden/build_portfolio_overheat.py
Then rebuild the per-building file: python tools/framtiden/build_portfolio_buildings.py
"""
from __future__ import annotations

import json
import sys
import time
from multiprocessing import Pool
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
sys.path.insert(0, str(Path(__file__).parent))
from build_portfolio_models import REGISTER, collect  # noqa: E402
from build_portfolio_climate import BBR, CLIMATES  # noqa: E402

CACHE = REPO / "data" / "framtiden_overheat_cache.json"
LIMIT_C = 26.0
_m = _rc = None


def _init():
    global _m, _rc
    import warnings
    warnings.filterwarnings("ignore")
    from backend import main as m, rc_engine
    _m, _rc = m, rc_engine


def run_body(b: dict) -> tuple[str, dict]:
    m, rc = _m, _rc
    try:
        bd = m._resolve_sim_building("se", "gothenburg", b["lat"], b["lon"], None)
        bd = m._with_user_edits_then_fix(bd, None, "se", "gothenburg")
        out = {}
        for key, _, f in CLIMATES:
            epw = str(m.EPW_DIR / f)
            base = rc.simulate(bd, "se", epw, {"cooling_setpoint_c": LIMIT_C})
            u0 = (base.get("inputs") or {}).get("u") or {}
            env = rc.simulate(bd, "se", epw, {"cooling_setpoint_c": LIMIT_C, **{f"u_{p}_override": min(u, u0.get(p) or u) for p, u in BBR.items()}})
            out[key] = [base.get("cooling_kwh") or 0, env.get("cooling_kwh") or 0]
            out["m2"] = base.get("floor_area_m2")
        return b["id"], out
    except Exception as exc:  # noqa: BLE001
        return b["id"], {"error": f"{type(exc).__name__}: {exc}"}


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    reg = json.load(open(REGISTER, encoding="utf-8"))
    _decls, uniq, _lm = collect(reg)
    cache = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
    todo = [b for b in uniq if b["id"] not in cache]
    print(f"{len(uniq)} bodies, {len(todo)} to run", flush=True)
    t0 = time.time()
    if todo:
        with Pool(4, initializer=_init) as pool:
            for i, (bid, res) in enumerate(pool.imap_unordered(run_body, todo, chunksize=4), 1):
                cache[bid] = res
                if i % 20 == 0 or i == len(todo):
                    CACHE.write_text(json.dumps(cache), encoding="utf-8")
                    print(f"  {i}/{len(todo)}  {time.time() - t0:.0f} s", flush=True)
    print(f"done: {sum(1 for v in cache.values() if 'error' not in v)} bodies, {sum(1 for v in cache.values() if 'error' in v)} errors")


if __name__ == "__main__":
    main()
