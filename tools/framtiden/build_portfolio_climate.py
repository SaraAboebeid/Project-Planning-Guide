"""Today's and future weather for Framtiden AB's Climate goal tab (2026-12-08).

For every planner building body of Poseidon's energy declarations (the same bodies as
build_portfolio_models.py), the EPSM RC model (backend/rc_engine.py) is run with five weather
files and seven envelopes:

  weather   today          Gothenburg-Landvetter typical year 2011-2025 (TMYx) - the same station
                           as the future files, so the change is climate, not location
            2050 moderate  CNRM-CM6-1-HR, SSP2-4.5 (emissions peak mid-century)
            2050 high      CNRM-CM6-1-HR, SSP5-8.5 (emissions keep rising)
            2080 moderate  EC-Earth3, SSP2-4.5
            2080 high      EC-Earth3, SSP5-8.5
  envelope  as today; windows / walls / roof / ground floor each at Boverket's renovation U-value
            (BBR 9:92: windows 1.2, walls 0.18, roof 0.13, ground floor 0.15 - never worse than
            today); heat-recovery ventilation (75 %); all of these together.

Also stored: each weather file's hourly outdoor temperature (the hourly heat-demand chart).
Stored per declaration and weather: space heating (kWh), cooling need (kWh to keep indoors at
most 25 °C - Poseidon's homes have no cooling, so this is the overheating the residents feel)
and peak heating (kW), for each envelope. The browser (framtiden/src/portfolio/climate.ts) uses
the ratios to today's model on top of the building's declared energy.

Run from the repository root, after build_portfolio_models.py (≈20 min on 4 processes;
finished bodies are kept in data/framtiden_climate_cache.json, so a stopped run resumes):
    python tools/framtiden/build_portfolio_climate.py
    python tools/framtiden/build_portfolio_climate.py --write   # only write the JSON from what is finished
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

OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioClimate.json"
CACHE = REPO / "data" / "framtiden_climate_cache.json"
CLIMATES = [
    ("today", "Today", "SWE_VG_Gothenburg-Landvetter.AP.025260_TMYx.2011-2025.epw"),
    ("2050m", "2050, moderate emissions", "SWE_VG_Gothenburg-Landvetter.AP_CNRM-CM6-1-HR_ssp245_2050.epw"),
    ("2050h", "2050, high emissions", "SWE_VG_Gothenburg-Landvetter.AP_CNRM-CM6-1-HR_ssp585_2050.epw"),
    ("2080m", "2080, moderate emissions", "SWE_VG_Gothenburg-Landvetter.AP_EC-Earth3_ssp245_2080.epw"),
    ("2080h", "2080, high emissions", "SWE_VG_Gothenburg-Landvetter.AP_EC-Earth3_ssp585_2080.epw"),
]
BBR = {"win": 1.2, "wall": 0.18, "roof": 0.13, "floor": 0.15}      # BBR 9:92, renovation
FTX_EFF = 0.75
VARIANTS = ["base", "win", "wall", "roof", "floor", "ftx", "all"]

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
            base = rc.simulate(bd, "se", epw, {})
            u0 = (base.get("inputs") or {}).get("u") or {}
            row = {"base": base}
            for part, u in BBR.items():
                row[part] = rc.simulate(bd, "se", epw, {f"u_{part}_override": min(u, u0.get(part) or u)})
            row["ftx"] = rc.simulate(bd, "se", epw, {"heat_recovery_override": FTX_EFF})
            row["all"] = rc.simulate(bd, "se", epw, {**{f"u_{p}_override": min(u, u0.get(p) or u) for p, u in BBR.items()},
                                                     "heat_recovery_override": FTX_EFF})
            out[key] = {v: [r.get("heating_kwh") or 0, r.get("cooling_kwh") or 0, r.get("peak_heating_kw") or 0] for v, r in row.items()}
            out["m2"] = base.get("floor_area_m2")
        return b["id"], out
    except Exception as exc:  # noqa: BLE001
        return b["id"], {"error": f"{type(exc).__name__}: {exc}"}


def main() -> None:
    reg = json.load(open(REGISTER, encoding="utf-8"))
    decls, uniq, lm_only = collect(reg)
    cache = {}
    for _ in range(5):          # the cache may be mid-write by a running build
        try:
            cache = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
            break
        except json.JSONDecodeError:
            time.sleep(1)
    todo = [] if "--write" in sys.argv else [b for b in uniq if b["id"] not in cache]
    print(f"{len(uniq)} bodies, {len(todo)} to run", flush=True)
    t0 = time.time()
    if todo:
        with Pool(4, initializer=_init) as pool:
            for i, (bid, res) in enumerate(pool.imap_unordered(run_body, todo, chunksize=4), 1):
                cache[bid] = res
                if i % 20 == 0 or i == len(todo):
                    CACHE.write_text(json.dumps(cache), encoding="utf-8")
                    print(f"  {i}/{len(todo)}  {time.time() - t0:.0f} s", flush=True)

    out = {}
    for fid, d in decls.items():
        rs = [cache[b] for b in d["bodies"] if b in cache and "error" not in cache[b]]
        if not rs:
            continue
        m2 = sum(r["m2"] or 0 for r in rs)
        out[fid] = {"m2": round(m2), **{k: {v: [round(sum(r[k][v][i] for r in rs), 1 if i == 2 else 0) for i in range(3)]
                                           for v in VARIANTS} for k, _, _ in CLIMATES}}
    errors = sum(1 for v in cache.values() if "error" in v)
    # each weather file's hourly outdoor temperature (°C) - the portfolio's hourly heat-demand chart
    t_out = {}
    for k, _, f in CLIMATES:
        lines = (REPO / "data" / "epw" / f).read_text(encoding="utf-8", errors="replace").splitlines()[8:]
        t_out[k] = [round(float(x.split(",")[6]), 1) for x in lines if x.count(",") > 6][:8760]
    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_climate.py", "date": "2026-12-08",
        "engine": "EPSM RC (epsm_rc 5R1C), backend/rc_engine.py",
        "climates": [{"key": k, "label": l, "file": f} for k, l, f in CLIMATES],
        "variants": VARIANTS, "renovation_u": BBR, "ftx_eff": FTX_EFF,
        "fields": "per declaration, weather and envelope: [space heating kWh, cooling need kWh, peak heating kW]; m2 = modelled floor area",
        "t_out": t_out,
        "declarations": out,
    }, separators=(",", ":")), encoding="utf-8")
    print(f"{len(out)} declarations, {errors} body errors → {OUT} {OUT.stat().st_size // 1024} kB")


if __name__ == "__main__":
    main()
