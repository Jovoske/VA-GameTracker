"""The air over the land (forecasting/airflow.py) and what the app says from it.

Each effect is checked on made-up ground where the answer is known: an even slope, a
straight valley, a lone hill. Then the calls every screen shares (thermal.py), the plume
that bends with the air, the shading that must agree with the stands, and where the
ground itself comes from.
"""
from __future__ import annotations

import math
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import numpy as np
import pytest
from sqlalchemy import select

from app import cover, estate_area, geo, mend, relief, terrain
from app.core.config import settings
from app.forecasting import airflow, bedding, conditions, thermal
from app.models import AppSetting, Estate, Stand, TerrainGrid, Zone

from .conftest import requires_db

MADRID = ZoneInfo("Europe/Madrid")
LAT, LON = 39.0947, -1.3608
SIDE = 5000.0
BOX = estate_area.square(LAT, LON, SIDE)
NIGHT = datetime(2026, 9, 26, 22, tzinfo=MADRID)
NOON = datetime(2026, 9, 26, 14, tzinfo=MADRID)


def ground(height, posts: int = 101) -> airflow.Ground:
    """The land where `height(east, north)` is metres up, both from the middle."""
    e, n = np.meshgrid(*[np.linspace(-SIDE / 2, SIDE / 2, posts)] * 2)
    return airflow.Ground.build(BOX["south"], BOX["west"], BOX["north"], BOX["east"],
                                height(e, n) + 0 * e)


def at(e: float, n: float) -> tuple[float, float]:
    return LAT + n / airflow.M_PER_DEG, LON + e / (
        airflow.M_PER_DEG * math.cos(math.radians(LAT)))


def here(air: airflow.Air, e: float, n: float) -> dict:
    return {k: float(v) for k, v in thermal.calls(air, *at(e, n)).items()}


def off(a: float, b: float) -> float:
    return abs((a - b + 180.0) % 360.0 - 180.0)


def north_slope(e, n):
    return 500 - 0.1 * n


def valley(e, n):
    """A valley running north, its floor falling 2 %, its sides 25 % and 120 m high."""
    return 500 - 0.02 * n + np.minimum(120, 0.25 * np.abs(e))


# ── the slope's own air ──────────────────────────────────────────────────────


def test_cold_air_runs_down_a_slope_and_warm_air_up_it():
    g = ground(north_slope)
    night = here(airflow.air_over(g, NIGHT, 270, 1), 0, 0)
    assert thermal.SOURCES[int(night["source"])] == "katabatic" and night["sure"]
    assert off(night["to_deg"], 0) < 5 and 1.5 < night["speed_kmh"] < 6
    noon = here(airflow.air_over(g, NOON, 270, 1), 0, 0)
    assert thermal.SOURCES[int(noon["source"])] == "anabatic"
    assert off(noon["to_deg"], 180) < 25


def test_cloud_holds_the_heat_in_and_nothing_drains():
    g = ground(north_slope)
    speed = [here(airflow.air_over(g, NIGHT, 270, 1, c), 0, 0)["speed_kmh"]
             for c in (0, 60, 85, 100)]
    assert speed == sorted(speed, reverse=True) and speed[1] > 1.2
    clouded = here(airflow.air_over(g, NIGHT, 270, 1, 100), 0, 0)
    assert thermal.SOURCES[int(clouded["source"])] == "unknown"


def test_flat_ground_leaves_the_forecast_alone_and_has_no_air_of_its_own():
    g = ground(lambda e, n: 500)
    blow = here(airflow.air_over(g, NIGHT, 290, 17), 300, -700)
    assert blow["to_deg"] == pytest.approx(110, abs=0.1)
    # At the height of a seat, in the brush, half of it is left.
    assert blow["speed_kmh"] == pytest.approx(17 * g.left[50, 50], abs=0.05)
    assert 0.4 < g.left[50, 50] < 0.6 and blow["carries_kmh"] == pytest.approx(17, abs=0.05)
    calm = here(airflow.air_over(g, NIGHT, 290, 4), 0, 0)
    assert thermal.SOURCES[int(calm["source"])] == "unknown"


def test_cold_air_gathers_and_follows_the_valley():
    air = airflow.air_over(ground(valley), NIGHT, 270, 1)
    # Down each side towards the floor, and along the floor to the north.
    assert off(here(air, 300, 0)["to_deg"], 270) < 40
    assert off(here(air, -300, 0)["to_deg"], 90) < 40
    floor = here(air, 0, 0)
    assert off(floor["to_deg"], 0) < 10
    # More of it the further down: the valley has gathered it by then.
    assert here(air, 0, 1500)["speed_kmh"] > 1.1 * here(air, 0, -2000)["speed_kmh"]


def test_a_puff_from_the_side_goes_down_and_then_along_the_valley():
    air = airflow.air_over(ground(valley), NIGHT, 270, 1)
    lats, lons = air.path(*at(250, -400), 900.0)
    e = (lons[0] - LON) * airflow.M_PER_DEG * math.cos(math.radians(LAT))
    n = (lats[0] - LAT) * airflow.M_PER_DEG
    assert e[0] == pytest.approx(250) and n[0] == pytest.approx(-400)
    assert np.hypot(np.diff(e), np.diff(n)) == pytest.approx(900 / 24, rel=0.02)
    assert abs(e[-1]) < 60, "it ends up on the floor, not over the other side"
    assert n[-1] > 100, "and well down the valley"


# ── the sun ──────────────────────────────────────────────────────────────────


def ridge(e, n):
    """A ridge running north and south: one side to the morning, one to the evening."""
    return 500 + np.maximum(0, 200 - 0.3 * np.abs(e))


def test_the_side_the_sun_has_left_cools_while_the_other_still_warms():
    g = ground(ridge)
    evening = airflow.air_over(g, datetime(2026, 9, 26, 19, 0, tzinfo=MADRID), 0, 1)
    morning = airflow.air_over(g, datetime(2026, 9, 26, 9, 30, tzinfo=MADRID), 0, 1)
    warm = {k: bool(a.read(*at(e, 0))["warming"]) for k, a, e in (
        ("east side, evening", evening, 300), ("west side, evening", evening, -300),
        ("east side, morning", morning, 300), ("west side, morning", morning, -300))}
    assert warm == {"east side, evening": False, "west side, evening": True,
                    "east side, morning": True, "west side, morning": False}
    # So at the same minute air runs down the one and up the other: east on both.
    assert off(here(evening, 300, 0)["to_deg"], 90) < 20
    assert off(here(evening, -300, 0)["to_deg"], 90) < 20


def test_a_ridge_shades_the_ground_behind_it():
    g = ground(ridge)
    lit = g.shade(270.0, 8.0)  # the sun low in the west
    assert g.read(lit, *at(-400, 0)) == 1.0
    assert g.read(lit, *at(500, 0)) == 0.0, "in the ridge's shadow"
    assert g.read(lit, *at(2300, 0)) == 1.0, "past the end of it"
    assert g.shade(270.0, 60.0).min() == 1.0
    assert g.shade(270.0, -1.0).max() == 0.0


@pytest.mark.parametrize("month", range(1, 13))
def test_drainage_has_settled_at_the_sit_all_year(month):
    """The sit is judged 45 minutes after sunset because the air has settled by then: the
    sun and the ground's lag say the same as that rule of thumb."""
    sunset = conditions.sunset_of(date(2026, month, 21))
    g = ground(ridge)
    sides = [at(-300, 0), at(300, 0)]
    settled = airflow.air_over(g, sunset + thermal.SETTLING, 0, 1)
    assert all(thermal.calls(settled, *p)["sure"] for p in sides)
    before = airflow.air_over(g, sunset - timedelta(minutes=30), 0, 1)
    assert not all(thermal.calls(before, *p)["sure"] for p in sides)


# ── the forecast's wind over the land ────────────────────────────────────────


def test_a_wind_is_faster_over_the_crest_and_slower_in_the_valley():
    crest = airflow.air_over(ground(ridge), NOON, 270, 20)
    left = crest.ground.left[50, 50]
    assert here(crest, 0, 0)["speed_kmh"] > 1.15 * 20 * left
    floor = airflow.air_over(ground(valley), NOON, 270, 20)
    assert here(floor, 0, 0)["speed_kmh"] < 0.95 * 20 * left


def test_no_air_piles_up_anywhere():
    """What flows into a piece of the layer flows out of it again."""
    g = ground(lambda e, n: 500 + 150 * np.exp(-(e ** 2 + n ** 2) / 500 ** 2))
    layer = airflow.LAYER_DAY_M
    lie = airflow._blur(g.z, 1200 / g.dx, land=True)
    h = lie + layer - airflow._blur(g.z, 60 / g.dx, land=True)
    (ee, en), _ = g.over(layer)

    def gathers(e, n):
        dn, de = np.gradient(h * n, g.dy, axis=0), np.gradient(h * e, g.dx, axis=1)
        return np.abs(dn + de)[5:-5, 5:-5].max()

    assert gathers(ee, en) < 0.05 * gathers(np.ones_like(ee), np.zeros_like(en))


def test_on_a_still_night_a_wind_goes_round_a_hill_more_than_over_it():
    g = ground(lambda e, n: 500 + 110 * np.exp(-(e ** 2 + n ** 2) / 400 ** 2))
    aside = {}
    for name, when in (("night", NIGHT), ("day", NOON)):
        # Upwind and to one side of the hill's middle, the wind from the west.
        aside[name] = off(here(airflow.air_over(g, when, 270, 25), -350, 250)["to_deg"], 90)
    assert aside["night"] > 1.5 * aside["day"] > 0


def test_what_wind_gets_into_a_valley_at_night_goes_along_it():
    g = ground(valley)
    across = airflow.air_over(g, NIGHT, 230, 9).read(*at(0, 0))  # goes 50 degrees
    way = float(airflow.bearing_of(across["wind_e"], across["wind_n"]))
    assert way < 35, f"turned from 50 towards the valley's own 0 ({way:.0f})"
    top = airflow.air_over(g, NIGHT, 230, 9).read(*at(1500, 0))
    assert off(float(airflow.bearing_of(top["wind_e"], top["wind_n"])), 50) < 10


def test_the_slope_gives_way_to_a_rising_wind_without_a_jump():
    g = ground(valley)
    speeds = np.arange(0.5, 30, 0.5)
    ways = []
    for v in speeds:
        r = airflow.air_over(g, NIGHT, 270, float(v)).read(*at(200, 0))
        ways.append((float(r["wind_e"] + r["slope_e"]), float(r["wind_n"] + r["slope_n"])))
    steps = np.hypot(*np.diff(np.array(ways), axis=0).T)
    assert steps.max() < 1.6, "half a km/h more wind never turns the air over"
    assert ways[0][0] < -1, "calm: down the side, to the west"
    assert ways[-1][0] > 8, "a gale: across, to the east"
    r = airflow.air_over(g, NIGHT, 270, 30).read(*at(200, 0))
    calm = airflow.air_over(g, NIGHT, 270, 1).read(*at(200, 0))
    assert np.hypot(r["slope_e"], r["slope_n"]) < 0.25 * np.hypot(calm["slope_e"], calm["slope_n"])


# ── the plume ────────────────────────────────────────────────────────────────


def _square(e: float, n: float, half: float = 60.0) -> dict:
    corners = [at(e + a * half, n + b * half) for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
    return {"type": "Polygon", "coordinates": [[[lon, lat] for lat, lon in [*corners, corners[0]]]]}


def test_a_straight_plume_is_a_cone_with_a_round_end():
    length, share = geo.plume_width(600.0, 30.0)
    assert length * (1 + share) == pytest.approx(600.0)
    s = np.linspace(0, length, 25)
    line = np.array([at(0, d) for d in s])  # due north

    def reach(poly):
        return float(geo.plumes_reach_polygon(poly, line[None, :, 0], line[None, :, 1],
                                              s[None], np.array([30.0]))[0])

    assert reach(_square(0, 300)) == pytest.approx(240, abs=2)
    assert reach(_square(0, 655)) == pytest.approx(595, abs=2)
    assert reach(_square(0, 680)) == math.inf, "past its end"
    assert reach(_square(0, -100)) == math.inf, "behind it"
    assert reach(_square(0, 0)) == 0.0, "sitting in it"
    assert reach(_square(300, 300)) == math.inf and 270 < reach(_square(200, 300)) < 320
    # The same call as the cone where the two shapes are the same: clear of the end.
    rng = np.random.default_rng(3)
    for e, n in rng.uniform((-350, -150), (350, 330), (200, 2)):
        poly = _square(e, n, 40)
        cone = geo.cone_reaches_polygon(poly, LAT, LON, 0.0, 30.0, 420.0)
        if cone is not None and cone < 380:
            assert reach(poly) == pytest.approx(cone, rel=0.2, abs=20)


# ── what the app says from it ────────────────────────────────────────────────


@pytest.fixture
def estate(db_session):
    e = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=LAT, lon=LON)
    db_session.add(e)
    db_session.commit()
    return e


def _keep(db, g: airflow.Ground) -> TerrainGrid:
    grid = TerrainGrid(min_lat=g.south, max_lat=g.north, min_lon=g.west, max_lon=g.east,
                       steps=len(g.z), elevations=[float(v) for v in g.z.ravel()])
    db.add(grid)
    db.commit()
    return grid


def _bedding(db, estate, e, n, half=60.0, name="Umbria") -> None:
    db.add(Zone(estate_id=estate.id, kind="bedding", name=name, polygon=_square(e, n, half)))
    db.commit()


CALM = {"when": NIGHT, "wind_dir_deg": 90.0, "wind_speed_kmh": 1.0, "cloud_pct": 0.0}


@requires_db
def test_scent_is_followed_round_the_corner_into_bedding_down_the_valley(db_session, estate):
    """A straight cone down the slope at the stand misses the bedding it really reaches,
    and condemns the stand for bedding across the valley it never does."""
    _keep(db_session, ground(valley))
    lat, lon = at(250, -400)
    _bedding(db_session, estate, 40, -140, half=40)
    report = bedding.stand_wind_report(db_session, stand_name="Alto", lat=lat, lon=lon, **CALM)
    assert (report["source"], report["status"]) == ("katabatic", "scent_carries")
    zone = db_session.query(Zone).one()
    straight, _ = bedding.scent_hits_zone(lat, lon, zone, report["scent_bearing"],
                                          max_range=report["range_m"], half_deg=report["half_deg"])
    assert not straight
    # The plume the map draws is the one that was judged.
    path = report["path"]
    assert len(path) == bedding.PLUME_POINTS and path[0] == [round(lon, 5), round(lat, 5)]
    assert path[-1][1] > lat + 100 / airflow.M_PER_DEG

    db_session.delete(zone)
    _bedding(db_session, estate, -130, -400, half=40)
    zone = db_session.query(Zone).one()
    assert bedding.scent_hits_zone(lat, lon, zone, report["scent_bearing"],
                                   max_range=report["range_m"], half_deg=report["half_deg"])[0]
    other = bedding.stand_wind_report(db_session, stand_name="Alto", lat=lat, lon=lon, **CALM)
    assert other["status"] == "clean"


@requires_db
@pytest.mark.parametrize(("speed", "cloud"), [(1.0, 0.0), (6.0, 0.0), (14.0, 30.0), (28.0, 90.0)])
def test_the_shading_says_what_a_stand_placed_there_would_hear(db_session, estate, speed, cloud):
    _keep(db_session, ground(valley))
    _bedding(db_session, estate, 0, 130, half=120)
    tonight = {**CALM, "wind_speed_kmh": speed, "cloud_pct": cloud}
    shade = bedding.safe_ground(db_session, **tonight)
    assert shade["status"] == "ok" and {c["safe"] for c in shade["cells"]} == {True, False}
    for cell in shade["cells"][::5]:
        report = bedding.stand_wind_report(db_session, stand_name="x", lat=cell["lat"],
                                           lon=cell["lon"], **tonight)
        assert report["status"] == ("clean" if cell["safe"] else "scent_carries"), cell


@requires_db
def test_a_light_wind_against_the_slope_is_not_called(db_session, estate):
    _keep(db_session, ground(north_slope))
    lat, lon = at(0, 0)
    said = {}
    for v in (1.0, 7.9, 12.0):
        against = {**CALM, "wind_dir_deg": 0.0, "wind_speed_kmh": v}  # it blows uphill
        said[v] = thermal.regime(db_session, lat=lat, lon=lon, **against)
    assert [r["source"] for r in said.values()] == ["katabatic", "unknown", "synoptic"]
    assert "either may win" in said[7.9]["text"]
    # Down the slope with it, the same light wind settles the matter.
    along = thermal.regime(db_session, lat=lat, lon=lon,
                           **{**CALM, "wind_dir_deg": 180.0, "wind_speed_kmh": 7.9})
    assert along["source"] == "katabatic" and off(along["wind_dir_deg"], 180) < 10


@requires_db
def test_the_headline_has_both_speeds_and_says_where_the_land_goes_its_own_way(
        db_session, estate):
    grid = _keep(db_session, ground(lambda e, n: 500))
    windy = {**CALM, "wind_dir_deg": 270.0, "wind_speed_kmh": 12.0}
    level = thermal.estate_regime(db_session, lat=LAT, lon=LON, **windy)
    assert (level["wind_speed_kmh"], level["ground_kmh"]) == (12.0, pytest.approx(6.0, abs=0.1))
    assert level["source"] == "synoptic" and not level["split"] and level["text"] is None
    # No hill shape: nothing to say of the ground, and only the forecast's number.
    db_session.delete(grid)
    db_session.commit()
    assert thermal.estate_regime(db_session, lat=LAT, lon=LON, **windy).get("ground_kmh") is None
    # Ravines side by side, across the wind: on their sides the cold air goes its own way.
    _keep(db_session, ground(lambda e, n: 500 + 60 * np.cos(2 * np.pi * e / 1000) - 0.02 * n))
    cut = thermal.estate_regime(db_session, lat=LAT, lon=LON, **windy)
    assert cut["source"] == "synoptic" and cut["wind_dir_deg"] == 270.0 and cut["split"]
    assert "goes its own way" in cut["text"] and 0 < cut["ground_kmh"] < 8


@requires_db
def test_a_stand_is_told_when_the_land_changes_the_forecast(db_session, estate):
    _keep(db_session, ground(valley))
    _bedding(db_session, estate, 0, 900)
    windy = {**CALM, "wind_dir_deg": 230.0, "wind_speed_kmh": 12.0}
    floor, top = (bedding.stand_wind_report(db_session, stand_name="x", lat=lat, lon=lon, **windy)
                  for lat, lon in (at(0, 0), at(1500, 0)))
    assert floor["source"] == top["source"] == "synoptic"
    # Down there the cold air turns it along the valley. High and open it keeps its way,
    # and more of it is left.
    assert "Wind S 6 km/h where you sit (forecast SW 12)" in floor["text"]
    assert "Wind SW 7 km/h where you sit (forecast SW 12)" in top["text"]
    _keep(db_session, ground(lambda e, n: 500))
    level = bedding.stand_wind_report(db_session, stand_name="x", lat=LAT, lon=LON, **windy)
    assert level["text"].startswith("Wind SW 6 km/h where you sit (forecast SW 12)")
    assert level["speed_kmh"] == pytest.approx(6.0, abs=0.1)


@requires_db
def test_the_map_gets_the_air_it_moves(db_session, estate):
    assert thermal.wind_field(db_session, **CALM) is None, "no hill shape, no field"
    _keep(db_session, ground(valley))
    assert thermal.wind_field(db_session, **{**CALM, "wind_speed_kmh": None}) is None
    f = thermal.wind_field(db_session, **CALM)
    assert f["rows"] == f["cols"] == 68
    assert len(f["e"]) == len(f["n"]) == len(f["s"]) == 68 * 68
    assert (f["south"], f["west"]) == (BOX["south"], BOX["west"])
    k = 34 * 68 + 34  # the middle, on the valley's floor: north
    assert f["n"][k] > 10 and abs(f["e"][k]) < f["n"][k] / 2
    # Nothing is drawn where nothing is called.
    lat, lon = np.meshgrid(np.linspace(f["south"], f["north"], 68),
                           np.linspace(f["west"], f["east"], 68), indexing="ij")
    called = thermal.calls(thermal.estate_air(db_session, **CALM), lat, lon)["source"].ravel()
    assert all((called == thermal.UNKNOWN) <= ((np.array(f["e"]) == 0) & (np.array(f["n"]) == 0)))


@requires_db
def test_a_new_hill_shape_is_taken_up_at_once(db_session, estate):
    grid = _keep(db_session, ground(north_slope))
    lat, lon = at(0, 0)
    first = thermal.regime(db_session, lat=lat, lon=lon, **CALM)
    air = thermal.estate_air(db_session, **CALM)
    assert thermal.estate_air(db_session, **CALM) is air, "the same night is worked out once"
    grid.elevations = grid.elevations[::-1]  # now it falls to the south
    db_session.commit()
    second = thermal.regime(db_session, lat=lat, lon=lon, **CALM)
    assert off(first["wind_dir_deg"], second["wind_dir_deg"]) > 170


# ── where the ground comes from ──────────────────────────────────────────────

ANSWER = """--wcs
Content-Type: text/plain

ncols        4
nrows        3
xllcorner    -1.500000000000
yllcorner    39.000000000000
dx           0.100000000000
dy           0.200000000000
 7 8 9 10
 4 5 6 7
 1 2 3 4
--wcs--
"""


def test_the_igns_answer_is_read_north_up():
    z, south, west, dlat, dlon = terrain._arc_grid(ANSWER)
    assert z.tolist() == [[1, 2, 3, 4], [4, 5, 6, 7], [7, 8, 9, 10]]
    assert (south, west, dlat, dlon) == (39.0, -1.5, 0.2, 0.1)
    for broken in (ANSWER.replace(" 4 5 6 7\n", ""), ANSWER.replace("10", "-9999")):
        with pytest.raises(ValueError):
            terrain._arc_grid(broken)


def _ign(monkeypatch, height, checked: bool = False) -> list:
    """The IGN answering with this ground, through its real reader; the boxes asked for."""
    asked = []

    class Answer:
        def __init__(self, params):
            subsets = [v for k, v in params if k == "subset"]
            (s, n), (w, e) = ([float(x) for x in v[v.index("(") + 1:-1].split(",")]
                              for v in subsets)
            asked.append((s, n, w, e))
            d = 0.00025
            rows, cols = math.ceil((n - s) / d), math.ceil((e - w) / d)
            lat, lon = s + d * (np.arange(rows) + 0.5), w + d * (np.arange(cols) + 0.5)
            z = height(*np.meshgrid(lon, lat))
            self.text = (f"ncols {cols}\nnrows {rows}\nxllcorner {w}\nyllcorner {s}\n"
                         f"dx {d}\ndy {d}\n"
                         + "\n".join(" ".join(f"{v:.2f}" for v in row) for row in z[::-1]))

        def raise_for_status(self):
            pass

    monkeypatch.setattr(terrain, "_from_ign", REAL_IGN)
    monkeypatch.setattr(terrain, "ign_25", REAL_25)
    monkeypatch.setattr(terrain.httpx, "get", lambda url, params, timeout: Answer(params))
    if checked:
        monkeypatch.setattr(mend, "elsewhere",
                            lambda lats, lons: height(*np.meshgrid(lons, lats)))
    return asked


REAL_IGN, REAL_25 = terrain._from_ign, terrain.ign_25


@requires_db
def test_the_hill_shape_comes_from_the_ign_with_posts_close_enough_for_a_valley(
        db_session, estate, monkeypatch):
    asked = _ign(monkeypatch, lambda lon, lat: 700 + (lat - LAT) * 2000 + (lon - LON) * 500)
    grid = terrain.fetch_grid(db_session, LAT, LON)
    assert len(asked) == 1 and terrain.post_m(grid) <= 50.5
    z = np.array(grid.elevations).reshape(grid.steps, grid.steps)
    lat = np.linspace(grid.min_lat, grid.max_lat, grid.steps)
    lon = np.linspace(grid.min_lon, grid.max_lon, grid.steps)
    assert z[:, 0] == pytest.approx(700 + (lat - LAT) * 2000 + (lon[0] - LON) * 500, abs=0.2)
    assert z[0, :] == pytest.approx(700 + (lat[0] - LAT) * 2000 + (lon - LON) * 500, abs=0.2)


@requires_db
def test_the_line_over_the_map_is_for_the_whole_estate(db_session, estate):
    """One direction taken at the estate's centre is wrong at most stands on a calm evening."""
    def say(**at):
        return thermal.estate_regime(db_session, lat=LAT, lon=LON, **{**CALM, **at})

    assert say()["source"] == "unknown" and "No terrain map" in say()["text"]
    _keep(db_session, ground(valley))
    down = say()
    assert down["source"] == "katabatic" and down["wind_dir_deg"] is None
    assert down["wind_speed_kmh"] == CALM["wind_speed_kmh"], "the forecast's, not one slope's"
    assert "a different way at each stand" in down["text"] and down["confidence"] == "moderate"
    at_noon = say(when=NOON)
    assert at_noon["source"] == "anabatic" and "slopes in the sun" in at_noon["text"]
    assert "Overcast (90%)" in say(cloud_pct=90.0)["text"]
    windy = say(wind_dir_deg=230.0, wind_speed_kmh=16.0)
    assert (windy["source"], windy["wind_dir_deg"], windy["wind_speed_kmh"], windy["text"]) == (
        "synoptic", 230.0, 16.0, None)
    nothing = say(wind_dir_deg=None, wind_speed_kmh=None)
    assert nothing["source"] == "unknown" and "No wind forecast" in nothing["text"]
    _keep(db_session, ground(lambda e, n: 500))
    assert say()["source"] == "unknown" and "near flat" in say()["text"]


def test_a_hiccup_of_the_ign_is_tried_again(monkeypatch):
    _ign(monkeypatch, lambda lon, lat: 700 + 0 * lat)
    get, tries = terrain.httpx.get, []

    def flaky(*a, **k):
        tries.append(1)
        if len(tries) < 3:
            raise terrain.httpx.ReadTimeout("slow today")
        return get(*a, **k)

    monkeypatch.setattr(terrain.httpx, "get", flaky)
    box = {"south": LAT, "north": LAT + 0.01, "west": LON, "east": LON + 0.01}
    assert (terrain.ign_25(box)[0] == 700).all() and len(tries) == 3


@requires_db
def test_abroad_or_with_the_ign_away_the_fallback_answers(db_session, estate, monkeypatch):
    monkeypatch.setattr(terrain, "_get_elevations", lambda lats, lons: [5.0] * len(lats))
    monkeypatch.setattr(terrain, "CHUNK_PAUSE_S", 0)
    monkeypatch.setattr(terrain, "_from_ign", REAL_IGN)
    monkeypatch.setattr(terrain, "ign_25", REAL_25)
    monkeypatch.setattr(terrain.httpx, "get", lambda *a, **k: pytest.fail("not asked abroad"))
    grid = terrain.fetch_grid(db_session, 60.2, 24.9)
    assert terrain.post_m(grid) > terrain.COARSE_M and set(grid.elevations) == {5.0}


@requires_db
def test_a_fine_hill_shape_is_never_swapped_for_the_fallback(db_session, estate, monkeypatch):
    grid = _keep(db_session, ground(valley))
    before = list(grid.elevations)
    monkeypatch.setattr(terrain, "_get_elevations", lambda *a: pytest.fail("not asked"))
    with pytest.raises(LookupError):
        terrain.fetch_grid(db_session, LAT, LON, force=True)
    assert terrain.get_grid(db_session).elevations == before


@requires_db
def test_a_coarse_hill_shape_is_made_finer_by_itself_once(db_session, estate, monkeypatch):
    _keep(db_session, ground(valley, posts=21))
    # The IGN is away: nothing changes, and it isn't asked again the same day.
    assert terrain.sharpen(db_session, LAT, LON) is False
    asked = _ign(monkeypatch, lambda lon, lat: 700 + (lat - LAT) * 2000)
    assert terrain.sharpen(db_session, LAT, LON) is False and asked == []
    db_session.get(AppSetting, terrain.SHARPEN_KEY).value = {
        "at": (datetime.now(UTC) - timedelta(days=1)).isoformat()}
    db_session.commit()
    assert terrain.sharpen(db_session, LAT, LON) is True and len(asked) == 1
    assert terrain.post_m(terrain.get_grid(db_session)) <= 50.5
    assert terrain.sharpen(db_session, LAT, LON) is False and len(asked) == 1


def _a_day_later(db) -> None:
    row = db.get(AppSetting, terrain.SHARPEN_KEY)
    row.value = {**row.value, "at": (datetime.now(UTC) - timedelta(days=1)).isoformat()}
    db.commit()


@requires_db
def test_the_hill_shape_is_loaded_again_when_the_estate_outgrows_it(
        db_session, estate, monkeypatch):
    """Two hunting grounds 16 km apart: the hill shape ended between them (it was cut at 12)."""
    asked = _ign(monkeypatch, lambda lon, lat: 700 + (lat - LAT) * 2000, checked=True)
    assert terrain.sharpen(db_session, LAT, LON) is True
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is False and len(asked) == 1, "once is enough"
    far = [(LAT + 0.1, LON + 0.1), (LAT - 0.02, LON - 0.06)]
    db_session.add_all([Stand(estate_id=estate.id, name=f"Far {i}", lat=lat, lon=lon)
                        for i, (lat, lon) in enumerate(far)])
    db_session.commit()
    # The same day too: this is other ground than was asked for.
    assert terrain.sharpen(db_session, LAT, LON) is True and len(asked) == 2
    grid = terrain.get_grid(db_session)
    assert all(terrain.covers(grid, lat + d, lon) for lat, lon in far for d in (-0.012, 0.012))
    assert terrain.post_m(grid) < 90 and terrain.sharpen(db_session, LAT, LON) is False
    # A stand moved a little is no reason to: it was loaded with room to spare.
    db_session.scalars(select(Stand)).first().lat += 0.003
    db_session.commit()
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is False and len(asked) == 2


@requires_db
def test_an_estate_wider_than_the_most_is_loaded_once_not_every_day(
        db_session, estate, monkeypatch):
    asked = _ign(monkeypatch, lambda lon, lat: 700 + (lat - LAT) * 2000, checked=True)
    for i, (dlat, dlon) in enumerate(((0, 0), (0.01, 0.05), (0.0, 0.31), (0.02, -0.08))):
        db_session.add(Stand(estate_id=estate.id, name=f"S{i}", lat=LAT + dlat, lon=LON + dlon))
    db_session.commit()
    assert terrain.sharpen(db_session, LAT, LON) is True
    grid = terrain.get_grid(db_session)
    assert terrain.post_m(grid) <= terrain.COARSE_M
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is False and len(asked) == 1


@requires_db
def test_a_hill_shape_nobody_checked_is_checked_once_that_can_be_done(
        db_session, estate, monkeypatch):
    def height(lon, lat):
        return 700 + (lat - LAT) * 2000

    def pit(lon, lat):
        return height(lon, lat) - 300 * ((abs(lat - LAT) < 0.004) & (abs(lon - LON) < 0.004))

    def middle():
        g = terrain.get_grid(db_session)
        return g.elevations[g.steps // 2 * g.steps + g.steps // 2]

    _ign(monkeypatch, pit)
    assert terrain.sharpen(db_session, LAT, LON) is True
    assert middle() == pytest.approx(400, abs=2), "nobody to say it is wrong"
    grid = terrain.get_grid(db_session)
    grid.cover = {"measured": "on it"}
    db_session.commit()
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is False
    assert terrain.get_grid(db_session).cover, "and kept, with what was measured on it"
    monkeypatch.setattr(mend, "elsewhere", lambda lats, lons: height(*np.meshgrid(lons, lats)))
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is True
    assert middle() == pytest.approx(700, abs=2)
    _a_day_later(db_session)
    assert terrain.sharpen(db_session, LAT, LON) is False


@requires_db
def test_the_routine_fetch_brings_the_hill_shape_and_never_fails_for_it(
        db_session, estate, monkeypatch):
    import pipeline

    asked = []
    monkeypatch.setattr(terrain, "sharpen", lambda db, lat, lon: asked.append((lat, lon)))
    monkeypatch.setattr(cover, "refresh", lambda db, lat, lon: asked.append("cover"))
    monkeypatch.setattr(relief, "refresh", lambda db, lat, lon: asked.append("relief"))
    monkeypatch.setattr("app.ingestion.fetch.run_fetch", lambda db: {})
    monkeypatch.setattr(pipeline, "_catch_up", lambda db: None)
    assert pipeline._run("sync", [], db_session) == 0
    assert asked == [(settings.estate_lat, settings.estate_lon), "cover", "relief"]

    def away(*a):
        raise RuntimeError("no network")

    monkeypatch.setattr(terrain, "sharpen", away)
    asked.clear()
    # One going wrong doesn't keep the other from its turn.
    assert pipeline._run("sync", [], db_session) == 0
    assert asked == ["cover", "relief"]
