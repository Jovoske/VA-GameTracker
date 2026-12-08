"""An unplanned fault says so, not a bare 500 the phone reads as "server down"."""
from fastapi.testclient import TestClient

from app.api.deps import get_current_user
from app.main import app


def test_an_unplanned_fault_answers_with_a_code_and_what_failed():
    def broken():
        raise KeyError("token")

    app.dependency_overrides[get_current_user] = broken
    try:
        resp = TestClient(app, raise_server_exceptions=False).get("/api/camera-accounts")
    finally:
        app.dependency_overrides.clear()
    assert resp.status_code == 500
    assert resp.json() == {"detail": None, "code": "server_fault", "error": "KeyError"}
