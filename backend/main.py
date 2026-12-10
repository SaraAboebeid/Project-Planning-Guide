"""
FastAPI backend — wraps existing Python modules (EPC, TABULA, Boverket, sensitivity).
Run:  uvicorn backend.main:app --reload --port 8000
"""
from __future__ import annotations

import gzip
import json
import logging
import math
import os
import sys
import threading
from pathlib import Path

logger = logging.getLogger(__name__)

# ── API keys — supplied via environment variables (see .env.example) ─────────
# Optional: load a local .env file when running outside Docker.
try:
    from dotenv import load_dotenv  # type: ignore
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
except ImportError:
    pass
# ────────────────────────────────────────────────────────────────────────────
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

# Allow imports from the project root so existing modules work unchanged
PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from tools.idf.generate_idf import build_shoebox_idf
from backend import simdb
from backend import accounts
from backend import pv_optimizer
from backend import staged_plan
# Framtiden renovation section (2026-12-04): Poseidon's renovation wizard backend, own prefix + database.
from backend import reno_stock, reno_catalogue, reno_staged
# Framtiden AB reviews the renovation reports Poseidon sends (backend/reviews.py, 2026-12-10).
from backend import reviews

app = FastAPI(title="Project Planning Guide API", version="0.1.0")
# Email sign-in + saved projects (backend/accounts.py).
app.include_router(accounts.router)
# Staged renovation plan: MILP timing of measures within a budget (backend/staged_plan.py).
app.include_router(staged_plan.router)
app.include_router(reno_stock.router)
app.include_router(reno_catalogue.router)
app.include_router(reno_staged.router)
app.include_router(reviews.router)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _json_errors_with_cors(request, call_next):
    """Turn an unhandled exception into a CORS-visible JSON 500.

    Starlette's default 500 is produced above the CORS middleware, so it carries
    no Access-Control-Allow-Origin header. The browser then refuses to expose the
    response and `fetch` rejects with a bare network error — which is how a crash
    inside one endpoint showed up in the viewer as "backend not reachable on
    :8000" while the server was in fact running and healthy. Returning the error
    ourselves, with the header attached, means the UI reports what actually
    happened. The traceback still goes to the server log.
    """
    try:
        return await call_next(request)
    except Exception:
        import traceback as _tb
        _tb.print_exc()
        return JSONResponse(
            status_code=500,
            content={"detail": "Internal server error — see the backend log for the traceback."},
            headers={"Access-Control-Allow-Origin": "*"},
        )

# Pre-load and gzip the buildings data once at startup

# ── Reverse geocode cache (lat/lon → street address, persists for server lifetime) ─
import re as _re
_REVERSE_GEOCODE_CACHE: dict[tuple[float, float], str | None] = {}
# Detect Swedish cadastral IDs like "JÄRNBORTT 134:3" or "PIXBO 1:162"
_CADASTRAL_RE = _re.compile(r'^\S.*\s\d+:\d+\s*$')
_BUILDINGS_GZ: bytes | None = None
_BUILDINGS_LIST: list | None = None

def _sanitize(obj):
    """Recursively replace NaN/Inf floats with None so JSON serialization never fails."""
    if isinstance(obj, float) and (obj != obj or obj == float("inf") or obj == float("-inf")):
        return None
    if isinstance(obj, dict):
        return {k: _sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(v) for v in obj]
    return obj

def _get_buildings_list() -> list:
    global _BUILDINGS_LIST
    if _BUILDINGS_LIST is None:
        data_path = PROJECT_ROOT / "frontend" / "public" / "buildings.json"
        raw = json.loads(data_path.read_text(encoding="utf-8-sig"))
        _BUILDINGS_LIST = _sanitize(raw)
    return _BUILDINGS_LIST

# ── Other Swedish cities (tools/se/se_cities.py) ─────────────────────────────
# Gothenburg stays the single buildings.json above. A city built with
# tools/se/build_city.py writes buildings_<slug>.json; requests whose point lies
# in that city's bbox are served from it. Points anywhere else resolve to the
# Gothenburg list, so Gothenburg behaves exactly as before.
_SE_CITY_BUILDINGS: dict[str, list] = {}


def _se_cities() -> dict:
    """Hand-configured Swedish cities plus municipalities built on demand
    (data/se/dynamic_cities.json, re-read so a finished build shows up at once).
    Each built municipality's weather file joins CITY_TO_EPW."""
    try:
        from tools.se.se_cities import load_cities
        cities = load_cities()
    except Exception:
        return {}
    for key, c in cities.items():
        if c.get("epw"):
            CITY_TO_EPW.setdefault(key, c["epw"])
    return cities


def _se_city_file(city_id: str) -> Path:
    slug = (_se_cities().get(city_id) or {}).get("slug", city_id)
    return PROJECT_ROOT / "frontend" / "public" / f"buildings_{slug}.json"


def _se_city_at(lat: float, lon: float) -> str:
    """Swedish city id whose built payload covers the point; 'gothenburg' otherwise."""
    for key, c in _se_cities().items():
        if key == "gothenburg" or (c.get("on_demand") and not c.get("built")):
            continue
        lo, la, LO, LA = c["bbox4326"]
        if lo <= lon <= LO and la <= lat <= LA and _se_city_file(key).exists():
            return key
    return "gothenburg"


def _se_buildings(city_id: str | None) -> list:
    if not city_id or city_id == "gothenburg" or not _se_city_file(city_id).exists():
        return _get_buildings_list()
    if city_id not in _SE_CITY_BUILDINGS:
        raw = json.loads(_se_city_file(city_id).read_text(encoding="utf-8-sig"))
        _SE_CITY_BUILDINGS[city_id] = _sanitize(raw)
    return _SE_CITY_BUILDINGS[city_id]


def _se_buildings_at(lat: float, lon: float) -> list:
    return _se_buildings(_se_city_at(lat, lon))


@app.on_event("startup")
def _warm_caches() -> None:
    """Load the big lookups in the background as soon as the server starts.
    Cold, Gothenburg's 93k buildings take ~8 s to parse, and that used to land
    on whoever clicked first after a restart (a 1-building simulation took 22 s
    instead of ~7). Runs in a thread so startup itself is not delayed."""
    import threading

    def warm() -> None:
        try:
            _se_cities()
            recs = _se_buildings("gothenburg")
            # The energy-declaration lookup opens its database on first use.
            home = next((b for b in recs if b.get("use_cat") == "bostad_flerfamilj" and b.get("address")), None)
            if home:
                _with_epc_dhw(home, "se", "gothenburg")
            _centroids_of(recs)
            # The RC model's solar series for the weather file (~4 s, once).
            from backend import rc_engine
            rc_engine._weather(str(EPW_DIR / CITY_TO_EPW["gothenburg"]))
            print(f"[warm] buildings ready: {len(recs)} in Gothenburg")
        except Exception as exc:  # noqa: BLE001 — warming is best-effort
            print(f"[warm] skipped: {exc}")

    threading.Thread(target=warm, name="warm-caches", daemon=True).start()


@app.get("/api/se/cities")
def se_cities_built():
    """Swedish cities with a built building payload (Gothenburg always)."""
    out = []
    for key, c in _se_cities().items():
        built = key == "gothenburg" or (_se_city_file(key).exists() and c.get("built", True))
        out.append({"id": key, "name": c["name"], "kommun": c.get("kommun"),
                    "kommun_code": c.get("kommun_code"), "bbox4326": c["bbox4326"],
                    "center": c.get("center"), "on_demand": bool(c.get("on_demand")),
                    "stats": c.get("stats"), "built": built})
    return {"cities": out}


@app.get("/api/se/city-stats")
def se_city_stats(city_id: str = Query("gothenburg")):
    """Home-page counts for one Swedish city, defined exactly as the Gothenburg
    country profile defines them (has_epc / tabula_period), plus how many carry
    real EPC energy. Gothenburg reads the same list, so its numbers are unchanged."""
    records = _se_buildings(city_id)
    return {
        "city_id": city_id,
        "buildings": len(records),
        "epc_match": sum(1 for r in records if r.get("has_epc")),
        "tabula_match": sum(1 for r in records if r.get("tabula_period")),
        "with_energy": sum(1 for r in records if r.get("energy") is not None),
    }


# ── Build any Swedish municipality on demand (tools/se/build_any_city.py) ─────
_SE_BUILD_DIR = PROJECT_ROOT / "data" / "se" / "builds"
_SE_BUILD_PROCS: dict[str, "subprocess.Popen"] = {}


@app.get("/api/se/kommuner")
def se_kommuner():
    """All 290 municipalities (tools/se/kommuner.py), marked built / building."""
    path = PROJECT_ROOT / "data" / "se" / "kommuner.json"
    if not path.exists():
        raise HTTPException(404, "Municipality list not built - run: python tools/se/kommuner.py")
    built = {c.get("kommun_code") for c in _se_cities().values()
             if c.get("kommun_code") and c.get("built")}
    built.add("1480")                                        # Gothenburg
    if _se_city_file("malmo").exists():
        built.add("1280")
    out = []
    for k in json.loads(path.read_text(encoding="utf-8")):
        proc = _SE_BUILD_PROCS.get(k["code"])
        out.append({"code": k["code"], "name": k["name"], "slug": k["slug"], "lan": k["lan"],
                    "epc_with_energy": k["epc_with_energy"], "built": k["code"] in built,
                    "building": bool(proc and proc.poll() is None)})
    return {"kommuner": out}


from pydantic import BaseModel  # noqa: E402 (defined here, before the module's later import)


class SeBuildRequest(BaseModel):
    code: str


@app.post("/api/se/cities/build")
def se_build_city(req: SeBuildRequest):
    """Start building a municipality in the background; poll /api/se/cities/build/{code}."""
    import subprocess
    code = (req.code or "").strip()
    if not code.isdigit() or len(code) != 4:
        raise HTTPException(422, "code must be a 4-digit municipality code")
    running = _SE_BUILD_PROCS.get(code)
    if running and running.poll() is None:
        return se_build_status(code)
    log = _SE_BUILD_DIR / f"{code}.stdout.log"
    _SE_BUILD_DIR.mkdir(parents=True, exist_ok=True)
    _SE_BUILD_PROCS[code] = subprocess.Popen(
        [sys.executable, "tools/se/build_any_city.py", code], cwd=PROJECT_ROOT,
        stdout=open(log, "w", encoding="utf-8"), stderr=subprocess.STDOUT,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    return {"code": code, "state": "starting"}


@app.get("/api/se/cities/build/{code}")
def se_build_status(code: str):
    path = _SE_BUILD_DIR / f"{code}.json"
    proc = _SE_BUILD_PROCS.get(code)
    if not path.exists():
        if proc and proc.poll() is None:
            return {"code": code, "state": "starting"}
        raise HTTPException(404, f"No build for {code}")
    for attempt in range(10):   # the build script may be swapping the file in right now
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            break
        except (PermissionError, ValueError):
            __import__("time").sleep(0.05 * (attempt + 1))
    else:
        return {"code": code, "state": "running"}
    # The script died without writing its final state (killed, crashed on import).
    if d.get("state") == "running" and proc and proc.poll() not in (None, 0):
        d.update(state="failed", error=f"build process exited with code {proc.returncode}")
    return d


def _load_buildings() -> bytes:
    global _BUILDINGS_GZ
    if _BUILDINGS_GZ is None:
        raw = json.dumps(_get_buildings_list()).encode()
        _BUILDINGS_GZ = gzip.compress(raw, compresslevel=6)
    return _BUILDINGS_GZ

def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return distance in metres between two lat/lon points."""
    R = 6_371_000
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2) ** 2
    return R * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


# ── Health ──────────────────────────────────────────────────────────────────
@app.get("/api/health")
def health():
    return {"status": "ok"}


# ── Viewer config ───────────────────────────────────────────────────────────
# CARTO's basemaps.cartocdn.com needs an API key. Without one it still answers
# 200, but stamps "API KEY REQUIRED" across every tile - so the viewer's map
# (and the landing-page hero, which iframes the viewer) degraded silently.
# The key lives in .env as CARTO_API and reaches the viewer only through here,
# as ready-made tile templates. It is not secret in the server-side sense -
# CARTO's own examples put it in client tile URLs, so the browser sees it
# regardless - the point is that it stays out of committed source. With no key,
# light/dark are omitted and the viewer keeps its keyless Esri canvases.
@app.get("/api/viewer-config")
def viewer_config():
    key = os.environ.get("CARTO_API", "").strip().strip("\"'")
    basemaps: dict[str, dict] = {}
    if key:
        credit = "© OpenStreetMap contributors © CARTO"
        for mode, style in (("light", "light_all"), ("dark", "dark_all")):
            basemaps[mode] = {
                "tiles": [f"https://a.basemaps.cartocdn.com/{style}/{{z}}/{{x}}/{{y}}.png?key={key}"],
                "credit": credit,
            }
    # Cesium ion token (CESIUM_ION_TOKEN in .env) for Google Photorealistic 3D
    # Tiles in the home page's 3D background (frontend/public/city_bg.html). That
    # page only looked in the browser's localStorage, so wherever nobody had typed
    # a token into the 3D viewer it fell back to a flat dark map.
    ion = os.environ.get("CESIUM_ION_TOKEN", "").strip().strip("\"'")
    return {"basemaps": basemaps, "basemap_provider": "carto" if key else "esri",
            **({"ion_token": ion} if ion else {})}


def _resolve_facade_ml_url(default: str | None = None) -> str:
    """Resolve facade ML URL from env with backward-compatible aliases.

    Canonical name is FACADE_ML_URL; FACADE_MODEL_URL is accepted for
    compatibility with older deploy files.
    """
    ml_url = os.environ.get("FACADE_ML_URL", "").strip()
    model_url = os.environ.get("FACADE_MODEL_URL", "").strip()

    if ml_url and model_url and ml_url != model_url:
        print(
            "[config] Warning: FACADE_ML_URL and FACADE_MODEL_URL differ; "
            f"using FACADE_ML_URL={ml_url}"
        )

    chosen = ml_url or model_url or (default or "")
    # The ML service always runs on the HOST. `host.docker.internal` only resolves
    # from inside a container - when the backend itself runs on the host (dev), that
    # default made every detection fail with 503, silently leaving only AI vision.
    if not (ml_url or model_url) and "host.docker.internal" in chosen and not Path("/.dockerenv").exists():
        chosen = chosen.replace("host.docker.internal", "localhost")
    return chosen.rstrip("/")


@app.get("/api/status")
async def status():
    """Live status of the optional integrations, for the Settings → Connections
    panel: whether an AI key is configured, and whether EPSM (energy simulation)
    and the on-host façade-ML service are reachable."""
    import httpx
    openai_on = bool(os.environ.get("OPENAI_API_KEY", "").strip())
    anthropic_on = bool(os.environ.get("ANTHROPIC_API_KEY", "").strip())
    epsm_url = os.environ.get("EPSM_BASE_URL", "http://localhost:8010").strip()
    facade_url = _resolve_facade_ml_url(default="http://host.docker.internal:8021")

    async def reachable(url: str) -> bool:
        try:
            async with httpx.AsyncClient(timeout=3.0) as client:
                r = await client.get(url)
                return r.status_code < 500
        except Exception:
            return False

    return {
        "ai": {
            "configured": openai_on or anthropic_on,
            "provider": "anthropic" if anthropic_on else ("openai" if openai_on else None),
        },
        "epsm": {"reachable": await reachable(epsm_url) if epsm_url else False, "url": epsm_url},
        "facade_ml": {"reachable": await reachable(f"{facade_url}/health") if facade_url else False, "url": facade_url},
    }


# ── UK data (English Housing Survey 2024-25 + OSM/EPC city buildings) ───────
_UK_DIR = PROJECT_ROOT / "frontend" / "public" / "uk"
_BE_DIR = PROJECT_ROOT / "frontend" / "public" / "be"

# Countries whose buildings come as district payloads (tools/<cc>/ pipelines)
# rather than Sweden's single city-wide buildings.json. Same record schema.
_DISTRICT_COUNTRIES = {
    "gb": (_UK_DIR, "python tools/uk/ingest_ehs.py && python tools/uk/uk_data_pipeline.py"),
    "be": (_BE_DIR, "python tools/be/ingest_tabula.py && python tools/be/ingest_statbel.py "
                    "&& python tools/be/ingest_urbis3d.py && python tools/be/be_data_pipeline.py"),
}


def _district_cc(country: str | None) -> str | None:
    """'gb'/'be' for a district-payload country ('uk' is an alias), else None (Sweden)."""
    cc = (country or "").lower()
    cc = "gb" if cc == "uk" else cc
    return cc if cc in _DISTRICT_COUNTRIES else None


def _read_uk_json(name: str, cc: str = "gb"):
    base, how = _DISTRICT_COUNTRIES[cc]
    path = base / name
    if not path.exists():
        raise HTTPException(404, f"{name} not built yet - run: {how}")
    return json.loads(path.read_text(encoding="utf-8"))


@app.get("/api/uk/cities")
def uk_cities():
    """Registry of built UK focus cities (London, Birmingham, Nottingham, ...)."""
    return _read_uk_json("cities.json")


@app.get("/api/uk/ehs")
def uk_ehs():
    """English Housing Survey 2024-25 headline KPIs + annex tables."""
    return _read_uk_json("ehs_2024_25.json")


@app.get("/api/uk/epc-band-priors")
def uk_epc_band_priors():
    """P(EPC band | dwelling age/type/tenure/region), derived from EHS 2024-25."""
    return _read_uk_json("epc_band_priors.json")


@app.get("/api/uk/retrofit-cost")
def uk_retrofit_cost():
    """Mean/median cost to reach EPC band C, by dwelling age/type/tenure/region."""
    return _read_uk_json("retrofit_cost_band_c.json")


@app.get("/api/uk/tabula")
def uk_tabula():
    """
    EPISCOPE/TABULA England envelope archetypes (BRE, Sept 2014): as-built
    U-values (roof/wall/floor/window/door) and heating demand by dwelling type
    and construction era, plus standard/ambitious refurbishment scenarios.
    Mirrors _TABULA_U in this file, which is the Swedish equivalent.
    """
    return _read_uk_json("tabula_gb.json")


@app.get("/api/uk/buildings/{city_id}")
def uk_buildings(city_id: str):
    """Extruded building payload for one UK focus city, same schema as /api/buildings."""
    registry = _read_uk_json("cities.json")
    city = next((c for c in registry["cities"] if c["id"] == city_id), None)
    if city is None:
        known = ", ".join(c["id"] for c in registry["cities"]) or "none built yet"
        raise HTTPException(404, f"Unknown city '{city_id}'. Built cities: {known}")
    return _read_uk_json(Path(city["data_file"]).name)


# Cached per city_id - mirrors _get_buildings_list()'s single-file cache, just
# keyed by which UK district's JSON to load.
_UK_BUILDINGS_CACHE: dict[str, list] = {}

def _get_uk_buildings_list(city_id: str, cc: str = "gb") -> list:
    key = f"{cc}:{city_id}"
    if key not in _UK_BUILDINGS_CACHE:
        registry = _read_uk_json("cities.json", cc)
        city = next((c for c in registry["cities"] if c["id"] == city_id), None)
        if city is None:
            known = ", ".join(c["id"] for c in registry["cities"]) or "none built yet"
            raise HTTPException(404, f"Unknown city '{city_id}'. Built cities: {known}")
        raw = _read_uk_json(Path(city["data_file"]).name, cc)
        _UK_BUILDINGS_CACHE[key] = _sanitize(raw)
    return _UK_BUILDINGS_CACHE[key]


_UK_CENTROID_CACHE: dict[str, list[tuple[float, float]]] = {}


def _district_centroids(city_id: str, cc: str = "gb") -> list[tuple[float, float]]:
    """(lat, lon) centroid per building, aligned with _get_uk_buildings_list.
    Computed once per district: re-deriving 130k centroids (whole Liège) on
    every lookup cost ~2.5 s per request."""
    key = f"{cc}:{city_id}"
    buildings = _get_uk_buildings_list(city_id, cc)
    cached = _UK_CENTROID_CACHE.get(key)
    if cached is None or len(cached) != len(buildings):
        cached = [_polygon_centroid(b.get("coordinates") or []) for b in buildings]
        _UK_CENTROID_CACHE[key] = cached
    return cached


def _resolve_uk_city_id(lat: float, lon: float, cc: str = "gb") -> str:
    """Nearest built district (UK or Belgium) to a point, so callers don't need
    their own copy of the district registry - mirrors how Sweden's /api/building
    never asks the caller which "area" a point is in either."""
    registry = _read_uk_json("cities.json", cc)
    cities = registry["cities"]
    if not cities:
        raise HTTPException(404, f"No {cc.upper()} cities built yet")
    nearest = min(cities, key=lambda c: _haversine_m(lat, lon, c["lat"], c["lon"]))
    if _haversine_m(lat, lon, nearest["lat"], nearest["lon"]) > nearest.get("radius_m", 1200) * 2:
        raise HTTPException(404, f"No built {cc.upper()} district near this point")
    return nearest["id"]


@app.get("/api/uk/building")
def get_uk_building(lat: float = Query(...), lon: float = Query(...), city_id: str | None = Query(None)):
    """UK equivalent of /api/building - nearest real building within 150m of a
    point, enriched with the same true-perimeter geometry fields (this session's
    Phase 1 work), reusing the exact same helpers get_building() uses. Unlike
    Sweden, UK's own per-building tabula_u_wall/roof/win/period are already
    computed by tools/uk/uk_data_pipeline.py, so there's no TABULA/BBR
    derivation fallback needed here - just read them straight off the record.
    city_id is optional - when omitted, the nearest built UK district is
    resolved automatically (see _resolve_uk_city_id).
    """
    return _district_building(lat, lon, city_id, "gb")


def _district_building(lat: float, lon: float, city_id: str | None, cc: str) -> dict:
    if not city_id:
        city_id = _resolve_uk_city_id(lat, lon, cc)
    buildings = _get_uk_buildings_list(city_id, cc)

    candidates: list[tuple[float, dict]] = []
    # Cheap degree box (>150 m in any direction at Belgian/UK latitudes) before the
    # haversine - 130k haversines per lookup was most of a whole-municipality request.
    dlat, dlon = 0.0015, 0.0015 / max(0.2, math.cos(math.radians(lat)))
    for b, (c_lat, c_lon) in zip(buildings, _district_centroids(city_id, cc)):
        if abs(c_lat - lat) > dlat or abs(c_lon - lon) > dlon:
            continue
        if c_lat == 0.0 and c_lon == 0.0:
            continue
        d = _haversine_m(lat, lon, c_lat, c_lon)
        if d <= 150:
            candidates.append((d, b))

    if not candidates:
        raise HTTPException(404, f"No building found within 150 m of the given point in '{city_id}'")

    best_dist, best = min(candidates, key=lambda item: item[0])

    footprint: float | None = None
    if best.get("footprint_m2") and best["footprint_m2"] > 0:
        footprint = round(float(best["footprint_m2"]), 1)
    else:
        fp = _shoelace_m2(best.get("coordinates") or [])
        if fp and fp > 0:
            footprint = round(fp, 1)

    c_lat, c_lon = _polygon_centroid(best.get("coordinates") or [])

    perimeter_m = _ring_perimeter_m(best.get("coordinates") or [])
    height_val = best.get("height")
    wall_area_m2 = (
        round(perimeter_m * float(height_val), 1)
        if perimeter_m and height_val
        else None
    )

    return _uk_building_response(best, footprint, perimeter_m, wall_area_m2, c_lat, c_lon, best_dist, cc)


# ── Belgium (Brussels UrbIS / Flemish GRB districts, TABULA BE, Statbel) ──────
@app.get("/api/be/cities")
def be_cities():
    """Registry of built Belgian districts (Brussels, Gent, ...)."""
    return _read_uk_json("cities.json", "be")


@app.get("/api/be/tabula")
def be_tabula():
    """TABULA Belgium (VITO): as-built U-values and heating need by type and
    period, with standard and advanced refurbishment variants."""
    return _read_uk_json("tabula_be.json", "be")


@app.get("/api/be/statbel")
def be_statbel():
    """Statbel building stock: construction-period counts per municipality x type."""
    return _read_uk_json("statbel_building_stock.json", "be")


@app.get("/api/be/buildings/{city_id}")
def be_buildings(city_id: str):
    """Extruded building payload for one Belgian district, same schema as /api/uk/buildings."""
    return _get_uk_buildings_list(city_id, "be")


@app.get("/api/be/coverage")
def be_coverage(city: str = Query(..., description="City name as in the app, e.g. 'Brussels', 'Liège'")):
    """Outline of the area a Belgian city's buildings cover, for Step 1's map
    highlight and its "is this address inside?" check."""
    return _district_coverage(city, "be")


@app.get("/api/uk/coverage")
def uk_coverage(city: str = Query(..., description="City name as in the app, e.g. 'Rotherham', 'London'")):
    """Same outline for the built UK districts (London's four districts come back
    as one multi-polygon, Rotherham as its 4 km circle)."""
    return _district_coverage(city, "gb")


def _district_coverage(city: str, cc: str) -> dict:
    """Whole-municipality districts ship their outline (<cc>/coverage_<id>.geojson);
    circular districts are drawn from their centre and radius."""
    base = _DISTRICT_COUNTRIES[cc][0]
    districts = [c for c in (_read_uk_json("cities.json", cc).get("cities") or []) if c.get("name") == city]
    if not districts:
        raise HTTPException(404, f"No built {cc.upper()} districts for '{city}'")
    polys: list = []
    for d in districts:
        f = base / f"coverage_{d['id']}.geojson"
        if f.exists():
            g = json.loads(f.read_text(encoding="utf-8"))["geometry"]
            polys += [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        else:
            lat0, lon0, r = d["lat"], d["lon"], d["radius_m"]
            dlat = r / 111_320.0
            dlon = r / (111_320.0 * math.cos(math.radians(lat0)))
            ring = [[round(lon0 + dlon * math.cos(2 * math.pi * k / 64), 6),
                     round(lat0 + dlat * math.sin(2 * math.pi * k / 64), 6)] for k in range(65)]
            polys.append([ring])
    return {"type": "Feature",
            "properties": {"city": city, "districts": [d["district"] for d in districts]},
            "geometry": {"type": "MultiPolygon", "coordinates": polys}}


_OSM_ADDR_FILE = PROJECT_ROOT / "data" / "osm_address_cache.json"
_OSM_ADDR_CACHE: dict | None = None
_OSM_ADDR_LOCK = __import__("threading").Lock()
_OSM_ADDR_LAST = 0.0


@app.get("/api/osm/address")
def osm_address(lat: float = Query(...), lon: float = Query(...)):
    """Street address for a point from OpenStreetMap (Nominatim reverse), for UK /
    Belgian buildings whose footprints carry no address and have no cadastre to
    look one up in. Results are cached on disk by ~1 m cell, and calls are spaced
    >= 1.1 s apart to respect Nominatim's usage policy (public instance: max 1
    request/second, identifying User-Agent). ``exact`` is true only when OSM
    returned a house number, i.e. an address of the building itself rather than
    just the street it stands on."""
    global _OSM_ADDR_CACHE, _OSM_ADDR_LAST
    import httpx
    key = f"{lat:.5f},{lon:.5f}"
    with _OSM_ADDR_LOCK:
        if _OSM_ADDR_CACHE is None:
            try:
                _OSM_ADDR_CACHE = json.loads(_OSM_ADDR_FILE.read_text(encoding="utf-8"))
            except Exception:
                _OSM_ADDR_CACHE = {}
        if key in _OSM_ADDR_CACHE:
            return _OSM_ADDR_CACHE[key]
        wait = 1.1 - (_time.monotonic() - _OSM_ADDR_LAST)
        if wait > 0:
            _time.sleep(wait)
        try:
            r = httpx.get("https://nominatim.openstreetmap.org/reverse",
                          params={"lat": lat, "lon": lon, "format": "jsonv2", "zoom": 18, "addressdetails": 1},
                          headers={"User-Agent": "RenovationPlanningToolbox/1.0 (Chalmers; saraabo@chalmers.se)"},
                          timeout=15)
        finally:
            _OSM_ADDR_LAST = _time.monotonic()
        if r.status_code != 200:
            raise HTTPException(502, f"Nominatim answered {r.status_code}")
        a = (r.json() or {}).get("address") or {}
        road = a.get("road") or a.get("pedestrian") or a.get("footway") or a.get("path")
        house = a.get("house_number")
        place = a.get("suburb") or a.get("neighbourhood") or a.get("village") or a.get("town") or a.get("city")
        name = a.get("building") if a.get("building") not in (None, "yes") else None
        first = " ".join(x for x in (house, road) if x) or name
        out = {"address": ", ".join(x for x in (first, place) if x) or None,
               "exact": bool(house), "postcode": a.get("postcode")}
        _OSM_ADDR_CACHE[key] = out
        try:
            _OSM_ADDR_FILE.parent.mkdir(parents=True, exist_ok=True)
            _OSM_ADDR_FILE.write_text(json.dumps(_OSM_ADDR_CACHE, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        return out


@app.get("/api/be/building")
def get_be_building(lat: float = Query(...), lon: float = Query(...), city_id: str | None = Query(None)):
    """Belgian equivalent of /api/uk/building. No EPC: energy is the TABULA
    archetype's heating need; year is Statbel-sampled unless OSM tags one."""
    return _district_building(lat, lon, city_id, "be")


# ── what the shoebox is not a fair model of ──────────────────────────────────
# One thermal zone with generic internal gains, a heating setpoint and no
# process equipment cannot represent a pool's evaporation and water heating, a
# hospital's round-the-clock clinical plant, or a factory's process heat. This
# is not a loss of accuracy to be reported with a wide error bar: the model is
# answering a different question from the meter.
#
# Measured, not assumed. Against Rotherham's Display Energy Certificates
# (tools/uk/validate_rotherham_dec.py) the pool buildings simulated at 0.16,
# 0.28 and 0.98 of their metered heat and the hospital at 0.17, while the
# schools the model IS built for came out at 1.03 (n=43).
_SCOPE_BY_TYPE = [
    (("swimming pool",), "out_of_scope",
     "pool water heating and evaporation dominate the energy use and are not modelled"),
    (("hospital", "clinical and research"), "out_of_scope",
     "clinical plant, continuous operation and medical equipment dominate and are not modelled"),
    (("laboratory", "ice rink", "data cent"), "out_of_scope",
     "process and equipment loads dominate and are not modelled"),
    (("workshop",), "caution",
     "workshop process loads are not modelled, so the envelope figure is only part of the picture"),
]
_SCOPE_BY_USE = {
    "industri": ("out_of_scope",
                 "process loads rather than the envelope usually dominate an industrial building"),
    "komplement": ("caution",
                   "garages, stores and similar are often unheated, so a heating model may not apply"),
}


def _model_scope(b: dict) -> Optional[dict]:
    """None when the shoebox is a fair model of this building, else why it is not.

    Callers should show the reason instead of presenting the simulated number as
    an estimate of what the building actually uses.
    """
    haystack = " ".join(str(b.get(f) or "") for f in
                        ("dec_property_type", "nd_property_type", "property_type", "dec_name")).lower()
    for needles, level, reason in _SCOPE_BY_TYPE:
        hit = next((n for n in needles if n in haystack), None)
        if hit:
            return {"level": level, "reason": reason, "matched": hit}
    by_use = _SCOPE_BY_USE.get(b.get("use_cat") or "")
    if by_use:
        return {"level": by_use[0], "reason": by_use[1], "matched": b.get("use_cat")}
    return None


def _uk_building_response(best: dict, footprint, perimeter_m, wall_area_m2, c_lat, c_lon, dist_m, cc: str = "gb") -> dict:
    height_val = best.get("height")
    # EPC "energy_consumption_current" is the certificate's primary-energy
    # intensity - the same kind of figure as Boverket's energiprestanda. Only
    # fall back to the TABULA archetype estimate when no certificate has one.
    epc_energy = _clean(best.get("energy_consumption_kwh_m2_yr"))
    return {
        "country":       cc,
        "address":       best.get("address"),
        "postcode":      best.get("postcode"),
        "height":        _clean(height_val),
        "floors":        _clean(best.get("floors")),
        # "epc_property_type" | "height_estimate" | "eubucco"
        "floors_source": best.get("floors_source"),
        "area_atemp":    _clean(best.get("floor_area_m2")),  # UK's own EPC-sourced total floor area
        # "epc_sum" | "epc_mean_x_dwellings" (some flats lacked a detailed certificate)
        "area_source":   best.get("floor_area_source"),
        "footprint_m2":  _clean(footprint),
        "wall_perimeter_m": _clean(round(perimeter_m, 1)) if perimeter_m else None,
        "wall_area_m2":  _clean(wall_area_m2),
        "roof_area_m2":  _clean(footprint),
        "floor_area_m2": _clean(footprint),
        "use_cat":       best.get("use_cat"),
        # null when the shoebox is a fair model; otherwise {level, reason, matched}
        "model_scope":   _model_scope(best),
        "year":          _clean(best.get("year")),
        "year_source":   best.get("year_source"),
        "energy":        epc_energy if epc_energy is not None else _clean(best.get("tabula_kwh_m2_yr")),
        "energy_source": "epc" if epc_energy is not None else ("tabula_estimate" if best.get("tabula_kwh_m2_yr") else None),
        "eclass":        best.get("eclass"),
        "sap":           _clean(best.get("sap")),
        # "EPC register (OS UPRN)" / "epc" = real certificate; "ehs_prior_*" = estimated band
        "epc_source":    best.get("epc_source"),
        "epc_dwellings": best.get("epc_dwellings"),
        "epc_latest_date": best.get("epc_latest_date"),
        "property_type": best.get("property_type"),
        "built_form":    best.get("built_form"),
        "main_fuel":     best.get("main_fuel"),
        "heating_system": best.get("mainheat_description"),
        "hotwater_description": best.get("hotwater_description"),
        "has_heat_pump": best.get("has_heat_pump"),
        "has_solar_pv":  best.get("has_solar_pv"),
        "tabula_period": best.get("tabula_period"),
        # Always populated when a TABULA match exists (real year OR an
        # EHS-sampled era) - unlike tabula_period above, which stays null for
        # a sampled era. This is what a caller should use to re-match the
        # SAME archetype tabula_u_wall/roof/win below actually came from
        # (e.g. to show refurbishment-tier options), not tabula_period.
        "tabula_period_used": best.get("tabula_period_used"),
        # "known_year" | "ehs_sampled_period" | None - lets a caller label
        # the match as a known construction year vs. an EHS-sampled estimate.
        "tabula_u_source": best.get("tabula_u_source"),
        "tabula_u_wall": _clean(best.get("tabula_u_wall")),
        "tabula_u_roof": _clean(best.get("tabula_u_roof")),
        "tabula_u_win":  _clean(best.get("tabula_u_win")),
        "tabula_u_floor": _clean(best.get("tabula_u_floor")),
        "tabula_u_door": _clean(best.get("tabula_u_door")),
        # Non-domestic EPC (SBEM asset rating) and DEC (metered operational rating), when present.
        "nd_epc_band":   best.get("nd_epc_band"),
        "nd_property_type": best.get("nd_property_type"),
        "nd_floor_area_m2": _clean(best.get("nd_floor_area_m2")),
        "nd_energy_kwh_m2_yr": _clean(best.get("nd_energy_kwh_m2_yr")),
        "dec_band":      best.get("dec_band"),
        "dec_name":      best.get("dec_name"),
        "dec_property_type": best.get("dec_property_type"),
        "dec_floor_area_m2": _clean(best.get("dec_floor_area_m2")),
        "dec_metered_kwh": best.get("dec_metered_kwh"),
        "dec_period":    best.get("dec_period"),
        # DESNZ metered domestic consumption for the building's postcode (median per meter).
        "desnz_postcode": best.get("desnz_postcode"),
        "desnz_year":    best.get("desnz_year"),
        "desnz_gas_median_kwh": _clean(best.get("desnz_gas_median_kwh")),
        "desnz_gas_meters": best.get("desnz_gas_meters"),
        "desnz_electricity_median_kwh": _clean(best.get("desnz_electricity_median_kwh")),
        "desnz_electricity_meters": best.get("desnz_electricity_meters"),
        "epc_dwellings_count": best.get("epc_dwellings"),
        # Areas: footprint = OSM outline; heated = what the energy model simulates.
        "gross_floor_area_m2": _clean(best.get("gross_floor_area_m2")),
        "heated_area_m2": _clean(best.get("heated_area_m2")),
        "heated_area_source": best.get("heated_area_source"),
        "dwellings_est": best.get("dwellings_est"),
        "boiler_efficiency_epc": _clean(best.get("boiler_efficiency_epc")),
        # Fabric as the certificates describe it today (tools/uk/epc_fabric.py).
        "u_wall_epc": _clean(best.get("u_wall_epc")), "u_roof_epc": _clean(best.get("u_roof_epc")),
        "u_win_epc": _clean(best.get("u_win_epc")), "u_floor_epc": _clean(best.get("u_floor_epc")),
        "epc_median_year": best.get("epc_median_year"),
        "epc_stale": best.get("epc_stale"),
        "has_epc":       bool(best.get("has_epc")),
        # Belgium: register ids and how each estimate was made (tools/be/be_data_pipeline.py).
        "register_id":   best.get("register_id"),
        "capakey":       best.get("capakey"),
        "stat_sector":   best.get("stat_sector"),
        "nis":           best.get("nis"),
        "attached_neighbours": best.get("attached_neighbours"),
        "height_source": best.get("height_source"),
        "height_ridge":  _clean(best.get("height_ridge")),
        "tabula_code":   best.get("tabula_code"),
        "register_class": best.get("register_class"),
        # Wallonia: EPB certificates of SIMILAR dwellings in the municipality (same
        # type and free facades) - never this building's own certificate, which the
        # open data cannot be matched to (tools/be/ingest_peb_wallonia.py).
        "peb_ref_group": best.get("peb_ref_group"),
        "peb_ref_scope": best.get("peb_ref_scope"),
        "peb_ref_n":     best.get("peb_ref_n"),
        "peb_ref_e_spec_median": best.get("peb_ref_e_spec_median"),
        "peb_ref_e_spec_p25": best.get("peb_ref_e_spec_p25"),
        "peb_ref_e_spec_p75": best.get("peb_ref_e_spec_p75"),
        "peb_ref_label_mode": best.get("peb_ref_label_mode"),
        "peb_period_n":  best.get("peb_period_n"),
        "peb_period_e_spec_median": best.get("peb_period_e_spec_median"),
        "lat":           round(c_lat, 6),
        "lon":           round(c_lon, 6),
        "dist_m":        round(dist_m, 1),
    }


# ── Country profile (summary KPIs for the 3D viewer sidebar) ────────────────
@app.get("/api/country-profile")
def country_profile(country: str = Query(...)):
    country = country.lower()

    if country == "se":
        records = _get_buildings_list()
        eclass = [r.get("eclass") for r in records if r.get("eclass")]
        total = len(eclass) or 1
        share = {
            "A_B": round(sum(1 for e in eclass if e in ("A", "B")) / total * 100),
            "C_D": round(sum(1 for e in eclass if e in ("C", "D")) / total * 100),
            "E_G": round(sum(1 for e in eclass if e in ("E", "F", "G")) / total * 100),
        }
        return {
            "country": "se",
            "name": "Sweden",
            "viewer": {
                "summary": "Current active country profile for Gothenburg digital twin baseline.",
                "kpis": [
                    {"key": "buildings", "label": "3D Buildings", "value": len(records), "unit": "count"},
                    {"key": "epc_match", "label": "EPC Matched", "value": sum(1 for r in records if r.get("has_epc")), "unit": "count"},
                    {"key": "tabula_match", "label": "TABULA Matched", "value": sum(1 for r in records if r.get("tabula_period")), "unit": "count"},
                ],
                "energy_class_share": share,
            },
        }

    if country == "gb":
        try:
            registry = _read_uk_json("cities.json")
            ehs = _read_uk_json("ehs_2024_25.json")
        except HTTPException:
            return {
                "country": "gb",
                "name": "United Kingdom",
                "viewer": {"summary": "UK data not built yet.", "kpis": [], "energy_class_share": {}},
            }

        cities = registry["cities"]
        total = sum(c["buildings"] for c in cities)
        with_epc = sum(c["with_epc"] for c in cities)
        estimated = sum(c["estimated_from_ehs"] for c in cities)
        bands = {"A": 0, "B": 0, "C": 0, "D": 0, "E": 0, "F": 0, "G": 0}
        for c in cities:
            for b, n in c.get("band_distribution", {}).items():
                bands[b] = bands.get(b, 0) + n
        band_total = sum(bands.values()) or 1

        sap_kpi = next((k for k in ehs.get("kpis", []) if k["label"] == "Mean SAP rating"), None)

        return {
            "country": "gb",
            "name": "United Kingdom",
            "viewer": {
                "summary": f"{len(cities)} focus city(ies): {', '.join(c['name'] for c in cities)}. "
                           "Bands from the EPC register where matched, otherwise estimated from "
                           "English Housing Survey 2024-25.",
                "kpis": [
                    {"key": "buildings", "label": "3D Buildings", "value": total, "unit": "count"},
                    {"key": "epc_match", "label": "EPC Matched", "value": with_epc, "unit": "count"},
                    {"key": "ehs_estimated", "label": "EHS Estimated", "value": estimated, "unit": "count"},
                    *([{"key": "sap_england", "label": "Mean SAP (England)", "value": sap_kpi["value"], "unit": "count"}] if sap_kpi else []),
                ],
                "energy_class_share": {
                    "A_B": round((bands["A"] + bands["B"]) / band_total * 100),
                    "C_D": round((bands["C"] + bands["D"]) / band_total * 100),
                    "E_G": round((bands["E"] + bands["F"] + bands["G"]) / band_total * 100),
                },
            },
        }

    if country == "be":
        try:
            cities = _read_uk_json("cities.json", "be")["cities"]
        except HTTPException:
            cities = []
        if cities:
            return {
                "country": "be",
                "name": "Belgium",
                "viewer": {
                    "summary": f"{len(cities)} district(s): {', '.join(c['district'] for c in cities)}. "
                               "No open per-building EPCs: envelopes from TABULA BE, construction "
                               "period sampled from Statbel unless OpenStreetMap tags a year.",
                    "kpis": [
                        {"key": "buildings", "label": "3D Buildings", "value": sum(c["buildings"] for c in cities), "unit": "count"},
                        {"key": "residential", "label": "Residential", "value": sum(c.get("residential", 0) for c in cities), "unit": "count"},
                        {"key": "tabula", "label": "TABULA matched", "value": sum(c.get("tabula_matched", 0) for c in cities), "unit": "count"},
                    ],
                    "energy_class_share": {},
                },
            }

    return {
        "country": country,
        "name": {"be": "Belgium", "ie": "Ireland"}.get(country, country.upper()),
        "viewer": {
            "summary": f"Profile scaffold ready. Connect {country.upper()} source metrics to activate KPIs.",
            "kpis": [],
            "energy_class_share": {},
        },
    }


# ── Buildings (gzip-compressed for fast transfer) ────────────────────────────
@app.get("/api/buildings")
def buildings():
    gz = _load_buildings()
    return Response(
        content=gz,
        media_type="application/json",
        headers={"Content-Encoding": "gzip", "Cache-Control": "public, max-age=86400"},
    )


# ── Buildings nearby — filter by proximity to geocoded points ────────────────
@app.get("/api/buildings/nearby")
def buildings_nearby(
    points: str = Query(..., description="Pipe-separated lat,lon pairs e.g. 57.706,11.967|57.707,11.968"),
    radius: int = Query(80, description="Search radius in metres"),
):
    """Return only buildings whose polygon centroid is within `radius` metres of any input point."""
    parsed: list[tuple[float, float]] = []
    for part in points.split("|"):
        try:
            lat_s, lon_s = part.strip().split(",")
            parsed.append((float(lat_s), float(lon_s)))
        except ValueError:
            raise HTTPException(400, f"Invalid point format: {part!r}. Expected 'lat,lon'.")

    all_buildings = _get_buildings_list()
    matched: list = []

    for b in all_buildings:
        # Compute polygon centroid from first ring of coordinates
        coords = b.get("coordinates", [[]])[0]
        if not coords:
            continue
        c_lon = sum(c[0] for c in coords) / len(coords)
        c_lat = sum(c[1] for c in coords) / len(coords)

        for q_lat, q_lon in parsed:
            if _haversine_m(q_lat, q_lon, c_lat, c_lon) <= radius:
                matched.append(b)
                break  # no need to check other query points

    payload = json.dumps(matched).encode()
    gz = gzip.compress(payload, compresslevel=6)
    return Response(
        content=gz,
        media_type="application/json",
        headers={"Content-Encoding": "gzip", "Cache-Control": "no-store"},
    )


# ── Geocode (proxy to Nominatim) ────────────────────────────────────────────
@app.get("/api/geocode")
async def geocode(address: str = Query(...), country: str | None = Query(None)):
    import httpx

    params = {"q": address, "format": "json", "limit": 1}
    # Without a country filter "10 High Street" resolves anywhere in the world.
    if country and country.lower() in ("gb", "uk", "se"):
        params["countrycodes"] = "gb" if country.lower() in ("gb", "uk") else "se"
    elif country and country.lower() == "be":
        params["countrycodes"] = "be"
    async with httpx.AsyncClient() as client:
        r = await client.get(
            "https://nominatim.openstreetmap.org/search",
            params=params,
            headers={"User-Agent": "ProjectPlanningGuide/0.1"},
        )
        data = r.json()
    if not data:
        raise HTTPException(404, "Address not found")
    hit = data[0]
    return {"lat": float(hit["lat"]), "lon": float(hit["lon"]), "display_name": hit["display_name"]}


# ── Match an uploaded building list against the city's own building data ─────
# Step 1's CSV upload sends every address here first: instant, no rate limit, and
# it finds Swedish street addresses AND property designations ("JÄRNBROTT 155:1")
# exactly as the building data spells them. Only rows it cannot match go on to
# the public geocoder (Nominatim, max 1 request/s).
class AddressMatchRequest(BaseModel):
    addresses: list[str]
    city_id: str | None = None


def _addr_key(s: str) -> str:
    import re
    s = (s or "").strip().casefold()
    s = s.split(",")[0]                                   # "Storgatan 1, 411 01 Göteborg" → "storgatan 1"
    s = re.sub(r"[‐‑‒–—−]", "-", s)                       # en/em dashes, minus → "-"
    s = re.sub(r"\s+", " ", s)
    return s.replace(" :", ":").replace(": ", ":").strip()


def _addr_range_keys(k: str) -> list[str]:
    """Spellings of one row that cover several entrances / numbers, as keys to try.

    Entrance ranges ("9 A-C", "9A-C", "9 A - C", "9 A- C", "9A-9C") → "… 9" plus
    every entrance "… 9a", "… 9b", "… 9c": one energy certificate usually covers all
    entrances of a building and the data then stores "… 9", but where entrances are
    separate buildings (terraces, separate stairwells; ~15 % of lettered house
    numbers in Gothenburg) each is stored with its letter.
    Number ranges ("9-13", "9 - 13B") → one key per number. Swedish streets put odd
    and even numbers on opposite sides, so "9-13" means 9, 11, 13 when both ends
    share a parity (all numbers otherwise). At most 30 numbers.
    """
    import re
    L = r"[a-zåäö]"
    m = re.match(rf"^(.*?)(\d+) ?({L}) ?- ?(?:\2 ?)?({L})$", k)
    if m:
        base = f"{m.group(1)}{m.group(2)}".strip()
        abc = "abcdefghijklmnopqrstuvwxyzåäö"
        i, j = abc.find(m.group(3)), abc.find(m.group(4))
        letters = abc[i:j + 1] if 0 <= i <= j else ""
        # data spells entrances "9A" or "9 A" → keys "9a" / "9 a"
        return [base] + [f"{base}{c}" for c in letters] + [f"{base} {c}" for c in letters]
    m = re.match(rf"^(.*?)(\d+) ?{L}? ?- ?(\d+) ?{L}?$", k)
    if m and not m.group(1).rstrip().endswith(":"):       # not a property designation "155:1-3"
        a, b = int(m.group(2)), int(m.group(3))
        if a < b <= a + 60:
            step = 2 if (a - b) % 2 == 0 else 1
            return [f"{m.group(1)}{n}".strip() for n in range(a, b + 1, step)][:30]
    return []


@app.post("/api/buildings/match-addresses")
def match_addresses(req: AddressMatchRequest):
    import re
    if len(req.addresses) > 5000:
        raise HTTPException(413, "At most 5000 addresses per upload")
    buildings = _se_buildings(req.city_id)
    index: dict[str, tuple] = {}

    def _split(v) -> list[str]:
        return [str(x) for x in v] if isinstance(v, list) else re.split(r"[;|,]", v) if isinstance(v, str) else []

    # Two passes: a building's own entrances (address / all_addresses) first, then
    # the full address list of its energy certificate (cert_addresses, kept by
    # tools/se/place_certificates_by_address.py) for addresses no building claims -
    # so an entrance resolves to the piece it is on, not to another piece that
    # shares the certificate.
    for field_names in (("address", "all_addresses"), ("cert_addresses",)):
        for b in buildings:
            coords = b.get("coordinates") or []
            c_lat, c_lon = _polygon_centroid(coords)
            if c_lat == 0.0 and c_lon == 0.0:
                continue
            for f in field_names:
                for n in _split(b.get(f)):
                    k = _addr_key(n)
                    if k and k not in index:
                        index[k] = (round(c_lat, 6), round(c_lon, 6), (b.get("address") or n).strip())
    out = []
    for a in req.addresses:
        k = _addr_key(a)
        hit, how = index.get(k), "exact"
        more: list[tuple] = []
        if not hit:
            # "Kaprisgatan 56B" → "Kaprisgatan 56" (entrance letter)
            k2 = re.sub(r"(\d+)\s*[a-zåäö]$", r"\1", k)
            if k2 != k:
                hit, how = index.get(k2), "without entrance letter"
        if not hit:
            # "Jättestensgatan 9 A-C" → "jättestensgatan 9"; "Storgatan 9-13" → 9, 11, 13
            keys = _addr_range_keys(k)
            if not keys and re.search(r"\d$", k):
                # "Antenngatan 37" where the data only holds 37A and 37C (entrances
                # with their own certificates are separate buildings): take them all.
                keys = [f"{k}{c}" for c in "abcdefghijkl"] + [f"{k} {c}" for c in "abcdefghijkl"]
            hits = [index.get(r) for r in keys]
            hits = list(dict.fromkeys(h for h in hits if h))   # same building once
            if hits:
                hit, more, how = hits[0], hits[1:], "address range"
        row = {"input": a, "lat": hit[0], "lon": hit[1], "address": hit[2], "how": how} if hit else {"input": a, "lat": None, "lon": None}
        if more:
            row["more"] = [{"lat": h[0], "lon": h[1], "address": h[2]} for h in more]
        out.append(row)
    return {"results": out, "matched": sum(1 for r in out if r["lat"] is not None)}


def _df_records(df) -> list[dict]:
    """DataFrame -> JSON-safe list of dicts (NaN -> None, same as _clean())."""
    import pandas as pd

    return [
        {k: _clean(v) for k, v in row.items()}
        for row in df.where(pd.notnull(df), None).to_dict(orient="records")
    ]


# ── EPC snapshot ─────────────────────────────────────────────────────────────
@app.get("/api/epc/snapshot")
def epc_snapshot(
    lat: float = Query(...),
    lon: float = Query(...),
    radius_m: int = Query(800),
):
    try:
        from utils.location_data import get_nearby_epc_snapshot, has_location_database
    except ImportError:
        raise HTTPException(501, "EPC module not available")

    if not has_location_database():
        raise HTTPException(501, "EPC database not available on this server")

    result = get_nearby_epc_snapshot(lat, lon, radius_m)
    return {
        "summary": result["summary"],
        "points": _df_records(result["points"]),
        "classes": _df_records(result["classes"]),
        "sample": _df_records(result["sample"]),
    }


# ── EPC passport ─────────────────────────────────────────────────────────────
@app.get("/api/epc/passport/{formular_id}")
def epc_passport(formular_id: str):
    try:
        from utils.location_data import get_epc_building_passport
    except ImportError:
        raise HTTPException(501, "EPC module not available")

    passport = get_epc_building_passport(formular_id)
    if passport is None:
        raise HTTPException(404, "Building not found")
    return {k: _clean(v) for k, v in passport.items()}


# ── TABULA match ─────────────────────────────────────────────────────────────
@app.get("/api/tabula/match")
def tabula_match(
    building_type: str = Query(...),
    build_year: int = Query(...),
):
    try:
        from utils.tabula_matching import match_archetype, match_confidence
    except ImportError:
        raise HTTPException(501, "TABULA module not available")

    # match_archetype() returns a single Optional[dict] (the archetype, or
    # None for post-2005/unknown type); match_confidence() is a separate
    # function returning the {level, score, reason} assessment - the two are
    # NOT a tuple from one call (the old handler unpacked them as if they were,
    # which would have raised even once the streamlit import was fixed).
    archetype = match_archetype(building_type, build_year)
    confidence = match_confidence(building_type, build_year)
    return {"archetype": archetype, "confidence": confidence}


# ── Single building lookup by lat/lon ────────────────────────────────────────

# U-values derived from TABULA (Sweden) + Swedish BBR for post-2005.
# Structure: {use_type: {period: (u_wall, u_win)}}
# use_type: 'SFH' (enfamilj) or 'MFH' (flerfamilj)
# Periods: as stored in buildings.json tabula_period field
_TABULA_U: dict[str, dict[str, tuple[float, float]]] = {
    "SFH": {
        "...1960":    (0.60, 2.34),
        "1961-1975":  (0.41, 2.22),
        "1976-1985":  (0.27, 2.04),
        "1986-1995":  (0.19, 1.80),
        "1996-2005":  (0.17, 1.60),
        "post-2005":  (0.13, 1.10),   # BBR 2006+ / NNE requirements
    },
    "MFH": {
        "...1960":    (0.58, 2.22),
        "1961-1975":  (0.41, 2.22),
        "1976-1985":  (0.33, 2.04),
        "1986-1995":  (0.22, 1.80),
        "1996-2005":  (0.20, 1.97),
        "post-2005":  (0.15, 1.20),   # BBR 2006+ / NNE requirements
    },
}

# Map buildings.json use_cat → TABULA building type key
_USE_TO_TABULA_TYPE: dict[str, str] = {
    "bostad_enfamilj":   "SFH",
    "bostad_flerfamilj": "MFH",
}

def _derive_u_values(use_cat: str | None, period: str | None) -> tuple[float | None, float | None]:
    """Return (u_wall, u_win) from TABULA/BBR table, or (None, None) if not applicable."""
    if not period:
        return (None, None)
    # TABULA Sweden only types dwellings. Non-residential buildings (verksamhet,
    # samhälle, industri, unknown use) take the multi-family values of the same
    # era as a proxy — same construction practice per period — instead of
    # leaving U blank when the year is known.
    btype = _USE_TO_TABULA_TYPE.get(use_cat or "") or "MFH"
    pair = _TABULA_U.get(btype, {}).get(period)
    if pair is None:
        return (None, None)
    return pair


def _period_from_year(year) -> str | None:
    """Map a construction year to a TABULA period bucket."""
    try:
        y = int(year)
    except (TypeError, ValueError):
        return None
    if y <= 1960:    return "...1960"
    if y <= 1975:    return "1961-1975"
    if y <= 1985:    return "1976-1985"
    if y <= 1995:    return "1986-1995"
    if y <= 2005:    return "1996-2005"
    return "post-2005"


def _polygon_centroid(coords: list) -> tuple[float, float]:
    ring = coords[0] if coords else []
    if not ring:
        return (0.0, 0.0)
    c_lon = sum(c[0] for c in ring) / len(ring)
    c_lat = sum(c[1] for c in ring) / len(ring)
    return (c_lat, c_lon)

def _clean(v):
    """Convert NaN/Inf floats to None so FastAPI can JSON-serialize them."""
    if isinstance(v, float) and (v != v or v == float("inf") or v == float("-inf")):
        return None
    return v

def _shoelace_m2(coords: list) -> float | None:
    ring = coords[0] if coords else []
    if len(ring) < 3:
        return None
    total = 0.0
    for i in range(len(ring)):
        x0, y0 = ring[i - 1]
        x1, y1 = ring[i]
        total += (x0 + x1) * (y1 - y0)
    deg2 = abs(total) / 2.0
    lat_rad = math.radians(ring[0][1])
    m2_per_deg2 = (111_320 ** 2) * math.cos(lat_rad)
    return deg2 * m2_per_deg2


def _ring_perimeter_m(coords: list) -> float | None:
    """True footprint perimeter (sum of real edge lengths, not a square
    approximation). Reuses the exact same projection/winding/edge-length
    primitives tools/idf/generate_idf.py uses to build a building's wall
    surfaces, so this number matches what the IDF actually models."""
    ring = coords[0] if coords else []
    if len(ring) < 3:
        return None
    from tools.idf.geometry import project_ring, ensure_ccw, edge_length
    ring2d = ensure_ccw(project_ring(ring))
    n = len(ring2d)
    return sum(edge_length(ring2d[i], ring2d[(i + 1) % n]) for i in range(n))


# Building types considered "secondary" — only chosen if no primary building is nearby
_SECONDARY_USE = {"komplement", "industri"}

@app.get("/api/building")
def get_building(lat: float = Query(...), lon: float = Query(...), city_id: str | None = Query(None)):
    """Return the nearest meaningful EUBUCCO building within 150 m, enriched with derived fields.

    Prefers primary use types (residential, civic, etc.) over secondary ones (komplement, industri)
    so that a residential tower 60 m away beats a garage/annex 10 m away.
    """
    buildings = _se_buildings(city_id) if city_id else _se_buildings_at(lat, lon)

    # Collect all candidates within 150 m with their distances
    candidates: list[tuple[float, dict]] = []
    for b in buildings:
        coords = b.get("coordinates") or []
        c_lat, c_lon = _polygon_centroid(coords)
        if c_lat == 0.0 and c_lon == 0.0:
            continue
        d = _haversine_m(lat, lon, c_lat, c_lon)
        if d <= 150:
            candidates.append((d, b))

    if not candidates:
        raise HTTPException(404, "No building found within 150 m of the given point")

    # Sort: primary use types first, then by distance
    def _rank(item: tuple[float, dict]) -> tuple[int, float]:
        d, b = item
        is_secondary = int((b.get("use_cat") or "") in _SECONDARY_USE)
        return (is_secondary, d)

    candidates.sort(key=_rank)
    best_dist, best = candidates[0]

    # If the nearest building has no EPC but a sibling at the same street address
    # (e.g. main residential vs. komplement/annex) does, prefer the EPC-bearing one.
    # EUBUCCO often splits a single property into several geometries; only one of
    # them carries the EPC record.
    if not best.get("has_epc") and best.get("address"):
        import re as _re
        _cad = _re.compile(r"^[A-ZÅÄÖa-zåäö ]+\s+\d+:\d+$")
        anchor_addr = (best.get("address") or "").strip()
        anchor_is_cad = bool(_cad.match(anchor_addr))
        for d, b in candidates:
            if not b.get("has_epc"):
                continue
            a = (b.get("address") or "").strip()
            if not a:
                continue
            # Match by exact address (street name + number) OR, if anchor is a
            # cadastral id, accept the closest EPC building within 50 m.
            if a == anchor_addr or (anchor_is_cad and d <= 50):
                best_dist, best = d, b
                break

    # Compute footprint — EUBUCCO polygon area only (Atemp is unreliable: one EPC may
    # cover multiple buildings and sums their areas, so Atemp/floors is not a valid proxy)
    footprint: float | None = None
    if best.get("footprint_m2") and best["footprint_m2"] > 0:
        footprint = round(float(best["footprint_m2"]), 1)
    else:
        fp = _shoelace_m2(best.get("coordinates") or [])
        if fp and fp > 0:
            footprint = round(fp, 1)

    # Centroid
    c_lat, c_lon = _polygon_centroid(best.get("coordinates") or [])

    # Real wall area (true polygon perimeter x height) for the renovation
    # calculator - NOT a square approximation. roof_area_m2/floor_area_m2
    # are just named aliases of footprint_m2, added so the frontend contract
    # is unambiguous about which figure to use for which component.
    perimeter_m = _ring_perimeter_m(best.get("coordinates") or [])
    height_val = best.get("height")
    wall_area_m2 = (
        round(perimeter_m * float(height_val), 1)
        if perimeter_m and height_val
        else None
    )

    # U-values: use stored value if available, otherwise derive from TABULA/BBR table
    u_wall = best.get("tabula_u_wall")
    u_win  = best.get("tabula_u_win")
    period = best.get("tabula_period") or _period_from_year(best.get("year"))
    if u_wall is None or u_win is None:
        derived_u_wall, derived_u_win = _derive_u_values(
            best.get("use_cat"), period
        )
        if u_wall is None:
            u_wall = derived_u_wall
        if u_win is None:
            u_win = derived_u_win

    return {
        "address":       best.get("address"),
        "all_addresses": best.get("all_addresses"),     # every entrance on this EPC (e.g. "16A | 16B | 16C")
        "height":        _clean(best.get("height")),
        "floors":        _clean(best.get("floors")),
        "area_atemp":    _clean(best.get("area")),      # total GFA / Atemp from EPC
        "footprint_m2":  _clean(footprint),
        "wall_perimeter_m": _clean(round(perimeter_m, 1)) if perimeter_m else None,
        "wall_area_m2":  _clean(wall_area_m2),
        "roof_area_m2":  _clean(footprint),
        "floor_area_m2": _clean(footprint),
        "use_cat":       best.get("use_cat"),
        # null when the shoebox is a fair model; otherwise {level, reason, matched}
        "model_scope":   _model_scope(best),
        "year":          _clean(best.get("year")),
        "energy":        _clean(best.get("energy")),    # kWh/m²/yr
        "eclass":        best.get("eclass"),
        "tabula_period": period,
        "tabula_u_wall": _clean(u_wall),
        "tabula_u_roof": _clean(best.get("tabula_u_roof")),
        "tabula_u_win":  _clean(u_win),
        "has_epc":       bool(best.get("has_epc")),
        "lat":           round(c_lat, 6),
        "lon":           round(c_lon, 6),
        "dist_m":        round(best_dist, 1),
    }


# ── All buildings within a bounding box — aggregate stats ───────────────────
def _parse_polygon(s: str | None) -> list[tuple[float, float]] | None:
    """Parse a "lon,lat;lon,lat;..." string into a list of (lon, lat) vertices."""
    if not s:
        return None
    pts: list[tuple[float, float]] = []
    for pair in s.split(";"):
        pair = pair.strip()
        if not pair:
            continue
        try:
            lon_s, lat_s = pair.split(",")
            pts.append((float(lon_s), float(lat_s)))
        except Exception:  # noqa: BLE001
            continue
    return pts if len(pts) >= 3 else None


def _point_in_poly(lon: float, lat: float, poly: list[tuple[float, float]]) -> bool:
    """Ray-casting point-in-polygon test. poly is a list of (lon, lat)."""
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-15) + xi):
            inside = not inside
        j = i
    return inside


def _is_uk(country: str | None) -> bool:
    return (country or "").lower() in ("gb", "uk")


def _uk_bbox_match(north: float, south: float, east: float, west: float, poly, cc: str = "gb") -> list[tuple[dict, float, float]]:
    """District buildings (UK or Belgium) whose centroid is in the bbox (and
    polygon), from the district nearest the bbox centre."""
    city_id = _resolve_uk_city_id((north + south) / 2, (east + west) / 2, cc)
    out = []
    for b, (c_lat, c_lon) in zip(_get_uk_buildings_list(city_id, cc), _district_centroids(city_id, cc)):
        if c_lat == 0.0 and c_lon == 0.0:
            continue
        if south <= c_lat <= north and west <= c_lon <= east:
            if poly and not _point_in_poly(c_lon, c_lat, poly):
                continue
            out.append((b, c_lat, c_lon))
    return out


def _uk_energy(b: dict):
    """EPC primary-energy intensity when a certificate has one, else the TABULA
    archetype estimate - same rule as /api/uk/building."""
    v = b.get("energy_consumption_kwh_m2_yr")
    return v if v is not None else b.get("tabula_kwh_m2_yr")


def _uk_bbox_row(b: dict, lat: float, lon: float) -> dict:
    """UK building in the BuildingRecord shape the area pages consume, plus the
    UK-only fields they can show when present."""
    return {
        "address":         b.get("address") or "",
        "all_addresses":   None,
        "cadastral_id":    None,
        "lat":             round(lat, 6),
        "lon":             round(lon, 6),
        "building_use":    b.get("use_cat"),
        "primary_area":    None,
        "year_built":      b.get("year"),
        # Belgium: "statbel_prior" = a year drawn from Statbel's construction-period
        # mix for the commune, NOT this building's own year — the table marks it.
        "year_source":     b.get("year_source"),
        "height_m":        b.get("height"),
        "floors":          b.get("floors"),
        "atemp":           b.get("floor_area_m2"),
        "footprint_m2":    b.get("footprint_m2"),
        "energy_kwh_m2":   _uk_energy(b),
        "energy_source":   "epc" if b.get("energy_consumption_kwh_m2_yr") is not None else ("tabula_estimate" if b.get("tabula_kwh_m2_yr") else None),
        "epc_class":       b.get("eclass"),
        "has_epc":         b.get("has_epc"),
        "epc_source":      b.get("epc_source"),
        "sap":             b.get("sap"),
        "tabula_period":   b.get("tabula_period") or b.get("tabula_period_used"),
        "u_wall":          b.get("tabula_u_wall"),
        "u_roof":          b.get("tabula_u_roof"),
        "u_window":        b.get("tabula_u_win"),
        "u_floor":         b.get("tabula_u_floor"),
        "u_door":          b.get("tabula_u_door"),
        "heating_system":  b.get("mainheat_description"),
        # Newest certificate's lodgement date (UK EPCs are valid 10 years).
        "epc_issued":      b.get("epc_latest_date") or b.get("nd_epc_latest_date") or b.get("dec_latest_date"),
        "main_fuel":       b.get("main_fuel"),
        "property_type":   b.get("property_type") or b.get("nd_property_type") or b.get("dec_property_type"),
        "postcode":        b.get("epc_postcode") or b.get("postcode"),
        "nd_epc_band":     b.get("nd_epc_band"),
        "dec_band":        b.get("dec_band"),
        "dec_metered_kwh": b.get("dec_metered_kwh"),
        "desnz_gas_median_kwh": b.get("desnz_gas_median_kwh"),
        "desnz_electricity_median_kwh": b.get("desnz_electricity_median_kwh"),
        "heated_area_m2": b.get("heated_area_m2"),
        "heated_area_source": b.get("heated_area_source"),
        "dwellings_est": b.get("dwellings_est"),
        "epc_stale": b.get("epc_stale"),
        "u_wall_epc": b.get("u_wall_epc"), "u_roof_epc": b.get("u_roof_epc"),
        "u_win_epc": b.get("u_win_epc"), "u_floor_epc": b.get("u_floor_epc"),
        "boplats_listings": None,
        "boplats_avg_rent_sek": None,
        "boplats_avg_rent_per_m2_sek": None,
    }


@app.get("/api/buildings/bbox/stats")
def buildings_bbox_stats(
    north: float = Query(...),
    south: float = Query(...),
    east:  float = Query(...),
    west:  float = Query(...),
    polygon: str | None = Query(None),
    country: str | None = Query(None),
    city_id: str | None = Query(None),
):
    """Return aggregate EUBUCCO stats for every building whose centroid is inside
    the bbox. If a ``polygon`` (lon,lat;… vertices) is given, the bbox is used as
    a fast prefilter and buildings are then refined to those inside the polygon,
    so an arbitrary drawn shape selects exactly its buildings."""
    from collections import Counter
    poly = _parse_polygon(polygon)
    if _district_cc(country):
        # Normalise UK/BE records to the Swedish keys the aggregation below reads.
        matched = [{**b, "energy": _uk_energy(b)} for b, _, _ in _uk_bbox_match(north, south, east, west, poly, _district_cc(country))]
        all_buildings = []
    else:
        all_buildings = _se_buildings(city_id) if city_id else _se_buildings_at((north + south) / 2, (east + west) / 2)
        matched = []
    for b in all_buildings:
        coords = b.get("coordinates") or []
        c_lat, c_lon = _polygon_centroid(coords)
        if c_lat == 0.0 and c_lon == 0.0:
            continue
        if south <= c_lat <= north and west <= c_lon <= east:
            if poly and not _point_in_poly(c_lon, c_lat, poly):
                continue
            matched.append(b)

    count = len(matched)
    if count == 0:
        raise HTTPException(404, "No buildings found in bounding box")

    def cnt(key: str) -> int:
        return sum(1 for b in matched if b.get(key) is not None)

    def avg_field(key: str) -> float | None:
        vals = [b[key] for b in matched if b.get(key) is not None]
        return round(sum(vals) / len(vals), 1) if vals else None

    def common_val(key: str) -> str | None:
        vals = [b[key] for b in matched if b.get(key)]
        if not vals:
            return None
        return Counter(vals).most_common(1)[0][0]

    footprints = [
        float(b["footprint_m2"]) if b.get("footprint_m2") and b["footprint_m2"] > 0
        else (b["area"] / b["floors"] if b.get("area") and b.get("floors") and b["floors"] > 0 else None)
        for b in matched
    ]
    footprints = [f for f in footprints if f is not None]
    yr_count = cnt("year")

    return {
        "count":          count,
        "with_height":    cnt("height"),
        "with_floors":    cnt("floors"),
        "with_year":      yr_count,
        "with_energy":    cnt("energy"),
        "with_epc":       sum(1 for b in matched if b.get("has_epc")),
        "with_use":       cnt("use_cat"),
        "with_footprint": len(footprints),
        "avg_height":     avg_field("height"),
        "avg_floors":     avg_field("floors"),
        "avg_year":       (round(sum(b["year"] for b in matched if b.get("year")) / yr_count)
                           if yr_count > 0 else None),
        "avg_energy":     avg_field("energy"),
        "avg_footprint":  round(sum(footprints) / len(footprints), 1) if footprints else None,
        "common_use":     common_val("use_cat"),
    }
_DISTRICTS_CACHE: dict | None = None
_GBG_BOUNDARY_CACHE: dict | None = None
_DISTRICT_BOUNDARY_CACHE: dict[str, dict] = {}


@app.get("/api/districts")
def list_districts(country: str = Query("se")):
    """List named neighborhoods (Gothenburg primärområden) with building counts.

    Powers the neighborhood-scale picker: the frontend matches the user's typed
    name against this list, then fetches that district's buildings via
    /api/buildings/bbox/list?district=<name>.
    """
    global _DISTRICTS_CACHE
    if country.lower() != "se":
        return {"country": country, "districts": []}
    if _DISTRICTS_CACHE is None:
        agg: dict[str, dict] = {}
        for b in _get_buildings_list():
            name = (b.get("primary_area") or "").strip()
            if not name:
                continue
            coords = b.get("coordinates") or []
            c_lat, c_lon = _polygon_centroid(coords)
            if c_lat == 0.0 and c_lon == 0.0:
                continue
            d = agg.setdefault(name, {"name": name, "count": 0, "lat_sum": 0.0, "lon_sum": 0.0})
            d["count"] += 1
            d["lat_sum"] += c_lat
            d["lon_sum"] += c_lon
        districts = [
            {
                "name": d["name"],
                "count": d["count"],
                "lat": round(d["lat_sum"] / d["count"], 6),
                "lon": round(d["lon_sum"] / d["count"], 6),
            }
            for d in agg.values()
        ]
        districts.sort(key=lambda x: x["name"])
        _DISTRICTS_CACHE = {"country": "se", "districts": districts}
    return _DISTRICTS_CACHE


_BOPLATS_MAP_CACHE: tuple[float, dict] | None = None
_EPC_DHW_COLS = ["EgiFjarrvarmeVV", "EgiOljaVV", "EgiGasVV", "EgiVedVV", "EgiFlisVV", "EgiOvrBiobransleVV", "EgiElVV"]


def _with_epc_dhw(building: dict, country: str, city_id: Optional[str]) -> dict:
    """Swedish homes: the hot water the building's own energy declaration reports
    (kWh per m2 Atemp, newest declaration), for the simulation to play back. The
    generator uses Sveby's 21 kWh/m2 when the declaration has no hot-water figure.

    Declarations from 2019 on give hot water per energy carrier (Egi*VV); the
    2015 format gives it as EgiVVBered. Values outside 3-80 kWh/m2 are treated as
    a data error and ignored. Returns the building unchanged when nothing usable
    is found or the EPC register is not present."""
    if (country or "").lower() != "se" or building.get("use_cat") not in ("bostad_enfamilj", "bostad_flerfamilj"):
        return building
    import re as _re
    addrs = [building.get("address") or ""] + [a for a in (building.get("all_addresses") or "").split("|") if a.strip()]
    keys = list({_re.sub(r"\s+", "", a.lower()) for a in addrs if a.strip()})
    if not keys:
        return building
    try:
        con = _epc_con()
    except FileNotFoundError:
        return building
    num = lambda c: f"TRY_CAST(REPLACE(CAST(\"{c}\" AS VARCHAR), ',', '.') AS DOUBLE)"
    vv = " + ".join(f"COALESCE({num(c)}, 0)" for c in _EPC_DHW_COLS)
    kommun = (_se_cities().get(city_id or "gothenburg") or {}).get("kommun") or "Göteborg"
    try:
        row = con.execute(
            f"SELECT ({vv}) AS vv, {num('EgiVVBered')} AS vvb, {num('EgenAtemp')} AS atemp, CAST(Godkand AS VARCHAR) AS g "
            f"FROM epc WHERE IdKommun = ? AND lower(regexp_replace(IdAdr, '\\s+', '', 'g')) IN ({', '.join(['?'] * len(keys))}) "
            f"ORDER BY g DESC LIMIT 1", [kommun, *keys]).fetchone()
    except Exception:
        row = None
    finally:
        con.close()
    if not row:
        return building
    vv_kwh, vvb, atemp, issued = row
    kwh = vv_kwh or vvb
    if not kwh or not atemp or atemp <= 0:
        return building
    per_m2 = kwh / atemp
    if not 3 <= per_m2 <= 80:
        return building
    return {**building, "dhw_kwh_m2_epc": round(per_m2, 1), "dhw_source": f"energy declaration {(issued or '')[:10]}".strip()}


# BBR 9:92 recommended U-values when altering a building (frontend
# config/serviceLifeSE.ts BBR_RENOVATION_U) - a declared measure from 2006 on.
_BBR_ALTERATION_U = {"wall": 0.18, "roof": 0.13, "win": 1.2}


def _with_epc_details(building: dict, country: str, city_id: Optional[str]) -> dict:
    """Sweden (2026-12-01, validation of 200 buildings): what the building's own
    newest energy declaration says, for the model:
      • vent_declared - the ventilation system (VentTypFTX / FT / F / Fmed /
        Sjalvdrag → "FTX" | "FT" | "F" | "S"); rc_engine then uses the EPSM
        archetype table's template for it instead of a generic 0.5 ACH. Without
        a declaration, an apartment block built 2006 or later is given FTX - the
        archetype table's default for that era (61 % of Gothenburg's 2006+
        blocks declare FTX).
      • u_{win,roof,wall}_epc - from completed measures (AtgUtfordaByteFonster /
        IsolTak / IsolVagg = "Ja"): BBR 9:92 alteration values when done 2006 or
        later or undated; replaced windows before 2006 take the TABULA window of
        that period. A U-value the user recorded still wins (u_*_recorded).
      • basement_floors - EgenAntalKallarplan (houses: heated basement, see
        _with_height_fix).
    Returns the building unchanged outside Sweden or without the register."""
    if (country or "").lower() != "se":
        return building
    import re as _re
    addrs = [building.get("address") or ""] + [a for a in (building.get("all_addresses") or "").split("|") if a.strip()]
    keys = list({_re.sub(r"\s+", "", a.lower()) for a in addrs if a.strip()})
    b = dict(building)
    row = None
    if keys and building.get("energy") is not None:      # only a building that carries the certificate
        try:
            con = _epc_con()
        except FileNotFoundError:
            con = None
        if con is not None:
            kommun = (_se_cities().get(city_id or "gothenburg") or {}).get("kommun") or "Göteborg"
            try:
                row = con.execute(
                    "SELECT VentTypFTX, VentTypFT, VentTypF, VentTypFmed, VentTypSjalvdrag, AtgUtfordaByteFonster, "
                    "AtgUtfordaIsolTak, AtgUtfordaIsolVagg, AtgUtfordaUtfortAr, EgenAntalKallarplan, CAST(Godkand AS VARCHAR) g "
                    f"FROM epc WHERE IdKommun = ? AND lower(regexp_replace(IdAdr, '\\s+', '', 'g')) IN ({', '.join(['?'] * len(keys))}) "
                    "ORDER BY g DESC LIMIT 1", [kommun, *keys]).fetchone()
            except Exception:
                row = None
            finally:
                con.close()
    if row:
        ftx, ft, f, fmed, s, win, roof, wall, done_year, basement, _g = row
        ja = lambda v: str(v or "").strip().lower() in ("ja", "true", "1")
        topo = "FTX" if ja(ftx) else "FT" if ja(ft) else "F" if (ja(f) or ja(fmed)) else "S" if ja(s) else None
        if topo:
            b["vent_declared"], b["vent_source"] = topo, "energy declaration"
        try:
            yr = int(done_year) if done_year else None
        except (TypeError, ValueError):
            yr = None
        measures = []
        if ja(win) and not b.get("u_win_recorded"):
            if yr is None or yr >= 2006:
                b["u_win_epc"] = _BBR_ALTERATION_U["win"]
            else:
                b["u_win_epc"] = _TABULA_U["MFH" if b.get("use_cat") != "bostad_enfamilj" else "SFH"].get(_period_from_year(yr) or "", (None, None))[1]
            measures.append("windows")
        for part, flag in (("roof", roof), ("wall", wall)):
            if ja(flag) and not b.get(f"u_{part}_recorded") and (yr is None or yr >= 2006):
                b[f"u_{part}_epc"] = _BBR_ALTERATION_U[part]
                measures.append(part)
        if measures:
            b["declared_measures"] = {"parts": measures, "year": yr}
        try:
            b["basement_floors"] = int(basement) if basement is not None else None
        except (TypeError, ValueError):
            pass
    if not b.get("vent_declared") and b.get("use_cat") == "bostad_flerfamilj":
        try:
            new_block = int(b.get("year") or 0) >= 2006
        except (TypeError, ValueError):
            new_block = False
        if new_block:
            b["vent_declared"], b["vent_source"] = "FTX", "assumed: apartment block built 2006 or later"
    return b


@app.get("/api/boplats/map")
def boplats_map():
    """Boplats rental listings placed on the map, with each building's energy class.

    Boplats publishes an address but no coordinates, so listings are matched to
    building footprints by normalised address - the same join /api/buildings uses,
    widened to every entrance in ``all_addresses`` (one building often lists
    several). Listings whose address matches no footprint are counted but not
    returned; the frontend shows that as coverage rather than hiding it.

    Cached against the scraper database's mtime, so the daily refresh invalidates
    it without a restart.
    """
    global _BOPLATS_MAP_CACHE
    import re, sqlite3

    db = PROJECT_ROOT / "boplats_apartments.db"
    if not db.exists():
        raise HTTPException(404, "Boplats database is not available in this deployment")
    stamp = db.stat().st_mtime
    if _BOPLATS_MAP_CACHE and _BOPLATS_MAP_CACHE[0] == stamp:
        return _BOPLATS_MAP_CACHE[1]

    def _norm(s: str) -> str:
        s = s.strip().lower()
        s = re.sub(r"\s+", " ", s)
        s = re.sub(r"\s+\d{4}$", "", s)
        return s

    listings: dict[str, list[dict]] = {}
    try:
        conn = sqlite3.connect(str(db))
        rows = conn.execute(
            "SELECT address, rooms, size_m2, rent_sek FROM apartments WHERE address IS NOT NULL"
        ).fetchall()
        conn.close()
    except Exception as exc:
        raise HTTPException(503, f"Could not read the Boplats database: {exc}")
    for addr, rooms, size_m2, rent_sek in rows:
        listings.setdefault(_norm(addr), []).append({
            "rooms": rooms, "size_m2": size_m2, "rent_sek": rent_sek,
            "rent_per_m2": round(rent_sek / size_m2, 1) if rent_sek and size_m2 else None,
        })

    def _avg(vals: list) -> float | None:
        clean = [v for v in vals if v is not None]
        return round(sum(clean) / len(clean), 1) if clean else None

    points, used = [], set()
    for b in _get_buildings_list():
        keys = {_norm(b.get("address") or "")}
        keys.update(_norm(a) for a in (b.get("all_addresses") or "").split("|") if a.strip())
        hit = [k for k in keys if k and k in listings]
        if not hit:
            continue
        c_lat, c_lon = _polygon_centroid(b.get("coordinates") or [])
        if c_lat == 0.0 and c_lon == 0.0:
            continue
        used.update(hit)
        mine = [l for k in hit for l in listings[k]]
        rents = [l["rent_sek"] for l in mine if l["rent_sek"]]
        points.append({
            "address": b.get("address"),
            "lat": round(c_lat, 6), "lon": round(c_lon, 6),
            "listings": len(mine),
            "avg_rent_sek": _avg(rents),
            "min_rent_sek": min(rents) if rents else None,
            "max_rent_sek": max(rents) if rents else None,
            "avg_rent_per_m2_sek": _avg([l["rent_per_m2"] for l in mine]),
            "avg_size_m2": _avg([l["size_m2"] for l in mine]),
            "rooms": sorted({l["rooms"] for l in mine if l["rooms"] is not None}),
            "epc_class": b.get("eclass"),
            "energy_kwh_m2": b.get("energy"),
            "year_built": b.get("year"),
            "primary_area": b.get("primary_area"),
        })

    matched_listings = sum(p["listings"] for p in points)
    total_listings = sum(len(v) for v in listings.values())
    payload = {
        "points": sorted(points, key=lambda p: -p["listings"]),
        "buildings_with_listings": len(points),
        "matched_listings": matched_listings,
        "total_listings": total_listings,
        "unmatched_listings": total_listings - matched_listings,
        "with_epc_class": sum(1 for p in points if p["epc_class"]),
        "source": "Boplats Göteborg (daily scrape), placed on building footprints by address",
    }
    _BOPLATS_MAP_CACHE = (stamp, payload)
    return payload


def _strip_boundary_slivers(geom, min_area: float = 1e-7):
    """The primärområden union + buffer(0) leaves tiny degenerate interior holes
    (and can leave sliver polygons) — near-zero-area artifacts that Leaflet draws
    as stray purple dots/lines inside the municipality. Drop any interior hole or
    sub-polygon below `min_area` (~600 m²; real enclaves are far larger)."""
    from shapely.geometry import Polygon, MultiPolygon
    def clean(poly):
        holes = [r for r in poly.interiors if Polygon(r).area >= min_area]
        return Polygon(poly.exterior, holes)
    if geom.geom_type == "Polygon":
        return clean(geom)
    if geom.geom_type == "MultiPolygon":
        polys = [clean(p) for p in geom.geoms if p.area >= min_area]
        if len(polys) == 1:
            return polys[0]
        if polys:
            return MultiPolygon(polys)
    return geom


@app.get("/api/se/gothenburg-boundary")
def gothenburg_boundary():
    """Dissolved outer boundary of Göteborg municipality (union of the primärområden
    polygons), simplified, as a GeoJSON Feature. Powers the Step-1 map highlight and
    the "is this address inside the municipality?" check. Cached in memory."""
    global _GBG_BOUNDARY_CACHE
    if _GBG_BOUNDARY_CACHE is None:
        from shapely.geometry import shape, mapping
        from shapely.ops import unary_union
        path = PROJECT_ROOT / "data" / "districts" / "gbg_primaromraden.geojson"
        if not path.exists():
            raise HTTPException(404, "Gothenburg boundary data not found")
        fc = json.loads(path.read_text(encoding="utf-8"))
        geoms = [shape(f["geometry"]) for f in fc.get("features", []) if f.get("geometry")]
        if not geoms:
            raise HTTPException(500, "No boundary geometries")
        merged = unary_union(geoms).buffer(0)          # dissolve + heal slivers
        merged = merged.simplify(0.0003, preserve_topology=True)   # ~30 m, small payload
        merged = _strip_boundary_slivers(merged)       # drop degenerate holes/slivers from the union
        _GBG_BOUNDARY_CACHE = {
            "type": "Feature",
            "properties": {"name": "Göteborgs kommun"},
            "geometry": mapping(merged),
        }
    return _GBG_BOUNDARY_CACHE


_SE_COVERAGE_CACHE: dict[str, dict] = {}


@app.get("/api/se/coverage")
def se_coverage(city_id: str = Query(..., description="Backend city id, e.g. 'malmo'")):
    """Outline of the area a built Swedish city's buildings cover (other than
    Gothenburg, which has its own municipality boundary). The hull of the built
    footprints, padded ~150 m and simplified - i.e. exactly where there is data.
    Cached per city; re-built when the city's payload file changes."""
    if city_id == "gothenburg":
        return gothenburg_boundary()
    f = _se_city_file(city_id)
    if not f.exists():
        raise HTTPException(404, f"City '{city_id}' has not been built")
    stamp = f.stat().st_mtime
    hit = _SE_COVERAGE_CACHE.get(city_id)
    if hit and hit["stamp"] == stamp:
        return hit["feature"]
    from shapely.geometry import MultiPoint, mapping
    pts = []
    for b in _se_buildings(city_id):
        la, lo = _polygon_centroid(b.get("coordinates") or [])
        if la or lo:
            pts.append((lo, la))
    if len(pts) < 3:
        raise HTTPException(404, f"City '{city_id}' has no building footprints")
    hull = MultiPoint(pts).convex_hull.buffer(0.0015).simplify(0.0005, preserve_topology=True)
    feature = {"type": "Feature",
               "properties": {"city_id": city_id, "buildings": len(pts)},
               "geometry": mapping(hull)}
    _SE_COVERAGE_CACHE[city_id] = {"stamp": stamp, "feature": feature}
    return feature


@app.get("/api/se/district-boundary")
def district_boundary(name: str = Query(..., min_length=1)):
    """Boundary polygon for one Gothenburg primärområde by name.

    Used by Step 1 to highlight the selected district on the map.
    """
    global _DISTRICT_BOUNDARY_CACHE
    key = name.strip().casefold()
    if not key:
        raise HTTPException(422, "District name is required")
    if key in _DISTRICT_BOUNDARY_CACHE:
        return _DISTRICT_BOUNDARY_CACHE[key]

    path = PROJECT_ROOT / "data" / "districts" / "gbg_primaromraden.geojson"
    if not path.exists():
        raise HTTPException(404, "District boundary data not found")

    fc = json.loads(path.read_text(encoding="utf-8"))
    feats = fc.get("features", [])
    if not feats:
        raise HTTPException(500, "No district boundary geometries")

    # Preferred field in this dataset is PRIMÄRNAMN, but keep a fallback for
    # future schema variations.
    def _name_of(props: dict) -> str:
        if not isinstance(props, dict):
            return ""
        if isinstance(props.get("PRIMÄRNAMN"), str):
            return props["PRIMÄRNAMN"].strip()
        for k, v in props.items():
            if isinstance(v, str) and "NAMN" in k.upper():
                return v.strip()
        return ""

    for f in feats:
        props = f.get("properties") or {}
        d_name = _name_of(props)
        if d_name and d_name.casefold() == key and f.get("geometry"):
            out = {
                "type": "Feature",
                "properties": {"name": d_name},
                "geometry": f["geometry"],
            }
            _DISTRICT_BOUNDARY_CACHE[key] = out
            return out

    raise HTTPException(404, f"District boundary not found for '{name}'")


@app.get("/api/buildings/bbox/list")
def buildings_bbox_list(
    north: float | None = Query(None),
    south: float | None = Query(None),
    east:  float | None = Query(None),
    west:  float | None = Query(None),
    district: str | None = Query(None),
    polygon: str | None = Query(None),
    country: str | None = Query(None),
    city_id: str | None = Query(None),
):
    """Return individual building records, joined with Boplats rental data where available.

    Selection is by ``district`` name (Gothenburg primärområde), a bounding box
    (north/south/east/west), or — for an arbitrary drawn shape — a bbox plus a
    ``polygon`` (lon,lat;… vertices) which refines the bbox matches to those
    whose centroid falls inside the polygon. ``country=gb`` selects from the UK
    district payloads instead (bbox/polygon only; no Boplats or UK districts).
    """
    import re, sqlite3, httpx
    from concurrent.futures import ThreadPoolExecutor, wait as fut_wait

    if _district_cc(country):
        if None in (north, south, east, west):
            raise HTTPException(422, "Area selection outside Sweden needs a bounding box")
        rows = [_uk_bbox_row(b, la, lo) for b, la, lo in
                _uk_bbox_match(north, south, east, west, _parse_polygon(polygon), _district_cc(country))]
        if not rows:
            raise HTTPException(404, "No buildings found in the drawn area" if polygon else "No buildings found in bounding box")
        return rows

    # ── Match buildings by district name or bbox (optionally polygon-refined) ─
    have_bbox = None not in (north, south, east, west)
    # A named district is a Gothenburg primärområde; a box/shape may be in another built city.
    all_buildings = (_se_buildings(city_id) if city_id and not district
                     else _se_buildings_at((north + south) / 2, (east + west) / 2) if have_bbox and not district
                     else _get_buildings_list())
    matched: list[tuple] = []
    poly = _parse_polygon(polygon)
    if district:
        want = district.strip().casefold()
        for b in all_buildings:
            if (b.get("primary_area") or "").strip().casefold() != want:
                continue
            coords = b.get("coordinates") or []
            c_lat, c_lon = _polygon_centroid(coords)
            if c_lat == 0.0 and c_lon == 0.0:
                continue
            matched.append((b, round(c_lat, 6), round(c_lon, 6)))
        if not matched:
            raise HTTPException(404, f"No buildings found in district '{district}'")
    elif have_bbox:
        for b in all_buildings:
            coords = b.get("coordinates") or []
            c_lat, c_lon = _polygon_centroid(coords)
            if c_lat == 0.0 and c_lon == 0.0:
                continue
            if south <= c_lat <= north and west <= c_lon <= east:
                if poly and not _point_in_poly(c_lon, c_lat, poly):
                    continue
                matched.append((b, round(c_lat, 6), round(c_lon, 6)))
        if not matched:
            raise HTTPException(404, "No buildings found in the drawn area" if poly else "No buildings found in bounding box")
    else:
        raise HTTPException(422, "Provide either a bounding box or a district name")

    # ── Load Boplats rental data (keyed by normalised address) ───────────────
    def _norm(s: str) -> str:
        s = s.strip().lower()
        s = re.sub(r"\s+", " ", s)
        s = re.sub(r"\s+\d{4}$", "", s)
        return s

    boplats_lookup: dict[str, list] = {}
    boplats_path = PROJECT_ROOT / "boplats_apartments.db"
    if boplats_path.exists():
        try:
            conn = sqlite3.connect(str(boplats_path))
            rows = conn.execute(
                "SELECT address, rooms, size_m2, rent_sek, floor_current FROM apartments WHERE address IS NOT NULL"
            ).fetchall()
            conn.close()
            for addr, rooms, size_m2, rent_sek, floor_cur in rows:
                key = _norm(addr)
                boplats_lookup.setdefault(key, []).append({
                    "rooms": rooms,
                    "size_m2": size_m2,
                    "rent_sek": rent_sek,
                    "floor": floor_cur,
                    "rent_per_m2": round(rent_sek / size_m2, 1) if rent_sek and size_m2 else None,
                })
        except Exception:
            pass

    # ── Build result rows ────────────────────────────────────────────────────
    result = []
    for b, lat, lon in matched:
        addr = b.get("address") or ""
        bp = boplats_lookup.get(_norm(addr), [])

        def _avg(vals: list) -> float | None:
            clean = [v for v in vals if v is not None]
            return round(sum(clean) / len(clean), 1) if clean else None

        # Derive TABULA period from year when missing, then derive U-values
        period = b.get("tabula_period") or _period_from_year(b.get("year"))
        u_wall = b.get("tabula_u_wall")
        u_win  = b.get("tabula_u_win")
        if u_wall is None or u_win is None:
            d_w, d_v = _derive_u_values(b.get("use_cat"), period)
            if u_wall is None:
                u_wall = d_w
            if u_win is None:
                u_win = d_v

        result.append({
            "address":              addr,
            "all_addresses":        b.get("all_addresses"),   # all entrances (one EPC can list several)
            "cadastral_id":         addr if addr and _CADASTRAL_RE.match(addr.strip()) else None,
            "lat":                  lat,
            "lon":                  lon,
            "building_use":         b.get("use_cat"),
            # Named neighbourhood (Gothenburg primärområde) this building sits in —
            # lets a drawn rectangle/polygon report WHERE it is, not just its centre.
            "primary_area":         b.get("primary_area"),
            "year_built":           b.get("year"),
            "height_m":             b.get("height"),
            "floors":               b.get("floors"),
            "atemp":                b.get("area"),   # EPC heated floor area (ATEMP)
            "footprint_m2":         b.get("footprint_m2"),
            "energy_kwh_m2":        b.get("energy"),
            "epc_class":            b.get("eclass"),
            "has_epc":              b.get("has_epc"),
            # tools/se/split_merged_outlines.py: an entrance / stair fragment whose
            # certificate moved to the real building's outline (the table hides it
            # like an outbuilding), and the outline a split building came from.
            "fragment_of_certificate": b.get("cert_moved_to_split"),
            "split_from":           b.get("split_from"),
            "tabula_period":        period,
            "u_wall":               u_wall,
            "u_roof":               b.get("tabula_u_roof"),
            "u_window":             u_win,
            "boplats_listings":     len(bp) if bp else None,
            "boplats_avg_rent_sek": _avg([r["rent_sek"] for r in bp]),
            "boplats_avg_rent_per_m2_sek": _avg([r["rent_per_m2"] for r in bp]),
        })

    # ── Reverse geocode cadastral / missing addresses via Nominatim ──────────
    def _needs_geocode(addr: str) -> bool:
        if not addr:
            return True
        return bool(_CADASTRAL_RE.match(addr.strip()))

    # Skip reverse-geocoding for district/bulk fetches — a neighborhood can hold
    # hundreds of cadastral-only parcels and 120 Nominatim lookups would add ~25s.
    # EPC-matched rows already carry street addresses; the rest keep their id.
    needs = [] if district else [
        (i, row["lat"], row["lon"]) for i, row in enumerate(result) if _needs_geocode(row["address"])
    ]
    needs = needs[:120]  # cap to keep response time bounded

    if needs:
        def _geocode_one(lat: float, lon: float) -> str | None:
            key = (round(lat, 4), round(lon, 4))
            if key in _REVERSE_GEOCODE_CACHE:
                return _REVERSE_GEOCODE_CACHE[key]
            try:
                r = httpx.get(
                    "https://nominatim.openstreetmap.org/reverse",
                    params={"lat": lat, "lon": lon, "format": "json"},
                    headers={"User-Agent": "ProjectPlanningGuide/0.1"},
                    timeout=4.0,
                )
                if r.status_code == 200:
                    a = r.json().get("address", {})
                    road  = (a.get("road") or a.get("pedestrian") or a.get("footway")
                             or a.get("path") or a.get("cycleway")
                             or a.get("neighbourhood") or a.get("suburb")
                             or a.get("quarter") or a.get("hamlet"))
                    house = a.get("house_number")
                    if road:
                        resolved = f"{road} {house}".strip() if house else road
                        _REVERSE_GEOCODE_CACHE[key] = resolved
                        return resolved
            except Exception:
                pass
            _REVERSE_GEOCODE_CACHE[key] = None
            return None

        with ThreadPoolExecutor(max_workers=5) as ex:
            futures = {ex.submit(_geocode_one, lat, lon): i for i, lat, lon in needs}
            done, _ = fut_wait(list(futures.keys()), timeout=15)
        for f in done:
            idx = futures[f]
            try:
                geo_addr = f.result()
                if geo_addr:
                    result[idx]["address"] = geo_addr
            except Exception:
                pass

    # ── Deduplicate by street address ─────────────────────────────────────────
    # EUBUCCO can include multiple geometries per address (main + komplement/annex).
    # Collapse them into a single row per address so EPC/year/energy aren't hidden
    # on a "secondary" annex row. Cadastral-only rows are kept as-is (each parcel
    # is distinct). For each address group we keep the richest row (EPC > most
    # populated fields > largest footprint) and sum the footprint across siblings.
    def _addr_key(row: dict) -> str | None:
        a = (row.get("address") or "").strip()
        if not a or _CADASTRAL_RE.match(a):
            return None
        return re.sub(r"\s+", " ", a.lower())

    def _score(row: dict) -> tuple:
        rich = sum(1 for k in (
            "year_built", "energy_kwh_m2", "epc_class", "tabula_period",
            "u_wall", "u_roof", "u_window",
        ) if row.get(k) is not None)
        return (1 if row.get("has_epc") else 0, rich, row.get("footprint_m2") or 0)

    groups: dict[str, list[dict]] = {}
    deduped: list[dict] = []
    for row in result:
        key = _addr_key(row)
        if key is None:
            deduped.append(row)
        else:
            groups.setdefault(key, []).append(row)
    for key, rows in groups.items():
        rows.sort(key=_score, reverse=True)
        primary = rows[0]
        if len(rows) > 1:
            total_fp = sum((r.get("footprint_m2") or 0) for r in rows)
            if total_fp:
                primary["footprint_m2"] = round(total_fp, 1)
            # Inherit any missing data field from siblings — EPC is often only
            # attached to one geometry of a multi-part property; if any sibling
            # has it, surface it on the kept row.
            for field in (
                "year_built", "energy_kwh_m2", "epc_class", "has_epc",
                "tabula_period", "u_wall", "u_roof", "u_window",
                "building_use",
                "boplats_listings", "boplats_avg_rent_sek",
                "boplats_avg_rent_per_m2_sek",
            ):
                if primary.get(field) in (None, False):
                    for sib in rows[1:]:
                        v = sib.get(field)
                        if v not in (None, False):
                            primary[field] = v
                            break
        # Re-derive period + U-values on the merged row in case the primary's
        # raw EUBUCCO record had use_cat=komplement (which yields None U-values)
        # but a sibling provides the real residential use.
        if not primary.get("tabula_period"):
            primary["tabula_period"] = _period_from_year(primary.get("year_built"))
        if primary.get("u_wall") is None or primary.get("u_window") is None:
            d_w, d_v = _derive_u_values(primary.get("building_use"), primary.get("tabula_period"))
            if primary.get("u_wall") is None:
                primary["u_wall"] = d_w
            if primary.get("u_window") is None:
                primary["u_window"] = d_v
        deduped.append(primary)

    # ── Spatial sibling pass ────────────────────────────────────────────────
    # Some EUBUCCO geometries have no address and no per-geometry year/EPC even
    # though a building <40 m away (same property complex) is fully populated.
    # For each row missing data, find the nearest fully-populated residential
    # neighbor and inherit address (if blank), year, period, U-values and EPC.
    _RESIDENTIAL = {"bostad_enfamilj", "bostad_flerfamilj"}
    rich_neighbors = [
        r for r in deduped
        if r.get("year_built") is not None
        and r.get("building_use") in _RESIDENTIAL
        and r.get("address")
        and not _CADASTRAL_RE.match((r.get("address") or "").strip())
    ]
    def _street_key(addr: str | None) -> str | None:
        if not addr: return None
        s = addr.strip().lower()
        if _CADASTRAL_RE.match(s): return None
        # strip trailing house number (e.g. "Mandolingatan 80" -> "mandolingatan")
        m = re.match(r"^([^0-9,]+)", s)
        return m.group(1).strip() if m else None

    for row in deduped:
        # skip if already complete
        if row.get("year_built") is not None and row.get("address") and not _CADASTRAL_RE.match(row["address"].strip()):
            continue
        my_street = _street_key(row.get("address"))
        nearest = None
        nearest_d = 9e9
        for n in rich_neighbors:
            if n is row:
                continue
            d = _haversine_m(row["lat"], row["lon"], n["lat"], n["lon"])
            # accept up to 40 m for any neighbor, or up to 120 m if same street
            n_street = _street_key(n.get("address"))
            limit = 120 if (my_street and n_street and my_street == n_street) else 40
            if d <= limit and d < nearest_d:
                nearest_d, nearest = d, n
        if nearest is None:
            continue
        # Always inherit address if ours is empty/cadastral
        if not row.get("address") or _CADASTRAL_RE.match((row.get("address") or "").strip()):
            row["address"] = nearest["address"]
            row["cadastral_id"] = None
        # Only inherit data fields when the row itself is residential — we don't
        # want to claim a komplement/samhalle has the neighbor's EPC.
        if row.get("building_use") in _RESIDENTIAL:
            # Year, TABULA period and derived U-values: safe to inherit from a
            # nearby/same-street neighbor (same construction era). EPC and
            # energy are property-specific and are NOT inherited spatially.
            if row.get("year_built") is None and nearest.get("year_built") is not None:
                # Say so: the table marks the year (and the era / U-values that
                # follow from it) as an estimate and names where it came from.
                row["year_source"] = "neighbour"
                row["year_from"] = f"{nearest['address']} ({round(nearest_d)} m)"
            for field in ("year_built", "tabula_period", "u_wall", "u_roof", "u_window"):
                if row.get(field) in (None, False) and nearest.get(field) not in (None, False):
                    row[field] = nearest[field]
            # Re-derive period + U-values if still missing
            if not row.get("tabula_period"):
                row["tabula_period"] = _period_from_year(row.get("year_built"))
            if row.get("u_wall") is None or row.get("u_window") is None:
                d_w, d_v = _derive_u_values(row.get("building_use"), row.get("tabula_period"))
                if row.get("u_wall") is None:
                    row["u_wall"] = d_w
                if row.get("u_window") is None:
                    row["u_window"] = d_v

    return deduped


# ── Boverket materials ───────────────────────────────────────────────────────
@app.get("/api/boverket/materials")
def boverket_materials(component: str = Query(...)):
    try:
        from utils.boverket_api import fetch_materials
    except ImportError:
        raise HTTPException(501, "Boverket module not available")

    return fetch_materials(component)


# ── WWR estimation via vision LLM ────────────────────────────────────────────
from pydantic import BaseModel
from typing import Any, Optional
import base64


class WWRRequest(BaseModel):
    image_base64: str
    direction: str = "N"
    building_info: Optional[dict[str, Any]] = None


@app.post("/api/estimate-wwr")
async def estimate_wwr(req: WWRRequest):
    """
    Estimate Window-to-Wall Ratio from a base64-encoded facade image.
    Priority: Claude (ANTHROPIC_API_KEY) → OpenAI GPT-4o (OPENAI_API_KEY) → heuristic.
    """
    anthropic_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()

    # ── Shared prompt ─────────────────────────────────────────────────────────
    def build_prompt() -> str:
        p = (
            "You are an architectural analyst. I am showing you a photograph of a "
            "building facade captured from a 3D city model viewer.\n\n"
            "Task 1: Estimate the Window-to-Wall Ratio (WWR) — the percentage of the "
            "visible facade area that is glazed (windows, glass doors, curtain wall, "
            "etc.).\n"
            "Task 2: Count visible balconies attached to the dominant building in "
            "this single facade image, and estimate their combined area in m² if "
            "you can judge scale (null if you can't).\n\n"
            "Instructions:\n"
            "- Focus only on the dominant building in the frame.\n"
            "- Count window openings relative to total wall area.\n"
            "- If the image is unclear or shows only ground/sky, give your best "
            "estimate based on the building type and era, and 0 balconies.\n"
            "- Report how much of this facade you can actually see (facade_visible, "
            "percent of the wall not hidden by trees, fences, vehicles, other "
            "buildings or the frame edge). Whenever the windows themselves are not "
            "clearly visible, confidence MUST be \"low\" - never report a guess "
            "from the building type as medium or high.\n\n"
            "Building info: "
        )
        if req.building_info:
            info = req.building_info
            p += (
                f"Address: {info.get('address', 'N/A')}, "
                f"Year: {info.get('year', 'N/A')}, "
                f"Use: {info.get('use', 'N/A')}, "
                f"Energy class: {info.get('eclass', 'N/A')}. "
            )
        p += (
            f"Facade direction: {req.direction}.\n\n"
            "Respond with ONLY a JSON object, no other text:\n"
            '{"wwr": <integer 0-100>, "confidence": "low"|"medium"|"high", '
            '"notes": "<one sentence>", "balcony_count": <integer >=0>, '
            '"balcony_area_m2": <number or null>, "facade_visible": <integer 0-100>}'
        )
        return p

    import httpx, re as _re

    # ── Claude (Anthropic) ────────────────────────────────────────────────────
    if anthropic_key:
        try:
            payload = {
                "model": "claude-sonnet-4-5",
                "max_tokens": 256,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": "image/jpeg",
                                    "data": req.image_base64,
                                },
                            },
                            {"type": "text", "text": build_prompt()},
                        ],
                    }
                ],
            }
            async with httpx.AsyncClient(timeout=30) as client:
                r = await client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={
                        "x-api-key": anthropic_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json=payload,
                )
                r.raise_for_status()
                content = r.json()["content"][0]["text"].strip()
                match = _re.search(r'\{.*\}', content, _re.DOTALL)
                if match:
                    parsed = json.loads(match.group())
                    return {
                        "wwr": int(parsed.get("wwr", 25)),
                        "confidence": parsed.get("confidence", "medium"),
                        "notes": parsed.get("notes", ""),
                        "balcony_count": int(parsed.get("balcony_count", 0) or 0),
                        "balcony_area_m2": parsed.get("balcony_area_m2"),
                        "source": "claude-sonnet-4-5-vision",
                    }
        except Exception as exc:
            print(f"[estimate-wwr] Anthropic call failed: {exc}")

    # ── OpenAI GPT-4.1 ──────────────────────────────────────────────────────
    if openai_key:
        # Same model choice as the facade defect check (FACADE_VISION_MODEL,
        # default gpt-5.5 - 2026-12-01, was gpt-4.1); gpt-4.1 stays the fallback.
        # GPT-5 / o-series are reasoning models: max_completion_tokens must leave
        # room for the hidden reasoning, and they take no max_tokens.
        preferred = os.environ.get("FACADE_VISION_MODEL", "gpt-5.5").strip() or "gpt-5.5"
        for model_name in dict.fromkeys([preferred, "gpt-4.1"]):
            reasoning = model_name.startswith(("gpt-5", "o1", "o3", "o4"))
            payload = {
                "model": model_name,
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": build_prompt()},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{req.image_base64}", "detail": "high"}},
                ]}],
                **({"max_completion_tokens": 4000, "reasoning_effort": "low"} if reasoning else {"max_tokens": 200}),
            }
            try:
                async with httpx.AsyncClient(timeout=90) as client:
                    r = await client.post(
                        "https://api.openai.com/v1/chat/completions",
                        headers={"Authorization": f"Bearer {openai_key}"},
                        json=payload,
                    )
                    r.raise_for_status()
                    content = (r.json()["choices"][0]["message"].get("content") or "").strip()
                match = _re.search(r'\{.*\}', content, _re.DOTALL)
                if match:
                    parsed = json.loads(match.group())
                    vis = parsed.get("facade_visible")
                    return {
                        "wwr": int(parsed.get("wwr", 25)),
                        "confidence": parsed.get("confidence", "medium"),
                        "notes": parsed.get("notes", ""),
                        "balcony_count": int(parsed.get("balcony_count", 0) or 0),
                        "balcony_area_m2": parsed.get("balcony_area_m2"),
                        "facade_visible": int(vis) if isinstance(vis, (int, float)) else None,
                        "source": f"{model_name}-vision",
                    }
                print(f"[estimate-wwr] {model_name} returned no JSON; trying the fallback")
            except Exception as exc:
                body = getattr(getattr(exc, "response", None), "text", "")[:200]
                print(f"[estimate-wwr] OpenAI {model_name} failed: {exc} {body}")

    # ── Heuristic fallback (no API key or LLM error) ──────────────────────────
    info = req.building_info or {}
    use = info.get("use", "ovrigt")
    year = info.get("year") or 1980
    eclass = info.get("eclass", "D")

    # Base WWR by use type
    use_base = {
        "bostad_enfamilj": 18, "bostad_flerfamilj": 28,
        "verksamhet": 45, "industri": 10, "samhalle": 38,
        "komplement": 5, "ovrigt": 22,
    }.get(use, 22)

    # Era adjustment
    if year < 1960:
        era_adj = -3
    elif year < 1976:
        era_adj = 0
    elif year < 1996:
        era_adj = +2
    else:
        era_adj = +5

    eclass_adj = {"A": +5, "B": +3, "C": +1, "D": 0, "E": -1, "F": -2, "G": -3}.get(
        eclass or "D", 0
    )

    wwr = max(5, min(75, use_base + era_adj + eclass_adj))
    return {
        "wwr": wwr,
        "confidence": "low",
        "notes": "Heuristic estimate (no OPENAI_API_KEY configured).",
        # No reliable heuristic exists for balcony count/area from building
        # metadata alone - explicit null/zero rather than a guess.
        "balcony_count": 0,
        "balcony_area_m2": None,
        "source": "heuristic",
    }


# ── Västtrafik transit API proxy ─────────────────────────────────────────────
#
# Register an application at https://developer.vasttrafik.se/ and put the
# credentials in the project's .env file (loaded at startup):
#
#   VASTTRAFIK_CLIENT_ID=...
#   VASTTRAFIK_CLIENT_SECRET=...
#
# .env is gitignored — never paste live credentials into this file.
#
#   Uses two APIs:
#     • Geografi v3        (open, no auth required for stop area geography)
#     • Planera Resa v4    (requires OAuth2 client-credentials token)
#
# OAuth2 token endpoint:
#   POST https://ext-api.vasttrafik.se/auth/connect/token
#   Content-Type: application/x-www-form-urlencoded
#   Body: grant_type=client_credentials&client_id=…&client_secret=…
# ---------------------------------------------------------------------------

# Read directly (not via os.environ.setdefault, which caches an empty string
# across --reload restarts).
_VT_CLIENT_ID     = os.environ.get("VASTTRAFIK_CLIENT_ID", "")
_VT_CLIENT_SECRET = os.environ.get("VASTTRAFIK_CLIENT_SECRET", "")

_VT_AUTH_URL  = "https://ext-api.vasttrafik.se/token"
_VT_GEO_URL   = "https://ext-api.vasttrafik.se/geo/v3"
_VT_PR_URL    = "https://ext-api.vasttrafik.se/pr/v4"

# In-memory token cache  { "access_token": str, "expires_at": float }
_vt_token_cache: dict = {}

import time as _time

async def _vt_get_token() -> str:
    """Return a valid Bearer token, fetching a new one if expired."""
    client_id     = _VT_CLIENT_ID.strip()
    client_secret = _VT_CLIENT_SECRET.strip()
    if not client_id or not client_secret:
        raise HTTPException(503, "Västtrafik credentials not configured. Register an app at "
                                 "developer.vasttrafik.se, then add VASTTRAFIK_CLIENT_ID and "
                                 "VASTTRAFIK_CLIENT_SECRET to the project's .env file and restart "
                                 "the backend.")

    now = _time.time()
    cached = _vt_token_cache
    if cached.get("access_token") and cached.get("expires_at", 0) > now + 30:
        return cached["access_token"]

    import httpx, base64 as _b64
    _creds_b64 = _b64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.post(
            _VT_AUTH_URL,
            data={"grant_type": "client_credentials"},
            headers={
                "Content-Type":  "application/x-www-form-urlencoded",
                "Authorization": f"Basic {_creds_b64}",
            },
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik auth failed: {r.status_code} {r.text[:200]}")

    body = r.json()
    _vt_token_cache["access_token"] = body["access_token"]
    _vt_token_cache["expires_at"]   = now + int(body.get("expires_in", 3600))
    return _vt_token_cache["access_token"]


# Gothenburg central bounding box (used as default filter)
_GBG_BBOX = dict(south=57.60, north=57.80, west=11.85, east=12.10)


@app.get("/api/vasttrafik/stops")
async def vt_stops(
    south: float = Query(_GBG_BBOX["south"]),
    north: float = Query(_GBG_BBOX["north"]),
    west:  float = Query(_GBG_BBOX["west"]),
    east:  float = Query(_GBG_BBOX["east"]),
):
    """
    Return Västtrafik stop areas within the given bbox.
    Uses Planera Resa v4 GET /stop-areas  (flat array: gid, name, lat, long).
    """
    import httpx
    token = await _vt_get_token()
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.get(
            f"{_VT_PR_URL}/stop-areas",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /stop-areas failed: {r.status_code}")

    all_stops = r.json()   # flat list: [{gid, name, lat, long}, ...]
    filtered = []
    for s in all_stops:
        lat = s.get("lat") or s.get("latitude")
        lon = s.get("long") or s.get("lon") or s.get("longitude")
        if lat is None or lon is None:
            continue
        lat, lon = float(lat), float(lon)
        if south <= lat <= north and west <= lon <= east:
            filtered.append({
                "gid":  s.get("gid"),
                "name": s.get("name"),
                "lat":  round(lat, 6),
                "lon":  round(lon, 6),
            })

    return {"stops": filtered, "count": len(filtered)}


@app.get("/api/vasttrafik/positions")
async def vt_positions(
    south: float = Query(_GBG_BBOX["south"]),
    north: float = Query(_GBG_BBOX["north"]),
    west:  float = Query(_GBG_BBOX["west"]),
    east:  float = Query(_GBG_BBOX["east"]),
):
    """
    Return real-time vehicle positions within the given bbox.

    Uses Planera Resa v4 GET /positions with bounding-box query parameters.
    Call this every ~15 s for live updates.
    """
    import httpx
    token = await _vt_get_token()
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.get(
            f"{_VT_PR_URL}/positions",
            headers={"Authorization": f"Bearer {token}"},
            params={
                "lowerLeftLat":  south,
                "lowerLeftLong": west,
                "upperRightLat": north,
                "upperRightLong": east,
            },
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /positions failed: {r.status_code}")

    data = r.json()
    # Response: { "serviceJourneys": [ { "line": { "shortName": "16", "transportMode": "tram" },
    #                                     "lat": 57.7, "long": 11.97, "bearing": 90, ... } ] }
    # /positions returns a flat list directly
    vehicles = data if isinstance(data, list) else data.get("serviceJourneys", data.get("results", []))

    result = []
    for v in vehicles:
        lat = v.get("lat") or v.get("latitude")
        lon = v.get("long") or v.get("lon") or v.get("longitude")
        if lat is None or lon is None:
            continue
        line_info = v.get("line") or {}
        bg = line_info.get("backgroundColor") or line_info.get("bgColor")
        fg = line_info.get("foregroundColor") or line_info.get("fgColor")
        result.append({
            "lat":              round(float(lat), 6),
            "lon":              round(float(lon), 6),
            "bearing":          v.get("bearing"),
            "line":             line_info.get("shortName") or line_info.get("name", ""),
            "transportMode":    line_info.get("transportMode", "bus"),
            "bgColor":          ("#" + bg.lstrip("#")) if bg else None,
            "fgColor":          ("#" + fg.lstrip("#")) if fg else None,
            "direction":        v.get("directionName") or v.get("direction") or "",
            "detailsReference": v.get("detailsReference") or v.get("journeyRef") or "",
        })

    return {"vehicles": result, "count": len(result)}


@app.get("/api/vasttrafik/journey/{details_reference:path}")
async def vt_journey_calls(details_reference: str):
    """
    Return the remaining stops (calls) for a live journey, using its detailsReference.
    Used to show "next stop in X min" on vehicle hover.
    """
    import httpx
    from datetime import datetime, timezone
    token = await _vt_get_token()
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.get(
            f"{_VT_PR_URL}/service-journeys/{details_reference}/calls",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code == 404:
        return {"calls": []}
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /calls failed: {r.status_code}")

    data = r.json()
    raw_calls = data.get("calls", data) if isinstance(data, dict) else data
    now = datetime.now(timezone.utc)

    calls_out = []
    for c in raw_calls:
        stop = c.get("stopPoint") or c.get("stop") or {}
        stop_name = stop.get("name") or c.get("name") or ""
        # Try estimated arrival, fall back to planned
        arr_time = c.get("estimatedArrivalTime") or c.get("plannedArrivalTime") or \
                   c.get("estimatedDepartureTime") or c.get("plannedDepartureTime") or ""
        minutes_away = None
        if arr_time:
            try:
                t = datetime.fromisoformat(arr_time.replace("Z", "+00:00"))
                minutes_away = round((t - now).total_seconds() / 60)
            except Exception:
                pass
        calls_out.append({
            "stopName":    stop_name,
            "minutesAway": minutes_away,
            "time":        arr_time,
            "passed":      c.get("isCancelled", False) or (minutes_away is not None and minutes_away < -2),
        })

    # Only return upcoming stops (not yet passed)
    upcoming = [c for c in calls_out if not c["passed"] and (c["minutesAway"] is None or c["minutesAway"] >= -1)]
    return {"calls": upcoming[:10]}


@app.get("/api/vasttrafik/departures/{gid}")
async def vt_departures(
    gid: str,
    limit: int = Query(8, ge=1, le=20),
):
    """
    Return next departures from a stop area.

    Uses Planera Resa v4 GET /stop-areas/{gid}/departures.
    """
    import httpx
    token = await _vt_get_token()
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.get(
            f"{_VT_PR_URL}/stop-areas/{gid}/departures",
            headers={"Authorization": f"Bearer {token}"},
            params={"limit": limit, "includeOccupancy": False},
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /departures failed: {r.status_code}")

    data = r.json()
    # Response: { "departures": [ { "serviceJourney": { "line": { "shortName": "16",
    #             "backgroundColor": "#...", "foregroundColor": "#..." } },
    #             "stopPoint": { "name": "..." },
    #             "plannedTime": "2026-05-25T14:30:00",
    #             "estimatedTime": "2026-05-25T14:31:00",
    #             "isCancelled": false } ] }
    raw = data.get("departures", data.get("results", []))

    departures = []
    for d in raw:
        sj   = d.get("serviceJourney") or {}
        line = sj.get("line") or {}
        dep  = {
            "line":          line.get("shortName") or line.get("name", ""),
            "destination":   (sj.get("directionDetails") or {}).get("shortDescription")
                             or d.get("direction", ""),
            "plannedTime":   d.get("plannedTime", ""),
            "estimatedTime": d.get("estimatedTime") or d.get("plannedTime", ""),
            "isCancelled":   d.get("isCancelled", False),
            "transportMode": line.get("transportMode", "bus"),
            "bgColor":       line.get("backgroundColor", "#1d4ed8"),
            "fgColor":       line.get("foregroundColor", "#ffffff"),
        }
        departures.append(dep)

    return {"gid": gid, "departures": departures}


@app.get("/api/vasttrafik/disruptions")
async def vt_disruptions():
    """
    Return current traffic disruptions from Störning v1.
    Uses GET /ts/v1/traffic-situations.
    """
    import httpx
    token = await _vt_get_token()
    _VT_TS_URL = "https://ext-api.vasttrafik.se/ts/v1"
    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.get(
            f"{_VT_TS_URL}/traffic-situations",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /traffic-situations failed: {r.status_code}")

    raw = r.json()   # list of TrafficSituationApiModel
    result = []
    for d in raw:
        affected_lines = []
        for ln in (d.get("affectedLines") or []):
            affected_lines.append({
                "designation": ln.get("designation", ""),
                "transportMode": ln.get("defaultTransportModeCode", "bus"),
                "bgColor": ln.get("backgroundColor", "1d4ed8"),
                "fgColor": ln.get("textColor", "ffffff"),
            })
        # gather unique stop-area gids that may be affected
        stop_gids = list({sp.get("stopAreaGid") for sp in (d.get("affectedStopPoints") or []) if sp.get("stopAreaGid")})
        result.append({
            "id":          d.get("situationNumber", ""),
            "severity":    d.get("severity", "slight"),
            "title":       d.get("title", ""),
            "description": d.get("description", ""),
            "startTime":   d.get("startTime", ""),
            "endTime":     d.get("endTime", ""),
            "lines":       affected_lines,
            "stopGids":    stop_gids,
        })
    return {"disruptions": result, "count": len(result)}


@app.get("/api/vasttrafik/parking")
async def vt_parking():
    """
    Return all park-and-ride lots from SPP v3.
    Each ParkingArea may contain multiple ParkingLots (each with lat/lon).
    """
    import httpx
    token = await _vt_get_token()
    _VT_SPP_URL = "https://ext-api.vasttrafik.se/spp/v3"
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.get(
            f"{_VT_SPP_URL}/parkings",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /parkings failed: {r.status_code}")

    raw = r.json()   # list of ParkingArea {Id, Name, StopAreas, ParkingLots}
    lots = []
    for area in raw:
        area_id   = area.get("Id")
        area_name = area.get("Name", "")
        for lot in (area.get("ParkingLots") or []):
            lat = lot.get("Lat")
            lon = lot.get("Lon")
            if lat is None or lon is None:
                continue
            lots.append({
                "areaId":    area_id,
                "areaName":  area_name,
                "lotId":     lot.get("Id"),
                "name":      lot.get("Name", area_name),
                "lat":       round(float(lat), 6),
                "lon":       round(float(lon), 6),
                "capacity":  lot.get("TotalCapacity", 0),
                "hasBarrier": lot.get("IsRestrictedByBarrier", False),
                "type":      (lot.get("ParkingType") or {}).get("Name", "CARPARK"),
            })
    return {"lots": lots, "count": len(lots)}


# ── OSM road network ─────────────────────────────────────────────────────────

_OSM_ROAD_CACHE: dict = {}   # key: rounded bbox tuple → GeoJSON FeatureCollection

@app.get("/api/osm/roads")
async def osm_roads(
    south: float = Query(57.68, description="Bounding box south lat"),
    north: float = Query(57.73, description="Bounding box north lat"),
    west:  float = Query(11.93, description="Bounding box west lon"),
    east:  float = Query(12.00, description="Bounding box east lon"),
):
    """
    Return OSM road network as GeoJSON LineString features for the given bbox.
    Queries the public Overpass API (highway=*) and returns a minimal GeoJSON
    FeatureCollection suitable for Cesium polyline rendering.
    Results are cached in memory per bbox (rounded to 3 dp).
    """
    # Round bbox to 3 dp for cache key
    key = (round(south, 3), round(north, 3), round(west, 3), round(east, 3))
    if key in _OSM_ROAD_CACHE:
        return _OSM_ROAD_CACHE[key]

    # Reuse the resilient highway fetcher (mirror fallback + User-Agent + shared
    # bbox cache) so this endpoint isn't 406-rate-limited on the main instance.
    nodes, ways = await _fetch_osm_highways(south, north, west, east)

    # Road type → display priority / colour hint
    ROAD_CLASS = {
        "motorway": "major", "trunk": "major", "primary": "primary",
        "secondary": "secondary", "tertiary": "secondary",
        "residential": "local", "living_street": "local", "unclassified": "local",
        "service": "service", "pedestrian": "pedestrian",
        "cycleway": "cycling", "footway": "pedestrian", "path": "pedestrian",
    }

    features = []
    for elem in ways:
        coords = [nodes[n] for n in elem.get("nodes", []) if n in nodes]
        if len(coords) < 2:
            continue
        tags = elem.get("tags", {})
        hw = tags.get("highway", "unclassified")
        road_class = ROAD_CLASS.get(hw, "local")
        features.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": coords},
            "properties": {
                "highway":    hw,
                "road_class": road_class,
                "name":       tags.get("name", ""),
                "oneway":     tags.get("oneway", "no") == "yes",
                "maxspeed":   tags.get("maxspeed", ""),
            },
        })

    result = {"type": "FeatureCollection", "features": features, "count": len(features)}
    _OSM_ROAD_CACHE[key] = result
    return result


# ── OSM green spaces (city-agnostic) ──────────────────────────────────────────
# Same shape as the pre-baked gothenburg_greenspaces.json ({lon,lat,type,area,
# name}) but fetched live from Overpass for any bbox, so the Urban Analysis
# green-index / green-accessibility layers work for UK cities too (real OSM data,
# not Gothenburg's). Cached per rounded bbox.
_OSM_GREEN_CACHE: dict = {}


@app.get("/api/urban/green-areas")
async def osm_green_areas(
    south: float = Query(..., description="Bounding box south lat"),
    north: float = Query(..., description="Bounding box north lat"),
    west:  float = Query(..., description="Bounding box west lon"),
    east:  float = Query(..., description="Bounding box east lon"),
):
    import httpx

    key = (round(south, 3), round(north, 3), round(west, 3), round(east, 3))
    if key in _OSM_GREEN_CACHE:
        return _OSM_GREEN_CACHE[key]

    query = f"""
[out:json][timeout:30];
(
  way["leisure"~"^(park|garden|nature_reserve|recreation_ground)$"]({south},{west},{north},{east});
  way["landuse"~"^(recreation_ground|grass|forest|meadow|village_green|greenfield)$"]({south},{west},{north},{east});
  way["natural"~"^(wood|scrub|grassland|heath)$"]({south},{west},{north},{east});
);
out geom;
"""
    mirrors = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    ]
    headers = {"User-Agent": "PPG-UrbanAnalysis/1.0 (green-index; saraabo@chalmers.se)"}
    osm = None
    last = None
    async with httpx.AsyncClient(timeout=45, headers=headers) as client:
        for url in mirrors:
            try:
                r = await client.post(url, data={"data": query})
            except Exception as exc:
                last = str(exc); continue
            if r.status_code == 200:
                osm = r.json(); break
            last = f"{url.split('/')[2]} → {r.status_code}"
    if osm is None:
        raise HTTPException(502, f"Overpass unavailable (last: {last})")

    out = []
    for elem in osm.get("elements", []):
        geom = elem.get("geometry")
        if not geom or len(geom) < 3:
            continue
        ring = [[g["lon"], g["lat"]] for g in geom]
        area = _shoelace_m2([ring])
        if not area or area < 100:
            continue
        c_lat, c_lon = _polygon_centroid([ring])
        tags = elem.get("tags", {})
        # First matching green tag → "key=value" type string (matches MIN_AREA keys)
        tag_type = ""
        for k in ("leisure", "landuse", "natural"):
            if k in tags:
                tag_type = f"{k}={tags[k]}"; break
        out.append({
            "lon": round(c_lon, 6), "lat": round(c_lat, 6),
            "type": tag_type, "area": round(area), "name": tags.get("name", ""),
        })

    _OSM_GREEN_CACHE[key] = out
    return out


# ── Urban analysis · space syntax (spatial-network centrality) ────────────────
# Method A: pure-Python (networkx) space-syntax measures on the OSM street
# network. The compute lives in backend/space_syntax.py; this endpoint just
# fetches the bbox's highways and hands them over. The response is a GeoJSON
# FeatureCollection with a per-segment `value`/`value_norm` for the viewer to
# colour. Method B (SMoG's Pstalgo) can later replace the compute behind this
# same endpoint without changing the viewer.
_OSM_HW_CACHE: dict = {}   # rounded-bbox tuple → (nodes dict, way elements)


async def _fetch_osm_highways(south: float, north: float, west: float, east: float):
    """Fetch OSM highway ways + their nodes for a bbox; returns (nodes, ways) with
    the raw topology (shared node ids = intersections) the graph analysis needs."""
    import httpx
    key = (round(south, 3), round(north, 3), round(west, 3), round(east, 3))
    if key in _OSM_HW_CACHE:
        return _OSM_HW_CACHE[key]
    query = f"""
[out:json][timeout:25];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|residential|service|pedestrian|cycleway|footway|path|living_street|unclassified)$"]
    ({south},{west},{north},{east});
);
(._;>;);
out body;
"""
    # The main overpass-api.de instance rate-limits hard (often 406/429); try it,
    # then fall back to public mirrors. A descriptive User-Agent is requested by
    # the Overpass usage policy and some instances reject requests without one.
    mirrors = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    ]
    headers = {"User-Agent": "PPG-UrbanAnalysis/1.0 (space-syntax; saraabo@chalmers.se)"}
    osm = None
    last = None
    async with httpx.AsyncClient(timeout=40, headers=headers) as client:
        for url in mirrors:
            try:
                r = await client.post(url, data={"data": query})
            except Exception as exc:
                last = str(exc); continue
            if r.status_code == 200:
                osm = r.json(); break
            last = f"{url.split('/')[2]} → {r.status_code}"
    if osm is None:
        raise HTTPException(502, f"Overpass unavailable (last: {last})")
    nodes = {e["id"]: (e["lon"], e["lat"]) for e in osm.get("elements", []) if e.get("type") == "node"}
    ways = [e for e in osm.get("elements", []) if e.get("type") == "way"]
    _OSM_HW_CACHE[key] = (nodes, ways)
    return nodes, ways


@app.get("/api/urban/space-syntax")
async def urban_space_syntax(
    south: float = Query(...), north: float = Query(...),
    west: float = Query(...), east: float = Query(...),
    metric: str = Query("betweenness", description="betweenness | integration | reach"),
    radius: float = Query(1000.0, description="reach radius in metres (reach metric only)"),
):
    """Street-network centrality of the OSM highways in a bbox (method A: networkx).
    Colours the viewer's 'Urban analysis' layer. See backend/space_syntax.py."""
    import anyio
    from backend import space_syntax
    nodes, ways = await _fetch_osm_highways(south, north, west, east)
    if len(ways) > 9000:
        raise HTTPException(413, "Street network too large for this view — zoom in to run the analysis.")
    # networkx is CPU-bound; run it off the event loop so it can't block other requests.
    return await anyio.to_thread.run_sync(space_syntax.compute, nodes, ways, metric, radius)


@app.get("/api/vasttrafik/parking/{lot_id}/availability")
async def vt_parking_availability(lot_id: int):
    """
    Return live available spots for a parking lot from SPP v3.
    Uses GET /spp/v3/availableCapacity/{lotId}.
    """
    import httpx
    token = await _vt_get_token()
    _VT_SPP_URL = "https://ext-api.vasttrafik.se/spp/v3"
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.get(
            f"{_VT_SPP_URL}/availableCapacity/{lot_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
    if r.status_code == 404:
        return {"available": None, "total": None, "lotId": lot_id}
    if r.status_code != 200:
        raise HTTPException(502, f"Västtrafik /availableCapacity failed: {r.status_code}")

    # SPP v3 answers this endpoint with a BARE NUMBER (e.g. `54`), not an object.
    # Calling .get() on that raised AttributeError -> unhandled 500, which the
    # browser then reported as "backend not reachable" because an unhandled error
    # response carries no CORS headers. Accept either shape.
    try:
        data = r.json()
    except ValueError:
        data = r.text.strip()

    if isinstance(data, dict):
        return {
            "lotId":     lot_id,
            "available": data.get("AvailableCapacity") or data.get("available"),
            "total":     data.get("TotalCapacity")     or data.get("total"),
            "updated":   data.get("LastUpdated")       or data.get("updated"),
        }

    try:
        available = int(data)
    except (TypeError, ValueError):
        available = None
    # No total/updated is available in the scalar form — say so rather than
    # inventing one; the caller already knows the lot's capacity.
    return {"lotId": lot_id, "available": available, "total": None, "updated": None}


# ── Trafikverket live traffic proxy ──────────────────────────────────────────
#
# Register for a key at https://data.trafikverket.se/oauth2/Account/register and
# put it in the project's .env file (loaded at startup):
#
#   TRAFIKVERKET_API_KEY=...
#
# .env is gitignored — never paste live credentials into this file.
#
# The viewer used to read a static assets/trafikverket_data.json produced by
# trafikverket_scraper.py, so "live traffic" was only ever as fresh as the last
# manual scrape. This proxy serves the same shape straight from the API, with a
# short cache so panning the map doesn't hammer Trafikverket.
# ---------------------------------------------------------------------------

_TV_API_KEY = os.environ.get("TRAFIKVERKET_API_KEY", "")
_TV_API_URL = "https://api.trafikinfo.trafikverket.se/v2/data.json"
# Greater Gothenburg in SWEREF99TM: "min_e min_n, max_e max_n"
_TV_BOX = "270000 6380000, 360000 6445000"
_TV_CACHE: dict = {}          # { "data": {...}, "fetched_at": float }
_TV_CACHE_TTL = 60.0          # seconds — flow/camera data updates every few minutes


def _tv_lonlat(obj: dict):
    """First (lon, lat) from a WGS84 WKT POINT/LINESTRING, or (None, None)."""
    wkt = (obj.get("Geometry") or {}).get("WGS84")
    if not wkt:
        return None, None
    m = _re.search(r"(-?\d+\.\d+)\s+(-?\d+\.\d+)", wkt)
    return (float(m.group(1)), float(m.group(2))) if m else (None, None)


async def _tv_query(client, objecttype: str, schema: str, limit: int, includes: list[str]) -> list:
    inc = "".join(f"<INCLUDE>{i}</INCLUDE>" for i in includes)
    xml = (
        f'<REQUEST><LOGIN authenticationkey="{_TV_API_KEY}"/>'
        f'<QUERY objecttype="{objecttype}" schemaversion="{schema}" limit="{limit}">'
        f'<FILTER><WITHIN name="Geometry.SWEREF99TM" shape="box" value="{_TV_BOX}"/></FILTER>'
        f"{inc}</QUERY></REQUEST>"
    )
    r = await client.post(_TV_API_URL, content=xml.encode("utf-8"),
                          headers={"Content-Type": "text/xml"})
    if r.status_code != 200:
        # Never echo the request body back — it contains the API key.
        raise HTTPException(502, f"Trafikverket {objecttype} query failed: HTTP {r.status_code}")
    return (r.json().get("RESPONSE", {}).get("RESULT") or [{}])[0].get(objecttype, [])


@app.get("/api/trafikverket/data")
async def trafikverket_data(refresh: bool = False):
    """Live cameras / traffic flow / road conditions / parking for Gothenburg.

    Same JSON shape as the legacy assets/trafikverket_data.json so the viewer
    layer can read either source.
    """
    if not _TV_API_KEY.strip():
        raise HTTPException(503, "Trafikverket API key not configured. Register at "
                                 "data.trafikverket.se, then add TRAFIKVERKET_API_KEY to the "
                                 "project's .env file and restart the backend.")

    now = _time.time()
    if not refresh and _TV_CACHE.get("data") and now - _TV_CACHE.get("fetched_at", 0) < _TV_CACHE_TTL:
        cached = dict(_TV_CACHE["data"])
        cached["cached"] = True
        return cached

    import httpx
    async with httpx.AsyncClient(timeout=30) as client:
        cameras = await _tv_query(client, "Camera", "1", 1000, [
            "Id", "Name", "Type", "Description", "PhotoUrl", "PhotoTime", "Active",
            "Geometry.SWEREF99TM", "Geometry.WGS84"])
        flow = await _tv_query(client, "TrafficFlow", "1.4", 2000, [])
        conditions = await _tv_query(client, "RoadCondition", "1", 500, [
            "Id", "ConditionCode", "ConditionText", "LocationText", "RoadNumber",
            "Geometry.SWEREF99TM", "Geometry.WGS84"])
        parking = await _tv_query(client, "Parking", "1.4", 500, [
            "Id", "Name", "OpenStatus", "OperationStatus", "Description",
            "UsageSenario", "Geometry.SWEREF99TM", "Geometry.WGS84"])

    out = {"cameras": [], "traffic_flow": [], "road_conditions": [], "parking": []}

    for c in cameras:
        lon, lat = _tv_lonlat(c)
        if lon is None:
            continue
        out["cameras"].append({
            "id": c.get("Id"), "name": c.get("Name"), "type": c.get("Type"),
            "description": c.get("Description"), "photo_url": c.get("PhotoUrl"),
            "photo_time": c.get("PhotoTime"), "active": c.get("Active"),
            "lon": lon, "lat": lat,
        })

    for f in flow:
        lon, lat = _tv_lonlat(f)
        if lon is None:
            continue
        out["traffic_flow"].append({
            "id": f.get("Id"), "site_id": f.get("SiteId"),
            "vehicle_type": f.get("VehicleType"), "lane": f.get("SpecificLane"),
            "flow_rate": f.get("VehicleFlowRate"), "avg_speed": f.get("AverageVehicleSpeed"),
            "time": f.get("MeasurementTime"), "lon": lon, "lat": lat,
        })

    for c in conditions:
        lon, lat = _tv_lonlat(c)
        if lon is None:
            continue
        out["road_conditions"].append({
            "id": c.get("Id"), "condition_code": c.get("ConditionCode"),
            "condition_text": c.get("ConditionText"), "location": c.get("LocationText"),
            "road_number": c.get("RoadNumber"), "lon": lon, "lat": lat,
        })

    for p in parking:
        lon, lat = _tv_lonlat(p)
        if lon is None:
            continue
        out["parking"].append({
            "id": p.get("Id"), "name": p.get("Name"),
            "open_status": p.get("OpenStatus"), "operation_status": p.get("OperationStatus"),
            "description": p.get("Description"), "usage": p.get("UsageSenario"),
            "total_capacity": p.get("TotalCapacity"), "lon": lon, "lat": lat,
        })

    # Local import: this module binds `datetime` as the module (not the class)
    # further down, so import the class explicitly rather than depending on
    # which name happens to be bound at call time.
    from datetime import datetime as _dt
    out["fetched_at"] = _dt.now().isoformat(timespec="seconds")
    out["cached"] = False
    _TV_CACHE["data"] = out
    _TV_CACHE["fetched_at"] = now
    return out


# ── Facade defect detection (MBDD2025 Faster R-CNN) — CONNECTED ─────────────
# Proxies to the on-host torch service (tools/ml/facade_detect_service.py) via
# FACADE_ML_URL (preferred) / FACADE_MODEL_URL (legacy alias). In prod that is
# set to http://host.docker.internal:8021 in docker-compose.prod.yml (same
# host-gateway pattern as EPSM). If neither env var is set OR the service is
# down, it falls back to a clearly-labelled placeholder
# ("model_connected": false) so the UI degrades gracefully.
#
# Service I/O contract (tools/ml/facade_detect_service.py):
#   POST /detect?threshold=  body: raw image bytes
#   -> {detections: [{box:[x1,y1,x2,y2], label, score}], width, height}
#   5 defect classes:
FACADE_DEFECT_CLASSES = ["crack", "leakage", "abscission", "corrosion", "bulge"]
FACADE_DEFECT_CLASS_COLORS = {
    "crack": "#e6194B", "leakage": "#4363d8", "abscission": "#f58231",
    "corrosion": "#3cb44b", "bulge": "#911eb4",
}
class FacadeDefectRequest(BaseModel):
    image_base64: str
    direction: str = "N"
    building_info: Optional[dict[str, Any]] = None
    # Minimum confidence to return (the demo app defaults to 0.3).
    threshold: float = 0.3


@app.post("/api/facade-defects")
async def facade_defects(req: FacadeDefectRequest):
    """Detect facade defects (crack/leakage/abscission/corrosion/bulge) in a
    base64 facade image. PLACEHOLDER until the ML model is connected via
    FACADE_MODEL_URL - returns model_connected=false + an empty defect list,
    with the full class list so the UI can render its legend now.

    When FACADE_MODEL_URL is set, proxies the image to that model service and
    normalizes its boxes/labels/scores into the response shape below."""
    facade_url = _resolve_facade_ml_url()

    base = {
        "defect_classes": FACADE_DEFECT_CLASSES,
        "class_colors": FACADE_DEFECT_CLASS_COLORS,
        "direction": req.direction,
    }

    if not facade_url:
        return {
            **base,
            "model_connected": False,
            "source": "placeholder",
            "defects": [],
            "message": (
                "Facade-defect ML model not connected yet. Set FACADE_ML_URL "
                "(or legacy FACADE_MODEL_URL) to a "
                "running model service (POST /predict) to enable real detection."
            ),
        }

    import base64, binascii, httpx
    # The frontend sends raw base64 (no data: prefix) of a JPEG; the on-host model
    # service (tools/ml/facade_detect_service.py) takes raw image BYTES at
    # POST /detect?threshold= and returns {detections:[{box,label,score}], width, height}.
    try:
        img_bytes = base64.b64decode(req.image_base64)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(400, f"image_base64 is not valid base64: {exc}")

    try:
        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(
                f"{facade_url}/detect",
                params={"threshold": req.threshold},
                content=img_bytes,
                headers={"Content-Type": "application/octet-stream"},
            )
        r.raise_for_status()
        raw = r.json()
    except httpx.RequestError as exc:
        raise HTTPException(502, f"Could not reach facade model at {facade_url}: {exc}")
    except Exception as exc:
        raise HTTPException(502, f"Facade model returned an unusable response: {exc}")

    defects = []
    for d in (raw.get("detections") or []):
        score = d.get("score")
        if score is None or float(score) < req.threshold:
            continue
        defects.append({
            "class": d.get("label") or "unknown",
            "confidence": round(float(score), 3),
            "box": [float(v) for v in (d.get("box") or [])],
        })
    defects.sort(key=lambda x: x["confidence"], reverse=True)
    return {
        **base,
        "model_connected": True,
        "source": "mbdd2025",
        "defects": defects,
        "image_size": {"width": raw.get("width"), "height": raw.get("height")},
    }


# ── WWR database (JSON file, grows over time) ────────────────────────────────
import datetime

WWR_DB_PATH = PROJECT_ROOT / "data" / "wwr_database.json"

def _load_wwr_db() -> list:
    if WWR_DB_PATH.exists():
        try:
            return json.loads(WWR_DB_PATH.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []

def _save_wwr_db(records: list) -> None:
    WWR_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    WWR_DB_PATH.write_text(json.dumps(records, indent=2, ensure_ascii=False), encoding="utf-8")


class WWRSaveRequest(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    average_wwr: int
    per_facade: list[int]
    directions: list[str]
    source: str = "ai"
    building_info: Optional[dict[str, Any]] = None
    # Balconies on different facades add up (unlike WWR, which averages) -
    # the client sums per-facade counts/areas before calling this endpoint;
    # this handler just persists whatever total it's given.
    balcony_count_total: int = 0
    balcony_area_m2_total: Optional[float] = None
    per_facade_balcony_count: Optional[list[int]] = None


@app.post("/api/wwr-save")
async def save_wwr(req: WWRSaveRequest):
    """Persist an AI-detected WWR record to the local database."""
    records = _load_wwr_db()
    # Replace existing record for same building (within 20 m)
    records = [
        r for r in records
        if _haversine_m(r["lat"], r["lon"], req.lat, req.lon) > 20
    ]
    records.append({
        "lat": req.lat,
        "lon": req.lon,
        "address": req.address,
        "average_wwr": req.average_wwr,
        "per_facade": req.per_facade,
        "directions": req.directions,
        "source": req.source,
        "building_info": req.building_info or {},
        "balcony_count_total": req.balcony_count_total,
        "balcony_area_m2_total": req.balcony_area_m2_total,
        "per_facade_balcony_count": req.per_facade_balcony_count,
        "saved_at": datetime.datetime.utcnow().isoformat() + "Z",
    })
    _save_wwr_db(records)
    return {"ok": True, "total_records": len(records)}


@app.get("/api/wwr-lookup")
async def lookup_wwr(lat: float = Query(...), lon: float = Query(...), radius_m: float = Query(25)):
    """Return the nearest saved WWR record within radius_m metres, or null."""
    records = _load_wwr_db()
    best = None
    best_dist = radius_m
    for r in records:
        d = _haversine_m(r["lat"], r["lon"], lat, lon)
        if d <= best_dist:
            best_dist = d
            best = r
    if best is None:
        return {"found": False, "record": None}
    return {"found": True, "record": best, "dist_m": round(best_dist, 1)}


@app.get("/api/wwr-database")
async def get_wwr_database():
    """Return all saved WWR records."""
    return {"records": _load_wwr_db()}


# ── PVGIS database (JSON file, grows over time) ──────────────────────────────

PVGIS_DB_PATH = PROJECT_ROOT / "data" / "pvgis_database.json"

def _load_pvgis_db() -> list:
    if PVGIS_DB_PATH.exists():
        try:
            return json.loads(PVGIS_DB_PATH.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []

def _save_pvgis_db(records: list) -> None:
    PVGIS_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    PVGIS_DB_PATH.write_text(json.dumps(records, indent=2, ensure_ascii=False), encoding="utf-8")


class PVGISSaveRequest(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    kWp: float
    annual_kwh: float
    specific_kwh_kwp: float
    roof_area_m2: float
    building_info: Optional[dict[str, Any]] = None


@app.post("/api/pvgis-save")
async def save_pvgis(req: PVGISSaveRequest):
    """Persist a PVGIS PV potential record to the local database."""
    records = _load_pvgis_db()
    records = [r for r in records if _haversine_m(r["lat"], r["lon"], req.lat, req.lon) > 20]
    records.append({
        "lat": req.lat,
        "lon": req.lon,
        "address": req.address,
        "kWp": req.kWp,
        "annual_kwh": req.annual_kwh,
        "specific_kwh_kwp": req.specific_kwh_kwp,
        "roof_area_m2": req.roof_area_m2,
        "building_info": req.building_info or {},
        "saved_at": datetime.datetime.utcnow().isoformat() + "Z",
    })
    _save_pvgis_db(records)
    return {"ok": True, "total_records": len(records)}


@app.get("/api/pvgis-lookup")
async def lookup_pvgis(lat: float = Query(...), lon: float = Query(...), radius_m: float = Query(25)):
    """Return the nearest saved PVGIS record within radius_m metres, or null."""
    records = _load_pvgis_db()
    best = None
    best_dist = radius_m
    for r in records:
        d = _haversine_m(r["lat"], r["lon"], lat, lon)
        if d <= best_dist:
            best_dist = d
            best = r
    if best is None:
        return {"found": False, "record": None}
    return {"found": True, "record": best, "dist_m": round(best_dist, 1)}


@app.get("/api/pvgis-database")
async def get_pvgis_database():
    """Return all saved PVGIS records."""
    return {"records": _load_pvgis_db()}


class PVGISEstimateBuilding(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    footprint_m2: Optional[float] = None


class PVGISEstimateRequest(BaseModel):
    buildings: list[PVGISEstimateBuilding]


# Same assumptions as the viewer's Rooftop PV button (assets/viewer/js/pvgis.js),
# so a building has one PV figure wherever it is shown.
_PV_ROOF_COVERAGE = 0.8    # share of the footprint usable for panels
_PV_KWP_PER_M2 = 0.2       # ~5 m2 of roof per kWp


@app.post("/api/pvgis-estimate")
async def pvgis_estimate(req: PVGISEstimateRequest):
    """Annual rooftop PV potential for a list of buildings (Step 5 report).
    Reuses the result saved from the 3D viewer when one exists within 25 m;
    otherwise runs PVGIS with the viewer's assumptions and saves it, so both
    places show the same number. Per building: kWp, annual kWh, kWh/kWp,
    usable roof, and whether it was saved earlier or computed now."""
    import httpx
    records = _load_pvgis_db()
    out, new_records = [], []
    async with httpx.AsyncClient(timeout=40) as client:
        for b in req.buildings:
            saved = min(((r, _haversine_m(r["lat"], r["lon"], b.lat, b.lon)) for r in records),
                        key=lambda t: t[1], default=(None, 1e9))
            if saved[0] is not None and saved[1] <= 25:
                r = saved[0]
                out.append({"address": b.address, "kWp": r["kWp"], "annual_kwh": r["annual_kwh"],
                            "specific_kwh_kwp": r["specific_kwh_kwp"], "roof_area_m2": r["roof_area_m2"],
                            "source": "saved", "saved_at": r.get("saved_at")})
                continue
            footprint = b.footprint_m2
            if not footprint or footprint <= 0:
                # The report matched buildings by address text, and "Griffelvägen
                # 17-23" vs the table's spelling left Nacka with no footprint and so
                # no PV at all (2026-12-01). Measure the building's own outline.
                found = await run_in_threadpool(_sv_lookup_footprint, b.lat, b.lon, "se")
                if found:
                    from math import cos, radians
                    ring = found[0]
                    lat0 = sum(p[1] for p in ring) / len(ring)
                    kx, ky = 111320.0 * cos(radians(lat0)), 110540.0
                    xy = [(lo * kx, la * ky) for lo, la in ring]
                    footprint = abs(sum(xy[i][0] * xy[(i + 1) % len(xy)][1] - xy[(i + 1) % len(xy)][0] * xy[i][1]
                                        for i in range(len(xy)))) / 2
            if not footprint or footprint <= 0:
                out.append({"address": b.address, "error": "no footprint area"})
                continue
            usable = footprint * _PV_ROOF_COVERAGE
            kwp = round(usable * _PV_KWP_PER_M2, 1)
            try:
                resp = await client.get("https://re.jrc.ec.europa.eu/api/v5_2/PVcalc", params={
                    "lat": round(b.lat, 5), "lon": round(b.lon, 5), "peakpower": kwp, "loss": 14,
                    "angle": 35, "aspect": 0, "outputformat": "json", "pvtechchoice": "crystSi"})
                resp.raise_for_status()
                ey = (((resp.json().get("outputs") or {}).get("totals") or {}).get("fixed") or {}).get("E_y")
                if not ey:
                    raise ValueError("no yield in the PVGIS response")
            except Exception as exc:  # noqa: BLE001
                out.append({"address": b.address, "error": f"PVGIS unavailable ({type(exc).__name__})"})
                continue
            annual = round(ey)
            rec = {"lat": b.lat, "lon": b.lon, "address": b.address, "kWp": kwp, "annual_kwh": annual,
                   "specific_kwh_kwp": round(annual / kwp) if kwp else 0, "roof_area_m2": round(usable),
                   "building_info": {"source": "step5-report"},
                   "saved_at": datetime.datetime.utcnow().isoformat() + "Z"}
            new_records.append(rec)
            out.append({"address": b.address, "kWp": kwp, "annual_kwh": annual,
                        "specific_kwh_kwp": rec["specific_kwh_kwp"], "roof_area_m2": rec["roof_area_m2"],
                        "source": "computed", "saved_at": rec["saved_at"]})
    if new_records:
        _save_pvgis_db(records + new_records)
    return {"results": out,
            "assumptions": {"roof_coverage": _PV_ROOF_COVERAGE, "kwp_per_m2": _PV_KWP_PER_M2,
                            "tilt_deg": 35, "azimuth": "south", "system_loss_pct": 14, "tech": "crystalline silicon",
                            "source": "PVGIS v5.2 (EU Joint Research Centre)"}}


# ── PVGIS proxy (avoids browser CORS restriction) ───────────────────────────
@app.get("/api/pvgis")
async def pvgis_proxy(
    lat: float = Query(...),
    lon: float = Query(...),
    peakpower: float = Query(...),
    loss: float = Query(14),
    angle: float = Query(35),
    aspect: float = Query(0),
    pvtechchoice: str = Query("crystSi"),
):
    """Server-side proxy to the PVGIS API (re.jrc.ec.europa.eu).
    Required because browsers are blocked by CORS from calling the API directly.
    """
    import httpx

    pvgis_url = "https://re.jrc.ec.europa.eu/api/v5_2/PVcalc"
    params = {
        "lat": lat,
        "lon": lon,
        "peakpower": peakpower,
        "loss": loss,
        "angle": angle,
        "aspect": aspect,
        "outputformat": "json",
        "pvtechchoice": pvtechchoice,
    }
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.get(pvgis_url, params=params)
        if not r.is_success:
            raise HTTPException(r.status_code, f"PVGIS returned {r.status_code}")
        return r.json()


# ── PV optimiser: size rooftop PV against the building's hourly demand ──────
# Model in backend/pv_optimizer.py. This endpoint gathers its inputs: the
# hourly electricity use from the building's baseline run, the building's own
# property electricity from its energy certificate, and hourly solar output
# from PVGIS.

_PVGIS_HOURLY_CACHE: dict[tuple, list[float]] = {}
# Göteborg median property electricity for apartment buildings, EPC EgiFastighet
# / Atemp over 7,632 certificates (national register): fallback when the
# building's own certificate gives none.
_PROPERTY_EL_FALLBACK_KWH_M2 = 7.0


async def _pvgis_hourly_per_kwp(lat: float, lon: float, angle: float, aspect: float) -> list[float]:
    import httpx
    key = (round(lat, 3), round(lon, 3), round(angle), round(aspect))
    if key not in _PVGIS_HOURLY_CACHE:
        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.get("https://re.jrc.ec.europa.eu/api/v5_3/seriescalc", params={
                "lat": key[0], "lon": key[1], "pvcalculation": 1, "peakpower": 1, "loss": 14,
                "angle": angle, "aspect": aspect, "startyear": 2019, "endyear": 2019, "outputformat": "json"})
            r.raise_for_status()
            hourly = (r.json().get("outputs") or {}).get("hourly") or []
        if len(hourly) != pv_optimizer.HOURS:
            raise ValueError(f"PVGIS returned {len(hourly)} hours")
        # W for a 1 kWp system → kWh per hour
        _PVGIS_HOURLY_CACHE[key] = pv_optimizer.utc_to_local_standard([float(h.get("P") or 0) / 1000 for h in hourly])
    return _PVGIS_HOURLY_CACHE[key]


def _epc_property_electricity(address: Optional[str], kommun: str) -> Optional[dict]:
    """Yearly property electricity (kWh) and Atemp from the newest certificate."""
    if not address:
        return None
    addr = address.split("|")[0].strip()
    con = _epc_con()
    try:
        row = con.execute("""
            SELECT ANY_VALUE(EgiFastighet), ANY_VALUE(EgenAtemp), MAX(Godkand) AS d
            FROM epc WHERE IdKommun = ? AND lower(IdAdr) = lower(?) AND EgiFastighet > 0
            GROUP BY FormularId ORDER BY d DESC LIMIT 1""", [kommun, addr]).fetchone()
    finally:
        con.close()
    return {"kwh": float(row[0]), "atemp": float(row[1]) if row[1] else None} if row else None


class PvOptimizeRequest(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    city_id: str = "gothenburg"
    footprint_m2: float
    include_households: bool = True
    angle: float = 35
    aspect: float = 0            # PVGIS convention: 0 = south
    buy_sek_kwh: float
    sell_sek_kwh: float
    capex_small_sek_kwp: float
    capex_large_sek_kwp: float
    vat_on_capex: bool = True
    discount_rate: float = 0.03
    lifetime_yr: int = 25
    degradation: float = 0.005
    om_pct_capex: float = 0.01


@app.post("/api/pv/optimize")
async def pv_optimize(req: PvOptimizeRequest):
    """Best rooftop PV size for one building: NPV over the panel life for every
    size up to what the roof fits, from hourly self-use against its own demand."""
    run = simdb.latest_done_near(req.lat, req.lon, 25, "baseline")
    if run is None:
        raise HTTPException(409, "This building has no finished baseline simulation yet — run the baseline (Step 3) first; the optimiser needs its hourly electricity use.")
    raw = simdb.get_raw_by_epsm_id(run["batch_id"], run["idf_idx"]).get(run["idf_idx"])
    series = _timeseries_from_raw(raw, "hourly") or {}
    if not series:
        raise HTTPException(409, "The baseline run for this building predates hourly output — re-run the baseline to use the PV optimiser.")

    households = [0.0] * pv_optimizer.HOURS
    if req.include_households:
        for end_use in ("lighting", "equipment"):
            for i, v in enumerate((series.get(end_use) or [])[:pv_optimizer.HOURS]):
                households[i] += v

    kommun = (_se_cities().get(req.city_id) or {}).get("kommun") or "Göteborg"
    try:
        epc_el = await run_in_threadpool(_epc_property_electricity, req.address, kommun)
    except FileNotFoundError:
        epc_el = None
    area = run.get("total_floor_area_m2") or (epc_el or {}).get("atemp")
    if epc_el:
        prop_kwh, prop_source = epc_el["kwh"], "the building's energy certificate"
    elif area:
        prop_kwh, prop_source = _PROPERTY_EL_FALLBACK_KWH_M2 * area, f"Göteborg median {_PROPERTY_EL_FALLBACK_KWH_M2:g} kWh/m² (no figure on this building's certificate)"
    else:
        prop_kwh, prop_source = 0.0, "unknown (no certificate figure and no floor area)"
    demand = [h + prop_kwh / pv_optimizer.HOURS for h in households]

    try:
        pv = await _pvgis_hourly_per_kwp(req.lat, req.lon, req.angle, req.aspect)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"PVGIS (EU solar data) is unavailable right now ({type(exc).__name__}). Try again shortly.")

    max_kwp = round(req.footprint_m2 * _PV_ROOF_COVERAGE * _PV_KWP_PER_M2, 1)
    econ = pv_optimizer.PvEconomics(
        buy_sek_kwh=req.buy_sek_kwh, sell_sek_kwh=req.sell_sek_kwh,
        capex_small_sek_kwp=req.capex_small_sek_kwp, capex_large_sek_kwp=req.capex_large_sek_kwp,
        vat_on_capex=req.vat_on_capex, discount_rate=req.discount_rate, lifetime_yr=req.lifetime_yr,
        degradation=req.degradation, om_pct_capex=req.om_pct_capex)
    points = pv_optimizer.sweep(pv, demand, max_kwp, econ)
    best = max(points, key=lambda p: p.npv_sek) if points else None
    best_prod = [p * best.kwp for p in pv] if best else [0.0] * pv_optimizer.HOURS
    return {
        "max_kwp": max_kwp,
        "min_kwp": pv_optimizer.MIN_KWP,
        "roof_usable_m2": round(req.footprint_m2 * _PV_ROOF_COVERAGE),
        "demand": {"households_kwh": round(sum(households)), "property_kwh": round(prop_kwh),
                   "property_source": prop_source, "total_kwh": round(sum(demand))},
        "specific_yield_kwh_kwp": round(sum(pv)),
        "points": [p.__dict__ for p in points],
        "best": best.__dict__ if best else None,
        "profitable": bool(best and best.npv_sek > 0),
        "monthly": {"demand_kwh": pv_optimizer.monthly(demand), "production_kwh": pv_optimizer.monthly(best_prod),
                    "self_used_kwh": pv_optimizer.monthly([min(p, d) for p, d in zip(best_prod, demand)])},
        "assumptions": {
            "solar": "PVGIS v5.3 hourly series, 2019 (SARAH3), crystalline silicon, 14 % system loss",
            "tilt_deg": req.angle, "azimuth_from_south_deg": req.aspect,
            "roof_coverage": _PV_ROOF_COVERAGE, "kwp_per_m2": _PV_KWP_PER_M2,
            "baseline_batch": run["batch_id"],
        },
    }


# ── Energy simulation (EPSM) ─────────────────────────────────────────────────
# Self-hosted EnergyPlus runner (see docker-compose.epsm.yml, tools/idf/) -
# EPSM_BASE_URL defaults to the port docker-compose.epsm.yml maps its Django
# backend to (8010, since our own FastAPI backend keeps 8000).
EPSM_BASE_URL = os.environ.get("EPSM_BASE_URL", "http://localhost:8010").strip()
EPW_DIR = PROJECT_ROOT / "data" / "epw"

# city_id (tools/uk/cities.py, or "gothenburg" for Sweden) -> EPW filename in
# data/epw/. All 4 London districts share one weather station (Heathrow).
CITY_TO_EPW = {
    # Göteborg City (Säve) rather than Landvetter airport (2026-12-01): Landvetter is
    # 20 km inland and ~150 m higher, colder than where the buildings are; against
    # 150 declared homes it alone moved the median from 1.37x to 1.23x declared
    # heating (tools/se/validate_heating_sample.py).
    "gothenburg": "SWE_VG_Goteborg.City.AP.025120_TMYx.2009-2023.epw",
    # Other Swedish cities (tools/se/se_cities.py): nearest TMYx station, climate.onebuilding.org.
    "malmo": "SWE_SN_Malmo.026350_TMYx.2011-2025.epw",
    "london_kings_cross": "GBR_ENG_London.City.AP.037683_TMYx.2011-2025.epw",
    "london_westminster": "GBR_ENG_London.City.AP.037683_TMYx.2011-2025.epw",
    "london_canary_wharf": "GBR_ENG_London.City.AP.037683_TMYx.2011-2025.epw",
    "london_southwark": "GBR_ENG_London.City.AP.037683_TMYx.2011-2025.epw",
    "rotherham": "GBR_ENG_Doncaster.Sheffield-Hood.AP.034054_TMYx.2011-2025.epw",
    # Belgium (tools/be/cities.py): Uccle (RMI station, inside the Brussels region)
    # for Brussels; also for Gent until a Flemish station file is added.
    "brussels_saint_gilles": "BEL_VLG_Uccle.064470_TMYx.2011-2025.epw",
    "brussels_schaerbeek": "BEL_VLG_Uccle.064470_TMYx.2011-2025.epw",
    "gent_centrum": "BEL_VLG_Uccle.064470_TMYx.2011-2025.epw",
    # Liege (whole municipality): Bierset airport, ~8 km west of the centre.
    "liege": "BEL_WAL_Liege.AP.064780_TMYx.2011-2025.epw",
}


def _floors_of(building_info: dict) -> int:
    floors = building_info.get("floors")
    try:
        if floors:
            return max(1, round(float(floors)))
    except (TypeError, ValueError):
        pass
    height = building_info.get("height")
    if height:
        return max(1, round(float(height) / 3.2))
    return 1


async def _fetch_and_normalize_results(simulation_id: str, building_info: dict) -> dict:
    """Fetch EPSM's raw results and recompute per-m2 figures using our own
    total floor area (floors x footprint_m2), not EPSM's own per-m2 fields.

    EPSM normalizes by the zone's physical Floor surface area alone (i.e.
    the building's footprint) - fine for a single-storey building, but for
    a 20-storey tower modelled as one full-height shoebox zone (see
    tools/idf/generate_idf.py) that understates the real total floor area
    by a factor of ~20, so EPSM's own "heatingDemand"/"totalEnergyUse"
    fields come out roughly floors-times too high per m2. Confirmed by hand
    during Phase 1 testing: a 20-storey Westminster building's EPSM-reported
    heatingDemand was ~948 kWh/m2/yr, correcting to ~47 kWh/m2/yr once
    divided by total floor area instead of footprint alone - a plausible
    result next to that building's real tabula_kwh_m2_yr of 205.5.
    """
    import httpx

    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.get(f"{EPSM_BASE_URL}/api/simulation/{simulation_id}/results/")
        r.raise_for_status()
        raw = r.json()
    row = raw[0] if isinstance(raw, list) and raw else (raw if isinstance(raw, dict) else {})
    result = _normalize_energy(row.get("energy_use") or {}, row.get("totalArea"), building_info,
                               row.get("hourly_timeseries") or row.get("hourlyTimeseries"))
    result["raw"] = row
    return result


def _energy_use_dict_from_list(items: Optional[list]) -> dict:
    """EPSM's /parallel-results/ endpoint reports per-category energy as a
    LIST of {end_use, electricity, district_heating, total} rows, unlike the
    single-simulation /results/ endpoint's {"Heating": {...}, "Cooling": {...}}
    dict shape - this adapts the list shape to the same dict shape so both
    paths can share _normalize_energy()."""
    return {item["end_use"]: item for item in (items or []) if item.get("end_use")}


# Keys inside a stored result that exist only for server-side analysis and must
# never be shipped to the browser. `raw` holds EPSM's complete item, including an
# 8760-hour trace per end use - for a 39-building batch that made a single
# /simulation-batch-status response 53 MB, re-fetched every 4 s by the poller and
# once per package. The frontend uses only the scalar *_kwh_m2_yr fields; the
# hourly data is served, aggregated, by /api/simulation-timeseries instead.
_BULK_RESULT_KEYS = ("raw",)


def _slim_results(results: Optional[dict]) -> Optional[dict]:
    if not isinstance(results, dict):
        return results
    return {k: v for k, v in results.items() if k not in _BULK_RESULT_KEYS}


def _slim_record(record: dict) -> dict:
    """Same trimming for whole simulation records (lookup endpoints)."""
    if not isinstance(record, dict) or "results" not in record:
        return record
    return {**record, "results": _slim_results(record.get("results"))}


def _hourly_sum_kwh(hourly: Optional[dict], suffix: str) -> Optional[float]:
    """Annual kWh of every EPSM hourly series ending in `suffix` (values in J).
    EPSM keys hourly outputs as "<KEY>_<Variable_Name>_J"."""
    series = ((hourly or {}).get("series") or {}) if isinstance(hourly, dict) else {}
    hits = [v for k, v in series.items() if k.endswith(suffix)]
    if not hits:
        return None
    return sum(x for vals in hits for x in vals if x) / 3.6e6


def _normalize_energy(energy_use: dict, footprint_from_epsm: Optional[float], building_info: dict,
                      hourly: Optional[dict] = None) -> dict:
    """Recompute per-m2 figures using our own total floor area (floors x
    footprint_m2), not EPSM's own per-m2 fields - see _fetch_and_normalize_results'
    docstring for why (EPSM normalizes by the single shoebox zone's floor
    surface alone, understating total floor area for multi-storey buildings)."""
    floors = _floors_of(building_info)
    footprint = building_info.get("footprint_m2") or footprint_from_epsm or 1.0
    # Same area the shoebox was built with: the heated area when the record has
    # one (UK - generate_idf scales the footprint to it), else footprint x floors.
    # UK blocks of flats are the exception - they are simulated at gross area
    # because the certified areas leave out the communal stairs and corridors
    # inside the same envelope (see generate_idf). This must track that choice,
    # or every per-m2 and per-home figure is divided by an area the simulation
    # never used.
    # heated_area_m2 is a UK-only field (Swedish records carry none), so its
    # presence is what identifies the UK case here - building_info does not
    # always carry a country.
    heated_area = building_info.get("heated_area_m2")
    if building_info.get("use_cat") == "bostad_flerfamilj":
        heated_area = None
    total_floor_area = float(heated_area or float(footprint) * floors)

    def _kwh(category: str) -> float:
        return float((energy_use.get(category) or {}).get("total") or 0.0)

    heating_kwh = _kwh("Heating")
    cooling_kwh = _kwh("Cooling")
    lighting_kwh = _kwh("Interior Lighting") + _kwh("Exterior Lighting")
    equipment_kwh = _kwh("Interior Equipment") + _kwh("Exterior Equipment")
    # Domestic hot water. EnergyPlus reports the shoebox's stand-alone water
    # heater under "Water Systems" (see tools/idf/generate_idf.py). Older runs
    # predate the water heater and legitimately carry 0 here - they were
    # simulated without any hot-water draw at all, so 0 is their true value,
    # not a missing one.
    dhw_kwh = _kwh("Water Systems")
    pumps_kwh = _kwh("Pumps")

    # Gas-boiler plant (UK homes): EPSM's end-use parser drops the natural-gas
    # column, so "Heating" reads 0. Read the boiler's delivered heat and gas
    # use from the hourly series instead (tools/idf/defaults.GAS_BOILER_OUTPUT_VARIABLES).
    gas_kwh = _hourly_sum_kwh(hourly, "_Boiler_NaturalGas_Energy_J")
    boiler_heat_kwh = _hourly_sum_kwh(hourly, "_Boiler_Heating_Energy_J")
    # UK hot water on gas (separate water heater); its heat lands on "Water Systems"
    # only when it burns district heating, so read it from the hourly series too.
    dhw_gas_kwh = _hourly_sum_kwh(hourly, "_Water_Heater_NaturalGas_Energy_J")
    dhw_heat_kwh = _hourly_sum_kwh(hourly, "_Water_Heater_Heating_Energy_J")
    if dhw_heat_kwh is not None and dhw_kwh == 0.0:
        dhw_kwh = dhw_heat_kwh
    heating_system = "gas_boiler" if gas_kwh is not None else "ideal_loads"
    if boiler_heat_kwh is not None and heating_kwh == 0.0:
        heating_kwh = boiler_heat_kwh
    total_kwh = heating_kwh + cooling_kwh + lighting_kwh + equipment_kwh + dhw_kwh + pumps_kwh

    def _per_m2(kwh: float) -> Optional[float]:
        return round(kwh / total_floor_area, 1) if total_floor_area else None

    return {
        "floors": floors,
        "footprint_m2": round(float(footprint), 1),
        "total_floor_area_m2": round(total_floor_area, 1),
        "heating_kwh": round(heating_kwh, 1),
        "cooling_kwh": round(cooling_kwh, 1),
        "lighting_kwh": round(lighting_kwh, 1),
        "equipment_kwh": round(equipment_kwh, 1),
        "dhw_kwh": round(dhw_kwh, 1),
        "pumps_kwh": round(pumps_kwh, 1),
        # heating_kwh is heat DELIVERED; gas_kwh is fuel burnt by the boiler (None for ideal loads).
        "heating_system": heating_system,
        # gas_kwh = space-heating boiler only (what the metered-gas calibration targets);
        # dhw_gas_kwh = hot water; total_gas_kwh = both.
        "gas_kwh": round(gas_kwh, 1) if gas_kwh is not None else None,
        "dhw_gas_kwh": round(dhw_gas_kwh, 1) if dhw_gas_kwh is not None else None,
        "total_gas_kwh": round((gas_kwh or 0) + (dhw_gas_kwh or 0), 1) if gas_kwh is not None or dhw_gas_kwh is not None else None,
        "gas_kwh_m2_yr": round(gas_kwh / total_floor_area, 1) if gas_kwh is not None and total_floor_area else None,
        "total_kwh": round(total_kwh, 1),
        "heating_kwh_m2_yr": _per_m2(heating_kwh),
        "cooling_kwh_m2_yr": _per_m2(cooling_kwh),
        "lighting_kwh_m2_yr": _per_m2(lighting_kwh),
        "equipment_kwh_m2_yr": _per_m2(equipment_kwh),
        "dhw_kwh_m2_yr": _per_m2(dhw_kwh),
        "total_kwh_m2_yr": _per_m2(total_kwh),
        # Travels with the numbers on purpose: a result that leaves the backend
        # without its caveat gets quoted without it (null when the model fits).
        "model_scope": _model_scope(building_info),
        # Set when the outline's height could not hold the declared storeys and
        # the model was run at floors x 3.2 m instead (see _with_height_fix).
        "height_corrected": ({"from_m": building_info["height_corrected_from_m"],
                              "to_m": round(float(building_info.get("height") or 0), 1),
                              "floors": floors}
                             if building_info.get("height_corrected_from_m") else None),
        # UK: homes inside the footprint (OS Open UPRN address count, see
        # tools/uk/anchor_epc_uprn.py) - OSM often draws a semi pair or a terrace
        # row as one polygon, so per-home figures are what compare to one meter.
        **_per_dwelling(building_info, heating_kwh, dhw_kwh, total_kwh, gas_kwh),
    }


def _heating_system_for(building: dict, country: str, requested: Optional[str]) -> str:
    """UK homes heated by mains gas (91% of Rotherham's certificates, and the
    default when a home has no certificate) are simulated with a real gas boiler
    so EPSM returns gas use; everything else keeps ideal loads."""
    if requested in ("ideal", "gas_boiler"):
        return requested
    if (country or "").lower() == "gb" and building.get("use_cat") in ("bostad_enfamilj", "bostad_flerfamilj") \
            and (building.get("main_fuel") in (None, "mains gas")):
        return "gas_boiler"
    return "ideal"


def _envelope_overrides(building: dict, country: str, req) -> dict:
    """U-value overrides for the shoebox. UK refurbishment tiers are whole-building
    TABULA targets; a building whose EPC fabric is already better (e.g. walls at
    0.28 against a 0.6 tier) keeps its own value, so a "refurbishment" can never
    make a building worse. Swedish overrides are explicit material choices and
    pass through unchanged (Step 4 warns when one is worse than the baseline)."""
    out = {
        "u_wall_override": req.u_wall_override, "u_roof_override": req.u_roof_override,
        "u_win_override": req.u_win_override, "u_floor_override": req.u_floor_override,
    }
    if (country or "").lower() not in ("gb", "be"):
        return out
    # A component the package REPLACES (new windows; a wall or roof rebuilt from
    # scratch in Step 4's "replace" mode) gets exactly the U that was designed,
    # even if it is worse than today's - that is a real, if poor, choice and the
    # UI flags it. Only ADDED insulation and the TABULA tiers are clamped, because
    # adding material can never make a component worse.
    replaced = {c.lower() for c in (getattr(req, "replace_components", None) or [])}
    for key, comp, fields in (("u_wall_override", "wall", ("u_wall_recorded", "u_wall_epc", "tabula_u_wall")),
                              ("u_roof_override", "roof", ("u_roof_recorded", "u_roof_epc", "tabula_u_roof")),
                              ("u_win_override", "window", ("u_win_recorded", "u_win_epc", "tabula_u_win")),
                              ("u_floor_override", "floor", ("u_floor_recorded", "u_floor_epc", "tabula_u_floor"))):
        if comp in replaced:
            continue
        current = next((building.get(f) for f in fields if building.get(f) is not None), None)
        if out[key] is not None and current is not None:
            out[key] = min(out[key], float(current))
    return out


def _with_height_fix(building: dict, country: str) -> dict:
    """Sweden: floors come from the energy declaration, height from the building
    outline, and the two sometimes describe different buildings (an outline
    linked to the wrong EPC, or a low wing of a tall block). Eight storeys in a
    10.5 m box leaves the model with about half its real wall area, so the
    heating comes out far too low. When the storeys don't fit (< 2.5 m each),
    simulate at floors x 3.2 m and record the correction so the UI can say so."""
    if (country or "").lower() != "se":
        return building
    from tools.idf.defaults import FLOOR_HEIGHT_M
    try:
        floors = int(round(float(building.get("floors") or 0)))
        height = float(building.get("height") or 0)
        atemp = float(building.get("area") or 0)
        footprint = float(building.get("footprint_m2") or 0)
    except (TypeError, ValueError):
        return building
    b = building
    # Houses (2026-12-01): the attic is unheated in every pitched-roof house, not
    # only terraced ones (validation: detached houses came out 1.8x declared).
    house = building.get("use_cat") == "bostad_enfamilj"
    # The user can say the attic is heated (Step 3 inputs panel): then the walls
    # run to the measured height, as for any other building.
    terraced = (bool(building.get("terraced")) or house) and building.get("attic") != "heated"

    # (2026-12-01, user) No floor count on the certificate: take it from the
    # certificate's heated area - Atemp is measured inside the outer walls, about
    # ATEMP_PER_OUTLINE of the outline per floor (0.78-0.81 for the Järnbrott
    # blocks) - instead of height / 3.2 m, which turns a pitched roof's ridge into
    # an extra storey (Radiomastgatan 48: 9.7 m → 3 floors, certificate 162 m² → 2).
    ATEMP_PER_OUTLINE = 0.9
    if floors <= 0 and atemp > 0 and footprint > 0:
        fl = max(1, round(atemp / (ATEMP_PER_OUTLINE * footprint)))
        if height <= 0 or fl <= height / 2.3:          # must still fit the measured height
            floors = fl
            b = {**b, "floors": fl, "floors_source": "certificate_heated_area"}
    # Terraced house without either: the height runs to the ridge of a pitched
    # roof over an unheated attic, so one storey less than height / 3.2 m.
    if floors <= 0 and terraced and height >= 2 * FLOOR_HEIGHT_M + 1.0:
        floors = max(1, round(height / FLOOR_HEIGHT_M) - 1)
        b = {**b, "floors": floors, "floors_source": "terraced_height_minus_attic"}

    # House with a heated basement (the declaration lists a basement floor and the
    # heated area holds more than the floors above ground): the basement counts in
    # the heated floor area, but its walls are below ground - so the walls stay
    # those of the storeys above ground. E.g. a 1-storey house with 255 m² Atemp on
    # a 171 m² outline.
    if house and floors >= 1 and atemp > 0 and footprint > 0 and (b.get("basement_floors") or 0) >= 1 \
            and atemp >= 1.25 * ATEMP_PER_OUTLINE * footprint * floors:
        return {**b, "floors": floors + 1, "height": floors * FLOOR_HEIGHT_M, "heated_basement": True,
                "height_corrected_from_m": round(height, 1), "height_corrected_reason": "heated_basement_unheated_attic"}

    # Houses: the attic is unheated - the heated box (and its walls) ends at the
    # eaves, floors x 3.2 m; the roof's U-value acts as the top-floor ceiling.
    if terraced and floors >= 1 and height > floors * FLOOR_HEIGHT_M + 0.5:
        return {**b, "height": floors * FLOOR_HEIGHT_M, "height_corrected_from_m": round(height, 1),
                "height_corrected_reason": "house_unheated_attic"}

    if floors < 2 or height <= 0 or height / floors >= 2.5:
        return b
    return {**b, "height": floors * FLOOR_HEIGHT_M, "height_corrected_from_m": round(height, 1)}


def _with_extension(building: dict, req: Any) -> tuple[dict, dict]:
    """Apply a vertical extension: the building record grows by the added
    storeys (height, floors, and the UK heated area pro rata), so both the IDF
    and the per-m2 normalisation see the taller building; returns it with the
    generator kwargs for the new storey's own walls/windows."""
    n = int(getattr(req, "extension_storeys", 0) or 0)
    if n <= 0:
        return building, {}
    from tools.idf.defaults import FLOOR_HEIGHT_M
    floors = _floors_of(building)
    added_h = n * FLOOR_HEIGHT_M
    b = {**building, "height": float(building.get("height") or floors * FLOOR_HEIGHT_M) + added_h,
         "floors": floors + n, "extension_storeys": n}
    if building.get("heated_area_m2"):
        b["heated_area_m2"] = float(building["heated_area_m2"]) * (floors + n) / floors
    return b, {"extension_height_m": added_h, "u_ext_wall": getattr(req, "u_ext_wall", None),
               "u_ext_win": getattr(req, "u_ext_win", None)}


def _per_dwelling(building_info: dict, heating_kwh: float, dhw_kwh: float, total_kwh: float,
                  gas_kwh: Optional[float] = None) -> dict:
    n = building_info.get("dwellings_est")
    if not n:
        return {}
    return {
        "dwellings": int(n),
        "heating_kwh_per_dwelling": round(heating_kwh / n, 1),
        "dhw_kwh_per_dwelling": round(dhw_kwh / n, 1),
        "total_kwh_per_dwelling": round(total_kwh / n, 1),
        "gas_kwh_per_dwelling": round(gas_kwh / n, 1) if gas_kwh is not None else None,
    }


class SimulationSubmitRequest(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    country: str  # "se" | "gb"
    # Optional for "gb" - auto-resolved from lat/lon (nearest built UK
    # district) when omitted, same as /api/uk/building. Sweden has only one
    # city_id ("gothenburg") so callers always send it explicitly.
    city_id: Optional[str] = None
    # Optional: the classic 3D viewer (viewer/js/energy_sim.js) already has
    # the full building dict (incl. real polygon coordinates) in memory and
    # sends it directly. The React wizard's /api/building response never
    # includes the raw polygon (kept server-side, see _ring_perimeter_m), so
    # its callers omit this and rely on server-side resolution below instead.
    building: Optional[dict[str, Any]] = None
    wwr_override: Optional[float] = None
    u_wall_override: Optional[float] = None
    u_roof_override: Optional[float] = None
    u_win_override: Optional[float] = None
    u_floor_override: Optional[float] = None
    # Components this package REPLACES rather than insulates ("wall", "roof",
    # "floor", "window") - exempt from the UK/BE never-worse clamp.
    replace_components: Optional[list[str]] = None
    # Vertical extension; see SimulationBatchSubmitRequest.
    extension_storeys: int = 0
    u_ext_wall: Optional[float] = None
    u_ext_win: Optional[float] = None
    # Per-facade glazing ratio; see BatchBuildingSpec.wwr_by_orientation.
    wwr_by_orientation: Optional[dict[str, float]] = None
    # Distinguishes multiple simulations at the SAME building location (the
    # renovation-package calculator runs baseline + N packages per building).
    # Defaults to "baseline" so existing callers (viewer/js/energy_sim.js,
    # which never sends this) keep today's exact 1-simulation-per-location
    # behavior unchanged.
    package_id: str = "baseline"
    package_label: Optional[str] = None
    # "ideal" | "gas_boiler"; None = gas boiler for gas-heated UK homes, ideal loads otherwise.
    heating_system: Optional[str] = None


class BatchBuildingSpec(BaseModel):
    lat: float
    lon: float
    address: Optional[str] = None
    building: Optional[dict[str, Any]] = None
    # Glazing ratio measured per facade (keys "north"/"east"/"south"/"west",
    # fractions). Per building, because it comes from that building's own facade
    # photos. Directions not supplied keep the shared/default ratio.
    wwr_by_orientation: Optional[dict[str, float]] = None
    # U-values (W/m²K) the user recorded for past renovations in Step 2, keys
    # "wall" / "roof" / "win" / "floor". They describe the building as it is
    # today, so they replace the as-built values for the baseline AND for every
    # package that leaves that part alone. See _with_recorded_u.
    recorded_u: Optional[dict[str, float]] = None
    # Cells the user changed in the Step 2 table (table field names, e.g.
    # floors / height_m / u_wall). See _with_user_edits.
    edits: Optional[dict[str, Any]] = None


# Step 2 table fields that change the energy model, → the building-record key
# the IDF generator reads. Year, energy, EPC class and TABULA period are shown in
# the table but are not model inputs (the U-values carry the era's effect).
_EDITABLE_MODEL_FIELDS = {
    "floors": "floors", "height_m": "height", "building_use": "use_cat",
    "u_wall": "u_wall_recorded", "u_window": "u_win_recorded", "u_roof": "u_roof_recorded",
    # Step 3 "model inputs" panel (2026-12-01): every other input a user may know better.
    "u_floor": "u_floor_recorded", "atemp": "area", "dhw_kwh_m2": "dhw_kwh_m2_epc",
    "ventilation": "vent_declared",     # "FTX" | "FT" | "F" | "S"
    "shared_walls": "shared_walls",     # "on" | "off" (off: every wall is an outside wall)
    "attic": "attic",                   # "heated" | "unheated" (houses: walls to the ridge or the eaves)
}
_EDIT_CHOICES = {"vent_declared": {"FTX", "FT", "F", "S"}, "shared_walls": {"on", "off"}, "attic": {"heated", "unheated"}}


def _with_user_edits(building: dict, edits: Optional[dict[str, Any]]) -> dict:
    """Apply what the user corrected in the Step 2 table. Edited U-values count
    as today's fabric (a recorded renovation, applied after this, still wins).
    A new footprint scales the real outline evenly about its centre, so walls,
    roof and floor area all follow and the per-m² figures use the same area."""
    if not edits:
        return building
    b = dict(building)
    applied: dict[str, Any] = {}
    for field, key in _EDITABLE_MODEL_FIELDS.items():
        v = edits.get(field)
        if v is None or v == "":
            continue
        try:
            if key == "use_cat":
                b[key] = str(v)
            elif key in _EDIT_CHOICES:
                if str(v) not in _EDIT_CHOICES[key]:
                    continue
                b[key] = str(v)
                if key == "vent_declared":
                    b["vent_source"] = "your edit"
                elif key == "shared_walls" and v == "off":
                    b.pop("party_wall_midpoints", None)
            elif key == "floors":
                b[key] = max(1, int(round(float(v))))
            else:
                fv = float(v)
                if fv <= 0:
                    continue
                b[key] = fv
        except (TypeError, ValueError):
            continue
        applied[field] = b[key]
    fp_new = edits.get("footprint_m2")
    try:
        fp_new = float(fp_new) if fp_new not in (None, "") else None
    except (TypeError, ValueError):
        fp_new = None
    fp_old = b.get("footprint_m2")
    if fp_new and fp_new > 0 and fp_old and b.get("coordinates"):
        s = math.sqrt(fp_new / float(fp_old))
        ring = b["coordinates"][0]
        cx = sum(p[0] for p in ring) / len(ring)
        cy = sum(p[1] for p in ring) / len(ring)
        b["coordinates"] = [[[cx + (p[0] - cx) * s, cy + (p[1] - cy) * s, *p[2:]] for p in ring], *b["coordinates"][1:]]
        b["footprint_m2"] = fp_new
        applied["footprint_m2"] = fp_new
    if applied:
        b["user_edits_applied"] = applied
    return b


def _with_user_edits_then_fix(building: dict, edits: Optional[dict[str, Any]], country: str, city_id: Optional[str]) -> dict:
    b = _with_user_edits(_with_epc_details(_with_epc_dhw(building, country, city_id), country, city_id), edits)
    # The height fix guesses which of floors/height is wrong when they disagree;
    # if the user set either one, that IS the answer, so don't override it.
    if edits and any(edits.get(k) not in (None, "") for k in ("floors", "height_m")):
        return b
    return _with_height_fix(b, country)


def _with_recorded_u(building: dict, recorded: Optional[dict[str, float]]) -> dict:
    if not recorded:
        return building
    extra = {f"u_{part}_recorded": float(u) for part, u in recorded.items()
             if part in ("wall", "roof", "win", "floor") and u is not None and 0 < float(u) < 10}
    return {**building, **extra} if extra else building


# ── Fast RC energy model (backend/rc_engine.py, epsm_rc 5R1C) ───────────────
# Same building inputs as the EnergyPlus shoebox; ~0.2 s per building, so it
# can screen whole selections — and whole cities (tools/rc/screen_city.py).
# Calibrated against the current EnergyPlus model: median RC/E+ 1.01 over 63
# Gothenburg buildings of all types, 97 % within ±15 %.

_RC_DIR = PROJECT_ROOT / "data" / "rc"
_RC_CITY_CACHE: dict[str, tuple[float, dict]] = {}   # city → (file mtime, parsed result)
_RC_PROCS: dict[str, "subprocess.Popen"] = {}


RC_REUSE_CITY_SCREENING = False


def _rc_city_result(city_id: str) -> Optional[dict]:
    path = _RC_DIR / f"city_{city_id}.json"
    if not path.exists():
        return None
    mtime = path.stat().st_mtime
    hit = _RC_CITY_CACHE.get(city_id)
    if not hit or hit[0] != mtime:
        _RC_CITY_CACHE[city_id] = (mtime, json.loads(path.read_text(encoding="utf-8")))
    return _RC_CITY_CACHE[city_id][1]


def _resolve_sim_building(country: str, city_id: Optional[str], lat: float, lon: float, building: Optional[dict]) -> dict:
    """The building record a simulation of (lat, lon) uses — same lookup as
    /api/simulation-batch-submit (nearest real outline within 150 m)."""
    if building and building.get("coordinates"):
        return building
    source = _get_uk_buildings_list(city_id, _district_cc(country)) if _district_cc(country) else _se_buildings(city_id)
    def _dist(cand: dict) -> float:
        c_lat, c_lon = _polygon_centroid(cand.get("coordinates") or [])
        return _haversine_m(lat, lon, c_lat, c_lon)
    candidates = [c for c in source if _dist(c) <= 150]
    if not candidates:
        raise HTTPException(404, f"No building with real geometry found near ({lat}, {lon})")
    return min(candidates, key=_dist)


class RcSimulateRequest(BaseModel):
    country: str = "se"
    city_id: Optional[str] = None
    buildings: list[BatchBuildingSpec]
    u_wall_override: Optional[float] = None
    u_roof_override: Optional[float] = None
    u_win_override: Optional[float] = None
    u_floor_override: Optional[float] = None
    hourly: bool = False
    # An actual calendar year from SMHI observations (backend/weather_years.py)
    # instead of the typical year; Swedish cities only. Compiled on first use (~20 s).
    weather_year: Optional[int] = None


def _se_city_point(city_id: str) -> tuple[float, float, str]:
    c = _se_cities().get(city_id) or {}
    if c.get("bbox4326"):
        lo, la, LO, LA = c["bbox4326"]
        return (la + LA) / 2, (lo + LO) / 2, c.get("name") or city_id
    if city_id == "gothenburg":
        return 57.7089, 11.9746, "Gothenburg"
    raise HTTPException(400, f"No location known for city '{city_id}'")


@app.post("/api/rc/simulate")
async def rc_simulate(req: RcSimulateRequest):
    """Fast hourly heating for a set of buildings (as-is, or with a package's
    U-values). Unchanged buildings come straight from the city screening when
    one exists; edited, renovated or package runs are computed here."""
    from backend import rc_engine
    if len(req.buildings) > 2000:
        raise HTTPException(413, "At most 2000 buildings per request — screen a whole city with /api/rc/city instead.")
    country = (req.country or "se").lower()
    city_id = req.city_id or ("gothenburg" if country == "se" else None)
    if _district_cc(country) and not req.city_id and req.buildings:
        city_id = _resolve_uk_city_id(req.buildings[0].lat, req.buildings[0].lon, _district_cc(country))
    _se_cities()
    epw_name = CITY_TO_EPW.get(city_id or "")
    if not epw_name:
        raise HTTPException(400, f"No weather file mapped for city_id '{city_id}'")
    epw = str(EPW_DIR / epw_name)
    if req.weather_year:
        if country != "se":
            raise HTTPException(400, "Actual weather years come from SMHI and are only available for Swedish cities.")
        from backend import weather_years
        lat0, lon0, cname = _se_city_point(city_id)
        try:
            epw = str(await run_in_threadpool(weather_years.compile_year, city_id, int(req.weather_year), lat0, lon0, cname))
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(502, f"Could not build the {req.weather_year} weather file from SMHI data: {exc}")
        epw_name = Path(epw).name
    overrides = {k: v for k, v in {"u_wall_override": req.u_wall_override, "u_roof_override": req.u_roof_override,
                                    "u_win_override": req.u_win_override, "u_floor_override": req.u_floor_override}.items() if v is not None}
    # Reusing the city screening is off while we work building by building: the
    # saved Gothenburg screening predates the EPSM archetypes for 2006+ buildings
    # (2026-11-14), so its numbers are stale. Each building is computed fresh
    # (~0.2 s). Turn back on after the city is re-screened.
    city = (_rc_city_result(city_id) if (RC_REUSE_CITY_SCREENING and country == "se" and not overrides
                                         and not req.hourly and not req.weather_year) else None)
    city_rows = city["rows"] if city else []

    def run_one(b: BatchBuildingSpec) -> dict:
        plain = not b.edits and not b.recorded_u and not b.wwr_by_orientation
        if plain and city_rows:
            near = min(city_rows, key=lambda r: abs(r["lat"] - b.lat) + abs(r["lon"] - b.lon))
            if _haversine_m(near["lat"], near["lon"], b.lat, b.lon) <= 15:
                return {"address": b.address, "lat": b.lat, "lon": b.lon, "source": "city screening",
                        "floor_area_m2": near["area_m2"], "heating_kwh_m2_yr": near["heat_kwh_m2"],
                        "heating_kwh": near["heat_kwh"], "peak_heating_kw": near["peak_kw"], "peak_heating_w_m2": near["peak_w_m2"]}
        building = _resolve_sim_building(country, city_id, b.lat, b.lon, b.building)
        building = _with_recorded_u(_with_user_edits_then_fix(building, b.edits, country, city_id), b.recorded_u)
        ov = dict(overrides)
        if b.wwr_by_orientation:
            ov["wwr_by_orientation"] = b.wwr_by_orientation
        r = rc_engine.simulate(building, country, epw, ov, hourly=req.hourly)
        r.pop("inputs", None)
        r.pop("hourly", None)        # numpy arrays; the hourly_* lists carry what this endpoint returns
        return {"address": b.address, "lat": b.lat, "lon": b.lon, "source": "computed", **r}

    def run_all() -> list[dict]:
        out = []
        for b in req.buildings:
            try:
                out.append(run_one(b))
            except HTTPException as exc:
                out.append({"address": b.address, "lat": b.lat, "lon": b.lon, "error": exc.detail})
            except Exception as exc:  # noqa: BLE001
                out.append({"address": b.address, "lat": b.lat, "lon": b.lon, "error": f"{type(exc).__name__}: {exc}"})
        return out

    results = await run_in_threadpool(run_all)
    return {"engine": "epsm_rc 5R1C (fast hourly model)", "weather": epw_name, "results": results,
            "calibration": "Median 1.01 × EnergyPlus over 63 Gothenburg buildings of all types; 97 % within ±15 %."}


@app.get("/api/weather/years/{city_id}")
async def weather_year_list(city_id: str):
    """Actual weather years that can be used for a Swedish city (SMHI, smhi2epw)."""
    from backend import weather_years
    ready = weather_years.available(city_id)
    return {"city_id": city_id, "first_year": weather_years.FIRST_YEAR, "last_year": weather_years.last_complete_year(),
            "ready": [{"year": y, **(weather_years.summary(city_id, y) or {})} for y in ready],
            "suggested": weather_years.notable_years(),
            "typical": CITY_TO_EPW.get(city_id)}


@app.get("/api/rc/city/{city_id}")
async def rc_city(city_id: str):
    """City screening status and summary (no per-building rows)."""
    status_path = _RC_DIR / f"city_{city_id}.status.json"
    status = json.loads(status_path.read_text(encoding="utf-8")) if status_path.exists() else None
    proc = _RC_PROCS.get(city_id)
    if status and status.get("state") == "running" and proc is not None and proc.poll() is not None:
        status["state"] = "failed"     # the run died without writing "done"
    res = _rc_city_result(city_id)
    summary = None
    if res:
        summary = {k: v for k, v in res.items() if k != "rows"}
        # Percentiles 0..100 of heating per m² across the city — lets the UI say
        # where a building ranks without shipping 58,000 rows.
        vals = sorted(r["heat_kwh_m2"] for r in res["rows"] if r.get("heat_kwh_m2") is not None)
        if vals:
            summary["heat_kwh_m2_percentiles"] = [round(vals[min(len(vals) - 1, int(p / 100 * (len(vals) - 1)))], 1) for p in range(101)]
    return {"city_id": city_id, "status": status, "result": summary}


@app.get("/api/rc/city/{city_id}/buildings")
async def rc_city_buildings(city_id: str, sort: str = Query("heat_kwh_m2"), limit: int = Query(200, le=100000)):
    """Per-building screening results, highest first (for lists, maps, CSV)."""
    res = _rc_city_result(city_id)
    if not res:
        raise HTTPException(404, "No screening for this city yet.")
    key = sort if sort in ("heat_kwh_m2", "heat_kwh", "peak_kw", "peak_w_m2", "area_m2") else "heat_kwh_m2"
    rows = sorted(res["rows"], key=lambda r: -(r.get(key) or 0))[:limit]
    return {"city_id": city_id, "total": len(res["rows"]), "rows": rows}


@app.post("/api/rc/city/{city_id}/run")
async def rc_city_run(city_id: str):
    """Start (or report) a whole-city screening run in the background."""
    import subprocess
    proc = _RC_PROCS.get(city_id)
    if proc is not None and proc.poll() is None:
        return {"started": False, "reason": "already running"}
    _se_cities()
    if city_id not in CITY_TO_EPW:
        raise HTTPException(400, f"Unknown or unbuilt city '{city_id}'")
    _RC_DIR.mkdir(parents=True, exist_ok=True)
    log = open(_RC_DIR / f"city_{city_id}.log", "w", encoding="utf-8")
    _RC_PROCS[city_id] = subprocess.Popen(
        [sys.executable, str(PROJECT_ROOT / "tools" / "rc" / "screen_city.py"), "--city", city_id],
        cwd=str(PROJECT_ROOT), stdout=log, stderr=subprocess.STDOUT)
    return {"started": True}


class SimulationBatchSubmitRequest(BaseModel):
    country: str  # "se" | "gb"
    city_id: Optional[str] = None  # gb: auto-resolved from the first building if omitted
    buildings: list[BatchBuildingSpec]
    wwr_override: Optional[float] = None
    u_wall_override: Optional[float] = None
    u_roof_override: Optional[float] = None
    u_win_override: Optional[float] = None
    u_floor_override: Optional[float] = None
    replace_components: Optional[list[str]] = None   # see SimulationSubmitRequest
    # Vertical extension: storeys added on top, and the U of the new storey's
    # walls/windows (its roof arrives as u_roof_override). See _with_extension.
    extension_storeys: int = 0
    u_ext_wall: Optional[float] = None
    u_ext_win: Optional[float] = None
    package_id: str = "baseline"
    package_label: Optional[str] = None
    # "ideal" | "gas_boiler"; None = gas boiler for gas-heated UK homes, ideal loads otherwise.
    heating_system: Optional[str] = None


# ── Simulation engine ───────────────────────────────────────────────────────
# Swedish buildings run on EPSM's RC model (backend/rc_engine.py, epsm_rc 5R1C,
# calibrated against our EnergyPlus shoebox: median 1.01×) - ~0.3 s per building
# in-process, instead of ~5 s each through the EPSM 0.3.0 service (a fresh
# EnergyPlus container per building, which Docker Desktop starts one at a time).
# Results are stored completed at submit, in the same shape EnergyPlus results
# use (incl. an 8760-hour trace under the same series names), so the status /
# results / timeseries / peaks endpoints and the UI work unchanged.
# SIM_ENGINE=epsm sends Swedish buildings to EnergyPlus again. UK and Belgium
# always use EnergyPlus: their gas-boiler plant and metered-gas calibration need it.
SIM_ENGINE = os.environ.get("SIM_ENGINE", "rc").strip().lower()
_RC_ID_PREFIX = "rc-"
_RC_SERIES_KEYS = {
    "heating": "RC_Zone_Ideal_Loads_Supply_Air_Total_Heating_Energy_J",
    "cooling": "RC_Zone_Ideal_Loads_Supply_Air_Total_Cooling_Energy_J",
    "lighting": "RC_Zone_Lights_Electricity_Energy_J",
    "equipment": "RC_Zone_Electric_Equipment_Electricity_Energy_J",
    "dhw": "RC_Water_Heater_Heating_Energy_J",
}


_CENTROIDS: dict[int, tuple[list, list]] = {}


def _centroids_of(source: list) -> list:
    """Centroid of every outline in a building list, computed once per list."""
    hit = _CENTROIDS.get(id(source))
    if hit is None or hit[0] is not source:
        hit = (source, [_polygon_centroid(b.get("coordinates") or []) for b in source])
        _CENTROIDS[id(source)] = hit
    return hit[1]


def _use_rc(country: Optional[str]) -> bool:
    return SIM_ENGINE == "rc" and (country or "").lower() == "se"


def _rc_overrides(wwr_override: Optional[float], wwr_by_orientation: Optional[dict],
                  envelope: dict, ext_kwargs: dict) -> dict[str, Any]:
    """The overrides rc_engine.simulate takes for one building."""
    ov: dict[str, Any] = {k: v for k, v in envelope.items() if v is not None}
    if wwr_override:
        ov["wwr_override"] = wwr_override
    if wwr_by_orientation:
        ov["wwr_by_orientation"] = wwr_by_orientation
    ov.update({k: v for k, v in (ext_kwargs or {}).items() if v is not None})
    return ov


# RC runs in worker processes (2026-11-27). The model is pure Python (~0.4 s a
# building, all CPU), so threads take turns on one core: a 14-building package
# took ~9 s and every extra package running alongside slowed all of them. A
# process pool spreads the buildings over the cores. RC_WORKERS=1 turns it off.
_RC_POOL: Any = None
_RC_POOL_LOCK = threading.Lock()


def _rc_pool():
    global _RC_POOL
    with _RC_POOL_LOCK:
        if _RC_POOL is None:
            from concurrent.futures import ProcessPoolExecutor
            n = int(os.environ.get("RC_WORKERS", "0") or 0) or max(1, min(6, (os.cpu_count() or 2) - 2))
            _RC_POOL = ProcessPoolExecutor(max_workers=n) if n > 1 else False
        return _RC_POOL or None


def _rc_simulate_many(jobs: list[tuple[dict, str, str, dict]]) -> list[Any]:
    """rc_engine.simulate for each (building, country, epw, overrides), in parallel
    where the pool works. Each item is the result dict or the exception it raised."""
    from backend import rc_engine
    global _RC_POOL

    def local(job):
        try:
            return rc_engine.simulate(job[0], job[1], job[2], job[3], hourly=True)
        except Exception as exc:  # noqa: BLE001 — reported per building
            return exc

    pool = _rc_pool() if len(jobs) > 1 else None
    if pool is None:
        return [local(j) for j in jobs]
    try:
        futures = [pool.submit(rc_engine.simulate, b, c, e, ov, True) for b, c, e, ov in jobs]
    except Exception as exc:  # noqa: BLE001 — broken/shut-down pool: run here instead
        logger.warning("RC process pool unavailable (%s) — running in-process", exc)
        with _RC_POOL_LOCK:
            _RC_POOL = False
        return [local(j) for j in jobs]
    out: list[Any] = []
    for job, fut in zip(jobs, futures):
        try:
            out.append(fut.result())
        except Exception as exc:  # noqa: BLE001
            from concurrent.futures.process import BrokenProcessPool
            if isinstance(exc, BrokenProcessPool):
                with _RC_POOL_LOCK:
                    _RC_POOL = False
                out.append(local(job))
            else:
                out.append(exc)
    return out


# ── New development: buildings that only exist as a drawn outline ────────────
class NewDevBuilding(BaseModel):
    id: str
    ring: list[list[float]]                  # [[lon, lat], ...] outline, any winding
    floors: int
    floor_height_m: float = 3.0
    use_cat: str = "bostad_flerfamilj"
    atemp_m2: Optional[float] = None         # heated floor area; default footprint x floors
    # Glazed share per facade direction (north/east/south/west, fractions) from
    # the building's own design model (e.g. a Rhino file's windows, 2026-12-02).
    # Directions it names override the design option's single glazing share.
    wwr_by_orientation: Optional[dict[str, float]] = None


class NewDevVariant(BaseModel):
    id: str
    u_wall: float
    u_roof: float
    u_floor: float
    u_win: float
    wwr: float
    infiltration_ach: float
    ventilation_ach: float
    heat_recovery: float


class NewDevRequest(BaseModel):
    buildings: list[NewDevBuilding]
    variants: list[NewDevVariant]
    city_id: Optional[str] = None


# Category-typical use for the energy performance number, Boverket BFS 2026:9
# (in force 1 Oct 2026) bilaga 1 tabell 2-4: average internal load (W/m² Atemp),
# hot-water need (kWh/m²·yr) and annual mean outdoor-air flow (l/s per m² Atemp).
_BFS2026_CATEGORY_USE = {
    "bostad_flerfamilj": {"internal_load_w_m2": 3.7, "dhw_kwh_m2": 25.0, "outdoor_air_l_s_m2": 0.35},   # tabell 3
    "bostad_enfamilj": {"internal_load_w_m2": 3.7, "dhw_kwh_m2": 20.0, "outdoor_air_l_s_m2": 0.35},     # tabell 2
    "verksamhet": {"internal_load_w_m2": 4.6, "dhw_kwh_m2": 4.0, "outdoor_air_l_s_m2": 0.43},          # tabell 4 kontor
}


_NEWDEV_BBOX_INDEX: dict[str, list[tuple[float, float, float, float, int]]] = {}


@app.get("/api/newdev/existing")
def newdev_existing(
    north: float = Query(...), south: float = Query(...), east: float = Query(...), west: float = Query(...),
    city_id: Optional[str] = Query(None),
):
    """Existing buildings inside a map view, with their outlines - for New
    Development Step 1, where the user picks buildings to demolish and replace
    (2026-12-02). Kept lean: outline + what the report needs about each one."""
    city = city_id or _se_city_at((north + south) / 2, (east + west) / 2)
    rows = _se_buildings(city)
    idx = _NEWDEV_BBOX_INDEX.get(city)
    if idx is None:                       # outline bounding boxes, built once per city
        idx = []
        for i, b in enumerate(rows):
            ring = _sv_outer_ring(b.get("coordinates") or [])
            if ring:
                xs, ys = [p[0] for p in ring], [p[1] for p in ring]
                idx.append((min(xs), min(ys), max(xs), max(ys), i))
        _NEWDEV_BBOX_INDEX[city] = idx
    hits = [i for (x0, y0, x1, y1, i) in idx if x1 >= west and x0 <= east and y1 >= south and y0 <= north]
    if len(hits) > 2500:
        return {"city_id": city, "too_many": True, "count": len(hits), "buildings": []}
    out = []
    for i in hits:
        b = rows[i]
        ring = _sv_outer_ring(b.get("coordinates") or [])
        lat_c = sum(p[1] for p in ring) / len(ring)
        lon_c = sum(p[0] for p in ring) / len(ring)
        out.append({
            "key": f"{lat_c:.6f},{lon_c:.6f}", "address": b.get("address"), "ring": [[round(x, 7), round(y, 7)] for x, y in ring],
            "use_cat": b.get("use_cat"), "year": b.get("year"), "floors": b.get("floors"), "height_m": b.get("height"),
            "footprint_m2": b.get("footprint_m2"), "atemp_m2": b.get("area"), "energy_kwh_m2": b.get("energy"),
            "eclass": b.get("eclass"),
        })
    return {"city_id": city, "too_many": False, "count": len(out), "buildings": out}


@app.get("/api/newdev/context")
def newdev_context(
    north: float = Query(...), south: float = Query(...), east: float = Query(...), west: float = Query(...),
    city_id: Optional[str] = Query(None),
):
    """The surroundings of a new development for its 3D model (Framtiden Step 2,
    2026-12-02): existing buildings (outline + height) and trees from the DTCC
    LiDAR vegetation layer (Gothenburg; the full file is ~50 MB, so it is cut to
    the site here rather than sent to the browser)."""
    from backend.incident_radiation import _load_trees
    ex = newdev_existing(north=north, south=south, east=east, west=west, city_id=city_id)
    buildings = [{"key": b["key"], "ring": b["ring"], "height_m": b["height_m"], "floors": b["floors"]} for b in ex["buildings"]]
    veg = PROJECT_ROOT / "frontend" / "public" / "dtcc_vegetation.json"
    trees = [{"lon": round(lo, 7), "lat": round(la, 7), "h": round(h, 1), "crown": round(c, 1)}
             for lo, la, h, c in _load_trees(str(veg)) if south <= la <= north and west <= lo <= east]
    return {"buildings": buildings, "too_many": ex.get("too_many", False), "trees": trees[:6000],
            "tree_source": "DTCC LiDAR vegetation (Gothenburg)" if veg.exists() else None}


# ── Per-apartment EnergyPlus (Framtiden Step 3, 2026-12-02) ─────────────────────
_UNIT_JOBS: dict[str, dict] = {}


@app.get("/api/newdev/units/weather")
def newdev_units_weather():
    """Weather files that can drive the per-apartment simulation: Gothenburg's
    typical year, plus any other EPW in data/epw (e.g. future-climate files)."""
    files = sorted(p.name for p in EPW_DIR.glob("*.epw"))
    typical = CITY_TO_EPW["gothenburg"]
    se = [f for f in files if f.startswith("SWE") or _re.search(r"(?i)future|rcp|ssp|20[5-9]0|framtid", f)]
    return {"typical": typical, "files": [{"file": f, "typical": f == typical,
                                           "future": bool(_re.search(r"(?i)future|rcp|ssp|20[5-9]0|framtid", f))} for f in se]}


@app.post("/api/newdev/units/run")
async def newdev_units_run(request: Request):
    """Start the per-apartment simulation for every design option and building
    (backend/newdev_multizone.py). Returns a job id; follow it with
    GET /api/newdev/units/job/{id}. Identical inputs come straight from the cache."""
    import hashlib, threading, json as _json
    payload = await request.json()
    from backend import newdev_multizone as MZ
    weather = payload.get("weather") or CITY_TO_EPW["gothenburg"]
    epw = EPW_DIR / Path(weather).name
    if not epw.exists():
        raise HTTPException(422, f"Weather file not found: {weather}")
    if not MZ.EPLUS_EXE.exists():
        raise HTTPException(503, f"EnergyPlus not found at {MZ.EPLUS_EXE}")
    body = {k: payload.get(k) for k in ("buildings", "context", "north_deg", "options")}
    # The cache key leaves out ids and names (they don't change the physics), so a
    # renamed option or a copied project reuses the results; they are re-keyed below.
    strip = lambda xs: [{k: v for k, v in x.items() if k not in ("id", "name")} for x in (xs or [])]  # noqa: E731
    key = hashlib.sha1((_json.dumps({**body, "options": strip(body["options"]), "buildings": strip(body["buildings"])}, sort_keys=True)
                        + epw.name + "v2").encode("utf-8")).hexdigest()[:16]
    MZ.CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached = MZ.CACHE_DIR / f"{key}.json"
    opt_ids = [o["id"] for o in body["options"] or []]
    bld_ids = [b["id"] for b in body["buildings"] or []]

    def rekey(res: dict) -> dict:
        """Cached results onto this request's option and building ids, by position."""
        oo, bo = res.get("order", {}).get("options", []), res.get("order", {}).get("buildings", [])
        if oo == opt_ids and bo == bld_ids:
            return res
        om, bm = dict(zip(oo, opt_ids)), dict(zip(bo, bld_ids))
        return {**res, "results": {om.get(o, o): {bm.get(b, b): r for b, r in per.items()} for o, per in res["results"].items()}}
    if cached.exists():
        _UNIT_JOBS[key] = {"status": "done", "done": 1, "total": 1, "weather": epw.name,
                           "result": rekey(_json.loads(cached.read_text(encoding="utf-8")))}
        return {"job": key, "status": "done", "cached": True}
    if key in _UNIT_JOBS and _UNIT_JOBS[key]["status"] == "running":
        return {"job": key, "status": "running"}
    if payload.get("only_cached"):           # just checking for earlier results (page opened)
        return {"job": key, "status": "none"}
    job = {"status": "running", "done": 0, "total": len(body["options"] or []) * len(body["buildings"] or []) * len(MZ.SCENARIOS),
           "result": None, "error": None, "weather": epw.name}
    _UNIT_JOBS[key] = job

    def work():
        try:
            res = MZ.run_all(body, str(epw), progress=lambda d, t: job.update(done=d, total=t))
            res["weather"] = epw.name
            res["order"] = {"options": opt_ids, "buildings": bld_ids}
            cached.write_text(_json.dumps(res), encoding="utf-8")
            job.update(status="done", result=res)
        except Exception as e:  # noqa: BLE001
            job.update(status="error", error=str(e))
    threading.Thread(target=work, daemon=True).start()
    return {"job": key, "status": "running", "total": job["total"]}


@app.post("/api/newdev/units/apartment")
async def newdev_units_apartment(request: Request):
    """One apartment (building id + the room's index in that building's zones):
    every option × the four EnergyPlus runs for that zone only (seconds - the
    walls between flats are adiabatic, so the answer equals the whole-building
    run's), plus EPSM's one-zone RC model for the same apartment."""
    import hashlib, threading, json as _json
    payload = await request.json()
    from backend import newdev_multizone as MZ
    target = payload.get("target") or {}
    bid, zi = target.get("building_id"), target.get("zone_index")
    if bid is None or zi is None:
        raise HTTPException(422, "target.building_id and target.zone_index are needed")
    epw = EPW_DIR / Path(payload.get("weather") or CITY_TO_EPW["gothenburg"]).name
    if not epw.exists():
        raise HTTPException(422, f"Weather file not found: {epw.name}")
    body = {k: payload.get(k) for k in ("buildings", "context", "north_deg", "options")}
    strip = lambda xs: [{k: v for k, v in x.items() if k not in ("id", "name")} for x in (xs or [])]  # noqa: E731
    bpos = next((i for i, b in enumerate(body["buildings"] or []) if b["id"] == bid), -1)
    key = "apt-" + hashlib.sha1((_json.dumps({**body, "options": strip(body["options"]), "buildings": strip(body["buildings"]),
                                             "target": [bpos, zi]}, sort_keys=True) + epw.name + "a1").encode("utf-8")).hexdigest()[:16]
    MZ.CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached = MZ.CACHE_DIR / f"{key}.json"
    opt_ids = [o["id"] for o in body["options"] or []]
    if cached.exists():
        res = _json.loads(cached.read_text(encoding="utf-8"))
        om = dict(zip(res.get("order", []), opt_ids))
        res["results"] = {om.get(o, o): r for o, r in res["results"].items()}
        _UNIT_JOBS[key] = {"status": "done", "done": 1, "total": 1, "weather": epw.name, "result": res}
        return {"job": key, "status": "done", "cached": True}
    if key in _UNIT_JOBS and _UNIT_JOBS[key]["status"] == "running":
        return {"job": key, "status": "running"}
    if payload.get("only_cached"):
        return {"job": key, "status": "none"}
    job = {"status": "running", "done": 0, "total": len(opt_ids) * (len(MZ.SCENARIOS) + 1), "result": None, "error": None, "weather": epw.name}
    _UNIT_JOBS[key] = job

    def work():
        try:
            res = MZ.run_apartment(body, str(epw), bid, int(zi), progress=lambda d, t: job.update(done=d, total=t))
            res["weather"], res["order"] = epw.name, opt_ids
            cached.write_text(_json.dumps(res), encoding="utf-8")
            job.update(status="done", result=res)
        except Exception as e:  # noqa: BLE001
            job.update(status="error", error=str(e))
    threading.Thread(target=work, daemon=True).start()
    return {"job": key, "status": "running", "total": job["total"]}


@app.get("/api/newdev/units/job/{job_id}")
def newdev_units_job(job_id: str):
    job = _UNIT_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job (the server may have restarted - run it again).")
    return {k: v for k, v in job.items() if k != "result" or job["status"] == "done"}


# ── Daylight per apartment with Foton (Framtiden Step 3, 2026-12-03) ────────────
_DAYLIGHT_JOBS: dict[str, dict] = {}


def _daylight_rekey(res: dict, ids: list) -> dict:
    """Cached results onto this request's option ids, by position."""
    om = dict(zip(res.get("option_order", []), ids))
    return {**res, "options": {om.get(o, o): r for o, r in res["options"].items()},
            "option_order": [om.get(o, o) for o in res.get("option_order", [])]}


@app.post("/api/newdev/daylight/run")
async def newdev_daylight_run(request: Request):
    """Daylight factor and the year's hourly illuminance for one floor, every option
    (backend/newdev_daylight.py → tools/daylight/foton_worker.py). Returns a job id;
    follow it with GET /api/newdev/daylight/job/{id}. Cached by inputs."""
    import threading
    from backend import newdev_daylight as DL
    payload = await request.json()
    if not DL.available():
        raise HTTPException(503, "The daylight engine (Foton) is not installed on the server: create .venv-foton from tools/daylight/requirements.txt.")
    epw = EPW_DIR / Path(payload.get("weather") or CITY_TO_EPW["gothenburg"]).name
    if not epw.exists():
        raise HTTPException(422, f"Weather file not found: {epw.name}")
    try:
        spec = DL.build_spec(payload, epw)
    except (KeyError, StopIteration) as e:
        raise HTTPException(422, f"Incomplete daylight request: {e}")
    key = DL.cache_key(spec)
    ids = [o["id"] for o in spec["options"]]
    out = DL.CACHE_DIR / key
    if (out / "result.json").exists():
        res = _daylight_rekey(json.loads((out / "result.json").read_text(encoding="utf-8")), ids)
        _DAYLIGHT_JOBS[key] = {"status": "done", "done": 1, "total": 1, "result": res}
        return {"job": key, "status": "done", "cached": True}
    if key in _DAYLIGHT_JOBS and _DAYLIGHT_JOBS[key]["status"] == "running":
        return {"job": key, "status": "running"}
    if payload.get("only_cached"):
        return {"job": key, "status": "none"}
    job = {"status": "running", "done": 0, "total": 2 * len(ids), "result": None, "error": None}
    _DAYLIGHT_JOBS[key] = job

    def work():
        try:
            res = DL.run(spec, out, progress=lambda d, t: job.update(done=d, total=t))
            job.update(status="done", result=_daylight_rekey(res, ids))
        except Exception as e:  # noqa: BLE001
            job.update(status="error", error=str(e))
    threading.Thread(target=work, daemon=True).start()
    return {"job": key, "status": "running", "total": job["total"]}


@app.get("/api/newdev/daylight/job/{job_id}")
def newdev_daylight_job(job_id: str):
    job = _DAYLIGHT_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job (the server may have restarted - run it again).")
    return {k: v for k, v in job.items() if k != "result" or job["status"] == "done"}


@app.get("/api/newdev/daylight/hour")
def newdev_daylight_hour(job: str = Query(...), month: int = Query(..., ge=1, le=12), day: int = Query(..., ge=1, le=31),
                         hour: float = Query(..., ge=0, lt=24), ids: str = Query(""), kind: str = Query("lux")):
    """One moment: illuminance (lux), solar radiation (rad, W/m²) or where the sun falls (sun,
    0-100 % of the sun reaching each point, clear sky) at every sensor per option + the weather."""
    from backend import newdev_daylight as DL
    if not _re.fullmatch(r"[0-9a-f]{16}", job) or not (DL.CACHE_DIR / job / "result.json").exists():
        raise HTTPException(404, "No daylight results for this job - run it first.")
    if kind not in ("lux", "rad", "sun"):
        raise HTTPException(422, "kind must be lux, rad or sun")
    r = DL.hour(job, month, day, hour, kind)
    want = [x for x in ids.split(",") if x]
    if want:
        order = json.loads((DL.CACHE_DIR / job / "result.json").read_text(encoding="utf-8")).get("option_order", [])
        om = dict(zip(order, want))
        r["values"] = {om.get(o, o): v for o, v in r["values"].items()}
    return r


# ── Other material databases (Framtiden Step 2, 2026-12-03) ─────────────────────
# A placeholder: a provider + API key saved on the server (data/material_sources.json,
# git-ignored), so a connection can be built later. The key never goes back to the
# browser - only its last four characters.
_MATERIAL_SOURCES = PROJECT_ROOT / "data" / "material_sources.json"
_MATERIAL_PROVIDERS = {"one_click_lca": "One Click LCA", "ec3": "EC3 (Building Transparency)", "eco_platform": "ECO Platform (EPDs)",
                       "wikells_api": "Wikells API", "other": "Other"}


def _material_sources_load() -> list[dict]:
    try:
        return json.loads(_MATERIAL_SOURCES.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return []


def _material_source_public(r: dict) -> dict:
    return {"id": r["id"], "provider": r["provider"], "label": _MATERIAL_PROVIDERS.get(r["provider"], r["provider"]),
            "name": r.get("name") or "", "key_hint": "…" + r["api_key"][-4:] if len(r.get("api_key", "")) >= 4 else "…",
            "added_at": r["added_at"], "connected": False}


class MaterialSourceBody(BaseModel):
    provider: str
    api_key: str
    name: Optional[str] = None


@app.get("/api/newdev/material-sources")
def newdev_material_sources():
    return {"providers": _MATERIAL_PROVIDERS, "sources": [_material_source_public(r) for r in _material_sources_load()]}


@app.post("/api/newdev/material-sources")
def newdev_material_source_add(body: MaterialSourceBody):
    import secrets, datetime as _dt
    if body.provider not in _MATERIAL_PROVIDERS:
        raise HTTPException(422, "Unknown provider.")
    key = body.api_key.strip()
    if len(key) < 8 or len(key) > 4096:
        raise HTTPException(422, "That doesn't look like an API key.")
    rows = _material_sources_load()
    rows.append({"id": secrets.token_hex(6), "provider": body.provider, "name": (body.name or "").strip()[:80], "api_key": key,
                 "added_at": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%d")})
    _MATERIAL_SOURCES.parent.mkdir(parents=True, exist_ok=True)
    _MATERIAL_SOURCES.write_text(json.dumps(rows, indent=1), encoding="utf-8")
    return _material_source_public(rows[-1])


@app.delete("/api/newdev/material-sources/{sid}")
def newdev_material_source_delete(sid: str):
    rows = _material_sources_load()
    keep = [r for r in rows if r["id"] != sid]
    if len(keep) == len(rows):
        raise HTTPException(404, "Not found.")
    _MATERIAL_SOURCES.write_text(json.dumps(keep, indent=1), encoding="utf-8")
    return {"ok": True}


@app.get("/api/newdev/layer-prices")
def newdev_layer_prices():
    """Wikells prices for the build-up library's layer materials (backend/wikells_layers.py):
    for each material, the matching Wikells articles by thickness with their construction
    cost per m². Only these matches leave the server, not the licensed register."""
    from backend.wikells_layers import layer_prices
    return layer_prices()


@app.get("/api/newdev/wikells-products")
def newdev_wikells_products():
    """The Wikells products for the layer picker: product families with the thicknesses
    Wikells sells and their construction cost per m², each tied to a library material."""
    from backend.wikells_layers import wikells_products
    return wikells_products()


@app.get("/api/newdev/pv-yield")
async def newdev_pv_yield(lat: float = Query(...), lon: float = Query(...), tilt: float = Query(..., ge=0, le=90),
                          compass: float = Query(...)):
    """Solar panels on one roof slope of a new development (Framtiden Step 2, 2026-12-03):
    what 1 kWp produces each month and over the year at that tilt and compass direction
    (clockwise from north). PVGIS hourly series (EU JRC; 2019, 14 % system losses, its own
    terrain horizon), summed by month in local standard time. The frontend multiplies by kWp."""
    aspect = ((compass - 180 + 540) % 360) - 180          # PVGIS: 0 = south, -90 = east, 90 = west
    try:
        hourly = await _pvgis_hourly_per_kwp(lat, lon, round(tilt), round(aspect))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"PVGIS could not be reached: {e}")
    days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    monthly, i = [], 0
    for d in days:
        monthly.append(round(sum(hourly[i:i + d * 24]), 1)); i += d * 24
    return {"monthly_kwh_per_kwp": monthly, "annual_kwh_per_kwp": round(sum(monthly), 1), "aspect_pvgis": round(aspect),
            "source": "PVGIS 5.3 (EU Joint Research Centre), hourly 2019, 14 % system losses"}


@app.get("/api/newdev/daylight/day")
def newdev_daylight_day(job: str = Query(...), month: int = Query(..., ge=1, le=12), day: int = Query(..., ge=1, le=31),
                        ids: str = Query("")):
    """Hours of direct sun at every sensor on one day if the sky is clear, per option."""
    from backend import newdev_daylight as DL
    if not _re.fullmatch(r"[0-9a-f]{16}", job) or not (DL.CACHE_DIR / job / "result.json").exists():
        raise HTTPException(404, "No daylight results for this job - run it first.")
    r = DL.day_sun_hours(job, month, day)
    want = [x for x in ids.split(",") if x]
    if want:
        order = json.loads((DL.CACHE_DIR / job / "result.json").read_text(encoding="utf-8")).get("option_order", [])
        om = dict(zip(order, want))
        r["values"] = {om.get(o, o): v for o, v in r["values"].items()}
    return r


@app.post("/api/newdev/import")
async def newdev_import(request: Request, filename: str = Query(...), crs: str = Query("auto"),
                        city_lon: Optional[float] = Query(None)):
    """Building outlines from an uploaded design (raw file body): DXF drawing,
    IFC model or GeoJSON. See backend/design_import.py. `crs` = auto | local |
    EPSG:<code> lets the user override the detected coordinate system."""
    import asyncio
    from backend.design_import import read_design
    data = await request.body()
    if not data:
        raise HTTPException(422, "The file is empty")
    if len(data) > 250 * 1024 * 1024:
        raise HTTPException(413, "The file is larger than 250 MB")
    try:
        res = await asyncio.to_thread(read_design, filename, data, crs, city_lon)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    except Exception as exc:  # noqa: BLE001 — a broken file must not look like a server fault
        logger.exception("design import failed for %s", filename)
        raise HTTPException(422, f"Could not read {filename}: {exc}")
    res["file_name"] = filename
    return res


@app.post("/api/newdev/simulate")
def newdev_simulate(req: NewDevRequest):
    """Annual energy of planned buildings, one RC run per building x design option.

    The design option sets the whole fabric and ventilation (no archetype, no
    certificate - there is no building yet). Returns delivered-energy needs per
    end use; the heating system, primary energy and carbon are applied in the
    browser so the user can switch them without re-simulating."""
    from tools.idf import geometry as G
    if not req.buildings or not req.variants:
        raise HTTPException(422, "Add at least one building and one design option")
    if len(req.buildings) * len(req.variants) > 400:
        raise HTTPException(422, "Too many runs at once (max 400 building x option combinations)")
    cities = _se_cities()
    city = req.city_id
    if not city:
        pts = req.buildings[0].ring
        city = _se_city_at(sum(p[1] for p in pts) / len(pts), sum(p[0] for p in pts) / len(pts))
    epw_name = CITY_TO_EPW.get(city or "") or (cities.get(city or "") or {}).get("epw") or CITY_TO_EPW["gothenburg"]
    epw = str(EPW_DIR / epw_name)

    jobs, keys, prepared = [], [], {}
    for b in req.buildings:
        ring = [list(p) for p in b.ring if len(p) >= 2]
        if len(ring) < 3:
            raise HTTPException(422, f"Building {b.id}: an outline needs at least 3 points")
        if ring[0] != ring[-1]:
            ring.append(ring[0])
        pts2d = G.ensure_ccw(G.project_ring(ring))
        area = abs(sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(pts2d, pts2d[1:] + pts2d[:1]))) / 2
        if area < 10:
            raise HTTPException(422, f"Building {b.id}: the outline is smaller than 10 m²")
        floors = max(1, min(40, int(b.floors)))
        rec = {"coordinates": [ring], "height": floors * float(b.floor_height_m), "floors": floors,
               "footprint_m2": area, "use_cat": b.use_cat,
               "heated_area_m2": float(b.atemp_m2) if b.atemp_m2 else None}
        prepared[b.id] = rec
        for v in req.variants:
            ov = {"u_wall_override": v.u_wall, "u_roof_override": v.u_roof, "u_floor_override": v.u_floor,
                  "u_win_override": v.u_win, "wwr_override": max(0.02, min(0.9, v.wwr)),
                  "ach_infiltration_override": v.infiltration_ach, "ach_ventilation_override": v.ventilation_ach,
                  "heat_recovery_override": max(0.0, min(0.95, v.heat_recovery)), "epsm_parts": ()}
            if b.wwr_by_orientation:
                ov["wwr_by_orientation"] = {k: max(0.02, min(0.9, float(x))) for k, x in b.wwr_by_orientation.items()}
            jobs.append((rec, "se", epw, ov))
            keys.append((b.id, v.id))
            # The same building with Boverket's category-typical use, for the energy
            # performance number (BFS 2026:9 bilaga 1 tabell 2-10): constant internal
            # load, fixed hot water and outdoor-air flow per m² Atemp.
            cat = _BFS2026_CATEGORY_USE.get(b.use_cat, _BFS2026_CATEGORY_USE["bostad_flerfamilj"])
            ach_cat = 3.6 * cat["outdoor_air_l_s_m2"] / max(2.2, float(b.floor_height_m))   # l/s per m² Atemp → air changes
            jobs.append((rec, "se", epw, {**ov, "internal_load_w_m2": cat["internal_load_w_m2"],
                                          "dhw_kwh_m2_override": cat["dhw_kwh_m2"], "ach_ventilation_override": ach_cat}))
            keys.append((b.id, v.id, "compliance"))

    t0 = _time.time()
    results = _rc_simulate_many(jobs)
    compliance = {(k[0], k[1]): r for k, r in zip(keys, results) if len(k) == 3}
    out = []
    for key, r in zip(keys, results):
        if len(key) == 3:
            continue
        bid, vid = key
        if isinstance(r, Exception):
            out.append({"building_id": bid, "variant_id": vid, "error": str(r)})
            continue
        monthly = None
        hourly = r.get("hourly") or {}
        if "heating" in hourly:
            import numpy as _np
            h = _np.asarray(hourly["heating"], dtype=float)
            edges = _np.cumsum([0] + [d * 24 for d in (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)])
            monthly = [round(float(h[a:b].sum())) for a, b in zip(edges[:-1], edges[1:])]
        out.append({
            "building_id": bid, "variant_id": vid,
            "floor_area_m2": r["floor_area_m2"], "heating_kwh": r["heating_kwh"], "dhw_kwh": r["dhw_kwh"],
            "lighting_kwh": r["lighting_kwh"], "equipment_kwh": r["equipment_kwh"], "cooling_kwh": r["cooling_kwh"],
            "peak_heating_kw": r["peak_heating_kw"], "monthly_heating_kwh": monthly, "inputs": r["inputs"],
            "compliance": (lambda c: None if isinstance(c, Exception) or c is None else {
                "heating_kwh": c["heating_kwh"], "dhw_kwh": c["dhw_kwh"], "cooling_kwh": c["cooling_kwh"],
                "peak_heating_kw": c["peak_heating_kw"]})(compliance.get((bid, vid))),
        })
    return {"engine": "epsm_rc 5R1C", "city_id": city, "epw": epw_name,
            "seconds": round(_time.time() - t0, 2), "results": out}


def _rc_result(building: dict, country: str, epw_path: Path, wwr_override: Optional[float],
               wwr_by_orientation: Optional[dict], envelope: dict, ext_kwargs: dict,
               r: Optional[dict] = None) -> dict:
    """One building on the RC model, as a stored simulation result (r = an
    rc_engine.simulate result already computed, e.g. by the process pool)."""
    from backend import rc_engine
    if r is None:
        ov = _rc_overrides(wwr_override, wwr_by_orientation, envelope, ext_kwargs)
        r = rc_engine.simulate(building, country, str(epw_path), ov, hourly=True)
    # Cooling stays out of the headline totals, as with EnergyPlus results (EPSM
    # drops the district-cooling column): the one-zone model, with no openable
    # windows, overheats far more than the real building. It remains in the
    # hourly trace, where the Step 3 load profile shows it with that caveat.
    energy = {"Heating": {"total": r["heating_kwh"]}, "Cooling": {"total": 0.0},
              "Interior Lighting": {"total": r["lighting_kwh"]}, "Interior Equipment": {"total": r["equipment_kwh"]},
              "Water Systems": {"total": r["dhw_kwh"]}}
    result = _normalize_energy(energy, None, building, None)
    result["engine"] = "rc"
    series = {key: [round(v * 3.6e6, 1) for v in r["hourly"][end_use].tolist()]
              for end_use, key in _RC_SERIES_KEYS.items()}
    result["raw"] = {"engine": r["engine"], "inputs": r["inputs"],
                     "hourly_timeseries": {"is_hourly": True, "rows": 8760, "series": series}}
    return result


def _rc_store(rows: list[dict], country: str, city_id: Optional[str], package_id: str,
              package_label: Optional[str], epw_path: Path, wwr_override: Optional[float],
              req: Any, batch: bool) -> str:
    """Run every building on the RC model and store each as a finished record.
    Each row: lat, lon, address, building, ext_kwargs, wwr_by_orientation."""
    import uuid
    sim_id = _RC_ID_PREFIX + uuid.uuid4().hex
    now = datetime.datetime.utcnow().isoformat() + "Z"
    for rb in rows:
        simdb.evict_queued(rb["lat"], rb["lon"], package_id)
    jobs: list[tuple[dict, str, str, dict]] = []
    prep_errors: dict[int, Exception] = {}
    for i, rb in enumerate(rows):
        simdb.insert({
            "lat": rb["lat"], "lon": rb["lon"], "address": rb["address"], "country": country,
            "city_id": city_id, "building_info": rb["building"], "package_id": package_id,
            "package_label": package_label, "batch_id": sim_id if batch else None, "idf_idx": i,
            "epsm_simulation_id": sim_id, "epsm_task_id": None,
            "status": "queued", "submitted_at": now, "completed_at": None, "results": None, "error": None,
        })
        try:
            ov = _rc_overrides(wwr_override, rb.get("wwr_by_orientation"),
                               _envelope_overrides(rb["building"], country, req), rb.get("ext_kwargs") or {})
        except Exception as exc:  # noqa: BLE001
            prep_errors[i] = exc
            ov = {}
        jobs.append((rb["building"], country, str(epw_path), ov))
    todo = [i for i in range(len(rows)) if i not in prep_errors]
    sims = dict(zip(todo, _rc_simulate_many([jobs[i] for i in todo])))
    for i, rb in enumerate(rows):
        try:
            r = prep_errors.get(i) or sims[i]
            if isinstance(r, Exception):
                raise r
            res = _rc_result(rb["building"], country, epw_path, wwr_override, rb.get("wwr_by_orientation"),
                             {}, {}, r=r)
            simdb.update_by_epsm_id(sim_id, idf_idx=i, status="completed",
                                    completed_at=datetime.datetime.utcnow().isoformat() + "Z", results=res)
        except Exception as exc:  # noqa: BLE001 — one odd outline must not sink the batch
            simdb.update_by_epsm_id(sim_id, idf_idx=i, status="failed",
                                    completed_at=datetime.datetime.utcnow().isoformat() + "Z",
                                    error=f"RC model failed for this building: {exc}")
    return sim_id


@app.post("/api/simulation-submit")
async def submit_simulation(req: SimulationSubmitRequest):
    """Generate a shoebox IDF for this building and hand it to EPSM to run.
    Returns immediately with EPSM's simulation_id/task_id - poll
    /api/simulation-status/{id} for progress."""
    import httpx

    city_id = req.city_id
    if _district_cc(req.country) and not city_id:
        city_id = _resolve_uk_city_id(req.lat, req.lon, _district_cc(req.country))
    elif req.country == "se" and not city_id:
        city_id = _se_city_at(req.lat, req.lon)  # 'gothenburg' unless another built city covers it

    epw_name = CITY_TO_EPW.get(city_id or "")
    if not epw_name:
        raise HTTPException(400, f"No weather file mapped for city_id '{city_id}'")
    epw_path = EPW_DIR / epw_name
    if not epw_path.exists():
        raise HTTPException(500, f"Weather file missing on server: {epw_path.name}")

    building = req.building
    if not building or not building.get("coordinates"):
        # Caller sent no polygon (the wizard's /api/building and /api/uk/building
        # never return one) - re-resolve the real building server-side, same
        # nearest-match logic those endpoints use, so we're not trusting a
        # client-reconstructed building dict for something as physical as geometry.
        cc = _district_cc(req.country)
        source = _get_uk_buildings_list(city_id, cc) if cc else _se_buildings(city_id)
        cents = _district_centroids(city_id, cc) if cc else _centroids_of(source)
        dlat, dlon = 0.0015, 0.0015 / max(0.2, math.cos(math.radians(req.lat)))
        scored = [(_haversine_m(req.lat, req.lon, c[0], c[1]), b) for b, c in zip(source, cents)
                  if abs(c[0] - req.lat) <= dlat and abs(c[1] - req.lon) <= dlon]
        candidates = [(d, b) for d, b in scored if d <= 150]
        if not candidates:
            raise HTTPException(404, "No building with real geometry found near this location")
        building = min(candidates, key=lambda t: t[0])[1]
    building = _with_height_fix(_with_epc_details(_with_epc_dhw(building, req.country, city_id), req.country, city_id), req.country)
    building, ext_kwargs = _with_extension(building, req)

    if _use_rc(req.country):
        rows = [{"lat": req.lat, "lon": req.lon, "address": req.address, "building": building,
                 "ext_kwargs": ext_kwargs, "wwr_by_orientation": req.wwr_by_orientation}]
        sim_id = await run_in_threadpool(_rc_store, rows, req.country, city_id, req.package_id,
                                         req.package_label, epw_path, req.wwr_override, req, False)
        return {"simulation_id": sim_id, "task_id": None, "status": "completed", "engine": "rc"}

    try:
        idf_text = build_shoebox_idf(
            building, req.country, city_id, str(epw_path),
            wwr_override=req.wwr_override, building_name=req.address,
            wwr_by_orientation=req.wwr_by_orientation,
            heating_system=_heating_system_for(building, req.country, req.heating_system),
            **_envelope_overrides(building, req.country, req),
            **ext_kwargs,
        )
    except Exception as exc:
        raise HTTPException(400, f"IDF generation failed: {exc}")

    async with httpx.AsyncClient(timeout=30) as client:
        files = {
            "idf_files": ("model.idf", idf_text.encode("utf-8"), "text/plain"),
            "weather_file": (epw_name, epw_path.read_bytes(), "application/octet-stream"),
        }
        try:
            r = await client.post(f"{EPSM_BASE_URL}/api/simulation/run/", files=files)
        except httpx.RequestError as exc:
            raise HTTPException(502, f"Could not reach EPSM at {EPSM_BASE_URL}: {exc}")
        if not r.is_success:
            raise HTTPException(r.status_code, f"EPSM rejected the simulation: {r.text[:500]}")
        payload = r.json()

    simulation_id = payload.get("simulation_id")
    # Only evict a previously-queued record for the SAME package at this
    # location - not every simulation there. Pre-existing records (and
    # viewer/js/energy_sim.js, which never sends package_id) default to
    # "baseline" via package_id's own Pydantic default, so this stays
    # backward-compatible with the original 1-simulation-per-location
    # behavior for that caller.
    simdb.evict_queued(req.lat, req.lon, req.package_id)
    simdb.insert({
        "lat": req.lat,
        "lon": req.lon,
        "address": req.address,
        "country": req.country,
        "city_id": city_id,
        "building_info": building,
        "package_id": req.package_id,
        "package_label": req.package_label,
        "epsm_simulation_id": simulation_id,
        "epsm_task_id": payload.get("task_id"),
        "status": "queued",
        "submitted_at": datetime.datetime.utcnow().isoformat() + "Z",
        "completed_at": None,
        "results": None,
        "error": None,
    })
    return {"simulation_id": simulation_id, "task_id": payload.get("task_id"), "status": "queued"}


@app.get("/api/simulation-status/{simulation_id}")
async def simulation_status(simulation_id: str):
    """Proxy EPSM's own status endpoint. On first observing 'completed', also
    fetches + normalizes results and folds them into the cached record."""
    import httpx

    if simulation_id.startswith(_RC_ID_PREFIX):            # finished at submit
        records = simdb.get_by_epsm_id(simulation_id)
        if not records:
            raise HTTPException(404, "Unknown simulation_id")
        rec = records[0]
        return {"status": rec["status"], "progress": 100, "simulationId": simulation_id,
                "error": rec.get("error"), "error_message": rec.get("error")}

    async with httpx.AsyncClient(timeout=15) as client:
        try:
            r = await client.get(f"{EPSM_BASE_URL}/api/simulation/{simulation_id}/status/")
        except httpx.RequestError as exc:
            raise HTTPException(502, f"Could not reach EPSM at {EPSM_BASE_URL}: {exc}")
        if not r.is_success:
            raise HTTPException(r.status_code, f"EPSM status lookup failed: {r.text[:300]}")
        status_payload = r.json()

    records = simdb.get_by_epsm_id(simulation_id)
    record = records[0] if records else None
    status = status_payload.get("status")
    if record is not None and status == "completed" and record.get("status") != "completed":
        results = await _fetch_and_normalize_results(simulation_id, record.get("building_info") or {})
        simdb.update_by_epsm_id(
            simulation_id,
            status="completed",
            completed_at=datetime.datetime.utcnow().isoformat() + "Z",
            results=results,
        )
    elif record is not None and status == "failed" and record.get("status") != "failed":
        simdb.update_by_epsm_id(
            simulation_id,
            status="failed",
            error=status_payload.get("error_message") or status_payload.get("error"),
        )
    return status_payload


@app.get("/api/simulation-results/{simulation_id}")
async def simulation_results(simulation_id: str):
    """Return the cached, normalized results for a completed simulation."""
    records = simdb.get_by_epsm_id(simulation_id)
    record = records[0] if records else None
    if record is None:
        raise HTTPException(404, "Unknown simulation_id")
    if record.get("status") != "completed":
        raise HTTPException(409, f"Simulation not completed yet (status={record.get('status')})")
    return record["results"]


@app.post("/api/simulation-batch-submit")
async def submit_simulation_batch(req: SimulationBatchSubmitRequest):
    """Generate one shoebox IDF per building and submit them ALL to EPSM in a
    single call. EPSM natively accepts a LIST of idf_files in one request and
    dispatches each as its own parallel Celery task under one shared
    simulation_id (a proper Celery chord - the batch only reports "completed"
    once every building's run finishes), with a /parallel-results/ endpoint
    that tags each result with the idf_idx matching its position in the
    upload list. That means no client-side concurrency management is needed
    here - EPSM's own workers already parallelize the batch; we just need to
    remember which idf_idx belongs to which building (see simdb's batch_id/
    idf_idx columns) so results can be matched back afterward."""
    import httpx

    city_id, epw_path, resolved = _resolve_batch_buildings(req)

    if _use_rc(req.country):
        batch_id = await run_in_threadpool(_rc_store, resolved, req.country, city_id, req.package_id,
                                           req.package_label, epw_path, req.wwr_override, req, True)
        return {"batch_id": batch_id, "task_id": None, "total": len(resolved), "status": "completed", "engine": "rc"}
    return await _submit_epsm_batch(req, city_id, epw_path, resolved)


def _resolve_batch_buildings(req: "SimulationBatchSubmitRequest") -> tuple[Optional[str], Path, list[dict]]:
    """The city, weather file and model-ready building of every requested building -
    exactly what a simulation run uses (shared by /simulation-batch-submit and
    /simulation-inputs, so the inputs panel shows what is simulated)."""
    if not req.buildings:
        raise HTTPException(400, "No buildings given")

    city_id = req.city_id
    if _district_cc(req.country) and not city_id:
        # A batch is always scoped to one district/city - resolve from the first building.
        first = req.buildings[0]
        city_id = _resolve_uk_city_id(first.lat, first.lon, _district_cc(req.country))
    elif req.country == "se" and not city_id:
        first = req.buildings[0]
        city_id = _se_city_at(first.lat, first.lon)  # 'gothenburg' unless another built city covers it

    epw_name = CITY_TO_EPW.get(city_id or "")
    if not epw_name:
        raise HTTPException(400, f"No weather file mapped for city_id '{city_id}'")
    epw_path = EPW_DIR / epw_name
    if not epw_path.exists():
        raise HTTPException(500, f"Weather file missing on server: {epw_path.name}")

    source = _get_uk_buildings_list(city_id, _district_cc(req.country)) if _district_cc(req.country) else _se_buildings(city_id)
    cents = _centroids_of(source)

    resolved: list[dict] = []
    for i, b in enumerate(req.buildings):
        building = b.building
        if not building or not building.get("coordinates"):
            # Cheap box filter on cached centroids, then exact distance.
            dlat, dlon = 0.0015, 0.0015 / max(0.2, math.cos(math.radians(b.lat)))
            scored = [(_haversine_m(b.lat, b.lon, c[0], c[1]), cand) for cand, c in zip(source, cents)
                      if abs(c[0] - b.lat) <= dlat and abs(c[1] - b.lon) <= dlon]
            candidates = [(d, cand) for d, cand in scored if d <= 150]
            if not candidates:
                raise HTTPException(404, f"No building with real geometry found near building {i} ({b.lat}, {b.lon})")
            building = min(candidates, key=lambda t: t[0])[1]
        extended, ext_kwargs = _with_extension(
            # Order matters: the height fix must see the user's own floors/height
            # (an explicit edit is not "storeys that don't fit" to second-guess),
            # and a recorded renovation's U beats a table U.
            _with_recorded_u(_with_user_edits_then_fix(building, b.edits, req.country, city_id), b.recorded_u), req)
        resolved.append({"lat": b.lat, "lon": b.lon, "address": b.address,
                         "building": extended, "ext_kwargs": ext_kwargs,
                         "wwr_by_orientation": b.wwr_by_orientation})
    return city_id, epw_path, resolved


async def _submit_epsm_batch(req: "SimulationBatchSubmitRequest", city_id: Optional[str], epw_path: Path, resolved: list[dict]) -> dict:
    """The EnergyPlus (EPSM service) path of /simulation-batch-submit (UK, Belgium)."""
    import httpx
    epw_name = epw_path.name
    idf_payload: list[tuple[str, bytes, str]] = []
    for i, rb in enumerate(resolved):
        try:
            idf_text = build_shoebox_idf(
                rb["building"], req.country, city_id, str(epw_path),
                wwr_override=req.wwr_override, building_name=rb["address"] or f"Building {i}",
                # This building's own measured facades; the request-level
                # wwr_override still covers any direction it does not name.
                wwr_by_orientation=rb["wwr_by_orientation"],
                heating_system=_heating_system_for(rb["building"], req.country, req.heating_system),
                **_envelope_overrides(rb["building"], req.country, req),
                **rb["ext_kwargs"],
            )
        except Exception as exc:
            raise HTTPException(400, f"IDF generation failed for building {i} ({rb['address']}): {exc}")
        idf_payload.append((f"building_{i}.idf", idf_text.encode("utf-8"), "text/plain"))

    async with httpx.AsyncClient(timeout=120) as client:
        files = [("idf_files", f) for f in idf_payload]
        files.append(("weather_file", (epw_name, epw_path.read_bytes(), "application/octet-stream")))
        data = {"parallel": "true", "max_workers": str(min(len(idf_payload), 8))}
        try:
            r = await client.post(f"{EPSM_BASE_URL}/api/simulation/run/", files=files, data=data)
        except httpx.RequestError as exc:
            raise HTTPException(502, f"Could not reach EPSM at {EPSM_BASE_URL}: {exc}")
        if not r.is_success:
            raise HTTPException(r.status_code, f"EPSM rejected the batch: {r.text[:500]}")
        payload = r.json()

    batch_id = payload.get("simulation_id")
    now = datetime.datetime.utcnow().isoformat() + "Z"
    # Evict stale queued records from a PREVIOUS run before inserting any of
    # THIS batch's rows - doing it in the same loop as insert() is a real bug
    # when two of this batch's own buildings are close together (a very
    # normal case for a real portfolio/district): evicting building i+1 would
    # delete building i's just-inserted "queued" row if they're within the
    # eviction radius of each other, since it can't tell "stale" from
    # "sibling submitted moments ago" by radius alone.
    for rb in resolved:
        simdb.evict_queued(rb["lat"], rb["lon"], req.package_id)
    for i, rb in enumerate(resolved):
        simdb.insert({
            "lat": rb["lat"], "lon": rb["lon"], "address": rb["address"], "country": req.country,
            "city_id": city_id, "building_info": rb["building"], "package_id": req.package_id,
            "package_label": req.package_label, "batch_id": batch_id, "idf_idx": i,
            "epsm_simulation_id": batch_id, "epsm_task_id": payload.get("task_id"),
            "status": "queued", "submitted_at": now, "completed_at": None, "results": None, "error": None,
        })

    return {"batch_id": batch_id, "task_id": payload.get("task_id"), "total": len(resolved), "status": "queued"}


@app.post("/api/simulation-inputs")
async def simulation_inputs(req: SimulationBatchSubmitRequest):
    """What the energy model will use for each building, and where each value
    comes from - the Step 3 "model inputs" panel (2026-12-01). Resolved exactly as
    a run is (same request as /simulation-batch-submit, same rules), without
    simulating. RC engine (Sweden) only; other countries get the building record."""
    city_id, epw_path, resolved = await run_in_threadpool(_resolve_batch_buildings, req)
    out = []
    for rb in resolved:
        b = rb["building"]
        if not _use_rc(req.country):
            out.append({"address": rb["address"], "engine": "energyplus"})
            continue
        from backend import rc_engine
        from tools.idf import defaults as D
        ov = _rc_overrides(req.wwr_override, rb.get("wwr_by_orientation"), _envelope_overrides(b, req.country, req), rb.get("ext_kwargs") or {})
        m = await run_in_threadpool(rc_engine.model_inputs, b, req.country, ov)
        edited = set((b.get("user_edits_applied") or {}).keys())
        try:
            recent = int(b.get("year") or 0) >= D.EPSM_ARCHETYPE_MIN_YEAR and b.get("use_cat") not in D.EPSM_ARCHETYPE_EXCLUDE_USES
        except (TypeError, ValueError):
            recent = False

        def u_source(part: str, table_field: str) -> str:
            if b.get(f"u_{part}_recorded") is not None:
                return "your edit" if table_field in edited else "recorded renovation"
            if b.get(f"u_{part}_epc") is not None:
                m_ = b.get("declared_measures") or {}
                return f"energy declaration: measure carried out{(' ' + str(m_.get('year'))) if m_.get('year') else ''}"
            if recent and part != "floor":
                return "EPSM archetype (built 2006 or later)"
            if b.get(f"tabula_u_{part}") is not None:
                return f"TABULA Sweden, {b.get('tabula_period') or 'era'}"
            return "default"
        wall_area, win_area = m["wall_area_m2"], m["window_area_m2"]
        reason = {"house_unheated_attic": "unheated attic: walls to the eaves",
                  "terraced_unheated_attic": "unheated attic: walls to the eaves",
                  "heated_basement_unheated_attic": "heated basement; walls of the storeys above ground"}.get(
            b.get("height_corrected_reason") or "", "storeys did not fit the outline height" if b.get("height_corrected_from_m") else None)
        floors_src = {"certificate_heated_area": "from the certificate's heated area",
                      "terraced_height_minus_attic": "from the height, minus an unheated attic"}.get(b.get("floors_source") or "")
        out.append({
            "address": rb["address"], "engine": "rc", "use_cat": b.get("use_cat"), "year": b.get("year"),
            "footprint_m2": round(m["footprint_m2"], 1),
            "floors": m["floors"], "floors_source": "your edit" if "floors" in edited else floors_src or ("energy declaration" if b.get("area") else "from the height (3.2 m a storey)"),
            "height_m": round(m["height_m"], 1), "outline_height_m": b.get("height_corrected_from_m"), "height_note": reason,
            "heated_area_m2": b.get("area"), "model_floor_area_m2": round(m["floor_area_m2"], 1),
            "wall_area_m2": round(wall_area), "window_area_m2": round(win_area), "roof_area_m2": round(m["roof_area_m2"]),
            "window_share": round(win_area / (wall_area + win_area), 3) if wall_area + win_area > 0 else None,
            # Walls without a Step 2 facade photo keep this default; the photographed
            # ones are listed in window_share_photos (direction -> fraction).
            "window_share_source": "EPSM archetype" if recent else "typical for the use",
            "window_share_photos": {d: round(float(v), 3) for d, v in (rb.get("wwr_by_orientation") or {}).items()},
            "shared_walls": len(b.get("party_wall_midpoints") or []),
            "terraced": b.get("terraced"), "terrace_position": b.get("terrace_position"),
            "attic": b.get("attic") or ("unheated" if b.get("use_cat") == "bostad_enfamilj" else None),
            "heated_basement": bool(b.get("heated_basement")),
            "u": {p: {"value": round(float(m["u"][p]), 3), "source": u_source(p, f)}
                  for p, f in (("wall", "u_wall"), ("roof", "u_roof"), ("win", "u_window"), ("floor", "u_floor"))},
            "ventilation": {"type": b.get("vent_declared"), "source": b.get("vent_source") or ("EPSM archetype" if recent else "generic air change"),
                            "infiltration_ach": round(m["ach_infiltration"], 3), "ventilation_ach": round(m["ach_ventilation"], 3),
                            "heat_recovery": m["heat_recovery"],
                            "effective_ach": round(m["ach_infiltration"] + m["ach_ventilation"] * (1 - m["heat_recovery"]), 3)},
            "hot_water_kwh_m2": round(float(m["dhw_kwh_m2_yr"]), 1),
            "hot_water_source": ("your edit" if "dhw_kwh_m2" in edited else b.get("dhw_source")) or "Sveby standard",
            "setpoint_c": m["setpoint_c"], "thermal_mass_j_m2k": m["capacitance_j_m2k"], "weather_file": epw_path.name,
            "edited": sorted(edited),
        })
    return {"city_id": city_id, "buildings": out}


class BatchMergeItem(BaseModel):
    batch_id: str
    idf_idx: int


class BatchMergeRequest(BaseModel):
    items: list[BatchMergeItem]


@app.post("/api/simulation-batch-merge")
def simulation_batch_merge(req: BatchMergeRequest):
    """One batch from finished results of several batches, without simulating.

    Step 3 now simulates only the buildings added since the last run (and just
    drops removed ones); this puts the kept + new results back into a single
    batch so the load-profile and peak panels, which read one batch, show
    exactly the current selection. The new id has the RC prefix, so every
    status / timeseries / peaks endpoint reads it straight from the database
    (all rows are already completed) - also when the rows came from EnergyPlus."""
    import uuid
    if not req.items:
        raise HTTPException(400, "Nothing to merge")
    new_id = _RC_ID_PREFIX + "merge-" + uuid.uuid4().hex
    now = datetime.datetime.utcnow().isoformat() + "Z"
    try:
        simdb.clone_into_batch(new_id, [(i.batch_id, i.idf_idx) for i in req.items], now)
    except KeyError as exc:
        raise HTTPException(409, f"Cannot merge: {exc}")
    return {"batch_id": new_id, "total": len(req.items)}


@app.get("/api/simulation-batch-status/{batch_id}")
async def simulation_batch_status(batch_id: str):
    """Aggregate status for every building in a batch. Once EPSM's own status
    for the shared simulation_id is 'completed', fetches /parallel-results/
    ONCE and matches each result back to its building via idf_idx. RC batches
    (ids starting "rc-") were finished at submit and are read straight back."""
    rows = simdb.get_by_epsm_id(batch_id)
    if not rows:
        raise HTTPException(404, "Unknown batch_id")

    if batch_id.startswith(_RC_ID_PREFIX):                 # RC batches finish at submit
        overall_status = "failed" if all(r["status"] == "failed" for r in rows) else "completed"
        overall_progress = 100
    else:
        overall_status, overall_progress = await _epsm_batch_status(batch_id, rows)
        rows = simdb.get_by_epsm_id(batch_id)

    counts: dict[str, int] = {}
    for row in rows:
        counts[row["status"]] = counts.get(row["status"], 0) + 1

    return {
        "batch_id": batch_id,
        "total": len(rows),
        "counts": counts,
        "overall_status": overall_status,
        "overall_progress": overall_progress,
        "buildings": [
            {
                "idf_idx": row["idf_idx"], "lat": row["lat"], "lon": row["lon"], "address": row["address"],
                "package_id": row["package_id"], "package_label": row["package_label"],
                "status": row["status"], "results": _slim_results(row["results"]), "error": row["error"],
            }
            for row in rows
        ],
    }


async def _epsm_batch_status(batch_id: str, rows: list[dict]) -> tuple[Optional[str], Any]:
    """EPSM batch: read its status and, once completed, reconcile every
    building's result into the database (see simulation_batch_status)."""
    import httpx

    async with httpx.AsyncClient(timeout=15) as client:
        try:
            r = await client.get(f"{EPSM_BASE_URL}/api/simulation/{batch_id}/status/")
        except httpx.RequestError as exc:
            raise HTTPException(502, f"Could not reach EPSM at {EPSM_BASE_URL}: {exc}")
        if not r.is_success:
            raise HTTPException(r.status_code, f"EPSM status lookup failed: {r.text[:300]}")
        _epsm_status = r.json() or {}
        overall_status = _epsm_status.get("status")
        # EPSM reports real per-run progress. Our own rows only flip to
        # "completed" when the whole batch is reconciled at the end, so a
        # progress bar driven off row counts sat at 0% and then jumped to 100%.
        overall_progress = _epsm_status.get("progress")

    still_pending = any(row["status"] not in ("completed", "failed") for row in rows)

    if overall_status == "completed" and still_pending:
        # This payload carries every building's full hourly trace - 57 MB for a
        # 39-building batch - so a 30 s budget truncated it mid-transfer
        # ("peer closed connection without sending complete message body"),
        # which surfaced as a 500 on THIS endpoint and left the batch stuck at
        # "queued" forever even though EnergyPlus had finished. Give it room,
        # and treat a failed fetch as "not reconciled yet" (the next poll
        # retries) rather than as an error the whole request dies on.
        pr = None
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=15.0)) as client:
                pr = await client.get(f"{EPSM_BASE_URL}/api/simulation/{batch_id}/parallel-results/")
        except Exception as exc:  # noqa: BLE001
            print(f"[batch-status] parallel-results fetch failed for {batch_id}: {type(exc).__name__}: {exc}")
        if pr is not None and pr.is_success:
            try:
                payload = pr.json()
            except Exception as exc:  # noqa: BLE001
                print(f"[batch-status] parallel-results JSON parse failed for {batch_id}: {exc}")
                payload = []
            results_list = payload if isinstance(payload, list) else (payload.get("results") or [])
            by_idx = {int(item["idf_idx"]): item for item in results_list if item.get("idf_idx") is not None}
            now = datetime.datetime.utcnow().isoformat() + "Z"
            for row in rows:
                item = by_idx.get(row["idf_idx"])
                if item is None:
                    continue
                item_status = "failed" if (item.get("status") or "").lower() in ("failed", "error") else "completed"
                if item_status == "completed":
                    normalized = _normalize_energy(
                        _energy_use_dict_from_list(item.get("energy_uses")),
                        item.get("total_area"),
                        row.get("building_info") or {},
                        item.get("hourly_timeseries"),
                    )
                    normalized["raw"] = item
                    simdb.update_by_epsm_id(
                        batch_id, idf_idx=row["idf_idx"],
                        status="completed", completed_at=now, results=normalized,
                    )
                else:
                    simdb.update_by_epsm_id(
                        batch_id, idf_idx=row["idf_idx"],
                        status="failed", completed_at=now,
                        error=f"EnergyPlus run failed for this building (idf_idx={row['idf_idx']})",
                    )
            rows = simdb.get_by_epsm_id(batch_id)
    elif overall_status == "failed" and still_pending:
        now = datetime.datetime.utcnow().isoformat() + "Z"
        for row in rows:
            if row["status"] not in ("completed", "failed"):
                simdb.update_by_epsm_id(
                    batch_id, idf_idx=row["idf_idx"],
                    status="failed", completed_at=now, error="EPSM batch failed",
                )
    return overall_status, overall_progress


# ── Baseline load profiles (monthly / hourly) ───────────────────────────────
#
# EPSM already returns a full 8760-hour trace per building inside each result's
# `raw.hourly_timeseries`, in JOULES, keyed by EnergyPlus's own mangled
# "<ZONE>_<Variable>_J" names. That payload is far too big to push into the
# wizard store (4-5 series x 8760 floats x N buildings), so it stays in the
# simulation database and is aggregated here, on demand, per request.

# Match on the suffix: the prefix is the zone/equipment name, which differs per
# building. Two DHW spellings because the fuel-specific variable name depends on
# the heater's fuel type, and "Heating Energy" is the fuel-agnostic fallback.
_TS_END_USE_SUFFIXES: list[tuple[str, str]] = [
    ("Zone_Ideal_Loads_Supply_Air_Total_Heating_Energy_J", "heating"),
    ("Zone_Ideal_Loads_Supply_Air_Total_Cooling_Energy_J", "cooling"),
    ("Zone_Lights_Electricity_Energy_J", "lighting"),
    ("Zone_Electric_Equipment_Electricity_Energy_J", "equipment"),
    ("Water_Heater_DistrictHeatingWater_Energy_J", "dhw"),
    ("Water_Heater_Heating_Energy_J", "dhw"),
]

# Hours per calendar month in a non-leap year; sums to 8760, which is exactly
# the trace length EnergyPlus returns for our RunPeriod.
_MONTH_HOURS = [744, 672, 744, 720, 744, 720, 744, 744, 720, 744, 720, 744]
_MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                 "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

_J_TO_KWH = 1.0 / 3_600_000.0


def _end_use_of_series(name: str) -> Optional[str]:
    for suffix, end_use in _TS_END_USE_SUFFIXES:
        if name.endswith(suffix):
            return end_use
    return None


def _timeseries_from_raw(raw: Optional[dict], resolution: str) -> Optional[dict]:
    """Aggregate one building's hourly trace into kWh per end use.

    Returns None when the run carries no trace at all (older records, or a
    building that failed) so the caller can report it as unavailable rather
    than as a building whose demand is genuinely zero.
    """
    ts = (raw or {}).get("hourly_timeseries") or {}
    series = ts.get("series") or {}
    if not series:
        return None

    # Several EnergyPlus variables can map to the same end use (e.g. a zone
    # split across objects), so accumulate rather than overwrite.
    totals: dict[str, list[float]] = {}
    for name, values in series.items():
        end_use = _end_use_of_series(name)
        if end_use is None or not isinstance(values, list):
            continue
        bucket = totals.setdefault(end_use, [0.0] * len(values))
        for i, v in enumerate(values):
            if i < len(bucket):
                bucket[i] += float(v or 0.0)

    if not totals:
        return None

    out: dict[str, list[float]] = {}
    for end_use, hourly_j in totals.items():
        if resolution == "hourly":
            out[end_use] = [round(v * _J_TO_KWH, 4) for v in hourly_j]
        else:
            monthly, cursor = [], 0
            for hours in _MONTH_HOURS:
                chunk = hourly_j[cursor:cursor + hours]
                monthly.append(round(sum(chunk) * _J_TO_KWH, 2))
                cursor += hours
            out[end_use] = monthly
    return out


@app.get("/api/baseline-batch-lookup")
async def baseline_batch_lookup(
    lat: float = Query(...), lon: float = Query(...), radius_m: float = Query(25),
    package_id: str = Query("baseline"),
):
    """Resolve the most recent batch id for a building, so the load-profile
    charts work on baselines that were run before the id started being saved in
    the wizard - the trace is already in the database; only the pointer to it
    was missing. Returns just the id, never the payload."""
    hit = simdb.latest_batch_near(lat, lon, radius_m, package_id)
    if hit is None:
        return {"found": False, "batch_id": None}
    return {"found": True, **hit}


@app.get("/api/simulation-timeseries/{batch_id}")
async def simulation_timeseries(
    batch_id: str,
    resolution: str = Query("monthly", pattern="^(monthly|hourly)$"),
    idf_idx: Optional[int] = Query(None, description="Limit to one building; required in practice for hourly, which is 8760 points per series."),
):
    """Monthly or hourly baseline load profile per end use, in kWh.

    Reads the trace EPSM already stored with each result - no re-simulation.
    """
    rows = simdb.get_by_epsm_id(batch_id)
    if not rows:
        raise HTTPException(404, "Unknown batch_id")
    if idf_idx is not None:
        rows = [r for r in rows if r["idf_idx"] == idf_idx]
        if not rows:
            raise HTTPException(404, f"No building with idf_idx={idf_idx} in this batch")

    # The traces live in their own column now (see simdb.get_raw_by_epsm_id),
    # loaded only here rather than on every status poll.
    raw_by_idx = simdb.get_raw_by_epsm_id(batch_id, idf_idx)
    buildings = []
    for row in rows:
        results = row.get("results") or {}
        series = _timeseries_from_raw(raw_by_idx.get(row["idf_idx"]), resolution)
        buildings.append({
            "idf_idx": row["idf_idx"],
            "address": row["address"],
            "total_floor_area_m2": results.get("total_floor_area_m2"),
            "series": series or {},
            # Explicit so the UI can say "this run predates hourly output" rather
            # than drawing an empty chart that reads as zero demand.
            "available": sorted(series.keys()) if series else [],
        })

    return {
        "batch_id": batch_id,
        "resolution": resolution,
        "unit": "kWh",
        "labels": _MONTH_LABELS if resolution == "monthly" else list(range(8760)),
        "buildings": buildings,
    }


# ── Peak demand from the hourly results ─────────────────────────────────────
#
# Heat = space heating + hot water (what a district-heating substation
# delivers); electricity = lighting + equipment (households). An EnergyPlus
# hour is an hourly MEAN, so the true instantaneous peak is somewhat higher;
# the weather is a typical year (TMYx), not a design-cold year. The highest
# DAILY average is reported too, because many Swedish district-heating power
# charges are set on daily mean power rather than a single hour.

def _peak_stats(hourly: list[float], area_m2: Optional[float]) -> dict:
    if not hourly or max(hourly) <= 0:
        return {"peak_kw": 0.0}
    peak = max(hourly)
    at = hourly.index(peak)
    days = [sum(hourly[d * 24:(d + 1) * 24]) / 24 for d in range(len(hourly) // 24)]
    peak_day = max(days)
    annual = sum(hourly)
    ranked = sorted(hourly, reverse=True)
    # ~120 points are plenty for a smooth duration curve.
    step = max(1, len(ranked) // 120)
    return {
        "peak_kw": round(peak, 1), "peak_hour": at,
        "peak_w_m2": round(peak * 1000 / area_m2, 1) if area_m2 else None,
        "peak_daily_avg_kw": round(peak_day, 1), "peak_day": days.index(peak_day),
        "annual_kwh": round(annual),
        # Equivalent full-load hours: annual energy / peak. Low = a spiky load.
        "full_load_hours": round(annual / peak) if peak else None,
        "hours_above_80pct": sum(1 for v in hourly if v >= 0.8 * peak),
        "duration_curve": [{"hours": i, "kw": round(ranked[i], 2)} for i in range(0, len(ranked), step)] + [{"hours": len(ranked) - 1, "kw": round(ranked[-1], 2)}],
    }


@app.get("/api/simulation-peaks/{batch_id}")
async def simulation_peaks(batch_id: str, points: Optional[str] = Query(None, description="Only these buildings: 'lat,lon;lat,lon' (matched within 25 m)."),
                           series: bool = Query(False, description="Also return the combined hourly heat demand (8760 values, kW) for plotting.")):
    """Peak heat and electricity demand per building of a batch, plus the
    combined peak of all of them (summed hour by hour, so buildings peaking at
    different times are not double counted). With series=true the combined
    hourly heat curve is included, so Step 4 can plot how a package shaves it."""
    rows = simdb.get_by_epsm_id(batch_id)
    if not rows:
        raise HTTPException(404, "Unknown batch_id")
    if points:
        wanted = [tuple(float(x) for x in p.split(",")) for p in points.split(";") if "," in p]
        rows = [r for r in rows if any(_haversine_m(r["lat"], r["lon"], la, lo) <= 25 for la, lo in wanted)]
    raw_by_idx = await run_in_threadpool(simdb.get_raw_by_epsm_id, batch_id)
    hours = 8760
    total_heat, total_el, total_area = [0.0] * hours, [0.0] * hours, 0.0
    buildings, missing = [], 0
    for r in rows:
        series = _timeseries_from_raw(raw_by_idx.get(r["idf_idx"]), "hourly") or {}
        if not series:
            missing += 1
            continue
        def _sum(keys):
            out = [0.0] * hours
            for k in keys:
                for i, v in enumerate((series.get(k) or [])[:hours]):
                    out[i] += v
            return out
        heat, el = _sum(("heating", "dhw")), _sum(("lighting", "equipment"))
        area = (r.get("results") or {}).get("total_floor_area_m2")
        for i in range(hours):
            total_heat[i] += heat[i]
            total_el[i] += el[i]
        total_area += area or 0
        buildings.append({"idf_idx": r["idf_idx"], "address": r["address"], "lat": r["lat"], "lon": r["lon"],
                          "floor_area_m2": area, "heat": _peak_stats(heat, area), "electricity": _peak_stats(el, area)})
    return {
        "batch_id": batch_id,
        "buildings": buildings,
        "total": {"buildings": len(buildings), "floor_area_m2": round(total_area) or None,
                  "heat": _peak_stats(total_heat, total_area or None),
                  "electricity": _peak_stats(total_el, total_area or None),
                  **({"heat_hourly": [round(v, 2) for v in total_heat]} if series else {})} if buildings else None,
        "without_hourly_data": missing,
    }


@app.get("/api/simulation-lookup")
async def lookup_simulation(
    lat: float = Query(...), lon: float = Query(...), radius_m: float = Query(25),
    package_id: Optional[str] = Query(None),
):
    """Return the nearest saved/running simulation record within radius_m
    metres, or null. When package_id is given, only records for that package
    are considered (omit it for the pre-existing single-building behavior)."""
    hit = simdb.find_nearest(lat, lon, radius_m, package_id)
    if hit is None:
        return {"found": False, "record": None}
    return {"found": True, "record": _slim_record(hit["record"]), "dist_m": hit["dist_m"]}


@app.get("/api/simulation-lookup-all")
async def lookup_simulation_all(lat: float = Query(...), lon: float = Query(...), radius_m: float = Query(25)):
    """Every saved/running simulation record within radius_m of this location -
    one row per package_id (baseline + N renovation packages) - nearest first.
    Lets the renovation calculator rehydrate every package's status in one call."""
    return {"records": [_slim_record(r) for r in simdb.find_all_near(lat, lon, radius_m)]}


@app.get("/api/simulation-database")
async def get_simulation_database():
    """Return all saved simulation records."""
    return {"records": [_slim_record(r) for r in simdb.all_records()]}


# ── Multi-objective renovation optimizer ────────────────────────────────────
#
# The "search all combinations" half of the hybrid optimizer: enumerate every
# material combination, score each on the fast degree-day physics (cheap,
# analytic — no EnergyPlus), and return the Pareto-optimal front over the three
# competing objectives (cost, carbon, energy). The frontend then validates just
# those Pareto winners in EPSM. The MILP formulation and the cost/carbon/energy
# objective functions are based on the work of Jenny Enerbäck & Ann-Brith
# Strömberg (see optimizationAssumptions.ts for the documented equations).

class OptimizeOption(BaseModel):
    code: str
    label: Optional[str] = None
    u_value: float                    # W/(m²·K) this option imposes on its component
    cost: float = 0.0                 # total initial cost over the component area (SEK/GBP)
    carbon: float = 0.0               # total embodied carbon over the component area (kg CO₂e)
    # Replacement interval (years, IVL service lives). None = outlasts the study
    # period. Drives the B4 replacements in total_cost / total_carbon.
    service_life_yr: Optional[float] = None


def _measure_life_yr(component: str, description: str) -> Optional[float]:
    """IVL service life of a renovation measure — same rules as the frontend's
    measureLifeYears (frontend/src/config/serviceLifeSE.ts); keep them in step."""
    part = component.replace("VertExt::", "")
    d = (description or "").lower()
    if part == "Windows":
        return None if ("alu" in d) else 40.0
    if part == "Doors":
        return 40.0
    if part == "Roof":
        if "sedum" in d:
            return 20.0
        if any(w in d for w in ("papp", "felt", "bitumen", "asfalt", "membran", "shingel", "shingle")):
            return 30.0
        if any(w in d for w in ("plåt", "metal", "steel", "sheet", "zink", "koppar")):
            return 40.0
    return None


def _replacement_years(period: int, life: Optional[float]) -> list[float]:
    """B4 per EN 15978 (as EPSM's LCA counts it): replaced ceil(N/L) − 1 times,
    at years L, 2L, …; existing parts are never replaced here."""
    if not life or life <= 0:
        return []
    n = max(0, math.ceil(period / life) - 1)
    return [life * (k + 1) for k in range(n)]


class OptimizeComponent(BaseModel):
    key: str                          # "Walls" | "Roof" | "Windows" | "Floor" (+ VertExt variants)
    area_m2: float
    baseline_u: float                 # as-built U the baseline EPSM run used for this component
    options: list[OptimizeOption]


class OptimizeParams(BaseModel):
    f_dh: float                       # 24·HDD/1000  [kWh per (W/K) per yr]
    energy_price: float               # per kWh (SEK or GBP), spot
    carbon_factor_heat: float         # kg CO₂e / kWh, operational heat
    discount_rate: float = 0.03
    study_period_yr: int = 30
    floor_area_m2: float
    baseline_total_kwh_m2_yr: float   # measured baseline from the EPSM run — anchors Q_fixed
    # EPSM baseline space heating. When given, only heating responds to U-values
    # (hot water, lighting, equipment stay fixed) and the degree-day transmission
    # is scaled to reproduce it — see the anchoring in optimize().
    baseline_heating_kwh_m2_yr: Optional[float] = None


class OptimizeRequest(BaseModel):
    components: list[OptimizeComponent]
    params: OptimizeParams
    max_results: int = 24             # cap on returned Pareto points (kept spread + extremes)
    max_combos: int = 100000          # enumeration cap (guards against combinatorial blow-up)
    cloud_cap: int = 3000             # cap on the returned scatter cloud (evenly sampled); 0 = none


@app.post("/api/optimize")
async def optimize_renovation(req: OptimizeRequest):
    """Enumerate material combinations, Pareto-filter on (cost, carbon, energy)
    using the degree-day physics, return the non-dominated front. Fast/analytic
    — the caller validates the returned winners in EPSM."""
    import itertools

    p = req.params
    N = max(1, int(p.study_period_yr))
    r = p.discount_rate
    # Present-value annuity factor Σ_{y=1..N} 1/(1+r)^y for discounted operating cost.
    annuity = sum(1.0 / (1.0 + r) ** y for y in range(1, N + 1)) if r > 0 else float(N)

    floor_area = p.floor_area_m2 if p.floor_area_m2 else 1.0

    # Anchor Q_fixed (the non-envelope load a retrofit can't change) to the real
    # baseline EPSM result, so the physics curve passes through the known baseline
    # point when every component is left at its as-built U-value.
    baseline_htr = sum(c.area_m2 * c.baseline_u for c in req.components)
    baseline_total_kwh = p.baseline_total_kwh_m2_yr * floor_area
    trans0 = baseline_htr * p.f_dh
    # k scales the steady-state transmission H·HDD (which ignores solar and
    # internal gains) so the curve reproduces EPSM's simulated heating.
    k_trans = 1.0
    if p.baseline_heating_kwh_m2_yr is not None and trans0 > 0:
        heat0 = p.baseline_heating_kwh_m2_yr * floor_area
        if trans0 >= heat0:
            # Degree-day loss overshoots the simulated heating (gains): scale it
            # down; everything that isn't heating stays fixed.
            k_trans = heat0 / trans0 if heat0 > 0 else 0.0
            q_fixed = max(0.0, baseline_total_kwh - heat0)
        else:
            # Heating also covers ventilation/infiltration the envelope doesn't touch.
            q_fixed = max(0.0, baseline_total_kwh - trans0)
    else:
        q_fixed = max(0.0, baseline_total_kwh - trans0)

    # Each component contributes exactly one option. A synthetic "keep as-built"
    # option (U = baseline, no cost/carbon) lets the optimizer decide a component
    # isn't worth touching — essential for the cost/carbon trade-off.
    # A retrofit option must actually IMPROVE the component. The Wikells
    # catalogue mixes complete insulated assemblies (roof + 340 mm insulation,
    # U=0.11) with bare coverings and uninsulated build-ups (TRP roof on
    # masonite beams, U=3.37; "M0" studs with no insulation, U=1.75). Those are
    # single layers, not whole-component retrofits — offering them as such made
    # the optimizer propose packages that INCREASE heating demand several-fold
    # and produced nonsense energy figures. Anything worse than as-built is
    # dropped and reported, never silently.
    choice_lists: list[list[tuple[OptimizeComponent, OptimizeOption]]] = []
    excluded: list[dict] = []
    for c in req.components:
        keep = OptimizeOption(code="__keep__", label="Keep as-built", u_value=c.baseline_u)
        improving = []
        for o in c.options:
            if o.u_value <= c.baseline_u:
                improving.append(o)
            else:
                excluded.append({
                    "component": c.key, "code": o.code, "label": o.label,
                    "u_value": o.u_value, "baseline_u": c.baseline_u,
                })
        choice_lists.append([(c, keep)] + [(c, o) for o in improving])

    total_combos = 1
    for cl in choice_lists:
        total_combos *= len(cl)
    truncated = total_combos > req.max_combos

    def score(combo: list[tuple[OptimizeComponent, OptimizeOption]]) -> dict:
        htr = sum(comp.area_m2 * opt.u_value for comp, opt in combo)
        q_total = q_fixed + k_trans * htr * p.f_dh
        energy_m2 = q_total / floor_area
        init_cost = sum(opt.cost for _, opt in combo)
        init_carbon = sum(opt.carbon for _, opt in combo)
        op_cost = q_total * p.energy_price * annuity
        op_carbon = q_total * p.carbon_factor_heat * N
        # Replacements within the period: cost discounted to today, carbon not.
        b4_cost = b4_carbon = 0.0
        for _, opt in combo:
            years = _replacement_years(N, opt.service_life_yr)
            b4_cost += sum(opt.cost / (1.0 + r) ** y for y in years)
            b4_carbon += opt.carbon * len(years)
        return {
            "energy_kwh_m2_yr": round(energy_m2, 1),
            "total_cost": round(init_cost + b4_cost + op_cost),
            "total_carbon": round(init_carbon + b4_carbon + op_carbon),
            "initial_cost": round(init_cost),
            "initial_carbon": round(init_carbon),
            "replacement_cost": round(b4_cost),
            "replacement_carbon": round(b4_carbon),
            "htr_w_per_k": round(htr, 1),
            "selections": {comp.key: opt.code for comp, opt in combo},
            "selection_labels": {comp.key: (opt.label or opt.code) for comp, opt in combo},
        }

    # Enumerate (capped) and de-duplicate identical objective triples — many
    # different material picks collapse to the same U/cost/carbon.
    seen: dict[tuple, dict] = {}
    evaluated = 0
    for combo in itertools.product(*choice_lists):
        if evaluated >= req.max_combos:
            break
        # "Change nothing" is the baseline (reported separately), not a package —
        # left in, it always won "cheapest", which says nothing about the packages.
        if all(opt.code == "__keep__" for _, opt in combo):
            evaluated += 1
            continue
        pt = score(list(combo))
        sig = (pt["total_cost"], pt["total_carbon"], pt["energy_kwh_m2_yr"])
        if sig not in seen:
            seen[sig] = pt
        evaluated += 1
    points = list(seen.values())

    # Pareto skyline. Sorting by cost ascending means every already-kept point
    # has cost ≤ the current one, so the current point is dominated iff a kept
    # point is also ≤ in carbon AND energy (with at least one strictly less).
    points.sort(key=lambda z: (z["total_cost"], z["total_carbon"], z["energy_kwh_m2_yr"]))
    pareto: list[dict] = []
    for x in points:
        dominated = False
        for y in pareto:
            if (y["total_carbon"] <= x["total_carbon"] and y["energy_kwh_m2_yr"] <= x["energy_kwh_m2_yr"]
                    and (y["total_cost"] < x["total_cost"] or y["total_carbon"] < x["total_carbon"]
                         or y["energy_kwh_m2_yr"] < x["energy_kwh_m2_yr"])):
                dominated = True
                break
        if not dominated:
            pareto.append(x)

    # Tag the three extreme picks so the UI can highlight them.
    for metric_key, label in (("total_cost", "cheapest"), ("total_carbon", "lowest-carbon"),
                              ("energy_kwh_m2_yr", "lowest-energy")):
        if pareto:
            best = min(pareto, key=lambda z: z[metric_key])
            best.setdefault("tags", []).append(label)

    # Cap the returned front to max_results, always keeping tagged extremes plus
    # an even spread across the rest (sorted by energy for a readable curve).
    pareto.sort(key=lambda z: z["energy_kwh_m2_yr"])
    if len(pareto) > req.max_results:
        tagged = [x for x in pareto if x.get("tags")]
        others = [x for x in pareto if not x.get("tags")]
        slots = max(0, req.max_results - len(tagged))
        step = (len(others) / slots) if slots else 0
        picked_ids = {id(x) for x in tagged}
        for i in range(slots):
            picked_ids.add(id(others[min(len(others) - 1, int(i * step))]))
        pareto = [x for x in pareto if id(x) in picked_ids]

    baseline_point = {
        "energy_kwh_m2_yr": round(p.baseline_total_kwh_m2_yr, 1),
        "total_cost": round(baseline_total_kwh * p.energy_price * annuity),
        "total_carbon": round(baseline_total_kwh * p.carbon_factor_heat * N),
        "initial_cost": 0, "initial_carbon": 0,
        "htr_w_per_k": round(baseline_htr, 1),
    }

    # The scatter cloud of every evaluated (de-duplicated) combination — just the
    # three objective values, so the frontend can animate the point cloud filling
    # in and the running frontier tightening. Evenly sampled if it exceeds the cap
    # (keeps payload bounded while preserving the shape of the cloud).
    cloud_src = points  # de-duplicated, sorted by cost
    if req.cloud_cap and len(cloud_src) > req.cloud_cap:
        step = len(cloud_src) / req.cloud_cap
        cloud_src = [cloud_src[min(len(cloud_src) - 1, int(i * step))] for i in range(req.cloud_cap)]
    cloud = [
        {"energy_kwh_m2_yr": c["energy_kwh_m2_yr"], "total_cost": c["total_cost"], "total_carbon": c["total_carbon"]}
        for c in cloud_src
    ] if req.cloud_cap else []

    # Every evaluated package WITH its material selections (not just the Pareto
    # subset), so the UI can offer a "show all packages" view — but only when the
    # count is small enough to list/plot usefully; large runs keep just the front.
    all_points = points if len(points) <= 400 else []

    return {
        "baseline": baseline_point,
        "pareto": pareto,
        "all_points": all_points,
        "cloud": cloud,
        "evaluated": evaluated,
        "unique_points": len(points),
        "combinations_total": total_combos,
        "pareto_count": len(pareto),
        "truncated": truncated,
        # Catalogue rows dropped because their U-value is worse than as-built
        # (bare coverings / uninsulated build-ups — single layers, not retrofits).
        "excluded_options": excluded,
        # The anchor only holds if the measured baseline exceeds the transmission
        # implied by the as-built U-values. When it doesn't, q_fixed clamps to 0
        # and every absolute energy figure is inflated — surface it rather than
        # quietly reporting impossible numbers.
        "anchor_ok": p.baseline_heating_kwh_m2_yr is not None or baseline_total_kwh >= trans0,
        "params_used": {
            "annuity_factor": round(annuity, 3),
            "transmission_scale": round(k_trans, 3),
            "q_fixed_kwh_yr": round(q_fixed),
            "study_period_yr": N,
        },
    }


# ── Agentic retrofit recommender ─────────────────────────────────────────────
# One question in ("best retrofit for <address>"), one answer out: resolve the
# building, assemble the SAME optimizer inputs the wizard builds (component areas,
# TABULA baseline U, EPC baseline energy, Wikells cost catalogue), run the
# degree-day optimizer, return three picks (cheapest / lowest-energy / best
# cost-energy balance), and validate the top pick in EnergyPlus (EPSM).
_WIKELLS_CAT_CACHE: Optional[dict] = None


def _wikells_catalogue() -> dict:
    global _WIKELLS_CAT_CACHE
    if _WIKELLS_CAT_CACHE is None:
        p = PROJECT_ROOT / "data" / "wikells_catalogue.json"
        try:
            _WIKELLS_CAT_CACHE = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            _WIKELLS_CAT_CACHE = {}
    return _WIKELLS_CAT_CACHE


def _resolve_building_by_address(query: str) -> Optional[dict]:
    q = (query or "").strip().lower()
    if not q:
        return None
    best, best_score = None, -1
    for b in _get_buildings_list():
        addrs = (b.get("all_addresses") or b.get("address") or "")
        if q in addrs.lower():
            score = (2 if b.get("energy") else 0) + (1 if b.get("coordinates") else 0)
            if score > best_score:
                best, best_score = b, score
    return best


async def _epsm_validate_once(lat: float, lon: float, address: str, u_over: dict) -> Optional[float]:
    """Run ONE building through EPSM with the given per-component U-overrides;
    return its total kWh/m²·yr, or None if EPSM is unavailable/failed."""
    import anyio
    try:
        req = SimulationBatchSubmitRequest(
            country="se",
            buildings=[BatchBuildingSpec(lat=lat, lon=lon, address=address)],
            package_id="recommend",
            u_wall_override=u_over.get("Walls"),
            u_roof_override=u_over.get("Roof"),
            u_win_override=u_over.get("Windows"),
            u_floor_override=u_over.get("Floor"),
        )
        r = await submit_simulation_batch(req)
        bid = r.get("batch_id")
        if not bid:
            return None
        for _ in range(45):
            s = await simulation_batch_status(bid)
            if s.get("overall_status") in ("completed", "failed"):
                for bb in s.get("buildings", []):
                    res = bb.get("results") or {}
                    if res.get("total_kwh_m2_yr") is not None:
                        # Swedish building energy excludes household/business
                        # electricity - same rule as frontend utils/energyTotals.
                        return float(res["total_kwh_m2_yr"]) - float(res.get("lighting_kwh_m2_yr") or 0) \
                            - float(res.get("equipment_kwh_m2_yr") or 0)
                return None
            await anyio.sleep(2)
    except Exception:
        return None
    return None


async def _recommend_retrofit_impl(address: str, validate_epsm: bool = True) -> dict:
    from tools.idf import defaults as _D
    b = _resolve_building_by_address(address)
    if not b:
        return {"error": f"No Gothenburg building found matching address '{address}'."}
    coords = b.get("coordinates") or []
    if not coords:
        return {"error": f"Building '{address}' has no geometry to analyse."}
    c_lat, c_lon = _polygon_centroid(coords)
    footprint = b.get("footprint_m2") or _shoelace_m2(coords) or 0.0
    perimeter = _ring_perimeter_m(coords) or 0.0
    floors = b.get("floors") or 0
    height = b.get("height") or (floors * 3 if floors else 9)
    if not floors:
        floors = max(1, round(height / 3))
    wall_gross = (perimeter * height) if (perimeter and height) else footprint * 0.6
    WWR = 0.20
    areas = {
        "Walls":   max(1.0, wall_gross * (1 - WWR)),
        "Windows": max(1.0, wall_gross * WWR),
        "Roof":    max(1.0, footprint),
        "Floor":   max(1.0, footprint),
    }
    heated_floor = b.get("area") or (footprint * floors) or footprint or 1.0
    period = b.get("tabula_period") or _period_from_year(b.get("year"))
    d_wall, d_win = _derive_u_values(b.get("use_cat"), period)
    base_u = {
        "Walls":   b.get("tabula_u_wall") or d_wall or _D.DEFAULT_U_WALL,
        "Windows": b.get("tabula_u_win") or d_win or _D.DEFAULT_U_WIN,
        "Roof":    b.get("tabula_u_roof") or _D.DEFAULT_U_ROOF,
        "Floor":   _D.DEFAULT_U_FLOOR,
    }
    baseline_energy = b.get("energy")
    baseline_source = "EPC (energideklaration)"
    if not baseline_energy or baseline_energy <= 0:
        baseline_energy = await _epsm_validate_once(c_lat, c_lon, b.get("address") or address, {})
        baseline_source = "EPSM baseline run"
    if not baseline_energy or baseline_energy <= 0:
        return {"error": f"Could not establish a baseline energy for '{address}'."}
    baseline_energy = float(baseline_energy)

    cat = _wikells_catalogue()
    components = []
    for comp in ("Walls", "Roof", "Windows", "Floor"):
        opts = []
        for it in cat.get(comp, []):
            if it["u_value"] > base_u[comp]:
                continue  # only options that actually IMPROVE the component
            # kg CO2e per m² from Wikells Sektionsdata (A1–A3); 0 where Wikells gives none
            opts.append(OptimizeOption(code=f"{comp}:{it['code']}", label=it["description"][:60],
                                       u_value=it["u_value"], cost=round(it["cost_sek_m2"] * areas[comp]),
                                       carbon=round((it.get("co2_kg_m2") or 0.0) * areas[comp]),
                                       service_life_yr=_measure_life_yr(comp, it["description"])))
        if opts:
            components.append(OptimizeComponent(key=comp, area_m2=round(areas[comp]),
                                                baseline_u=float(base_u[comp]), options=opts))
    if not components:
        return {"error": f"'{address}' already meets or beats the catalogue U-values on every component."}

    params = OptimizeParams(f_dh=24 * 3300 / 1000, energy_price=0.8, carbon_factor_heat=0.022,
                            discount_rate=0.03, study_period_yr=50,
                            floor_area_m2=round(heated_floor, 1), baseline_total_kwh_m2_yr=round(baseline_energy, 1))
    opt = await optimize_renovation(OptimizeRequest(components=components, params=params, max_results=40))
    front = opt.get("pareto") or []
    if not front:
        return {"error": "Optimizer returned no packages for this building."}

    def describe(pt: dict) -> dict:
        measures = []
        for comp, val in pt.get("selections", {}).items():
            if not val or val.endswith("__keep__"):
                continue
            code = val.split(":", 1)[-1]
            it = next((x for x in cat.get(comp, []) if x["code"] == code), None)
            if it:
                measures.append({"component": comp, "material": it["description"], "u_value": it["u_value"]})
        red = round((baseline_energy - pt["energy_kwh_m2_yr"]) / baseline_energy * 100)
        return {"measures": measures, "energy_kwh_m2_yr": pt["energy_kwh_m2_yr"],
                "energy_reduction_pct": red, "life_cycle_cost_sek": pt["total_cost"],
                "upfront_cost_sek": pt["initial_cost"]}

    improving = [z for z in front if z["energy_kwh_m2_yr"] < baseline_energy - 0.5]
    pool = improving or front
    eff = lambda z: (baseline_energy - z["energy_kwh_m2_yr"]) / max(1, z["initial_cost"])
    cheapest = min(pool, key=lambda z: z["total_cost"])
    lowest_energy = min(front, key=lambda z: z["energy_kwh_m2_yr"])
    balanced = max(pool, key=eff)

    result = {
        "address": b.get("address"), "all_addresses": b.get("all_addresses"),
        "baseline_energy_kwh_m2_yr": round(baseline_energy, 1), "baseline_source": baseline_source,
        "building": {"year": b.get("year"), "use": b.get("use_cat"), "floors": floors,
                     "heated_area_m2": round(heated_floor), "wall_area_m2": round(areas["Walls"]),
                     "roof_area_m2": round(areas["Roof"])},
        "objective": "cost + energy",
        "options": {"cheapest": describe(cheapest), "lowest_energy": describe(lowest_energy),
                    "best_balance": describe(balanced)},
        "note": "Energy/cost are degree-day optimizer estimates; the best-balance pick is validated in EnergyPlus (EPSM).",
    }

    if validate_epsm:
        u_over = {}
        for comp, val in balanced.get("selections", {}).items():
            if not val or val.endswith("__keep__"):
                continue
            it = next((x for x in cat.get(comp, []) if x["code"] == val.split(":", 1)[-1]), None)
            if it:
                u_over[comp] = it["u_value"]
        epsm_energy = await _epsm_validate_once(c_lat, c_lon, b.get("address") or address, u_over)
        if epsm_energy is not None:
            result["options"]["best_balance"]["epsm_validated_kwh_m2_yr"] = round(epsm_energy, 1)
            result["options"]["best_balance"]["epsm_reduction_pct"] = round((baseline_energy - epsm_energy) / baseline_energy * 100)
    return result


@app.get("/api/recommend-retrofit")
async def recommend_retrofit_endpoint(address: str = Query(...), validate: bool = Query(True)):
    """Agentic 'best retrofit package for <address>' — resolves the building,
    runs the optimizer over the Wikells catalogue, returns 3 options, validates
    the balanced pick in EPSM. Sweden/Gothenburg only (cost data is Wikells)."""
    return await _recommend_retrofit_impl(address, validate)


# ── SCB household economy — median disposable income per DeSO neighborhood ────
# Tabular income (SCB statistikdatabasen table TAB6684) joined in the 3D viewer
# to the DeSO zone geometry. Keyed by DeSO code (e.g. 0114A0010) so the viewer's
# DeSO layer can colour each neighborhood. Cached in memory (data updates yearly).
_SCB_INCOME_CACHE: dict = {}


@app.get("/api/scb/deso-income")
async def scb_deso_income(year: str = Query("2024")):
    """Median equivalised disposable income (SEK thousands) per DeSO, from SCB
    TAB6684. Returns {income_by_deso: {desokod: median_tkr}, min, max, ...}."""
    if year in _SCB_INCOME_CACHE:
        return _SCB_INCOME_CACHE[year]
    import httpx
    params = {
        "lang": "en",
        "valueCodes[ContentsCode]": "000008AB",   # Median value, SEK thousands
        "valueCodes[Tid]": year,
        "valueCodes[Region]": "*",
        "outputFormat": "json-stat2",
    }
    try:
        async with httpx.AsyncClient(timeout=90) as client:
            r = await client.get("https://api.scb.se/OV0104/v2beta/api/v2/tables/TAB6684/data", params=params)
        r.raise_for_status()
        js = r.json()
    except Exception as exc:
        raise HTTPException(502, f"SCB income API unavailable: {exc}")

    index = (((js.get("dimension") or {}).get("Region") or {}).get("category") or {}).get("index") or {}
    values = js.get("value") or []
    out: dict[str, float] = {}
    for code, pos in index.items():
        if not code.endswith("_DeSO2025"):
            continue  # recent years are reported on the 2025 DeSO vintage
        v = values[pos] if isinstance(pos, int) and pos < len(values) else None
        if v is None:
            continue
        out[code[:-len("_DeSO2025")]] = round(float(v), 1)
    vals = list(out.values())
    result = {
        "indicator": "Median equivalised disposable income",
        "source": "SCB · statistikdatabasen TAB6684 · CC0 1.0",
        "year": year, "unit": "tkr (SEK thousands / yr)", "count": len(out),
        "min": min(vals) if vals else None, "max": max(vals) if vals else None,
        "income_by_deso": out,
    }
    _SCB_INCOME_CACHE[year] = result
    return result


# ── Home-page chatbot (bilingual EN/SV, grounded in the real building data) ──
#
# Claude answers questions about the Gothenburg building/EPC dataset using the
# tools below, which read the live buildings.json. It detects the user's
# language and replies in the same one. No key configured → a clear message.

def _chat_agg(sel: list) -> dict:
    from collections import Counter
    n = len(sel)
    energies = [b["energy"] for b in sel if b.get("energy")]
    classes  = [b.get("eclass") for b in sel if b.get("eclass")]
    years    = [b["year"] for b in sel if b.get("year")]
    atemp    = [b["area"] for b in sel if b.get("area")]
    return {
        "buildings":            n,
        "epc_rated":            len(classes),
        "epc_coverage_pct":     round(len(classes) / n * 100, 1) if n else 0,
        "avg_energy_kwh_m2_yr": round(sum(energies) / len(energies), 1) if energies else None,
        "energy_class_counts":  dict(Counter(classes).most_common()) if classes else {},
        "avg_year_built":       round(sum(years) / len(years)) if years else None,
        "avg_heated_area_m2":   round(sum(atemp) / len(atemp)) if atemp else None,
    }


def _chat_tool_city_overview(_args: dict) -> dict:
    d = _chat_agg(_get_buildings_list())
    d["scope"] = "All mapped buildings in central Gothenburg"
    return d


def _chat_tool_district_stats(args: dict) -> dict:
    import difflib
    from collections import Counter
    district = (args.get("district") or "").strip()
    recs = _get_buildings_list()
    want = district.casefold()
    sel = [b for b in recs if (b.get("primary_area") or "").strip().casefold() == want]
    if not sel:
        names = sorted({(b.get("primary_area") or "").strip() for b in recs if b.get("primary_area")})
        near = difflib.get_close_matches(district, names, n=5, cutoff=0.3)
        return {"error": f"No neighborhood named '{district}'.", "did_you_mean": near}
    d = _chat_agg(sel)
    d["district"] = district
    return d


def _chat_tool_list_districts(_args: dict) -> dict:
    from collections import Counter
    c = Counter((b.get("primary_area") or "").strip() for b in _get_buildings_list() if b.get("primary_area"))
    return {"districts": [{"name": k, "buildings": v} for k, v in sorted(c.items())]}


def _chat_tool_find_address(args: dict) -> dict:
    query = (args.get("query") or "").strip().casefold()
    if not query:
        return {"matches": [], "count": 0}
    out = []
    for b in _get_buildings_list():
        hay = ((b.get("address") or "") + " " + (b.get("all_addresses") or "")).casefold()
        if query in hay:
            out.append({k: b.get(k) for k in
                        ("address", "all_addresses", "eclass", "energy", "year", "use_cat", "primary_area", "area")})
            if len(out) >= 8:
                break
    return {"matches": out, "count": len(out)}


# ── Raw EPC (energideklaration) dataset introspection ────────────────────────
# The tools above answer questions about the merged buildings.json. These two let
# the assistant answer questions about the underlying Boverket EPC dataset itself
# — which FIELDS it contains and how well-populated they are (e.g. "do EPCs have
# an owner-name field?", "how many list a ventilation type?"). Backed by the
# read-only DuckDB (national EPC table, ~1.88M rows, 262 columns).
_EPC_DB_PATH = PROJECT_ROOT / "data" / "sensitivity" / "epc_sweden.duckdb"

# Human concept → real column-name substrings, so the model can ask in plain
# language. A concept that maps to NO column simply isn't in the dataset.
_EPC_FIELD_SYNONYMS = {
    "energy": ["EgiSpecifik", "Egi"], "energy class": ["EgiEnergiklass"],
    "area": ["Atemp"], "atemp": ["Atemp"], "year": ["Nybygg", "Ar"],
    "address": ["IdAdr", "IdPostnr", "IdPostort"], "cadastral": ["IdFastBet"],
    "municipality": ["IdKommun"], "ventilation": ["Vent"], "heating": ["Uppv", "Varme"],
    "cooling": ["Kyla", "Fjarrkyla"], "radon": ["Rad"], "measures": ["Atg"],
    "owner": ["agare", "ägare", "owner", "namn"], "name": ["namn", "name"],
}
_EPC_COLS_CACHE: list[str] | None = None
_EPC_ROWS_CACHE: int | None = None


def _epc_con():
    import duckdb
    # The national EPC register (~461 MB) is an optional asset — the core tool
    # runs without it (EPC facts per building live in buildings.json). Only the
    # AI-chat "ask about the national dataset" tools need it; give a clear
    # message when it isn't present in this deployment (caught by _run_tool).
    if not _EPC_DB_PATH.exists():
        raise FileNotFoundError(
            "The national EPC register (data/sensitivity/epc_sweden.duckdb) is not "
            "available in this deployment, so dataset-wide EPC questions can't be "
            "answered here. Per-building EPC data is still available."
        )
    return duckdb.connect(str(_EPC_DB_PATH), read_only=True)


def _epc_cols_rows():
    global _EPC_COLS_CACHE, _EPC_ROWS_CACHE
    if _EPC_COLS_CACHE is None:
        con = _epc_con()
        try:
            _EPC_COLS_CACHE = [c[1] for c in con.execute("PRAGMA table_info('epc')").fetchall()]
            _EPC_ROWS_CACHE = con.execute("SELECT COUNT(*) FROM epc").fetchone()[0]
        finally:
            con.close()
    return _EPC_COLS_CACHE, _EPC_ROWS_CACHE


# ── Compare a building with similar buildings in its municipality ───────────
#
# "Similar" = same EPC building category and construction era, same kommun.
# Compared on specific energy use (EgiSpecifikEnergianvandning) — the field
# buildings.json's energy_kwh_m2 comes from, so like is compared with like.
# The register has one row per address entrance and keeps old certificates, so
# rows collapse to one per certificate (FormularId) and then to the newest
# certificate (Godkand) per building (IdFastBet + IdHusnr).

# Step 2 building_use → EPC EgenByggnadsKat. Ancillary/industrial uses have no
# certificate category to compare with.
_USE_TO_EPC_KAT = {
    "bostad_flerfamilj": "Flerbostadshus",
    "bostad_enfamilj": "En- och tvåbostadshus",
    "verksamhet": "Lokalbyggnader",
    "samhalle": "Lokalbyggnader",
}
_KAT_LABEL = {"Flerbostadshus": "apartment buildings", "En- och tvåbostadshus": "one- and two-family houses",
              "Lokalbyggnader": "non-residential buildings"}
# Construction eras as used in Swedish building-stock statistics (e.g. the
# "miljonprogram" years 1961–1975 as one band), so an era is a real cohort.
_ERAS = [(0, 1930), (1931, 1945), (1946, 1960), (1961, 1975), (1976, 1985),
         (1986, 1995), (1996, 2005), (2006, 2015), (2016, 2100)]
_MIN_PEERS = 20
_PEER_CACHE: dict[str, list[tuple[str, int, float]]] = {}


def _era_of(year: int) -> tuple[int, int] | None:
    return next((e for e in _ERAS if e[0] <= year <= e[1]), None)


def _era_label(era: tuple[int, int]) -> str:
    lo, hi = era
    return f"before {hi + 1}" if lo == 0 else f"built {lo} or later" if hi >= 2100 else f"built {lo}–{hi}"


def _kommun_certificates(kommun: str) -> list[tuple[str, int, float]]:
    """(category, year, kWh/m²) for every building in the kommun, newest certificate each."""
    if kommun not in _PEER_CACHE:
        con = _epc_con()
        try:
            rows = con.execute("""
                WITH cert AS (
                  SELECT FormularId,
                         ANY_VALUE(IdFastBet) AS fb, ANY_VALUE(IdHusnr) AS hus,
                         TRIM(ANY_VALUE(EgenByggnadsKat)) AS kat, MIN(EgenNybyggAr) AS yr,
                         MIN(EgiSpecifikEnergianvandning) AS e, MAX(Godkand) AS d
                  FROM epc
                  WHERE IdKommun = ? AND EgiSpecifikEnergianvandning BETWEEN 1 AND 1000
                  GROUP BY FormularId
                ), newest AS (
                  SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY COALESCE(fb, CAST(FormularId AS VARCHAR)), hus ORDER BY d DESC) AS rn
                  FROM cert
                )
                SELECT kat, yr, e FROM newest WHERE rn = 1 AND kat IS NOT NULL AND yr IS NOT NULL
            """, [kommun]).fetchall()
        finally:
            con.close()
        _PEER_CACHE[kommun] = [(k, int(y), float(e)) for k, y, e in rows]
    return _PEER_CACHE[kommun]


def _quantile(sorted_vals: list[float], q: float) -> float:
    i = (len(sorted_vals) - 1) * q
    lo = int(i)
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (i - lo)


class PeerBuilding(BaseModel):
    key: str
    building_use: Optional[str] = None
    year: Optional[int] = None
    energy_kwh_m2: Optional[float] = None


class PeerRequest(BaseModel):
    city_id: str = "gothenburg"
    buildings: list[PeerBuilding]


@app.post("/api/benchmark/epc-peers")
async def epc_peers(req: PeerRequest):
    """Where each building's energy use falls among similar buildings in its
    municipality (same EPC category and construction era). Per building: the
    group, its size, quartiles, and the share of the group using MORE energy
    per m² than this building. A building that can't be compared says why."""
    kommun = (_se_cities().get(req.city_id) or {}).get("kommun") or "Göteborg"
    try:
        certs = await run_in_threadpool(_kommun_certificates, kommun)
    except FileNotFoundError as exc:
        raise HTTPException(503, str(exc))

    out = []
    for b in req.buildings:
        kat = _USE_TO_EPC_KAT.get(b.building_use or "")
        era = _era_of(b.year) if b.year else None
        base = {"key": b.key}
        if b.energy_kwh_m2 is None:
            out.append({**base, "reason": "no_energy"}); continue
        if not kat:
            out.append({**base, "reason": "no_category"}); continue
        if not era:
            out.append({**base, "reason": "no_year"}); continue
        peers = sorted(e for k, y, e in certs if k == kat and era[0] <= y <= era[1])
        group = {"kommun": kommun, "category": kat, "category_label": _KAT_LABEL[kat],
                 "era": list(era), "era_label": _era_label(era)}
        if len(peers) < _MIN_PEERS:
            out.append({**base, "reason": "too_few_peers", "group": group, "n": len(peers)}); continue
        e = b.energy_kwh_m2
        higher = sum(1 for v in peers if v > e)
        ties = sum(1 for v in peers if v == e)
        out.append({**base, "group": group, "n": len(peers),
                    "p10": round(_quantile(peers, 0.10), 1), "p25": round(_quantile(peers, 0.25), 1),
                    "median": round(_quantile(peers, 0.5), 1), "p75": round(_quantile(peers, 0.75), 1),
                    "p90": round(_quantile(peers, 0.90), 1),
                    # Half the ties count as "using more", so equal values sit mid-way.
                    "share_using_more_pct": round(100 * (higher + ties / 2) / len(peers))})
    return {"source": "Boverket energy performance certificates (national register), newest certificate per building",
            "metric": "specific energy use, kWh/m² Atemp per year", "kommun": kommun, "results": out}


# Current heating system per building, inferred from the EPC's delivered-energy-
# per-carrier columns (the dominant carrier wins). Maps EPC column groups → a
# friendly system name that matches the HVAC catalogue in the renovation step.
_HEATING_GROUPS: dict[str, list[str]] = {
    "District heating":        ["EgiFjarrvarme"],
    "Ground-source heat pump": ["EgiPumpMark"],
    "Air-water heat pump":     ["EgiPumpLuftVatten"],
    "Air-air heat pump":       ["EgiPumpLuftLuft"],
    "Exhaust-air heat pump":   ["EgiPumpFranluft"],
    "Direct electric":         ["EgiElDirekt", "EgiElVatten", "EgiElLuft"],
    "Wood / biofuel":          ["EgiVed", "EgiFlis", "EgiOvrBiobransle"],
    "Oil":                     ["EgiOlja"],
    "Gas":                     ["EgiGas"],
    "Solar thermal":           ["EgiSolvarme"],
}


class EpcHeatingRequest(BaseModel):
    addresses: list[str]
    city_id: str | None = None   # Swedish city (tools/se/se_cities.py); default Gothenburg


@app.post("/api/epc/heating")
def epc_heating(req: EpcHeatingRequest):
    """Infer each building's CURRENT heating system from the Boverket EPC
    (energideklaration): the dominant delivered-energy carrier. Joined by street
    address (Gothenburg). Returns { address: {system} | null }. Degrades to empty
    when the national EPC register isn't present in this deployment."""
    import re as _re
    norm = lambda s: _re.sub(r"\s+", "", (s or "").lower())
    wanted: dict[str, str] = {}
    for a in (req.addresses or []):
        n = norm(a)
        if n:
            wanted.setdefault(n, a)
    if not wanted:
        return {"results": {}, "available": True}
    try:
        con = _epc_con()
    except FileNotFoundError:
        return {"results": {}, "available": False}

    # Declarations from 2019 on leave the old per-carrier columns empty and give
    # the space-heating energy per carrier as "<column>UPPV" instead (hot water
    # separately as *VV). Read both, so newer certificates get a system too.
    have = {r[0] for r in con.execute("DESCRIBE epc").fetchall()}
    groups = {label: [c for base in cols for c in (base, base + "UPPV") if c in have]
              for label, cols in _HEATING_GROUPS.items()}
    all_cols = [c for cols in groups.values() for c in cols]
    # Space heating per m² (2026-12-01, user: compare heating with heating): the
    # declaration's "Energianvändning för uppvärmning" per carrier (*UPPV, 2019+
    # declarations) summed and divided by Atemp. Bought energy as declared: for a
    # heat pump that is the electricity it uses, not the heat it delivers.
    uppv_cols = [c for c in sorted(have) if c.endswith("UPPV")]
    extra_cols = uppv_cols + (["EgenAtemp"] if "EgenAtemp" in have else [])
    all_cols = all_cols + [c for c in extra_cols if c not in all_cols]
    col_sql = ", ".join(f'"{c}"' for c in all_cols)
    keys = list(wanted.keys())
    placeholders = ", ".join(["?"] * len(keys))
    sql = (
        f"SELECT lower(regexp_replace(IdAdr, '\\s+', '', 'g')) AS k, {col_sql}, CAST(Godkand AS VARCHAR) AS godkand "
        f"FROM epc WHERE IdKommun = ? "
        f"AND lower(regexp_replace(IdAdr, '\\s+', '', 'g')) IN ({placeholders})"
    )
    kommun = (_se_cities().get(req.city_id or "gothenburg") or {}).get("kommun") or "Göteborg"
    try:
        rows = con.execute(sql, [kommun, *keys]).fetchall()
    finally:
        con.close()

    idx = {c: i + 1 for i, c in enumerate(all_cols)}  # row[0] is the normalised key
    best: dict[str, tuple[str, float]] = {}
    # Newest declaration per address: its approval (Godkand) is the issue date and
    # a Swedish energideklaration is valid 10 years, so that gives the expiry.
    issued: dict[str, str] = {}
    for row in rows:
        g = (row[-1] or "")[:10]
        if g and g > issued.get(row[0], ""):
            issued[row[0]] = g
    for row in rows:
        k = row[0]
        group_energy: dict[str, float] = {}
        for label, cols in groups.items():
            tot = 0.0
            for c in cols:
                v = row[idx[c]]
                try:
                    tot += float(str(v).replace(",", ".")) if v is not None else 0.0
                except (TypeError, ValueError):
                    pass
            if tot > 0:
                group_energy[label] = tot
        if not group_energy:
            continue
        label = max(group_energy, key=lambda x: group_energy[x])
        energy = group_energy[label]
        if k not in best or energy > best[k][1]:  # keep the record with the most heat energy
            best[k] = (label, energy)

    # Space heating from the newest declaration per address that splits it out.
    def _num(v) -> float:
        try:
            return float(str(v).replace(",", ".")) if v is not None else 0.0
        except (TypeError, ValueError):
            return 0.0
    heat: dict[str, tuple[str, float, bool]] = {}   # k -> (godkand, kWh/m², mostly heat pump)
    if uppv_cols and "EgenAtemp" in idx:
        for row in rows:
            k, g = row[0], (row[-1] or "")[:10]
            parts = {c: _num(row[idx[c]]) for c in uppv_cols}
            tot, atemp = sum(parts.values()), _num(row[idx["EgenAtemp"]])
            if tot <= 0 or atemp <= 0:
                continue
            hp = sum(v for c, v in parts.items() if c.startswith("EgiPump")) > tot / 2
            if k not in heat or g > heat[k][0]:
                heat[k] = (g, round(tot / atemp, 1), hp)

    def _plus10(d: str) -> str:
        try:
            dt = datetime.date.fromisoformat(d)
            try:
                return dt.replace(year=dt.year + 10).isoformat()
            except ValueError:            # 29 February
                return dt.replace(year=dt.year + 10, day=28).isoformat()
        except ValueError:
            return ""

    results = {
        orig: ({"system": best[n][0] if n in best else None,
                "issued": issued.get(n), "expires": _plus10(issued[n]) if n in issued else None,
                "heating_kwh_m2": heat[n][1] if n in heat else None,
                "heating_is_heat_pump_el": heat[n][2] if n in heat else None}
               if (n in best or n in issued) else None)
        for n, orig in wanted.items()
    }
    return {"results": results, "available": True}


def _chat_tool_epc_dataset_info(_args: dict) -> dict:
    cols, rows = _epc_cols_rows()
    con = _epc_con()
    try:
        declarations = con.execute("SELECT COUNT(DISTINCT FormularId) FROM epc").fetchone()[0]
    finally:
        con.close()
    return {
        "source": "Boverket energideklaration (EPC) register — national Sweden dataset",
        "total_epc_records": rows,
        "distinct_declarations": declarations,
        "total_columns": len(cols),
        "available_fields": {
            "specific energy use (kWh/m²/yr)": "EgiSpecifikEnergianvandning",
            "energy class A–G": "EgiEnergiklass",
            "heated floor area ATEMP (m²)": "EgenAtemp",
            "build year": "EgenNybyggAr",
            "street address": "IdAdr", "postcode": "IdPostnr", "municipality": "IdKommun",
            "cadastral (fastighetsbeteckning)": "IdFastBet", "house number": "IdHusnr",
            "ventilation type": "VentTyp*", "improvement proposals": "AtgForslag*",
        },
        "not_included": [
            "owner name (ägarens namn) — no owner/person-name field exists (Boverket omits personal data)",
            "any personal / contact data",
        ],
        "note": "Use search_epc_fields to check whether a specific field exists and how many records populate it.",
    }


def _chat_tool_search_epc_fields(args: dict) -> dict:
    cols, rows = _epc_cols_rows()
    kw = (args.get("keyword") or "").strip()
    if not kw:
        return {"error": "keyword required"}
    needles = [kw.lower()] + [s.lower() for s in _EPC_FIELD_SYNONYMS.get(kw.lower(), [])]
    matched = sorted({c for c in cols for n in needles if n in c.lower()})
    if not matched:
        return {
            "keyword": kw, "matched_columns": [], "total_epc_records": rows,
            "answer": f"No EPC field matches '{kw}'. This dataset does not include that information "
                      f"(it has {len(cols)} fields, none related to '{kw}').",
        }
    con = _epc_con()
    out = []
    try:
        for c in matched[:12]:
            nn = con.execute(f'SELECT COUNT("{c}") FROM epc').fetchone()[0]
            out.append({"column": c, "records_with_value": nn, "coverage_pct": round(nn / rows * 100, 1)})
    finally:
        con.close()
    return {"keyword": kw, "total_epc_records": rows, "matched_columns": out}


def _chat_median(xs):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    n = len(xs); m = n // 2
    return xs[m] if n % 2 else round((xs[m - 1] + xs[m]) / 2)


def _addr_building(a: str) -> str:
    """Collapse an address to its street + house number (drop the entrance letter),
    so 'Stockholmsgatan 40R' and 'Stockholmsgatan 40B' count as one building."""
    import re
    a = (a or "").strip().lower()
    mt = re.match(r"^(.*?\d+)", a)
    return mt.group(1).strip() if mt else a


def _chat_tool_booli_sales(args: dict) -> dict:
    """Booli housing SALES market (for-sale / sold / upcoming) for Gothenburg."""
    import sqlite3
    path = PROJECT_ROOT / "booli_listings.db"
    if not path.exists():
        return {"error": "Booli sales data is not available in this deployment."}
    area = (args.get("area") or "").strip().lower()
    con = sqlite3.connect(str(path)); con.row_factory = sqlite3.Row
    try:
        rows = con.execute("SELECT * FROM listings").fetchall()
    finally:
        con.close()
    if area:
        rows = [r for r in rows if area in ((r["area_name"] or "").lower())]
    if not rows:
        return {"source": "Booli housing sales (Gothenburg)", "area_filter": area or None,
                "total_listings": 0,
                "note": (f"No Booli listings match area '{area}'." if area else "No Booli listings.")}
    col = lambda k: [r[k] for r in rows if r[k] is not None]
    status = {}
    for r in rows:
        status[r["status"]] = status.get(r["status"], 0) + 1
    areas: dict = {}
    for r in rows:
        areas[r["area_name"] or "?"] = areas.get(r["area_name"] or "?", 0) + 1
    sold_prices = col("sold_price"); list_prices = col("list_price"); sqm = col("sqm_price")
    dates = [r["sold_date"] for r in rows if r["sold_date"]]
    avg = lambda xs: round(sum(xs) / len(xs)) if xs else None
    return {
        "source": "Booli — housing FOR-SALE / SOLD / UPCOMING listings in Gothenburg (weekly scrape)",
        "area_filter": area or None,
        "total_listings": len(rows),
        "distinct_buildings": len({_addr_building(r["address"]) for r in rows}),
        "distinct_addresses": len({(r["address"] or "").strip().lower() for r in rows}),
        "status_breakdown": status,
        "sold_count": len(sold_prices),
        "avg_sold_price_sek": avg(sold_prices), "median_sold_price_sek": _chat_median(sold_prices),
        "avg_list_price_sek": avg(list_prices),
        "avg_price_per_m2_sek": avg(sqm),
        "avg_living_area_m2": round(sum(col("living_area_m2")) / len(col("living_area_m2")), 1) if col("living_area_m2") else None,
        "sold_date_range": [min(dates), max(dates)] if dates else None,
        "top_areas": sorted(areas.items(), key=lambda x: -x[1])[:8],
        "note": "Each listing is one apartment/property; distinct_buildings = unique street+number addresses.",
    }


def _chat_tool_boplats_rentals(args: dict) -> dict:
    """Boplats first-hand RENTAL market (Gothenburg municipal queue)."""
    import sqlite3
    path = PROJECT_ROOT / "boplats_apartments.db"
    if not path.exists():
        return {"error": "Boplats rental data is not available in this deployment."}
    area = (args.get("area") or "").strip().lower()
    con = sqlite3.connect(str(path)); con.row_factory = sqlite3.Row
    try:
        rows = con.execute("SELECT * FROM apartments").fetchall()
    finally:
        con.close()
    if area:
        rows = [r for r in rows if area in ((r["area_name"] or "").lower()) or area in ((r["address"] or "").lower())]
    if not rows:
        return {"source": "Boplats rentals (Gothenburg)", "area_filter": area or None, "total_listings": 0,
                "note": (f"No Boplats listings match '{area}'." if area else "No Boplats listings.")}
    col = lambda k: [r[k] for r in rows if r[k] is not None]
    rents = col("rent_sek"); sizes = col("size_m2")
    rpm = [r["rent_sek"] / r["size_m2"] for r in rows if r["rent_sek"] and r["size_m2"]]
    rooms: dict = {}
    for r in rows:
        rooms[r["rooms"]] = rooms.get(r["rooms"], 0) + 1
    avg = lambda xs: round(sum(xs) / len(xs)) if xs else None
    return {
        "source": "Boplats — first-hand RENTAL listings in Gothenburg (daily scrape)",
        "area_filter": area or None,
        "total_listings": len(rows),
        "distinct_addresses": len({(r["address"] or "").strip().lower() for r in rows}),
        "avg_rent_sek_month": avg(rents), "median_rent_sek_month": _chat_median(rents),
        "avg_size_m2": round(sum(sizes) / len(sizes), 1) if sizes else None,
        "avg_rent_per_m2_month": avg(rpm),
        "rooms_distribution": {str(k): v for k, v in sorted(rooms.items(), key=lambda x: (x[0] is None, x[0]))},
        "note": "Boplats is the municipal first-hand rental queue for Gothenburg.",
    }


def _chat_tool_list_datasets(_args: dict) -> dict:
    return {
        "datasets": [
            {"name": "Buildings & EPC", "desc": "~92,973 mapped Gothenburg buildings; ~17,300 with Boverket EPC (energy class, kWh/m²/yr, area, year).",
             "tools": ["get_city_overview", "get_district_stats", "list_districts", "find_buildings_by_address", "get_epc_dataset_info", "search_epc_fields"]},
            {"name": "Booli — housing sales", "desc": "For-sale / sold / upcoming apartment & house listings from Booli (prices, price/m², area, rooms, sold date).",
             "tools": ["get_booli_sales"]},
            {"name": "Boplats — rentals", "desc": "First-hand rental listings from Gothenburg's municipal queue (rent, size, rooms, area).",
             "tools": ["get_boplats_rentals"]},
            {"name": "Neighborhoods (primärområden)", "desc": "Official Gothenburg neighborhoods with building counts.",
             "tools": ["list_districts", "get_district_stats"]},
            {"name": "SCB — Statistics Sweden", "desc": "Statistical map layers: population grid (by age/sex), DeSO/RegSO zones, urban/small settlements, green areas, workplace/business/retail zones, holiday cottages, 1 km reference grid.",
             "tools": ["get_scb_datasets"]},
        ],
        "note": "Traffic and urban analysis / space syntax are explored on the 3D map, not via this chat yet.",
    }


def _chat_tool_scb_datasets(_args: dict) -> dict:
    """Describe the Statistics Sweden (SCB) statistical map layers. Per-cell/zone
    VALUES are served live from the SCB WFS and viewed on the 3D map; this lists
    what datasets exist and their coverage."""
    return {
        "source": "Statistics Sweden (SCB) · CC0 1.0 · geodata.scb.se (live WFS)",
        "how_to_view": "3D viewer → Statistics section → toggle a layer; hover a cell/zone for its values.",
        "note": "Individual per-cell VALUES (e.g. one grid cell's population) are fetched live from SCB and shown on the map. This chat lists the datasets and their coverage; it does not compute individual cell values yet.",
        "layers": [
            {"name": "Population Grid (Befolkning)", "unit": "1×1 km grid", "contains": "Population totals by sex and five-year age bands (0–4 … 100+), all Sweden.", "years": "2015–2025"},
            {"name": "DeSO Zones", "unit": "~5,900 areas", "contains": "Demographic Statistical Areas — Sweden's primary socioeconomic unit.", "years": "2018, 2025"},
            {"name": "RegSO Zones", "contains": "Regional Statistical Areas (aggregated DeSO) for regional comparison.", "years": "2020, 2025"},
            {"name": "Urban Areas (Tätorter)", "contains": "Built-up areas ≥200 inhabitants; population + area.", "years": "1980–2023"},
            {"name": "Small Settlements (Småorter)", "contains": "Built-up areas 50–199 inhabitants.", "years": "1990–2023"},
            {"name": "Green Areas", "contains": "Urban parks/forests/recreation within tätort; size in hectares.", "years": "2010–2020"},
            {"name": "Workplace Zones", "contains": "Zones around workplace concentrations (commuting / labour market).", "years": "2000–2010"},
            {"name": "Business Zones (Verksamhetsområden)", "contains": "Industrial / commercial activity areas.", "years": "2015–2020"},
            {"name": "Retail Zones (Handelsområden)", "contains": "Concentrated retail areas / shopping centres.", "years": "2015–2020"},
            {"name": "Holiday Cottages (Fritidshusområden)", "contains": "Seasonal / holiday dwelling concentrations.", "years": "2000–2020"},
            {"name": "Statistical Grid (1 km)", "contains": "SWEREF99TM 1×1 km reference grid — framework for all SCB grid statistics.", "years": "current"},
        ],
    }


async def _chat_tool_recommend_retrofit(args: dict) -> dict:
    address = (args.get("address") or "").strip()
    if not address:
        return {"error": "address required"}
    return await _recommend_retrofit_impl(address, validate_epsm=True)


_CHAT_TOOLS = [
    {"name": "get_city_overview",
     "description": "Overall statistics for all mapped buildings in central Gothenburg: total count, EPC-rated count and coverage, average specific energy use, energy-class distribution, average build year and heated area.",
     "input_schema": {"type": "object", "properties": {}, "required": []}},
    {"name": "get_district_stats",
     "description": "Statistics for one Gothenburg neighborhood (primärområde) such as Majorna, Lindholmen, Gamlestaden, Askim. Returns building count, EPC-rated count/coverage, average specific energy use (kWh/m²/yr), energy-class distribution, average build year and heated floor area.",
     "input_schema": {"type": "object", "properties": {"district": {"type": "string", "description": "Neighborhood name"}}, "required": ["district"]}},
    {"name": "list_districts",
     "description": "List every Gothenburg neighborhood (primärområde) with its building count.",
     "input_schema": {"type": "object", "properties": {}, "required": []}},
    {"name": "find_buildings_by_address",
     "description": "Find buildings whose street address (any entrance) matches a query. Returns EPC class, specific energy use, build year, use type, neighborhood and heated area for each match.",
     "input_schema": {"type": "object", "properties": {"query": {"type": "string", "description": "Street/address text to search for"}}, "required": ["query"]}},
    {"name": "get_epc_dataset_info",
     "description": "Describe the raw Boverket EPC (energideklaration) dataset itself: total records, distinct declarations, which FIELDS it contains and which are NOT included (e.g. owner name is not present). Use this for questions about what data an EPC holds or what fields the dataset has.",
     "input_schema": {"type": "object", "properties": {}, "required": []}},
    {"name": "search_epc_fields",
     "description": "Check whether the EPC dataset contains a given kind of field and how many records populate it. Give a keyword/concept (e.g. 'owner name', 'ventilation', 'radon', 'cooling', 'energy class'); returns the matching EPC columns with their record counts and coverage %, or states clearly that no such field exists. Use this to answer 'how many EPCs have X' or 'do EPCs include X' questions.",
     "input_schema": {"type": "object", "properties": {"keyword": {"type": "string", "description": "Field concept to look for, e.g. 'owner name', 'ventilation', 'radon'"}}, "required": ["keyword"]}},
    {"name": "get_booli_sales",
     "description": "Housing SALES market from Booli for Gothenburg: for-sale / sold / upcoming apartment & house listings — counts, sold vs list prices, price per m², living area, and top neighborhoods. Optional 'area' filters to one neighborhood (e.g. Majorna, Johanneberg, Kviberg). Use for ANY question about property prices, sales, what's for sale, or the housing market.",
     "input_schema": {"type": "object", "properties": {"area": {"type": "string", "description": "Optional neighborhood/area name to filter by"}}, "required": []}},
    {"name": "get_boplats_rentals",
     "description": "Rental market from Boplats (Gothenburg's municipal first-hand rental queue): listing count, average/median monthly rent, rent per m², apartment size, room distribution, by area. Optional 'area' filter. Use for ANY question about rents, rentals, or the rental market.",
     "input_schema": {"type": "object", "properties": {"area": {"type": "string", "description": "Optional neighborhood/area name to filter by"}}, "required": []}},
    {"name": "get_scb_datasets",
     "description": "List the Statistics Sweden (SCB) statistical map layers available: population grid (by sex/age), DeSO/RegSO zones, urban & small settlements, green areas, workplace/business/retail zones, holiday cottages, and the 1 km reference grid — with what each contains, coverage years and source. Use for questions about SCB statistics, demographics, population, settlements, land use, or what statistical layers exist. NOTE: individual per-cell VALUES are viewed live on the 3D map, not computed here.",
     "input_schema": {"type": "object", "properties": {}, "required": []}},
    {"name": "recommend_retrofit",
     "description": "Recommend the BEST renovation / retrofit package for a building by street address in Gothenburg, optimizing cost and energy. Resolves the building, searches the Wikells material catalogue with the degree-day optimizer, and returns THREE options — cheapest, lowest-energy (deepest), and best cost-energy balance — each with its measures, U-values, energy-reduction % and cost; the balanced pick is validated in EnergyPlus (EPSM). Use for ANY 'what is the best retrofit / renovation package for <address>' question. Takes ~15–30 s (runs a real simulation). Sweden/Gothenburg only.",
     "input_schema": {"type": "object", "properties": {"address": {"type": "string", "description": "Street address, e.g. 'Mandolingatan 22' or just 'Mandolingatan'"}}, "required": ["address"]}},
    {"name": "list_datasets",
     "description": "List every dataset this assistant can query (buildings/EPC, Booli housing sales, Boplats rentals, neighborhoods, SCB statistics) and which tool answers each. Use when the user asks what data is available or what you can answer.",
     "input_schema": {"type": "object", "properties": {}, "required": []}},
]

_CHAT_TOOL_IMPL = {
    "get_city_overview":         _chat_tool_city_overview,
    "get_district_stats":        _chat_tool_district_stats,
    "list_districts":            _chat_tool_list_districts,
    "find_buildings_by_address": _chat_tool_find_address,
    "get_epc_dataset_info":      _chat_tool_epc_dataset_info,
    "search_epc_fields":         _chat_tool_search_epc_fields,
    "get_booli_sales":           _chat_tool_booli_sales,
    "get_boplats_rentals":       _chat_tool_boplats_rentals,
    "get_scb_datasets":          _chat_tool_scb_datasets,
    "recommend_retrofit":        _chat_tool_recommend_retrofit,
    "list_datasets":             _chat_tool_list_datasets,
}

_CHAT_SYSTEM = (
    "You are the assistant for the Project Planning Guide — a building-energy and "
    "retrofit planning dashboard for Gothenburg, Sweden. You help users understand "
    "the building stock and its energy data.\n\n"
    "Data context:\n"
    "- ~92,973 mapped buildings in central Gothenburg (geometry from EUBUCCO/OSM).\n"
    "- Energy Performance Certificates (EPC = energideklaration, from Boverket) cover "
    "~17,300 buildings: specific energy use (kWh/m²/yr), energy class A–G, heated floor "
    "area (ATEMP), and build year.\n"
    "- Buildings are grouped into official neighborhoods (primärområden) such as Majorna, "
    "Lindholmen, Gamlestaden, Askim.\n"
    "- Construction U-values come from TABULA archetypes.\n"
    "- The underlying national Boverket EPC register (~1.88M records) can be inspected for "
    "which FIELDS it contains and their coverage (get_epc_dataset_info, search_epc_fields). "
    "It has energy, class, area, year, address, cadastral and technical fields, but NO "
    "owner-name or personal-data fields.\n"
    "- Booli housing SALES: apartment & house listings scraped from Booli (for-sale / sold / "
    "upcoming) with prices, price per m², area, rooms and sold date — query with get_booli_sales.\n"
    "- Boplats RENTALS: first-hand rental listings from Gothenburg's municipal queue (monthly "
    "rent, size, rooms, area) — query with get_boplats_rentals.\n"
    "- SCB (Statistics Sweden) statistical layers: population grid (by sex/age), DeSO/RegSO "
    "zones, urban & small settlements, green areas, workplace/business/retail zones, holiday "
    "cottages, the 1 km reference grid — describe them with get_scb_datasets (individual "
    "per-cell values are viewed live on the 3D map, not computed in chat).\n"
    "- Retrofit recommendation: for 'best renovation / retrofit package for <address>' questions, "
    "use recommend_retrofit — it resolves the building, runs the optimizer over the Wikells "
    "material catalogue and returns THREE options (cheapest / lowest-energy / best cost-energy "
    "balance), with the balanced pick validated in EnergyPlus. Present ALL THREE with each one's "
    "energy reduction % and cost, and note which is EPSM-validated.\n"
    "- Call list_datasets if you're unsure which datasets exist.\n\n"
    "Rules:\n"
    "- ALWAYS use the tools to get real numbers. NEVER invent or guess statistics.\n"
    "- For questions about what an EPC/energideklaration contains, which fields exist, or "
    "'how many EPCs have <field>', use get_epc_dataset_info and search_epc_fields rather "
    "than declining — even if the field turns out not to exist, confirm that via the tool.\n"
    "- Detect the user's language (English or Swedish) and reply in THAT SAME language: "
    "a Swedish question gets a Swedish answer, an English question gets an English answer.\n"
    "- Be concise and friendly; give numbers with brief context.\n"
    "- If a neighborhood is not found, offer the closest matches the tool suggests.\n"
    "- You answer about this Gothenburg dataset — the building/energy stock, the Booli housing-"
    "sales market, the Boplats rental market, and its neighborhoods — plus how to use the "
    "dashboard. If you're unsure whether something is covered, call list_datasets rather than "
    "declining. For questions truly outside this data, politely say so in the user's language."
)


class ChatTurn(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatTurn]


async def _run_tool(name: str, args: dict) -> dict:
    import inspect
    impl = _CHAT_TOOL_IMPL.get(name)
    if not impl:
        return {"error": "unknown tool"}
    try:
        res = impl(args)
        if inspect.isawaitable(res):   # async tools (e.g. recommend_retrofit) are awaited
            res = await res
        return res
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


async def _chat_openai(turns: list, key: str) -> dict:
    """ChatGPT (OpenAI) function-calling loop over the building-data tools."""
    import httpx
    headers = {"Authorization": f"Bearer {key}", "content-type": "application/json"}
    tools = [{"type": "function",
              "function": {"name": t["name"], "description": t["description"],
                           "parameters": t["input_schema"]}} for t in _CHAT_TOOLS]
    msgs: list = [{"role": "system", "content": _CHAT_SYSTEM}] + turns
    async with httpx.AsyncClient(timeout=60) as client:
        for _ in range(6):
            payload = {"model": "gpt-4o", "messages": msgs, "tools": tools, "temperature": 0.2}
            r = await client.post("https://api.openai.com/v1/chat/completions", headers=headers, json=payload)
            data = r.json()
            if "error" in data:
                return {"configured": True, "reply": f"Sorry, the assistant hit an error: {data['error'].get('message', '')}"}
            msg = data["choices"][0]["message"]
            msgs.append(msg)
            calls = msg.get("tool_calls")
            if calls:
                for tc in calls:
                    fn = tc["function"]["name"]
                    try:
                        a = json.loads(tc["function"].get("arguments") or "{}")
                    except Exception:  # noqa: BLE001
                        a = {}
                    msgs.append({"role": "tool", "tool_call_id": tc["id"],
                                 "content": json.dumps(await _run_tool(fn, a), ensure_ascii=False)})
                continue
            return {"configured": True, "reply": (msg.get("content") or "…").strip()}
    return {"configured": True, "reply": "Sorry, I couldn't complete that — please try rephrasing."}


async def _chat_anthropic(turns: list, key: str) -> dict:
    """Claude tool-use loop (fallback when only ANTHROPIC_API_KEY is set)."""
    import httpx
    headers = {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json"}
    conv: list = list(turns)
    async with httpx.AsyncClient(timeout=60) as client:
        for _ in range(6):
            payload = {"model": "claude-sonnet-4-5", "max_tokens": 1024,
                       "system": _CHAT_SYSTEM, "tools": _CHAT_TOOLS, "messages": conv}
            r = await client.post("https://api.anthropic.com/v1/messages", headers=headers, json=payload)
            data = r.json()
            if data.get("type") == "error" or "content" not in data:
                return {"configured": True, "reply": f"Sorry, the assistant hit an error: {data.get('error', {}).get('message', 'unknown error')}"}
            content = data["content"]
            conv.append({"role": "assistant", "content": content})
            if data.get("stop_reason") == "tool_use":
                results = [{"type": "tool_result", "tool_use_id": b.get("id"),
                            "content": json.dumps(await _run_tool(b.get("name"), b.get("input", {})), ensure_ascii=False)}
                           for b in content if b.get("type") == "tool_use"]
                conv.append({"role": "user", "content": results})
                continue
            text = "".join(b.get("text", "") for b in content if b.get("type") == "text")
            return {"configured": True, "reply": text.strip() or "…"}
    return {"configured": True, "reply": "Sorry, I couldn't complete that — please try rephrasing."}


@app.post("/api/chat")
async def chat(req: ChatRequest):
    """Bilingual, data-grounded chatbot. Prefers ChatGPT (OPENAI_API_KEY),
    falls back to Claude (ANTHROPIC_API_KEY). Returns {reply, configured}."""
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()
    anthropic_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    turns = [{"role": m.role, "content": m.content}
             for m in req.messages if m.role in ("user", "assistant") and m.content]
    if not turns or turns[-1]["role"] != "user":
        raise HTTPException(400, "The last message must be from the user.")
    if not openai_key and not anthropic_key:
        return {"configured": False,
                "reply": "The assistant isn't configured yet — add OPENAI_API_KEY (or ANTHROPIC_API_KEY) "
                         "to the backend .env to enable it. / Assistenten är inte konfigurerad ännu — lägg "
                         "till OPENAI_API_KEY (eller ANTHROPIC_API_KEY) i backend-.env för att aktivera den."}
    try:
        if openai_key:
            return await _chat_openai(turns, openai_key)
        return await _chat_anthropic(turns, anthropic_key)
    except Exception as e:  # noqa: BLE001
        return {"configured": True, "reply": f"Sorry, the assistant is unavailable right now ({e})."}


# ── Live electricity spot price (day-ahead) ─────────────────────────────────
#
# Sweden: elprisetjustnu.se — a free, no-auth JSON feed of Nord Pool day-ahead
# spot prices per bidding zone (Gothenburg = SE3). Fields per hour:
#   { "SEK_per_kWh": .., "EUR_per_kWh": .., "EXR": .., "time_start", "time_end" }
# Prices are the raw spot (excl. VAT, grid fee, tax) — the marginal energy price
# the optimizer needs for operating-cost discounting.

_ENERGY_PRICE_CACHE: dict = {}   # (country, date) -> payload


# UK: Octopus Energy's public, no-auth API. Tariffs are priced per GSP group
# (the 14 electricity distribution regions); Rotherham's S60/S61/S65 postcodes
# are all group "_M" (Yorkshire), verified via /industry/grid-supply-points.
_OCTOPUS = "https://api.octopus.energy/v1"
_UK_REGION_NAMES = {
    "A": "Eastern England", "B": "East Midlands", "C": "London", "D": "Merseyside & North Wales",
    "E": "West Midlands", "F": "North Eastern England", "G": "North Western England",
    "H": "Southern England", "J": "South Eastern England", "K": "South Wales",
    "L": "South Western England", "M": "Yorkshire", "N": "Southern Scotland", "P": "Northern Scotland",
}
_UK_CITY_POSTCODE = {"rotherham": "S60 2QB", "london": "WC1H 9DP"}
_OCTOPUS_CACHE: dict = {}  # key -> (fetched_at, value)


async def _octopus_get(client, path: str, params: dict | None = None, ttl: int = 1800):
    import time
    key = (path, tuple(sorted((params or {}).items())))
    hit = _OCTOPUS_CACHE.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    r = await client.get(f"{_OCTOPUS}{path}", params=params)
    r.raise_for_status()
    data = r.json()
    _OCTOPUS_CACHE[key] = (time.time(), data)
    return data


def _current_rate(rows: list, now_iso: str, payment: str = "DIRECT_DEBIT") -> tuple[dict | None, dict | None]:
    """(rate in force now, next scheduled rate) for one payment method. The API
    lists future rates first (e.g. next quarter's price cap once announced)."""
    rows = [r for r in rows if r.get("payment_method") in (payment, None)]
    current = next((r for r in rows if r["valid_from"] <= now_iso and (r.get("valid_to") is None or r["valid_to"] > now_iso)), None)
    future = sorted((r for r in rows if r["valid_from"] > now_iso), key=lambda r: r["valid_from"])
    return current, (future[0] if future else None)


async def _uk_energy_price(postcode: str | None, city: str | None) -> dict:
    import httpx
    from datetime import datetime, timezone

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    pc = (postcode or _UK_CITY_POSTCODE.get((city or "rotherham").lower()) or "S60 2QB").replace(" ", "").upper()
    async with httpx.AsyncClient(timeout=15) as client:
        gsp = await _octopus_get(client, "/industry/grid-supply-points/", {"postcode": pc}, ttl=86400)
        group = ((gsp.get("results") or [{}])[0].get("group_id") or "_M").lstrip("_")

        products = (await _octopus_get(client, "/products/", {"brand": "OCTOPUS_ENERGY", "is_business": "false", "page_size": 100}, ttl=86400))["results"]
        def newest(pred):
            cands = [p for p in products if pred(p)]
            return max(cands, key=lambda p: p["available_from"])["code"] if cands else None
        agile = newest(lambda p: p["code"].startswith("AGILE-") and "OUTGOING" not in p["code"])
        flexible = newest(lambda p: p["code"].startswith("VAR-"))

        out: dict = {
            "country": "gb", "live": False, "unit": "GBP/kWh",
            "region": group, "zone": f"GB region {group} ({_UK_REGION_NAMES.get(group, '?')})", "postcode": pc,
            "source": "https://developer.octopus.energy/rest/ (Octopus Energy public API)",
        }

        # Wholesale-tracking half-hourly price: last 48 settlement periods of Agile.
        if agile:
            data = await _octopus_get(client, f"/products/{agile}/electricity-tariffs/E-1R-{agile}-{group}/standard-unit-rates/", {"page_size": 48}, ttl=900)
            rows = [x for x in data.get("results") or [] if isinstance(x.get("value_exc_vat"), (int, float))]
            if rows:
                gbp = [x["value_exc_vat"] / 100 for x in rows]
                out.update({
                    "live": True,
                    "average_price": round(sum(gbp) / len(gbp), 4),
                    "min_price": round(min(gbp), 4), "max_price": round(max(gbp), 4),
                    "hourly": [{"start": x["valid_from"], "gbp_per_kwh": round(x["value_exc_vat"] / 100, 4)} for x in rows],
                    "wholesale_product": agile,
                    "note": f"Octopus Agile ({agile}) half-hourly rate for region {group}, excl. VAT - tracks the GB day-ahead market.",
                })

        # What a household in the region actually pays: Flexible Octopus follows the Ofgem price cap.
        if flexible:
            retail: dict = {"product": flexible, "payment_method": "DIRECT_DEBIT",
                            "note": "Flexible Octopus follows the Ofgem default tariff cap; prices include VAT."}
            for fuel, tariff in (("electricity", f"electricity-tariffs/E-1R-{flexible}-{group}"),
                                 ("gas", f"gas-tariffs/G-1R-{flexible}-{group}")):
                units = await _octopus_get(client, f"/products/{flexible}/{tariff}/standard-unit-rates/", {"page_size": 100}, ttl=3600)
                stand = await _octopus_get(client, f"/products/{flexible}/{tariff}/standing-charges/", {"page_size": 100}, ttl=3600)
                u_now, u_next = _current_rate(units.get("results") or [], now_iso)
                s_now, s_next = _current_rate(stand.get("results") or [], now_iso)
                fmt = lambda r: round(r["value_inc_vat"] / 100, 5) if r else None
                retail[fuel] = {
                    "unit_gbp_per_kwh": fmt(u_now), "standing_gbp_per_day": fmt(s_now),
                    "valid_from": u_now["valid_from"] if u_now else None,
                    "next": ({"unit_gbp_per_kwh": fmt(u_next), "standing_gbp_per_day": fmt(s_next),
                              "valid_from": u_next["valid_from"]} if u_next else None),
                }
            out["retail"] = retail
            if not out["live"] and retail["electricity"]["unit_gbp_per_kwh"] is not None:
                out.update({"live": True, "average_price": retail["electricity"]["unit_gbp_per_kwh"],
                            "note": "Agile unavailable - retail price-cap electricity rate shown instead (incl. VAT)."})
    return out


@app.get("/api/energy-price")
async def energy_price(country: str = Query("se"), zone: str = Query("SE3"),
                       postcode: str | None = Query(None), city: str | None = Query(None)):
    """Electricity price. country=se: Nord Pool day-ahead spot via
    elprisetjustnu.se (zone SE1–SE4, Gothenburg=SE3). country=gb|uk: Octopus
    Energy for the postcode's (or city's) region - Agile half-hourly wholesale-
    tracking price plus the price-cap retail electricity and gas tariffs."""
    import httpx
    from datetime import date, timedelta

    c = country.lower()
    if c in ("gb", "uk"):
        try:
            return await _uk_energy_price(postcode, city)
        except Exception as exc:  # noqa: BLE001
            return {"country": "gb", "live": False,
                    "note": f"UK price temporarily unavailable from the source ({exc.__class__.__name__}).",
                    "source": "https://developer.octopus.energy/rest/"}

    z = zone.upper()
    if not z.startswith("SE") or z not in {"SE1", "SE2", "SE3", "SE4"}:
        z = "SE3"

    async def _fetch(d: date):
        url = f"https://www.elprisetjustnu.se/api/v1/prices/{d.year}/{d.month:02d}-{d.day:02d}_{z}.json"
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.get(url)
        if r.status_code != 200:
            return None
        try:
            rows = r.json()
        except Exception:  # noqa: BLE001
            return None
        return rows if isinstance(rows, list) and rows else None

    # Try today, then yesterday (day-ahead for "today" may not be posted yet).
    today = date.today()
    rows = None
    used = None
    for d in (today, today - timedelta(days=1)):
        key = (z, d.isoformat())
        if key in _ENERGY_PRICE_CACHE:
            rows, used = _ENERGY_PRICE_CACHE[key], d
            break
        try:
            rows = await _fetch(d)
        except Exception:  # noqa: BLE001
            rows = None
        if rows:
            _ENERGY_PRICE_CACHE[key] = rows
            used = d
            break

    if not rows:
        return {"country": "se", "zone": z, "live": False,
                "note": "Spot price temporarily unavailable from the source.",
                "source": "https://www.elprisetjustnu.se"}

    sek = [row.get("SEK_per_kWh") for row in rows if isinstance(row.get("SEK_per_kWh"), (int, float))]
    avg = round(sum(sek) / len(sek), 4) if sek else None
    return {
        "country": "se",
        "zone": z,
        "live": True,
        "date": used.isoformat() if used else None,
        "unit": "SEK/kWh",
        "average_price": avg,
        "min_price": round(min(sek), 4) if sek else None,
        "max_price": round(max(sek), 4) if sek else None,
        "hourly": [{"start": row.get("time_start"), "sek_per_kwh": row.get("SEK_per_kWh")} for row in rows],
        "note": "Nord Pool day-ahead spot, excl. VAT/grid/energy tax.",
        "source": "https://www.elprisetjustnu.se (Nord Pool day-ahead)",
    }


# ── Environmental analysis: shared helpers ────────────────────────────────────
class ScenarioBuilding(BaseModel):
    ring: list[list[float]]          # [[lon, lat], ...]
    height_m: float
    floors: Optional[int] = None


class Scenario(BaseModel):
    """A design scenario drawn in the 3D viewer: existing buildings taken away
    (their outlines) and new ones added (outline + height)."""
    removed: list[list[list[float]]] = []
    added: list[ScenarioBuilding] = []


def _analysis_buildings(country: str, city_id: str, scenario: Optional["Scenario"] = None) -> list:
    """Building set to shade an analysis: UK city buildings for 'gb', else the
    Swedish city's own set (Gothenburg by default; Malmö etc. by city_id) -
    a Malmö point used to be shaded by Gothenburg's buildings, i.e. by none.
    With a scenario, removed buildings are left out and new ones added, so every
    analysis (sun, radiation, comfort) sees the edited city."""
    if _district_cc(country):
        base = _get_uk_buildings_list(city_id or "", _district_cc(country))
    else:
        base = _se_buildings(city_id or "gothenburg")
    if not scenario or (not scenario.removed and not scenario.added):
        return base
    from shapely.geometry import Point, Polygon as _Poly
    gone = []
    for ring in scenario.removed:
        if len(ring) >= 3:
            p = _Poly(ring)
            gone.append((p.buffer(1e-6), p.bounds))
    out = base
    if gone:
        def removed(b: dict) -> bool:
            c = b.get("coordinates") or []
            r = c[0] if c and isinstance(c[0][0], (list, tuple)) else c
            if not r:
                return False
            lon = sum(q[0] for q in r) / len(r); lat = sum(q[1] for q in r) / len(r)
            return any(bx[0] <= lon <= bx[2] and bx[1] <= lat <= bx[3] and poly.contains(Point(lon, lat)) for poly, bx in gone)
        out = [b for b in base if not removed(b)]
    if scenario.added:
        out = out + [{"coordinates": [a.ring], "height": float(a.height_m), "floors": a.floors, "scenario": True}
                     for a in scenario.added if len(a.ring) >= 3 and a.height_m > 0]
    return out


def _analysis_epw_path(city_id: str) -> "Path":
    """EPW weather file for a city_id (SE or UK), via CITY_TO_EPW."""
    epw_name = CITY_TO_EPW.get(city_id or "gothenburg") or CITY_TO_EPW["gothenburg"]
    epw_path = EPW_DIR / epw_name
    if not epw_path.exists():
        raise HTTPException(500, f"Weather file missing on server: {epw_path.name}")
    return epw_path


# ── Environmental analysis: direct sun-hours (MIT-clean; backend/sun_hours.py) ─
class SunHoursRequest(BaseModel):
    lat: float
    lon: float
    radius_m: float = 150
    grid_m: float = 5
    date: str = "2026-06-21"
    base_tz: float = 1.0   # standard UTC offset for clock labels (SE=1, UK=0); DST added server-side
    country: str = "se"    # "se" | "gb" — selects which city's buildings shade the disc
    city_id: str = "gothenburg"
    scenario: Optional[Scenario] = None


@app.post("/api/analysis/sun-hours")
def api_sun_hours(req: SunHoursRequest):
    """Direct sun-hours over a ground disc of radius_m around (lat, lon) for one
    day, shaded by the surrounding buildings. Returns the cumulative sun-hours
    grid plus per-timestep lit/shaded `frames` for the hour-of-day slider."""
    from backend.sun_hours import compute_sun_hours
    return compute_sun_hours(req.lat, req.lon, req.radius_m, req.grid_m,
                             _analysis_buildings(req.country, req.city_id, req.scenario), req.date,
                             base_tz=req.base_tz)


# ── Environmental analysis: incident radiation (MIT clean-room; EPW-driven) ────
class IncidentRadiationRequest(BaseModel):
    lat: float
    lon: float
    radius_m: float = 150
    grid_m: float = 5
    country: str = "se"           # "se" | "gb"
    city_id: str = "gothenburg"   # selects the EPW weather file via CITY_TO_EPW
    scenario: Optional[Scenario] = None


@app.post("/api/analysis/incident-radiation")
def api_incident_radiation(req: IncidentRadiationRequest):
    """Cumulative incident solar radiation (kWh/m²) over a ground disc around
    (lat, lon), from an EPW cumulative sky matrix, shaded by the surrounding
    buildings. Returns per-season grids (year/summer/equinox/winter)."""
    epw_path = _analysis_epw_path(req.city_id)
    from backend.incident_radiation import compute_incident
    return compute_incident(req.lat, req.lon, req.radius_m, req.grid_m,
                            _analysis_buildings(req.country, req.city_id, req.scenario), str(epw_path))


class IncidentSurfacesRequest(BaseModel):
    lat: float
    lon: float
    radius_m: float = 90
    grid_m: float = 5
    country: str = "se"
    city_id: str = "gothenburg"
    scenario: Optional[Scenario] = None


@app.post("/api/analysis/incident-surfaces")
def api_incident_surfaces(req: IncidentSurfacesRequest):
    """Incident solar radiation (kWh/m²) on building ROOFS and FACADES within the
    radius, shaded by surrounding buildings (opaque) + tree crowns (semi-transparent,
    SE only). Returns per-surface-cell quads with per-season values. Buildings
    added in a scenario get their own roof and facade cells."""
    epw_path = _analysis_epw_path(req.city_id)
    buildings = _analysis_buildings(req.country, req.city_id, req.scenario)
    veg = (PROJECT_ROOT / "frontend" / "public" / "dtcc_vegetation.json") if (req.country or "se") != "gb" else None
    from backend.incident_radiation import compute_incident_surfaces
    return compute_incident_surfaces(req.lat, req.lon, req.radius_m, req.grid_m, buildings,
                                     str(epw_path), str(veg) if veg and veg.exists() else "")


# ── Facade defect detection (proxy to the on-host ML inference service) ────────
@app.post("/api/facade-detect")
async def facade_detect(request: Request, threshold: float = 0.5, tiles: int = 0):
    """Forward a captured facade image to the on-host ML service and return the
    detected defects (crack/leakage/abscission/corrosion/bulge) as boxes.
    `tiles=1` also scans zoomed-in crops (whole-facade Street View captures); the
    boxes still come back in whole-image pixels."""
    import httpx
    facade_url = _resolve_facade_ml_url(default="http://host.docker.internal:8021")
    body = await request.body()
    try:
        # Tiled runs are several model passes on CPU, hence the longer timeout.
        async with httpx.AsyncClient(timeout=180 if tiles else 60) as client:
            r = await client.post(f"{facade_url}/detect", params={"threshold": threshold, "tiles": 1 if tiles else 0},
                                  content=body, headers={"content-type": "application/octet-stream"})
        data = r.json()
        # Something else may be squatting on the port (another project's server
        # answered 404 here for months, silently leaving only the AI second
        # opinion). Only our service returns a `classes` list - anything else is
        # reported as "not connected" instead of being passed through as a result.
        if r.status_code != 200 or not isinstance(data, dict) or "classes" not in data:
            raise HTTPException(503, f"{facade_url} answered but is not the facade ML service "
                                     f"(HTTP {r.status_code}). Another program may be using that port.")
        return JSONResponse(data)
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Facade ML service unreachable at {facade_url}. Start it with "
                                 f"`python tools/ml/facade_detect_service.py`. ({type(e).__name__})")


# ── Facade photo storage ────────────────────────────────────────────────────
#
# Annotated facade photos have to outlive the browser tab: the Step 5 report
# renders them, and the wizard store is sessionStorage-backed, which cannot hold
# images (a multi-building project blows the quota - hence the store keeping only
# a small per-building summary). So the annotated JPEG is written here and the
# store keeps nothing but the id.

FACADE_IMAGE_DIR = Path(__file__).resolve().parents[1] / "data" / "facade_images"
_FACADE_ID_RE = _re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_MAX_FACADE_IMAGE_BYTES = 8 * 1024 * 1024


@app.post("/api/facade-image")
async def save_facade_image(request: Request, image_id: str = Query(..., description="Client-generated id, also the filename")):
    """Persist one annotated facade photo. Body is the raw JPEG/PNG bytes."""
    if not _FACADE_ID_RE.match(image_id):
        # The id becomes a filename, so anything outside [A-Za-z0-9_-] is refused
        # rather than sanitised - no path traversal, no surprises.
        raise HTTPException(400, "image_id must match [A-Za-z0-9_-]{1,64}")
    body = await request.body()
    if not body:
        raise HTTPException(400, "Empty image body")
    if len(body) > _MAX_FACADE_IMAGE_BYTES:
        raise HTTPException(413, f"Image too large ({len(body)} bytes; limit {_MAX_FACADE_IMAGE_BYTES})")

    FACADE_IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    (FACADE_IMAGE_DIR / f"{image_id}.jpg").write_bytes(body)
    return {"id": image_id, "url": f"/api/facade-image/{image_id}", "bytes": len(body)}


@app.get("/api/facade-image/{image_id}")
async def get_facade_image(image_id: str):
    """Serve a stored annotated facade photo (used by the panel and Step 5)."""
    if not _FACADE_ID_RE.match(image_id):
        raise HTTPException(400, "Bad image id")
    path = FACADE_IMAGE_DIR / f"{image_id}.jpg"
    if not path.exists():
        raise HTTPException(404, "No such facade image")
    return FileResponse(path, media_type="image/jpeg")


@app.delete("/api/facade-image/{image_id}")
async def delete_facade_image(image_id: str):
    """Drop a stored photo when the user removes it from a facade slot."""
    if not _FACADE_ID_RE.match(image_id):
        raise HTTPException(400, "Bad image id")
    path = FACADE_IMAGE_DIR / f"{image_id}.jpg"
    existed = path.exists()
    if existed:
        path.unlink()
    return {"deleted": existed}


# ── Street View facade capture ──────────────────────────────────────────────
#
# Pulls a street-level image of ONE facade so it can be fed to the same defect
# detector as an uploaded photo. Nothing is written to disk on the way through:
# Google's Maps Platform terms cover displaying imagery, not accumulating a local
# copy of it, so the JPEG lives in the response and the browser tab only. What
# survives is the derived annotation - exactly as for a phone photo.
#
# Aiming is the hard part, not fetching. Geocoding an address yields a point, not
# a view of the building, and a request with no heading routinely returns the
# building on the OTHER side of the street. So: step off the building toward the
# facade of interest, ask which panorama is actually there, then point that
# panorama's camera back at the building centroid.

STREETVIEW_BASE = "https://maps.googleapis.com/maps/api/streetview"

# Where the camera must STAND to see a given facade. A north facade is the wall
# facing north, so it is only visible from the north - camera looking south.
_FACADE_CAMERA_SIDE = {"north": 0.0, "east": 90.0, "south": 180.0, "west": 270.0}

# Street View's standard tier caps a single request at 640x640. Detail therefore
# comes from NARROWING the field of view, not from asking for a bigger image:
# the underlying panoramas are high resolution, so a 25 deg crop resolves roughly
# 4x finer than the 90 deg default. Multi-tile requests sweep several such crops
# across the facade and cost one call each.
_STREETVIEW_MAX_SIZE = "640x640"


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial great-circle bearing from point 1 to point 2, degrees clockwise from north."""
    from math import radians, degrees, sin, cos, atan2

    p1, p2 = radians(lat1), radians(lat2)
    dlon = radians(lon2 - lon1)
    y = sin(dlon) * cos(p2)
    x = cos(p1) * sin(p2) - sin(p1) * cos(p2) * cos(dlon)
    return (degrees(atan2(y, x)) + 360.0) % 360.0


def _offset_latlon(lat: float, lon: float, bearing_deg: float, meters: float) -> tuple[float, float]:
    """Move a point `meters` along `bearing_deg`. Flat-earth approximation - fine
    at the tens-of-metres scale this is used at."""
    from math import radians, degrees, sin, cos

    r = 6371000.0
    dlat = degrees((meters * cos(radians(bearing_deg))) / r)
    dlon = degrees((meters * sin(radians(bearing_deg))) / (r * cos(radians(lat))))
    return lat + dlat, lon + dlon


# A panorama further than this off the wall's normal sees the facade too obliquely
# to be worth a request - and past ~90 deg it is looking at a different wall.
_SV_MAX_OFF_NORMAL_DEG = 65.0
# Measured on 32 Gothenburg facades: every usable capture came from <= 36 m; from
# >= 40 m the view was a hedge, trees or a fragment of wall every time.
_SV_MAX_DISTANCE_M = 40.0
_SV_CAMERA_HEIGHT_M = 2.5   # Street View car mast, roughly


def _angle_diff_deg(a: float, b: float) -> float:
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _parse_footprint(raw: str | None) -> list[tuple[float, float]] | None:
    """Outer ring [(lon, lat), ...] from a JSON ring, polygon or multipolygon."""
    if not raw:
        return None
    try:
        ring = json.loads(raw)
    except ValueError:
        raise HTTPException(400, "`footprint` must be JSON: [[lon,lat],...]")
    # Descend polygon/multipolygon nesting until we hold a list of coordinate pairs.
    while isinstance(ring, list) and ring and isinstance(ring[0], list) and ring[0] and isinstance(ring[0][0], list):
        ring = ring[0]
    try:
        pts = [(float(p[0]), float(p[1])) for p in ring]
    except (TypeError, ValueError, IndexError):
        raise HTTPException(400, "`footprint` must be JSON: [[lon,lat],...]")
    return pts if len(pts) >= 3 else None


def _footprint_facade(ring: list[tuple[float, float]], camera_side: float):
    """The wall of `ring` that faces `camera_side`.

    Returns (mid_lat, mid_lon, normal_deg, width_m) for the edge maximising
    length x cos(angle to camera_side), or None if no wall faces within 60 deg.
    A building is rarely aligned to the compass, so "the north facade" means the
    wall whose outward normal is closest to north - not a point due north of the
    centroid, which on an L- or U-shaped block can be a courtyard.
    """
    from math import radians, degrees, cos, atan2, hypot

    lat0 = sum(p[1] for p in ring) / len(ring)
    lon0 = sum(p[0] for p in ring) / len(ring)
    kx, ky = 111320.0 * cos(radians(lat0)), 110540.0
    xy = [((lon - lon0) * kx, (lat - lat0) * ky) for lon, lat in ring]
    if xy[0] == xy[-1]:
        xy = xy[:-1]
    n = len(xy)
    area2 = sum(xy[i][0] * xy[(i + 1) % n][1] - xy[(i + 1) % n][0] * xy[i][1] for i in range(n))
    best = None
    for i in range(n):
        (x1, y1), (x2, y2) = xy[i], xy[(i + 1) % n]
        dx, dy = x2 - x1, y2 - y1
        length = hypot(dx, dy)
        if length < 2.0:
            continue
        # Outward normal: right of travel for a counter-clockwise ring, left for clockwise.
        nx, ny = (dy, -dx) if area2 > 0 else (-dy, dx)
        normal = (degrees(atan2(nx, ny)) + 360.0) % 360.0
        off = _angle_diff_deg(normal, camera_side)
        if off > 60.0:
            continue
        score = length * cos(radians(off))
        if best is None or score > best[0]:
            mx, my = (x1 + x2) / 2, (y1 + y2) / 2
            best = (score, lat0 + my / ky, lon0 + mx / kx, normal, length)
    return best[1:] if best else None


# Coarse grid (~550 m x 600 m cells) over each building set, so looking up the
# footprint under a point checks a few hundred polygons instead of the whole city.
_SV_FOOTPRINT_GRID: dict[str, dict[tuple[int, int], list]] = {}


def _sv_outer_ring(coords) -> list[tuple[float, float]] | None:
    ring = coords
    while isinstance(ring, list) and ring and isinstance(ring[0], list) and ring[0] and isinstance(ring[0][0], list):
        ring = ring[0]
    try:
        return [(float(p[0]), float(p[1])) for p in ring] if ring and len(ring) >= 3 else None
    except (TypeError, ValueError, IndexError):
        return None


def _sv_near_footprints(lat: float, lon: float, country: str) -> list[tuple]:
    """Footprints around a point as (ring, c_lat, c_lon, height, bbox) - the
    containing grid cell and its 8 neighbours, i.e. everything within ~500 m."""
    try:
        if _district_cc(country):
            cc = _district_cc(country)
            set_id = f"{cc}:" + _resolve_uk_city_id(lat, lon, cc)
            rows = _get_uk_buildings_list(set_id[3:], cc)
        else:
            # Whichever Swedish city's buildings cover the point (Malmö, any
            # municipality built on demand), not always Gothenburg's - else Street
            # View and the 3D-model window reading found no outline outside it.
            city = _se_city_at(lat, lon)
            set_id, rows = f"se:{city}", _se_buildings(city)
    except HTTPException:
        return []
    grid = _SV_FOOTPRINT_GRID.get(set_id)
    if grid is None:
        grid = {}
        for b in rows:
            ring = _sv_outer_ring(b.get("coordinates") or [])
            if not ring:
                continue
            c_lat = sum(p[1] for p in ring) / len(ring)
            c_lon = sum(p[0] for p in ring) / len(ring)
            bbox = (min(p[0] for p in ring), min(p[1] for p in ring), max(p[0] for p in ring), max(p[1] for p in ring))
            grid.setdefault((int(c_lat * 200), int(c_lon * 100)), []).append((ring, c_lat, c_lon, b.get("height"), bbox))
        _SV_FOOTPRINT_GRID[set_id] = grid
    gy, gx = int(lat * 200), int(lon * 100)
    return [e for dy in (-1, 0, 1) for dx in (-1, 0, 1) for e in grid.get((gy + dy, gx + dx), [])]


def _segments_cross(ax, ay, bx, by, cx, cy, dx, dy) -> bool:
    d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax)
    d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)
    d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx)
    return (d1 > 0) != (d2 > 0) and (d3 > 0) != (d4 > 0)


def _sv_visible_fraction(pano_lat: float, pano_lon: float, wall_lat: float, wall_lon: float,
                         normal_deg: float, width_m: float, target_ring, near: list[tuple]) -> float:
    """Share of sight lines from the panorama to the wall that no OTHER building blocks.

    Measured on central Gothenburg: panoramas 35-55 m off a wall almost always
    looked straight into the building in between, and the capture showed that
    building instead. Trees are not modelled here.
    """
    if pano_lat == wall_lat and pano_lon == wall_lon:
        return 1.0
    t_lat = sum(p[1] for p in target_ring) / len(target_ring) if target_ring else None
    t_lon = sum(p[0] for p in target_ring) / len(target_ring) if target_ring else None
    lo_lon, hi_lon = sorted((pano_lon, wall_lon))
    lo_lat, hi_lat = sorted((pano_lat, wall_lat))
    pad = 0.0005   # ~50 m, the wall's half-width can reach past the midpoint
    blockers = [e for e in near
                if not (t_lat is not None and abs(e[1] - t_lat) < 1e-6 and abs(e[2] - t_lon) < 1e-6)
                and e[4][0] <= hi_lon + pad and e[4][2] >= lo_lon - pad
                and e[4][1] <= hi_lat + pad and e[4][3] >= lo_lat - pad]
    # Footprints that overlap the target are parts/duplicates of the same building
    # (EUBUCCO has these, e.g. Mataregatan 4) - they cover the wall itself, so
    # counting them as blockers rejects perfectly clear views.
    if target_ring:
        blockers = [e for e in blockers
                    if not (any(_point_in_poly(x, y, target_ring) for x, y in e[0])
                            or any(_point_in_poly(x, y, e[0]) for x, y in target_ring))]
    # Sight targets: along the wall (inset from the corners), stood 0.5 m proud of
    # it so the target's own outline never counts as a blocker.
    samples = [s * (width_m or 0.0) for s in (-0.4, -0.2, 0.0, 0.2, 0.4)] if width_m else [0.0]
    visible = 0
    for s in samples:
        p_lat, p_lon = _offset_latlon(wall_lat, wall_lon, normal_deg + 90.0, s)
        p_lat, p_lon = _offset_latlon(p_lat, p_lon, normal_deg, 0.5)
        blocked = False
        for ring, *_ in blockers:
            if _point_in_poly(p_lon, p_lat, ring):
                continue   # the sight point is inside it: same building complex, not in the way
            n = len(ring)
            for i in range(n):
                (x1, y1), (x2, y2) = ring[i], ring[(i + 1) % n]
                if _segments_cross(pano_lon, pano_lat, p_lon, p_lat, x1, y1, x2, y2):
                    blocked = True
                    break
            if blocked:
                break
        visible += not blocked
    return visible / len(samples)


def _sv_lookup_footprint(lat: float, lon: float, country: str) -> tuple[list[tuple[float, float]], float | None] | None:
    """(outer ring, height) of the building under - or within 25 m of - a point.

    Lets callers that only hold an address point (the wizard's building rows)
    still get wall-aimed captures without shipping polygons around.
    """
    near = _sv_near_footprints(lat, lon, country)
    for ring, _, _, h, _ in near:
        if _point_in_poly(lon, lat, ring):
            return ring, h
    best = min(near, key=lambda e: _haversine_m(lat, lon, e[1], e[2]), default=None)
    if best and _haversine_m(lat, lon, best[1], best[2]) <= 25.0:
        return best[0], best[3]
    return None


@app.get("/api/streetview/thumbnail")
async def streetview_thumbnail(
    lat: float = Query(..., description="Building centroid latitude"),
    lon: float = Query(..., description="Building centroid longitude"),
    height_m: float | None = Query(None, ge=1.0, le=300.0, description="Building height, to tilt the camera up"),
    width: int = Query(640, ge=200, le=640),
    height: int = Query(400, ge=150, le=640),
    walls: str | None = Query(None, description="Fallback targets 'lat,lon;lat,lon' - midpoints of the longest "
                                                "walls, for blocks whose centre is far from any street"),
):
    """One street-level photo of a building for the 3D viewer's selection card.

    Unlike /api/streetview/facade (one specific wall, square-on, refuses oblique
    shots) this takes the nearest Google outdoor panorama and simply points the
    camera at the building - a recognisable picture, not a measurement. Returns
    JSON with the image as base64 plus its capture date for the attribution
    line. Nothing is stored (Google Street View terms).
    """
    import base64, httpx
    from math import atan2, cos, degrees, radians, sin, sqrt

    key = (os.environ.get("GOOGLE_MAPS_API_KEY") or os.environ.get("STREET_VIEW_API_KEY") or "").strip()
    if not key:
        raise HTTPException(503, "Street View not configured (GOOGLE_MAPS_API_KEY / STREET_VIEW_API_KEY).")

    targets = [(lat, lon)]
    for part in (walls or "").split(";")[:6]:
        try:
            a, o = (float(v) for v in part.split(","))
            targets.append((a, o))
        except ValueError:
            continue

    async with httpx.AsyncClient(timeout=15) as client:
        meta = None
        # The centre first; a large block's centre can be >60 m from any street,
        # so then try its longest walls and aim at the one that was found.
        for t_lat, t_lon in targets:
            m = (await client.get("https://maps.googleapis.com/maps/api/streetview/metadata", params={
                "location": f"{t_lat},{t_lon}", "radius": 60, "source": "outdoor", "key": key})).json()
            # Only Google's own car panoramas: user photospheres are often interiors.
            if m.get("status") == "OK" and "Google" in (m.get("copyright") or ""):
                meta, lat, lon = m, t_lat, t_lon
                break
        if meta is None:
            raise HTTPException(404, "No Google street-level panorama within 60 m of this building")
        p_lat, p_lon = meta["location"]["lat"], meta["location"]["lng"]

        # Bearing and distance from the panorama to the building centroid.
        y = sin(radians(lon - p_lon)) * cos(radians(lat))
        x = cos(radians(p_lat)) * sin(radians(lat)) - sin(radians(p_lat)) * cos(radians(lat)) * cos(radians(lon - p_lon))
        heading = (degrees(atan2(y, x)) + 360.0) % 360.0
        dist = max(5.0, _haversine_m(p_lat, p_lon, lat, lon))
        # Tilt toward mid-height (camera ~2.5 m up); widen the view for close buildings.
        pitch = max(0.0, min(30.0, degrees(atan2((height_m or 12.0) / 2 - 2.5, dist))))
        fov = 90.0 if dist < 15 else 75.0 if dist < 30 else 60.0 if dist < 50 else 45.0

        img = await client.get("https://maps.googleapis.com/maps/api/streetview", params={
            "size": f"{width}x{height}", "pano": meta["pano_id"], "heading": round(heading, 1),
            "pitch": round(pitch, 1), "fov": fov, "key": key})
        if img.status_code != 200 or not img.headers.get("content-type", "").startswith("image/"):
            raise HTTPException(502, "Street View image request failed")

    return {
        "image": "data:image/jpeg;base64," + base64.b64encode(img.content).decode("ascii"),
        "date": meta.get("date"),
        "copyright": meta.get("copyright"),
        "distance_m": round(dist, 1),
        "heading": round(heading, 1),
    }


_SITE_MAP_CACHE: dict[str, bytes] = {}


@app.get("/api/report/site-map.png")
async def report_site_map(
    points: str = Query(..., description="Buildings as 'lat,lon;lat,lon' - numbered in this order"),
    style: str = Query("satellite", description="satellite (aerial photo) | map"),
    country: str = Query("se", description="se|gb - which building set to look outlines up in"),
    width: int = Query(1200, ge=300, le=2000),
    height: int = Query(640, ge=200, le=1400),
):
    """Top view of the analysed buildings for the Step 5 report: map or aerial
    tiles with each building's own outline highlighted and numbered
    (backend/site_map.py, 2026-12-01). A point with no outline gets a marker."""
    from backend import site_map
    key = f"{points}|{style}|{country}|{width}x{height}"
    if key in _SITE_MAP_CACHE:
        return Response(_SITE_MAP_CACHE[key], media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
    pts = []
    for p in points.split(";"):
        try:
            la, lo = (float(v) for v in p.split(","))
            pts.append((la, lo))
        except ValueError:
            continue
    if not pts:
        raise HTTPException(400, "No valid points.")
    rings, bare, seen = [], [], set()
    for la, lo in pts[:60]:
        found = await run_in_threadpool(_sv_lookup_footprint, la, lo, country)
        if found:
            k = tuple(found[0][0])
            if k not in seen:            # two entrances of one building: draw it once
                seen.add(k)
                rings.append(found[0])
        else:
            bare.append((la, lo))
    light = (viewer_config().get("basemaps") or {}).get("light") or {}
    try:
        png = await site_map.render(rings, bare, style=style, width=width, height=height,
                                    light_tiles=(light.get("tiles") or [None])[0], light_credit=light.get("credit"))
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if len(_SITE_MAP_CACHE) > 200:
        _SITE_MAP_CACHE.clear()
    _SITE_MAP_CACHE[key] = png
    return Response(png, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/facade-wall")
async def facade_wall(
    lat: float = Query(..., description="Building point latitude"),
    lon: float = Query(..., description="Building point longitude"),
    orientation: str = Query(..., description="north|east|south|west"),
    country: str = Query("se", description="se|gb - which building set to look the footprint up in"),
):
    """Where one side's wall is: midpoint, outward normal, width and building height.

    For the 3D-city-model window reading (frontend/public/facade_capture.html,
    2026-12-01) - the fallback when Street View has no usable view of a wall. The
    browser stands a camera in front of this wall in Google's photorealistic 3D
    tiles. Same wall choice as /api/streetview/facade (_footprint_facade)."""
    if orientation not in _FACADE_CAMERA_SIDE:
        raise HTTPException(400, f"orientation must be one of {sorted(_FACADE_CAMERA_SIDE)}")
    import asyncio
    found = await asyncio.to_thread(_sv_lookup_footprint, lat, lon, country)
    if not found:
        raise HTTPException(404, "No building outline at this point.")
    ring, height_m = found
    wall = _footprint_facade(ring, _FACADE_CAMERA_SIDE[orientation])
    if not wall:
        raise HTTPException(404, f"No wall faces {orientation}.")
    w_lat, w_lon, normal, width_m = wall
    return {"lat": round(w_lat, 7), "lon": round(w_lon, 7), "normal_deg": round(normal, 1),
            "width_m": round(width_m, 1), "height_m": round(float(height_m), 1) if height_m else None}


@app.get("/api/streetview/facade")
async def streetview_facade(
    lat: float = Query(..., description="Building centroid latitude"),
    lon: float = Query(..., description="Building centroid longitude"),
    orientation: str | None = Query(None, description="north|east|south|west - which facade to photograph"),
    heading: float | None = Query(None, description="Explicit camera heading; overrides `orientation`"),
    fov: float | None = Query(None, ge=10.0, le=120.0, description="Explicit FOV; else set by `framing`"),
    pitch: float | None = Query(None, ge=-90.0, le=90.0, description="Explicit pitch; else set by `framing`"),
    framing: str = Query("detail", description="detail = fov 30 / pitch 12 (best for defect detection); "
                                                "fit = one wide tilted shot; facade = stitched, rectified whole wall"),
    standoff_m: float = Query(20.0, ge=5.0, le=80.0, description="How far off the building to look for a panorama"),
    tiles: int = Query(1, ge=1, le=5, description="Sweep N narrow-FOV shots across the facade"),
    footprint: str | None = Query(None, description="JSON outer ring [[lon,lat],...] - aims at the actual wall"),
    height_m: float | None = Query(None, ge=1.0, le=300.0, description="Building height, for auto pitch/fov"),
    country: str = Query("se", description="se|gb - which building set to look the footprint up in"),
):
    """Fetch street-level imagery of one facade, aimed at the building.

    Returns `{images:[{b64, heading, fov, pitch}], pano:{...}, facade:{...}}` as
    base64 rather than raw bytes so the capture date and true heading travel with
    the image (the CORS config here exposes no custom headers), and so the
    frontend can hand the bytes straight to /api/facade-detect like an upload.

    Refuses (404) rather than returning a shot of the wrong wall: every candidate
    panorama must stand in front of the requested facade.
    """
    import base64, httpx
    from math import degrees, atan, atan2, cos, radians

    key = (os.environ.get("GOOGLE_MAPS_API_KEY") or os.environ.get("STREET_VIEW_API_KEY") or "").strip()
    if not key:
        raise HTTPException(
            503,
            "Street View not configured. Add GOOGLE_MAPS_API_KEY (or STREET_VIEW_API_KEY) to .env and "
            "enable the 'Street View Static API' on that Google Cloud project.",
        )

    if heading is None:
        if orientation not in _FACADE_CAMERA_SIDE:
            raise HTTPException(400, f"Pass `heading`, or an `orientation` in {sorted(_FACADE_CAMERA_SIDE)}")
        camera_side = _FACADE_CAMERA_SIDE[orientation]
    else:
        # An explicit heading says where the camera LOOKS; it stands opposite that.
        camera_side = (heading + 180.0) % 360.0

    # Target: the midpoint of the real wall when a footprint is given, else the centroid.
    wall = None
    ring = _parse_footprint(footprint)
    if not ring:
        found = _sv_lookup_footprint(lat, lon, country)
        if found:
            ring = found[0]
            height_m = height_m or found[1]
    if ring:
        wall = _footprint_facade(ring, camera_side)
    if wall:
        target_lat, target_lon, normal, width_m = wall
    else:
        target_lat, target_lon, normal, width_m = lat, lon, camera_side, None

    # Candidate search points in front of the wall: two standoffs, and along a wide
    # facade a point either side too. Metadata is free and unmetered, so casting a
    # wider net costs nothing - only the final image request bills.
    tangent = (normal + 90.0) % 360.0
    laterals = [0.0] + ([-width_m / 3, width_m / 3] if width_m and width_m > 15 else [])
    searches = []
    for s in (standoff_m, standoff_m * 1.75):
        for d in laterals:
            p = _offset_latlon(target_lat, target_lon, normal, s)
            if d:
                p = _offset_latlon(p[0], p[1], tangent, d)
            # Google rejects a decimal radius ("35.0") with INVALID_REQUEST - must be an integer.
            searches.append((p, int(round(max(20.0, s * 0.8)))))

    async with httpx.AsyncClient(timeout=30) as client:
        panos: dict[str, dict] = {}
        statuses = set()
        for (s_lat, s_lon), radius in searches:
            meta = (await client.get(
                f"{STREETVIEW_BASE}/metadata",
                params={"location": f"{s_lat},{s_lon}", "radius": radius, "source": "outdoor", "key": key},
            )).json()
            statuses.add(meta.get("status"))
            # Only Google's own car/trekker imagery. Business-uploaded photospheres
            # ("(c) Restaurang ...") pass `source=outdoor` yet are often interiors.
            if meta.get("status") == "OK" and "Google" not in (meta.get("copyright") or ""):
                continue
            if meta.get("status") == "OK" and meta.get("pano_id") not in panos:
                panos[meta["pano_id"]] = meta
        for bad, msg in (("REQUEST_DENIED", "Google denied the request - check the key is unrestricted for this API and Street View Static API is enabled."),
                         ("OVER_QUERY_LIMIT", "Google Street View quota exceeded for this key.")):
            if bad in statuses and not panos:
                raise HTTPException(404, msg)

        # The panorama sits where Google's car actually drove, which is not where we
        # asked. Keep only those genuinely in front of the wall, then prefer the most
        # head-on and nearest. Without this the "nearest panorama" is routinely on a
        # different street, photographing a different wall - or a tree.
        # Buildings between panorama and wall are checked against the footprints;
        # a panorama lying INSIDE a footprint is in a tunnel/passage under it.
        near = _sv_near_footprints(target_lat, target_lon, country) if wall else []
        max_dist = _SV_MAX_DISTANCE_M if wall else _SV_MAX_DISTANCE_M + 20.0
        counts = {"in_front": 0, "blocked": 0, "far": 0}

        def _candidates(max_off: float) -> list[tuple]:
            out = []
            counts.update(in_front=0, blocked=0, far=0)
            for meta in panos.values():
                loc = meta.get("location") or {}
                p_lat, p_lon = float(loc["lat"]), float(loc["lng"])
                dist = _haversine_m(p_lat, p_lon, target_lat, target_lon)
                off = _angle_diff_deg(_bearing_deg(target_lat, target_lon, p_lat, p_lon), normal)
                if off > max_off or dist < 4.0:
                    continue
                if dist > max_dist:
                    counts["far"] += 1
                    continue
                counts["in_front"] += 1
                visible = 1.0
                if wall:
                    if any(e[4][0] <= p_lon <= e[4][2] and e[4][1] <= p_lat <= e[4][3] and _point_in_poly(p_lon, p_lat, e[0])
                           for e in near):
                        counts["blocked"] += 1
                        continue
                    visible = _sv_visible_fraction(p_lat, p_lon, target_lat, target_lon, normal, width_m, ring, near)
                    if visible < 0.6:
                        counts["blocked"] += 1
                        continue
                out.append((off + 0.8 * max(0.0, dist - 10.0) + 40.0 * (1.0 - visible),
                            off, dist, p_lat, p_lon, meta, visible))
            return out

        # Sharp-angle panoramas are kept: in facade mode each one only has to cover
        # the stretch of wall it faces, and `assign_columns` hands it just that.
        oblique_only = False
        scored = _candidates(_SV_MAX_OFF_NORMAL_DEG)
        n_in_front, n_blocked, n_far = counts["in_front"], counts["blocked"], counts["far"]
        if not scored:
            side = orientation or "requested"
            if not panos:
                raise HTTPException(404, f"No Street View coverage in front of the {side} facade.")
            if n_in_front and n_blocked == n_in_front:
                raise HTTPException(404, f"Every Street View panorama facing the {side} facade has another "
                                         f"building in the way - no clear view from the street.")
            if n_far:
                raise HTTPException(404, f"The only Street View panoramas facing the {side} facade are more than "
                                         f"{max_dist:.0f} m away - too far for a usable view.")
            raise HTTPException(404, f"Street View panoramas nearby all stand beside or behind the "
                                     f"{side} facade, not in front of it - no usable view.")
        _, off, dist, pano_lat, pano_lon, meta, visible = min(scored, key=lambda t: t[0])

        aim = _bearing_deg(pano_lat, pano_lon, target_lat, target_lon)

        pano_info = {
            "lat": pano_lat, "lon": pano_lon,
            "date": meta.get("date"),          # 'YYYY-MM' - imagery age matters for condition
            "pano_id": meta.get("pano_id"),
            "copyright": meta.get("copyright"),
            "distance_m": round(dist, 1),
        }
        facade_info = {
            "aimed_at": "footprint_wall" if wall else "centroid",
            "lat": round(target_lat, 7), "lon": round(target_lon, 7),
            "normal_deg": round(normal, 1),
            "width_m": round(width_m, 1) if width_m else None,
            "off_normal_deg": round(off, 1),   # 0 = head-on; up to 65 accepted
            "unblocked_by_buildings": round(visible, 2),   # share of sight lines clear of other footprints
            "panoramas_considered": len(panos),
            # True when only sharp-angle panoramas exist, so this is a close-up of
            # part of the wall rather than the whole facade.
            "oblique_only": oblique_only,
        }

        # "facade": the whole wall, straight-on. The car drives PAST a building, so
        # one panorama sees only the stretch it faces - the rest arrives as grazing
        # pixels. Each segment of the wall is therefore taken from the panorama that
        # faces it, rectified onto the wall plane and laid side by side at one scale
        # (backend/streetview_rectify.py).
        # Without a footprint there is no wall plane to rectify onto; fall through
        # to a single "detail" shot rather than failing.
        if framing == "facade" and wall:
            from backend.streetview_rectify import assign_columns, plan_tiles, rectify, mosaic
            import asyncio

            wall_h = (height_m or 12.0) + 2.5          # matches plan_tiles' z_bot/z_top
            cameras = [{"lat": c[3], "lon": c[4], "meta": c[5],
                        "ok": (lambda frac, c=c: _sv_visible_fraction(
                            c[3], c[4], *_offset_latlon(target_lat, target_lon, normal + 90.0,
                                                        (frac - 0.5) * width_m),
                            normal, 0.0, ring, near) >= 0.6)}
                       for c in scored]
            segs = await asyncio.to_thread(assign_columns, cameras, target_lat, target_lon,
                                           normal, width_m)
            if segs:
                # Scale of the stitched wall: the coarsest segment, so no part of
                # the image claims detail Street View never delivered. Where that
                # lands badly - a long wall visible only from one distant, sharply
                # angled panorama - the honest answer is a coarse image plus the
                # mm_per_px that says so, NOT an upsampled one that looks sharper
                # than the data. Callers decide what is good enough to inspect.
                m_per_px = max(max(s["gsd"] for s in segs), width_m / 2600.0, wall_h / 1600.0)
                total_w = max(1, round(width_m / m_per_px))
                parts, tiles_used, dates = [], 0, []
                for s in segs:
                    if tiles_used >= 12:
                        break
                    seg_w = (s["b"] - s["a"]) * width_m
                    c_lat, c_lon = _offset_latlon(target_lat, target_lon, normal + 90.0,
                                                  ((s["a"] + s["b"]) / 2 - 0.5) * width_m)
                    cam = s["camera"]
                    # max_stretch is off here: the columns were already chosen for
                    # being well resolved by THIS panorama.
                    plan = plan_tiles(cam["lat"], cam["lon"], c_lat, c_lon, normal, seg_w,
                                      height_m or 12.0, max_tiles=6, max_stretch=1e9)
                    pid = cam["meta"]["pano_id"]

                    async def _tile(h: float, p: float, pid=pid, fov=plan["fov"]) -> bytes | None:
                        r = await client.get(STREETVIEW_BASE, params={
                            "size": _STREETVIEW_MAX_SIZE, "pano": pid, "heading": round(h, 2),
                            "pitch": round(p, 2), "fov": fov, "return_error_code": "true", "key": key})
                        return r.content if r.status_code == 200 else None

                    jpegs = await asyncio.gather(*(_tile(h, p) for h, p in plan["tiles"]))
                    tiles_used += sum(j is not None for j in jpegs)
                    part = await asyncio.to_thread(rectify, plan, list(jpegs), 1600, m_per_px, True)
                    if part:
                        parts.append((round(s["a"] * total_w), part))
                        dates.append(cam["meta"].get("date"))
                height_px = max((p[1]["height"] for p in parts), default=0)
                out = (await asyncio.to_thread(mosaic, parts, total_w, height_px, m_per_px)) if parts else None
                # A mostly empty canvas is worse than an honest close-up: it looks
                # like a broken image and hides how little was actually seen.
                if out and out["coverage"] >= 0.6:
                    return {
                        "images": [{"b64": base64.b64encode(out["jpeg"]).decode(), "heading": round(aim, 2),
                                    "fov": 0.0, "pitch": 0.0, "bytes": len(out["jpeg"]),
                                    "width": out["width"], "height": out["height"]}],
                        "orientation": orientation, "pano": pano_info,
                        "facade": {**facade_info, "height_m": round(height_m or 12.0, 1),
                                   "tiles": tiles_used, "coverage": round(out["coverage"], 3),
                                   "rectified": True,
                                   # Several panoramas, possibly of different dates, each
                                   # covering the stretch of wall it faces.
                                   "panoramas_used": len(parts),
                                   "dates": sorted({d for d in dates if d}),
                                   "wall_shown": round(out.get("width_shown", 1.0), 2),
                                   "full_width_m": round(width_m, 1)},
                        "mm_per_px": round(out["mm_per_px"], 1),
                    }
            # No segment was resolved well enough: fall through to a plain close-up.
            framing, oblique_only = "detail", True
            facade_info["oblique_only"] = True

        # "detail" keeps a narrow crop: measured on 8 Gothenburg buildings, fitting
        # the whole wall from a panorama ~10 m away clamps FOV at 90 and pitch past
        # 40 deg - heavy keystoning and ~30% coarser mm/px, for no extra detections.
        # "fit" is for an overview shot. Explicit values always win.
        fit = framing == "fit"
        # Both framings now AIM at the middle of the wall's height rather than a
        # fixed 12 deg. A fixed angle is right only at one height-and-distance
        # combination: measured on Rotherham and Gothenburg captures it put
        # roughly half the frame into the sky for a low block seen from across a
        # road, and filled the whole frame with blank brickwork for a two-storey
        # house seen from close up. Either way the detector was handed very
        # little facade, which is the likeliest reason street captures return
        # nothing while close-up uploads score normally.
        if pitch is None:
            pitch = (max(0.0, min(30.0, degrees(atan2(height_m / 2 - _SV_CAMERA_HEIGHT_M, dist))))
                     if height_m else 12.0)
        if fov is None:
            if fit:
                # Overview: fit the whole wall, width included.
                spans = [s for s in (width_m and width_m * cos(radians(off)), height_m) if s]
                fov = (max(20.0, min(90.0, 1.15 * degrees(2 * atan(max(spans) / 2 / dist))))
                       if spans else 30.0)
            elif height_m:
                # Detail: fill the frame with the building's HEIGHT (plus a small
                # margin), so the wall occupies the picture without dragging in
                # sky and gardens. Stays narrow, so mm/px stays fine enough for
                # the model, which keeps ~80% of its detections at this size.
                fov = max(18.0, min(60.0, 1.25 * degrees(2 * atan(height_m / 2 / dist))))
            else:
                fov = 30.0
        pitch, fov = round(pitch, 1), round(fov, 1)

        # Sweep the tiles across the facade, centred on the aim, so N narrow crops
        # cover roughly the same width one wide shot would - at N times the detail.
        headings = [aim] if tiles == 1 else [
            (aim - fov * (tiles - 1) / 2 + fov * i) % 360.0 for i in range(tiles)
        ]

        images = []
        for h in headings:
            img_r = await client.get(
                STREETVIEW_BASE,
                params={"size": _STREETVIEW_MAX_SIZE, "pano": meta["pano_id"],
                        "heading": round(h, 2), "pitch": pitch, "fov": fov,
                        "return_error_code": "true", "key": key},
            )
            if img_r.status_code != 200:
                continue
            images.append({
                "b64": base64.b64encode(img_r.content).decode(),
                "heading": round(h, 2), "fov": fov, "pitch": pitch,
                "bytes": len(img_r.content),
            })

    if not images:
        raise HTTPException(502, "Street View returned no usable image for this facade.")

    return {
        "images": images,
        "orientation": orientation,
        "pano": pano_info,
        "facade": facade_info,
        # Ground sampling distance: how much wall one pixel covers. Below ~2 mm/px
        # hairline cracks are plausible; at 8 mm/px only staining, spalling and
        # gross cracking survive. Surfaced so the UI never oversells a capture.
        "mm_per_px": round(_streetview_mm_per_px(dist, fov), 1),
    }


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    from math import radians, sin, cos, asin, sqrt

    p1, p2 = radians(lat1), radians(lat2)
    dp, dl = p2 - p1, radians(lon2 - lon1)
    a = sin(dp / 2) ** 2 + cos(p1) * cos(p2) * sin(dl / 2) ** 2
    return 2 * 6371000.0 * asin(sqrt(a))


def _streetview_mm_per_px(distance_m: float, fov_deg: float, px: int = 640) -> float:
    """Millimetres of facade per image pixel, for an image `px` wide at `fov_deg`."""
    from math import radians, tan

    width_m = 2.0 * max(distance_m, 1.0) * tan(radians(fov_deg) / 2.0)
    return (width_m * 1000.0) / px


_VISION_DEFECT_CLASSES = ("crack", "leakage", "abscission", "corrosion", "bulge")


@app.post("/api/facade-vision")
async def facade_vision(request: Request, threshold: float = 0.3,
                        ai_round: int = Query(1, alias="round"), prior: str = ""):
    """Second-opinion facade defect detection using a general vision-language model
    (GPT-4o / Claude) to catch defects the specialised MBDD2025 detector may miss.

    Returns `{detections:[{box,label,score,source,note}], normalized:true, model}`
    where boxes are NORMALISED 0-1 (top-left origin). The frontend scales them into
    the ML detector's pixel space (it already knows the image dimensions) and merges
    the two, so the backend needs no image-decoding dependency."""
    import base64, re as _re, httpx  # noqa: F401

    body = await request.body()
    if not body:
        raise HTTPException(400, "Empty image body")

    anthropic_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not anthropic_key and not openai_key:
        return {"detections": [], "normalized": True, "model": None,
                "message": "No vision API key configured (set OPENAI_API_KEY or ANTHROPIC_API_KEY)."}

    b64 = base64.b64encode(body).decode()
    prompt = (
        "You are a building-facade condition inspector. Examine this facade photograph and "
        "identify visible DEFECTS, acting as a second opinion to a specialised detector.\n"
        "Defect types:\n"
        "- crack: cracks/fractures in render, masonry or concrete\n"
        "- leakage: water staining, damp patches, efflorescence, streaking, biological growth\n"
        "- abscission: spalling, flaking, delamination, missing render/plaster/tiles/brick\n"
        "- corrosion: rust stains, corroded metal, exposed/corroding rebar\n"
        "- bulge: bulging, deformation, detachment of the facade surface\n\n"
        "Return ONLY a JSON object, no prose:\n"
        '{"defects":[{"label":"crack|leakage|abscission|corrosion|bulge",'
        '"box":[x0,y0,x1,y1],"confidence":0.0-1.0,"note":"few words"}]}\n'
        "box coordinates are NORMALISED 0-1 with a top-left origin (x0,y0 = top-left, "
        "x1,y1 = bottom-right) and must tightly bound each defect. Report only genuine, "
        "clearly visible defects; if there are none return {\"defects\":[]}."
    )
    if ai_round >= 2:
        # Round 2 is a second, deliberately different look: it is told what the first
        # pass already found and asked only for what that pass MISSED, so the two
        # rounds add up instead of repeating each other. `prior` is a compact JSON
        # list of {label, box} with the same normalised boxes this endpoint returns.
        try:
            found = [p for p in (json.loads(prior) if prior else []) if isinstance(p, dict)][:40]
        except json.JSONDecodeError:
            found = []
        listing = "; ".join(f'{p.get("label", "?")} at {p.get("box")}' for p in found) or "none"
        prompt += (
            "\n\nA first inspection of this same photograph has ALREADY reported these defects "
            f"(normalised boxes): {listing}.\n"
            "Look again, slowly, and report ONLY ADDITIONAL defects that are not already listed. "
            "Check specifically for what a first glance misses: hairline or short cracks, "
            "early or faint staining and efflorescence, defects around window and door reveals, "
            "sills, lintels, balconies, the roof edge and the base of the wall, small patches of "
            "missing render or brick, and rust at fixings. Do not repeat or re-box anything "
            "already listed. If nothing further is visible return {\"defects\":[]}."
        )

    content_text: Optional[str] = None
    model_used: Optional[str] = None

    if anthropic_key:
        try:
            payload = {
                "model": "claude-sonnet-4-5", "max_tokens": 900,
                "messages": [{"role": "user", "content": [
                    {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": b64}},
                    {"type": "text", "text": prompt},
                ]}],
            }
            async with httpx.AsyncClient(timeout=45) as client:
                r = await client.post("https://api.anthropic.com/v1/messages",
                    headers={"x-api-key": anthropic_key, "anthropic-version": "2023-06-01",
                             "content-type": "application/json"}, json=payload)
                r.raise_for_status()
                content_text = r.json()["content"][0]["text"].strip()
                model_used = "claude-sonnet-4-5-vision"
        except Exception as exc:  # noqa: BLE001
            print(f"[facade-vision] Anthropic call failed: {exc}")

    if content_text is None and openai_key:
        # FACADE_VISION_MODEL picks the OpenAI model (default gpt-5.5); gpt-4o is the
        # fallback if that one is unavailable or errors, so a bad setting never
        # turns detection off. GPT-5 / o-series are reasoning models: they take
        # `max_completion_tokens` (which must leave room for the hidden reasoning,
        # or the visible answer comes back empty) and no `max_tokens`.
        preferred = os.environ.get("FACADE_VISION_MODEL", "gpt-5.5").strip() or "gpt-5.5"
        for model_name in dict.fromkeys([preferred, "gpt-4o"]):
            reasoning = model_name.startswith(("gpt-5", "o1", "o3", "o4"))
            payload = {
                "model": model_name,
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}", "detail": "high"}},
                ]}],
                **({"max_completion_tokens": 6000, "reasoning_effort": "low"} if reasoning else {"max_tokens": 900}),
            }
            try:
                async with httpx.AsyncClient(timeout=90) as client:
                    r = await client.post("https://api.openai.com/v1/chat/completions",
                        headers={"Authorization": f"Bearer {openai_key}"}, json=payload)
                    r.raise_for_status()
                    text = (r.json()["choices"][0]["message"].get("content") or "").strip()
                if text:
                    content_text, model_used = text, f"{model_name}-vision"
                    break
                print(f"[facade-vision] {model_name} returned no text; trying the fallback")
            except Exception as exc:  # noqa: BLE001
                body = getattr(getattr(exc, "response", None), "text", "")[:200]
                print(f"[facade-vision] OpenAI {model_name} failed: {exc} {body}")

    detections: list[dict] = []
    # Round 2 is asked to keep looking, which invites over-reporting; hold it to a
    # higher confidence than the first pass so "more" does not mean "more guesses".
    min_conf = max(threshold, 0.6) if ai_round >= 2 else threshold
    if content_text:
        m = _re.search(r'\{.*\}', content_text, _re.DOTALL)
        if m:
            try:
                for d in (json.loads(m.group()).get("defects") or []):
                    try:
                        conf = float(d.get("confidence", 0.5))
                        if conf < min_conf:
                            continue
                        box = d.get("box") or []
                        if len(box) != 4:
                            continue
                        x0, y0, x1, y1 = (float(v) for v in box)
                        # Coerce whatever scale the model used to normalised 0-1:
                        # 0-1 already, 0-100, or 0-1000 are all common.
                        mx = max(abs(x0), abs(y0), abs(x1), abs(y1))
                        div = 1.0
                        if mx > 1.5:
                            div = 100.0 if mx <= 100 else (1000.0 if mx <= 1000 else mx)
                        clamp = lambda v: max(0.0, min(1.0, v / div))
                        xa, xb = sorted((clamp(x0), clamp(x1)))
                        ya, yb = sorted((clamp(y0), clamp(y1)))
                        if xb - xa < 0.005 or yb - ya < 0.005:   # drop degenerate boxes
                            continue
                        label = str(d.get("label", "other")).lower().strip()
                        if label not in _VISION_DEFECT_CLASSES:
                            label = "other"
                        detections.append({
                            "label": label, "score": round(conf, 3),
                            "box": [round(xa, 4), round(ya, 4), round(xb, 4), round(yb, 4)],
                            "source": "ai", "round": ai_round, "note": str(d.get("note", ""))[:80],
                        })
                    except (TypeError, ValueError):
                        continue
            except json.JSONDecodeError:
                pass

    return {"detections": detections, "normalized": True, "model": model_used}


# ── Environmental analysis: outdoor thermal comfort (UTCI + solar MRT) ─────────
# MIT clean-room + the MIT-licensed pythermalcomfort library (no Ladybug code).
class ThermalComfortRequest(BaseModel):
    lat: float
    lon: float
    radius_m: float = 150
    grid_m: float = 5
    date: str = "2026-06-21"
    mode: str = "hourly"          # "hourly" (a day's frames) | "seasonal" (comfort %)
    country: str = "se"           # "se" | "gb"
    city_id: str = "gothenburg"
    scenario: Optional[Scenario] = None


@app.post("/api/analysis/thermal-comfort")
def api_thermal_comfort(req: ThermalComfortRequest):
    """Outdoor UTCI over a ground disc. mode='hourly' → per-hour frames for the
    given day (UTCI + stress category per cell). mode='seasonal' → per-cell share
    of daytime hours in the comfortable band, for each season. EPW climate +
    SolarCal solar MRT, shaded by the surrounding buildings."""
    epw_path = _analysis_epw_path(req.city_id)
    buildings = _analysis_buildings(req.country, req.city_id, req.scenario)
    if req.mode == "seasonal":
        from backend.thermal_comfort import compute_comfort_seasons
        return compute_comfort_seasons(req.lat, req.lon, req.radius_m, req.grid_m,
                                       buildings, str(epw_path))
    from backend.thermal_comfort import compute_comfort
    return compute_comfort(req.lat, req.lon, req.radius_m, req.grid_m,
                           buildings, str(epw_path), req.date)


# -- Static frontend (built React SPA + standalone 3D maps) -----------------
# Only mounted when the build output exists; harmless during local API-only dev.
_FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
_MAP_FILE      = PROJECT_ROOT / "assets" / "gothenburg_3d.html"
_UK_MAP_FILE   = PROJECT_ROOT / "assets" / "uk_3d.html"

@app.get("/gothenburg_3d.html", include_in_schema=False)
def _serve_map():
    if not _MAP_FILE.exists():
        raise HTTPException(404, "Map file not built into image")
    return FileResponse(_MAP_FILE, media_type="text/html")

@app.get("/uk_3d.html", include_in_schema=False)
def _serve_uk_map():
    if not _UK_MAP_FILE.exists():
        raise HTTPException(404, "UK map not built - run tools/uk/uk_data_pipeline.py then build.py")
    return FileResponse(_UK_MAP_FILE, media_type="text/html")

_BE_MAP_FILE = PROJECT_ROOT / "assets" / "be_3d.html"

@app.get("/be_3d.html", include_in_schema=False)
def _serve_be_map():
    if not _BE_MAP_FILE.exists():
        raise HTTPException(404, "Brussels map not built - run tools/be/be_data_pipeline.py then tools/be/build_be_viewer.py")
    return FileResponse(_BE_MAP_FILE, media_type="text/html")

if _FRONTEND_DIST.exists():
    from starlette.exceptions import HTTPException as StarletteHTTPException

    class _SPAStaticFiles(StaticFiles):
        """Serve real static files, fall back to index.html for client-side routes."""
        async def get_response(self, path, scope):
            try:
                return await super().get_response(path, scope)
            except StarletteHTTPException as exc:
                # An unknown /api/... address is a real 404, never the app page: a
                # cached HTML "200" for an endpoint that did not exist yet kept the
                # browser from ever reaching it once it did (2026-12-02).
                if exc.status_code == 404 and not str(scope.get("path", "")).startswith("/api/"):
                    return await super().get_response("index.html", scope)
                raise

    app.mount("/", _SPAStaticFiles(directory=str(_FRONTEND_DIST), html=True), name="spa")
