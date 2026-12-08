"""Today's rents of Poseidon's apartments from Boplats, for Framtiden AB's portfolio (2026-12-08).

Boplats (boplats.se, Gothenburg's housing queue) is scraped daily into boplats_apartments.db
(scripts/boplats, see the Data Explorer). Each ad gives the address, rooms, size, floor and the
monthly rent. Boplats only shows apartments when they are advertised (scraped since 2026-05), so
this is the rent of the apartments that came up for rent, not of every apartment.

Matching: the ad's address (without a trailing apartment number such as "11 1405") against
the addresses of Poseidon's energy declarations and buildings (poseidonRegister.json). An
apartment advertised more than once (same address, rooms, size and floor) is kept once, with its
latest rent.

Output framtiden/src/portfolio/portfolioRents.json:
    per declaration: the advertised apartments and the median rent per m² a year.

Run from the repository root (pass another database path if the scraper writes elsewhere):
    python tools/framtiden/build_portfolio_rents.py [path/to/boplats_apartments.db]
"""
from __future__ import annotations

import json
import re
import sqlite3
import statistics
import sys
from collections import defaultdict
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
REGISTER = REPO / "framtiden" / "src" / "renovation" / "poseidonRegister.json"
OUT = REPO / "framtiden" / "src" / "portfolio" / "portfolioRents.json"


def norm(a: str | None) -> str:
    a = (a or "").lower().strip().split(",")[0]
    a = re.sub(r"\s+", " ", a)
    a = re.sub(r" \d{4}$", "", a)                       # trailing apartment number
    return re.sub(r"(\d+)\s*([a-z])\b", r"\1\2", a)      # "17 a" → "17a"


def main() -> None:
    db = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO / "boplats_apartments.db"
    reg = json.load(open(REGISTER, encoding="utf-8"))
    by_addr: dict[str, int] = {}
    for p in reg["properties"]:
        for d in p["declarations"]:
            for a in d.get("addresses") or []:
                by_addr.setdefault(norm(a), d["id"])
        for b in p["buildings"]:
            if b.get("decl"):
                for a in [b.get("address")] + (b.get("all_addresses") or []):
                    if a:
                        by_addr.setdefault(norm(a), b["decl"])

    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    rows = con.execute("SELECT address, rooms, size_m2, floor_current, rent_sek, last_seen, url FROM apartments "
                       "WHERE rent_sek > 0").fetchall()
    units: dict[tuple, tuple] = {}
    for r in rows:
        k = norm(r[0])
        if k not in by_addr:
            continue
        key = (k, r[1], r[2], r[3])
        if key not in units or r[5] > units[key][5]:
            units[key] = r

    per: dict[int, list] = defaultdict(list)
    for (k, *_), r in units.items():
        address, rooms, m2, floor, rent, seen, url = r
        per[by_addr[k]].append({"address": address.strip(), "rooms": rooms, "m2": m2, "floor": floor,
                                "rent": rent, "seen": seen[:10], "url": url})
    out = {}
    for fid, us in per.items():
        us.sort(key=lambda u: (u["address"], str(u["floor"]), u["rooms"] or 0))
        per_m2 = [u["rent"] * 12 / u["m2"] for u in us if u["m2"]]
        out[str(fid)] = {"units": us, "sek_m2_year": round(statistics.median(per_m2)) if per_m2 else None}
    seen = [r[5] for r in rows]
    OUT.write_text(json.dumps({
        "built": "tools/framtiden/build_portfolio_rents.py", "source": "Boplats (boplats.se) ads, scraped daily",
        "ads_from": min(seen)[:10] if seen else None, "ads_to": max(seen)[:10] if seen else None,
        "declarations": out,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{len(rows)} ads, {len(units)} Poseidon apartments in {len(out)} declarations → {OUT} {OUT.stat().st_size // 1024} kB")


if __name__ == "__main__":
    main()
