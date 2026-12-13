"""Activity week by week (Tonight's chart): each camera against its own other weeks.

What the level must not do: read a new camera as a busy week, read a camera that was
out of credits as a quiet one, or call a ratio of three visits a finding.
"""
from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from app.forecasting import model
from app.forecasting.exposure import current_night, recompute_camera_nights
from app.forecasting.model import forecast_tonight
from app.forecasting.weeks import WEEK_NIGHTS, WEEKS, weekly_activity
from app.models import Camera, Detection, Estate, Image, Species

from .conftest import requires_db

TONIGHT = date(2026, 12, 13)


def ago(n: int) -> date:
    return TONIGHT - timedelta(days=n)


def cam(name: str) -> SimpleNamespace:
    return SimpleNamespace(id=name, name=name)


def evidence(per_week: list[int | None], *, a_night: int | None = None) -> dict:
    """One camera's evidence. `per_week` is newest first: the visits a night that
    week, on every one of its seven nights, or None for a week it counted no night."""
    watched, nights = set(), {}
    for week, rate in enumerate(per_week):
        if rate is None:
            continue
        for d in range(WEEK_NIGHTS):
            night = ago(week * WEEK_NIGHTS + d + 1)
            watched.add(night)
            if rate:
                nights[night] = rate
    return {"watched": watched, "species": {"wild_boar": {"nights": nights}}}


def weekly(cams: list, ev: dict, tonight: date = TONIGHT) -> dict | None:
    """weekly_activity on evidence written a camera at a time: the days that count,
    and the visits of every species together per day."""
    by_day: dict = {}
    for c, e in ev.items():
        days = by_day.setdefault(c, {})
        for sp in e["species"].values():
            for night, n in sp["nights"].items():
                days[night] = days.get(night, 0) + n
    return weekly_activity(cams, {c: e["watched"] for c, e in ev.items()}, by_day, tonight)


def levels(out: dict) -> list[float | None]:
    """Newest first, as the tests write their weeks."""
    return [w["level"] for w in out["weeks"]][::-1]


def test_a_steady_estate_is_a_usual_week():
    cams = [cam("Puente"), cam("Charca")]
    ev = {"Puente": evidence([2] * WEEKS), "Charca": evidence([5] * WEEKS)}
    out = weekly(cams, ev)
    assert levels(out) == [1.0] * WEEKS
    assert out["this"] == {
        "why": None, "pct": 0, "tone": "same", "quieter": 0, "busier": 0, "of": WEEKS - 1,
    }
    assert out["weeks"][-1] == {
        "from": ago(7).isoformat(), "to": ago(1).isoformat(), "visits": 49, "nights": 14,
        "cameras": 2, "compared": 2, "level": 1.0, "why": None}
    assert out["weeks"][0]["from"] == ago(WEEKS * WEEK_NIGHTS).isoformat()


def test_a_busier_week_is_said_against_the_cameras_own_other_weeks():
    """Three a night where it is usually two: half as many again, and busier than
    every one of the seven weeks before it."""
    out = weekly([cam("Puente")], {"Puente": evidence([3] + [2] * 7)})
    assert levels(out)[0] == 1.5
    assert out["this"] == {
        "why": None, "pct": 50, "tone": "more", "quieter": 7, "busier": 0, "of": 7,
    }


def test_a_camera_put_up_this_week_does_not_make_the_week_busy():
    """The feeder camera went up this week and counts ten visits a night. The
    old camera had a usual week. Added up, the week is six times any other; against
    each camera's own usual it is a usual week, and the new one is named."""
    feeder = evidence([10] + [None] * 7)
    out = weekly(
        [cam("Puente"), cam("Feeder")],
        {"Puente": evidence([2] * WEEKS), "Feeder": feeder})
    now = out["weeks"][-1]
    assert (now["visits"], now["cameras"], now["compared"]) == (84, 2, 1)
    assert now["level"] == 1.0
    assert out["this"]["tone"] == "same"
    assert out["too_new"] == ["Feeder"]


def test_a_camera_out_of_credits_is_left_out_not_counted_as_quiet():
    """Charca counted no night this week (out of credits). Its five a night are not
    missing visits: the week is judged on Puente alone, which had a usual week."""
    out = weekly(
        [cam("Puente"), cam("Charca")],
        {"Puente": evidence([2] * WEEKS), "Charca": evidence([None] + [5] * 7)})
    now = out["weeks"][-1]
    assert (now["visits"], now["nights"], now["cameras"]) == (14, 7, 1)
    assert now["level"] == 1.0
    assert out["too_new"] == []


def test_only_the_nights_a_camera_counted_are_its_week():
    """Three counted nights of the seven, at its usual two a night: a usual week on
    three nights, not three sevenths of one. With a second camera there are enough
    nights to say so."""
    part = evidence([2] * WEEKS)
    for d in range(1, 5):  # the four newest nights sent nothing
        part["watched"].discard(ago(d))
        part["species"]["wild_boar"]["nights"].pop(ago(d), None)
    out = weekly(
        [cam("Puente"), cam("Charca")],
        {"Puente": part, "Charca": evidence([5] * WEEKS)})
    now = out["weeks"][-1]
    assert (now["visits"], now["nights"]) == (3 * 2 + 7 * 5, 10)
    assert now["level"] == 1.0


def test_visits_on_a_night_that_does_not_count_are_not_counted():
    ev = evidence([2] * WEEKS)
    ev["watched"].discard(ago(1))  # out of credits last night, two throttled photos
    out = weekly([cam("Puente")], {"Puente": ev})
    assert (out["weeks"][-1]["visits"], out["weeks"][-1]["nights"]) == (12, 6)
    assert out["weeks"][-1]["level"] == 1.0


def test_too_few_nights_or_visits_is_no_level():
    # Three counted nights this week across the estate: no level.
    few = evidence([2] * WEEKS)
    for d in range(1, 5):
        few["watched"].discard(ago(d))
    out = weekly([cam("Puente")], {"Puente": few})
    assert (out["weeks"][-1]["level"], out["weeks"][-1]["why"]) == (None, "few_nights")
    assert out["this"] == {"why": "few_nights"}

    # A camera that sees a visit a week: three this week is not "three times as many".
    rare = evidence([0] * WEEKS)
    for week in range(WEEKS):
        rare["species"]["wild_boar"]["nights"][ago(week * WEEK_NIGHTS + 1)] = 3 if week == 0 else 1
    out = weekly([cam("Puente")], {"Puente": rare})
    assert (out["weeks"][-1]["level"], out["weeks"][-1]["why"]) == (None, "few_visits")


def test_only_the_cameras_that_have_seen_the_animal_are_counted():
    """The plan narrowed to ibex. Risco had one in October and three these last two
    weeks; Puente and Charca, counted every night, never had one. Their nights are
    not ibex nights: they would bury the one camera that says something."""
    def never() -> dict:
        return {**evidence([0] * WEEKS), "species": {"ibex": {"nights": {}}}}

    risco = evidence([0] * WEEKS)
    risco["species"] = {"ibex": {"nights": {ago(2): 2, ago(9): 1, ago(50): 1}}}
    out = weekly(
        [cam("Risco"), cam("Puente"), cam("Charca")],
        {"Risco": risco, "Puente": never(), "Charca": never()})
    now = out["weeks"][-1]
    assert (now["visits"], now["nights"], now["cameras"]) == (2, 7, 1)
    # Four visits in eight weeks is nothing to call a level off; the visits and the
    # counted nights of every week are there, for the chart to draw as they are.
    assert (now["level"], now["why"]) == (None, "few_visits")
    assert [w["visits"] for w in out["weeks"]][::-1] == [2, 1, 0, 0, 0, 0, 0, 1]
    assert all((w["nights"], w["cameras"]) == (7, 1) for w in out["weeks"])
    assert out["too_new"] == []

    # One long before these weeks is enough to be a camera that has seen it: its
    # eight weeks with none are ibex's eight weeks.
    once = evidence([0] * WEEKS)
    once["species"] = {"ibex": {"nights": {ago(200): 1}}}
    out = weekly([cam("Risco"), cam("Puente")],
                          {"Risco": once, "Puente": never()})
    assert [(w["visits"], w["nights"], w["cameras"]) for w in out["weeks"]] == [(0, 7, 1)] * WEEKS

    # No camera has ever had one: nothing to draw.
    assert weekly([cam("Puente")], {"Puente": never()}) is None


def test_every_camera_new_is_said_and_no_camera_at_all_is_nothing():
    out = weekly([cam("Puente")], {"Puente": evidence([4] + [None] * 7)})
    assert out["this"] == {"why": "new"}
    assert out["too_new"] == ["Puente"]
    assert out["weeks"][0]["why"] == "no_photos"

    nothing = {"watched": set(), "species": {}}
    assert weekly([cam("Puente")], {"Puente": nothing}) is None


def test_the_rank_counts_only_weeks_that_have_a_level():
    """Quieter than the two weeks before, busier than the four before those; the
    oldest week had no camera, so it is not one of the weeks it is ranked among."""
    out = weekly(
        [cam("Puente")], {"Puente": evidence([3, 5, 5, 2, 2, 2, 2, None])})
    assert out["this"]["quieter"] == 4 and out["this"]["busier"] == 2
    assert out["this"]["of"] == 6
    assert out["weeks"][0]["why"] == "no_photos"


# ── through the plan, on real camera nights ─────────────────────────────────

MADRID = ZoneInfo("Europe/Madrid")
NOW = current_night()


def at(night: date, hour: int) -> datetime:
    day = night if hour >= 6 else night + timedelta(days=1)
    return datetime.combine(day, time(hour), tzinfo=MADRID).astimezone(UTC)


def frame(db, camera: Camera, night: date, *, boar: int = 0) -> None:
    """An empty frame at 20:00, and `boar` visits an hour and a half apart."""
    db.add(Image(camera_id=camera.id, captured_at=at(night, 20), is_empty_frame=True,
                 processed_at=at(night, 20), reviewed=False))
    for k in range(boar):
        when = at(night, 21) + timedelta(minutes=90 * k)
        img = Image(camera_id=camera.id, captured_at=when, is_empty_frame=False,
                    processed_at=when, reviewed=False)
        db.add(img)
        db.flush()
        db.add(Detection(image_id=img.id, species_id="wild_boar", group_size=1))


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setattr(model, "_tonight_conditions", lambda now: {"moon_phase": "New Moon"})


@requires_db
def test_the_plan_carries_the_weeks_and_a_silent_week_is_not_a_quiet_one(db_session):
    """Puente: two boar a night for eight weeks, three a night this week. Charca: one
    a night, then nothing at all for the last three weeks (no photos: not counted)."""
    estate = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=39.09, lon=-1.36)
    db_session.add_all([
        estate, Species(id="wild_boar", common_name="Wild Boar", huntable=True, is_priority=True)])
    db_session.flush()
    puente = Camera(estate_id=estate.id, name="Puente", active=True,
                    last_report_at=datetime.now(UTC))
    charca = Camera(estate_id=estate.id, name="Charca", active=True,
                    last_report_at=datetime.now(UTC))
    db_session.add_all([puente, charca])
    db_session.flush()
    for n in range(1, WEEKS * WEEK_NIGHTS + 1):
        frame(db_session, puente, NOW - timedelta(days=n), boar=3 if n <= 7 else 2)
        if n > 21:
            frame(db_session, charca, NOW - timedelta(days=n), boar=1)
    db_session.commit()
    recompute_camera_nights(db_session)

    out = forecast_tonight(db_session)["activity"]
    now = out["weeks"][-1]
    assert (now["visits"], now["nights"], now["cameras"]) == (21, 7, 1)
    assert now["level"] == 1.5
    assert out["this"] == {
        "why": None, "pct": 50, "tone": "more", "quieter": 7, "busier": 0, "of": 7,
    }
    # Five weeks back both cameras counted every night, at their usual: a usual week.
    back = out["weeks"][-5]
    assert (back["visits"], back["nights"], back["cameras"]) == (21, 14, 2)
    assert back["level"] == pytest.approx(0.96, abs=0.02)


@requires_db
def test_the_weeks_count_the_day_as_well_as_the_night(db_session):
    """Ibex are out in daylight. Risco had one at 14:50 on three days of this week
    and one at 09:00 three weeks ago, and never one after dark: the plan, which reads
    the nights, has nothing on ibex; the week's activity has all four."""
    estate = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=39.09, lon=-1.36)
    db_session.add_all([
        estate, Species(id="ibex", common_name="Ibex", huntable=True, is_priority=True)])
    db_session.flush()
    risco = Camera(estate_id=estate.id, name="Risco", active=True,
                   last_report_at=datetime.now(UTC))
    db_session.add(risco)
    db_session.flush()

    def ibex(night: date, when: datetime) -> None:
        img = Image(camera_id=risco.id, captured_at=when, is_empty_frame=False,
                    processed_at=when, reviewed=False)
        db_session.add(img)
        db_session.flush()
        db_session.add(Detection(image_id=img.id, species_id="ibex", group_size=1))

    for n in range(1, WEEKS * WEEK_NIGHTS + 1):
        frame(db_session, risco, NOW - timedelta(days=n))
    for n in (2, 4, 6):
        day = NOW - timedelta(days=n)
        ibex(day, datetime.combine(day, time(14, 50), tzinfo=MADRID).astimezone(UTC))
    day = NOW - timedelta(days=23)
    ibex(day, datetime.combine(day, time(9), tzinfo=MADRID).astimezone(UTC))
    db_session.commit()
    recompute_camera_nights(db_session)

    plan = forecast_tonight(db_session, species_ids=["ibex"])
    assert plan["verdict"] == "NO_DATA"  # no ibex on any night: nothing to sit for
    weeks = plan["activity"]["weeks"]
    assert [w["visits"] for w in weeks] == [0, 0, 0, 0, 1, 0, 0, 3]
    assert all((w["nights"], w["cameras"]) == (7, 1) for w in weeks)
