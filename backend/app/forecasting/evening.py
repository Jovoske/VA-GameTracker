"""The evening's wind on the map, half hour by half hour.

/map/tonight says what the wind does at one moment, the sit's. But a calm evening turns:
at 16:00 the slopes in the sun draw air up them, at 18:00 the shaded ones already drain,
and by 19:00 the valleys run. This is the same picture (the air over the land, every
stand's verdict, the scent-safe ground) for every half hour, so the map can be slid
through the evening and a hunter sees when the wind goes wrong at a stand, and which
way it comes from by then.

- **The same answers.** Every step is judged by what judges the sit (wind_verdict,
  thermal.estate_regime, bedding.safe_ground). On the hour it is the forecast's own hour,
  as on the week's strip; on the half hour it is halfway between two.
- **From well before sunset**, with the sun still on the slopes, to midnight. Once that
  is close, on for a few hours: somebody still out at 23:00 wants to see what comes, not
  what was.
- **Kept until something changes**: the evening moves on, a stand or the bedding is
  moved, the hill shape is loaded, a newer forecast comes. Kept packed (gzip), because it
  is a megabyte of numbers for a phone with one bar of signal.
"""
from __future__ import annotations

import base64
import gzip
import json
import math
import threading
from datetime import UTC, datetime, time, timedelta
from zoneinfo import ZoneInfo

import numpy as np
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.enrichment.weather import forecast_hours
from app.forecasting import bedding, thermal
from app.forecasting.conditions import clock, release, sunrise_after, sunset_of, wind_verdict
from app.forecasting.exposure import current_night
from app.forecasting.wind_week import fingerprint
from app.i18n import current
from app.models import Stand

STEP = timedelta(minutes=30)
BEFORE = timedelta(hours=2, minutes=30)  # of the sunset: the sun still on the slopes
AFTER = timedelta(hours=3)               # and at least this long after it (June)
AHEAD = timedelta(hours=3)               # what somebody out late still sees coming
LONGEST = timedelta(hours=10)

_CACHE: dict[tuple, bytes] = {}
_GUARD = threading.Lock()


def moments(now: datetime) -> list[datetime]:
    """The half hours of tonight's evening, on the estate's clock."""
    tz = ZoneInfo(settings.estate_timezone)
    night = current_night(now)
    sunset = sunset_of(night) or datetime.combine(night, time(20), tzinfo=tz)
    midnight = datetime.combine(night + timedelta(days=1), time(0), tzinfo=tz)

    def up(at: datetime) -> datetime:
        step = STEP.total_seconds()
        return datetime.fromtimestamp(math.ceil(at.timestamp() / step) * step, UTC)

    end = up(max([midnight, sunset + AFTER, *([now + AHEAD] if now > sunset else [])]))
    start = max(up(sunset - BEFORE) - STEP, end - LONGEST)
    return [start + k * STEP for k in range(int((end - start) / STEP) + 1)]


def _weather(hours: dict, at: datetime) -> dict | None:
    """The forecast at a moment: its own hour, or halfway between two. None without one."""
    s = int(at.timestamp())
    near = [hours.get(s)] if s % 3600 == 0 else [hours.get(s - s % 3600),
                                                 hours.get(s - s % 3600 + 3600)]
    if any(w is None or w.get("wind_dir_deg") is None or w.get("wind_speed_kmh") is None
           for w in near):
        return None
    clouds = [w["cloud_cover_pct"] for w in near if w.get("cloud_cover_pct") is not None]
    cloud = sum(clouds) / len(clouds) if clouds else None
    if len(near) == 1:
        return {"wind_dir_deg": near[0]["wind_dir_deg"],
                "wind_speed_kmh": near[0]["wind_speed_kmh"], "cloud_cover_pct": cloud}
    # As arrows, not as numbers: halfway between 350 and 10 degrees is north. The speed is
    # the hours' own, or a wind that turns round would be read as one that drops.
    e, n = (sum(w["wind_speed_kmh"] * f(math.radians(w["wind_dir_deg"])) for w in near)
            for f in (math.sin, math.cos))
    turned = math.degrees(math.atan2(e, n)) % 360.0 if math.hypot(e, n) > 1e-6 else None
    return {"wind_dir_deg": near[0]["wind_dir_deg"] if turned is None else round(turned, 1),
            "wind_speed_kmh": round(sum(w["wind_speed_kmh"] for w in near) / 2, 1),
            "cloud_cover_pct": cloud}


def _packed(field: dict | None) -> dict | None:
    """A step's wind field (thermal.wind_field) in a tenth of the room: a byte for each
    number, the eastward ones first, times `scale`. On a calm evening that is exactly what
    it was; the harder it blows, the coarser, and by less than anybody could feel."""
    if field is None:
        return None
    numbers = np.array([field["e"], field["n"]])
    scale = max(1, math.ceil(np.abs(numbers).max() / 127))
    return {**{k: v for k, v in field.items() if k not in ("e", "n")}, "scale": scale,
            "bytes": base64.b64encode(np.rint(numbers / scale).astype(np.int8).tobytes()).decode()}


def _step(db: Session, stands: list[Stand], squares: list, at: datetime, w: dict,
          now: datetime) -> dict:
    air = {"when": at, "wind_dir_deg": w["wind_dir_deg"],
           "wind_speed_kmh": w["wind_speed_kmh"], "cloud_pct": w["cloud_cover_pct"]}
    cond = {**w, "wind_at": at.isoformat(), "wind_now": False}
    safe, field = bedding.safe_ground(db, **air), thermal.wind_field(db, **air)
    judged = {(c["lat"], c["lon"]): "s" if c["safe"] else "r" for c in safe["cells"]}
    return {
        "at": at.isoformat(), "at_local": clock(at),
        "wind_dir_deg": w["wind_dir_deg"], "wind_speed_kmh": w["wind_speed_kmh"],
        "airflow": thermal.estate_regime(db, lat=settings.estate_lat, lon=settings.estate_lon,
                                         **air),
        "wind_field": _packed(field),
        "stands": {str(s.id): wind_verdict(db, s, cond, now=now) for s in stands},
        # One letter for each of `squares`: s safe, r scent reaches bedding, - no call.
        "safe": "".join(judged.get((lat, lon), "-") for lat, lon in squares),
        "safe_status": safe["status"],
    }


def evening(db: Session, *, now: datetime | None = None) -> bytes:
    """The whole evening as gzipped JSON: {"night", "sunset", "sunrise", "squares": [[lat,
    lon]], "steps": [...], "forecast_fetched_at", "forecast_stale"}. A half hour with no
    forecast is left out, so no steps at all is no forecast."""
    now = now or datetime.now(UTC)
    whole = moments(now)
    rests_on = fingerprint(db, None)
    night = current_night(now)
    # The forecast with no database connection held while Open-Meteo answers (K-04).
    release(db)
    forecast = forecast_hours(settings.estate_lat, settings.estate_lon, night, 2,
                              tz=settings.estate_timezone)
    fetched = forecast["fetched_at"]
    key = (whole[0], whole[-1], rests_on, fetched, forecast["stale"], current())
    with _GUARD:
        hit = _CACHE.get(key)
    if hit is not None:
        return hit
    stands = list(db.scalars(select(Stand).order_by(Stand.name)).all())
    squares = bedding.squares(db)
    sunset, sunrise = sunset_of(night), sunrise_after(night)
    steps = [_step(db, stands, squares, at, w, now) for at in whole
             if (w := _weather(forecast["hours"], at))]
    made = gzip.compress(json.dumps({
        "night": night.isoformat(),
        "sunset": sunset.isoformat() if sunset else None,
        "sunrise": sunrise.isoformat() if sunrise else None,
        "squares": squares, "steps": steps,
        "forecast_fetched_at": fetched.isoformat() if fetched else None,
        "forecast_stale": forecast["stale"],
    }, ensure_ascii=False, separators=(",", ":")).encode(), 6)
    with _GUARD:
        # One evening at a time, in the languages it is read in.
        for old in [k for k in _CACHE if k[:5] != key[:5]]:
            del _CACHE[old]
        _CACHE[key] = made
    return made
