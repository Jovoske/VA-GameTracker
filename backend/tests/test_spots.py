"""A camera's row is a place: a camera carried to another spot starts again there.

What it must not do: judge the new spot on what the camera saw at the old one, lose
the old spot's history, or let the fetch put new photos back on the old spot.
"""
from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app import jobs
from app.core.security import create_access_token
from app.forecasting.exposure import current_night, recompute_camera_nights
from app.ingestion.spypoint import SpypointCamera
from app.ingestion.sync import upsert_camera
from app.models import (
    Camera,
    CameraNight,
    CameraView,
    Detection,
    EnvSnapshot,
    Estate,
    Forecast,
    ForecastOutcome,
    Image,
    NotificationPref,
    Species,
    Stand,
    User,
)

from .conftest import requires_db

MADRID = ZoneInfo("Europe/Madrid")
NOW = current_night()
MOVED = NOW - timedelta(days=3)


def at(day: date, hour: int) -> datetime:
    """`hour` o'clock in Madrid on the calendar day `day`."""
    return datetime.combine(day, time(hour), tzinfo=MADRID).astimezone(UTC)


def photo(db, cam: Camera, day: date, hour: int, species: str | None = "wild_boar") -> Image:
    img = Image(camera_id=cam.id, captured_at=at(day, hour), processed_at=at(day, hour),
                is_empty_frame=species is None, reviewed=False)
    db.add(img)
    db.flush()
    if species:
        db.add(Detection(image_id=img.id, species_id=species, group_size=1))
    return img


@pytest.fixture
def client(db_session):
    from app.core.db import get_db
    from app.main import app

    app.dependency_overrides[get_db] = lambda: db_session
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
def estate(db_session):
    """The waterhole camera, MP14 for a month, that SPYPOINT now calls PL18."""
    db = db_session
    estate = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=39.09, lon=-1.36)
    db.add_all([estate, Species(id="wild_boar", common_name="Wild boar", huntable=True),
                Species(id="ibex", common_name="Ibex", huntable=True)])
    db.flush()
    admin = User(estate_id=estate.id, email="ana@x.local", password_hash="x", role="admin")
    member = User(estate_id=estate.id, email="pedro@x.local", password_hash="x", role="member")
    cam = Camera(
        estate_id=estate.id, name="MP14-waterhole", provider_name="PL18", name_is_custom=True,
        spypoint_id="sp-A", active=True, last_report_at=datetime.now(UTC), battery_pct=80,
        lat=39.1, lon=-1.3, location_is_custom=True, provider_lat=39.2, provider_lon=-1.4,
        photos_listed_to=datetime.now(UTC),
    )
    db.add_all([admin, member, cam])
    db.flush()
    for n in range(4, 30):                      # a month at the waterhole: boar every night
        photo(db, cam, NOW - timedelta(days=n), 22)
    photo(db, cam, MOVED, 3)                    # the last night there, before dawn
    photo(db, cam, MOVED, 11, "ibex")           # hung at the new spot by 11:00
    photo(db, cam, MOVED + timedelta(days=1), 15, "ibex")
    photo(db, cam, MOVED + timedelta(days=2), 21, None)
    db.add(Stand(estate_id=estate.id, camera_id=cam.id, name="Waterhole seat"))
    db.add(CameraView(user_id=admin.id, camera_id=cam.id, seen_at=datetime.now(UTC)))
    for when in (at(MOVED - timedelta(days=5), 22), at(MOVED, 11)):
        db.add(EnvSnapshot(camera_id=cam.id, observed_at=when, source="test"))
    for day in (MOVED - timedelta(days=1), MOVED + timedelta(days=1)):
        fc = Forecast(camera_id=cam.id, target_date=day, species_id="wild_boar", probability=0.6)
        db.add(fc)
        db.flush()
        db.add(ForecastOutcome(forecast_id=fc.id, occurred=True))
    db.commit()
    recompute_camera_nights(db)
    return {"estate": estate, "admin": admin, "member": member, "cam": cam}


def auth(user: User) -> dict:
    return {"Authorization": f"Bearer {create_access_token(str(user.id), {'role': user.role})}"}


def photos_of(db, cam_id) -> int:
    return db.scalar(select(func.count(Image.id)).where(Image.camera_id == cam_id))


@requires_db
def test_a_moved_camera_starts_again_and_the_old_spot_keeps_its_history(
        db_session, client, estate):
    db, cam, admin = db_session, estate["cam"], estate["admin"]
    old_id = cam.id
    got = client.post(f"/api/cameras/{old_id}/moved", headers=auth(admin),
                      json={"moved_on": MOVED.isoformat(), "name": "MP14-waterhole"})
    assert got.status_code == 200, got.text
    said = got.json()
    assert (said["old"], said["camera"]["name"]) == (
        {"id": str(old_id), "name": "MP14-waterhole"}, "PL18")
    db.expire_all()
    old = db.get(Camera, old_id)
    new = db.scalar(select(Camera).where(Camera.spypoint_id == "sp-A"))

    # The old spot: its name, its place on the map and its seat; no camera, out of the plan.
    assert (old.name, old.spypoint_id, old.active, old.battery_pct) == (
        "MP14-waterhole", None, False, None)
    assert old.retired_at is not None and (old.lat, old.lon) == (39.1, -1.3)
    assert db.scalar(select(Stand.camera_id)) == old.id
    # The camera: its own name, where the provider says it is, its fetch where it stood.
    assert (str(new.id), new.name, new.name_is_custom, new.active, new.battery_pct) == (
        said["camera"]["id"], "PL18", False, True, 80)
    assert (new.lat, new.lon, new.location_is_custom) == (39.2, -1.4, False)
    assert new.photos_listed_to is not None and new.retired_at is None

    # The night before the move stays whole at the old spot: 26 nights and the 03:00 boar.
    assert (photos_of(db, old.id), photos_of(db, new.id)) == (27, 3)
    boar_at_new = db.scalar(select(func.count(Detection.id)).join(Image).where(
        Image.camera_id == new.id, Detection.species_id == "wild_boar"))
    assert boar_at_new == 0, "the new spot has none of the waterhole's boar"
    nights = lambda c: [n for (n,) in db.execute(  # noqa: E731
        select(CameraNight.night).where(CameraNight.camera_id == c.id).order_by(CameraNight.night))]
    assert max(nights(old)) == MOVED - timedelta(days=1)
    assert nights(new) == [MOVED + timedelta(days=d) for d in range(3)]

    # What goes with the photos goes; a forecast for the old spot after the move is gone.
    assert db.scalar(select(func.count(EnvSnapshot.id)).where(EnvSnapshot.camera_id == new.id)) == 1
    assert [f.target_date for f in db.scalars(select(Forecast))] == [MOVED - timedelta(days=1)]
    assert db.scalar(select(func.count()).select_from(ForecastOutcome)) == 1
    assert {v.camera_id for v in db.scalars(select(CameraView))} == {old.id, new.id}

    # The next fetch finds the camera's new row, and new photos land there.
    fetched = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-A", name="PL18"))
    assert fetched.id == new.id

    listed = {c["name"]: c for c in client.get("/api/cameras", headers=auth(admin)).json()}
    assert (listed["PL18"]["has_device"], listed["MP14-waterhole"]["has_device"]) == (True, False)
    assert (listed["PL18"]["image_count"], listed["MP14-waterhole"]["image_count"]) == (3, 27)


@requires_db
def test_a_move_that_makes_no_sense_is_refused_in_words(db_session, client, estate):
    db, cam, admin = db_session, estate["cam"], estate["admin"]
    cam.name, cam.name_is_custom = "PL18", False       # nobody had given it a name
    db.commit()
    url, head = f"/api/cameras/{cam.id}/moved", auth(admin)

    def refused(body: dict, user_head: dict = head) -> tuple[int, str]:
        got = client.post(url, headers=user_head, json=body)
        return got.status_code, str(got.json().get("detail"))

    day = MOVED.isoformat()
    assert refused({"moved_on": day, "name": "X"}, auth(estate["member"]))[0] == 403
    code, why = refused({"moved_on": (NOW + timedelta(days=1)).isoformat(), "name": "X"})
    assert (code, why) == (422, "That day has not come yet.")
    code, why = refused({"moved_on": (NOW - timedelta(days=60)).isoformat(), "name": "X"})
    assert code == 409 and "no photos from before that day" in why
    code, why = refused({"moved_on": day, "name": "pl18"})
    assert code == 409 and "Give the old spot another name" in why
    db.add(Camera(estate_id=estate["estate"].id, name="Charca", active=True))
    db.commit()
    code, why = refused({"moved_on": day, "name": "charca"})
    assert (code, why) == (409, "Another camera is already called charca. Pick another name.")
    # While photos are being fetched the rows are left alone.
    with jobs.try_acquire("pipeline", "sync"):
        code, why = refused({"moved_on": day, "name": "Old waterhole"})
    assert code == 409 and "Try again in a few minutes" in why
    assert photos_of(db, cam.id) == 30 and db.get(Camera, cam.id).spypoint_id == "sp-A"

    # A spot with no camera has nothing to move.
    got = client.post(url, headers=head, json={"moved_on": day, "name": "Old waterhole"})
    assert (got.status_code, got.json()["old"]["name"], got.json()["camera"]["name"]) == (
        200, "Old waterhole", "PL18")
    code, why = refused({"moved_on": day, "name": "Older"})
    assert code == 409 and "so there is nothing to move" in why


@requires_db
def test_a_camera_put_where_an_earlier_one_stood_carries_on_its_history(
        db_session, client, estate):
    db, admin, member = db_session, estate["admin"], estate["member"]
    spot_id = estate["cam"].id
    head = auth(admin)
    moved = client.post(f"/api/cameras/{spot_id}/moved", headers=head,
                        json={"moved_on": MOVED.isoformat(), "name": "MP14-waterhole"})
    pl18 = moved.json()["camera"]["id"]

    # Another camera goes up at the waterhole and SPYPOINT lists it as MP14.
    mp14 = upsert_camera(db, estate["estate"].id,
                         SpypointCamera(spypoint_id="sp-B", name="MP14", battery_pct=55))
    db.flush()
    photo(db, mp14, MOVED + timedelta(days=1), 22)
    photo(db, mp14, MOVED + timedelta(days=2), 23)
    db.add(EnvSnapshot(camera_id=mp14.id, observed_at=at(MOVED + timedelta(days=1), 22),
                       source="test"))
    db.add(CameraView(user_id=member.id, camera_id=mp14.id, seen_at=datetime.now(UTC)))
    db.add(NotificationPref(user_id=member.id, muted_camera_ids=[str(mp14.id), pl18]))
    db.commit()
    mp14_id = mp14.id

    assert client.post(f"/api/cameras/{mp14_id}/replaces", headers=head,
                       json={"spot_id": str(mp14_id)}).status_code == 409
    busy = client.post(f"/api/cameras/{mp14_id}/replaces", headers=head, json={"spot_id": pl18})
    assert busy.status_code == 409 and "Only a spot with no camera" in busy.json()["detail"]
    assert client.post(f"/api/cameras/{mp14_id}/replaces", headers=auth(member),
                       json={"spot_id": str(spot_id)}).status_code == 403

    got = client.post(f"/api/cameras/{mp14_id}/replaces", headers=head,
                      json={"spot_id": str(spot_id)})
    assert got.status_code == 200, got.text
    assert got.json() == {"id": str(spot_id), "name": "MP14-waterhole"}
    db.expire_all()
    spot = db.get(Camera, spot_id)
    assert db.get(Camera, mp14_id) is None, "one row a place"
    assert (spot.name, spot.provider_name, spot.name_is_custom, spot.spypoint_id) == (
        "MP14-waterhole", "MP14", True, "sp-B")
    assert (spot.active, spot.retired_at, spot.battery_pct) == (True, None, 55)
    assert (spot.lat, spot.lon) == (39.1, -1.3), "the place stays where it was put on the map"
    assert photos_of(db, spot.id) == 29
    last = db.scalar(select(func.max(CameraNight.night)).where(CameraNight.camera_id == spot.id))
    assert last == MOVED + timedelta(days=2), "its nights run on with the new camera"
    readings = select(func.count(EnvSnapshot.id)).where(EnvSnapshot.camera_id == spot.id)
    assert db.scalar(readings) == 2
    assert {v.user_id for v in db.scalars(
        select(CameraView).where(CameraView.camera_id == spot.id))} == {admin.id, member.id}
    assert db.get(NotificationPref, member.id).muted_camera_ids == [pl18]
    again = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-B", name="MP14"))
    assert again.id == spot.id and again.name == "MP14-waterhole"


@requires_db
def test_a_move_can_name_the_camera_that_now_hangs_at_the_old_spot(db_session, client, estate):
    """MP14 became PL18 somewhere else and another camera, MP14, hangs at the
    waterhole: one answer, and the waterhole's history runs on under the new camera."""
    db, cam, admin = db_session, estate["cam"], estate["admin"]
    cam.name, cam.name_is_custom = "PL18", False       # nobody had given it a name
    mp14 = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-B", name="MP14"))
    db.flush()
    early = photo(db, mp14, MOVED - timedelta(days=2), 22)
    photo(db, mp14, MOVED + timedelta(days=1), 22)
    db.commit()
    spot_id, mp14_id, head = cam.id, mp14.id, auth(admin)
    body = {"moved_on": MOVED.isoformat(), "replaced_by": str(mp14_id)}

    # A camera with photos from before the swap stood beside this one then, or
    # somewhere else: the app asks which, and nothing is changed until it is told.
    got = client.post(f"/api/cameras/{spot_id}/moved", headers=head, json=body)
    assert (got.status_code, got.json()) == (409, {
        "code": "stood_together",
        "detail": "MP14 has photos from when PL18 still had its own camera."})
    assert db.get(Camera, spot_id).spypoint_id == "sp-A"
    db.delete(early)
    db.commit()
    assert client.post(f"/api/cameras/{spot_id}/moved", headers=head,
                       json={"moved_on": MOVED.isoformat()}).status_code == 422
    assert client.post(f"/api/cameras/{spot_id}/moved", headers=head, json={
        "moved_on": MOVED.isoformat(), "replaced_by": str(spot_id)}).status_code == 409

    got = client.post(f"/api/cameras/{spot_id}/moved", headers=head, json=body)
    assert got.status_code == 200, got.text
    assert (got.json()["old"]["name"], got.json()["camera"]["name"]) == ("MP14", "PL18")
    db.expire_all()
    spot = db.get(Camera, spot_id)
    pl18 = db.scalar(select(Camera).where(Camera.spypoint_id == "sp-A"))
    assert db.get(Camera, mp14_id) is None
    assert (spot.name, spot.name_is_custom, spot.spypoint_id, spot.active, spot.retired_at) == (
        "MP14", False, "sp-B", True, None)
    assert (pl18.name, photos_of(db, pl18.id), photos_of(db, spot.id)) == ("PL18", 3, 28)
    assert sorted(c.name for c in db.scalars(select(Camera))) == ["MP14", "PL18"]

    # Later, a camera with photos older than the spot's last can't take a spot over.
    client.post(f"/api/cameras/{pl18.id}/moved", headers=head,
                json={"moved_on": (MOVED + timedelta(days=2)).isoformat(), "name": "Ridge"})
    ridge = db.scalar(select(Camera).where(Camera.name == "Ridge"))
    got = client.post(f"/api/cameras/{spot_id}/replaces", headers=head,
                      json={"spot_id": str(ridge.id)})
    assert (got.status_code, got.json()["code"]) == (409, "stood_together")
    assert photos_of(db, ridge.id) == 2 and db.get(Camera, spot_id).spypoint_id == "sp-B"


@requires_db
def test_a_camera_renamed_in_the_app_keeps_that_name_at_the_new_spot(db_session, client, estate):
    """Renamed PL18 in the app while SPYPOINT still says MP14: the card that moved is
    PL18 and stays PL18. It is not handed back the name it had at the old spot."""
    db, cam, admin = db_session, estate["cam"], estate["admin"]
    cam.name, cam.provider_name, cam.name_is_custom = "PL18", "MP14", True
    other = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-B", name="Waterhole"))
    db.commit()
    spot_id, head = cam.id, auth(admin)
    got = client.post(f"/api/cameras/{spot_id}/moved", headers=head,
                      json={"moved_on": MOVED.isoformat(), "replaced_by": str(other.id)})
    assert got.status_code == 200, got.text
    assert (got.json()["old"]["name"], got.json()["camera"]["name"]) == ("Waterhole", "PL18")
    db.expire_all()
    spot = db.get(Camera, spot_id)
    pl18 = db.scalar(select(Camera).where(Camera.spypoint_id == "sp-A"))
    assert (spot.name, spot.name_is_custom, spot.spypoint_id) == ("Waterhole", False, "sp-B")
    assert (pl18.name, pl18.provider_name, pl18.name_is_custom) == ("PL18", "MP14", True)
    assert (photos_of(db, spot.id), photos_of(db, pl18.id)) == (27, 3)
    # The fetch still knows it as MP14 and leaves the name alone.
    fetched = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-A", name="MP14"))
    assert (fetched.id, fetched.name) == (pl18.id, "PL18")

    # With no camera at the old spot it is the same: the camera keeps its name.
    got = client.post(f"/api/cameras/{pl18.id}/moved", headers=head, json={
        "moved_on": (MOVED + timedelta(days=2)).isoformat(), "name": "Ridge"})
    assert got.status_code == 200, got.text
    assert (got.json()["old"]["name"], got.json()["camera"]["name"]) == ("Ridge", "PL18")


@requires_db
def test_two_cameras_that_stood_at_one_spot_become_one_place(db_session, client, estate):
    """Two cameras on the waterhole for a while; the first is taken elsewhere and the
    second is to be the waterhole's camera. Its photos overlap the first one's, and
    that is no reason to refuse: asked, the admin says both stood there (14 December)."""
    db, cam, admin = db_session, estate["cam"], estate["admin"]
    second = upsert_camera(
        db, estate["estate"].id, SpypointCamera(spypoint_id="sp-B", name="MP Waterhole"))
    db.flush()
    for n in (8, 6, 5):                          # beside the first: the same boar, a minute on
        img = photo(db, second, NOW - timedelta(days=n), 22)
        img.captured_at += timedelta(minutes=1)
    photo(db, second, MOVED + timedelta(days=1), 22)
    for day in (MOVED - timedelta(days=1), MOVED + timedelta(days=1)):
        db.add(Forecast(camera_id=second.id, target_date=day, species_id="wild_boar",
                        probability=0.4))
    db.commit()
    spot_id, second_id, head = cam.id, second.id, auth(admin)
    moved = client.post(f"/api/cameras/{spot_id}/moved", headers=head,
                        json={"moved_on": MOVED.isoformat(), "name": "MP14 Waterhole"})
    assert moved.status_code == 200, moved.text

    url = f"/api/cameras/{second_id}/replaces"
    asked = client.post(url, headers=head, json={"spot_id": str(spot_id)})
    assert (asked.status_code, asked.json()) == (409, {
        "code": "stood_together",
        "detail": "MP Waterhole has photos from when MP14 Waterhole still had its own camera."})
    assert photos_of(db, second_id) == 4, "nothing joined until it is said"

    got = client.post(url, headers=head, json={"spot_id": str(spot_id), "together": True})
    assert got.status_code == 200, got.text
    assert got.json() == {"id": str(spot_id), "name": "MP14 Waterhole"}
    db.expire_all()
    spot = db.get(Camera, spot_id)
    assert db.get(Camera, second_id) is None
    assert (spot.spypoint_id, spot.active, spot.retired_at) == ("sp-B", True, None)
    assert photos_of(db, spot.id) == 27 + 4
    # The nights both stood there are one night each, and one forecast a night.
    nights = db.scalar(select(func.count()).select_from(CameraNight).where(
        CameraNight.camera_id == spot.id, CameraNight.night == NOW - timedelta(days=6)))
    assert nights == 1
    by_night = [f.target_date for f in db.scalars(
        select(Forecast).where(Forecast.camera_id == spot.id).order_by(Forecast.target_date))]
    assert by_night == [MOVED - timedelta(days=1), MOVED + timedelta(days=1)]
