"""SPYPOINT cloud API client — ported and hardened from the legacy integration.

The endpoints and the host/path photo-URL reconstruction are the genuinely
hard-won knowledge preserved from the old app; everything else (typed DTOs,
401 re-auth, metadata extraction, image download) is new.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from app.core.config import settings
from app.core.logging import get_logger
from app.ingestion.answers import AnswerChanged

log = get_logger(__name__)

SPYPOINT_API = "https://restapi.spypoint.com/api/v3"


class SpypointError(Exception):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class SpypointAuthError(SpypointError):
    """SPYPOINT refused the username or password."""


class SpypointFormatError(AnswerChanged, SpypointError):
    """SPYPOINT's answer has changed format: the parser needs changing (app.ingestion.answers)."""

    provider = "spypoint"

    def __init__(self, message: str, call: str, answer: Any = None) -> None:
        super().__init__(message)
        self._note(call, answer)


# A 429 or 5xx is waited out once when SPYPOINT says how long (Retry-After), up to
# this long; any longer and the fetch gives up until its next run.
RETRY_AFTER_MAX_S = 30

# A camera clock that disagrees this much with SPYPOINT's own receipt time is wrong
# (a reset after a battery swap stamps 1970 or 2020; a bad setting can run ahead).
# Such a frame is placed at its receipt time instead (see _capture_time). "Ahead"
# allows three hours, not one, so a receipt time that turned out to be real UTC
# rather than wall clock (Madrid is at most two hours off) can never move a good frame.
CLOCK_AHEAD = timedelta(hours=3)
CLOCK_BEHIND = timedelta(days=30)


@dataclass
class SpypointCamera:
    spypoint_id: str
    name: str
    battery_pct: int | None = None
    signal_pct: int | None = None
    lat: float | None = None
    lng: float | None = None
    model: str | None = None
    last_report_at: datetime | None = None
    battery_level: str | None = None
    sd_used_mb: int | None = None
    sd_total_mb: int | None = None
    photo_count: int | None = None
    photo_limit: int | None = None
    plan_name: str | None = None
    cycle_end: datetime | None = None
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class SpypointPhoto:
    spypoint_id: str
    captured_at: datetime
    url: str
    tags: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)


def _to_int(*values: Any) -> int | None:
    for v in values:
        if isinstance(v, bool):
            continue
        if isinstance(v, (int, float)):
            if v != v or v in (float("inf"), float("-inf")):  # NaN, which JSON can carry
                continue
            return int(v)
    return None


def _to_float(value: Any) -> float | None:
    """A number SPYPOINT wrote as a number or as text ("57.1"); None for anything else
    ("", "N/A", NaN), which a camera with no position fix sends."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None


def _extract_signal(signal: Any) -> int | None:
    """SPYPOINT signal: int, {percentage}, or {bar, processed:{percentage}}."""
    if isinstance(signal, (int, float)) and not isinstance(signal, bool):
        return _to_int(signal)
    if isinstance(signal, dict):
        processed = signal.get("processed")
        if isinstance(processed, dict):
            pct = _to_int(processed.get("percentage"))
            if pct is not None:
                return pct
        pct = _to_int(signal.get("percentage"))
        if pct is not None:
            return pct
        bar = _to_int(signal.get("bar"))
        if bar is not None:
            return min(100, bar * 20)  # 0..5 bars -> 0..100
    return None


def _extract_battery(status: dict) -> int | None:
    """Active battery %: powerSources[active].percentage → batteries[active] → fallbacks."""
    active = status.get("activePowerSource")
    sources = status.get("powerSources")
    if isinstance(sources, list) and sources:
        idx = active if isinstance(active, int) and 0 <= active < len(sources) else 0
        pct = _to_int((sources[idx] or {}).get("percentage"))
        if pct is not None:
            return pct
    batteries = status.get("batteries")
    if isinstance(batteries, list) and batteries:
        if isinstance(active, int) and 0 <= active < len(batteries):
            return _to_int(batteries[active])
        return _to_int(max(batteries))
    return _to_int(status.get("batteryPercentage"), status.get("battery"))


def _extract_battery_level(status: dict) -> str | None:
    """Coarse battery level (high/medium/low) from the active power source."""
    active = status.get("activePowerSource")
    sources = status.get("powerSources")
    if isinstance(sources, list) and sources:
        idx = active if isinstance(active, int) and 0 <= active < len(sources) else 0
        level = (sources[idx] or {}).get("level")
        if isinstance(level, str):
            return level
    return None


def _extract_memory(status: dict) -> tuple[int | None, int | None]:
    """SD card (used_mb, total_mb) from status.memory {used, size}."""
    mem = status.get("memory")
    if isinstance(mem, dict):
        return _to_int(mem.get("used")), _to_int(mem.get("size"))
    return None, None


def _parse_dt_opt(value: Any) -> datetime | None:
    """Like _parse_dt but returns None (not now()) when absent/unparseable."""
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def _extract_subscription(cam: dict) -> dict:
    """Photo-credit usage for the current billing cycle (SPYPOINT plan)."""
    subs = cam.get("subscriptions")
    s = subs[0] if isinstance(subs, list) and subs else {}
    s = s if isinstance(s, dict) else {}
    plan = s.get("plan") if isinstance(s.get("plan"), dict) else {}
    return {
        "photo_count": _to_int(s.get("photoCount")),
        "photo_limit": _to_int(s.get("photoLimit"), plan.get("photoCountPerMonth")),
        "plan_name": plan.get("name"),
        "cycle_end": _parse_dt_opt(s.get("endDateBillingCycle") or s.get("monthEndBillingCycle")),
    }


def _extract_coords(cam: dict) -> tuple[float | None, float | None]:
    """Coordinates may be a list of {position:[lng,lat]} / {latitude,longitude} entries."""
    coords = cam.get("coordinates") or []
    if isinstance(coords, list) and coords:
        first = coords[0]
        if isinstance(first, dict):
            pos = first.get("position")
            if isinstance(pos, list) and len(pos) == 2:
                lat, lng = _to_float(pos[1]), _to_float(pos[0])  # [lng, lat]
                if lat is not None and lng is not None:
                    return lat, lng
            lat, lng = _to_float(first.get("latitude")), _to_float(first.get("longitude"))
            if lat is not None and lng is not None:
                return lat, lng
    return None, None


def _parse_dt(value: Any, tz: ZoneInfo | None = None) -> datetime | None:
    """Parse a SPYPOINT photo timestamp, or None if it cannot be trusted.

    SPYPOINT reports ``originDate`` as the camera's own wall clock with a ``Z``
    stapled on: a photo stamped 10:30 by the camera arrives as ``10:30:00.000Z``
    whatever the camera's clock is set to. Taking that ``Z`` at face value shifted
    every capture by the estate's UTC offset (two hours in summer), which is what
    the gallery, notifications and hour histograms then displayed. When ``tz`` is
    given, a zero-offset or naive value is read as a wall time in that zone and
    converted to real UTC. A genuine non-zero offset is trusted as written.

    This used to fall back to datetime.now(), silently stamping a photo with the
    moment it happened to sync. Every number in the product is a function of *when*
    an animal was seen — hour histograms, peak windows, which night a detection
    belongs to — so an invented timestamp corrupts all of them. A photo with no
    usable capture time is dropped and logged: missing data is recoverable,
    invented data is not.
    """
    if value in (None, ""):
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if tz is None:
        return parsed
    offset = parsed.utcoffset()
    if offset is None or not offset:
        return parsed.replace(tzinfo=tz).astimezone(timezone.utc)
    return parsed.astimezone(timezone.utc)


def _capture_time(photo: dict, tz: ZoneInfo) -> datetime | None:
    """When the camera fired, or when SPYPOINT got the photo if the camera's clock is off.

    originDate is the camera's own clock, which a battery swap can reset to 1970 or
    2020 and a bad setting can run ahead of. One such frame used to sit on top of
    the strip as "Last seen" for months, or stretch a camera's history back years.
    SPYPOINT's own `date` is when the photo reached it: a capture later than that is
    impossible, and one more than a month earlier is a clock that was never set.
    """
    origin = _parse_dt(photo.get("originDate"), tz)
    received = _parse_dt(photo.get("date"), tz) or _parse_dt(photo.get("createdAt"), tz)
    if origin is None:
        return received
    if received is not None and not (
        received - CLOCK_BEHIND <= origin <= received + CLOCK_AHEAD
    ):
        log.warning("spypoint.camera_clock_ignored", photo=str(photo.get("id") or ""),
                    origin=origin.isoformat(), received=received.isoformat())
        return received
    return origin


def wall_clock_cursor(when: datetime, tz: ZoneInfo) -> str:
    """Express a real instant in SPYPOINT's ``dateEnd`` convention (camera wall clock + Z)."""
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(tz).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _extract_tags(photo: dict) -> list[str]:
    tags = photo.get("tags")
    if isinstance(tags, list):
        return [str(t) for t in tags]
    tag = photo.get("tag")
    if isinstance(tag, str) and tag:
        return [tag]
    return []


def _retry_after(resp: httpx.Response) -> float | None:
    """Seconds to wait before one more try, when SPYPOINT is busy and says how long."""
    if resp.status_code != 429 and resp.status_code < 500:
        return None
    try:
        seconds = float(resp.headers.get("retry-after", ""))
    except ValueError:
        return None
    return seconds if 0 <= seconds <= RETRY_AFTER_MAX_S else None


class SpypointClient:
    def __init__(
        self, username: str, password: str, timeout: float = 30.0,
        camera_timezone: str | None = None, wait_when_busy: bool = True,
    ) -> None:
        # A person waiting on "Check and connect" can't sit through SPYPOINT's "busy,
        # come back in 30 s": the tunnel gives up on a request after 100 s and the
        # phone hears only that the server isn't answering. The scheduled sync waits.
        self._wait_when_busy = wait_when_busy
        self._username = username
        self._password = password
        # The zone the cameras' clocks are set to; SPYPOINT timestamps are wall
        # times in it, not UTC (see _parse_dt).
        self.camera_tz = ZoneInfo(camera_timezone or settings.estate_timezone)
        self._token: str | None = None
        self._client = httpx.Client(timeout=timeout)

    # ── auth ────────────────────────────────────────────────
    @property
    def token(self) -> str | None:
        """The sign-in in use, kept by the fetch for next time (sync._keep)."""
        return self._token

    def use_token(self, token: str) -> None:
        """Carry on with a sign-in kept from an earlier fetch instead of signing in;
        SPYPOINT refusing it (401) signs in afresh (_request)."""
        self._token = token

    def login(self) -> str:
        if not self._username or not self._password:
            raise SpypointError("SPYPOINT credentials are not configured")

        def post() -> httpx.Response:
            return self._client.post(
                f"{SPYPOINT_API}/user/login",
                json={"username": self._username, "password": self._password},
                headers={"Content-Type": "application/json", "Accept": "application/json"},
            )

        resp = post()
        wait = _retry_after(resp) if self._wait_when_busy else None
        if wait is not None:  # busy: wait as long as asked, once, then try again
            log.info("spypoint.retry_after", status=resp.status_code, seconds=wait)
            time.sleep(wait)
            resp = post()
        if resp.status_code in (400, 401, 403):
            raise SpypointAuthError(f"login refused: HTTP {resp.status_code}", resp.status_code)
        if resp.status_code != 200:
            raise SpypointError(f"login failed: HTTP {resp.status_code}", resp.status_code)
        try:
            answer = resp.json()
        except ValueError:
            raise SpypointFormatError("login response is not JSON", "login",
                                      resp.content) from None
        token = answer.get("token") if isinstance(answer, dict) else None
        if not token:
            raise SpypointFormatError("login response missing token", "login", answer)
        self._token = token
        return token

    def _auth_headers(self) -> dict[str, str]:
        if not self._token:
            self.login()
        return {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {self._token}",
        }

    def _request(self, method: str, path: str, *, json: Any = None) -> httpx.Response:
        url = f"{SPYPOINT_API}{path}"
        resp = self._client.request(method, url, json=json, headers=self._auth_headers())
        if resp.status_code == 401:  # token expired → re-auth once
            log.info("spypoint.reauth")
            self._token = None
            resp = self._client.request(method, url, json=json, headers=self._auth_headers())
        wait = _retry_after(resp)
        if wait is not None:  # busy: wait as long as asked, once, then try again
            log.info("spypoint.retry_after", status=resp.status_code, seconds=wait)
            time.sleep(wait)
            resp = self._client.request(method, url, json=json, headers=self._auth_headers())
        if resp.status_code >= 400:
            raise SpypointError(f"{method} {path} -> HTTP {resp.status_code}", resp.status_code)
        return resp

    # ── cameras ─────────────────────────────────────────────
    def list_cameras(self) -> list[SpypointCamera]:
        resp = self._request("GET", "/camera/all")
        try:
            data = resp.json()
        except ValueError as e:
            raise SpypointFormatError("camera list is not JSON", "cameras", resp.text) from e
        if not isinstance(data, list):
            data = data.get("cameras", []) if isinstance(data, dict) else []
        cameras: list[SpypointCamera] = []
        skipped: list[Any] = []
        why = ""
        for cam in data:
            try:
                cameras.append(self._parse_camera(cam))
            except (ValueError, TypeError, AttributeError, KeyError, OverflowError) as e:
                # One camera with a value no reader expects must not stop the others
                # (nor the login that lists them): it is left out and said once.
                log.warning("spypoint.camera_skipped", error=f"{type(e).__name__}: {e}",
                            camera=str(cam.get("id") or cam.get("_id") or "")
                            if isinstance(cam, dict) else "")
                skipped.append(cam)
                why = why or f"{type(e).__name__}: {e}"
        if skipped and not cameras:  # none could be read: the format has changed
            raise SpypointFormatError(
                f"no camera in the list could be read ({why})", "cameras", skipped[0])
        return cameras

    @staticmethod
    def _parse_camera(cam: dict) -> SpypointCamera:
        cid = str(cam.get("id") or cam.get("_id") or "")
        config = cam.get("config") or {}
        status = cam.get("status") or {}
        name = config.get("name") or cam.get("name") or cid
        battery = _extract_battery(status)
        signal = _extract_signal(status.get("signal"))
        lat, lng = _extract_coords(status if status.get("coordinates") else cam)
        model = status.get("model") or config.get("model") or cam.get("model")
        sd_used, sd_total = _extract_memory(status)
        sub = _extract_subscription(cam)
        return SpypointCamera(
            spypoint_id=cid, name=name, battery_pct=battery, signal_pct=signal,
            lat=lat, lng=lng, model=model,
            last_report_at=_parse_dt_opt(status.get("lastUpdate")),
            battery_level=_extract_battery_level(status),
            sd_used_mb=sd_used, sd_total_mb=sd_total,
            photo_count=sub["photo_count"], photo_limit=sub["photo_limit"],
            plan_name=sub["plan_name"], cycle_end=sub["cycle_end"],
            raw=cam,
        )

    # ── photos ──────────────────────────────────────────────
    def date_cursor(self, when: datetime) -> str:
        """``dateEnd`` value for paging backward from a real instant."""
        return wall_clock_cursor(when, self.camera_tz)

    def list_photos(
        self, camera_id: str, *, limit: int = 100, date_end: str | None = None
    ) -> list[SpypointPhoto]:
        body = {
            "camera": [camera_id],
            # dateEnd is in the same wall-clock convention as the photo timestamps;
            # callers paging by a real instant go through date_cursor().
            "dateEnd": date_end or "2100-01-01T00:00:00.000Z",
            "favorite": False,
            "hd": False,
            "limit": limit,
        }
        data = self._request("POST", "/photo/all", json=body).json()
        photos = data.get("photos", []) if isinstance(data, dict) else []
        result = []
        skipped = 0
        for p in photos:
            pid = str(p.get("id") or p.get("_id") or "")
            # originDate is when the camera fired; `date` is closer to when SPYPOINT
            # received it. Cellular cameras batch-upload when signal returns, so
            # preferring `date` can manufacture a dawn "peak window" out of a late
            # delivery. Capture time first, receipt time only as a fallback.
            captured_at = _capture_time(p, self.camera_tz)
            if captured_at is None:
                skipped += 1
                continue
            result.append(
                SpypointPhoto(
                    spypoint_id=pid,
                    captured_at=captured_at,
                    url=self.photo_url(p),
                    tags=_extract_tags(p),
                    raw=p,
                )
            )
        if skipped:
            log.warning("spypoint.photos_without_timestamp", camera=camera_id, skipped=skipped)
        return result

    @staticmethod
    def photo_url(photo: dict) -> str:
        for key in ("large", "medium", "small"):
            obj = photo.get(key) or {}
            if obj.get("host") and obj.get("path"):
                return f"https://{obj['host']}/{obj['path']}"
        return photo.get("url") or photo.get("originUrl") or ""

    def download(self, url: str) -> bytes:
        resp = self._client.get(url)
        resp.raise_for_status()
        return resp.content

    def close(self) -> None:
        self._client.close()
