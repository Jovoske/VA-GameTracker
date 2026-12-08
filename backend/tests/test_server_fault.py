"""An unplanned fault says so, not a bare 500 the phone reads as "server down", and
is kept for Settings > Problems so an admin reads it without the server's log."""
from fastapi.testclient import TestClient
from sqlalchemy.orm import sessionmaker

from app.api.deps import get_current_user
from app.main import app
from app.models import ClientError

from .conftest import requires_db


def _broken():
    raise KeyError("token")


def _ask():
    app.dependency_overrides[get_current_user] = _broken
    try:
        return TestClient(app, raise_server_exceptions=False).get("/api/camera-accounts")
    finally:
        app.dependency_overrides.clear()


def test_an_unplanned_fault_answers_with_a_code_and_what_failed(monkeypatch):
    def down():
        raise OSError("database down")

    monkeypatch.setattr("app.core.db.SessionLocal", down)  # keeping it fails: still answered
    resp = _ask()
    assert resp.status_code == 500
    assert resp.json() == {"detail": None, "code": "server_fault", "error": "KeyError"}


@requires_db
def test_the_fault_is_kept_once_for_settings(db_session, monkeypatch):
    monkeypatch.setattr("app.core.db.SessionLocal", sessionmaker(bind=db_session.get_bind()))
    _ask()
    _ask()  # the same fault within the hour is not kept twice
    rows = db_session.query(ClientError).all()
    assert len(rows) == 1
    assert rows[0].kind == "server"
    assert rows[0].route == "/api/camera-accounts"
    assert rows[0].message == "GET /api/camera-accounts: KeyError: 'token'"
    assert "KeyError" in rows[0].stack and rows[0].user_id is None

    from app.api.routes_client_errors import groups

    [g] = groups(None, db_session)
    assert g["kind"] == "server" and g["count"] == 1 and g["people"] == []
    assert g["routes"] == ["/api/camera-accounts"]
