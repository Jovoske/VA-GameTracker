"""A camera's row is a place, not a device.

The providers know a camera by the device, and so does the fetch: the row with its
SPYPOINT id gets its photos. Carried to another spot, a camera kept its row, and with
it everything it had seen at the old one: MP14 from the waterhole, renamed PL18 and
hung somewhere else, was still "seen on 75 of 133 nights" (13 December 2026).

Two things an admin can say put that right:

- `move_to_new_spot`: the camera stands somewhere else from a day on. Its row stays
  the old place, with what was seen there and no device; the device and the photos
  from that day go to a new row.
- `take_over_spot`: the camera stands where an earlier one stood. Its photos join
  that place's row, which gets the device.

A day here is the night key (06:00 to 06:00, `exposure.night_key_start`): cameras are
moved in daylight, so the night before stays whole at the old place.
"""
from __future__ import annotations

from datetime import UTC, date, datetime

import structlog
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app import geo
from app.forecasting.exposure import night_key_start, recompute_camera_nights
from app.models import (
    Camera,
    CameraNight,
    CameraView,
    EnvSnapshot,
    Forecast,
    Image,
    NotificationPref,
    Stand,
    SyncLog,
)

log = structlog.get_logger()

# What belongs to the device and goes where it goes: its ids, its login, what the
# provider reports about it, and where the fetch of its photos stands.
IDS = ("spypoint_id", "ubox_uid", "nordic_id")
DEVICE = (
    "account_id", "model", "battery_pct", "signal_pct", "battery_level",
    "last_sync_at", "last_report_at", "sd_used_mb", "sd_total_mb",
    "photo_count", "photo_limit", "plan_name", "cycle_end",
    "clock_ahead_min", "clock_ok_photos",
    "photos_listed_to", "photos_gap_from", "photos_gap_to", "fetch_error",
    "provider_lat", "provider_lon",
)


def has_device(camera: Camera) -> bool:
    """Whether a camera is fetched into this row (a login lists it, or an inbox)."""
    return camera.account_id is not None or any(getattr(camera, f) is not None for f in IDS)


def device_name(camera: Camera) -> str:
    """What the camera calls itself, at the provider."""
    return camera.provider_name or camera.name


def photos_before(db: Session, camera: Camera, moved_on: date) -> int:
    return db.scalar(select(func.count(Image.id)).where(
        Image.camera_id == camera.id, Image.captured_at < night_key_start(moved_on))) or 0


def stood_elsewhere(db: Session, camera: Camera, before: datetime | None) -> bool:
    """Whether `camera` has photos from before `before`, when the spot still had its
    own camera: it stood beside that one, or at some other place."""
    if before is None:
        return False
    return db.scalar(select(Image.id).where(
        Image.camera_id == camera.id, Image.captured_at < before).limit(1)) is not None


def last_photo(db: Session, camera: Camera) -> datetime | None:
    return db.scalar(select(func.max(Image.captured_at)).where(Image.camera_id == camera.id))


def _hand_over(db: Session, src: Camera, dst: Camera) -> None:
    """Give `dst` the device `src` has. The ids are unique, so `src` lets go first."""
    ids = {f: getattr(src, f) for f in IDS}
    kept = {f: getattr(src, f) for f in DEVICE}
    failures = dict(src.import_failures or {})
    for f in IDS + DEVICE:
        setattr(src, f, None)
    src.import_failures = {}
    db.flush()
    for f, value in {**ids, **kept}.items():
        setattr(dst, f, value)
    dst.import_failures = failures


def move_to_new_spot(db: Session, camera: Camera, moved_on: date, old_name: str,
                     *, keep_name: bool = True) -> Camera:
    """The camera stands somewhere else from `moved_on`. Returns its new row.

    `camera` stays the old place under `old_name`: its photos up to that day, its
    stands, its spot on the map; no device, and retired, so it is out of tonight's
    plan. The new row has the device, the provider's position and the photos from
    that day, under the name the camera has now: whoever says it moved is looking at
    that name (PL18), wherever it was changed. Only when the old place takes that
    very name (`keep_name` false) does the camera go back to what it calls itself.
    The caller has checked the names and the day.
    """
    cut = night_key_start(moved_on)
    if keep_name:
        name, provider, custom = camera.name, camera.provider_name, camera.name_is_custom
    else:
        name = provider = device_name(camera)
        custom = False
    new = Camera(
        estate_id=camera.estate_id, name=name, provider_name=provider, name_is_custom=custom,
        active=camera.active, altitude_m=None,
    )
    if geo.plausible_position(camera.provider_lat, camera.provider_lon):
        new.lat, new.lon = camera.provider_lat, camera.provider_lon
    camera.name, camera.provider_name, camera.name_is_custom = old_name, old_name, True
    _hand_over(db, camera, new)
    camera.active = False
    if camera.retired_at is None:
        camera.retired_at = datetime.now(UTC)
    db.add(new)
    db.flush()

    moved = db.execute(update(Image).where(
        Image.camera_id == camera.id, Image.captured_at >= cut).values(camera_id=new.id)).rowcount
    db.execute(update(EnvSnapshot).where(
        EnvSnapshot.camera_id == camera.id, EnvSnapshot.observed_at >= cut,
    ).values(camera_id=new.id))
    db.execute(update(SyncLog).where(
        SyncLog.camera_id == camera.id, SyncLog.started_at >= cut).values(camera_id=new.id))
    # What was forecast for the old place on nights the camera was no longer there
    # can't be checked against anything.
    db.execute(delete(Forecast).where(
        Forecast.camera_id == camera.id, Forecast.target_date >= moved_on))
    db.execute(delete(CameraNight).where(
        CameraNight.camera_id == camera.id, CameraNight.night >= moved_on))
    # Nobody has new photos to look at because of the move.
    for view in db.scalars(select(CameraView).where(CameraView.camera_id == camera.id)).all():
        db.add(CameraView(user_id=view.user_id, camera_id=new.id, seen_at=view.seen_at))
    db.commit()
    for row in (camera, new):
        recompute_camera_nights(db, camera_id=row.id)
    log.info("spots.moved", old=str(camera.id), new=str(new.id), day=moved_on.isoformat(),
             photos=moved)
    return new


def take_over_spot(db: Session, camera: Camera, spot: Camera) -> Camera:
    """The camera stands where `spot` was: one row, the place's. Returns it.

    The place keeps its name, its position, its stands and its history; it gets the
    device and every photo of `camera`, whose row is gone. The caller has checked
    that `spot` has no device and that `camera` has one, and has asked whether both
    stood there if their photos overlap.
    """
    spot.provider_name = device_name(camera)
    spot.name_is_custom = spot.name != spot.provider_name
    spot.active, spot.retired_at = camera.active, None
    if spot.lat is None or spot.lon is None:
        spot.lat, spot.lon = camera.lat, camera.lon
        spot.location_is_custom = camera.location_is_custom
    _hand_over(db, camera, spot)

    photos = db.execute(
        update(Image).where(Image.camera_id == camera.id).values(camera_id=spot.id)).rowcount
    # One weather reading a place and moment: the place's own stays.
    taken = select(EnvSnapshot.observed_at).where(EnvSnapshot.camera_id == spot.id)
    db.execute(delete(EnvSnapshot).where(
        EnvSnapshot.camera_id == camera.id, EnvSnapshot.observed_at.in_(taken)))
    # And one forecast a place and night, where both stood there for a while.
    own = select(Forecast.target_date).where(Forecast.camera_id == spot.id)
    db.execute(delete(Forecast).where(
        Forecast.camera_id == camera.id, Forecast.target_date.in_(own)))
    for table in (EnvSnapshot, SyncLog, Forecast, Stand):
        db.execute(update(table).where(table.camera_id == camera.id).values(camera_id=spot.id))
    db.execute(delete(CameraNight).where(CameraNight.camera_id == camera.id))
    seen = {v.user_id: v for v in db.scalars(
        select(CameraView).where(CameraView.camera_id == spot.id)).all()}
    for view in db.scalars(select(CameraView).where(CameraView.camera_id == camera.id)).all():
        mine = seen.get(view.user_id)
        if mine is None:
            db.add(CameraView(user_id=view.user_id, camera_id=spot.id, seen_at=view.seen_at))
        elif view.seen_at and (mine.seen_at is None or view.seen_at > mine.seen_at):
            mine.seen_at = view.seen_at
    db.execute(delete(CameraView).where(CameraView.camera_id == camera.id))
    gone = str(camera.id)
    for pref in db.scalars(select(NotificationPref)).all():
        if gone in (pref.muted_camera_ids or []):
            pref.muted_camera_ids = [c for c in pref.muted_camera_ids if c != gone]
    db.delete(camera)
    db.commit()
    recompute_camera_nights(db, camera_id=spot.id)
    log.info("spots.taken_over", spot=str(spot.id), camera=gone, photos=photos)
    return spot
