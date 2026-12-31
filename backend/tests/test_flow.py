"""The evening's air as a fluid (forecasting/flow.py), and where the app takes it from.

As in test_airflow.py each effect is checked on made-up ground where the answer is known,
here through an evening: what the sun, the cloud and the ground's damp do to a hillside,
how the slopes turn over at dusk, how cold air gathers and runs, what a ridge does to a
wind. Then which screens get it (thermal.py): the forecast's own evening, ready before
anybody asks, and a stand where it swirls told that it has no way to go by.
"""
from __future__ import annotations

import math
import threading
from datetime import UTC, date, datetime, time, timedelta

import numpy as np
import pytest

from app import estate_area
from app.core.config import settings
from app.enrichment import weather
from app.forecasting import airflow, bedding, conditions, evening, flow, thermal
from app.models import Estate, Stand

from .conftest import requires_db
from .test_airflow import LAT, LON, MADRID, _bedding, _keep, at, ground, off, valley

DAY = date(2026, 9, 26)  # the sun sets at 19:56


def clock(hour: int, minute: int = 0, day: date = DAY) -> datetime:
    return datetime.combine(day, time(hour, minute), tzinfo=MADRID)


def land(height, side: float = 2000.0, posts: int = 41) -> airflow.Ground:
    """A smaller piece than test_airflow's, posts as close: an evening takes a second."""
    e, n = np.meshgrid(*[np.linspace(-side / 2, side / 2, posts)] * 2)
    box = estate_area.square(LAT, LON, side)
    return airflow.Ground.build(box["south"], box["west"], box["north"], box["east"],
                                height(e, n) + 0 * e)


def hours(wind_from=270.0, kmh=1.0, cloud=0.0, day: date = DAY, **more) -> list[flow.Hour]:
    first = clock(0, day=day).timestamp()
    return [flow.Hour(first + 3600.0 * h, wind_from, kmh, cloud, **more) for h in range(34)]


def through(g, *moments, start=(16, 15), day: date = DAY, **forecast) -> list[airflow.Air]:
    e = flow.Evening(g, hours(day=day, **forecast), clock(*start, day=day))
    return [e.air(clock(*m, day=day), (0.0, 0.0)) for m in moments]


def spot(air: airflow.Air, e: float = 0.0, n: float = 0.0) -> dict:
    g = air.ground
    i, j = round(n / g.dy) + len(g.z) // 2, round(e / g.dx) + g.z.shape[1] // 2
    wind, slope = air.wind[:, i, j], air.slope[:, i, j]
    east, north = wind + slope
    return {"east": float(east), "north": float(north), "speed": math.hypot(east, north),
            "to": math.degrees(math.atan2(east, north)) % 360.0,
            "slope": float(np.hypot(*slope)), "heat": float(air.heat[i, j]),
            "swirl": float(air.swirl[i, j]), "turning": bool(air.turning[i, j])}


def flat(e, n):
    return 500


def falls_north(e, n):
    return 500 - 0.1 * n


def ridge(e, n):
    """A ridge running north and south, 200 m high, its sides falling 30 %."""
    return 500 + np.maximum(0, 200 - 0.3 * np.abs(e))


def sharp(e, n):
    """And one a wind from the side can't follow down: 45 %."""
    return 500 + np.maximum(0, 150 - 0.45 * np.abs(e))


# ── what drives it ───────────────────────────────────────────────────────────


def test_flat_ground_leaves_the_forecast_alone_by_day_and_by_night():
    """What reaches a seat in the brush of it, that is: half."""
    for air in through(land(flat, posts=21), (17, 0), (22, 0), wind_from=290.0, kmh=17.0):
        at_all = np.hypot(*(air.wind + air.slope))
        assert at_all == pytest.approx(17.0 * air.ground.left, abs=0.05)
        here = spot(air)
        assert off(here["to"], 110.0) < 0.5 and here["slope"] < 0.05


def test_a_slope_draws_air_up_by_day_and_sends_it_down_by_night():
    day, dusk, night = through(land(falls_north, posts=21), (17, 30), (20, 0), (22, 0))
    day, night = spot(day), spot(night)
    assert off(day["to"], 180.0) < 5 and 2.0 < day["speed"] < 8.0 and day["heat"] > 40
    assert off(night["to"], 0.0) < 5 and 3.0 < night["speed"] < 8.0 and night["heat"] < -15
    assert spot(dusk)["turning"] and not night["turning"]
    # The sun's bubbles make the day's air swing; the night's runs smooth.
    assert day["swirl"] > 1.5 > 0.5 > night["swirl"]


@pytest.mark.parametrize("month", (1, 4, 7, 10))
def test_it_has_settled_at_the_sit_all_year(month):
    day = date(2026, month, 15)
    sit = conditions.sunset_of(day).astimezone(MADRID) + timedelta(minutes=45)
    e = flow.Evening(land(falls_north, posts=21), hours(day=day), sit - timedelta(hours=4))
    here = spot(e.air(sit, (0.0, 0.0)))
    assert off(here["to"], 0.0) < 5 and here["speed"] > 1.8 and not here["turning"]


def test_cloud_counts_by_how_low_it_hangs():
    """Low cloud is a lid: the slope hardly cools. Thin cloud high up lets the heat out."""
    g = land(falls_north, posts=21)

    def night(**sky):
        return spot(through(g, (22, 0), start=(18, 0), **sky)[0])

    clear = night(cloud=0.0)
    high = night(cloud=1.0, low=0.0, mid=0.0, high=1.0)
    half = night(cloud=0.3, low=0.3, mid=0.0, high=0.0)
    low = night(cloud=1.0, low=1.0, mid=0.0, high=0.0)
    assert clear["north"] >= high["north"] > 3.0 and high["north"] > half["north"]
    assert half["north"] > low["north"] and low["north"] < 1.0
    assert clear["heat"] < half["heat"] < low["heat"] < clear["heat"] + 45


def test_a_hillside_warms_by_the_sun_the_forecast_gives_it():
    g = land(falls_north, posts=21)

    def noon(**sky):
        return spot(through(g, (14, 0), start=(12, 0), **sky)[0])["heat"]

    clear, lid = noon(), noon(cloud=1.0, low=1.0)
    assert clear > 120 and 0 < lid < clear / 2
    # Its own hours of sun, where the forecast has them: a veil the cloud number misses.
    assert noon(beam=850.0, spread=90.0) > 1.4 * noon(beam=300.0, spread=200.0) > 0
    # What goes into drying the ground doesn't go into the air.
    assert noon(soil_wet=0.35) < 0.7 * noon(soil_wet=0.03)


def test_a_cold_front_over_warm_ground_keeps_the_slope_from_cooling():
    """The ground gives back what it took by day: the colder the air that comes in over it,
    the longer it warms that air rather than cools it."""
    g = land(falls_north, posts=21)

    def evening_after(temps) -> dict:
        h = [flow.Hour(x.at, 270.0, 1.0, 0.0, temp_c=c, temp_up_c=c, humidity=0.5)
             for x, c in zip(hours(), temps, strict=True)]
        return spot(flow.Evening(g, h, clock(17)).air(clock(21), (0.0, 0.0)))

    mild = evening_after([20.0] * 34)
    front = evening_after([20.0] * 18 + [9.0] * 16)
    assert front["heat"] > mild["heat"] + 5 and front["north"] < mild["north"]


def test_the_side_the_sun_has_left_turns_first():
    late, = through(land(ridge), (19, 0))
    west, east = spot(late, -300), spot(late, 300)
    # Up to the top on the side the sun is still on, and already down on the other... or
    # drawn over towards it: never away from the ridge on the sunny side.
    assert west["heat"] > 30 > 0 > east["heat"] and west["east"] > 2.0
    night, = through(land(ridge), (21, 0))
    assert spot(night, -300)["east"] < -1.5 and spot(night, 300)["east"] > 1.5


# ── how it runs ──────────────────────────────────────────────────────────────


def test_cold_air_runs_down_the_sides_and_out_along_the_valley():
    night, = through(land(valley, side=3000.0, posts=61), (21, 0))
    assert spot(night, -300)["east"] > 1.0 and spot(night, 300)["east"] < -1.0
    floor = spot(night, 0, 500)
    assert off(floor["to"], 0.0) < 20 and floor["speed"] > 2.0


def test_the_cold_air_does_not_deepen_without_end():
    """What came in over the edge of the map was once taken to be as deep as what lay
    inside it. By midnight it stood over the ridges and ran the same way everywhere."""
    e = flow.Evening(land(lambda e, n: 500 - 0.04 * n + 40 * np.cos(e / 160), side=3000.0,
                          posts=61), hours(), clock(16, 15))
    for hour in (21, 23):
        air = e.air(clock(hour), (0.0, 0.0))
        layer = next(iter(e._kept.values()))[0]
        assert layer.air[2][flow.IN].mean() < 20
        # And the sides still drain across the valley, not along it.
        assert spot(air, 250)["east"] > 1.5 and spot(air, -250)["east"] < -1.5


def test_behind_a_sharp_ridge_the_wind_turns_back_and_swirls():
    air, = through(land(sharp, side=3000.0, posts=61), (18, 0), wind_from=270.0, kmh=20.0,
                   cloud=0.2)
    before, top, behind, on = (spot(air, e) for e in (-600, 0, 250, 1400))
    assert before["east"] > 7.5 and top["east"] > 11 and on["east"] > 6
    assert behind["east"] < -1.5 and behind["swirl"] > 0.8 * behind["speed"]
    assert max(before["swirl"] / before["speed"], top["swirl"] / top["speed"]) < 0.35
    # A gentle hill lets it down on the other side.
    air, = through(land(lambda e, n: 500 + 60 * np.exp(-(e / 500) ** 2), side=3000.0, posts=61),
                   (18, 0), wind_from=270.0, kmh=20.0, cloud=0.2)
    assert min(spot(air, e)["east"] for e in range(-900, 1000, 100)) > 4


def test_it_stays_sane_on_the_roughest_ground_in_the_hardest_wind():
    rng = np.random.default_rng(3)
    z = airflow._blur(rng.normal(0, 1, (41, 41)), 2.5)
    g = land(lambda e, n: 600 + 150 * z / z.std())
    for kmh in (1.0, 60.0):
        air, = through(g, (20, 30), start=(19, 0), kmh=kmh)
        speed = np.hypot(*(air.wind + air.slope))
        assert np.isfinite(speed).all() and np.isfinite(air.swirl).all()
        assert speed.max() < max(35.0, 2.2 * kmh)


def test_everybody_gets_the_same_evening_whatever_they_ask_first():
    g = land(falls_north, posts=21)
    one, two = (flow.Evening(g, hours(), clock(18)) for _ in range(2))
    late_first = [one.air(clock(h), (0.0, 0.0)).slope for h in (21, 20, 19)]
    in_turn = [two.air(clock(h), (0.0, 0.0)).slope for h in (19, 20, 21)]
    for a, b in zip(late_first, reversed(in_turn), strict=True):
        assert (a == b).all()
    three, got = flow.Evening(g, hours(), clock(18)), []
    threads = [threading.Thread(target=lambda h=h: got.append(
        (h, three.air(clock(h), (0.0, 0.0)).slope))) for h in (21, 19, 20, 21)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(got) == 4 and all((s == in_turn[h - 19]).all() for h, s in got)


# ── the forecast it runs on ──────────────────────────────────────────────────


class Upstream:
    """Open-Meteo, answering with a day like any other; `refuses` the sun and the sky."""

    def __init__(self) -> None:
        self.asked: list[dict] = []
        self.refuses = False
        self.wind = (270.0, 2.0)

    def get(self, url, params=None, timeout=None):
        self.asked.append(params)
        request = weather.httpx.Request("GET", url)
        fields = params["hourly"].split(",")
        if self.refuses and "cloud_cover_low" in fields:
            return weather.httpx.Response(400, request=request, json={"error": True})
        first = clock(0, day=date.fromisoformat(params["start_date"]))
        last = clock(23, day=date.fromisoformat(params["end_date"]))
        times = list(range(int(first.timestamp()), int(last.timestamp()) + 1, 3600))
        usual = {"wind_direction_10m": self.wind[0], "wind_speed_10m": self.wind[1],
                 "cloud_cover": 5.0, "cloud_cover_low": 5.0, "cloud_cover_mid": 0.0,
                 "cloud_cover_high": 0.0, "temperature_2m": 15.0, "relative_humidity_2m": 50.0,
                 "soil_moisture_0_to_1cm": 0.1}
        return weather.httpx.Response(200, request=request, json={
            "hourly": {"time": times, **{f: [usual.get(f)] * len(times) for f in fields}}})


@pytest.fixture
def upstream(monkeypatch):
    up = Upstream()
    monkeypatch.setattr(weather, "_DAY_CACHE", {})
    monkeypatch.setattr(weather, "_down_until", {})
    monkeypatch.setattr(weather, "_FAILED", set())
    monkeypatch.setattr(weather, "_no_sky_until", 0.0)
    monkeypatch.setattr(weather.httpx, "get", up.get)
    thermal._evenings.clear()
    thermal._airs.clear()
    evening._CACHE.clear()
    yield up
    thermal._evenings.clear()
    thermal._airs.clear()
    evening._CACHE.clear()


def _fetch(day: date = DAY, days: int = 2) -> dict:
    return weather.forecast_hours(settings.estate_lat, settings.estate_lon, day, days,
                                  tz=settings.estate_timezone)["hours"]


def _held(day: date = DAY, days: int = 2) -> dict:
    return weather.kept_hours(settings.estate_lat, settings.estate_lon, day, days,
                              tz=settings.estate_timezone)


def test_the_sun_and_the_sky_come_with_the_forecast(upstream):
    assert _held() == {} and not upstream.asked, "it never asks by itself"
    hours = _fetch()
    n = len(upstream.asked)
    kept = _held()
    assert len(upstream.asked) == n and kept.keys() == hours.keys()
    noon = kept[int(clock(12).timestamp())]
    assert noon["cloud_low_pct"] == 5.0 and noon["soil_wet"] == 0.1 and noon["sun_wm2"] is None
    # The screens' own hours are as they were.
    assert "cloud_low_pct" not in hours[int(clock(12).timestamp())]


def test_the_wind_still_comes_when_the_sun_and_the_sky_are_refused(upstream):
    upstream.refuses = True
    assert _fetch()[int(clock(12).timestamp())]["wind_dir_deg"] == 270.0
    first = len(upstream.asked)
    assert "cloud_cover_low" in upstream.asked[0]["hourly"]
    assert "cloud_cover_low" not in upstream.asked[-1]["hourly"]
    # And isn't asked for them again with every refresh.
    weather._DAY_CACHE.clear()
    _fetch()
    assert all("cloud_cover_low" not in p["hourly"] for p in upstream.asked[first:])
    assert _held()[int(clock(12).timestamp())]["cloud_low_pct"] is None


# ── what the screens get ─────────────────────────────────────────────────────


@pytest.fixture
def estate(db_session):
    e = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=LAT, lon=LON)
    db_session.add(e)
    db_session.commit()
    return e


SIT = clock(20, 45)


@requires_db
def test_the_forecasts_own_wind_gets_its_evening_and_any_other_a_guess(
        db_session, estate, upstream):
    _keep(db_session, ground(valley, posts=51))
    ask = {"when": SIT, "cloud_pct": 5.0}
    # No forecast here yet: from the moment alone, as before.
    assert thermal.estate_air(db_session, wind_dir_deg=270.0, wind_speed_kmh=2.0,
                              **ask).swirl is None
    _fetch()
    own = thermal.estate_air(db_session, wind_dir_deg=270.0, wind_speed_kmh=2.0, **ask)
    assert own.swirl is not None and len(thermal._evenings) == 1
    # Whatever cloud is passed: the evening has its own, hour by hour.
    assert thermal.estate_air(db_session, when=SIT, wind_dir_deg=270.0, wind_speed_kmh=2.0,
                              cloud_pct=80.0) is own
    what_if = thermal.estate_air(db_session, wind_dir_deg=90.0, wind_speed_kmh=2.0, **ask)
    noon = thermal.estate_air(db_session, when=clock(12), wind_dir_deg=270.0,
                              wind_speed_kmh=2.0, cloud_pct=5.0)
    assert what_if.swirl is None and noon.swirl is None and len(thermal._evenings) == 1
    # A newer forecast is another evening.
    upstream.wind = (200.0, 9.0)
    weather._DAY_CACHE.clear()
    _fetch()
    assert thermal.estate_air(db_session, wind_dir_deg=270.0, wind_speed_kmh=2.0,
                              **ask).swirl is None
    assert thermal.estate_air(db_session, wind_dir_deg=200.0, wind_speed_kmh=9.0,
                              **ask).swirl is not None
    assert len(thermal._evenings) == 2


@requires_db
def test_the_evening_is_ready_before_anybody_opens_the_map(
        db_session, estate, upstream, monkeypatch):
    monkeypatch.setattr("app.core.db.SessionLocal", lambda: _Open(db_session))
    assert thermal.make_ready() == 0, "no hill shape, nothing to work out"
    _keep(db_session, ground(valley, posts=26))
    assert thermal.make_ready() > 40
    asked, made = len(upstream.asked), []
    monkeypatch.setattr(flow.Evening, "_on", lambda self, at: made.append(at))
    now = datetime.now(UTC)
    evening.evening(db_session, now=now)
    assert thermal.make_ready() > 40 and made == [] and len(upstream.asked) == asked


class _Open:
    """The test's own session, left open."""

    def __init__(self, db) -> None:
        self.db = db

    def __enter__(self):
        return self.db

    def __exit__(self, *_):
        return False


@requires_db
def test_where_it_swirls_a_stand_has_no_way_to_go_by(db_session, estate, upstream):
    """Behind the ridge, on the map's shading and in the stand's own words alike."""
    upstream.wind = (270.0, 20.0)
    _keep(db_session, ground(sharp))
    _bedding(db_session, estate, 700, 0)
    _fetch()
    wind = {"wind_dir_deg": 270.0, "wind_speed_kmh": 20.0, "cloud_pct": 5.0}
    air = thermal.estate_air(db_session, when=SIT, **wind)
    calls = {e: {k: v.item() for k, v in thermal.calls(air, *at(e, 0)).items()}
             for e in (-600, 650)}
    assert calls[650]["swirls"] and calls[650]["source"] == thermal.UNKNOWN
    assert not calls[-600]["swirls"] and calls[-600]["source"] == thermal.SYNOPTIC

    cond = {"wind_dir_deg": 270.0, "wind_speed_kmh": 20.0, "cloud_cover_pct": 5.0,
            "wind_at": SIT.isoformat(), "wind_now": False}
    said = {}
    for e in (-600, 650):
        lat, lon = at(e, 0)
        stand = Stand(estate_id=estate.id, name=f"Puesto {e}", lat=lat, lon=lon)
        db_session.add(stand)
        db_session.commit()
        said[e] = conditions.wind_verdict(db_session, stand, cond, now=clock(18).astimezone(UTC))
    assert said[650]["status"] == "swirls" and "swirl" in said[650]["text"]
    assert "scent_bearing" not in said[650] and "20 km/h" in said[650]["text"]
    assert said[-600]["status"] != "swirls"

    # Nor is it shaded right or wrong, and the streaks are drawn, swirling.
    cells = bedding.safe_ground(db_session, when=SIT, **wind)["cells"]
    lat, lon = at(650, 0)
    assert cells and not [c for c in cells if abs(c["lat"] - lat) < 2e-4
                          and abs(c["lon"] - lon) < 2e-4]
    field = thermal.wind_field(db_session, when=SIT, **wind)
    i = round((lat - field["south"]) / (field["north"] - field["south"]) * (field["rows"] - 1))
    j = round((lon - field["west"]) / (field["east"] - field["west"]) * (field["cols"] - 1))
    k = i * field["cols"] + j
    assert field["s"][k] >= 30 and field["s"][k] > 0.7 * math.hypot(field["e"][k], field["n"][k])
    assert "swirl" in thermal.estate_regime(
        db_session, lat=LAT, lon=LON, when=SIT, **wind)["text"]


def test_scent_in_swinging_air_takes_the_swings_in():
    plain = bedding.scent_geometry(12.0, "synoptic", None)
    some = bedding.scent_geometry(12.0, "synoptic", None, 9.0 / 12.0)
    much = bedding.scent_geometry(5.0, "synoptic", None, 40.0 / 5.0)
    assert plain["half_deg"] < some["half_deg"] == pytest.approx(36.9, abs=0.5)
    assert much["half_deg"] == 60.0
