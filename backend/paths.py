"""Where the app keeps the data it WRITES while running.

`data/` in the repository holds data that ships with the code (weather files,
certificate caches, boundaries, ...). The files below are created or changed by
the running app — accounts and saved projects, simulation results, uploads —
and must survive a fresh clone or a new version installed next to the old one.

  APP_DATA_DIR   folder for those files (default: the repository's data/ folder,
                 so nothing changes for a local install). On the server: a folder
                 outside the clone, e.g. /srv/renovation-planner-data. In Docker the
                 compose files mount it at /app-data and point APP_DATA_DIR there.

Files the repository also ships a starting copy of (seeded): read the server's
copy when it exists, otherwise the shipped one; writes always go to APP_DATA_DIR,
so the clone itself is never modified (git pull stays clean).

scripts/copy_app_data.py copies the existing files from data/ into a new APP_DATA_DIR.
"""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO_DATA = ROOT / "data"

# Everything the running app writes, relative to APP_DATA_DIR (used by scripts/copy_app_data.py).
APP_FILES = [
    "accounts.sqlite3",            # accounts, sessions, saved projects, shared renovations
    "allowed_emails.txt",          # extra people allowed to sign in (edited by hand)
    "simulation_database.sqlite3", # simulation results
    "facade_images",               # uploaded façade photos
    "wwr_database.json",           # window-to-wall ratios found from photos (seeded)
    "pvgis_database.json",         # solar results fetched from PVGIS
    "osm_address_cache.json",      # address lookups from OpenStreetMap (seeded)
]


def app_data_dir() -> Path:
    v = (os.getenv("APP_DATA_DIR") or "").strip()
    return Path(v).expanduser() if v else REPO_DATA


def app_data(rel: str) -> Path:
    """Path of a file the app writes."""
    return app_data_dir() / rel


def seeded(rel: str) -> Path:
    """Path to READ a file the repository ships a starting copy of: the server's own
    copy once it exists, otherwise the shipped one. Write with app_data(rel)."""
    p = app_data(rel)
    return p if p.exists() else REPO_DATA / rel
