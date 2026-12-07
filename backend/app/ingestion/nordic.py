"""Read-only Nordic cloud client based on the vendor's public web-app source.

The browser uses an HTTP cookie session, not a bearer token. ``token`` is our
serialized cookie jar for encrypted storage by GameSense. The web app signs in at
its own host and reaches the API through that host's ``/api/ng`` gateway; no client
credential is involved. Contracts were read from index-CZS9iYav.js on 2026-12-05;
live-account validation is still required.
"""
from __future__ import annotations

import ipaddress
import json
import logging
import math
import socket
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http.cookiejar import Cookie
from typing import Any

import httpx

from app.ingestion.answers import AnswerChanged

NORDIC_WEB = "https://account.nordicgamekeeper.com"
NORDIC_API = NORDIC_WEB + "/api/ng"
COOKIE_DOMAINS = ("account.nordicgamekeeper.com", "nordicgamekeeper.com")
MAX_PAGES = 100
MAX_CAMERA_PAGES = 20
CAMERA_PAGE_SIZE = 50
PHOTO_PAGE_SIZE = 30
# The web app gives its device list a minute (other reads 20 s) and a second try.
CAMERA_LIST_TIMEOUT = 60.0
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_JSON_BYTES = 4 * 1024 * 1024
_quiet: ContextVar[bool] = ContextVar("nordic_private_request", default=False)


class _PrivateHttpLogs(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return not _quiet.get()


for _name in ("httpx", "httpcore.connection", "httpcore.http11", "httpcore.http2"):
    logging.getLogger(_name).addFilter(_PrivateHttpLogs())


@contextmanager
def _private_request():
    state = _quiet.set(True)
    try:
        yield
    finally:
        _quiet.reset(state)


class NordicError(Exception):
    def __init__(self, message: str, status: int | None = None,
                 detail: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        # Which request failed and how ("cameras 502", "login timeout"). Holds no
        # vendor text, so it can be shown to whoever is connecting the account.
        self.detail = detail


class NordicAuthError(NordicError):
    """The vendor rejected or could not establish the cookie session."""


class NordicFormatError(AnswerChanged, NordicError):
    """Nordic's answer has changed format: the parser needs changing (app.ingestion.answers)."""

    provider = "nordic"

    def __init__(self, message: str, call: str, answer: Any = None) -> None:
        super().__init__(message, detail=f"{call} format")
        self._note(call, answer)


@dataclass
class NordicCamera:
    nordic_id: str
    name: str
    battery_pct: int | None = None
    signal_pct: int | None = None
    lat: float | None = None
    lng: float | None = None
    model: str | None = None
    last_report_at: datetime | None = None


@dataclass
class NordicPhoto:
    photo_id: str
    camera_id: str
    captured_at: datetime
    url: str = field(repr=False)


def _timestamp(value: Any) -> datetime | None:
    try:
        if isinstance(value, str) and value.strip().isdigit():
            value = int(value)
        if isinstance(value, int | float) and not isinstance(value, bool):
            if not math.isfinite(value) or value <= 0:
                return None
            # The web app accepts Unix seconds and milliseconds alike.
            seconds = value / 1000 if value >= 100_000_000_000 else value
            if seconds >= 10_000_000_000:
                return None
            return datetime.fromtimestamp(seconds, UTC)
        if isinstance(value, str):
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed.astimezone(UTC) if parsed.tzinfo else None
    except (ValueError, OverflowError, OSError):
        pass
    return None


def _number(value: Any, minimum: float, maximum: float) -> float | None:
    if isinstance(value, int | float) and not isinstance(value, bool):
        if math.isfinite(value) and minimum <= value <= maximum:
            return float(value)
    return None


def _required_string(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 2048:
        raise NordicError(f"Nordic returned an invalid {label}.")
    return value


def _https_url(value: Any) -> httpx.URL:
    try:
        url = httpx.URL(_required_string(value, "media URL"))
        if url.scheme == "https" and url.host and not url.userinfo and url.port in (None, 443):
            return url
    except (httpx.InvalidURL, ValueError):
        pass
    raise NordicError("Nordic media requires a valid HTTPS URL.")


def _public_address(host: str) -> str:
    try:
        addresses = [ipaddress.ip_address(item[4][0]) for item in
                     socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)]
    except (OSError, ValueError):
        raise NordicError("Nordic media host could not be resolved.") from None
    if not addresses or any(not ip.is_global or ip.is_multicast for ip in addresses):
        raise NordicError("Nordic media host must resolve to a public address.")
    return str(addresses[0])


def _read_bytes(response: httpx.Response, limit: int) -> bytes:
    if response.status_code != 200:
        raise NordicError("Nordic returned an unsuccessful response.", response.status_code)
    try:
        if int(response.headers.get("content-length", "0")) > limit:
            raise NordicError("Nordic response exceeds the size limit.")
    except ValueError:
        raise NordicError("Nordic returned an invalid content length.") from None
    result = bytearray()
    for part in response.iter_bytes():
        result.extend(part)
        if len(result) > limit:
            raise NordicError("Nordic response exceeds the size limit.")
    return bytes(result)


def _identifier(value: Any, label: str) -> str:
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    return _required_string(value, label)


def _camera_page(payload: Any) -> tuple[list, str, bool, int | None]:
    """Rows, next page marker, whether it is a cursor, and the announced total."""
    if isinstance(payload, list):
        return payload, "", False, None
    if not isinstance(payload, dict):
        raise NordicFormatError("Nordic returned an unexpected response structure.",
                                "cameras", payload)
    rows = payload.get("items")
    if not isinstance(rows, list):
        rows = payload.get("content")
    if not isinstance(rows, list):
        raise NordicFormatError("Nordic camera list has changed format.", "cameras", payload)
    cursor = payload.get("cursorKey")
    if isinstance(cursor, str) and cursor:
        total = payload.get("totalSize", payload.get("totalElements"))
        return rows, cursor, True, total if isinstance(total, int) else None
    total = payload.get("totalElements")
    total = total if isinstance(total, int) else None
    number = payload.get("number")
    if isinstance(number, int) and not isinstance(number, bool) and payload.get("last") is False:
        return rows, str(number + 1), False, total
    return rows, "", False, total


class NordicClient:
    def __init__(self, username: str, password: str, timeout: float = 30.0) -> None:
        self._username, self._password = username, password
        self._authenticated = False
        self._app_id = str(uuid.uuid4())
        self._expiry: datetime | None = None
        self._short_codes: dict[str, str | None] = {}
        self.token_valid_hours: float | None = None
        self._client = httpx.Client(timeout=timeout, trust_env=False, follow_redirects=False)
        # Media never shares the API's cookies or credentials.
        self._public_client = httpx.Client(
            timeout=timeout, trust_env=False, follow_redirects=False,
        )

    def __enter__(self) -> NordicClient:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    def close(self) -> None:
        self._client.close()
        self._public_client.close()

    @property
    def token(self) -> str | None:
        if not self._authenticated:
            return None
        cookies = []
        for cookie in self._client.cookies.jar:
            if cookie.domain.lstrip(".") not in COOKIE_DOMAINS:
                continue
            cookies.append({
                "name": cookie.name, "value": cookie.value, "domain": cookie.domain,
                "path": cookie.path, "expires": cookie.expires,
                "secure": cookie.secure, "domain_specified": cookie.domain_specified,
            })
        return json.dumps({"version": 1, "app_id": self._app_id, "cookies": cookies,
                           "expires_at": self._expiry.isoformat() if self._expiry else None})

    def use_token(self, token: str) -> None:
        try:
            if len(token) > 65536:
                raise ValueError
            data = json.loads(token)
            if data["version"] != 1 or not isinstance(data["cookies"], list):
                raise ValueError
            app_id = str(uuid.UUID(data["app_id"]))
            cookies = []
            for row in data["cookies"]:
                domain = row["domain"]
                if domain.lstrip(".") not in COOKIE_DOMAINS or not row["path"].startswith("/"):
                    raise ValueError
                for key in ("name", "value", "path"):
                    if not isinstance(row[key], str) or any(c in row[key] for c in "\r\n\x00"):
                        raise ValueError
                expires = row.get("expires")
                if expires is not None and not isinstance(expires, int):
                    raise ValueError
                cookies.append(Cookie(
                    0, row["name"], row["value"], None, False, domain,
                    bool(row.get("domain_specified", True)), domain.startswith("."),
                    row["path"], True, True, expires, expires is None, None, None, {}, False,
                ))
            if not cookies:
                raise ValueError
        except (ValueError, TypeError, KeyError, AttributeError):
            raise NordicAuthError("Saved Nordic session is invalid; sign in again.") from None
        self._client.cookies.clear()
        for cookie in cookies:
            self._client.cookies.jar.set_cookie(cookie)
        self._app_id = app_id
        self._expiry = _timestamp(data.get("expires_at"))
        self._authenticated = True

    def _json(self, method: str, url: str, *, step: str, **kwargs: Any) -> Any:
        try:
            with _private_request(), self._client.stream(
                method, url,
                # Uncompressed: the gateway answers 502 ("error decoding lambda
                # response") to a client that accepts gzip but not brotli, as httpx does.
                headers={"Content-Type": "application/json", "Accept": "application/json",
                         "Accept-Encoding": "identity", "x-app-id": self._app_id},
                **kwargs,
            ) as response:
                status = response.status_code
                # The sign-in gateway answers wrong credentials with 401 or 406.
                if status in (401, 403) or (step == "login" and status == 406):
                    raise NordicAuthError("Nordic rejected the account or session.",
                                          status, f"{step} {status}")
                if status != 200:
                    raise NordicError("Nordic returned an unsuccessful response.",
                                      status, f"{step} {status}")
                raw = _read_bytes(response, MAX_JSON_BYTES)
            try:
                return json.loads(raw)
            except ValueError:
                raise NordicFormatError("Nordic returned an invalid JSON response.",
                                        step, raw) from None
        except httpx.TimeoutException:
            raise NordicError("Nordic Gamekeeper did not answer in time.", 504,
                              f"{step} timeout") from None
        except httpx.HTTPError as exc:
            raise NordicError("Could not reach Nordic Gamekeeper.", 503,
                              f"{step} {type(exc).__name__}") from None
        except ValueError:
            raise NordicError("Nordic returned an invalid JSON response.",
                              detail=f"{step} json") from None

    def login(self) -> str:
        if not self._username or not self._password:
            raise NordicAuthError("Enter the Nordic Gamekeeper email and password.")
        self._authenticated = False
        self._client.cookies.clear()
        result = self._json("POST", NORDIC_WEB + "/api/auth/login", step="login", json={
            "username": self._username, "password": self._password,
        })
        if not isinstance(result, dict):
            raise NordicFormatError("Nordic returned an unexpected response structure.",
                                    "login", result)
        if not list(self._client.cookies.jar):
            raise NordicAuthError("Nordic did not establish a cookie session.")
        # The vendor's UI verifies /me after signing in, too.
        self._json("GET", NORDIC_API + "/api/user/me", step="account")
        self._expiry = _timestamp(result.get("expires_at"))
        cookie_expiries = [c.expires for c in self._client.cookies.jar if c.expires]
        if cookie_expiries:
            cookie_expiry = _timestamp(min(cookie_expiries))
            if cookie_expiry and (self._expiry is None or cookie_expiry < self._expiry):
                self._expiry = cookie_expiry
        self.token_valid_hours = (
            max(0.0, (self._expiry - datetime.now(UTC)).total_seconds() / 3600)
            if self._expiry else None
        )
        self._authenticated = True
        return self.token or ""

    def _get(self, path: str, *, step: str, **kwargs: Any) -> Any:
        if not self._authenticated:
            self.login()
        for attempt in range(2):
            try:
                return self._json("GET", NORDIC_API + path, step=step, **kwargs)
            except NordicAuthError:
                self._authenticated = False
                if attempt:
                    raise
                self.login()
        raise NordicAuthError("Nordic authentication failed.")

    def _camera_list(self, params: dict[str, Any]) -> Any:
        for attempt in range(2):
            try:
                return self._get("/api/camera/mine", step="cameras", params=params,
                                 timeout=CAMERA_LIST_TIMEOUT)
            except NordicAuthError:
                raise
            except NordicError as exc:
                # One more try for a server or network fault, none after a timeout.
                if attempt or exc.status is None or exc.status < 500 or exc.status == 504:
                    raise
        raise NordicError("Nordic camera list could not be read.")

    def _camera_rows(self) -> list:
        rows: list = []
        marker = previous = ""
        by_cursor = False
        for _ in range(MAX_CAMERA_PAGES):
            params: dict[str, Any] = {"includeLatestImage": "false",
                                      "pageSize": CAMERA_PAGE_SIZE}
            if marker:
                params["cursorKey" if by_cursor or not marker.isdigit() else "page"] = marker
            page, following, by_cursor, total = _camera_page(self._camera_list(params))
            rows.extend(page)
            if not following or not page or (total and len(rows) >= total):
                return rows
            if following in (marker, previous):
                raise NordicError("Nordic repeated a camera page; the list is incomplete.")
            previous, marker = marker, following
        raise NordicError("Nordic camera list page limit reached; the list is incomplete.")

    def list_cameras(self) -> list[NordicCamera]:
        cameras: dict[str, NordicCamera] = {}
        short_codes: dict[str, str | None] = {}
        for row in self._camera_rows():
            if not isinstance(row, dict):
                raise NordicFormatError("Nordic returned an invalid camera.", "cameras", row)
            identifier = _identifier(row.get("id"), "camera ID")
            if identifier in cameras:
                continue
            name = row.get("displayName") or f"Camera {identifier}"
            status = row.get("status") or {}
            if not isinstance(status, dict):
                raise NordicFormatError("Nordic returned an invalid camera status.", "cameras",
                                        row)
            battery = _number(status.get("batteryPercentage"), 0, 100)
            signal = _number(status.get("signalPercentage"), 0, 100)
            model = next((value for value in (status.get("cameraModel"), row.get("model"))
                          if isinstance(value, str) and value), None)
            short_code = row.get("shortCode")
            short_codes[identifier] = short_code if isinstance(short_code, str) else None
            cameras[identifier] = NordicCamera(
                nordic_id=identifier, name=_required_string(name, "camera name"),
                battery_pct=int(battery) if battery is not None else None,
                signal_pct=int(signal) if signal is not None else None,
                lat=_number(row.get("latitude"), -90, 90),
                lng=_number(row.get("longitude"), -180, 180),
                model=model,
                last_report_at=(_timestamp(row.get("lastCommunication"))
                                or _timestamp(status.get("lastContact"))
                                or _timestamp(status.get("created"))),
            )
        self._short_codes = short_codes
        return list(cameras.values())

    def list_photos(self, camera_id: str, since: datetime, until: datetime) -> list[NordicPhoto]:
        if since.tzinfo is None or until.tzinfo is None or since > until:
            raise ValueError("Nordic photo bounds must be ordered, timezone-aware dates.")
        camera_id = _required_string(camera_id, "camera ID")
        # Media rows name their camera by short code, which the web app equates
        # with the camera ID. Never file another camera's photos under this one.
        owners = ({camera_id, self._short_codes[camera_id]}
                  if camera_id in self._short_codes else None)
        photos: dict[str, NordicPhoto] = {}
        seen_pages: set[tuple[str, ...]] = set()
        previous_date: datetime | None = None
        for page in range(MAX_PAGES):
            payload = self._get("/api/camera/latest/user", step="photos", params={
                "page": page, "size": PHOTO_PAGE_SIZE, "mediaType": "1", "id": camera_id,
            })
            if not isinstance(payload, dict):
                raise NordicFormatError("Nordic returned an unexpected response structure.",
                                        "photos", payload)
            rows, last = payload.get("content"), payload.get("last")
            if not isinstance(rows, list) or not isinstance(last, bool) or (not rows and not last):
                raise NordicFormatError(
                    "Nordic media page is incomplete or has changed format.", "photos", payload)
            ids = []
            page_dates = []
            for row in rows:
                if not isinstance(row, dict):
                    raise NordicFormatError("Nordic returned an invalid media record.", "photos",
                                            row)
                identifier = _identifier(row.get("idString") or row.get("id"), "photo ID")
                ids.append(identifier)
                owner = row.get("shortCode")
                if owners is not None and isinstance(owner, str) and owner not in owners:
                    raise NordicError(
                        "Nordic returned media for a different camera; "
                        "synchronization is incomplete.",
                    )
                url = _https_url(row.get("url"))
                captured = _timestamp(row.get("dateEpoch"))
                if captured is None:
                    raise NordicError("Nordic photo has an invalid timestamp.")
                if previous_date is not None and captured > previous_date:
                    raise NordicError(
                        "Nordic media ordering changed; synchronization is incomplete.",
                    )
                previous_date = captured
                page_dates.append(captured)
                if (str(row.get("mediaType")).upper() in ("2", "VIDEO")
                        or url.path.lower().endswith((".mp4", ".mov"))):
                    continue
                if since <= captured <= until:
                    photos[identifier] = NordicPhoto(identifier, camera_id, captured, str(url))
            signature = tuple(ids)
            if signature and signature in seen_pages:
                raise NordicError("Nordic repeated a media page; synchronization is incomplete.")
            seen_pages.add(signature)
            # The vendor's gallery feed is "latest" first. Mirror that newest-first
            # contract, verifying monotonic dates as we scan.
            # Stop only strictly before since so equal-time page boundaries survive.
            if last or (page_dates and all(date < since for date in page_dates)):
                return list(photos.values())
        raise NordicError("Nordic media page limit reached; synchronization is incomplete.")

    def download(self, url: str) -> bytes:
        original = _https_url(url)
        address = _public_address(original.host)
        target = original.copy_with(host=address)
        try:
            with _private_request(), self._public_client.stream(
                "GET", target,
                headers={"Host": original.host, "Accept": "image/*", "Connection": "close"},
                extensions={"sni_hostname": original.host},
            ) as response:
                content = _read_bytes(response, MAX_IMAGE_BYTES)
        except httpx.HTTPError:
            raise NordicError("Could not download the Nordic photo.", 503) from None
        if not content:
            raise NordicError("Nordic returned an empty photo.")
        return content
