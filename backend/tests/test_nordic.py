"""Synthetic tests of the contract observed in Nordic's public web-app bundle.

These verify request shapes and failure behavior, not a live vendor account.
"""
import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.ingestion import nordic
from app.ingestion.nordic import NordicAuthError, NordicClient, NordicError

SINCE = datetime(2026, 10, 5, tzinfo=UTC)
UNTIL = SINCE + timedelta(days=1)


def client_for(handler, public_handler=None):
    client = NordicClient("synthetic@example.test", "synthetic-password")
    client._client.close()
    client._public_client.close()
    client._client = httpx.Client(transport=httpx.MockTransport(handler), trust_env=False)
    client._public_client = httpx.Client(
        transport=httpx.MockTransport(public_handler or handler), trust_env=False,
    )
    return client


LOGIN = "/api/auth/login"
ME = "/api/ng/api/user/me"
CAMERAS = "/api/ng/api/camera/mine"
MEDIA = "/api/ng/api/camera/latest/user"


def authorize(request):
    if request.url.path == LOGIN:
        return httpx.Response(200, json={"expires_at": "2030-01-01T00:00:00Z", "user_id": 7},
                              headers={
            "set-cookie": "session=synthetic-cookie; Path=/; Secure; HttpOnly",
        })
    if request.url.path == ME:
        return httpx.Response(200, json={"roles": ["ROLE_USER"]})
    return None


def photo(identifier="one", *, date=None, url="https://images.example.test/photo.jpg"):
    return {"idString": identifier, "shortCode": "short-camera", "url": url,
            "thumbnailUrl": "https://images.example.test/thumb.jpg", "tags": [],
            "dateEpoch": SINCE.timestamp() + 3600 if date is None else date}


def test_login_shape_cookie_session_roundtrip_and_expiry():
    calls = []

    def handler(request):
        calls.append(request.url.path)
        assert request.url.host == "account.nordicgamekeeper.com"
        assert "authorization" not in request.headers
        assert request.headers["x-app-id"]
        # Nordic's gateway fails (502) on gzip without brotli, httpx's default offer.
        assert request.headers["accept-encoding"] == "identity"
        if request.url.path == LOGIN:
            assert json.loads(request.content) == {
                "username": "synthetic@example.test", "password": "synthetic-password",
            }
        else:
            assert request.headers["cookie"] == "session=synthetic-cookie"
        return authorize(request) or httpx.Response(200, json={"content": []})

    with client_for(handler) as client:
        token = client.login()
        assert client.token_valid_hours > 0
        assert "synthetic-password" not in token
    with client_for(handler) as restored:
        restored.use_token(token)
        assert restored.list_cameras() == []
    assert calls == [LOGIN, ME, CAMERAS]


@pytest.mark.parametrize("status", [401, 406])
def test_wrong_credentials_are_an_authentication_error(status):
    with client_for(lambda _: httpx.Response(status)) as client:
        with pytest.raises(NordicAuthError):
            client.login()


def test_camera_list_follows_pages_and_accepts_observed_shapes():
    seen = []

    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        assert request.url.path == CAMERAS
        assert request.url.params["pageSize"] == "50"
        assert request.url.params["includeLatestImage"] == "false"
        seen.append(request.url.params.get("page") or request.url.params.get("cursorKey"))
        if len(seen) == 1:
            return httpx.Response(200, json={
                "content": [{"id": 41, "displayName": "North"}], "number": 0, "last": False,
            })
        if len(seen) == 2:
            return httpx.Response(200, json={
                "items": [{"id": "B2", "lastCommunication": SINCE.timestamp() * 1000}],
                "cursorKey": "next-key",
            })
        return httpx.Response(200, json=[{"id": "B2"}, {"id": "C3", "displayName": "South"}])

    with client_for(handler) as client:
        cameras = client.list_cameras()
    assert seen == [None, "1", "next-key"]
    assert [(c.nordic_id, c.name) for c in cameras] == [
        ("41", "North"), ("B2", "Camera B2"), ("C3", "South"),
    ]
    assert cameras[1].last_report_at == SINCE


def test_camera_list_never_ends_silently_at_the_page_bound(monkeypatch):
    monkeypatch.setattr(nordic, "MAX_CAMERA_PAGES", 2)
    pages = iter(range(10))

    def handler(request):
        number = next(pages) if request.url.path == CAMERAS else 0
        return authorize(request) or httpx.Response(200, json={
            "content": [{"id": f"camera-{number}"}], "number": number, "last": False,
        })

    with client_for(handler) as client, pytest.raises(NordicError, match="page limit"):
        client.list_cameras()


def test_camera_list_gets_the_web_apps_minute_and_one_more_try_after_a_fault():
    attempts = []

    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        attempts.append(request.extensions["timeout"]["read"])
        if len(attempts) == 1:
            return httpx.Response(502)
        return httpx.Response(200, json=[{"id": "camera-id"}])

    with client_for(handler) as client:
        assert len(client.list_cameras()) == 1
    assert attempts == [60.0, 60.0]


def test_camera_list_timeout_is_not_retried_and_names_the_request():
    attempts = []

    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        attempts.append(request.url.path)
        raise httpx.ReadTimeout("private details", request=request)

    with client_for(handler) as client, pytest.raises(NordicError) as error:
        client.list_cameras()
    assert attempts == [CAMERAS]
    assert (error.value.status, error.value.detail) == (504, "cameras timeout")
    assert "private" not in str(error.value)


@pytest.mark.parametrize("failing, detail", [
    (LOGIN, "login 502"), (ME, "account 502"), (CAMERAS, "cameras 502"),
])
def test_a_failed_request_says_which_one_without_vendor_text(failing, detail):
    def handler(request):
        if request.url.path == failing:
            return httpx.Response(502, text="private vendor text")
        return authorize(request) or httpx.Response(200, json=[])

    with client_for(handler) as client, pytest.raises(NordicError) as error:
        client.list_cameras()
    assert (error.value.status, error.value.detail) == (502, detail)
    assert "private" not in str(error.value)


def test_repeated_camera_page_is_not_a_complete_list():
    payload = {"content": [{"id": "camera-id"}], "number": 0, "last": False}
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicError, match="repeated"):
            client.list_cameras()


@pytest.mark.parametrize("payload", [{}, {"content": "none"}, "text", {"content": ["row"]}])
def test_unknown_camera_contract_is_not_an_empty_account(payload):
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicError):
            client.list_cameras()


def test_cameras_use_observed_metadata_fields_and_preserve_zero():
    def handler(request):
        return authorize(request) or httpx.Response(200, json={"content": [{
            "id": "camera-id", "shortCode": "short-camera", "displayName": "Test woodland",
            "latitude": 60.5, "longitude": 24.5,
            "status": {"batteryPercentage": 0, "signalPercentage": 80,
                       "cameraModel": "APEX PRO", "created": SINCE.timestamp()},
        }]})

    with client_for(handler) as client:
        camera, = client.list_cameras()
    assert camera.nordic_id == "camera-id" and camera.name == "Test woodland"
    assert camera.battery_pct == 0 and camera.signal_pct == 80
    assert camera.model == "APEX PRO" and camera.last_report_at == SINCE
    assert (camera.lat, camera.lng) == (60.5, 24.5)


def test_media_paging_filters_dates_and_skips_videos():
    pages = []

    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        assert request.url.path == MEDIA
        assert dict(request.url.params) == {
            "page": request.url.params["page"], "size": "30", "mediaType": "1",
            "id": "camera-id",
        }
        page = int(request.url.params["page"])
        pages.append(page)
        if page == 0:
            rows = [photo("future", date=UNTIL.timestamp() + 1),
                    photo("video", url="https://images.example.test/clip.mp4"),
                    {**photo("typed-video"), "mediaType": "VIDEO"}]
        else:
            rows = [photo(), photo("old", date=SINCE.timestamp() - 1)]
        return httpx.Response(200, json={"content": rows, "last": page == 1})

    with client_for(handler) as client:
        image, = client.list_photos("camera-id", SINCE, UNTIL)
    assert pages == [0, 1]
    assert image.photo_id == "one" and image.camera_id == "camera-id"
    assert image.captured_at == SINCE + timedelta(hours=1)
    assert image.url.endswith("/photo.jpg")


def test_newest_first_scan_stops_before_since_without_reading_entire_history():
    pages = []

    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        pages.append(int(request.url.params["page"]))
        assert len(pages) <= 2
        rows = [photo(), photo("older", date=SINCE.timestamp() - 1)] if len(pages) == 1 else [
            photo("much-older", date=SINCE.timestamp() - 2),
        ]
        return httpx.Response(200, json={
            "content": rows, "last": False,
        })

    with client_for(handler) as client:
        assert len(client.list_photos("camera-id", SINCE, UNTIL)) == 1
    assert pages == [0, 1]


def test_equal_since_timestamp_spanning_pages_is_not_skipped():
    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        page = int(request.url.params["page"])
        return httpx.Response(200, json={
            "content": [photo(str(page), date=SINCE.timestamp())], "last": page == 2,
        })

    with client_for(handler) as client:
        images = client.list_photos("camera-id", SINCE, UNTIL)
    assert [image.photo_id for image in images] == ["0", "1", "2"]


def test_millisecond_capture_times_and_numeric_ids_are_read():
    row = {**photo(date=(SINCE.timestamp() + 60) * 1000), "idString": None, "id": 9001}
    payload = {"content": [row], "last": True}
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        image, = client.list_photos("camera-id", SINCE, UNTIL)
    assert image.photo_id == "9001" and image.captured_at == SINCE + timedelta(minutes=1)


def test_media_of_another_camera_is_never_filed_under_this_one():
    def handler(request):
        auth = authorize(request)
        if auth:
            return auth
        if request.url.path == CAMERAS:
            return httpx.Response(200, json=[{"id": "camera-id", "shortCode": "short-camera"},
                                             {"id": "other", "shortCode": "other-short"}])
        own = request.url.params["id"] == "camera-id"
        return httpx.Response(200, json={
            "content": [photo() if own else {**photo(), "shortCode": "short-camera"}],
            "last": True,
        })

    with client_for(handler) as client:
        client.list_cameras()
        assert len(client.list_photos("camera-id", SINCE, UNTIL)) == 1
        with pytest.raises(NordicError, match="different camera"):
            client.list_photos("other", SINCE, UNTIL)


def test_media_ordering_violation_fails_instead_of_advancing_sync():
    payload = {"content": [photo(), photo("newer", date=UNTIL.timestamp())], "last": True}
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicError, match="ordering"):
            client.list_photos("camera-id", SINCE, UNTIL)


@pytest.mark.parametrize("payload", [
    {}, {"content": []}, {"content": [], "last": False},
    {"content": [photo(date="untrusted")], "last": True},
    {"content": [photo(date=10**15)], "last": True},
    ["rows"],
    {"content": [{"url": "https://images.example.test/photo.jpg"}], "last": True},
])
def test_unknown_media_contract_fails_without_returning_partial_results(payload):
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicError):
            client.list_photos("camera-id", SINCE, UNTIL)


def test_page_bound_fails_without_partial_results(monkeypatch):
    monkeypatch.setattr(nordic, "MAX_PAGES", 2)

    def handler(request):
        return authorize(request) or httpx.Response(200, json={
            "content": [photo(request.url.params["page"])], "last": False,
        })

    with client_for(handler) as client, pytest.raises(NordicError, match="page limit"):
        client.list_photos("camera-id", SINCE, UNTIL)


def test_repeated_page_is_not_mistaken_for_sync_completion():
    payload = {"content": [photo()], "last": False}
    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicError, match="repeated"):
            client.list_photos("camera-id", SINCE, UNTIL)


def test_authentication_retry_is_bounded_and_errors_do_not_echo_vendor_secrets():
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return authorize(request) or httpx.Response(403, text="private email and password")

    with client_for(handler) as client, pytest.raises(NordicAuthError) as error:
        client.list_cameras()
    assert calls.count(LOGIN) == 2
    assert "private" not in str(error.value)


def test_login_requires_cookies_and_successful_me_check():
    with client_for(lambda _: httpx.Response(200, json={"expires_at": 1900000000})) as client:
        with pytest.raises(NordicAuthError, match="cookie"):
            client.login()


def test_download_pins_public_address_preserves_sni_and_never_sends_session(monkeypatch):
    monkeypatch.setattr(nordic, "_public_address", lambda _: "93.184.216.34")

    def public(request):
        assert request.url.host == "93.184.216.34"
        assert request.headers["host"] == "images.example.test"
        assert request.extensions["sni_hostname"] == "images.example.test"
        assert "cookie" not in request.headers
        assert "authorization" not in request.headers
        assert "x-app-id" not in request.headers
        return httpx.Response(200, content=b"synthetic image bytes")

    with client_for(authorize, public) as client:
        client.login()
        assert client.download("https://images.example.test/image.jpg") == b"synthetic image bytes"


@pytest.mark.parametrize("address", ["127.0.0.1", "10.0.0.1", "::1", "169.254.169.254"])
def test_media_dns_rejects_private_addresses(monkeypatch, address):
    monkeypatch.setattr(nordic.socket, "getaddrinfo", lambda *a, **kw: [
        (None, None, None, None, (address, 443)),
    ])
    with pytest.raises(NordicError, match="public address"):
        nordic._public_address("images.example.test")


@pytest.mark.parametrize("response", [
    httpx.Response(302, headers={"location": "https://127.0.0.1/internal"}),
    httpx.Response(200, headers={"content-length": str(nordic.MAX_IMAGE_BYTES + 1)}),
])
def test_download_rejects_redirects_and_oversize(monkeypatch, response):
    monkeypatch.setattr(nordic, "_public_address", lambda _: "93.184.216.34")
    with client_for(authorize, lambda _: response) as client, pytest.raises(NordicError):
        client.download("https://images.example.test/image.jpg")


def test_saved_session_cannot_scope_cookies_to_another_host():
    with client_for(authorize) as client:
        token = json.loads(client.login())
        token["cookies"][0]["domain"] = ".example.test"
        with pytest.raises(NordicAuthError):
            client.use_token(json.dumps(token))


def test_network_failure_is_temporary_and_does_not_echo_request():
    def handler(request):
        raise httpx.ConnectError("private details", request=request)

    with client_for(handler) as client, pytest.raises(NordicError) as error:
        client.login()
    assert error.value.status == 503
    assert "private" not in str(error.value)


@pytest.mark.parametrize("payload, call", [
    ({"cameras": [{"id": "x", "serial": "secret-serial-number"}]}, "cameras"),
    ("text", "cameras"),
])
def test_a_changed_answer_says_which_call_and_its_shape_and_never_its_values(payload, call):
    from app.core.logging import expected, needs_person
    from app.ingestion.nordic import NordicFormatError

    with client_for(lambda r: authorize(r) or httpx.Response(200, json=payload)) as client:
        with pytest.raises(NordicFormatError) as error:
            client.list_cameras()
    assert (error.value.provider, error.value.call) == ("nordic", call)
    assert "secret-serial" not in (error.value.sample or "")
    assert needs_person(error.value) == "format" and not expected(error.value)


def test_an_answer_that_is_not_json_is_a_changed_answer_with_its_first_characters():
    from app.core.logging import needs_person
    from app.ingestion.nordic import NordicFormatError

    def handler(request):
        if request.url.path == CAMERAS:
            return httpx.Response(200, text="<html>Down for maintenance user@example.test")
        return authorize(request)

    with client_for(handler) as client, pytest.raises(NordicFormatError) as error:
        client.list_cameras()
    assert error.value.call == "cameras"
    assert error.value.sample.startswith("<html>Down for maintenance")
    assert "example.test" not in error.value.sample
    assert needs_person(error.value) == "format"


def test_a_refused_or_failing_nordic_is_not_a_changed_answer():
    from app.core.logging import expected, needs_person

    def handler(request):
        if request.url.path == CAMERAS:
            return httpx.Response(502, text="private vendor text")
        return authorize(request)

    with client_for(handler) as client, pytest.raises(NordicError) as error:
        client.list_cameras()
    assert needs_person(error.value) is None and expected(error.value)
