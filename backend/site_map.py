"""Top-view site map for the Step 5 report (2026-12-01).

Stitches web-map tiles around the analysed buildings and draws each building's
own outline on top, highlighted and numbered, so the report shows exactly which
buildings were studied. Returns a PNG.

Tiles: Esri World Imagery (aerial photo, keyless) or a plain light map (CARTO
with the project's key when one is configured, else Esri Light Gray Canvas).
The attribution is written into the image, as the tile terms require.
"""
from __future__ import annotations

import asyncio
import io
import math

import httpx
from PIL import Image, ImageDraw, ImageFont

TILE = 256
_ESRI_IMAGERY = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
_ESRI_GRAY = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}"
_PURPLE = (139, 110, 173)


def _world_px(lat: float, lon: float, z: int) -> tuple[float, float]:
    """Web-Mercator pixel position at zoom z."""
    n = TILE * 2 ** z
    s = math.sin(math.radians(max(-85.0, min(85.0, lat))))
    return (lon + 180.0) / 360.0 * n, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n


def _font(size: int):
    for name in ("arialbd.ttf", "DejaVuSans-Bold.ttf", "Arial Bold.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


async def render(rings: list[list[tuple[float, float]]], points: list[tuple[float, float]],
                 style: str = "satellite", width: int = 1200, height: int = 640,
                 light_tiles: str | None = None, light_credit: str | None = None) -> bytes:
    """`rings`: building outlines as [(lon, lat), ...]; `points`: (lat, lon) of
    buildings without an outline (drawn as a marker). Numbered in the given order."""
    lats = [la for r in rings for _, la in r] + [p[0] for p in points]
    lons = [lo for r in rings for lo, _ in r] + [p[1] for p in points]
    if not lats:
        raise ValueError("nothing to map")
    # Frame: the buildings plus a margin, never tighter than ~120 m across, so a
    # single building still shows its street and neighbours.
    lat_c, lon_c = (min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2
    min_span_lat = 120 / 110540
    min_span_lon = 120 / (111320 * math.cos(math.radians(lat_c)))
    s_lat = max(max(lats) - min(lats), min_span_lat) * 1.5
    s_lon = max(max(lons) - min(lons), min_span_lon) * 1.5
    z = 19
    while z > 3:
        x0, y0 = _world_px(lat_c + s_lat / 2, lon_c - s_lon / 2, z)
        x1, y1 = _world_px(lat_c - s_lat / 2, lon_c + s_lon / 2, z)
        if x1 - x0 <= width and y1 - y0 <= height:
            break
        z -= 1
    cx, cy = _world_px(lat_c, lon_c, z)
    left, top = cx - width / 2, cy - height / 2

    if style == "map" and light_tiles:
        url, credit = light_tiles, light_credit or "© OpenStreetMap contributors © CARTO"
    elif style == "map":
        url, credit = _ESRI_GRAY, "Esri, HERE, Garmin, © OpenStreetMap contributors"
    else:
        url, credit = _ESRI_IMAGERY, "Imagery © Esri, Maxar, Earthstar Geographics"

    tx0, ty0 = int(left // TILE), int(top // TILE)
    tx1, ty1 = int((left + width) // TILE), int((top + height) // TILE)
    canvas = Image.new("RGB", (width, height), (238, 240, 243))
    async with httpx.AsyncClient(timeout=20, headers={"User-Agent": "renovation-planner-report/1.0"}) as client:
        async def fetch(tx: int, ty: int):
            u = url.replace("{z}", str(z)).replace("{x}", str(tx)).replace("{y}", str(ty)).replace("{s}", "a").replace("{r}", "")
            try:
                r = await client.get(u)
                r.raise_for_status()
                return tx, ty, Image.open(io.BytesIO(r.content)).convert("RGB")
            except Exception:  # noqa: BLE001 - a missing tile stays grey
                return tx, ty, None
        tiles = await asyncio.gather(*(fetch(tx, ty) for tx in range(tx0, tx1 + 1) for ty in range(ty0, ty1 + 1)))
    for tx, ty, im in tiles:
        if im is not None:
            canvas.paste(im, (int(tx * TILE - left), int(ty * TILE - top)))

    overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    to_px = lambda la, lo: (lambda p: (p[0] - left, p[1] - top))(_world_px(la, lo, z))  # noqa: E731
    label_at: list[tuple[float, float]] = []
    for ring in rings:
        pts = [to_px(la, lo) for lo, la in ring]
        d.polygon(pts, fill=(*_PURPLE, 110))
        d.line(pts + [pts[0]], fill=(255, 255, 255, 255), width=5, joint="curve")
        d.line(pts + [pts[0]], fill=(*_PURPLE, 255), width=3, joint="curve")
        label_at.append((sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)))
    for la, lo in points:
        x, y = to_px(la, lo)
        d.ellipse((x - 9, y - 9, x + 9, y + 9), fill=(*_PURPLE, 255), outline=(255, 255, 255, 255), width=3)
        label_at.append((x, y - 22))
    if len(label_at) > 1:
        f = _font(18)
        for i, (x, y) in enumerate(label_at, start=1):
            d.ellipse((x - 14, y - 14, x + 14, y + 14), fill=(74, 46, 107, 255), outline=(255, 255, 255, 255), width=2)
            d.text((x, y), str(i), font=f, fill=(255, 255, 255, 255), anchor="mm")
    # Scale bar (bottom-left) and the tile credit (bottom-right).
    m_per_px = 156543.03392 * math.cos(math.radians(lat_c)) / 2 ** z
    bar_m = next(v for v in (5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000) if v / m_per_px >= 80)
    bar_px = bar_m / m_per_px
    f_small = _font(14)
    d.rectangle((12, height - 36, 24 + bar_px, height - 12), fill=(255, 255, 255, 210))
    d.line((18, height - 18, 18 + bar_px, height - 18), fill=(15, 23, 42, 255), width=3)
    d.text((18, height - 22), f"{bar_m:g} m" if bar_m < 1000 else f"{bar_m / 1000:g} km", font=f_small, fill=(15, 23, 42, 255), anchor="ls")
    tw = d.textlength(credit, font=f_small)
    d.rectangle((width - tw - 18, height - 24, width, height), fill=(255, 255, 255, 200))
    d.text((width - tw - 10, height - 6), credit, font=f_small, fill=(51, 65, 85, 255), anchor="ls")
    # North arrow (top-right): the map is north-up.
    d.polygon([(width - 30, 14), (width - 40, 40), (width - 30, 34), (width - 20, 40)], fill=(255, 255, 255, 230), outline=(15, 23, 42, 255))
    d.text((width - 30, 54), "N", font=f_small, fill=(255, 255, 255, 255), anchor="mm", stroke_width=2, stroke_fill=(15, 23, 42, 255))

    out = Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB")
    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True)
    return buf.getvalue()
