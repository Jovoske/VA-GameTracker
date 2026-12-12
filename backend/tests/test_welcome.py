"""The welcome a first sign-in gives (app: components/Welcome.tsx).

The server keeps one fact for it: whether this person has had it (users.welcomed_at).
Everyone starts without, whoever added them: the seed's admin, a person an admin
added, a request an admin approved. The app shows the welcome while it is false and
says when it is done; anyone signed in may say so about themselves, nobody about
anyone else.
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient

from app.api import throttle as throttle_mod
from app.core.security import create_access_token, hash_password
from app.models import AccessRequest, Estate, User

from .conftest import requires_db

PASSWORD = "a-long-enough-password"
ME = "/api/auth/me"


@pytest.fixture(autouse=True)
def _fresh_throttle():
    throttle_mod.throttle.reset()
    yield
    throttle_mod.throttle.reset()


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
    e = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=39.09, lon=-1.36)
    db_session.add(e)
    db_session.commit()
    return e


_HASH: list[str] = []


def _user(db, estate, role="member", **more) -> User:
    if not _HASH:
        _HASH.append(hash_password(PASSWORD))
    u = User(estate_id=estate.id, email=f"{role}-{uuid.uuid4().hex[:6]}@estate.local",
             password_hash=_HASH[0], role=role, **more)
    db.add(u)
    db.commit()
    return u


def _h(user) -> dict:
    return {"Authorization": f"Bearer {create_access_token(str(user.id))}"}


@requires_db
@pytest.mark.parametrize("role", ["admin", "member", "viewer"])
def test_a_new_person_has_not_been_welcomed_until_they_say_so(client, db_session, estate, role):
    u = _user(db_session, estate, role)
    assert client.get(ME, headers=_h(u)).json()["welcomed"] is False

    before = datetime.now(UTC)
    r = client.patch(ME, headers=_h(u), json={"welcomed": True})
    assert r.status_code == 200 and r.json()["welcomed"] is True
    assert client.get(ME, headers=_h(u)).json()["welcomed"] is True
    db_session.refresh(u)
    first = u.welcomed_at
    assert first is not None and first >= before

    # Said again (a second phone finishing later): the first time is kept.
    assert client.patch(ME, headers=_h(u), json={"welcomed": True}).json()["welcomed"] is True
    db_session.refresh(u)
    assert u.welcomed_at == first
    # A change of language says nothing about the welcome, and the other way round.
    r = client.patch(ME, headers=_h(u), json={"language": "fi"})
    assert (r.json()["language"], r.json()["welcomed"]) == ("fi", True)
    assert client.patch(ME, headers=_h(u), json={}).json()["welcomed"] is True

    # Asked for again.
    r = client.patch(ME, headers=_h(u), json={"welcomed": False})
    assert r.status_code == 200 and r.json() == {
        "id": str(u.id), "email": u.email, "role": role, "language": "fi", "welcomed": False}
    db_session.refresh(u)
    assert u.welcomed_at is None


@requires_db
def test_the_language_and_the_welcome_are_saved_together(client, db_session, estate):
    u = _user(db_session, estate)
    r = client.patch(ME, headers=_h(u), json={"language": "es", "welcomed": True})
    assert (r.json()["language"], r.json()["welcomed"]) == ("es", True)
    db_session.refresh(u)
    assert u.language == "es" and u.welcomed_at is not None
    # A language the app doesn't speak is refused whole: nothing of it is kept.
    v = _user(db_session, estate)
    r = client.patch(ME, headers=_h(v), json={"language": "de", "welcomed": True})
    assert r.status_code == 400
    db_session.rollback()
    db_session.refresh(v)
    assert v.language == "en" and v.welcomed_at is None


@requires_db
def test_only_your_own_welcome_is_yours_to_finish(client, db_session, estate):
    ana, pedro = _user(db_session, estate), _user(db_session, estate)
    assert client.patch(ME, json={"welcomed": True}).status_code == 403
    client.patch(ME, headers=_h(ana), json={"welcomed": True})
    assert client.get(ME, headers=_h(pedro)).json()["welcomed"] is False


@requires_db
def test_everyone_an_admin_lets_in_is_welcomed_on_their_first_sign_in(client, db_session, estate):
    admin = _user(db_session, estate, "admin", welcomed_at=datetime.now(UTC))
    assert client.get(ME, headers=_h(admin)).json()["welcomed"] is True

    # Added by the admin.
    r = client.post("/api/users", headers=_h(admin), json={
        "email": "ola@estate.local", "password": PASSWORD, "role": "member"})
    assert r.status_code == 200
    token = client.post("/api/auth/login", json={
        "email": "ola@estate.local", "password": PASSWORD}).json()["access_token"]
    assert client.get(ME, headers={"Authorization": f"Bearer {token}"}).json()["welcomed"] is False

    # Asked for access, and approved.
    request = AccessRequest(email="eva@estate.local", password_hash=hash_password(PASSWORD))
    db_session.add(request)
    db_session.commit()
    r = client.post(f"/api/users/access-requests/{request.id}/decision", headers=_h(admin),
                    json={"decision": "approve"})
    assert r.status_code == 200
    token = client.post("/api/auth/login", json={
        "email": "eva@estate.local", "password": PASSWORD}).json()["access_token"]
    assert client.get(ME, headers={"Authorization": f"Bearer {token}"}).json()["welcomed"] is False
