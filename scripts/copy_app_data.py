"""Copy the data the app writes (accounts, saved projects, simulation results,
uploads) from a clone's data/ folder into the APP_DATA_DIR folder.

Use once when moving to a separate data folder, with the app stopped:

    python scripts/copy_app_data.py /srv/renovation-planner-data
    python scripts/copy_app_data.py /srv/renovation-planner-data --from /old/clone/data

Files already in the target are never overwritten (it says which were skipped).
The list of files is backend/paths.py APP_FILES.
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.paths import APP_FILES, REPO_DATA  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("target", help="the new APP_DATA_DIR folder")
    ap.add_argument("--from", dest="src", default=str(REPO_DATA), help="data/ folder to copy from (default: this clone's)")
    a = ap.parse_args()
    src, dst = Path(a.src).expanduser(), Path(a.target).expanduser()
    if src.resolve() == dst.resolve():
        print("Source and target are the same folder - nothing to do.")
        return 0
    dst.mkdir(parents=True, exist_ok=True)
    for rel in APP_FILES:
        s, d = src / rel, dst / rel
        if not s.exists():
            print(f"  -        {rel} (not in {src})")
        elif d.exists():
            print(f"  skipped  {rel} (already in the target - not overwritten)")
        elif s.is_dir():
            shutil.copytree(s, d)
            print(f"  copied   {rel}/")
        else:
            shutil.copy2(s, d)
            # SQLite: bring the write-ahead log along if the app was not stopped cleanly
            for ext in ("-wal", "-shm"):
                if Path(str(s) + ext).exists():
                    shutil.copy2(str(s) + ext, str(d) + ext)
            print(f"  copied   {rel}")
    print(f"\nDone. Set APP_DATA_DIR={dst} in .env and restart.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
