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
- **It goes on past the estate** (`far`), FAR_M every way, from the IGN's heights 25 m apart
  and in the same light and colours: enough for the lie of the land, soft when you go in
  close. Past that the map shows the IGN's own LiDAR picture, which covers the country.
- **In pieces**, each knowing the ground a little past it: a large estate is some 300 million
  pixels at the closest zoom, which no server should hold at once.
- **Put right.** Where the IGN's heights are wrong (app/mend.py) it draws the better ones.
- **And its shape** (`ground`), for the map in 3D: the same land's heights, as pictures whose
  colours are the numbers, which is how a phone's map takes them.
"""
from __future__ import annotations

import hashlib
import math
import os
import shutil
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path

import httpx
import numpy as np
from PIL import Image
from sqlalchemy.orm import Session

from app import mend, terrain
from app.core.config import settings
from app.core.logging import get_logger
from app.estate_area import reaches, side_m
from app.models import AppSetting
from app.terrain import IGN_API, IGN_BOX, _age_s, _arc_grid

log = get_logger(__name__)

MODEL = "Elevacion4258_2"
# Told apart from the last drawing by this: raise it when the drawing changes.
RECIPE = 2
KEY = "relief"
TRY_EVERY = timedelta(hours=20)

SIDE = 512                    # pixels of a square's picture
MIN_ZOOM, MAX_ZOOM = 11, 16   # at 512 pixels, 16 is finer than the heights: 0.9 m
HEIGHTS_ZOOM = 15             # whose pixels are nearest the heights' own 2 m
# One request's worth of ground: some 2.0 by 2.0 km, 3.4 MB of numbers.
ASK_LAT, ASK_LON = 0.018, 0.0232
FADE_M = 250.0
# The land round it: these zooms are drawn for all of it at once, the estate included, and
# the closer ones for the estate alone.
FAR_M = 20_000.0
FAR_MIN_ZOOM, FAR_ZOOM = 8, 12
FAR_ASK = 0.2                 # degrees a request, some 8 MB
FAR_FADE_M = 4_000.0
# The heights a phone raises the map by: posts of FAR_ZOOM's pixels, some 15 m, which is as
# fine as its map is bent. In steps of a quarter of a metre: finer is heavy, and not seen.
GROUND_SIDE = 256
GROUND_MIN_ZOOM, GROUND_ZOOM = 8, FAR_ZOOM + 1  # squares half as wide, so one zoom closer
GROUND_STEP_M = 0.25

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
CONTOUR_M = {8: 500, 9: 500, 10: 200, 11: 100, 12: 50, 13: 50, 14: 20, 15: 10, 16: 10}
# Drawn so many squares each way at a time, each piece knowing the ground this far past it.
PIECE, MARGIN = 2, 32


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


def _half(z: np.ndarray, x0: int, y0: int) -> tuple[np.ndarray, int, int]:
    """The ground one zoom further out: every four pixels averaged, from the first whole
    pixel there."""
    cx, cy = x0 % 2, y0 % 2
    z = z[cy:, cx:]
    z = z[:z.shape[0] // 2 * 2, :z.shape[1] // 2 * 2]
    return ((z[::2, ::2] + z[1::2, ::2] + z[::2, 1::2] + z[1::2, 1::2]) / 4,
            (x0 + cx) // 2, (y0 + cy) // 2)


def _window(z: np.ndarray, finer: int, top: int, bottom: int, left: int, right: int
            ) -> np.ndarray:
    """Rows top to bottom and columns left to right of the ground drawn `finer` times finer
    than it is known: a smooth surface between heights, or each would show as a facet."""
    if finer == 1:
        return z[top:bottom, left:right]
    room = 4
    a, b = max(0, top // finer - room), max(0, left // finer - room)
    part = z[a:-(-bottom // finer) + room, b:-(-right // finer) + room]
    part = np.asarray(Image.fromarray(part).resize(
        (part.shape[1] * finer, part.shape[0] * finer), Image.Resampling.BICUBIC))
    return part[top - a * finer:bottom - a * finer, left - b * finer:right - b * finer]


def _colours(z: np.ndarray) -> tuple[float, float]:
    """The heights the first and the last colour stand for."""
    low, high = np.percentile(z[::4, ::4], (1.0, 99.5))
    return float(low), float(high)


def _pieces(z: np.ndarray, x0: int, y0: int, known: int, zooms: range, lat: float,
            colours: tuple[float, float], fade_m: float
            ) -> Iterator[Callable[[], list[tuple[int, int, int, Image.Image]]]]:
    """The work of drawing this ground, whose pixels are those of zoom `known`, at these
    zooms: each piece of it can be done on its own, and gives (zoom, column, row, picture)
    of the squares it has some ground in."""
    at, gx, gy = known, x0, y0
    for zoom in sorted(zooms, reverse=True):
        while at > zoom:
            (z, gx, gy), at = _half(z, gx, gy), at - 1
        finer = 2 ** (zoom - at)
        left, top = gx * finer, gy * finer
        rows, cols = z.shape[0] * finer, z.shape[1] * finer
        cell = _pixel_m(lat, zoom)
        # The laser's own roughness, a hand high, is not the ground's. Averaged, it is gone.
        rough = 0.6 * finer if zoom >= known else 0.0

        def draw(ty: int, tx: int, z=z, zoom=zoom, finer=finer, left=left, top=top, rows=rows,
                 cols=cols, cell=cell, rough=rough) -> list[tuple[int, int, int, Image.Image]]:
            i0, i1 = max(0, ty * SIDE - top), min(rows, (ty + PIECE) * SIDE - top)
            j0, j1 = max(0, tx * SIDE - left), min(cols, (tx + PIECE) * SIDE - left)
            a, b = max(0, i0 - MARGIN), max(0, j0 - MARGIN)
            g = _window(z, finer, a, min(rows, i1 + MARGIN), b, min(cols, j1 + MARGIN))
            if rough:
                g = _soft(g, rough)
            rgb = _paint(g, cell, *colours, zoom)[i0 - a:i1 - a, j0 - b:j1 - b]
            # How far in from the nearest edge, as a share of the fade.
            i, j = np.arange(i0, i1), np.arange(j0, j1)
            away = np.minimum.outer(np.minimum(i, rows - 1 - i), np.minimum(j, cols - 1 - j))
            solid = np.clip(away * cell / fade_m, 0.0, 1.0)
            solid = 255 * solid * solid * (3 - 2 * solid)
            whole = np.dstack([rgb, solid]).astype(np.uint8)
            made = []
            for y in range(ty, ty + PIECE):
                for x in range(tx, tx + PIECE):
                    i, j = y * SIDE - top - i0, x * SIDE - left - j0
                    part = whole[max(0, i):max(0, i + SIDE), max(0, j):max(0, j + SIDE)]
                    if not part.size:
                        continue
                    square = np.zeros((SIDE, SIDE, 4), dtype=np.uint8)
                    square[max(0, -i):max(0, -i) + part.shape[0],
                           max(0, -j):max(0, -j) + part.shape[1]] = part
                    made.append((zoom, x, y, Image.fromarray(square, "RGBA")))
            return made

        for ty in range(top // SIDE, (top + rows - 1) // SIDE + 1, PIECE):
            for tx in range(left // SIDE, (left + cols - 1) // SIDE + 1, PIECE):
                yield partial(draw, ty, tx)


def pictures(z: np.ndarray, x0: int, y0: int, lat: float,
             zooms: range = range(MIN_ZOOM, MAX_ZOOM + 1), known: int = HEIGHTS_ZOOM
             ) -> Iterator[tuple[int, int, int, Image.Image]]:
    """(zoom, column, row, picture) of every square that has some of this ground."""
    for draw in _pieces(z, x0, y0, known, zooms, lat, _colours(z), FADE_M):
        yield from draw()


# ── the land round it ────────────────────────────────────────────────────────

def _grown(box: dict, by_m: float) -> dict:
    dlat = by_m / 111_320.0
    dlon = dlat / math.cos(math.radians((box["south"] + box["north"]) / 2))
    return {"south": box["south"] - dlat, "west": box["west"] - dlon,
            "north": box["north"] + dlat, "east": box["east"] + dlon}


def far_heights(box: dict) -> tuple[np.ndarray, int, int, list[mend.Patch], bool]:
    """The ground in the box on the map's own pixels at FAR_ZOOM, the north first, with the
    first column and row; the mistakes put right in it; and whether they were looked for
    everywhere. Where the IGN has none (the sea, the neighbours) it is mend's other source."""
    zoom = FAR_ZOOM
    x0, x1 = math.floor(_x(box["west"], zoom)), math.ceil(_x(box["east"], zoom))
    y0, y1 = math.floor(_y(box["north"], zoom)), math.ceil(_y(box["south"], zoom))
    lons, lats = _lons(np.arange(x0, x1) + 0.5, zoom), _lats(np.arange(y0, y1) + 0.5, zoom)
    rows, cols = (np.linspace(0, len(a), max(1, math.ceil(abs(a[-1] - a[0]) / FAR_ASK)) + 1)
                  .round().astype(int) for a in (lats, lons))
    out = np.zeros((len(lats), len(lons)), dtype=np.float32)

    def fill(at: tuple[int, int]) -> tuple[mend.Patch | None, bool]:
        r, c = slice(*rows[at[0]:at[0] + 2]), slice(*cols[at[1]:at[1] + 2])
        la, lo = lats[r], lons[c]
        try:
            z, south, west, dlat, dlon = terrain.ign_25(
                {"south": la[-1], "north": la[0], "west": lo[0], "east": lo[-1]})
        except (LookupError, ValueError):
            out[r, c] = mend.elsewhere(la, lo)
            return None, True
        found = terrain.put_right(z, south, west, dlat, dlon)
        out[r, c] = mend.between(z, (la - south) / dlat - 0.5, (lo - west) / dlon - 0.5)
        return found

    with ThreadPoolExecutor(3) as pool:
        found = list(pool.map(fill, [(i, j) for i in range(len(rows) - 1)
                                     for j in range(len(cols) - 1)]))
    return out, x0, y0, [p for p, _ in found if p is not None], all(ok for _, ok in found)


def _laid_in(far: np.ndarray, fx: int, fy: int, near: np.ndarray, nx: int, ny: int) -> None:
    """The estate's finer ground laid into the land round it, both on FAR_ZOOM's pixels,
    going over from one to the other in a few hundred metres."""
    rows, cols = near.shape
    i, j = np.arange(rows), np.arange(cols)
    away = np.minimum.outer(np.minimum(i, i[::-1]), np.minimum(j, j[::-1]))
    share = np.clip(away / 20.0, 0.0, 1.0)
    here = np.s_[ny - fy:ny - fy + rows, nx - fx:nx - fx + cols]
    far[here] = far[here] * (1.0 - share) + near * share


def shapes(z: np.ndarray, x0: int, y0: int, lat: float
           ) -> Iterator[tuple[int, int, int, Image.Image]]:
    """(zoom, column, row, picture) of this ground's heights, on FAR_ZOOM's pixels: metres
    over its lowest spot, in the terrarium way of writing a number as a colour. The map takes
    what it has no height for as nought, so at the edge the land comes down to that: a long
    way off, and better than a cliff there."""
    rows, cols = z.shape
    i, j = np.arange(rows), np.arange(cols)
    away = np.minimum.outer(np.minimum(i, i[::-1]), np.minimum(j, j[::-1]))
    share = np.clip(away * _pixel_m(lat, FAR_ZOOM) / FAR_FADE_M, 0.0, 1.0)
    z = ((z - z.min()) * share * share * (3 - 2 * share)).astype(np.float32)
    for zoom in range(GROUND_ZOOM, GROUND_MIN_ZOOM - 1, -1):
        if zoom < GROUND_ZOOM:
            z, x0, y0 = _half(z, x0, y0)
        for ty in range(y0 // GROUND_SIDE, (y0 + z.shape[0] - 1) // GROUND_SIDE + 1):
            for tx in range(x0 // GROUND_SIDE, (x0 + z.shape[1] - 1) // GROUND_SIDE + 1):
                i, j = ty * GROUND_SIDE - y0, tx * GROUND_SIDE - x0
                part = z[max(0, i):i + GROUND_SIDE, max(0, j):j + GROUND_SIDE]
                square = np.zeros((GROUND_SIDE, GROUND_SIDE), dtype=np.float32)
                square[max(0, -i):max(0, -i) + part.shape[0],
                       max(0, -j):max(0, -j) + part.shape[1]] = part
                n = ((np.rint(square / GROUND_STEP_M) * GROUND_STEP_M + 32768) * 256).astype(int)
                rgb = np.stack([n >> 16, n >> 8 & 255, n & 255], -1).astype(np.uint8)
                yield zoom, tx, ty, Image.fromarray(rgb)


# ── kept ─────────────────────────────────────────────────────────────────────

def folder(version: str) -> Path:
    return Path(settings.media_root) / "relief" / version


def picture(version: str, zoom: int, x: int, y: int) -> Path:
    return folder(version) / str(zoom) / str(x) / f"{y}.webp"


def shape(version: str, zoom: int, x: int, y: int) -> Path:
    return folder(version) / "ground" / str(zoom) / str(x) / f"{y}.webp"


def _write_shapes(version_folder: Path, far: np.ndarray, fx: int, fy: int, lat: float) -> None:
    """The heights' pictures, beside the drawing's; whole or not at all."""
    making = version_folder / "ground.part"
    shutil.rmtree(making, ignore_errors=True)
    for zoom, x, y, image in shapes(far, fx, fy, lat):
        path = making / str(zoom) / str(x) / f"{y}.webp"
        path.parent.mkdir(parents=True, exist_ok=True)
        # To the last digit: a colour a shade off is a hill of 256 m.
        image.save(path, "WEBP", lossless=True, quality=60, method=4)
    shutil.rmtree(version_folder / "ground", ignore_errors=True)
    making.rename(version_folder / "ground")


def _version(box: dict, mended: bool = False) -> str:
    """Told apart by everything that makes one drawing differ from another: a phone keeps
    a version's pictures for good."""
    said = f"{RECIPE}{'+' if mended else ''}:" + ",".join(
        f"{box[k]:.5f}" for k in ("south", "west", "north", "east"))
    return hashlib.sha256(said.encode()).hexdigest()[:12]


def _write(db: Session, value: dict) -> None:
    row = db.get(AppSetting, KEY)
    if row is None:
        db.add(AppSetting(key=KEY, value=value))
    else:
        row.value = value
    db.commit()


def info(db: Session) -> dict | None:
    """What the map needs to show it: {"version", "box", "min_zoom", "max_zoom"} and, of the
    land round it, `far`: {"box", "min_zoom", "max_zoom"}, and the same of its heights,
    `ground`. None until it is drawn (and where it can't be: outside Spain)."""
    row = db.get(AppSetting, KEY)
    value = row.value if row else {}
    if not value.get("version"):
        return None
    return {k: value[k] for k in ("version", "box", "min_zoom", "max_zoom", "far", "ground")
            if k in value}


def _ground_of(far_box: dict) -> dict:
    return {"box": far_box, "min_zoom": GROUND_MIN_ZOOM, "max_zoom": GROUND_ZOOM}


def _add_shape(db: Session, had: dict) -> bool:
    """The heights for the map in 3D, for a drawing made before there were any: only the
    land's 25 m heights are asked for, a sixth of what the whole of it takes."""
    if had.get("ground") or _age_s(had.get("ground_tried_at")) < TRY_EVERY.total_seconds():
        return False
    had = {**had, "ground_tried_at": datetime.now(UTC).isoformat()}
    _write(db, had)
    box = had["far"]["box"]
    far, fx, fy, *_ = far_heights(box)
    _write_shapes(folder(had["version"]), far, fx, fy, (box["south"] + box["north"]) / 2)
    _write(db, {**had, "ground": _ground_of(box)})
    log.info("relief.shape_added", version=had["version"])
    return True


def refresh(db: Session, centre_lat: float, centre_lon: float) -> bool:
    """Draw the LiDAR map if there is none, if the estate has outgrown it, or if it is
    drawn differently now. One go a day at the IGN's service. Whether it drew one."""
    row = db.get(AppSetting, KEY)
    had = dict(row.value) if row else {}
    need, box = terrain.estate_ground(db, centre_lat, centre_lon)
    good = (had.get("version") and had.get("recipe") == RECIPE and reaches(had["box"], need)
            and folder(had["version"]).is_dir())
    if good and had.get("checked"):
        return _add_shape(db, had)
    asked = _version(box)
    if (had.get("tried_for") == asked
            and _age_s(had.get("tried_at")) < TRY_EVERY.total_seconds()):
        return False
    _write(db, {**had, "tried_at": datetime.now(UTC).isoformat(), "tried_for": asked})
    far_box = _grown(box, FAR_M)
    far, fx, fy, patches, checked = far_heights(far_box)
    if good and not patches:
        # Drawn on a day nobody could look for mistakes, and there are none; or still can't.
        _write(db, {**had, "checked": checked, "tried_at": datetime.now(UTC).isoformat(),
                    "tried_for": asked})
        return False
    version = _version(box, bool(patches))
    # Beside where it belongs until it is whole: a run cut short leaves nothing half drawn.
    making = folder(f"{version}.part")
    shutil.rmtree(making, ignore_errors=True)
    z, x0, y0 = heights(box)
    lats = _lats(np.arange(y0, y0 + z.shape[0]) + 0.5, HEIGHTS_ZOOM)
    lons = _lons(np.arange(x0, x0 + z.shape[1]) + 0.5, HEIGHTS_ZOOM)
    for patch in patches:
        patch.over(z, lats, lons)
    near = z, x0, y0
    for _ in range(HEIGHTS_ZOOM - FAR_ZOOM):
        near = _half(*near)
    _laid_in(far, fx, fy, *near)
    lat, colours = (box["south"] + box["north"]) / 2, _colours(z)

    def draw(piece: Callable[[], list[tuple[int, int, int, Image.Image]]]) -> list[int]:
        sizes = []
        for zoom, x, y, image in piece():
            path = making / str(zoom) / str(x) / f"{y}.webp"
            path.parent.mkdir(parents=True, exist_ok=True)
            image.save(path, "WEBP", quality=88, method=4)
            sizes.append(path.stat().st_size)
        return sizes

    # Half the machine: it has photos to serve meanwhile.
    with ThreadPoolExecutor(max(1, min(4, (os.cpu_count() or 2) // 2))) as pool:
        sizes = [n for zooms, ground, known, fade in (
                     (range(FAR_MIN_ZOOM, FAR_ZOOM + 1), (far, fx, fy), FAR_ZOOM, FAR_FADE_M),
                     (range(FAR_ZOOM + 1, MAX_ZOOM + 1), (z, x0, y0), HEIGHTS_ZOOM, FADE_M))
                 for some in pool.map(draw, _pieces(*ground, known, zooms, lat, colours, fade))
                 for n in some]
    _write_shapes(making, far, fx, fy, lat)
    shutil.rmtree(folder(version), ignore_errors=True)
    making.rename(folder(version))
    now = datetime.now(UTC).isoformat()
    _write(db, {"version": version, "recipe": RECIPE, "box": box, "min_zoom": MIN_ZOOM,
                "max_zoom": MAX_ZOOM, "checked": checked, "tried_at": now, "tried_for": asked,
                "drawn_at": now,
                "far": {"box": far_box, "min_zoom": FAR_MIN_ZOOM, "max_zoom": FAR_ZOOM},
                "ground": _ground_of(far_box)})
    # The one before it: a phone that still asks for it is told it is gone, and asks again.
    for old in folder(version).parent.iterdir():
        if old.name != version:
            shutil.rmtree(old, ignore_errors=True)
    log.info("relief.drawn", version=version, pictures=len(sizes),
             megabytes=round(sum(sizes) / 1e6, 1), km=[round(v / 1000, 1) for v in side_m(box)])
    return True
