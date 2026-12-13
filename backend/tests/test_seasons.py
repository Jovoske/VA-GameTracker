"""The Calendar: each animal's periods of the year, and what the cameras saw of them.

What it must not do: call a month with no photos a quiet month, read a new camera as
a busy season, or show a species the owner hid.
"""
from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.ai.species import BIG_GAME
from app.core.security import create_access_token
from app.forecasting.exposure import current_night, recompute_camera_nights
from app.forecasting.seasons import (
    KINDS,
    SEASONS,
    YOUNG,
    Period,
    in_period,
    species_year,
    when,
)
from app.models import Camera, Detection, Estate, Image, Species, User

from .conftest import requires_db

# ── the periods themselves ──────────────────────────────────────────────────


def test_every_period_is_a_real_stretch_of_a_known_kind():
    assert set(SEASONS) == BIG_GAME
    for species_id, periods in SEASONS.items():
        kinds = [p.kind for p in periods]
        assert len(kinds) == len(set(kinds)), f"{species_id}: one lane a kind"
        assert set(kinds) <= set(KINDS)
        assert {"rut", "births"} <= set(kinds), f"{species_id}: the two every animal has"
        for p in periods:
            for month, day in (p.start, p.end):
                date(2025, month, day)  # a day of every year: never 29 February
            assert p.start != p.end
    assert set(YOUNG) <= set(SEASONS)


def test_a_period_holds_both_its_ends_and_can_run_over_new_year():
    births = Period("births", (2, 15), (4, 30))
    assert [in_period(births, d) for d in (date(2026, 2, 14), date(2026, 2, 15),
                                           date(2026, 4, 30), date(2026, 5, 1))] == [
        False, True, True, False]
    rut = Period("rut", (11, 1), (1, 15))
    assert [in_period(rut, d) for d in (date(2026, 10, 31), date(2026, 11, 1), date(2026, 12, 31),
                                        date(2027, 1, 15), date(2027, 1, 16))] == [
        False, True, True, True, False]


def test_where_today_stands_to_a_period():
    rut = Period("rut", (11, 1), (1, 15))
    # On now: the days left run over New Year to its last day.
    assert when(rut, date(2026, 12, 13)) == {"now": True, "days_left": 33, "starts_in": None}
    assert when(rut, date(2027, 1, 15)) == {"now": True, "days_left": 0, "starts_in": None}
    # Over for this year: it starts again next November.
    assert when(rut, date(2027, 1, 16)) == {"now": False, "days_left": None, "starts_in": 289}
    births = Period("births", (2, 15), (4, 30))
    assert when(births, date(2026, 12, 13)) == {"now": False, "days_left": None, "starts_in": 64}
    assert when(births, date(2026, 2, 14))["starts_in"] == 1


# ── what the cameras saw ────────────────────────────────────────────────────

TODAY = date(2026, 12, 13)


def nights(first: date, last: date) -> list[date]:
    return [first + timedelta(days=i) for i in range((last - first).days + 1)]


def by_kind(year: dict) -> dict:
    return {p["kind"]: p for p in year["periods"]}


def by_month(year: dict) -> dict:
    return {m["month"]: m for m in year["months"]}


def test_the_rut_stands_against_the_same_cameras_other_nights():
    """Puente counted every night from September: one boar a night before the rut
    (1 November), two a night in it."""
    counted = nights(date(2026, 9, 1), date(2026, 12, 12))
    visits = {n: 2 if n >= date(2026, 11, 1) else 1 for n in counted}
    year = species_year("wild_boar", {"Puente": set(counted)}, {"Puente": visits}, {}, TODAY)

    rut = by_kind(year)["rut"]
    assert (rut["from"], rut["to"], rut["now"], rut["days_left"]) == ("11-01", "01-15", True, 33)
    assert rut["seen"] == {"visits": 84, "nights": 42, "cameras": 1, "level": 2.0, "why": None}
    # No photo from February to April: nothing to say about the births, not a quiet spring.
    assert by_kind(year)["births"]["seen"] == {
        "visits": 0, "nights": 0, "cameras": 0, "level": None, "why": "no_photos"}

    months = by_month(year)
    assert (months[9]["visits"], months[9]["nights"]) == (30, 30)
    # September against the other 73 nights (115 visits): 30 seen where 47 are usual.
    assert months[9]["level"] == pytest.approx(0.63, abs=0.01)
    # November against the other 73 (85 visits): 60 seen where 35 are usual.
    assert months[11]["level"] == pytest.approx(1.72, abs=0.01)
    assert months[3] == {"month": 3, "visits": 0, "nights": 0, "cameras": 0, "compared": 0,
                         "level": None, "why": "no_photos"}
    assert year["visits"] == 30 + 31 + 60 + 24


def test_a_camera_put_up_for_the_rut_is_not_a_busy_rut():
    """Puente: one boar a night since September. Comedero went up on a feeder on 1
    November and counts ten a night: it has no night outside the rut to be compared
    with, so the rut is Puente's, at its usual."""
    long = nights(date(2026, 9, 1), date(2026, 12, 12))
    new = nights(date(2026, 11, 1), date(2026, 12, 12))
    year = species_year(
        "wild_boar", {"Puente": set(long), "Comedero": set(new)},
        {"Puente": dict.fromkeys(long, 1), "Comedero": dict.fromkeys(new, 10)}, {}, TODAY)
    rut = by_kind(year)["rut"]["seen"]
    assert rut["level"] == 1.0
    # Everything counted in the period shows, compared or not.
    assert (rut["visits"], rut["nights"], rut["cameras"]) == (42 + 420, 84, 2)


def test_only_a_period_on_the_cameras_is_nothing_to_compare_yet():
    counted = nights(date(2026, 11, 10), date(2026, 12, 12))
    year = species_year("wild_boar", {"Puente": set(counted)},
                        {"Puente": dict.fromkeys(counted, 2)}, {}, TODAY)
    assert by_kind(year)["rut"]["seen"]["why"] == "new"
    assert by_kind(year)["rut"]["seen"]["level"] is None


def test_visits_on_a_night_that_does_not_count_are_left_out():
    """Out of credits for October: the few photos that got through are not October."""
    counted = nights(date(2026, 9, 1), date(2026, 9, 30)) + nights(
        date(2026, 11, 1), date(2026, 12, 12))
    visits = dict.fromkeys(nights(date(2026, 9, 1), date(2026, 12, 12)), 1)
    year = species_year("wild_boar", {"Puente": set(counted)}, {"Puente": visits}, {}, TODAY)
    assert by_month(year)[10]["why"] == "no_photos"
    assert by_month(year)[10]["visits"] == 0
    assert year["visits"] == len(counted)


def test_an_animal_is_read_off_the_cameras_that_have_seen_it():
    """Risco had ibex on two nights; Puente, counted on every one of the same nights,
    never had one, and is no part of the ibex's year."""
    counted = nights(date(2026, 9, 1), date(2026, 12, 12))
    seen = {"Risco": {date(2026, 9, 5): 1, date(2026, 11, 20): 2}}
    year = species_year(
        "ibex", {"Risco": set(counted), "Puente": set(counted)}, seen, {}, TODAY)
    months = by_month(year)
    assert (months[9]["visits"], months[9]["nights"], months[9]["cameras"]) == (1, 30, 1)
    # Three visits in a year: no level, and the months keep their visits to be drawn.
    assert (months[11]["level"], months[11]["why"], months[11]["visits"]) == (
        None, "few_visits", 2)
    rut = by_kind(year)["rut"]["seen"]  # 1 November to 31 December
    assert (rut["visits"], rut["nights"], rut["cameras"]) == (2, 42, 1)
    assert year["visits"] == 3

    # No camera has seen it: nothing is counted for it at all.
    none = species_year("ibex", {"Puente": set(counted)}, {}, {}, TODAY)
    assert none["visits"] == 0
    assert all(m == {"month": m["month"], "visits": 0, "nights": 0, "cameras": 0, "compared": 0,
                     "level": None, "why": "no_photos"} for m in none["months"])


def test_the_young_are_named_under_births_with_their_months():
    counted = nights(date(2026, 3, 1), date(2026, 6, 30))
    young = {date(2026, 4, 2): 1, date(2026, 4, 20): 2, date(2026, 6, 1): 1}
    year = species_year("wild_boar", {"Puente": set(counted)},
                        {"Puente": dict.fromkeys(counted, 1)}, young, TODAY)
    assert by_kind(year)["births"]["young"] == {
        "label": "Sow + piglets", "visits": 4, "months": [4, 6]}
    assert "young" not in by_kind(year)["rut"]
    # A species the photos are not split by class for says nothing about its young.
    roe = species_year("roe_deer", {"Puente": set(counted)}, {}, {}, TODAY)
    assert "young" not in by_kind(roe)["births"]


# ── through the API, on real camera nights ──────────────────────────────────

MADRID = ZoneInfo("Europe/Madrid")
NOW = current_night()


def at(night: date, hour: int) -> datetime:
    day = night if hour >= 6 else night + timedelta(days=1)
    return datetime.combine(day, time(hour), tzinfo=MADRID).astimezone(UTC)


def photo(db, cam: Camera, night: date, hour: int, species: str | None = None, **what) -> None:
    img = Image(camera_id=cam.id, captured_at=at(night, hour), processed_at=at(night, hour),
                is_empty_frame=species is None, reviewed=False)
    db.add(img)
    db.flush()
    if species:
        db.add(Detection(image_id=img.id, species_id=species, group_size=1, **what))


@pytest.fixture
def client(db_session):
    from app.core.db import get_db
    from app.main import app

    app.dependency_overrides[get_db] = lambda: db_session
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@requires_db
def test_the_calendar_reads_the_cameras_and_leaves_a_hidden_species_out(db_session, client):
    """Charca for forty nights: a boar every night, a sow with piglets every fourth,
    a red deer every fifth. Fallow deer are hidden in Settings."""
    estate = Estate(name="Piedras Lisas", timezone="Europe/Madrid")
    db_session.add(estate)
    db_session.add_all([
        Species(id="wild_boar", common_name="Wild Boar", huntable=True, is_priority=True),
        Species(id="red_deer", common_name="Red Deer", huntable=True, is_priority=True),
        Species(id="fallow_deer", common_name="Fallow Deer", huntable=True, hidden=True),
    ])
    db_session.flush()
    member = User(estate_id=estate.id, email="pedro@x.local", password_hash="x", role="member")
    charca = Camera(estate_id=estate.id, name="Charca", active=True,
                    last_report_at=datetime.now(UTC))
    db_session.add_all([member, charca])
    db_session.flush()
    for n in range(1, 41):
        night = NOW - timedelta(days=n)
        photo(db_session, charca, night, 20)
        photo(db_session, charca, night, 21, "wild_boar", sex="male")
        if n % 4 == 0:
            photo(db_session, charca, night, 23, "wild_boar", group_type="sow_with_piglets")
        if n % 5 == 0:
            photo(db_session, charca, night, 2, "red_deer")
        photo(db_session, charca, night, 22, "fallow_deer")
    # In daylight, on two of those days: an animal's year is not only its nights.
    photo(db_session, charca, NOW - timedelta(days=3), 15, "red_deer")
    photo(db_session, charca, NOW - timedelta(days=9), 11, "red_deer")
    db_session.commit()
    recompute_camera_nights(db_session)

    assert client.get("/api/calendar").status_code in (401, 403)
    token = create_access_token(str(member.id), {"role": "member"})
    got = client.get("/api/calendar", headers={"Authorization": f"Bearer {token}"})
    assert got.status_code == 200
    year = got.json()
    assert (year["today"], year["cameras"]) == (NOW.isoformat(), 1)

    # The animals most on the cameras first, then the catalogue's order; never the hidden one.
    assert [s["id"] for s in year["species"]] == [
        "wild_boar", "red_deer", "roe_deer", "mouflon", "ibex"]
    boar, deer, roe = year["species"][:3]
    assert (boar["name"], boar["visits"], deer["visits"], roe["visits"]) == ("Wild boar", 50, 10, 0)
    assert sum(m["nights"] for m in boar["months"]) == 40
    assert [p["kind"] for p in deer["periods"]] == ["rut", "births", "cast", "velvet", "mast"]
    young = by_kind(boar)["births"]["young"]
    assert (young["label"], young["visits"]) == ("Sow + piglets", 10)
    assert set(young["months"]) == {(NOW - timedelta(days=n)).month for n in range(4, 41, 4)}
    assert by_kind(deer)["births"]["young"]["visits"] == 0
