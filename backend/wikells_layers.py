"""Wikells prices for build-up layers: Framtiden's new-development build-ups (Step 2,
2026-12-03) and, since 2026-12-04, the renovation planner's Step 4 layer composer (Sweden).

The Wikells material register (Sektionsdata, À-prislista - data/wikells/
Wikells_Material_Register_2026.xlsx, licensed, kept on the server and git-ignored)
lists every material Wikells builds with: price, labour time, construction cost per
unit (material + labour at the register's labour rate, excl. overhead and VAT),
weight and kg CO2e. Each layer material in the build-up library is matched here to
the Wikells articles of the same kind at different thicknesses; the frontend then
prices a layer at its thickness (nearest / interpolated). Only these matched articles
are sent to the browser, not the register. Carbon stays with Boverket's climate
database in the frontend; Wikells' own kg CO2e is passed on as a cross-check.
"""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Optional

ROOT = Path(__file__).resolve().parent.parent
REGISTER = ROOT / "data" / "wikells" / "Wikells_Material_Register_2026.xlsx"
CACHE = ROOT / "data" / "wikells" / "layer_prices.json"

# Layer material id → the Wikells articles that are that material (m², a thickness in the
# name). Chosen from the register's names; None = no matching article (price not available).
# Materials sold as one product whatever the layer thickness: one price, no thickness.
FIXED = {"membrane"}
MATCH: dict[str, Optional[str]] = {
    "gw": r"^\d+ glasullsskiva 35$",
    "gw_facade": r"^\d+ glasull-skalmursskiva 32$",
    "gw_blown": r"^\d+ sprutad glasull 42$",
    "sw": r"^\d+ stenullsskiva 36$",
    "sw_facade": r"^\d+ stenull markskiva 37$",
    "sw_roof": r"^\d+ stenull 36 snedtakskiva$",
    "eps": r"^\d+ cellplast EPS S100$",
    "xps": r"^\d+ cellplast XPS300 SL$",
    "pir": r"^\d+ PIR isolering tak",
    "cellulose": r"^\d+ sprutad cellulosa \d+$",
    "woodfibre": r"^\d+ sprutad träfiber 38$",
    "clt": None,                                   # no CLT panels in the register
    "concrete": r"^\d+ betong C30/37$",
    "precast": None,                               # precast elements are priced as whole elements
    "aac": r"^\d+ lättbetong VE kv 600$",
    "brick": r"^\d+ massivtegel$",
    "gypsum": r"^[\d+]+ gipsskiva$",
    "gypsum_sheath": r"^\d+ gipsskiva vindskydd$",
    "plywood": r"^\d+ plywood K20/70$",
    "osb": r"^\d+ OSB-spånskiva$",
    "screed": r"^\d+ grovbetong C25/30$",
    "wood_clad": r"^22x\d+ panel \+ 22x45 lockläkt$",
    "fibrecement": None,
    "render": r"^\d+ kvastad/slät rivputs$",
    "brick_clad": r"^\d+ fasadtegel, rött slätt$",
    "steel_clad": r"^\d+ mm stålplåt$",
    "membrane": r"^Underlagspapp YAP 2200$",
    "vent_gap": None,
}
NOTES = {
    "clt": "Wikells' register has no CLT panels - add a supplier price.",
    "precast": "Wikells prices precast concrete as whole elements, not per layer.",
    "fibrecement": "No fibre-cement facade boards in the register.",
    "vent_gap": "The battens are included in the cladding's price.",
    "wood_clad": "Board-on-board cladding incl. battens.",
    "membrane": "Roofing underlay, one layer - the same price at any thickness.",
    "screed": "Priced as a concrete topping (grovbetong C25/30).",
}
_COLS = {
    "name": "Material name (Benämning)", "unit": "Unit", "cost": "Construction cost (SEK/unit, excl. overhead & VAT)",
    "material": "Material price (SEK/unit, excl. VAT)", "labour": "Labour time (h/unit)", "co2": "kg CO2e per unit",
    "row": "Wikells row no.", "bsab": "BSAB",
}


def _thickness(name: str) -> Optional[float]:
    """Thickness from the name: "100 …" → 100, "13+13 …" → 26, "22x120 …" → 22, "1 mm …" → 1."""
    m = re.match(r"^([\d+,]+)(?:x\d+)?\s", name)
    if not m:
        return None
    try:
        return sum(float(p.replace(",", ".")) for p in m.group(1).split("+") if p)
    except ValueError:
        return None


def _labour_rate(wb) -> Optional[float]:
    try:
        for row in wb["Read me"].iter_rows(values_only=True):
            if row and row[0] and str(row[0]).startswith("Labour rate"):
                return float(row[2])
    except Exception:  # noqa: BLE001
        return None
    return None


@lru_cache(maxsize=1)
def layer_prices() -> dict:
    if not REGISTER.exists():
        return {"available": False, "materials": {}, "note": "The Wikells material register is not installed on this server."}
    if CACHE.exists() and CACHE.stat().st_mtime >= REGISTER.stat().st_mtime:
        return json.loads(CACHE.read_text(encoding="utf-8"))
    import openpyxl
    wb = openpyxl.load_workbook(REGISTER, read_only=True, data_only=True)
    rows = list(wb["All materials"].iter_rows(values_only=True))
    head = rows[0]
    items = [dict(zip(head, r)) for r in rows[1:] if r and r[5]]
    out: dict[str, dict] = {}
    for mid, pat in MATCH.items():
        cands = []
        if pat:
            rx = re.compile(pat, re.I)
            seen = set()
            for it in items:
                name = str(it[_COLS["name"]]).strip()
                if it[_COLS["unit"]] != "m²" or not rx.search(name) or not (it[_COLS["cost"]] or 0) > 0:
                    continue
                t = _thickness(name) if mid not in FIXED else 0.0
                if t is None or t in seen:            # the same article repeats under several headings
                    continue
                seen.add(t)
                cands.append({"t": t, "cost": round(float(it[_COLS["cost"]]), 1), "material": round(float(it[_COLS["material"]] or 0), 1),
                              "labour_h": float(it[_COLS["labour"]] or 0), "co2": float(it[_COLS["co2"]] or 0) or None,
                              "name": name, "row": it[_COLS["row"]], "bsab": it[_COLS["bsab"]]})
            cands.sort(key=lambda c: c["t"])
        out[mid] = {"candidates": cands, "fixed": mid in FIXED, **({"note": NOTES[mid]} if mid in NOTES else {})}
    res = {"available": True, "source": "Wikells Sektionsdata - material register (À-prislista), 2026",
           "labour_rate_sek_h": _labour_rate(wb), "materials": out}
    CACHE.write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
    return res


# ── The Wikells products themselves, for the layer picker (2026-12-03) ─────────────
# Every Wikells envelope/structure material sold per m² with a thickness in its name,
# grouped as a product family ("stenullsskiva 36") with the thicknesses Wikells has, each
# with its construction cost. Each family is tied to the library material it is (its
# Boverket climate-database carbon and its look in 3D); families that are none of them
# are left out. λ comes from the name where Wikells gives it ("…36" → 0.036).
PRODUCT_CATEGORIES = [
    "Wall insulation", "Roof & attic insulation", "Floor & joist insulation", "Ground & foundation insulation",
    "Facade cladding & render", "Facade boards & wind barrier boards", "Membranes, vapour & wind barriers", "Roof covering",
    "Interior boards & linings", "Interior plaster", "Masonry", "Timber framing, battens & panels", "Concrete & prefab elements",
]
# Family name → library material (first match wins).
BASE_RULES: list[tuple[str, str]] = [
    (r"kl-trä|korslim", "clt"), (r"\bxps", "xps"), (r"\bpir\b|polyuretan", "pir"),
    (r"\beps\b|cellplast|krypgrundskiva", "eps"), (r"cellulosa", "cellulose"), (r"träfiber(?!skiva)", "woodfibre"),
    (r"sprutad glasull|lösull", "gw_blown"), (r"glasull.*(skalmur|board)|glasullsboard", "gw_facade"),
    (r"glasull|mineralull", "gw"), (r"sprutad stenull", "gw_blown"), (r"stenull.*(markskiva|fasad)", "sw_facade"),
    (r"stenull.*(snedtak|tak)", "sw_roof"), (r"stenull", "sw"), (r"lättbetong", "aac"), (r"fasadtegel", "brick_clad"),
    (r"massivtegel|håltegel|murtegel", "brick"), (r"grovbetong|^betong c\d", "concrete"),
    (r"gipsskiva vindskydd|weatherboard|utegips", "gypsum_sheath"), (r"gipsskiva|gipskortplank", "gypsum"),
    (r"plywood", "plywood"), (r"\bosb\b", "osb"), (r"swisspearl|fibercement|cembrit", "fibrecement"),
    (r"lockläkt|lockpanel|spontad panel|fjällpanel|\bpanel\b", "wood_clad"), (r"rivputs|grovputs|tunnputs|spritputs|akrylputs|ädelputs", "render"),
    (r"stålplåt", "steel_clad"), (r"flytspackel|avjämning", "screed"), (r"papp|bitumen", "membrane"),
]


def _base_of(family: str) -> Optional[str]:
    f = family.lower()
    return next((b for pat, b in BASE_RULES if re.search(pat, f)), None)


@lru_cache(maxsize=1)
def wikells_products() -> dict:
    if not REGISTER.exists():
        return {"available": False, "categories": []}
    cache = REGISTER.parent / "products.json"
    if cache.exists() and cache.stat().st_mtime >= REGISTER.stat().st_mtime and cache.stat().st_mtime >= Path(__file__).stat().st_mtime:
        return json.loads(cache.read_text(encoding="utf-8"))
    import openpyxl
    wb = openpyxl.load_workbook(REGISTER, read_only=True, data_only=True)
    rows = list(wb["All materials"].iter_rows(values_only=True))
    head = rows[0]
    items = [dict(zip(head, r)) for r in rows[1:] if r and r[5]]
    cats: dict[str, dict[str, dict]] = {c: {} for c in PRODUCT_CATEGORIES}
    for it in items:
        cat = it.get("Renovation category")
        if cat not in cats or it[_COLS["unit"]] != "m²" or not (it[_COLS["cost"]] or 0) > 0:
            continue
        name = str(it[_COLS["name"]]).strip()
        m = re.match(r"^([\d+,]+)(?:x\d+)?\s+(.*)$", name)
        if m:
            family = m.group(2).strip()
            base = _base_of(family)
            t = _thickness(name)
        elif re.search(r"(?i)underlagspapp|takpapp|tätskiktsmatta", name):
            # Bitumen roofing felt is sold as one product, no thickness in its name: one layer of ~3 mm.
            family, base, t = name, "membrane", 3.0
        else:
            continue
        if not base or not t:
            continue
        fam = cats[cat].setdefault(family, {"family": family, "base": base, "lambda": None, "options": {}})
        lam = it.get("λ class (W/mK, from name)")
        if lam and not fam["lambda"]:
            fam["lambda"] = float(lam)
        # material + labour_h let the renovation planner add Wikells' overhead on labour
        # (Sektionsdata settings: 2.72 × labour cost) to compare with its packaged build-ups.
        fam["options"].setdefault(t, {"t": t, "cost": round(float(it[_COLS["cost"]]), 1), "row": it[_COLS["row"]], "name": name,
                                      "material": round(float(it[_COLS["material"]] or 0), 1),
                                      "labour_h": float(it[_COLS["labour"]] or 0),
                                      "co2": float(it[_COLS["co2"]] or 0) or None})
    out = []
    for c in PRODUCT_CATEGORIES:
        fams = sorted(cats[c].values(), key=lambda f: f["family"].lower())
        for f in fams:
            f["options"] = sorted(f["options"].values(), key=lambda o: o["t"])
        if fams:
            out.append({"name": c, "families": fams})
    res = {"available": True, "source": "Wikells Sektionsdata - material register (À-prislista), 2026",
           "labour_rate_sek_h": _labour_rate(wb), "categories": out}
    cache.write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
    return res
