"""Per-sighting weather from Open-Meteo at the photo's REAL capture time.

This is the direct fix for the legacy bug where every sighting was stamped with
the weather at processing time instead of when the animal was photographed.
"""
from __future__ import annotations

import math
import threading
import time
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx

from app.core.logging import get_logger

log = get_logger(__name__)

ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
HOURLY = (
    "temperature_2m,relative_humidity_2m,surface_pressure,wind_speed_10m,"
    "wind_gusts_10m,wind_direction_10m,precipitation,cloud_cover"
)
_FIELDS = {
    "temp_c": "temperature_2m",
    "humidity_pct": "relative_humidity_2m",
    "pressure_hpa": "surface_pressure",
    "wind_speed_kmh": "wind_speed_10m",
    "wind_gust_kmh": "wind_gusts_10m",
    "wind_dir_deg": "wind_direction_10m",
    "rain_mm": "precipitation",
    "cloud_cover_pct": "cloud_cover",
}
# What warms and cools each hillside (forecasting/flow.py), of a forecast only: the archive
# has these under other names, and a photo's weather doesn't need them. The sun's two are
# what it gives at that hour; Open-Meteo's plain ones are the mean of the hour before.
SUN_AND_SKY = (
    "cloud_cover_low,cloud_cover_mid,cloud_cover_high,direct_normal_irradiance_instant,"
    "diffuse_radiation_instant,temperature_120m,soil_moisture_0_to_1cm"
)
_SKY_FIELDS = {
    "cloud_low_pct": "cloud_cover_low",
    "cloud_mid_pct": "cloud_cover_mid",
    "cloud_high_pct": "cloud_cover_high",
    "sun_wm2": "direct_normal_irradiance_instant",
    "sky_wm2": "diffuse_radiation_instant",
    "temp_120m_c": "temperature_120m",
    "soil_wet": "soil_moisture_0_to_1cm",
}
# If Open-Meteo ever drops one of them it says no to the whole question, and the wind must
# not go with it: then it is asked for the plain forecast, and for these again a day later.
ASK_AGAIN_SECONDS = 24 * 3600
_no_sky_until = 0.0


# One day's hourly data per (lat, lng, day, archive or forecast), so a backfill of
# many photos from the same camera-day makes a single Open-Meteo call instead of one
# per photo. Each entry is (fetched_at, monotonic time fetched, hourly).
#
# An archive day never changes and is kept. A forecast day does: it used to be kept
# for the life of the server too, so at dusk Tonight, the map and a reservation all
# read whatever forecast the first request after midnight had fetched (audit F-03,
# G-08, J-07). A forecast copy older than FORECAST_TTL_SECONDS is fetched again; if
# that fails, the old copy is served (marked stale, with when it was fetched) rather
# than nothing, so the wind doesn't vanish when the link drops at dusk.
_DAY_CACHE: dict = {}
FORECAST_TTL_SECONDS = 30 * 60
# A forecast copy older than this is not served even when nothing newer can be had.
STALE_LIMIT_SECONDS = 24 * 3600

# Weather is looked up while photos are stored and on every Tonight, map and
# reservation, so a slow Open-Meteo held all of them back by its timeout. A short
# timeout, and after a failure no calls for a while: photos are stored without
# weather, and the end of every fetch fills it in once Open-Meteo answers again
# (enrich.refill_unavailable); Tonight serves its last good forecast.
TIMEOUT_SECONDS = 5
CONNECT_SECONDS = 3
TIMEOUT = httpx.Timeout(TIMEOUT_SECONDS, connect=CONNECT_SECONDS)
PAUSE_AFTER_FAILURE_SECONDS = 600
# The pauses, until when (monotonic), each for what failed: the archive and the
# forecast are two services, and an old photo's archive lookup failing during a
# backfill used to stop tonight's forecast too (R4BE-3). A refusal (4xx) is about
# the day asked for, not the service, so it pauses that day only.
_down_until: dict = {}
# What the last fetch of each day's data came to, and each service's: a copy is
# "stale" (no newer forecast could be had) only after a fetch failed, never just
# because a refresh is on the wire.
_FAILED: set = set()

# One fetch per day's data at a time: sixteen phones opening Tonight at dusk as the
# forecast expires make one call, not sixteen. The others serve the copy they have,
# or wait for this one when they have none.
_FETCHING: dict = {}
_FETCHING_GUARD = threading.Lock()


def _lock_for(key) -> threading.Lock:
    with _FETCHING_GUARD:
        return _FETCHING.setdefault(key, threading.Lock())


def _fresh(entry, recent: bool, ahead: float = 0.0) -> bool:
    """Whether a copy is still new, and will be `ahead` seconds from now."""
    return not recent or time.monotonic() - entry[1] < FORECAST_TTL_SECONDS - ahead


def _paused(*which) -> bool:
    now = time.monotonic()
    return any(now < _down_until.get(w, 0.0) for w in which)


def _refused(e: Exception) -> bool:
    """A 4xx other than "slow down": Open-Meteo answered, and said no to this day."""
    status = getattr(getattr(e, "response", None), "status_code", None)
    return isinstance(status, int) and 400 <= status < 500 and status != 429


def _ask_forecast(params: dict) -> dict:
    """A forecast's hourly answer, with the sun and the sky in it where they can be had."""
    global _no_sky_until
    if time.monotonic() >= _no_sky_until:
        try:
            resp = httpx.get(FORECAST_URL, params={**params, "hourly": f"{HOURLY},{SUN_AND_SKY}"},
                             timeout=TIMEOUT)
            resp.raise_for_status()
            return resp.json().get("hourly", {})
        except Exception as e:
            if not _refused(e):
                raise
            refused = e
    else:
        refused = None
    resp = httpx.get(FORECAST_URL, params={**params, "hourly": HOURLY}, timeout=TIMEOUT)
    resp.raise_for_status()
    if refused is not None:
        # The same question without them was fine, so it was them.
        log.warning("weather.sun_and_sky_refused", error=str(refused))
        _no_sky_until = time.monotonic() + ASK_AGAIN_SECONDS
    return resp.json().get("hourly", {})


def _fetch_day_hourly(lat: float, lng: float, day: str, recent: bool, tz: str) -> tuple:
    """(hourly, fetched_at, stale) for one day; ({}, None, False) when there is none."""
    key = (lat, lng, day, recent, tz)
    service = "forecast" if recent else "archive"
    had = _DAY_CACHE.get(key)
    if had is not None and _fresh(had, recent):
        return had[2], had[0], False
    if had is not None and time.monotonic() - had[1] >= STALE_LIMIT_SECONDS:
        had = None  # too old to serve, even for want of anything newer

    def fallback():
        # The last good forecast, marked stale, rather than no wind at all.
        return (had[2], had[0], True) if had is not None else ({}, None, False)

    if _paused(service, key):
        return fallback()
    lock = _lock_for(key)
    # Somebody else is fetching it: serve the copy there is, or wait for theirs.
    got = (lock.acquire(timeout=TIMEOUT_SECONDS + CONNECT_SECONDS + 1) if had is None
           else lock.acquire(blocking=False))
    if not got:
        if had is None:
            return {}, None, False
        # At most one fetch older than a fresh copy: only an old copy if the last
        # try failed. Several phones opening Tonight at dusk while the forecast is
        # refreshed were all told "No newer forecast" while Open-Meteo was fine.
        return had[2], had[0], key in _FAILED or service in _FAILED
    try:
        now_had = _DAY_CACHE.get(key)
        if now_had is not None and now_had is not had and _fresh(now_had, recent):
            return now_had[2], now_had[0], False  # fetched while this one waited
        if _paused(service, key):
            return fallback()
        params = {
            "latitude": lat, "longitude": lng, "hourly": HOURLY,
            "timezone": tz, "start_date": day, "end_date": day,
            # Instants, not wall-clock strings: on the night the clocks go back the
            # two 02:00-03:00 hours are two different hours (audit F-22).
            "timeformat": "unixtime",
        }
        try:
            if recent:
                hourly = _ask_forecast(params)
            else:
                resp = httpx.get(ARCHIVE_URL, params=params, timeout=TIMEOUT)
                resp.raise_for_status()
                hourly = resp.json().get("hourly", {})
        except Exception as e:
            log.warning("weather.fetch_failed", service=service, error=str(e))
            # The pause is the failure's cache: nobody waits on this service (or,
            # for a refusal, this day) again until it is over.
            which = key if _refused(e) else service
            if len(_down_until) > 1024:
                _down_until.clear()
                _FAILED.clear()
            _down_until[which] = time.monotonic() + PAUSE_AFTER_FAILURE_SECONDS
            _FAILED.add(which)
            return fallback()
        if len(_DAY_CACHE) > 8192:
            _DAY_CACHE.clear()
            _FAILED.clear()
        fetched_at = datetime.now(UTC)
        _DAY_CACHE[key] = (fetched_at, time.monotonic(), hourly)
        _FAILED.discard(key)
        _FAILED.discard(service)
        return hourly, fetched_at, False
    finally:
        lock.release()
        with _FETCHING_GUARD:
            if not lock.locked():
                _FETCHING.pop(key, None)


def _split_days(hourly: dict, tz: str) -> dict:
    """{day: that day's hourly}, from an answer covering several days: each hour goes
    to its own day on the estate's clock, as a one-day answer has it."""
    zone = ZoneInfo(tz)
    days: dict = {}
    for i, t in enumerate(hourly.get("time") or []):
        if isinstance(t, int | float) and not isinstance(t, bool):
            days.setdefault(datetime.fromtimestamp(t, zone).date().isoformat(), []).append(i)
    return {
        day: {field: [_nth(arr, i) for i in idx]
              for field, arr in hourly.items() if isinstance(arr, list)}
        for day, idx in days.items()
    }


def _nth(arr, i: int):
    return arr[i] if arr and i < len(arr) else None


def forecast_hours(
    lat: float, lng: float, first: date, days: int, tz: str = "Europe/Madrid",
    ahead: float = 0.0,
) -> dict:
    """Every forecast hour of `days` days from `first` (the estate's days), for the
    hour-by-hour wind of the week (forecasting/wind_week.py).

    One Open-Meteo call for the days that need it, not one per day, kept in the same
    day copies weather_at reads: Tonight's wind at the sit and the hour it falls in
    on the week's strip come from the same forecast. What can't be had is served as
    weather_at serves it: the last good copy, marked stale; a day with none has no
    hours. `ahead`: fetch it already if it would be old in so many seconds, for whoever
    has something to work out from it before anybody asks (thermal.make_ready).

    {"hours": {unix seconds: {field: value}}, "fetched_at": when the oldest copy used
    was fetched (aware) or None, "stale": whether any of it is an old copy kept
    because Open-Meteo didn't answer}.
    """
    lat, lng = round(lat, 4), round(lng, 4)
    wanted = [(first + timedelta(days=d)).isoformat() for d in range(days)]
    keys = {d: (lat, lng, d, True, tz) for d in wanted}

    def missing() -> list[str]:
        return [d for d in wanted
                if not (_DAY_CACHE.get(keys[d]) and _fresh(_DAY_CACHE[keys[d]], True, ahead))]

    lock_key = ("days", lat, lng, wanted[0], days, tz)
    if missing() and not _paused("forecast", lock_key):
        lock = _lock_for(lock_key)
        # Somebody else is fetching the week: serve the copies there are, or wait for
        # theirs when there are none.
        have_any = any(keys[d] in _DAY_CACHE for d in wanted)
        got = (lock.acquire(blocking=False) if have_any
               else lock.acquire(timeout=TIMEOUT_SECONDS + CONNECT_SECONDS + 1))
        if got:
            try:
                todo = missing()  # fetched while this one waited
                if todo and not _paused("forecast", lock_key):
                    _fetch_days(lat, lng, todo, keys, tz, lock_key)
            finally:
                lock.release()
                with _FETCHING_GUARD:
                    if not lock.locked():
                        _FETCHING.pop(lock_key, None)

    hours: dict = {}
    oldest: datetime | None = None
    stale = False
    for d in wanted:
        had = _kept(keys[d])
        if had is None:
            continue
        if not _fresh(had, True) and _FAILED & {keys[d], "forecast", lock_key}:
            stale = True
        if oldest is None or had[0] < oldest:
            oldest = had[0]
        hours.update(_by_hour(had[2], _FIELDS))
    return {"hours": hours, "fetched_at": oldest, "stale": stale}


def _kept(key) -> tuple | None:
    had = _DAY_CACHE.get(key)
    return None if had is None or time.monotonic() - had[1] >= STALE_LIMIT_SECONDS else had


def _by_hour(hourly: dict, fields: dict) -> dict:
    """{unix seconds: {field: value}} of a day's answer."""
    return {int(t): {key: _nth(hourly.get(field), i) for key, field in fields.items()}
            for i, t in enumerate(hourly.get("time") or [])
            if isinstance(t, int | float) and not isinstance(t, bool)}


def kept_hours(lat: float, lng: float, first: date, days: int, tz: str = "Europe/Madrid") -> dict:
    """The forecast hours already here for `days` days from `first`, the sun and the sky
    among them: {unix seconds: {field: value}}. Never asks Open-Meteo, so whoever has just
    been given a wind gets the rest of the very same forecast."""
    lat, lng = round(lat, 4), round(lng, 4)
    hours: dict = {}
    for d in range(days):
        had = _kept((lat, lng, (first + timedelta(days=d)).isoformat(), True, tz))
        if had is not None:
            hours.update(_by_hour(had[2], {**_FIELDS, **_SKY_FIELDS}))
    return hours


def between(hours: dict, at: datetime) -> dict | None:
    """The forecast's wind and cloud at a moment, from hours as forecast_hours gives them:
    its own hour, or in between two. None without one."""
    s = at.timestamp()
    hour = int(s // 3600) * 3600
    f = (s - hour) / 3600.0
    near = [(hours.get(hour), 1.0 - f)] + ([(hours.get(hour + 3600), f)] if f else [])
    if any(w is None or w.get("wind_dir_deg") is None or w.get("wind_speed_kmh") is None
           for w, _ in near):
        return None
    clouds = [(w["cloud_cover_pct"], part) for w, part in near
              if w.get("cloud_cover_pct") is not None]
    cloud = (sum(c * part for c, part in clouds) / sum(part for _, part in clouds)
             if clouds else None)
    first = near[0][0]
    if len(near) == 1:
        return {"wind_dir_deg": first["wind_dir_deg"],
                "wind_speed_kmh": first["wind_speed_kmh"], "cloud_cover_pct": cloud}
    # As arrows, not as numbers: halfway between 350 and 10 degrees is north. The speed is
    # the hours' own, or a wind that turns round would be read as one that drops.
    e, n = (sum(part * w["wind_speed_kmh"] * turn(math.radians(w["wind_dir_deg"]))
                for w, part in near) for turn in (math.sin, math.cos))
    turned = math.degrees(math.atan2(e, n)) % 360.0 if math.hypot(e, n) > 1e-6 else None
    return {"wind_dir_deg": first["wind_dir_deg"] if turned is None else round(turned, 1),
            "wind_speed_kmh": round(sum(part * w["wind_speed_kmh"] for w, part in near), 1),
            "cloud_cover_pct": cloud}


def _fetch_days(lat: float, lng: float, todo: list[str], keys: dict, tz: str, which) -> None:
    """One call for the days from todo[0] to todo[-1], each kept as its own day."""
    params = {
        "latitude": lat, "longitude": lng,
        "timezone": tz, "start_date": todo[0], "end_date": todo[-1],
        "timeformat": "unixtime",
    }
    try:
        split = _split_days(_ask_forecast(params), tz)
    except Exception as e:
        log.warning("weather.fetch_failed", service="forecast", days=len(todo), error=str(e))
        # A refusal is about the days asked for (too far ahead), not the service:
        # Tonight's own forecast goes on being asked for.
        paused = which if _refused(e) else "forecast"
        _down_until[paused] = time.monotonic() + PAUSE_AFTER_FAILURE_SECONDS
        _FAILED.add(paused)
        return
    if len(_DAY_CACHE) > 8192:
        _DAY_CACHE.clear()
        _FAILED.clear()
    fetched_at = datetime.now(UTC)
    for day, hourly in split.items():
        if day in keys:
            _DAY_CACHE[keys[day]] = (fetched_at, time.monotonic(), hourly)
            _FAILED.discard(keys[day])
    if split:
        _FAILED.discard("forecast")
        _FAILED.discard(which)


def weather_at(lat: float, lng: float, when: datetime, tz: str = "Europe/Madrid") -> dict:
    """The hour nearest `when`. A forecast answer also says when it was fetched
    (`fetched_at`) and whether it is an old copy served because Open-Meteo didn't
    answer (`stale`)."""
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    local = when.astimezone(ZoneInfo(tz))
    # Archive lags ~5 days; use the forecast endpoint for recent captures.
    recent = (datetime.now(UTC) - when).days < 5
    hourly, fetched_at, stale = _fetch_day_hourly(
        round(lat, 4), round(lng, 4), local.date().isoformat(), recent, tz
    )
    if not hourly:
        return {"source": "unavailable"}
    idx = _closest_hour_index(hourly.get("time", []), local)
    if idx is None:
        return {"source": "unavailable"}
    out: dict = {"source": "open-meteo-forecast" if recent else "open-meteo-archive"}
    for key, field in _FIELDS.items():
        arr = hourly.get(field) or []
        out[key] = arr[idx] if idx < len(arr) else None
    if recent:
        out["fetched_at"] = fetched_at.isoformat() if fetched_at else None
        out["stale"] = stale
    return out


def _closest_hour_index(times: list, when: datetime) -> int | None:
    """The hour nearest `when`. Unix seconds (timeformat=unixtime) are matched on
    the instant; local ISO strings (an older answer) on the wall clock, which gives
    both passes of 02:00-03:00 on the night the clocks go back the same hour."""
    wall = when.replace(tzinfo=None)
    best_i: int | None = None
    best_diff: float | None = None
    for i, t in enumerate(times):
        if isinstance(t, int | float) and not isinstance(t, bool):
            if when.tzinfo is None:
                continue
            diff = abs(t - when.timestamp())
        else:
            try:
                ts = datetime.fromisoformat(t)
            except (TypeError, ValueError):
                continue
            diff = abs((ts - wall).total_seconds())
        if best_diff is None or diff < best_diff:
            best_i, best_diff = i, diff
    return best_i
