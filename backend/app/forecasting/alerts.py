"""Alerts — notable events worth surfacing: recent sightings of the animals that
matter, a flat battery, and a usually-busy camera gone quiet.

This is the in-app feed on Tonight, recomputed on every read, so it is kept cheap:
it never works out the plan again (the plan and its "Cameras not sending" card come
from the forecast, which Tonight already has). Push to phones lives in
app.notifications: it announces new sightings per species as they are classified,
filtered by what each person asked to hear about.
"""
from __future__ import annotations

import math

from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.forecasting.changes import quiet_cameras, usual
from app.forecasting.exposure import current_night
from app.i18n import day_month, species_name, t
from app.models import Camera, Species


def _ago(dt: datetime | None, now: datetime) -> str:
    """"just now", "5 min ago", "3 h ago", "2 d ago": as the app writes an age
    (frontend/src/i18n/format.ts ago), in the same words and with the same rounding."""
    if dt is None:
        return t("ago.unknown")
    if _minutes(dt, now) < 2:
        return t("ago.just_now")
    return t("ago.ago", span=_dur(dt, now))


def _minutes(dt: datetime, now: datetime) -> int:
    """Whole minutes since `dt`, never below nothing: a camera whose clock runs ahead
    (left on summer time after the clocks go back) stamps photos in the future, which
    read "-40 min ago" (G-23)."""
    return max(0, _round((now - dt).total_seconds() / 60))


def _round(x: float) -> int:
    """Half up, as JavaScript's Math.round (Python's round() takes 2.5 to 2)."""
    return math.floor(x + 0.5)


def _dur(dt: datetime, now: datetime) -> str:
    """Bare duration ("9 d", "5 h", "32 min"), rounded as the app rounds one."""
    mins = _minutes(dt, now)
    if mins < 60:
        return t("ago.m", n=mins)
    hrs = _round(mins / 60)
    if hrs < 24:
        return t("ago.h", n=hrs)
    return t("ago.d", n=_round(hrs / 24))


def compute_alerts(db: Session) -> list[dict]:
    from app.forecasting.visits import visit_rows

    now = datetime.now(UTC)
    alerts: list[dict] = []
    # A retired camera is in a drawer: nothing it did or didn't see is news.
    cams = db.scalars(select(Camera).where(Camera.retired_at.is_(None))).all()
    cam_ids = [c.id for c in cams]

    # 1. Recent sightings of the animals marked as the ones that matter (last 48h),
    # in visits: a boar that sat in front of the camera for twenty minutes came once.
    # Hidden species and photos marked "nothing in it" are not sightings.
    v = visit_rows(start=now - timedelta(hours=48), camera_ids=cam_ids)
    rows = db.execute(
        select(Species.id, Species.common_name, func.count(), func.max(v.c.last_at))
        .select_from(v)
        .join(Species, Species.id == v.c.species_id)
        .where(Species.is_priority.is_(True), Species.hidden.is_(False))
        .group_by(Species.id, Species.common_name)
        .order_by(func.count().desc(), Species.common_name)
    ).all()
    for sid, name, cnt, last in rows[:4]:
        alerts.append({
            "type": "sighting", "severity": "info", "title": species_name(sid, name),
            "text": t("feed.seen", n=int(cnt), ago=_ago(last, now)),
        })

    # 2. Camera faults the plan's own "Cameras not sending" card can't say: a flat
    # battery on a camera still sending. A camera that is offline, out of credits,
    # silent or whose photos are not coming in is on that card already, with its
    # reason, and a login that stopped is named in the line above the plan (with the
    # way to Settings), so none of them is listed here a second or third time (J-12).
    from app.health import camera_health
    from app.ingestion.logins import camera_logins

    login_states = camera_logins(db, cams, now)
    for c in cams:
        if camera_health(c, now, login_states.get(c.id))["status"] == "low_battery":
            alerts.append({
                "type": "camera", "severity": "warn",
                "title": t("feed.battery_title", camera=c.name),
                "text": t("feed.battery", pct=c.battery_pct),
            })

    # 3. Pattern break: a usually-busy camera whose last few WATCHED nights had no
    # visit. Only a night the camera was demonstrably watching counts as quiet, so a
    # flat battery or a backlog of unchecked photos is never "the animals left". The
    # rule is the Changed line's own (changes.quiet_cameras): it used to be a total
    # over the month here and a nightly median there, so Tonight could say "Nothing
    # changed" beside "Puente quiet" (G-23).
    quiet = quiet_cameras(db, tonight=current_night(now))
    for c in cams:
        q = quiet.get(c.id)
        if q is None:
            continue
        last = q["last_seen"]
        since = t("feed.since", day=day_month(last)) if last else ""
        # `camera` lets Tonight leave it out when its "Changed" line is already
        # about this camera, rather than say it twice.
        alerts.append({
            "type": "quiet", "severity": "warn", "title": t("feed.quiet_title", camera=c.name),
            "camera": c.name,
            "text": t("feed.quiet", n=q["silent"], since=since, usual=usual(q["usual"])),
        })

    return alerts
