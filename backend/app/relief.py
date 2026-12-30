"""The LiDAR map: the bare ground of the estate, drawn from heights 2 m apart.

An aeroplane with a laser has measured all of Spain, and what is left once the trees are
taken off is the ground itself: every ravine, terrace, wall and track, the crossings
between them, and the banks an aerial photo hides under pines. The Instituto Geográfico
Nacional gives the heights away (MDT02, CC BY 4.0). Its own picture of them is a flat grey
one, so this draws the estate's: light from several sides so that no slope is lost in the
dark, hollows darkened by how little sky they see (which is what makes a track or a ditch
stand out), a colour for the height, and contour lines.

- **Drawn once**, by the routine fetch (pipeline.py), into files under the media folder,
  and again only when the ground it should cover has grown or the recipe has changed. A
  phone then loads plain pictures.
- **Twice as sharp as they are shown** (512 pixels for a 256 square), for a phone's screen.
- **Soft at the edge.** Past the estate the map shows the IGN's own LiDAR picture, which
  covers the country; ours fades into it.
"""
from __future__ import annotations

import hashlib
import math
import shutil
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import numpy as np
from PIL import Image
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.logging import get_logger
from app.estate_area import side_m, terrain_box
from app.models import AppSetting
from app.terrain import BOX_KM, IGN_API, IGN_BOX, MAX_BOX_KM, _age_s, _arc_grid

log = get_logger(__name__)

MODEL = "Elevacion4258_2"
# Told apart from the last drawing by this: raise it when the drawing changes.
RECIPE = 1
KEY = "relief"
TRY_EVERY = timedelta(hours=20)

SIDE = 512                    # pixels of a square's picture
MIN_ZOOM, MAX_ZOOM = 11, 16   # at 512 pixels, 16 is finer than the heights: 0.9 m
HEIGHTS_ZOOM = 15             # whose pixels are nearest the heights' own 2 m
# One request's worth of ground: some 1.0 by 1.0 km, 840 kB of numbers.
ASK_LAT, ASK_LON = 0.009, 0.0116
FADE_M = 140.0

# ── the look ──
# Low ground to high: the app's own greens, up to dry grass and limestone.
TINTS = np.array([(58, 82, 74), (92, 114, 84), (150, 146, 104), (190, 172, 136),
                  (222, 212, 194)], dtype=np.float32)
SUNS = ((315.0, 0.50), (270.0, 0.17), (0.0, 0.17), (225.0, 0.16))  # from where, how much
SUN_HEIGHT = 40.0
# How far each picture looks round for higher ground, in pixels.
LOOKS = (1, 2, 3, 5, 8, 12, 18)
# Small shapes are drawn out by this much, close enough in to be told from noise.
NEAR_M, FINE = 6.0, {14: 0.10, 15: 0.17, 16: 0.20}
CONTOUR_M = {11: 100, 12: 50, 13: 50, 14: 20, 15: 10, 16: 10}
# Drawn a piece at a time, each knowing the ground this far past it.
PIECE, MARGIN = 1024, 32


# ── places on the map's grid ─────────────────────────────────────────────────

def _x(lon: float, zoom: int) -> float:
    return (lon + 180.0) / 360.0 * SIDE * 2 ** zoom


def _y(lat: float, zoom: int) -> float:
    s = math.sin(math.radians(lat))
    return (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * SIDE * 2 ** zoom


def _lats(y: np.ndarray, zoom: int) -> np.ndarray:
    return np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * y / (SIDE * 2 ** zoom)))))


def _lons(x: np.ndarray, zoom: int) -> np.ndarray:
    return x / (SIDE * 2 ** zoom) * 360.0 - 180.0


def _pixel_m(lat: float, zoom: int) -> float:
    return 40_075_017.0 * math.cos(math.radians(lat)) / (SIDE * 2 ** zoom)


# ── the heights ──────────────────────────────────────────────────────────────

def _ask(south: float, west: float, north: float, east: float) -> tuple:
    """One request's heights (terrain._arc_grid)."""
    last: Exception | None = None
    for _ in range(3):
        try:
            r = httpx.get(IGN_API, timeout=60, params=[
                ("service", "WCS"), ("version", "2.0.1"), ("request", "GetCoverage"),
                ("coverageId", MODEL), ("format", "ArcGrid"),
                ("subset", f"Lat({south:.6f},{north:.6f})"),
                ("subset", f"Long({west:.6f},{east:.6f})"),
                # Without it every fifth height is the one beside it over again, which a
                # light from the side turns into stripes.
                ("interpolation", "BILINEAR"),
            ])
            r.raise_for_status()
            return _arc_grid(r.text)
        except (httpx.HTTPError, ValueError) as e:
            last = e
    raise last or RuntimeError("no heights")


def heights(box: dict) -> tuple[np.ndarray, int, int]:
    """The ground in the box on the map's own pixels at HEIGHTS_ZOOM, the north first, with
    the first column and row."""
    if not (box["south"] > IGN_BOX["south"] and box["north"] < IGN_BOX["north"]
            and box["west"] > IGN_BOX["west"] and box["east"] < IGN_BOX["east"]):
        raise LookupError("outside the IGN's model")
    zoom, pad = HEIGHTS_ZOOM, 0.0004
    x0, x1 = math.floor(_x(box["west"], zoom)), math.ceil(_x(box["east"], zoom))
    y0, y1 = math.floor(_y(box["north"], zoom)), math.ceil(_y(box["south"], zoom))
    lons, lats = _lons(np.arange(x0, x1) + 0.5, zoom), _lats(np.arange(y0, y1) + 0.5, zoom)
    down = max(1, math.ceil((lats[0] - lats[-1]) / ASK_LAT))
    along = max(1, math.ceil((lons[-1] - lons[0]) / ASK_LON))
    rows, cols = (np.linspace(0, len(a), n + 1).round().astype(int)
                  for a, n in ((lats, down), (lons, along)))
    out = np.zeros((len(lats), len(lons)), dtype=np.float32)

    def fill(at: tuple[int, int]) -> None:
        r, c = slice(*rows[at[0]:at[0] + 2]), slice(*cols[at[1]:at[1] + 2])
        la, lo = lats[r], lons[c]
        z, south, west, dlat, dlon = _ask(la[-1] - pad, lo[0] - pad, la[0] + pad, lo[-1] + pad)
        fi = np.clip((la - south) / dlat - 0.5, 0, z.shape[0] - 1.001)
        fj = np.clip((lo - west) / dlon - 0.5, 0, z.shape[1] - 1.001)
        i, j = fi.astype(int), fj.astype(int)
        di, dj = (fi - i)[:, None], (fj - j)[None, :]
        out[r, c] = ((z[np.ix_(i, j)] * (1 - dj) + z[np.ix_(i, j + 1)] * dj) * (1 - di)
                     + (z[np.ix_(i + 1, j)] * (1 - dj) + z[np.ix_(i + 1, j + 1)] * dj) * di)

    # Three at a time: quick, and polite to a free public service.
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(fill, [(i, j) for i in range(down) for j in range(along)]))
    return out, x0, y0


# ── the drawing ──────────────────────────────────────────────────────────────

def _soft(a: np.ndarray, sigma: float) -> np.ndarray:
    r = max(1, int(3 * sigma + 0.5))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2).astype(np.float32)
    k /= k.sum()
    for axis in (0, 1):
        p = np.pad(a, [(r, r) if ax == axis else (0, 0) for ax in (0, 1)], mode="edge")
        a = sum(w * np.take(p, np.arange(i, i + a.shape[axis]), axis=axis)
                for i, w in enumerate(k))
    return a


def _moved(z: np.ndarray, di: int, dj: int) -> np.ndarray:
    """The ground (di, dj) pixels further on, the edge carried on outwards."""
    p = np.pad(z, ((max(0, -di), max(0, di)), (max(0, -dj), max(0, dj))), mode="edge")
    i, j = max(0, di), max(0, dj)
    return p[i:i + z.shape[0], j:j + z.shape[1]]


def _sky(z: np.ndarray, cell: float) -> np.ndarray:
    """How much of the sky each spot sees over the ground close round it, 0 to 1."""
    seen = np.zeros_like(z)
    ways = 12
    for a in range(ways):
        s, c = math.sin(2 * math.pi * a / ways), math.cos(2 * math.pi * a / ways)
        rise = np.zeros_like(z)
        for far in LOOKS:
            di, dj = round(-c * far), round(s * far)
            if di or dj:
                np.maximum(rise, (_moved(z, di, dj) - z) / (cell * math.hypot(di, dj)), out=rise)
        seen += 1.0 - rise / np.sqrt(1.0 + rise * rise)
    return seen / ways


def _contours(z: np.ndarray, cell: float, step: float, slope: np.ndarray) -> np.ndarray:
    """0 to 1 where a line runs, a pixel or so wide however steep the ground is; every
    fifth one stronger. None on the level, where it would wander."""
    def line(every: float, wide: float) -> np.ndarray:
        off = np.abs((z / every + 0.5) % 1.0 - 0.5) * every  # metres to the nearest one
        return np.clip(wide - off / np.maximum(slope * cell, 1e-3), 0.0, 1.0)
    return (np.maximum(0.55 * line(step, 1.1), line(5 * step, 1.5))
            * np.clip(slope / 0.03 - 0.5, 0.0, 1.0))


def _paint(z: np.ndarray, cell: float, low: float, high: float, zoom: int) -> np.ndarray:
    """The picture (rgb, 0 to 255) of a piece of ground, the north first."""
    # Further out a hill is a few pixels: the ground is drawn steeper to still read.
    lift = 1.5 * 1.18 ** (MAX_ZOOM - zoom)
    south, east = np.gradient(z, cell)
    slope = np.hypot(south, east)
    size = np.sqrt(1.0 + (lift * slope) ** 2)
    up, flat = math.sin(math.radians(SUN_HEIGHT)), math.cos(math.radians(SUN_HEIGHT))
    light = np.zeros_like(z)
    for side, share in SUNS:
        e, n = math.sin(math.radians(side)), math.cos(math.radians(side))
        light += share * np.maximum(0.0, (up - lift * flat * (east * e - south * n)) / size)
    light = light / up                       # 1 on the level
    sky = _sky(z * lift, cell)
    share = np.clip((z - low) / max(high - low, 1.0), 0.0, 1.0) * (len(TINTS) - 1)
    k = np.minimum(share.astype(int), len(TINTS) - 2)
    part = (share - k)[..., None]
    tint = TINTS[k] * (1 - part) + TINTS[k + 1] * part
    # What stands a hand or two out of the ground within some 10 m of it, or lies that much
    # in it: a track worn into a field, a terrace's lip, a ditch.
    near = z - _soft(z, min(8.0, max(2.0, NEAR_M / cell)))
    fine = np.tanh(near / (0.35 * max(1.0, cell / 1.9))) * FINE.get(zoom, 0.0)
    fine /= 1.0 + (slope / 0.4) ** 2         # a steep slope's roughness is not a track
    tone = (np.clip(0.30 + 0.72 * light + fine, 0.0, 1.5)
            * np.clip(sky, 0.0, 1.0) ** 1.7)
    rgb = tint * tone[..., None]
    lines = _contours(z, cell, CONTOUR_M[zoom], slope)[..., None] * 0.34
    return np.clip(rgb * (1.0 - lines) + np.array((24, 26, 20), np.float32) * lines, 0, 255)


def _at_zoom(z: np.ndarray, x0: int, y0: int, zoom: int) -> tuple[np.ndarray, int, int]:
    """The ground on another zoom's pixels: averaged further out, drawn finer closer in."""
    if zoom == HEIGHTS_ZOOM:
        return z, x0, y0
    if zoom > HEIGHTS_ZOOM:
        n = 2 ** (zoom - HEIGHTS_ZOOM)
        size = (z.shape[1] * n, z.shape[0] * n)
        # In three: a smooth surface between heights, or each would show as a facet.
        return (np.asarray(Image.fromarray(z).resize(size, Image.Resampling.BICUBIC)),
                x0 * n, y0 * n)
    n = 2 ** (HEIGHTS_ZOOM - zoom)
    cx, cy = -x0 % n, -y0 % n                 # to its first whole pixel
    z = z[cy:, cx:]
    z = z[:z.shape[0] // n * n, :z.shape[1] // n * n]
    return (z.reshape(z.shape[0] // n, n, z.shape[1] // n, n).mean(axis=(1, 3)),
            (x0 + cx) // n, (y0 + cy) // n)


def pictures(z: np.ndarray, x0: int, y0: int, lat: float,
             zooms: range = range(MIN_ZOOM, MAX_ZOOM + 1)
             ) -> Iterator[tuple[int, int, int, Image.Image]]:
    """(zoom, column, row, picture) of every square that has some of this ground."""
    low, high = (float(v) for v in np.percentile(z, (1.0, 99.5)))
    # The laser's own roughness, a hand high, is not the ground's.
    z = _soft(z, 0.6)
    for zoom in zooms:
        g, gx, gy = _at_zoom(z, x0, y0, zoom)
        cell = _pixel_m(lat, zoom)
        rows, cols = g.shape
        rgb = np.zeros((rows, cols, 3), dtype=np.uint8)
        for i in range(0, rows, PIECE):
            for j in range(0, cols, PIECE):
                a, b = max(0, i - MARGIN), max(0, j - MARGIN)
                piece = _paint(g[a:i + PIECE + MARGIN, b:j + PIECE + MARGIN], cell, low, high,
                               zoom)
                piece = piece[i - a:i - a + PIECE, j - b:j - b + PIECE]
                rgb[i:i + PIECE, j:j + PIECE] = piece.astype(np.uint8)
        # How far in from the nearest edge, as a share of the fade.
        away = np.minimum.outer(np.minimum(np.arange(rows), np.arange(rows)[::-1]),
                                np.minimum(np.arange(cols), np.arange(cols)[::-1])) * cell
        solid = np.clip(away / FADE_M, 0.0, 1.0)
        solid = (255 * solid * solid * (3 - 2 * solid)).astype(np.uint8)
        whole = np.dstack([rgb, solid])
        for ty in range(gy // SIDE, (gy + rows - 1) // SIDE + 1):
            for tx in range(gx // SIDE, (gx + cols - 1) // SIDE + 1):
                square = np.zeros((SIDE, SIDE, 4), dtype=np.uint8)
                i, j = ty * SIDE - gy, tx * SIDE - gx
                part = whole[max(0, i):i + SIDE, max(0, j):j + SIDE]
                square[max(0, -i):max(0, -i) + part.shape[0],
                       max(0, -j):max(0, -j) + part.shape[1]] = part
                yield zoom, tx, ty, Image.fromarray(square, "RGBA")


# ── kept ─────────────────────────────────────────────────────────────────────

def folder(version: str) -> Path:
    return Path(settings.media_root) / "relief" / version


def picture(version: str, zoom: int, x: int, y: int) -> Path:
    return folder(version) / str(zoom) / str(x) / f"{y}.webp"


def _version(box: dict) -> str:
    said = f"{RECIPE}:" + ",".join(f"{box[k]:.5f}" for k in ("south", "west", "north", "east"))
    return hashlib.sha256(said.encode()).hexdigest()[:12]


def _write(db: Session, value: dict) -> None:
    row = db.get(AppSetting, KEY)
    if row is None:
        db.add(AppSetting(key=KEY, value=value))
    else:
        row.value = value
    db.commit()


def info(db: Session) -> dict | None:
    """What the map needs to show it: {"version", "box", "min_zoom", "max_zoom"}, or None
    until it is drawn (and where it can't be: outside Spain)."""
    row = db.get(AppSetting, KEY)
    value = row.value if row else {}
    if not value.get("version"):
        return None
    return {k: value[k] for k in ("version", "box", "min_zoom", "max_zoom")}


def _reaches(outer: dict, inner: dict) -> bool:
    """Whether one box holds the other, to within some 20 m."""
    slack = 2e-4
    return (outer["south"] <= inner["south"] + slack and outer["west"] <= inner["west"] + slack
            and outer["north"] >= inner["north"] - slack
            and outer["east"] >= inner["east"] - slack)


def refresh(db: Session, centre_lat: float, centre_lon: float) -> bool:
    """Draw the LiDAR map if there is none, if the estate has outgrown it, or if it is
    drawn differently now. One go a day at the IGN's service. Whether it drew one."""
    row = db.get(AppSetting, KEY)
    had = dict(row.value) if row else {}
    box = terrain_box(db, centre_lat, centre_lon, BOX_KM * 1000, MAX_BOX_KM * 1000)
    if (had.get("version") and had.get("recipe") == RECIPE and _reaches(had["box"], box)
            and folder(had["version"]).is_dir()):
        return False
    if _age_s(had.get("tried_at")) < TRY_EVERY.total_seconds():
        return False
    _write(db, {**had, "tried_at": datetime.now(UTC).isoformat()})
    version = _version(box)
    # Beside where it belongs until it is whole: a run cut short leaves nothing half drawn.
    making = folder(f"{version}.part")
    shutil.rmtree(making, ignore_errors=True)
    count = size = 0
    z, x0, y0 = heights(box)
    for zoom, x, y, image in pictures(z, x0, y0, (box["south"] + box["north"]) / 2):
        path = making / str(zoom) / str(x) / f"{y}.webp"
        path.parent.mkdir(parents=True, exist_ok=True)
        image.save(path, "WEBP", quality=88, method=4)
        count, size = count + 1, size + path.stat().st_size
    shutil.rmtree(folder(version), ignore_errors=True)
    making.rename(folder(version))
    _write(db, {"version": version, "recipe": RECIPE, "box": box, "min_zoom": MIN_ZOOM,
                "max_zoom": MAX_ZOOM, "tried_at": datetime.now(UTC).isoformat(),
                "drawn_at": datetime.now(UTC).isoformat()})
    # The one before it: a phone that still asks for it is told it is gone, and asks again.
    for old in folder(version).parent.iterdir():
        if old.name != version:
            shutil.rmtree(old, ignore_errors=True)
    log.info("relief.drawn", version=version, pictures=count, megabytes=round(size / 1e6, 1),
             km=[round(v / 1000, 1) for v in side_m(box)])
    return True
