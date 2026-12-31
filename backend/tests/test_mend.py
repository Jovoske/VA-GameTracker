"""Mistakes in the national heights (app/mend.py): found by the walls round them, put right
from another source, and real gorges left alone."""
from __future__ import annotations

import io
import math

import numpy as np
import pytest
from PIL import Image

from app import mend, terrain

LAT, LON = 39.09, -1.30
D = 0.000225                       # the IGN's posts: some 25 by 19 m
N = 260
REAL_ELSEWHERE = mend.elsewhere


def land(rows: np.ndarray, cols: np.ndarray) -> np.ndarray:
    """A plateau with hills on it, by post."""
    return 1000 + 40 * np.sin(rows / 17) * np.cos(cols / 23) + 0.2 * rows


def from_space(z: np.ndarray, seed: int = 1) -> np.ndarray:
    """The same land as the other source has it: smoother, rougher by chance, and higher."""
    rough = np.random.default_rng(seed).normal(0, 3, z.shape)
    return mend._blur(z, 1.5) + mend._blur(rough, 1.0) + 6.0


@pytest.fixture
def ground():
    return land(*np.mgrid[0:N, 0:N].astype(float))


def _find(monkeypatch, z, other):
    monkeypatch.setattr(mend, "elsewhere", lambda lats, lons: other)
    return mend.find(z, LAT, LON, D, D)


def _put(patch, z):
    out = z.copy()
    at = D * (np.arange(N) + 0.5)
    patch.over(out, LAT + at, LON + at)
    return out


def test_a_pit_with_sheer_sides_is_filled_and_the_rest_is_not_touched(monkeypatch, ground):
    given = ground.copy()
    given[100:140, 80:130] = 700 + 0.3 * given[100:140, 80:130] - 280  # some 300 m down
    given[150:153, 90:94] -= 60            # a crumb of it, not sheer enough on its own
    given[20:23, 220:224] -= 60            # as deep, far from any mistake: a quarry, say
    patch = _find(monkeypatch, given, from_space(ground))
    out = _put(patch, given)
    assert np.abs(out[95:158, 75:135] - ground[95:158, 75:135]).max() < 15, "a hill again"
    assert np.abs(out - ground)[100:140, 80:130].mean() < 4, "at the height of what is round it"
    away = np.ones(given.shape, bool)
    away[90:162, 70:140] = False
    assert (out[away] == given[away]).all(), "the quarry too"


def test_a_real_gorge_is_left_alone(monkeypatch, ground):
    """From space a narrow gorge is half filled in: far apart, but the ground leads there."""
    across = np.abs(np.arange(N) - 130.0)[None, :]
    gorge = ground - np.clip(300 - 28 * across, 0, None)     # 28 m down a post of 19 m
    other = mend._blur(gorge, 6.0)
    assert (np.abs(gorge - other) > mend.APART_M).sum() > 500
    assert _find(monkeypatch, gorge, other) is None


def test_nothing_is_touched_where_the_two_agree_or_the_other_is_of_no_use(monkeypatch, ground):
    assert _find(monkeypatch, ground, from_space(ground)) is None
    nonsense = np.random.default_rng(2).uniform(0, 2000, ground.shape)
    assert _find(monkeypatch, ground, nonsense) is None
    assert _find(monkeypatch, ground, ground + 120.0) is None, "another idea of sea level"


def test_a_mistake_may_be_a_good_part_of_a_small_estate(monkeypatch, ground):
    given = ground.copy()
    given[40:150, 60:190] -= 300           # a fifth of it
    out = _put(_find(monkeypatch, given, from_space(ground)), given)
    assert np.abs(out - ground).max() < 15


def test_a_patch_goes_over_finer_ground_whichever_way_it_runs(monkeypatch, ground):
    """The LiDAR map's heights: the north first, and ten times as many."""
    given = ground.copy()
    given[100:140, 80:130] -= 300
    patch = _find(monkeypatch, given, from_space(ground))
    at = np.arange(700, 1700) / 10
    lats, lons = LAT + D * (at[::-1] + 0.5), LON + D * (at + 0.5)
    fine = mend.between(given, at[::-1], at).astype(np.float32)
    # A crumb of it near by, narrower than the posts it was found on.
    fine[150:157, 40:46] -= 200
    patch.over(fine, lats, lons)
    assert np.abs(fine - mend.between(ground, at[::-1], at)).max() < 15


def test_the_other_source_is_read_where_it_is(monkeypatch):
    """Squares of the web's map, a height in the three colours of each pixel."""
    size = mend.SIDE * 2 ** mend.ZOOM
    asked = []

    class Answer:
        def __init__(self, url):
            x, y = (int(v.removesuffix(".png")) for v in url.split("/")[-2:])
            asked.append((x, y))
            px = x * mend.SIDE + np.arange(mend.SIDE) + 0.5
            py = y * mend.SIDE + np.arange(mend.SIDE) + 0.5
            lon = px / size * 360 - 180
            lat = np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * py / size))))
            v = np.rint((height(lat[:, None], lon[None, :]) + 32768) * 256).astype(int)
            rgb = np.stack([v >> 16, v >> 8 & 255, v & 255], -1).astype(np.uint8)
            out = io.BytesIO()
            Image.fromarray(rgb).save(out, "PNG")
            self.content = out.getvalue()

        def raise_for_status(self):
            pass

    def height(lat, lon):
        return 700 + (lat - LAT) * 3000 + (lon - LON) * 1000

    monkeypatch.setattr(mend.httpx, "get", lambda url, timeout: Answer(url))
    lats, lons = np.linspace(LAT, LAT + 0.09, 40), np.linspace(LON, LON + 0.1, 50)
    z = REAL_ELSEWHERE(lats, lons)
    assert z == pytest.approx(height(lats[:, None], lons[None, :]), abs=0.1)
    assert len(asked) == len(set(asked)) >= 4, "each square once"


def test_with_the_other_source_away_the_heights_stay_as_they_came(monkeypatch, ground):
    def away(*_):
        raise mend.httpx.ConnectError("no route")

    monkeypatch.setattr(mend, "elsewhere", away)
    z = ground.copy()
    assert terrain.put_right(z, LAT, LON, D, D) == (None, False) and (z == ground).all()
