"""What stands on the land (app/cover.py), and what it leaves of the wind at the height of a
seat (forecasting/airflow.near_ground)."""
from __future__ import annotations

import io
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from app import cover, estate_area, terrain
from app.forecasting import airflow, thermal
from app.models import AppSetting, TerrainGrid

from .conftest import requires_db
from .test_airflow import CALM, LAT, LON, _keep, at, ground

STEPS = 21
BOX = estate_area.square(LAT, LON, 1000.0)
REAL_ASK = cover._ask


@pytest.fixture
def land(monkeypatch):
    """The service answers with what stands on `height(lat, lon)`; what it was asked."""
    asked = []

    def set_to(height):
        def ask(south, west, north, east, high, wide):
            asked.append((south, west, north, east, high, wide))
            lat = south + (np.arange(high)[:, None] + 0.5) / high * (north - south)
            lon = west + (np.arange(wide)[None] + 0.5) / wide * (east - west)
            return (height(lat, lon) + 0 * lat + 0 * lon).astype(np.float32)
        monkeypatch.setattr(cover, "_ask", ask)
        return asked
    return set_to


def _wood_in_the_north(lat, lon):
    """Pines of 8 m north of the middle, half a metre of scrub south of it."""
    return np.where(lat > LAT, 8.0, 0.5)


def test_each_post_gets_the_cover_that_stands_round_it(land):
    land(_wood_in_the_north)
    share, high, low = cover.read(cover.measure(BOX, STEPS), STEPS)
    assert (share[-5:] == 1).all() and (high[-5:] == 8).all()
    assert (share[:5] == 0).all() and (low[:5] == 0.5).all()
    # Half of the ground round a post on the edge is under trees.
    assert share[10] == pytest.approx(np.full(STEPS, 0.5), abs=0.15)


def test_a_big_piece_is_asked_for_in_parts_that_fit_together(land, monkeypatch):
    asked = land(lambda lat, lon: np.where((lat > LAT + 1e-5) ^ (lon > LON + 1e-5), 12.0, -1.0))
    whole = cover.measure(BOX, STEPS)
    assert len(asked) == 1
    monkeypatch.setattr(cover, "MOST_PIXELS", 200)
    assert cover.measure(BOX, STEPS) == whole and len(asked) > 4
    assert max(max(a[4:]) for a in asked[1:]) <= 200


def test_land_with_nothing_measured_or_abroad_is_no_bare_land(land):
    land(lambda lat, lon: -1.0)
    with pytest.raises(ValueError):
        cover.measure(BOX, STEPS)
    with pytest.raises(LookupError):
        cover.measure({"south": 60.0, "north": 60.1, "west": 24.0, "east": 24.1}, STEPS)


def _picture(rgba: np.ndarray, kind: str = "image/png") -> SimpleNamespace:
    out = io.BytesIO()
    Image.fromarray(rgba.astype(np.uint8), "RGBA").save(out, "PNG")
    return SimpleNamespace(content=out.getvalue(), headers={"content-type": kind},
                           text="<ServiceException>", raise_for_status=lambda: None)


def test_the_picture_is_read_as_heights_and_any_other_is_refused(monkeypatch):
    sent = {}
    seen = np.zeros((4, 3, 4))
    seen[0] = [25, 25, 25, 255]      # the north of the picture: 2.5 m
    seen[1] = [200, 200, 200, 255]   # 20 m
    answers = [_picture(seen)]

    def get(url, params=None, timeout=None):
        sent.update(params, url=url)
        return answers[0]

    monkeypatch.setattr(cover.httpx, "get", get)
    h = REAL_ASK(39.09, -1.37, 39.10, -1.36, 4, 3)
    assert h[:, 0].tolist() == [-1, -1, 20, 2.5]  # the south first
    assert sent["url"] == cover.MAP_API and sent["bbox"].startswith("39.090000,-1.370000")
    assert sent["sld_body"].count("<ColorMapEntry") == 2 * len(cover.STEPS)

    green = seen.copy()
    green[:2, :, 0] = 123                        # somebody's own colours: no height of ours
    for wrong in (_picture(green), _picture(seen[:2]), _picture(seen, "text/xml")):
        answers[0] = wrong
        with pytest.raises(ValueError):
            REAL_ASK(39.09, -1.37, 39.10, -1.36, 4, 3)


def test_what_was_kept_for_another_hill_shape_or_recipe_is_not_read(land):
    land(_wood_in_the_north)
    kept = cover.measure(BOX, STEPS)
    assert cover.read(kept, STEPS).shape == (3, STEPS, STEPS)
    assert cover.read(kept, STEPS + 1) is None and cover.read(None, STEPS) is None
    assert cover.read({**kept, "recipe": 0}, STEPS) is None
    assert cover.read({"recipe": cover.RECIPE, "tall": [1]}, STEPS) is None


@requires_db
def test_it_is_measured_once_and_again_for_a_new_hill_shape(db_session, land):
    db = db_session
    assert cover.refresh(db) is False, "no hill shape, nothing to cover"
    _keep(db, ground(lambda e, n: 500, posts=STEPS))
    # The service is away: the day's one go is spent.
    assert cover.refresh(db) is False
    asked = land(_wood_in_the_north)
    assert cover.refresh(db) is False and asked == []
    tried = db.get(AppSetting, cover.KEY)
    tried.value = {**tried.value, "at": (datetime.now(UTC) - timedelta(days=1)).isoformat()}
    db.commit()
    assert cover.refresh(db) is True and asked
    n = len(asked)
    assert cover.refresh(db) is False and len(asked) == n
    grid = terrain.get_grid(db)
    assert cover.read(grid.cover, STEPS) is not None

    # A hill shape loaded anew comes without, and has it measured straight away.
    terrain._keep(db, grid, {"south": grid.min_lat, "west": grid.min_lon - 0.01,
                             "north": grid.max_lat, "east": grid.max_lon}, STEPS,
                  [500.0] * STEPS ** 2)
    db.expire_all()
    assert terrain.get_grid(db).cover is None
    assert cover.refresh(db) is True


# ── what it does to the wind ─────────────────────────────────────────────────


def test_the_wind_at_a_seat_goes_with_what_stands_round_it():
    def left(tall, high, low):
        got = airflow.near_ground(*(np.array([[v]], dtype=float) for v in (tall, high, low)))
        return float((got[0] if isinstance(got, tuple) else got).ravel()[0])

    bare, scrub, brush = left(0, 0, 0.1), left(0, 0, 0.5), left(0, 0, 1.0)
    parkland, wood, thicket = left(0.1, 6, 0.5), left(0.5, 8, 0.5), left(0.95, 5, 0.5)
    assert 0.65 < bare < 0.85, "stubble: most of it"
    assert bare > scrub > brush > 0.3
    assert scrub > parkland > wood >= thicket
    assert 0.1 <= thicket <= wood < 0.3, "in a wood hardly any"


@requires_db
def test_a_seat_in_a_wood_has_less_wind_than_one_in_the_open(db_session, land):
    land(_wood_in_the_north)
    grid = _keep(db_session, ground(lambda e, n: 500))
    windy = {**CALM, "wind_dir_deg": 270.0, "wind_speed_kmh": 20.0}
    south, north = (dict(lat=lat, lon=lon) for lat, lon in (at(0, -1500), at(0, 1500)))
    guess = thermal.regime(db_session, **south, **windy)["wind_speed_kmh"]
    assert guess == thermal.regime(db_session, **north, **windy)["wind_speed_kmh"]

    assert cover.refresh(db_session) is True
    db_session.expire_all()
    assert db_session.get(TerrainGrid, grid.id).cover
    # Straight away, not once the hill shape changes too.
    scrub = thermal.regime(db_session, **south, **windy)
    wood = thermal.regime(db_session, **north, **windy)
    assert scrub["wind_speed_kmh"] > guess > 2 * wood["wind_speed_kmh"]
    assert wood["bent"] and scrub["carries_kmh"] == pytest.approx(20.0, abs=0.2)
