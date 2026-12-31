"""Mistakes in the national heights, found and put right.

The IGN's heights have places where they are simply wrong: on one plateau 1,100 m up, a
square mile of it is given as 700 to 800 m, in every one of its models, in blocks with
sheer sides. The LiDAR map drew them as black pits, and the wind's hill shape had cold air
pouring into them. So the heights are held against another source, made from space and on
its own: the EU-DEM (Copernicus), as the open Terrain Tiles on AWS give it.

- **What counts as a mistake** is a patch where the two are far apart *and* the national
  heights drop off a wall all round it, tens of metres from one post to the next. Real
  gorges differ too, since from space a narrow one is half filled in, but the ground leads
  down into them. There the national heights are the right ones and are left alone.
- **What goes in its place** is the other source, lifted or lowered to meet the ground
  round the patch. It is smoother (30 m), which shows, and is far nearer the truth.
"""
from __future__ import annotations

import io
import math
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import httpx
import numpy as np
from PIL import Image

from app.forecasting.airflow import _blur

# Raise it when the rules below change: ground checked by the old ones is checked again.
RECIPE = 1
OTHER = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium"
ZOOM, SIDE = 12, 256   # squares whose pixels are some 30 m, what it was measured at

APART_M = 40.0         # the two sources disagree
WALL_M = 70.0          # from one post to the next, half way round a mistake or more
LEAST = 4              # posts in a patch
# Mistakes come in pieces: near one, a lesser disagreement is one too.
NEAR_M = 500.0
# And within this many posts of one, any ground steeper than this (a fall of 2.5 m a metre)
# is what is left of its wall.
EDGE_POSTS, SHEER = 5, 2.5
# Half the land further apart than this, and it is the other source that is of no use here
# (3 m is usual). Not how much of it is apart: a mistake can be a good part of an estate.
USELESS_M = 15.0


def elsewhere(lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    """The other source's heights, m, at every one of these latitudes by longitudes."""
    size = SIDE * 2 ** ZOOM
    s = np.sin(np.radians(lats))
    y = (0.5 - np.log((1 + s) / (1 - s)) / (4 * math.pi)) * size - 0.5
    x = (np.asarray(lons) + 180.0) / 360.0 * size - 0.5
    x0, y0 = int(x.min() // SIDE), int(y.min() // SIDE)
    wide, high = int((x.max() + 1) // SIDE) - x0 + 1, int((y.max() + 1) // SIDE) - y0 + 1

    def ask(at: tuple[int, int]) -> np.ndarray:
        last: Exception | None = None
        for _ in range(3):
            try:
                r = httpx.get(f"{OTHER}/{ZOOM}/{x0 + at[1]}/{y0 + at[0]}.png", timeout=30)
                r.raise_for_status()
                rgb = np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"), dtype=float)
                return rgb @ np.array([256.0, 1.0, 1.0 / 256.0]) - 32768.0
            except (httpx.HTTPError, OSError) as e:
                last = e
        raise last or RuntimeError("no heights")

    whole = np.zeros((high * SIDE, wide * SIDE))
    places = [(i, j) for i in range(high) for j in range(wide)]
    with ThreadPoolExecutor(4) as pool:
        for (i, j), z in zip(places, pool.map(ask, places), strict=True):
            whole[i * SIDE:(i + 1) * SIDE, j * SIDE:(j + 1) * SIDE] = z
    return between(whole, y - y0 * SIDE, x - x0 * SIDE)


def between(z: np.ndarray, rows: np.ndarray, cols: np.ndarray) -> np.ndarray:
    """A grid read at fractions of its rows by fractions of its columns."""
    rows, cols = np.clip(rows, 0, z.shape[0] - 1.001), np.clip(cols, 0, z.shape[1] - 1.001)
    i, j = rows.astype(int), cols.astype(int)
    di, dj = (rows - i)[:, None], (cols - j)[None, :]
    return ((z[np.ix_(i, j)] * (1 - dj) + z[np.ix_(i, j + 1)] * dj) * (1 - di)
            + (z[np.ix_(i + 1, j)] * (1 - dj) + z[np.ix_(i + 1, j + 1)] * dj) * di)


@dataclass(eq=False)
class Patch:
    """Ground to put over what was given: `z` where `share` is 1, less of it further out."""

    lats: np.ndarray       # the south first
    lons: np.ndarray
    share: np.ndarray
    z: np.ndarray
    close: np.ndarray      # 1 on the mistakes and at their edge, a half as far as NEAR_M

    def over(self, z: np.ndarray, lats: np.ndarray, lons: np.ndarray) -> None:
        """Put it on these heights, a row for each latitude and a column for each
        longitude, whichever way they run. Finer ones than it was found on show crumbs of
        the mistake too narrow for those: what is still far off here goes as well."""
        rows = np.flatnonzero((lats > self.lats[0]) & (lats < self.lats[-1]))
        cols = np.flatnonzero((lons > self.lons[0]) & (lons < self.lons[-1]))
        if not rows.size or not cols.size:
            return
        here = (slice(rows[0], rows[-1] + 1), slice(cols[0], cols[-1] + 1))
        fi = (lats[here[0]] - self.lats[0]) / (self.lats[1] - self.lats[0])
        fj = (lons[here[1]] - self.lons[0]) / (self.lons[1] - self.lons[0])
        pixel = abs(lats[1] - lats[0]) * 111_320.0
        better = between(self.z, fi, fj)
        if pixel < 10.0:
            better = _blur(better, 15.0 / pixel)  # or its own posts would show as facets
        steep = np.hypot(*np.gradient(z[here], pixel)) > SHEER
        close = between(self.close, fi, fj)
        left = (np.abs(z[here] - better) > APART_M) & (close > 0.25) | steep & (close > 0.75)
        share = np.maximum(between(self.share, fi, fj), _faded(left, max(1, round(8.0 / pixel))))
        z[here] = z[here] * (1.0 - share) + better * share


def _wider(on: np.ndarray, by: int = 1) -> np.ndarray:
    """A mask grown by some posts every way."""
    for _ in range(by):
        p = np.pad(on, 1)
        on = np.maximum.reduce([p[1 + i:p.shape[0] - 1 + i, 1 + j:p.shape[1] - 1 + j]
                                for i in (-1, 0, 1) for j in (-1, 0, 1)])
    return on


def _faded(on: np.ndarray, by: int) -> np.ndarray:
    """1 on a mask and `by` posts round it, going down to nothing over some more."""
    on = _wider(on, by)
    share = on.astype(float)
    for less in (0.75, 0.5, 0.25):
        on = _wider(on, by)
        share = np.maximum(share, less * on)
    return share


def _patches(on: np.ndarray) -> list[np.ndarray]:
    """The (row, column) of every post of each patch in a mask, corners touching."""
    left = {(int(i), int(j)) for i, j in zip(*np.nonzero(on), strict=True)}
    found = []
    while left:
        todo = [left.pop()]
        got = []
        while todo:
            i, j = todo.pop()
            got.append((i, j))
            for at in ((i + a, j + b) for a in (-1, 0, 1) for b in (-1, 0, 1)):
                if at in left:
                    left.remove(at)
                    todo.append(at)
        found.append(np.array(got))
    return found


def _wall(z: np.ndarray, patch: np.ndarray) -> float:
    """How far the ground drops from one post to the next at the patch's edge, m: half of
    the way round it is more."""
    inside = np.zeros(z.shape, bool)
    inside[tuple(patch.T)] = True
    drops = []
    for step in ((0, 1), (1, 0), (0, -1), (-1, 0)):
        out = patch + step
        ok = ((out >= 0) & (out < z.shape)).all(1)
        a, b = out[ok], patch[ok]
        edge = ~inside[tuple(a.T)]
        drops.append(np.abs(z[tuple(a[edge].T)] - z[tuple(b[edge].T)]))
    around = np.concatenate(drops)
    return float(np.median(around)) if around.size else 0.0


def wrong(z: np.ndarray, other: np.ndarray, post_m: float) -> np.ndarray:
    """Where these heights are a mistake (see above): a mask of their posts."""
    off = z - other
    # From space everything can lie some metres higher or lower: that is no mistake.
    off = np.abs(off - np.median(off))
    apart = off > APART_M
    sure = np.zeros(z.shape, bool)
    if not apart.any() or np.median(off) > USELESS_M:
        return sure
    lesser = []
    for patch in _patches(apart):
        if len(patch) >= LEAST and _wall(z, patch) >= WALL_M:
            sure[tuple(patch.T)] = True
        else:
            lesser.append(patch)
    if sure.any():
        at = np.argwhere(sure)
        for patch in lesser:
            away = np.abs(at[:, None] - patch[None]).max(-1).min() if len(patch) < 200 else 1e9
            if away * post_m <= NEAR_M:
                sure[tuple(patch.T)] = True
    return sure


def find(z: np.ndarray, south: float, west: float, dlat: float, dlon: float) -> Patch | None:
    """What to put over these heights (the south first, from this corner, cells this many
    degrees), or None with nothing wrong with them. Raises when the other source is away."""
    lats = south + dlat * (np.arange(z.shape[0]) + 0.5)
    lons = west + dlon * (np.arange(z.shape[1]) + 0.5)
    other = elsewhere(lats, lons)
    bad = wrong(z, other, dlat * 111_320.0)
    if not bad.any():
        return None
    room = 40
    at = np.argwhere(bad)
    (i0, j0), (i1, j1) = np.maximum(at.min(0) - room, 0), at.max(0) + room + 1
    here = np.s_[i0:i1, j0:j1]
    z, other, bad = z[here], other[here], bad[here]
    # The other source is brought to the height of the ground round the patch.
    good = ~_wider(bad, 3)
    near = _blur(good.astype(float), 6.0)
    lift = _blur(np.where(good, z - other, 0.0), 6.0) / np.maximum(near, 1e-6)
    lift = np.where(near > 1e-3, lift, float(np.median((z - other)[good])) if good.any() else 0.0)
    close = 0.5 * _wider(bad, EDGE_POSTS) + 0.5 * _wider(bad, round(NEAR_M / dlat / 111_320.0))
    return Patch(lats[i0:i1], lons[j0:j1], _faded(bad, 1), other + lift, close)
