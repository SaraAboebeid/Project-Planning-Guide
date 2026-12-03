"""Daylight per apartment for a new development (Framtiden Step 3, 2026-12-03).

The simulation itself runs in tools/daylight/foton_worker.py under its own Python
(.venv-foton: Foton + Ladybug/Honeybee, kept out of the backend's environment).
This module turns the frontend's payload into the worker's spec, runs it, caches the
results under data/newdev_daylight/<key>/, and serves single hours of the year's
illuminance for the calendar view.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path
from typing import Callable, Optional

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / "data" / "newdev_daylight"
WORKER = ROOT / "tools" / "daylight" / "foton_worker.py"
VERSION = "d6"


def foton_python() -> Path:
    env = os.environ.get("FOTON_PYTHON")
    if env:
        return Path(env)
    win = ROOT / ".venv-foton" / "Scripts" / "python.exe"
    return win if win.exists() else ROOT / ".venv-foton" / "bin" / "python"


def available() -> bool:
    return foton_python().exists() and WORKER.exists()


def build_spec(payload: dict, epw: Path) -> dict:
    """payload = units payload (buildings, context, north_deg) + target {building_id, floor},
    interior (that floor's items) and options [{id, wall_t, vt}]."""
    target = payload["target"]
    blds = payload["buildings"]
    b = next(x for x in blds if x["id"] == target["building_id"])
    z_ref = b.get("zref") or 0.0
    rel = lambda ob: (ob.get("zref") or 0.0) - z_ref  # noqa: E731 - heights relative to this building's ground floor
    addons = [{"hull": a["hull"], "z0": a["z0"] + rel(ob), "z1": a["z1"] + rel(ob)}
              for ob in blds for a in (ob.get("addons") or []) if a.get("kind") != "railing" and len(a.get("hull") or []) >= 3]
    others = [{"outline": ob["outline"], "z0": rel(ob), "z1": rel(ob) + float(ob.get("eave") or 15)}
              for ob in blds if ob["id"] != b["id"] and len(ob.get("outline") or []) >= 3]
    ctx = [{"ring": c["ring"], "height": float(c.get("height") or 9)}
           for c in ((payload.get("context") or {}).get("buildings") or []) if len(c.get("ring") or []) >= 3]
    return {
        "floor": int(target["floor"]), "north_deg": float(payload.get("north_deg") or 0), "epw": str(epw),
        "building": {"zones": b["zones"], "windows": b.get("windows") or [], "outline": b["outline"],
                     "top": float(b.get("eave") or 15)},
        "interior": payload.get("interior") or [], "addons": addons, "others": others, "context": ctx,
        "options": [{"id": o["id"], "wall_t": float(o.get("wall_t") or 0.4), "vt": float(o.get("vt") or 0.7)}
                    for o in payload.get("options") or []],
    }


def cache_key(spec: dict) -> str:
    """Option ids don't change the light: they are left out (results are re-keyed by position)."""
    body = {**spec, "options": [{k: v for k, v in o.items() if k != "id"} for o in spec["options"]],
            "epw": Path(spec["epw"]).name}
    return hashlib.sha1((json.dumps(body, sort_keys=True) + VERSION).encode("utf-8")).hexdigest()[:16]


def run(spec: dict, out: Path, progress: Optional[Callable[[int, int], None]] = None, timeout_s: int = 900) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    sp = out / "spec.json"
    sp.write_text(json.dumps(spec), encoding="utf-8")
    proc = subprocess.Popen([str(foton_python()), "-I", str(WORKER), str(sp), str(out)], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    for line in proc.stdout:  # type: ignore[union-attr]
        if line.startswith("PROGRESS") and progress:
            _, d, t = line.split()
            progress(int(d), int(t))
    proc.wait(timeout=timeout_s)
    if proc.returncode != 0:
        err = (proc.stderr.read() if proc.stderr else "")[-1500:]
        raise RuntimeError(f"Daylight simulation failed: {err.strip().splitlines()[-1] if err.strip() else proc.returncode}")
    return json.loads((out / "result.json").read_text(encoding="utf-8"))


@lru_cache(maxsize=16)
def _ill(path: str):
    import numpy as np
    return np.load(path, mmap_mode="r")


@lru_cache(maxsize=4)
def _epw_rows(epw: str) -> list[list[str]]:
    with open(epw, encoding="latin-1") as f:
        return [ln.split(",") for ln in f.read().splitlines()[8:] if ln.strip()]


DAYS_BEFORE = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]


def sun_position(lat: float, lon: float, doy, hours, tz: float = 1.0):
    """NOAA solar position (same equations as framtiden/src/newdev/sun.ts). doy 1-365, hours =
    decimal clock hours in standard time UTC+tz. Returns (altitude°, azimuth° clockwise from north);
    arrays in, arrays out."""
    import numpy as np
    doy = np.asarray(doy, dtype=float); hours = np.asarray(hours, dtype=float)
    g = 2 * np.pi / 365 * (doy - 1 + (hours - tz - 12) / 24)
    eqt = 229.18 * (0.000075 + 0.001868 * np.cos(g) - 0.032077 * np.sin(g) - 0.014615 * np.cos(2 * g) - 0.040849 * np.sin(2 * g))
    decl = (0.006918 - 0.399912 * np.cos(g) + 0.070257 * np.sin(g) - 0.006758 * np.cos(2 * g) + 0.000907 * np.sin(2 * g)
            - 0.002697 * np.cos(3 * g) + 0.00148 * np.sin(3 * g))
    ha = np.radians((hours * 60 + eqt + 4 * lon - 60 * tz) / 4 - 180)
    phi = np.radians(lat)
    cz = np.clip(np.sin(phi) * np.sin(decl) + np.cos(phi) * np.cos(decl) * np.cos(ha), -1, 1)
    az = np.degrees(np.arctan2(np.sin(ha), np.cos(ha) * np.sin(phi) - np.tan(decl) * np.cos(phi))) + 180
    return 90 - np.degrees(np.arccos(cz)), np.mod(az, 360)


def patch_weights(dirs, alt, az, north_deg: float, k: int = 4):
    """Weights over the sky patches for sun positions (alt/az arrays, compass az), in the model's
    frame (its +y lies north_deg clockwise from north): the k nearest patches, by angle. Spreads
    the sun a little across neighbouring patches, so its light moves smoothly, not patch by patch."""
    import numpy as np
    b = np.radians(np.asarray(az, dtype=float) - north_deg); a = np.radians(np.asarray(alt, dtype=float))
    v = np.stack([np.sin(b) * np.cos(a), np.cos(b) * np.cos(a), np.sin(a)], axis=-1)       # (n, 3)
    ang = np.arccos(np.clip(v @ np.asarray(dirs, dtype=float).T, -1, 1))                    # (n, patches)
    idx = np.argsort(ang, axis=1)[:, :k]
    w = 1.0 / (np.take_along_axis(ang, idx, axis=1) + 0.01)
    w /= w.sum(axis=1, keepdims=True)
    W = np.zeros_like(ang, dtype=np.float32)
    np.put_along_axis(W, idx, w.astype(np.float32), axis=1)
    return W


def hour(key: str, month: int, day: int, hr: float, kind: str = "lux") -> dict:
    """One moment for every sensor, per option, plus that hour's weather:
      lux - illuminance from the weather file's sky (hour floor(hr)..+1);
      rad - solar radiation on the floor, W/m², same hour;
      sun - where direct sun falls at exactly hr if the sky is clear: share of the sun reaching
            each point, 0-100 (geometry only - for watching the sun move)."""
    import numpy as np
    d = CACHE_DIR / key
    res = json.loads((d / "result.json").read_text(encoding="utf-8"))
    h0 = int(hr)
    hoy = (DAYS_BEFORE[month - 1] + day - 1) * 24 + h0
    values: dict = {}
    sun_up = True
    if kind == "sun":
        alt, az = sun_position(res["lat"], res["lon"], DAYS_BEFORE[month - 1] + day, hr)
        sun_up = bool(alt > 0.5)
        W = patch_weights(np.load(d / "patch_dirs.npy"), [float(alt)], [float(az)], res["north_deg"])[0] if sun_up else None
        for oi, oid in enumerate(res["option_order"]):
            if not sun_up:
                values[oid] = None; continue
            F = _ill(str(d / f"sunfrac_{oi}.npy"))
            values[oid] = [int(round(float(v) * 100 / 255)) for v in np.asarray(F, dtype=np.float32) @ W]
    elif kind == "rad":
        S = _ill(str(d / "solar_sky.npy"))
        col = np.asarray(S[:, min(hoy, S.shape[1] - 1)], dtype=np.float32)
        sun_up = bool(col.sum() > 0)
        for oi, oid in enumerate(res["option_order"]):
            C = _ill(str(d / f"rad_{oi}.npy"))
            values[oid] = [int(round(float(v))) for v in np.asarray(C, dtype=np.float32) @ col] if sun_up else None
    else:
        try:
            col = res["sun_hours"].index(hoy + 0.5)
        except ValueError:
            col = None
        sun_up = col is not None
        for oi, oid in enumerate(res["option_order"]):
            if col is None:
                values[oid] = None
            else:
                a = _ill(str(d / f"ill_{oi}.npy"))
                values[oid] = [int(round(float(v))) for v in a[:, col]]
    spec = json.loads((d / "spec.json").read_text(encoding="utf-8"))
    row = _epw_rows(spec["epw"])[min(hoy, 8759)]
    num = lambda i: float(row[i]) if len(row) > i and row[i] not in ("", "9999", "99999") else None  # noqa: E731
    return {"sun_up": sun_up, "values": values,
            "weather": {"temp_c": num(6), "ghi": num(13), "dni": num(14), "dhi": num(15), "cloud_tenths": num(22)}}


def day_sun_hours(key: str, month: int, day: int) -> dict:
    """Hours of direct sun at each point on one day if the sky is clear (the usual sun study:
    e.g. 21 March), per option. Every 10 minutes the sun is above 2°; a point counts when at
    least half of the sun reaches it."""
    import numpy as np
    d = CACHE_DIR / key
    res = json.loads((d / "result.json").read_text(encoding="utf-8"))
    hrs = np.arange(0, 24, 1 / 6) + 1 / 12
    alt, az = sun_position(res["lat"], res["lon"], np.full(hrs.shape, DAYS_BEFORE[month - 1] + day), hrs)
    up = alt > 2
    W = patch_weights(np.load(d / "patch_dirs.npy"), alt[up], az[up], res["north_deg"])
    out = {}
    for oi, oid in enumerate(res["option_order"]):
        F = np.asarray(_ill(str(d / f"sunfrac_{oi}.npy")), dtype=np.float32) / 255
        out[oid] = [round(float(v), 1) for v in ((F @ W.T) >= 0.5).sum(axis=1) / 6]
    return {"values": out, "day_length_h": round(float(up.sum()) / 6, 1)}
