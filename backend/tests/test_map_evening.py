"""The evening's wind on the map, half hour by half hour (GET /map/evening).

The map's time slider moves through these. What is checked: which half hours, what the
forecast is between two of its hours, that every step is the same call the sit would get at
that moment (the air, the stands, the shaded ground), and that an answer is kept only as
long as it is true.
"""
from __future__ import annotations

import base64
import gzip
import json
from datetime import UTC, date, datetime, time, timedelta

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import geo
from app.core.security import create_access_token
from app.enrichment import weather
from app.forecasting import bedding, conditions, evening, thermal
from app.models import Estate, Stand, User

from .conftest import requires_db
from .test_airflow import LAT, LON, MADRID, _bedding, _keep, at, ground, valley

NIGHT = date(2026, 9, 26)  # the sun sets at 19:56


def clock(day: date, hour: int, minute: int = 0) -> datetime:
    return datetime.combine(day, time(hour, minute), tzinfo=MADRID)


def local(moments) -> list[str]:
    return [m.astimezone(MADRID).strftime("%H:%M") for m in moments]


def test_the_slider_runs_from_the_afternoon_sun_to_midnight():
    before = local(evening.moments(clock(NIGHT, 13)))
    assert before[0] == "17:00" and before[-1] == "00:00"
    assert before[1] == "17:30" and len(before) == 15
    # The same evening all evening, whenever it is looked at.
    assert local(evening.moments(clock(NIGHT, 20, 40))) == before
    # A midsummer evening is still an evening: three hours of dark after a late sunset.
    june = local(evening.moments(clock(date(2026, 6, 21), 13)))
    assert june[0] == "19:00" and june[-1] == "01:00"


def test_somebody_out_late_sees_what_comes_and_not_only_what_was():
    at_2 = local(evening.moments(clock(NIGHT + timedelta(days=1), 2, 10)))
    assert at_2[-1] == "05:30" and at_2[0] == "19:30"
    # From six it is the coming evening's.
    at_6 = evening.moments(clock(NIGHT + timedelta(days=1), 6, 5))
    assert at_6[0].astimezone(MADRID).date() == NIGHT + timedelta(days=1)
    assert local(at_6)[0] == "17:00"


def _hours(wind: dict[int, tuple]) -> dict:
    return {int(clock(NIGHT, h).timestamp()):
            {"wind_dir_deg": d, "wind_speed_kmh": v, "cloud_cover_pct": c}
            for h, (d, v, c) in wind.items()}


def test_on_the_half_hour_the_forecast_is_halfway_between_its_hours():
    hours = _hours({18: (350.0, 6.0, 0.0), 19: (10.0, 10.0, 50.0), 20: (190.0, 10.0, None),
                    21: (None, 4.0, 0.0)})
    assert weather.between(hours, clock(NIGHT, 19)) == {
        "wind_dir_deg": 10.0, "wind_speed_kmh": 10.0, "cloud_cover_pct": 50.0}
    half = weather.between(hours, clock(NIGHT, 18, 30))
    # Through the north, not round by the south, and nearer the harder wind's side.
    assert 0.0 < half["wind_dir_deg"] < 10.0
    assert (half["wind_speed_kmh"], half["cloud_cover_pct"]) == (8.0, 25.0)
    # Dead against each other there is no way between them: the wind doesn't drop for it.
    turned = weather.between(hours, clock(NIGHT, 19, 30))
    assert (turned["wind_dir_deg"], turned["wind_speed_kmh"]) == (10.0, 10.0)
    # Nothing is made up where the forecast has nothing.
    assert weather.between(hours, clock(NIGHT, 20, 30)) is None
    assert weather.between(hours, clock(NIGHT, 21)) is None
    assert weather.between(hours, clock(NIGHT, 23)) is None


def test_the_wind_field_keeps_its_way_in_a_tenth_of_the_room():
    box = {"south": 1.0, "west": 2.0, "north": 3.0, "east": 4.0, "rows": 1, "cols": 3}

    def unpacked(p):
        e_n, s = (np.frombuffer(base64.b64decode(p[k]), np.int8).astype(int) * p["scale"]
                  for k in ("bytes", "swings"))
        return e_n[:3].tolist(), e_n[3:].tolist(), s.tolist()

    calm = evening._packed({**box, "e": [0, -126, 4], "n": [0, 6, 126], "s": [0, 0, 40]})
    assert calm["scale"] == 2 and {k: calm[k] for k in box} == box
    assert unpacked(calm) == ([0, -126, 4], [0, 6, 126], [0, 0, 40])
    hard = evening._packed({**box, "e": [0, -400, 30], "n": [0, 5, 380], "s": [0, 90, 0]})
    e, n, s = unpacked(hard)
    assert e[0] == n[0] == s[0] == 0
    assert max(abs(e[1] + 400), abs(n[2] - 380), abs(e[2] - 30), abs(s[1] - 90)) <= 2
    assert evening._packed(None) is None


# ── the whole of it ──────────────────────────────────────────────────────────


@pytest.fixture
def place(db_session):
    """A stand on the west side of a valley running north, bedding on its floor."""
    e = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=LAT, lon=LON)
    db_session.add(e)
    db_session.flush()
    viewer = User(estate_id=e.id, email="viewer@x.es", password_hash="x", role="viewer")
    lat, lon = at(-300, 0)
    stand = Stand(estate_id=e.id, name="Charca", lat=lat, lon=lon)
    loose = Stand(estate_id=e.id, name="Sin sitio")
    db_session.add_all([viewer, stand, loose])
    db_session.commit()
    _bedding(db_session, e, 0, 200)
    evening._CACHE.clear()
    yield {"estate": e, "viewer": viewer, "stand": stand, "loose": loose}
    evening._CACHE.clear()


def _use(monkeypatch, speed: float = 2.0, direction: float = 270.0, night: date = NIGHT) -> dict:
    """A forecast that is the same all night, handed over as Open-Meteo's."""
    first = clock(night, 0)
    fc = {"hours": {int((first + timedelta(hours=h)).timestamp()):
                    {"wind_dir_deg": direction, "wind_speed_kmh": speed, "cloud_cover_pct": 5.0}
                    for h in range(48)},
          "fetched_at": datetime(2026, 9, 26, 12, tzinfo=UTC), "stale": False, "asked": []}

    def fake(lat, lng, first, days, tz="Europe/Madrid"):
        fc["asked"].append((first, days))
        return fc

    monkeypatch.setattr(evening, "forecast_hours", fake)
    return fc


def _read(packed: bytes) -> dict:
    return json.loads(gzip.decompress(packed))


@requires_db
def test_every_step_is_the_call_the_sit_would_get_then(db_session, place, monkeypatch):
    _keep(db_session, ground(valley))
    fc = _use(monkeypatch)
    now = clock(NIGHT, 16).astimezone(UTC)
    out = _read(evening.evening(db_session, now=now))
    assert fc["asked"] == [(NIGHT, 2)]
    assert out["night"] == "2026-09-26"
    assert out["sunset"] == conditions.sunset_of(NIGHT).isoformat()
    assert out["sunrise"] == conditions.sunrise_after(NIGHT).isoformat() > out["sunset"]
    assert [s["at_local"] for s in out["steps"]] == local(evening.moments(now))

    air = {"wind_dir_deg": 270.0, "wind_speed_kmh": 2.0, "cloud_pct": 5.0}
    for step in out["steps"][::4]:
        when = datetime.fromisoformat(step["at"])
        cond = {"wind_dir_deg": 270.0, "wind_speed_kmh": 2.0, "cloud_cover_pct": 5.0,
                "wind_at": step["at"], "wind_now": False}
        for s in (place["stand"], place["loose"]):
            asked = conditions.wind_verdict(db_session, s, cond, now=now)
            assert step["stands"][str(s.id)] == json.loads(json.dumps(asked))
        # Every square that got a call, and which; "-" where the air is too light for one.
        cells = bedding.safe_ground(db_session, when=when, **air)["cells"]
        assert [(*q, k) for q, k in zip(out["squares"], step["safe"], strict=True) if k != "-"] \
            == [(c["lat"], c["lon"], "s" if c["safe"] else "r") for c in cells]
        grid = thermal.wind_field(db_session, when=when, **air)
        packed = step["wind_field"]
        v = b"".join(base64.b64decode(packed[k]) for k in ("bytes", "swings"))
        off = np.frombuffer(v, np.int8) * packed["scale"] - (grid["e"] + grid["n"] + grid["s"])
        assert np.abs(off).max() <= packed["scale"] / 2


@requires_db
def test_the_evening_turns_from_up_the_slope_to_down_it(db_session, place, monkeypatch):
    """What the slider is for: with next to no wind, the afternoon sun has the air going up
    the slope from the stand, away from the bedding; after dark it runs down into it."""
    _keep(db_session, ground(valley))
    _use(monkeypatch, speed=1.0)
    out = _read(evening.evening(db_session, now=clock(NIGHT, 13).astimezone(UTC)))
    winds = {s["at_local"]: s["stands"][str(place["stand"].id)] for s in out["steps"]}
    first, last = winds["17:30"], winds["23:00"]
    assert (last["source"], last["status"]) == ("katabatic", "scent_carries")
    assert first["source"] != "katabatic" and first["status"] != "scent_carries"
    assert first["at_local"] == "17:30" and first["now"] is False
    regimes = {s["at_local"]: s["airflow"]["source"] for s in out["steps"]}
    assert regimes["23:00"] == "katabatic" != regimes["17:30"]


@requires_db
def test_it_is_kept_until_something_it_rests_on_changes(db_session, place, monkeypatch):
    fc = _use(monkeypatch, speed=12.0)
    now = clock(NIGHT, 16).astimezone(UTC)
    made = []
    real = evening._step
    monkeypatch.setattr(evening, "_step", lambda *a: made.append(1) or real(*a))

    def fresh(at_=now) -> int:
        made.clear()
        evening.evening(db_session, now=at_)
        return len(made)

    assert fresh() == 15 and fresh() == 0
    assert fresh(now + timedelta(hours=2)) == 0  # the evening is the same one
    place["stand"].lat += 0.001
    db_session.commit()
    assert fresh() == 15
    fc["fetched_at"] += timedelta(hours=1)
    assert fresh() == 15
    _keep(db_session, ground(valley))
    assert fresh() == 15 and fresh() == 0
    assert len(evening._CACHE) == 1


@requires_db
def test_with_no_hill_shape_no_bedding_and_no_forecast_it_says_so(
    db_session, place, monkeypatch
):
    fc = _use(monkeypatch, speed=12.0)
    now = clock(NIGHT, 16).astimezone(UTC)
    flat = _read(evening.evening(db_session, now=now))["steps"][0]
    assert flat["wind_field"] is None and flat["airflow"]["wind_dir_deg"] == 270.0
    for z in bedding.bedding_zones(db_session):
        db_session.delete(z)
    db_session.commit()
    bare = _read(evening.evening(db_session, now=now))
    assert bare["squares"] == [] and bare["steps"][0]["safe"] == ""
    assert bare["steps"][0]["safe_status"] == "no_bedding"
    # Half an evening of forecast is half an evening of steps; none at all is none.
    late = int(clock(NIGHT, 21).timestamp())
    fc["hours"] = {k: v for k, v in fc["hours"].items() if k >= late}
    fc["fetched_at"] += timedelta(hours=1)
    assert _read(evening.evening(db_session, now=now))["steps"][0]["at_local"] == "21:00"
    fc.update(hours={}, fetched_at=None)
    assert _read(evening.evening(db_session, now=now))["steps"] == []


@requires_db
def test_anyone_signed_in_gets_it_packed_or_not(db_session, place, monkeypatch):
    from app.core.db import get_db
    from app.main import app

    _use(monkeypatch, speed=12.0, night=evening.current_night())
    app.dependency_overrides[get_db] = lambda: db_session
    client = TestClient(app)
    viewer = {"Authorization": f"Bearer {create_access_token(str(place['viewer'].id))}"}
    try:
        packed = client.get("/api/map/evening", headers=viewer)
        plain = client.get("/api/map/evening", headers={**viewer, "Accept-Encoding": "identity"})
        nobody = client.get("/api/map/evening")
    finally:
        app.dependency_overrides.clear()
    assert packed.headers["content-encoding"] == "gzip" and nobody.status_code in (401, 403)
    assert "content-encoding" not in plain.headers
    assert packed.json() == plain.json() and len(packed.json()["steps"]) >= 12
    assert geo.plausible_position(*packed.json()["squares"][0])
