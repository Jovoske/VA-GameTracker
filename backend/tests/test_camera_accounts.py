"""Provider verification, import controls and preservation of estate photo history."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select

from app.api import routes_camera_accounts as accounts
from app.core.crypto import decrypt
from app.models import Camera, CameraAccount, Estate, Image, SyncLog, User

from .conftest import requires_db


def _user(estate_id=None, role="member"):
    return User(
        id=uuid.uuid4(),
        estate_id=estate_id or uuid.uuid4(),
        role=role,
        email=f"{uuid.uuid4()}@example.test",
        password_hash="test-hash",
    )


def _seed(db):
    estate = Estate(name="Test estate", timezone="Europe/Madrid")
    db.add(estate)
    db.flush()
    user = _user(estate.id)
    db.add(user)
    db.commit()
    return user


@pytest.fixture
def provider_clients(monkeypatch):
    calls = []

    class Ubox:
        def __init__(self, email, password):
            calls.append(("credentials", email, password))

        def __enter__(self):
            return self

        def __exit__(self, *args):
            calls.append(("closed",))

        def login(self):
            calls.append(("login",))

        def list_devices(self):
            calls.append(("devices",))
            return [object(), object()]

    class Spypoint(Ubox):
        def __init__(self, email, password, **_):
            super().__init__(email, password)

        def list_cameras(self):
            calls.append(("spypoint_cameras",))
            return [object()]

        def close(self):
            calls.append(("closed",))

    class Nordic(Ubox):
        def list_cameras(self):
            calls.append(("nordic_cameras",))
            return [object()]

    monkeypatch.setattr(accounts, "UboxClient", Ubox)
    monkeypatch.setattr(accounts, "SpypointClient", Spypoint)
    monkeypatch.setattr(accounts, "NordicClient", Nordic)
    monkeypatch.setattr("app.api.routes_cameras._pipeline_busy", lambda: True)
    return calls


@pytest.mark.parametrize(
    "field,value",
    [
        ("ubox_min_interval_seconds", 9),
        ("ubox_min_interval_seconds", 3601),
        ("ubox_min_interval_seconds", 10.5),
        ("ubox_min_interval_seconds", True),
        ("ubox_max_images_per_day", 0),
        ("ubox_max_images_per_day", 5001),
    ],
)
def test_import_controls_reject_unsafe_values(field, value):
    body = {"ubox_min_interval_seconds": 60, "ubox_max_images_per_day": 500, field: value}
    with pytest.raises(ValidationError):
        accounts.ImportSettingsBody(**body)
    with pytest.raises(ValidationError):
        accounts.AddAccountBody(username="cam@example.test", password="secret", **body)


@pytest.mark.parametrize("failure, status, message", [
    (accounts.NordicError("x", 504, "cameras timeout"), 503,
     "Couldn't reach Nordic Gamekeeper to check the password. Try again in a few minutes."
     " [cameras timeout]"),
    (accounts.NordicError("Nordic returned an unsuccessful response.", 404, "cameras 404"), 400,
     "Could not connect to Nordic Gamekeeper: Nordic returned an unsuccessful response."
     " [cameras 404]"),
    (accounts.NordicAuthError("x", 406, "login 406"), 400, None),
    (accounts.NordicAuthError("x", 403, "account 403"), 400, "[account 403]"),
])
def test_a_failed_nordic_check_says_which_request_failed(monkeypatch, failure, status, message):
    class Nordic:
        def __init__(self, *_):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def login(self):
            raise failure

    monkeypatch.setattr(accounts, "NordicClient", Nordic)
    with pytest.raises(HTTPException) as exc:
        accounts._verify("nordic", "owner@example.test", "secret")
    assert exc.value.status_code == status
    if message is None:
        assert "[" not in exc.value.detail  # a refused sign-in is just a wrong password
    elif message.startswith("["):
        assert exc.value.detail.endswith(message)
    else:
        assert exc.value.detail == message


def test_provider_default_preserves_existing_spypoint_clients():
    body = accounts.AddAccountBody(username="cam@example.test", password="secret")
    assert body.provider == "spypoint"
    with pytest.raises(ValidationError):
        accounts.AddAccountBody(username="cam@example.test", password="secret", provider="other")


@pytest.mark.parametrize("failure_step", ["login", "list_devices"])
def test_failed_ubox_verification_never_saves_credentials(
    monkeypatch, provider_clients, failure_step
):
    def fail(_):
        raise accounts.UboxError("Provider unavailable")

    monkeypatch.setattr(accounts.UboxClient, failure_step, fail)
    db = Mock()
    db.scalar.return_value = None
    with pytest.raises(HTTPException) as exc:
        accounts.add_account(
            accounts.AddAccountBody(
                username="cam@example.test", password="secret", provider="ubox"
            ),
            _user(),
            db,
        )
    assert exc.value.status_code == 400
    assert exc.value.detail == "Could not connect to UBox Pro: Provider unavailable"
    assert provider_clients[-1] == ("closed",)
    db.add.assert_not_called()
    db.commit.assert_not_called()


@pytest.mark.parametrize("provider", ["ubox", "spypoint", "nordic"])
def test_connection_starts_its_first_import_as_a_pipeline_job(
    monkeypatch, provider_clients, spawned, provider,
):
    """The new login's history and the AI pass over it run as `pipeline.py login <id>`,
    a process of its own under the pipeline lock, never inside the web server."""
    from app.api import routes_cameras

    monkeypatch.setattr(routes_cameras, "_pipeline_busy", lambda: False)
    db = Mock()
    db.scalar.return_value = None
    account_id = uuid.uuid4()
    db.add.side_effect = lambda account: setattr(account, "id", account_id)
    result = accounts.add_account(
        accounts.AddAccountBody(username="cam@example.test", password="secret", provider=provider),
        _user(),
        db,
    )
    assert result["import_started"]
    provider_label = {
        "ubox": "UBox Pro", "spypoint": "SPYPOINT", "nordic": "Nordic Gamekeeper",
    }[provider]
    assert result["note"].startswith(f"Connected — {provider_label} reports ")
    assert result["note"].endswith("Fetching photos now.")
    assert spawned == [("login", str(account_id))]


@requires_db
def test_verified_account_encrypts_password_and_keeps_limits(
    db_session, provider_clients, spawned,
):
    user = _seed(db_session)
    result = accounts.add_account(
        accounts.AddAccountBody(
            username=" camera@example.test ",
            password="secret",
            provider="ubox",
            ubox_min_interval_seconds=120,
            ubox_max_images_per_day=250,
        ),
        user,
        db_session,
    )
    stored = db_session.get(CameraAccount, uuid.UUID(result["id"]))
    assert stored.provider == "ubox"
    assert stored.username == "camera@example.test"
    assert stored.password_enc != "secret"
    assert decrypt(stored.password_enc) == "secret"
    assert stored.ubox_min_interval_seconds == 120
    assert stored.ubox_max_images_per_day == 250
    assert provider_clients == [
        ("credentials", "camera@example.test", "secret"),
        ("login",),
        ("devices",),
        ("closed",),
    ]
    assert result["cameras"] == 2
    assert not result["import_started"]  # the pipeline is busy: the next sync imports it
    assert spawned == []


@requires_db
def test_same_email_is_allowed_for_different_providers(db_session, provider_clients):
    user = _seed(db_session)
    for provider in ("spypoint", "ubox", "nordic"):
        result = accounts.add_account(
            accounts.AddAccountBody(
                username="same@example.test", password="secret", provider=provider
            ),
            user,
            db_session,
        )
        assert result["provider"] == provider
    assert len(db_session.scalars(select(CameraAccount)).all()) == 3
    with pytest.raises(HTTPException, match="") as exc:
        accounts.add_account(
            accounts.AddAccountBody(
                username="same@example.test", password="secret", provider="ubox"
            ),
            user,
            db_session,
        )
    assert exc.value.status_code == 400


@requires_db
def test_list_is_estate_scoped_and_reports_skips_without_credentials(db_session, provider_clients):
    owner = _seed(db_session)
    result = accounts.add_account(
        accounts.AddAccountBody(username="cam@example.test", password="secret", provider="ubox"),
        owner,
        db_session,
    )
    now = datetime.now(UTC)
    db_session.add(
        SyncLog(
            started_at=now,
            status="ok",
            details={
                "provider": "ubox",
                "accounts": [{"account_id": result["id"], "status": "ok", "error": None}],
                "cameras": [
                    {
                        "account_id": result["id"],
                        "downloaded": 3,
                        "interval_skipped": 5,
                        "daily_limit_skipped": 7,
                    },
                    {"account_id": result["id"], "downloaded": 1, "interval_skipped": 2},
                    {"account_id": str(uuid.uuid4()), "downloaded": 100, "interval_skipped": 100},
                ],
            },
        )
    )
    db_session.commit()
    other_estate_user = _seed(db_session)
    assert accounts.list_accounts(other_estate_user, db_session) == []
    (listed,) = accounts.list_accounts(owner, db_session)
    assert listed["provider"] == "ubox"
    assert listed["can_edit"]
    assert "password_enc" not in listed and "password" not in listed
    assert listed["last_import"] == {
        "at": now,
        "downloaded": 4,
        "interval_skipped": 7,
        "daily_limit_skipped": 7,
        "no_image": 0,
        "failed": 0,
        "status": "ok",
        "error": None,
    }
    db_session.add(
        SyncLog(
            started_at=now + timedelta(minutes=15),
            status="error",
            details={
                "provider": "ubox",
                "cameras": [],
                "accounts": [
                    {
                        "account_id": result["id"],
                        "status": "error",
                        "error": "Account connection failed (UboxError)",
                    }
                ],
            },
        )
    )
    db_session.commit()
    (listed,) = accounts.list_accounts(owner, db_session)
    assert listed["last_import"]["status"] == "error"
    assert listed["last_import"]["error"] == "Account connection failed (UboxError)"
    assert listed["last_import"]["downloaded"] == 0


@requires_db
def test_import_settings_require_owner_or_estate_admin(db_session, provider_clients):
    owner = _seed(db_session)
    result = accounts.add_account(
        accounts.AddAccountBody(username="cam@example.test", password="secret", provider="ubox"),
        owner,
        db_session,
    )
    account_id = uuid.UUID(result["id"])
    body = accounts.ImportSettingsBody(ubox_min_interval_seconds=300, ubox_max_images_per_day=100)
    for denied_user, status in [(_user(owner.estate_id), 403), (_user(role="admin"), 404)]:
        with pytest.raises(HTTPException) as exc:
            accounts.update_import_settings(account_id, body, denied_user, db_session)
        assert exc.value.status_code == status
    accounts.update_import_settings(account_id, body, owner, db_session)
    saved = db_session.get(CameraAccount, account_id)
    assert saved.ubox_min_interval_seconds == 300
    assert saved.ubox_max_images_per_day == 100
    admin_body = accounts.ImportSettingsBody(
        ubox_min_interval_seconds=60, ubox_max_images_per_day=500
    )
    accounts.update_import_settings(
        account_id, admin_body, _user(owner.estate_id, "admin"), db_session
    )
    assert saved.ubox_min_interval_seconds == 60


@requires_db
def test_disconnect_keeps_cameras_and_photos(db_session, provider_clients):
    owner = _seed(db_session)
    result = accounts.add_account(
        accounts.AddAccountBody(username="cam@example.test", password="secret", provider="ubox"),
        owner,
        db_session,
    )
    account_id = uuid.UUID(result["id"])
    camera = Camera(
        estate_id=owner.estate_id, account_id=account_id, ubox_uid="test-device", name="UBox"
    )
    db_session.add(camera)
    db_session.flush()
    photo = Image(
        camera_id=camera.id,
        captured_at=datetime.now(UTC),
        original_path="existing/photo.jpg",
        ubox_event_id="test-device:event1",
    )
    db_session.add(photo)
    db_session.commit()
    with pytest.raises(HTTPException) as exc:
        accounts.remove_account(account_id, _user(role="admin"), db_session)
    assert exc.value.status_code == 404
    accounts.remove_account(account_id, owner, db_session)
    db_session.refresh(camera)
    assert camera.account_id is None
    assert db_session.get(Image, photo.id).original_path == "existing/photo.jpg"
    assert db_session.get(CameraAccount, account_id) is None


def test_an_unreadable_spypoint_answer_is_said_not_a_bare_500(monkeypatch):
    """A camera list the parser can't read used to escape as a 500 with no words, which
    the phone shows as "the server isn't answering". It is a 424 that says what it is:
    Cloudflare replaces an origin's 502 with its own page, so it is never a 502."""
    class Odd:
        def __init__(self, *a, **k):
            assert k.get("wait_when_busy") is False, "a person waiting is not made to wait"

        def login(self):
            return "token"

        def list_cameras(self):
            raise KeyError("config")

        def close(self):
            pass

    monkeypatch.setattr(accounts, "SpypointClient", Odd)
    with pytest.raises(accounts.HTTPException) as e:
        accounts._verify("spypoint", "cam@example.test", "secret")
    assert e.value.status_code == 424
    assert e.value.detail.startswith("SPYPOINT answered in a way the app can't read.")
    assert e.value.detail.endswith("[KeyError]")


@requires_db
def test_an_add_that_never_answers_leaves_its_last_step_for_settings(db_session, monkeypatch):
    """The step an add reached stays in Settings > Problems when nothing answers, and
    is gone when the add ends with an answer (a refusal or a saved login)."""
    from sqlalchemy.orm import sessionmaker

    from app.api import routes_camera_accounts as routes
    from app.models import ClientError

    monkeypatch.setattr("app.core.db.SessionLocal", sessionmaker(bind=db_session.get_bind()))

    def left():
        db_session.expire_all()
        return [e.message for e in db_session.query(ClientError).filter(
            ClientError.message.like(routes.TRAIL + "%"))]

    routes._trail("signing in to SPYPOINT")
    routes._trail("listing the SPYPOINT cameras")
    assert left() == [routes.TRAIL + "listing the SPYPOINT cameras"]  # one, the last
    routes._trail(None)
    assert left() == []
