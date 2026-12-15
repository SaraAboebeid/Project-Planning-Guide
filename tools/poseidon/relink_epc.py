"""Give every Poseidon building the energy declaration that lists ITS address (2026-12-15).

Why: the planner links declarations to outlines geometrically, and in dense blocks that picks the
neighbour's declaration (Mellangatan 13B carried Haga Nygata 5D's: 2 floors, 3,403 m², 1888, F,
while its own - Haga 11:15 - says 3 floors, 10,821 m² for the block, E). A declaration lists every
address it covers, so the address is the reliable key.

Run AFTER split_register_outlines.py and split_by_entrance.py:
  - each register building (map record with `register`) -> the newest declaration that lists one of
    its addresses (majority over its addresses; ties: the declaration on the building's own property);
  - every building sharing a declaration gets the declaration's figures (year, floors, energy per m²,
    class) and its heated area SHARED by footprint (the declaration's Atemp is for all its buildings);
  - height = declaration floors x 3.2 m (EUBUCCO's Gothenburg heights are model estimates);
  - TABULA period/U-values follow the declaration's year;
  - a building with no declaration by address keeps no energy figures from a neighbour: has_epc false,
    energy/eclass cleared, floors/heated area left as estimates and flagged.
The building is then `lm: true` so the backend simulates the record as written.

    .venv/Scripts/python tools/poseidon/relink_epc.py [--dry-run]

Report: data/poseidon/relink_epc.json. Backup: poseidon_map.before-relink-<date>.json.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path

import duckdb

REPO = Path(__file__).resolve().parents[2]
MAP = REPO / "poseidon" / "public" / "data" / "poseidon_map.json"
REPORT = REPO / "data" / "poseidon" / "relink_epc.json"
STOREY_M = 3.2


def epc_db() -> Path:
    for p in (REPO / "data" / "sensitivity", REPO.parent / "Project-Planning-Guide" / "data" / "sensitivity"):
        if (p / "epc_sweden.duckdb").exists():
            return p / "epc_sweden.duckdb"
    raise SystemExit("data/sensitivity/epc_sweden.duckdb not found")


def buildings_json() -> Path:
    for p in (REPO / "assets", REPO.parent / "Project-Planning-Guide" / "assets"):
        if (p / "buildings.json").exists():
            return p / "buildings.json"
    raise SystemExit("assets/buildings.json not found")


def norm(a: str | None) -> str:
    s = re.sub(r"\s+", " ", (a or "").strip().lower().strip(". "))
    return re.sub(r"(\d+)\s+([a-z])$", r"\1\2", s)


def norm_prop(p: str | None) -> str:
    return re.sub(r"\s+", " ", (p or "").strip().upper())


def expand(a: str) -> list[str]:
    """'sandspåret 47-55' -> sandspåret 47, 49 ... 55 (same parity: one side of the street);
    'bondegärdet 11-14' -> 11, 12, 13, 14. Anything else as it is."""
    m = re.fullmatch(r"(.*\D)\s*(\d+)\s*[-–]\s*(\d+)", a)
    if not m:
        return [a]
    street, lo, hi = m.group(1).strip(), int(m.group(2)), int(m.group(3))
    if hi < lo or hi - lo > 60:
        return [a]
    step = 2 if (hi - lo) % 2 == 0 else 1
    return [a] + [f"{street} {n}" for n in range(lo, hi + 1, step)]


def src_year(f: str) -> int:
    m = re.search(r"_(\d{4})\.txt$", f or "")
    return int(m.group(1)) if m else 2018          # "fore_260" files: declarations before 2019


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    con = duckdb.connect(str(epc_db()), read_only=True)
    rows = con.execute("""
        SELECT FormularId, IdAdr, IdFastBet, EgenNybyggAr, EgenAntalPlan, EgenAntalKallarplan, EgenAtemp,
               EgiSpecifikEnergianvandning, EgiEnergiklass, EgiSistaArManad, _source_file
        FROM epc WHERE IdKommun = 'Göteborg' AND IdAdr IS NOT NULL AND TRIM(IdAdr) <> ''""").fetchall()
    decl: dict[int, dict] = {}
    by_addr: dict[str, list[int]] = defaultdict(list)
    for fid, adr, prop, yr, fl, cel, at, en, cl, last, f in rows:
        d = decl.setdefault(fid, {"id": fid, "property": prop, "year": yr, "floors": fl, "basements": cel, "atemp": at,
                                  "energy": en, "eclass": cl, "rank": (src_year(f), last or 0, fid), "addrs": set()})
        for x in expand(norm(adr)):
            d["addrs"].add(x)
            if fid not in by_addr[x]:
                by_addr[x].append(fid)
    # newest declaration per address
    newest = {a: max(ids, key=lambda i: decl[i]["rank"]) for a, ids in by_addr.items()}

    # TABULA by year, as build_poseidon_map.py does
    by_year: dict[int, dict] = {}
    for b in json.loads(buildings_json().read_text(encoding="utf-8")):
        if b.get("use_cat") == "bostad_flerfamilj" and b.get("year") and b.get("tabula_period") and b.get("tabula_u_wall"):
            by_year.setdefault(int(b["year"]), {k: b.get(k) for k in ("tabula_period", "tabula_u_wall", "tabula_u_roof", "tabula_u_win")})

    def tabula_for(year):
        if not year or not by_year:
            return {}
        return by_year[min(by_year, key=lambda k: abs(k - int(year)))]

    data = json.loads(MAP.read_text(encoding="utf-8"))
    blds = data["buildings"]
    reg = [b for b in blds if b.get("register")]

    def own_addrs(b):
        return [norm(x) for x in re.split(r"\s*\|\s*", b.get("addrs") or b.get("addr") or "") if x.strip()]

    # Lantmäteriet gives entrance letters ("Näverlursgatan 18B") where a declaration often lists the
    # plain number ("Näverlursgatan 18"), and the other way round: match on the number when the exact
    # address is missing, if every declaration on that number agrees.
    base = lambda a: re.sub(r"(\d+)[a-z]$", r"\1", a)
    by_base: dict[str, set[int]] = defaultdict(set)
    for a, fid in newest.items():
        by_base[base(a)].add(fid)

    def decl_of(a: str) -> tuple[int | None, bool]:
        if a in newest:
            return newest[a], True
        ids = by_base.get(base(a), set())
        return (next(iter(ids)), False) if len(ids) == 1 else (None, False)

    link: dict[str, int] = {}
    how: dict[str, str] = {}
    for b in reg:
        hits = [decl_of(a) for a in own_addrs(b)]
        votes = Counter(f for f, _ in hits if f is not None)
        if not votes:
            continue
        exact = any(f is not None and ex for f, ex in hits)
        top = max(votes.values())
        cands = [d for d, v in votes.items() if v == top]
        same_prop = [d for d in cands if norm_prop(decl[d]["property"]) == norm_prop(b["register"])]
        pick = (same_prop or cands)
        main = decl_of(norm(b.get("addr")))[0]
        link[b["id"]] = main if main in pick else max(pick, key=lambda i: decl[i]["rank"])
        how[b["id"]] = ("address" if exact else "street number (entrance letter differs)") + ("" if same_prop else " (declaration on another property)")

    groups: dict[int, list[dict]] = defaultdict(list)
    for b in reg:
        if b["id"] in link:
            groups[link[b["id"]]].append(b)

    report = {"linked": {}, "unlinked": [], "changed": 0}
    changed = 0
    by_id = {b["id"]: b for b in reg}
    for fid, members in groups.items():
        d = decl[fid]
        fp_total = sum(m.get("footprint") or 0 for m in members) or 1
        mine = set().union(*({x for a in own_addrs(m) for x in (a, base(a))} for m in members))
        covered = {a for a in d["addrs"] if a in mine or base(a) in mine}
        plain = {a for a in d["addrs"] if not re.search(r"\d\s*[-–]\s*\d", a)} or d["addrs"]
        # the declaration's heated area is for ALL its addresses: the Poseidon buildings found get
        # their addresses' part of it, split between them by footprint
        cover = min(1.0, len(covered & plain) / len(plain)) if plain else 1.0
        for m in members:
            share = cover * (m.get("footprint") or 0) / fp_total
            fl = d["floors"] or m.get("floors")
            at = round(d["atemp"] * share) if d["atemp"] else None
            cap = round((m.get("footprint") or 0) * ((fl or 0) + (d["basements"] or 0))) if fl and m.get("footprint") else None
            capped = bool(at and cap and at > cap)
            new = {
                "year": d["year"], "floors": fl,
                "atemp": cap if capped else at,
                "energy": d["energy"], "eclass": d["eclass"], "has_epc": True,
            }
            if new["floors"]:
                new["height"] = round(new["floors"] * STOREY_M, 1)
            tab = tabula_for(d["year"])
            if tab:
                new.update(period=tab["tabula_period"], u_wall=tab["tabula_u_wall"], u_roof=tab["tabula_u_roof"], u_win=tab["tabula_u_win"])
            before = {k: m.get(k) for k in ("year", "floors", "atemp", "energy", "eclass")}
            diff = {k: (before[k], new[k]) for k in before if before[k] != new[k]}
            if diff:
                changed += 1
            report["linked"][m["id"]] = {
                "addr": m.get("addr"), "declaration": fid, "declaration_property": d["property"], "how": how[m["id"]],
                "share": round(share, 3), "declaration_addresses": len(plain), "addresses_on_map": len(covered & plain),
                "heated_area_capped": capped,
                "changes": diff,
            }
            m.update(new)
            m.update(epc_id=fid, epc_share=round(share, 3), lm=True, height_source="declaration floors x 3.2 m")
            m.pop("floors_est", None)

    for b in reg:
        if b["id"] in link:
            continue
        report["unlinked"].append({"id": b["id"], "addr": b.get("addr"), "had_epc": bool(b.get("has_epc")),
                                   "energy": b.get("energy"), "atemp": b.get("atemp"), "floors": b.get("floors")})
        if b.get("has_epc"):     # its figures came from a neighbour's declaration
            changed += 1
            b.update(has_epc=False, energy=None, eclass=None, atemp=None, lm=True, floors_est=True)
            b.pop("epc_id", None)
    report["changed"] = changed

    n_link = len(link)
    n_other = sum(1 for v in how.values() if "another" in v)
    partial = [(fid, len(ms)) for fid, ms in groups.items()
               if len(set().union(*(set(own_addrs(m)) for m in ms)) & decl[fid]["addrs"]) < len(decl[fid]["addrs"])]
    print(f"register buildings {len(reg)}: {n_link} linked by address ({n_other} to a declaration on another property), "
          f"{len(reg) - n_link} without a declaration by address "
          f"({sum(1 for u in report['unlinked'] if u['had_epc'])} of them carried a neighbour's figures - cleared)")
    print(f"{len(groups)} declarations used; {len(partial)} have addresses not on any Poseidon building (heated area shared among those that are)")
    print(f"{changed} buildings changed")
    mb = next((b for b in reg if norm(b.get("addr")) == "mellangatan 13b"), None)
    if mb:
        print("Mellangatan 13B ->", {k: mb.get(k) for k in ("epc_id", "year", "floors", "height", "atemp", "energy", "eclass", "footprint")})
    if args.dry_run:
        return
    backup = MAP.with_name(f"poseidon_map.before-relink-{date.today().isoformat()}.json")
    if not backup.exists():
        shutil.copy2(MAP, backup)
    MAP.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {MAP.name} (backup {backup.name}) and {REPORT}")


if __name__ == "__main__":
    main()
