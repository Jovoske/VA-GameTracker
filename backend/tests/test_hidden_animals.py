"""Photos held back as hidden animals: an admin can see them and put them right.

A species hidden in Settings is out of the app altogether, and so is a photo whose
only animals are hidden ones. The species model is sometimes wrong, though: three
mouflon at a feeder read as sheep, with sheep hidden, were in no list, no count and
on no camera's card, and nothing said so. Nobody could see the photo, so nobody
could say what it was. Now an admin has those photos apart (`/photos?hidden=true`,
"Hidden animals"), each under the name it was given, and naming it right brings it
back everywhere. A camera's card says what it sent that it does not show.
"""
from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from app.core.security import create_access_token, hash_password
from app.models import Camera, Detection, Estate, Image, Species, User

from .conftest import requires_db

DAY = datetime(2026, 12, 14, 7, 38, tzinfo=UTC)


@pytest.fixture
def client(db_session):
    from app.core.db import get_db
    from app.main import app

    app.dependency_overrides[get_db] = lambda: db_session
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
def cam(db_session):
    estate = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=39.09, lon=-1.36)
    db_session.add(estate)
    db_session.flush()
    c = Camera(estate_id=estate.id, name="PL18", active=True)
    db_session.add(c)
    db_session.add_all([
        Species(id="wild_boar", common_name="Wild boar", is_priority=True),
        Species(id="mouflon", common_name="Mouflon", is_priority=True),
        Species(id="sheep", common_name="Sheep", hidden=True),
        Species(id="dog", common_name="Dog", hidden=True),
    ])
    db_session.commit()
    return c


def _user(db, cam, role):
    u = User(estate_id=cam.estate_id, email=f"{role}@estate.local",
             password_hash=hash_password("x" * 12), role=role)
    db.add(u)
    db.commit()
    return u, {"Authorization": f"Bearer {create_access_token(str(u.id))}"}


@pytest.fixture
def admin(db_session, cam):
    return _user(db_session, cam, "admin")


@pytest.fixture
def member(db_session, cam):
    return _user(db_session, cam, "member")


def _seen(db, cam, at, path, *species, **kw):
    """A photo the AI checked and kept, with a sighting of each of `species`."""
    img = Image(camera_id=cam.id, captured_at=at, original_path=path, is_empty_frame=False,
                processed_at=at, animal_conf=0.9, person_conf=0.0, vehicle_conf=0.0, **kw)
    db.add(img)
    db.flush()
    for i, key in enumerate(species):
        db.add(Detection(image_id=img.id, species_id=key, species_conf=0.9 - i / 10))
    db.commit()
    return img


def _ids(items) -> list[str]:
    return [i["image_id"] for i in items]


def _card(client, cam, headers) -> dict:
    return next(c for c in client.get("/api/cameras", headers=headers).json()
                if c["id"] == str(cam.id))


@requires_db
def test_a_photo_named_as_a_hidden_animal_is_listed_apart_for_an_admin_only(
    client, db_session, cam, admin, member,
):
    boar = _seen(db_session, cam, DAY - timedelta(hours=7), "boar.jpg", "wild_boar")
    rams = _seen(db_session, cam, DAY, "rams.jpg", "sheep")
    more = _seen(db_session, cam, DAY + timedelta(minutes=30), "rams2.jpg", "sheep")

    # As before: in nobody's feed, and not on the camera's card, empties shown or not.
    for who in (member, admin):
        assert _ids(client.get("/api/photos", headers=who[1]).json()["items"]) == [str(boar.id)]
        strip = client.get(f"/api/cameras/{cam.id}/images?include_empty=true",
                           headers=who[1]).json()
        assert [i["id"] for i in strip] == [str(boar.id)]

    # The admin is told there are some, and sees them under the name they were given.
    assert client.get("/api/photos/filters", headers=member[1]).json()["hidden"] is None
    assert client.get("/api/photos/filters", headers=admin[1]).json()["hidden"] == 2
    assert client.get("/api/photos?hidden=true", headers=member[1]).status_code == 403
    page = client.get("/api/photos?hidden=true", headers=admin[1]).json()
    assert _ids(page["items"]) == [str(more.id), str(rams.id)]
    assert [(i["label"], i["species_id"]) for i in page["items"]] == [("Sheep", "sheep")] * 2
    assert page["next_before"] is None
    # The camera chips narrow it, as they do the feed.
    other = Camera(estate_id=cam.estate_id, name="Solana", active=True)
    db_session.add(other)
    db_session.commit()
    assert client.get(f"/api/photos?hidden=true&cameras={other.id}",
                      headers=admin[1]).json()["items"] == []
    assert _ids(client.get(f"/api/photos?hidden=true&cameras={cam.id}",
                           headers=admin[1]).json()["items"]) == [str(more.id), str(rams.id)]


@requires_db
def test_naming_it_right_brings_it_back_everywhere(client, db_session, cam, admin, member):
    rams = _seen(db_session, cam, DAY, "rams.jpg", "sheep")

    fixed = client.post(f"/api/images/{rams.id}/species", headers=admin[1],
                        json={"species_id": "mouflon"})
    assert fixed.status_code == 200
    assert (fixed.json()["label"], fixed.json()["hidden"]) == ("Mouflon", False)

    assert client.get("/api/photos?hidden=true", headers=admin[1]).json()["items"] == []
    assert client.get("/api/photos/filters", headers=admin[1]).json()["hidden"] == 0
    feed = client.get("/api/photos", headers=member[1]).json()["items"]
    assert [(i["image_id"], i["label"]) for i in feed] == [(str(rams.id), "Mouflon")]
    strip = client.get(f"/api/cameras/{cam.id}/images", headers=member[1]).json()
    assert [(i["id"], i["label"]) for i in strip] == [(str(rams.id), "Mouflon")]
    assert _card(client, cam, admin[1])["not_shown"] == {"hidden": [], "no_file": 0}


@requires_db
def test_only_photos_of_nothing_but_hidden_animals_are_held_back(
    client, db_session, cam, admin,
):
    # A boar with a dog beside it shows as a boar; it is not one of the hidden ones.
    mixed = _seen(db_session, cam, DAY, "mixed.jpg", "wild_boar", "dog")
    # Marked "nothing in it": one of the camera's empties, as any photo so marked.
    emptied = _seen(db_session, cam, DAY + timedelta(minutes=1), "emptied.jpg", "sheep")
    emptied.is_empty_frame, emptied.reviewed = True, True
    # A dog on a walk: with the people and vehicles.
    walk = _seen(db_session, cam, DAY + timedelta(minutes=2), "walk.jpg", "dog")
    walk.person_conf = 0.8
    # Hidden with its camera retired: with that camera's other photos, out of Photos.
    gone = Camera(estate_id=cam.estate_id, name="Old spot", active=False,
                  retired_at=DAY - timedelta(days=3))
    db_session.add(gone)
    db_session.commit()
    _seen(db_session, gone, DAY, "old.jpg", "sheep")
    dog = _seen(db_session, cam, DAY + timedelta(minutes=3), "dog.jpg", "dog")

    page = client.get("/api/photos?hidden=true", headers=admin[1]).json()
    assert [(i["image_id"], i["label"]) for i in page["items"]] == [(str(dog.id), "Dog")]
    chips = client.get("/api/photos/filters", headers=admin[1]).json()
    assert (chips["hidden"], chips["people"]) == (1, 1)
    assert _ids(client.get("/api/photos", headers=admin[1]).json()["items"]) == [str(mixed.id)]


@requires_db
def test_a_cameras_card_says_what_it_sent_that_it_does_not_show(
    client, db_session, cam, admin, member,
):
    now = datetime.now(UTC)
    _seen(db_session, cam, now - timedelta(hours=9), "rams.jpg", "sheep")
    _seen(db_session, cam, now - timedelta(hours=9, minutes=-5), "rams2.jpg", "sheep")
    _seen(db_session, cam, now - timedelta(hours=3), "dog.jpg", "dog")
    _seen(db_session, cam, now - timedelta(hours=2), "boar.jpg", "wild_boar")
    # A photo whose file has not come: counted while a fetch still asks for it.
    db_session.add_all([
        Image(camera_id=cam.id, captured_at=now - timedelta(hours=1), spypoint_photo_id="late",
              cdn_url="https://cdn/late.jpg", download_attempts=2),
        Image(camera_id=cam.id, captured_at=now - timedelta(days=200), spypoint_photo_id="lost",
              download_attempts=5),
    ])
    quiet = Camera(estate_id=cam.estate_id, name="Solana", active=True)
    db_session.add(quiet)
    db_session.commit()

    card = _card(client, cam, admin[1])
    assert card["not_shown"] == {
        "hidden": [{"species_id": "sheep", "name": "Sheep", "count": 2},
                   {"species_id": "dog", "name": "Dog", "count": 1}],
        "no_file": 1,
    }
    assert card["animal_count"] == 1
    assert _card(client, quiet, admin[1])["not_shown"] == {"hidden": [], "no_file": 0}
    # Nobody else is told: what is hidden, and from whom, is the admin's to know.
    assert _card(client, cam, member[1])["not_shown"] is None


@requires_db
def test_showing_the_animal_again_empties_the_list(client, db_session, cam, admin):
    rams = _seen(db_session, cam, DAY, "rams.jpg", "sheep")
    assert client.get("/api/photos/filters", headers=admin[1]).json()["hidden"] == 1

    assert client.patch("/api/species/sheep", headers=admin[1],
                        json={"hidden": False}).status_code == 200
    assert client.get("/api/photos?hidden=true", headers=admin[1]).json()["items"] == []
    assert _ids(client.get("/api/photos", headers=admin[1]).json()["items"]) == [str(rams.id)]
