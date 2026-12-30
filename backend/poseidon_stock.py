"""Poseidon building stock: the user's manual corrections to the Boplats-derived
list shown on the Poseidon map (poseidon/ app).

One row per building outline the user has touched:
  status 'added'   = Poseidon owns it, though no Boplats floor plan showed it
  status 'removed' = matched from Boplats plans, but the user says it isn't Poseidon's

Buildings are keyed by the outline id used in poseidon/public/data/poseidon_map.json
(the centroid "lat,lon" to 5 decimals), and the addresses are stored alongside
so the list stays readable and usable if the outlines are ever rebuilt.

Also: values the user edits in the Building Table that feed the EPSM RC model
(building_edits), and the RC results per building body (rc_results, reused
while the inputs are unchanged) — see /rc-run.

Stored in data/poseidon_stock.sqlite3.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import math
import sqlite3
from functools import lru_cache
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

DB_PATH = Path(__file__).resolve().parents[1] / "data" / "poseidon_stock.sqlite3"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS stock_edits (
    building_id   TEXT PRIMARY KEY,
    status        TEXT NOT NULL CHECK (status IN ('added', 'removed')),
    address       TEXT,
    all_addresses TEXT,
    lat           REAL,
    lon           REAL,
    updated_at    TEXT NOT NULL
);
-- Values the user typed into the Building Table that feed the RC model
-- (floors, height_m, building_use, footprint_m2, u_wall, u_window, u_roof),
-- one JSON object per table row (keyed by the row's first outline id).
CREATE TABLE IF NOT EXISTS building_edits (
    row_id     TEXT PRIMARY KEY,
    edits      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- RC results per building body AND input set (the body's edits + the model's
-- source + the weather file), so going back to an earlier value is instant too.
CREATE TABLE IF NOT EXISTS rc_cache (
    body_id     TEXT NOT NULL,
    inputs_key  TEXT NOT NULL,
    result      TEXT NOT NULL,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (body_id, inputs_key)
);
-- Certificate details per address (heating, dates, property designation) from
-- the Boverket register, a static extract: looked up once, kept.
CREATE TABLE IF NOT EXISTS epc_cache (
    address TEXT PRIMARY KEY,
    info    TEXT NOT NULL
);
-- Renovation wizard data, per table row (first outline id):
--   history: past renovations [{id, component, year, uValue?, note?}] — a
--            recorded U-value becomes today's U in the RC model
--   facade:  façade-inspection summary (defect counts per class, photo count,
--            street-view-only / low-detail flags) — the F criterion
CREATE TABLE IF NOT EXISTS renovation_history (
    row_id     TEXT PRIMARY KEY,
    history    TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS facade_inspections (
    row_id     TEXT PRIMARY KEY,
    summary    TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- Saved renovation reports (the wizard's snapshot: ranking, measures, method).
CREATE TABLE IF NOT EXISTS reports (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    created_at TEXT NOT NULL,
    content    TEXT NOT NULL
);
-- Shared wizard settings (weights, AHP judgements, flagged buildings).
CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- Projects (2026-12-30): a named piece of work, shared by everyone. Its settings live in
-- the settings table under "p:<project id>:<key>"; one version is kept per project per day
-- (the state before that day's first change) so a bad day can be undone.
CREATE TABLE IF NOT EXISTS projects (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0
);
-- PVGIS hourly solar output per kWp (2026-12-30): one row per location + panel settings.
CREATE TABLE IF NOT EXISTS pv_cache (
    key        TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    value      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_versions (
    project_id TEXT NOT NULL,
    label      TEXT NOT NULL,
    created_at TEXT NOT NULL,
    state      TEXT NOT NULL,
    PRIMARY KEY (project_id, label)
);
"""


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(DB_PATH), timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(_SCHEMA)
    # Earlier builds kept one result per body (rc_results); carry those over once.
    if con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rc_results'").fetchone():
        con.execute("INSERT OR IGNORE INTO rc_cache SELECT body_id, inputs_key, result, computed_at FROM rc_results")
        con.execute("DROP TABLE rc_results")
        con.commit()
    return con


class Edit(BaseModel):
    id: str = Field(max_length=40)
    address: str | None = Field(default=None, max_length=300)
    all_addresses: str | None = Field(default=None, max_length=4000)
    lat: float | None = None
    lon: float | None = None


class EditSet(BaseModel):
    added: list[Edit] = Field(default_factory=list, max_length=20000)
    removed: list[Edit] = Field(default_factory=list, max_length=20000)


def _read() -> dict:
    with _connect() as con:
        rows = con.execute("SELECT * FROM stock_edits ORDER BY address").fetchall()
    out: dict = {"added": [], "removed": [], "updated_at": None}
    for r in rows:
        out[r["status"]].append({"id": r["building_id"], "address": r["address"], "all_addresses": r["all_addresses"],
                                 "lat": r["lat"], "lon": r["lon"], "updated_at": r["updated_at"]})
        out["updated_at"] = max(out["updated_at"] or "", r["updated_at"])
    return out


def _replace(body: EditSet) -> dict:
    """The map always sends its whole edit set, so saving = replace."""
    ids = [e.id for e in body.added] + [e.id for e in body.removed]
    if len(ids) != len(set(ids)):
        raise HTTPException(400, "A building cannot be both added and removed")
    now = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with _connect() as con:
        old = {r["building_id"]: r for r in con.execute("SELECT * FROM stock_edits")}
        con.execute("DELETE FROM stock_edits")
        for status, edits in (("added", body.added), ("removed", body.removed)):
            for e in edits:
                prev = old.get(e.id)
                # keep the original timestamp for rows that did not change
                ts = prev["updated_at"] if prev is not None and prev["status"] == status else now
                con.execute(
                    "INSERT INTO stock_edits VALUES (?,?,?,?,?,?,?)",
                    (e.id, status, e.address, e.all_addresses, e.lat, e.lon, ts),
                )
    return _read()


class AddressList(BaseModel):
    addresses: list[str] = Field(default_factory=list, max_length=20000)


# The register is a static yearly extract and the lookup takes 5–20 s for the
# whole stock (it also slowed every other request while it ran), so answers are
# saved in epc_cache and only new addresses are looked up.
_EPC_MEMO: dict[str, dict] = {}


def _epc_details(addresses: list[str]) -> dict:
    """Per address: heating system + certificate issue/expiry (the planner's own
    /api/epc/heating logic) and the property designation (fastighetsbeteckning,
    IdFastBet) from the Boverket EPC register. Gothenburg only."""
    if not _EPC_MEMO:
        with _connect() as con:
            _EPC_MEMO.update({r["address"]: json.loads(r["info"]) for r in con.execute("SELECT * FROM epc_cache")})
    todo = [a for a in addresses if a not in _EPC_MEMO]
    if todo:
        got = _epc_details_uncached(todo)
        if not got.get("available", True):
            return got
        rows = []
        for a in todo:
            _EPC_MEMO[a] = got["results"].get(a) or {}
            rows.append((a, json.dumps(_EPC_MEMO[a])))
        with _connect() as con:
            con.executemany("INSERT OR REPLACE INTO epc_cache VALUES (?,?)", rows)
    return {"results": {a: _EPC_MEMO[a] for a in addresses if _EPC_MEMO.get(a)}, "available": True}


def _epc_details_uncached(addresses: list[str]) -> dict:
    import re
    from backend import main as m   # lazy: main imports this module

    heat = m.epc_heating(m.EpcHeatingRequest(addresses=addresses, city_id="gothenburg"))
    out = {a: dict(v) if v else {} for a, v in heat.get("results", {}).items()}
    if not heat.get("available", True):
        return {"results": out, "available": False}

    norm = lambda s: re.sub(r"\s+", "", (s or "").lower())
    wanted = {norm(a): a for a in addresses if norm(a)}
    if wanted:
        con = m._epc_con()
        try:
            keys = list(wanted)
            ph = ", ".join(["?"] * len(keys))
            rows = con.execute(
                "SELECT lower(regexp_replace(IdAdr, '\\s+', '', 'g')) AS k, IdFastBet, CAST(Godkand AS VARCHAR) "
                f"FROM epc WHERE IdKommun = ? AND lower(regexp_replace(IdAdr, '\\s+', '', 'g')) IN ({ph})",
                ["Göteborg", *keys],
            ).fetchall()
        finally:
            con.close()
        newest: dict[str, tuple[str, str]] = {}
        for k, fast, god in rows:
            if fast and (k not in newest or (god or "") > newest[k][1]):
                newest[k] = (fast, god or "")
        for k, (fast, _) in newest.items():
            out.setdefault(wanted[k], {})["property"] = fast
    return {"results": out, "available": True}


# ── Building Table edits + EPSM RC runs ──────────────────────────────────────

# Table fields the RC model reads (backend/main.py _EDITABLE_MODEL_FIELDS + footprint).
MODEL_FIELDS = ("floors", "height_m", "building_use", "footprint_m2", "u_wall", "u_window", "u_roof", "u_floor",
                # 2026-12-01: the main planner's Step 3 model-input fields (main._EDITABLE_MODEL_FIELDS)
                "atemp", "dhw_kwh_m2", "ventilation", "shared_walls", "attic")
_CHOICE_FIELDS = {"ventilation": {"FTX", "FT", "F", "S"}, "shared_walls": {"on", "off"}, "attic": {"heated", "unheated"}}

# Bump when the stored result's shape changes, so older cache rows are redone.
# 5 (2026-12-01): the main planner's validated method - floors/height/attic/basement
# rules, shared walls, the declaration's ventilation and completed measures, Göteborg
# City weather, ISO 13790 thermal mass for homes (main._with_height_fix,
# _with_epc_details, rc_engine) - instead of this module's own floors/height correction.
RESULT_VERSION = "5"   # 2: + U-values used and their source; 3: floors/height checked against Atemp; 4: + envelope areas


def _clean_edits(edits: dict) -> dict:
    out = {}
    for k in MODEL_FIELDS:
        v = edits.get(k)
        if v is None or v == "":
            continue
        if k == "building_use":
            out[k] = str(v)[:40]
        elif k in _CHOICE_FIELDS:
            if str(v) not in _CHOICE_FIELDS[k]:
                raise HTTPException(400, f"{k} must be one of {sorted(_CHOICE_FIELDS[k])}")
            out[k] = str(v)
        else:
            try:
                fv = float(v)
            except (TypeError, ValueError):
                raise HTTPException(400, f"{k} must be a number")
            if not (0 < fv < 100000):
                raise HTTPException(400, f"{k} is out of range")
            out[k] = fv
    return out


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _get_building_edits() -> dict:
    with _connect() as con:
        return {r["row_id"]: json.loads(r["edits"]) for r in con.execute("SELECT * FROM building_edits")}


class RowEdits(BaseModel):
    edits: dict[str, Any] = Field(default_factory=dict)


def _put_building_edits(row_id: str, body: RowEdits) -> dict:
    e = _clean_edits(body.edits)
    with _connect() as con:
        if e:
            con.execute("INSERT OR REPLACE INTO building_edits VALUES (?,?,?)", (row_id, json.dumps(e), _now()))
        else:
            con.execute("DELETE FROM building_edits WHERE row_id = ?", (row_id,))
    return {"row_id": row_id, "edits": e}


class RcBody(BaseModel):
    id: str = Field(max_length=40)          # outline id ("lat,lon" centroid)
    lat: float
    lon: float
    address: str | None = None
    edits: dict[str, Any] = Field(default_factory=dict)
    # U-values from recorded renovations ("wall"/"roof"/"win"/"floor"); a value
    # typed into the table (edits) still wins, as in the planner.
    recorded_u: dict[str, float] = Field(default_factory=dict)
    # This body's share of the certificate's heated area (Atemp, m²) — the
    # measured floor area the geometry check holds floors and height against.
    atemp: float | None = None


# Floors/height sanity check against the certificate's Atemp. The building
# register's floor counts and heights disagree with each other for some
# buildings (1 floor at 21 m), and the model then gets a fraction of the real
# floor area — heating per m² comes out 3–6× too high and the building tops the
# ranking for the wrong reason. Atemp is measured, so it decides the floors.
STOREY_MIN_M, STOREY_MAX_M, STOREY_TYPICAL_M = 2.3, 4.5, 3.0


def _atemp_geometry(building: dict, atemp: float | None) -> tuple[dict, str]:
    """→ (building, flag). Flags: ok | floors_from_atemp | height_from_floors |
    floors_from_atemp+height | outline_mismatch (outline can't be this building)."""
    if not atemp or atemp <= 0:
        return building, "ok"
    try:
        fp = float(building.get("footprint_m2") or 0)
        floors = int(round(float(building.get("floors") or 0)))
        h = float(building.get("height") or 0)
    except (TypeError, ValueError):
        return building, "ok"
    if fp <= 0:
        return building, "ok"
    fl_a = atemp / fp
    if fl_a < 0.6 or fl_a > 40:        # e.g. a 6 m² fragment carrying an 8,000 m² certificate
        return building, "outline_mismatch"
    b, flag = dict(building), "ok"
    if floors <= 0 or abs(floors - fl_a) / fl_a > 0.35:
        b["floors"] = max(1, round(fl_a))
        flag = "floors_from_atemp"
    per = h / b["floors"] if h > 0 else 0
    if h > 0 and not (STOREY_MIN_M <= per <= STOREY_MAX_M):
        b["height"] = round(b["floors"] * STOREY_TYPICAL_M, 1)
        flag = "height_from_floors" if flag == "ok" else flag + "+height"
    return b, flag


def _clean_recorded(r: dict) -> dict:
    out = {}
    for k in ("wall", "roof", "win", "floor"):
        try:
            v = float(r.get(k)) if r.get(k) not in (None, "") else None
        except (TypeError, ValueError):
            v = None
        if v is not None and 0 < v < 10:
            out[k] = round(v, 4)
    return out


class RcRun(BaseModel):
    bodies: list[RcBody] = Field(max_length=200)
    force: bool = False


@lru_cache(maxsize=1)
def _model_token() -> str:
    """Changes when the RC model's code changes, so cached results are redone."""
    src = Path(__file__).with_name("rc_engine.py")
    return hashlib.sha1(src.read_bytes()).hexdigest()[:12] if src.exists() else "none"


def _epw_name() -> str:
    from backend import main as m
    m._se_cities()
    return m.CITY_TO_EPW.get("gothenburg")


MAP_FILE = Path(__file__).resolve().parent.parent / "poseidon" / "public" / "data" / "poseidon_map.json"
_extra_cache: dict = {"mtime": None, "data": {}}


def _extra_outlines() -> dict[str, dict]:
    """Buildings on Poseidon's properties that the planner's building data lacks (Lantmäteriet's
    outline only - north of 57.80° N, new buildings; `lm: true` in poseidon_map.json, built by
    tools/poseidon/build_poseidon_map.py from the property register). Keyed by outline id, as the
    planner's building record the RC model reads, so such a body is simulated as ITSELF - the usual
    lookup would take the nearest planner outline within 150 m, i.e. another building."""
    try:
        mt = MAP_FILE.stat().st_mtime
    except OSError:
        return {}
    if _extra_cache["mtime"] != mt:
        out = {}
        for b in json.loads(MAP_FILE.read_text(encoding="utf-8")).get("buildings", []):
            if not b.get("lm"):
                continue
            ring = [list(p) for p in b["poly"]]
            if ring and ring[0] != ring[-1]:
                ring.append(ring[0])
            out[b["id"]] = {
                "coordinates": [ring], "height": b.get("height"), "floors": b.get("floors"), "year": b.get("year"),
                "area": b.get("atemp"), "footprint_m2": b.get("footprint"), "energy": b.get("energy"), "eclass": b.get("eclass"),
                "has_epc": b.get("has_epc"), "use_cat": b.get("use") or "bostad_flerfamilj", "andamal": "Bostad;Flerfamiljshus",
                "address": b.get("addr"), "all_addresses": b.get("addrs"), "cert_addresses": b.get("addrs"),
                "tabula_period": b.get("period"), "tabula_u_wall": b.get("u_wall"), "tabula_u_roof": b.get("u_roof"),
                "tabula_u_win": b.get("u_win"), "source": "lantmateriet",
            }
        _extra_cache.update(mtime=mt, data=out)
    return _extra_cache["data"]


# ── Shared walls between entrances and touching blocks (2026-12-30, user) ────
# A block split into one building per entrance (split_by_entrance.py), or a block that touches
# the next one, has walls with heated rooms on both sides: no heat loss and no windows there
# (Doktor Forselius backe: the cut walls between entrances were modelled as outside walls with
# windows). Same rule as tools/se/terraced_houses.py for houses: an edge of at least
# PARTY_MIN_EDGE_M whose midpoint lies within PARTY_TOUCH_M of another building's outline is
# shared. The RC model (rc_engine) treats walls with these midpoints as adiabatic.
PARTY_TOUCH_M = 0.6
PARTY_MIN_EDGE_M = 2.0
_party_cache: dict = {"mtime": None, "tree": None, "polys": [], "ids": [], "rings": {}}


def _party_index():
    from shapely.geometry import Polygon
    from shapely.strtree import STRtree
    mt = MAP_FILE.stat().st_mtime
    if _party_cache["mtime"] != mt:
        polys, ids, rings = [], [], {}
        lat0 = 57.7
        kx, ky = 111320.0 * math.cos(math.radians(lat0)), 110540.0
        for b in json.loads(MAP_FILE.read_text(encoding="utf-8")).get("buildings", []):
            ring = b.get("poly") or []
            if len(ring) < 3:
                continue
            xy = [((lon - 11.97) * kx, (lat - lat0) * ky) for lon, lat in ring]
            try:
                pg = Polygon(xy)
                if not pg.is_valid:
                    pg = pg.buffer(0)
            except Exception:  # noqa: BLE001 - an odd outline is skipped, not fatal
                continue
            polys.append(pg); ids.append(b["id"]); rings[b["id"]] = (ring, xy)
        _party_cache.update(mtime=mt, tree=STRtree(polys) if polys else None, polys=polys, ids=ids, rings=rings)
    return _party_cache


def _party_walls(body_id: str) -> list[list[float]]:
    """[[lon, lat], …] midpoints of the outline's walls shared with another building."""
    from shapely.geometry import Point
    try:
        ix = _party_index()
    except OSError:
        return []
    got = ix["rings"].get(body_id)
    if not got or ix["tree"] is None:
        return []
    ring, xy = got
    me = ix["ids"].index(body_id)
    mine = ix["polys"][me]
    n = len(xy) - (1 if xy[0] == xy[-1] else 0)

    def neighbour(j: int) -> bool:
        if j == me:
            return False
        other = ix["polys"][j]
        # a second outline of the SAME building (two sources) overlaps it: not a neighbour
        try:
            return mine.intersection(other).area < 0.2 * min(mine.area, other.area)
        except Exception:  # noqa: BLE001
            return False

    out = []
    for i in range(n):
        (x0, y0), (x1, y1) = xy[i], xy[(i + 1) % n]
        if math.hypot(x1 - x0, y1 - y0) < PARTY_MIN_EDGE_M:
            continue
        mid = Point((x0 + x1) / 2, (y0 + y1) / 2)
        near = ix["tree"].query(mid.buffer(PARTY_TOUCH_M))
        if any(ix["polys"][int(j)].distance(mid) < PARTY_TOUCH_M and neighbour(int(j)) for j in near):
            (lo0, la0), (lo1, la1) = ring[i], ring[(i + 1) % n]
            out.append([round((lo0 + lo1) / 2, 7), round((la0 + la1) / 2, 7)])
    return out


def _inputs_key(b: "RcBody", epw_name: str) -> str:
    rec = _clean_recorded(b.recorded_u)
    parts = [_clean_edits(b.edits), _model_token(), epw_name, RESULT_VERSION,
             round(b.atemp) if b.atemp else None]
    if rec:   # only when present, so results cached before history existed stay valid
        parts.append(rec)
    extra = _extra_outlines().get(b.id)
    if extra:   # a Lantmäteriet-only outline: its own record decides the result
        parts.append({k: v for k, v in extra.items() if k != "coordinates"})
    party = _party_walls(b.id)
    if party:   # only when present, so results without shared walls stay cached
        parts.append({"party_walls": party, "v": 2})   # v2: the midpoints are in the result too
    return hashlib.sha1(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def _u_sources(building: dict, edits: dict, archetype: str | None) -> dict:
    """Where each U-value the RC model used came from — the same precedence as
    rc_engine.model_inputs' today(): user/recorded > EPC > EPSM archetype > TABULA > default."""
    from tools.idf import defaults as D
    parts = set(D.EPSM_ARCHETYPE_PARTS) if archetype else set()
    out = {}
    for part, field in (("wall", "u_wall"), ("roof", "u_roof"), ("win", "u_window"), ("floor", "u_floor")):
        if edits.get(field):
            src = "you"
        elif building.get(f"u_{part}_recorded"):
            src = "recorded"
        elif building.get(f"u_{part}_epc"):
            src = "epc"
        elif part != "floor" and "fabric" in parts:
            src = "epsm"
        elif part == "floor" and "ground" in parts:
            src = "epsm"      # ISO 13370 slab from the archetype's floor construction
        elif building.get(f"tabula_u_{part}"):
            src = "tabula"
        else:
            src = "default"
        out[part] = src
    return out


def _saved_results(bodies: list["RcBody"], epw_name: str) -> tuple[dict, dict]:
    """Saved results still valid for these bodies' current inputs → (results, keys)."""
    keys = {b.id: _inputs_key(b, epw_name) for b in bodies}
    out: dict = {}
    wanted = list(keys.values())
    with _connect() as con:
        for i in range(0, len(wanted), 900):         # SQLite's bound-parameter limit
            part = wanted[i:i + 900]
            for r in con.execute(f"SELECT * FROM rc_cache WHERE inputs_key IN ({','.join('?' * len(part))})", part):
                if keys.get(r["body_id"]) == r["inputs_key"]:
                    out[r["body_id"]] = {**json.loads(r["result"]), "computed_at": r["computed_at"], "cached": True}
    return out, keys


class RcCachedRequest(BaseModel):
    bodies: list[RcBody] = Field(max_length=20000)


def _rc_cached(req: RcCachedRequest) -> dict:
    """Load saved RC results without simulating anything; list what needs a run
    (never run, or inputs changed since)."""
    res, _ = _saved_results(req.bodies, _epw_name())
    return {"results": res, "missing": [b.id for b in req.bodies if b.id not in res]}


def _rc_run(req: RcRun) -> dict:
    from backend import main as m
    from backend import rc_engine

    epw_name = _epw_name()
    epw = str(m.EPW_DIR / epw_name)
    cached, keys = _saved_results(req.bodies, epw_name) if not req.force else ({}, {b.id: _inputs_key(b, epw_name) for b in req.bodies})

    out, fresh = {}, []
    for b in req.bodies:
        if b.id in cached:
            out[b.id] = cached[b.id]
            continue
        try:
            e = _clean_edits(b.edits)
            building = m._resolve_sim_building("se", "gothenburg", b.lat, b.lon, dict(_extra_outlines().get(b.id) or {}) or None)
            c_lat, c_lon = m._polygon_centroid(building.get("coordinates") or [])
            # Recorded renovations first, then the table's own values on top (a
            # typed value wins). u_floor is not a Step 2 table field, so it goes
            # through the planner's recorded-U path too.
            # walls shared with the next entrance or block: no heat loss, no windows
            # (before the edits: "shared walls: off" in the table removes them again)
            if not building.get("party_wall_midpoints"):
                party = _party_walls(b.id)
                if party:
                    building = {**building, "party_wall_midpoints": party}   # a copy: the planner's record stays as it is
            rec = _clean_recorded(b.recorded_u)
            if e.get("u_floor"):
                rec["floor"] = e["u_floor"]
            building = m._with_recorded_u(building, rec or None)
            building = m._with_user_edits_then_fix(building, e or None, "se", "gothenburg")
            # Floors, heights, attic and basement now follow the main planner's
            # validated rules (main._with_height_fix, run inside
            # _with_user_edits_then_fix above). This module only flags an outline
            # that cannot be the certificate's building (no E score, "?" in the table).
            geometry = "ok"
            if not (e.get("floors") or e.get("height_m")):   # a value the user typed is the answer
                _, flag = _atemp_geometry(building, b.atemp)
                geometry = "outline_mismatch" if flag == "outline_mismatch" else (
                    "floors_from_atemp" if building.get("floors_source") == "certificate_heated_area"
                    else "height_from_floors" if building.get("height_corrected_from_m") else "ok")
            r = rc_engine.simulate(building, "se", epw, {}, hourly=False)
            inp = r.get("inputs") or {}
            res = {
                "heating_kwh": r.get("heating_kwh"), "heating_kwh_m2_yr": r.get("heating_kwh_m2_yr"),
                "peak_heating_kw": r.get("peak_heating_kw"), "peak_heating_w_m2": r.get("peak_heating_w_m2"),
                "dhw_kwh": r.get("dhw_kwh"), "floor_area_m2": r.get("floor_area_m2"),
                # which outline the model used, so a wrong match can be spotted
                "model_address": building.get("address"),
                "model_offset_m": round(m._haversine_m(b.lat, b.lon, c_lat, c_lon), 1),
                # what the model actually used, so the table can show it (transparency)
                "u_used": inp.get("u"),
                "u_source": _u_sources(building, e, inp.get("archetype")),
                "archetype": inp.get("archetype"),
                "floors_used": building.get("floors"), "height_used": building.get("height"),
                "ach": inp.get("ach"), "setpoint_c": inp.get("setpoint_c"),
                "geometry": geometry, "atemp": b.atemp,
                # envelope areas the model used — the quantities measures are costed on
                "wall_area_m2": inp.get("wall_area_m2"), "window_area_m2": inp.get("window_area_m2"),
                "roof_area_m2": inp.get("roof_area_m2"),
                # the main planner's rules that applied (RESULT_VERSION 5)
                "ventilation": building.get("vent_declared"), "ventilation_source": building.get("vent_source"),
                "shared_walls": len(building.get("party_wall_midpoints") or []),
                "party_walls": building.get("party_wall_midpoints") or None,   # [lon, lat] midpoints: the 3D view draws them windowless
                "terraced": building.get("terraced"), "heated_basement": bool(building.get("heated_basement")),
                "floors_source": building.get("floors_source"),
                "height_note": building.get("height_corrected_reason"), "outline_height_m": building.get("height_corrected_from_m"),
                "declared_measures": building.get("declared_measures"),
            }
        except HTTPException as exc:
            res = {"error": str(exc.detail)}
        except Exception as exc:  # noqa: BLE001 — one odd outline must not sink the batch
            res = {"error": f"{type(exc).__name__}: {exc}"}
        now = _now()
        out[b.id] = {**res, "computed_at": now, "cached": False}
        if "error" not in res:
            fresh.append((b.id, keys[b.id], json.dumps(res), now))
    if fresh:
        with _connect() as con:
            con.executemany("INSERT OR REPLACE INTO rc_cache VALUES (?,?,?,?)", fresh)
    return {"engine": "EPSM RC (epsm_rc 5R1C)", "weather": epw_name, "results": out}


# ── Renovation wizard storage ────────────────────────────────────────────────

_KV_TABLES = {"history": ("renovation_history", "history"), "facade": ("facade_inspections", "summary")}


def _kv_all(kind: str) -> dict:
    table, col = _KV_TABLES[kind]
    with _connect() as con:
        return {r["row_id"]: json.loads(r[col]) for r in con.execute(f"SELECT row_id, {col} FROM {table}")}


def _kv_put(kind: str, row_id: str, value: Any) -> dict:
    table, col = _KV_TABLES[kind]
    if len(row_id) > 40:
        raise HTTPException(400, "bad row id")
    blob = json.dumps(value)
    if len(blob) > 200_000:
        raise HTTPException(413, "too large")
    empty = value in (None, {}, []) or (kind == "history" and not (value or {}).get("renovations"))
    with _connect() as con:
        if empty:
            con.execute(f"DELETE FROM {table} WHERE row_id = ?", (row_id,))
        else:
            con.execute(f"INSERT OR REPLACE INTO {table} (row_id, {col}, updated_at) VALUES (?,?,?)", (row_id, blob, _now()))
    return {"row_id": row_id, "value": None if empty else value}


def _settings_get(key: str) -> Any:
    with _connect() as con:
        r = con.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return json.loads(r["value"]) if r else None


def _settings_put(key: str, value: Any) -> Any:
    if len(key) > 60 or len(json.dumps(value)) > 100_000:
        raise HTTPException(400, "bad setting")
    with _connect() as con:
        if key.startswith("p:"):
            pid = key.split(":", 2)[1]
            if not con.execute("SELECT 1 FROM projects WHERE id = ?", (pid,)).fetchone():
                raise HTTPException(404, "No such project")
            _daily_version(con, pid)
            con.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (_now(), pid))
        con.execute("INSERT OR REPLACE INTO settings VALUES (?,?,?)", (key, json.dumps(value), _now()))
    return value


# ── Projects ────────────────────────────────────────────────────────────────
# The keys a project holds. Everything else (building table, renovation history,
# façade inspections, the Material Bank) is shared by all projects.
PROJECT_KEYS = ("selection", "scenarios", "measures", "flagged", "wizard-scope", "designer-builds",
                "temp-housing", "staged-settings", "assumptions", "priority-weights", "hvac-assumptions",
                "heat-price", "el-price")
_KEEP_VERSIONS = 40


def _pk(pid: str, key: str) -> str:
    return f"p:{pid}:{key}"


def _project_state(con: sqlite3.Connection, pid: str) -> dict:
    pre = f"p:{pid}:"
    rows = con.execute("SELECT key, value FROM settings WHERE key LIKE ?", (pre + "%",)).fetchall()   # ids are hex
    return {r["key"][len(pre):]: json.loads(r["value"]) for r in rows if r["key"].startswith(pre)}


def _write_state(con: sqlite3.Connection, pid: str, state: dict) -> None:
    con.execute("DELETE FROM settings WHERE key LIKE ?", (f"p:{pid}:%",))
    for k, v in state.items():
        if k in PROJECT_KEYS:
            con.execute("INSERT OR REPLACE INTO settings VALUES (?,?,?)", (_pk(pid, k), json.dumps(v), _now()))


def _save_version(con: sqlite3.Connection, pid: str, label: str) -> None:
    state = _project_state(con, pid)
    if not state:
        return
    con.execute("INSERT OR REPLACE INTO project_versions VALUES (?,?,?,?)", (pid, label, _now(), json.dumps(state)))
    old = con.execute("SELECT label FROM project_versions WHERE project_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?",
                      (pid, _KEEP_VERSIONS)).fetchall()
    for r in old:
        con.execute("DELETE FROM project_versions WHERE project_id = ? AND label = ?", (pid, r["label"]))


def _daily_version(con: sqlite3.Connection, pid: str) -> None:
    """Before the first change of a day, keep the project as it was (label = that day)."""
    day = _dt.datetime.now().strftime("%Y-%m-%d")
    if not con.execute("SELECT 1 FROM project_versions WHERE project_id = ? AND label = ?", (pid, day)).fetchone():
        _save_version(con, pid, day)


def _summary(con: sqlite3.Connection, r: sqlite3.Row) -> dict:
    st = _project_state(con, r["id"])
    return {"id": r["id"], "name": r["name"], "created_at": r["created_at"], "updated_at": r["updated_at"],
            "archived": bool(r["archived"]), "buildings": len(st.get("selection") or []),
            "options": len(st.get("scenarios") or []), "designed": len(st.get("measures") or {})}


def _migrate_shared(con: sqlite3.Connection) -> None:
    """First run with projects: the work saved before projects existed becomes the first project."""
    if con.execute("SELECT 1 FROM projects").fetchone():
        return
    q = ",".join("?" * len(PROJECT_KEYS))
    rows = con.execute(f"SELECT key, value, updated_at FROM settings WHERE key IN ({q})", PROJECT_KEYS).fetchall()
    if not rows:
        return
    last = _dt.date.fromisoformat(max(r["updated_at"] for r in rows)[:10])
    name = f"Work up to {last.day} {last.strftime('%b %Y')}"
    import uuid
    pid = uuid.uuid4().hex[:10]
    con.execute("INSERT INTO projects VALUES (?,?,?,?,0)", (pid, name, _now(), _now()))
    for r in rows:
        con.execute("INSERT OR REPLACE INTO settings VALUES (?,?,?)", (_pk(pid, r["key"]), r["value"], r["updated_at"]))


def _projects_list() -> list:
    with _connect() as con:
        _migrate_shared(con)
        rows = con.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
        return [_summary(con, r) for r in rows]


class NewProject(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    copy_from: str | None = Field(default=None, max_length=20)


class ProjectPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    archived: bool | None = None


class RestoreBody(BaseModel):
    label: str = Field(min_length=1, max_length=60)


def _project_row(con: sqlite3.Connection, pid: str) -> sqlite3.Row:
    r = con.execute("SELECT * FROM projects WHERE id = ?", (pid,)).fetchone()
    if not r:
        raise HTTPException(404, "No such project")
    return r


def _project_create(body: NewProject) -> dict:
    import uuid
    pid = uuid.uuid4().hex[:10]
    with _connect() as con:
        state = _project_state(con, body.copy_from) if body.copy_from else {}
        if body.copy_from:
            _project_row(con, body.copy_from)
        con.execute("INSERT INTO projects VALUES (?,?,?,?,0)", (pid, body.name.strip(), _now(), _now()))
        _write_state(con, pid, state)
        return _summary(con, _project_row(con, pid))


def _project_patch(pid: str, body: ProjectPatch) -> dict:
    with _connect() as con:
        _project_row(con, pid)
        if body.name is not None:
            con.execute("UPDATE projects SET name = ? WHERE id = ?", (body.name.strip(), pid))
        if body.archived is not None:
            con.execute("UPDATE projects SET archived = ? WHERE id = ?", (int(body.archived), pid))
        return _summary(con, _project_row(con, pid))


def _project_delete(pid: str) -> dict:
    with _connect() as con:
        r = _project_row(con, pid)
        if not r["archived"]:
            raise HTTPException(400, "Archive the project before deleting it")
        con.execute("DELETE FROM settings WHERE key LIKE ?", (f"p:{pid}:%",))
        con.execute("DELETE FROM project_versions WHERE project_id = ?", (pid,))
        con.execute("DELETE FROM projects WHERE id = ?", (pid,))
    return {"deleted": pid}


def _project_versions(pid: str) -> list:
    with _connect() as con:
        _project_row(con, pid)
        rows = con.execute("SELECT label, created_at, state FROM project_versions WHERE project_id = ? ORDER BY created_at DESC", (pid,)).fetchall()
    out = []
    for r in rows:
        st = json.loads(r["state"])
        out.append({"label": r["label"], "created_at": r["created_at"], "buildings": len(st.get("selection") or []),
                    "options": len(st.get("scenarios") or []), "designed": len(st.get("measures") or {})})
    return out


def _project_restore(pid: str, body: RestoreBody) -> dict:
    with _connect() as con:
        _project_row(con, pid)
        v = con.execute("SELECT state FROM project_versions WHERE project_id = ? AND label = ?", (pid, body.label)).fetchone()
        if not v:
            raise HTTPException(404, "No such version")
        # the state being replaced is kept too, so a restore can be undone
        _save_version(con, pid, "before restore " + _dt.datetime.now().strftime("%Y-%m-%d %H:%M"))
        _write_state(con, pid, json.loads(v["state"]))
        con.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (_now(), pid))
        return _summary(con, _project_row(con, pid))


class AnyValue(BaseModel):
    value: Any = None


class NewReport(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    content: dict[str, Any]


def _reports_list() -> list:
    with _connect() as con:
        rows = con.execute("SELECT id, title, created_at, content FROM reports ORDER BY created_at DESC").fetchall()
    out = []
    for r in rows:
        c = json.loads(r["content"])
        out.append({"id": r["id"], "title": r["title"], "created_at": r["created_at"],
                    "buildings": len(c.get("ranking") or []), "measures": len(c.get("measures") or []),
                    "project": c.get("project")})
    return out


def _report_get(rid: str) -> dict:
    with _connect() as con:
        r = con.execute("SELECT * FROM reports WHERE id = ?", (rid,)).fetchone()
    if not r:
        raise HTTPException(404, "No such report")
    return {"id": r["id"], "title": r["title"], "created_at": r["created_at"], "content": json.loads(r["content"])}


def _report_create(body: NewReport) -> dict:
    import uuid
    blob = json.dumps(body.content)
    if len(blob) > 5_000_000:
        raise HTTPException(413, "report too large")
    rid = uuid.uuid4().hex[:12]
    with _connect() as con:
        con.execute("INSERT INTO reports VALUES (?,?,?,?)", (rid, body.title.strip(), _now(), blob))
    return _report_get(rid)


def _report_delete(rid: str) -> dict:
    with _connect() as con:
        con.execute("DELETE FROM reports WHERE id = ?", (rid,))
    return {"deleted": rid}


# ── Solar panels: PVGIS hourly output (2026-12-30) ─────────────────────────────
# PVGIS v5.3 seriescalc (EU Joint Research Centre), 1 kWp, every hour of 2019–2023, averaged to one
# typical year of 8,760 hours (29 Feb dropped). The Wizard scales it to the system size and matches it
# with the building's own electricity use hour by hour. Cached for good: the same roof setting is
# fetched once.
PV_YEARS = (2019, 2023)


class PvRequest(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    angle: float = Field(default=30, ge=0, le=90)        # tilt from horizontal
    aspect: float = Field(default=0, ge=-180, le=180)    # 0 = south, -90 = east, 90 = west (PVGIS)
    optimal: bool = False                                 # let PVGIS pick tilt and orientation
    loss: float = Field(default=14, ge=0, le=60)          # system losses, %
    tech: str = Field(default="crystSi", pattern="^(crystSi|CIS|CdTe|Unknown)$")
    mounting: str = Field(default="building", pattern="^(free|building)$")
    raddb: str = Field(default="PVGIS-SARAH3", pattern="^(PVGIS-SARAH3|PVGIS-ERA5)$")
    horizon: bool = True


def _pv_key(q: PvRequest) -> str:
    return json.dumps([round(q.lat, 3), round(q.lon, 3), round(q.angle), round(q.aspect), q.optimal, round(q.loss, 1),
                       q.tech, q.mounting, q.raddb, q.horizon, PV_YEARS])


def _pv_cached(key: str) -> dict | None:
    with _connect() as con:
        r = con.execute("SELECT value FROM pv_cache WHERE key = ?", (key,)).fetchone()
    return json.loads(r["value"]) if r else None


def _pv_store(key: str, value: dict) -> None:
    with _connect() as con:
        con.execute("INSERT OR REPLACE INTO pv_cache VALUES (?,?,?)", (key, _now(), json.dumps(value)))


async def _pv_series(q: PvRequest) -> dict:
    key = _pv_key(q)
    hit = await run_in_threadpool(_pv_cached, key)
    if hit:
        return hit
    import httpx
    params = {"lat": round(q.lat, 3), "lon": round(q.lon, 3), "pvcalculation": 1, "peakpower": 1, "loss": q.loss,
              "pvtechchoice": q.tech, "mountingplace": q.mounting, "raddatabase": q.raddb, "usehorizon": int(q.horizon),
              "startyear": PV_YEARS[0], "endyear": PV_YEARS[1], "outputformat": "json"}
    if q.optimal:
        params["optimalangles"] = 1
    else:
        params.update(angle=q.angle, aspect=q.aspect)
    try:
        async with httpx.AsyncClient(timeout=90) as client:
            r = await client.get("https://re.jrc.ec.europa.eu/api/v5_3/seriescalc", params=params)
    except httpx.HTTPError:
        raise HTTPException(503, "pvgis_unavailable")
    if r.status_code in (301, 302, 303, 307) or r.status_code >= 500:
        raise HTTPException(503, "pvgis_unavailable")      # the JRC's maintenance page answers with a redirect
    if not r.is_success:
        try:
            msg = r.json().get("message")
        except ValueError:
            msg = None
        raise HTTPException(400, f"PVGIS: {msg or r.status_code}")
    j = r.json()
    hours: dict[str, list[float]] = {}
    for h in j["outputs"]["hourly"]:
        mmdd_hh = h["time"][4:8] + h["time"][9:11]          # "20190101:0010" -> "010100"
        if mmdd_hh.startswith("0229"):
            continue
        hours.setdefault(mmdd_hh, []).append(float(h.get("P") or 0.0) / 1000.0)   # W per kWp -> kWh in that hour
    order = sorted(hours)
    hourly = [round(sum(v) / len(v), 4) for v in (hours[k] for k in order)]
    monthly = [0.0] * 12
    for k, v in zip(order, hourly):
        monthly[int(k[:2]) - 1] += v
    fixed = (j.get("inputs", {}).get("mounting_system", {}) or {}).get("fixed", {}) or {}
    out = {"hourly": hourly, "yearly": round(sum(hourly), 1), "monthly": [round(m, 1) for m in monthly],
           "angle": (fixed.get("slope") or {}).get("value", q.angle), "aspect": (fixed.get("azimuth") or {}).get("value", q.aspect),
           "raddb": q.raddb, "years": f"{PV_YEARS[0]}–{PV_YEARS[1]}", "fetched_at": _now()}
    await run_in_threadpool(_pv_store, key, out)
    return out


router = APIRouter(prefix="/api/poseidon")


def _env_key(name: str) -> str:
    """A key from the environment, else from .env (re-read, so adding it needs no restart)."""
    import os
    v = (os.environ.get(name) or "").strip()
    if v:
        return v
    try:
        for line in (Path(__file__).resolve().parent.parent / ".env").read_text(encoding="utf-8").splitlines():
            k, sep, val = line.strip().partition("=")
            if sep and k.strip().removeprefix("export ").strip() == name:
                return val.split(" #", 1)[0].strip().strip("\"'")
    except OSError:
        pass
    return ""


@router.get("/map-config")
def map_config():
    """Background-map keys for the Poseidon Map. CARTO stamps "API KEY REQUIRED"
    on every tile without one; the key stays in .env (CARTO_API), out of the
    source, and reaches the browser only here (CARTO's tile URLs carry it anyway,
    as in the main planner's /api/viewer-config). No key = no CARTO maps offered."""
    return {"carto_key": _env_key("CARTO_API") or None}


@router.get("/history")
async def get_history():
    return await run_in_threadpool(_kv_all, "history")


@router.put("/history/{row_id}")
async def put_history(row_id: str, body: AnyValue):
    return await run_in_threadpool(_kv_put, "history", row_id, body.value)


@router.get("/facade")
async def get_facade():
    return await run_in_threadpool(_kv_all, "facade")


@router.put("/facade/{row_id}")
async def put_facade(row_id: str, body: AnyValue):
    return await run_in_threadpool(_kv_put, "facade", row_id, body.value)


@router.get("/reports")
async def list_reports():
    return await run_in_threadpool(_reports_list)


@router.get("/reports/{rid}")
async def get_report(rid: str):
    return await run_in_threadpool(_report_get, rid)


@router.post("/reports")
async def create_report(body: NewReport):
    return await run_in_threadpool(_report_create, body)


@router.delete("/reports/{rid}")
async def delete_report(rid: str):
    return await run_in_threadpool(_report_delete, rid)


@router.post("/pv-series")
async def pv_series(q: PvRequest):
    return await _pv_series(q)


@router.get("/projects")
async def list_projects():
    return await run_in_threadpool(_projects_list)


@router.post("/projects")
async def create_project(body: NewProject):
    return await run_in_threadpool(_project_create, body)


@router.patch("/projects/{pid}")
async def patch_project(pid: str, body: ProjectPatch):
    return await run_in_threadpool(_project_patch, pid, body)


@router.delete("/projects/{pid}")
async def delete_project(pid: str):
    return await run_in_threadpool(_project_delete, pid)


@router.get("/projects/{pid}/versions")
async def project_versions(pid: str):
    return await run_in_threadpool(_project_versions, pid)


@router.post("/projects/{pid}/restore")
async def restore_project(pid: str, body: RestoreBody):
    return await run_in_threadpool(_project_restore, pid, body)


@router.get("/settings/{key}")
async def get_setting(key: str):
    return {"key": key, "value": await run_in_threadpool(_settings_get, key)}


@router.put("/settings/{key}")
async def put_setting(key: str, body: AnyValue):
    return {"key": key, "value": await run_in_threadpool(_settings_put, key, body.value)}


@router.get("/wikells-products")
async def get_wikells_products():
    """Wikells material register 2026 as layer products (backend/wikells_layers.py, same as the
    main planner's Step 4 and Framtiden): families with the thicknesses Wikells sells, each with
    construction cost, material price, labour time and kg CO2e per m². The licensed register
    itself (data/wikells/, git-ignored) never leaves the server."""
    from backend.wikells_layers import wikells_products
    return await run_in_threadpool(wikells_products)


@router.get("/wikells-layer-prices")
async def get_wikells_layer_prices():
    """Per library material (render, cladding, wind barrier …), the Wikells articles by thickness."""
    from backend.wikells_layers import layer_prices
    return await run_in_threadpool(layer_prices)


@router.get("/wikells-windows")
async def get_wikells_windows():
    """Complete window units from the Wikells material register (BSAB NSC.11x): per family
    (frame, glazing, opening, U-value) every module size with its price per piece and per m²."""
    from backend.wikells_layers import wikells_windows
    return await run_in_threadpool(wikells_windows)


@router.get("/building-edits")
async def get_building_edits():
    return await run_in_threadpool(_get_building_edits)


@router.put("/building-edits/{row_id}")
async def put_building_edits(row_id: str, body: RowEdits):
    if len(row_id) > 40:
        raise HTTPException(400, "bad row id")
    return await run_in_threadpool(_put_building_edits, row_id, body)


@router.post("/rc-run")
async def rc_run(body: RcRun):
    return await run_in_threadpool(_rc_run, body)


@router.post("/rc-cached")
async def rc_cached(body: RcCachedRequest):
    return await run_in_threadpool(_rc_cached, body)


@router.post("/epc-details")
async def epc_details(body: AddressList):
    return await run_in_threadpool(_epc_details, body.addresses)


@router.get("/stock-edits")
async def get_stock_edits():
    return await run_in_threadpool(_read)


@router.put("/stock-edits")
async def put_stock_edits(body: EditSet):
    return await run_in_threadpool(_replace, body)
