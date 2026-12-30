"""Camera routes — list (with location), images, sync/backfill/scan, review, map placement."""
import unicodedata
import uuid
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, aliased

from app import geo, jobs, spots
from app.api.deps import get_current_admin, get_current_user
from app.api.refusal import Refusal
from app.api.routes_map import seen_mark
from app.api.routes_photos import _items, after_cursor, last_taken_first
from app.api.visibility import HIDDEN_ANIMAL, SHOWN_EMPTY, VISIBLE_ANIMAL, team_sees
from app.core.db import get_db
from app.forecasting.exposure import current_night, night_key_start
from app.health import camera_health
from app.i18n import localize, species_name, t
from app.ingestion.logins import camera_logins
from app.models import Camera, CameraView, Detection, Image, Species, User

router = APIRouter(prefix="/cameras", tags=["cameras"])


# ── background jobs ───────────────────────────────────────────
# The Docker build queued these to Celery; the native build has no broker. The buttons
# start `pipeline.py` as a process of its own (app.jobs.spawn), under the same lock
# as the scheduled runs, so the AI models never load into the web server and a press
# can never overlap the 15-min sync.
FETCH_REQUEST = "fetch_request"  # app_settings: when the Check button last asked
# How long a requested check reads as "running" before its process has taken the lock.
REQUEST_GRACE = timedelta(minutes=2)


def _pipeline_busy() -> bool:
    return jobs.holder("pipeline") is not None


# What a job that holds the photo fetch up is doing, in words, by its lock's owner.
BUSY_WITH = {
    "reid": "busy.reid",
    "plan": "busy.plan",
    "score": "busy.score",
    "scan": "busy.scan",
    "deploy": "busy.deploy",
}


def busy_with(owner: str | None) -> str:
    """"looking for repeat visitors": what the job holding the lock is doing."""
    return t(BUSY_WITH.get(owner or "", "busy.other"))


def _busy_words() -> str:
    """Why a one-off can't start now, in words: what holds the lock."""
    holder = jobs.holder("pipeline")
    what = t("busy.fetch") if holder is None or holder.owner in jobs.FETCH_MODES else (
        busy_with(holder.owner))
    return t("busy.try_later", what=what)


def _lock_started() -> datetime | None:
    """When the run holding the pipeline lock began, or None when nothing holds it."""
    return jobs.busy_since("pipeline")


def _start(db: Session, mode: str, *args: str) -> None:
    """Start a pipeline job, or say in words that it could not be started."""
    if not jobs.spawn(mode, *args):
        raise HTTPException(503, t("cameras.start_failed"))


# How long a camera's photos take to reach the app: the middle one of its last
# UPLOAD_SAMPLE that say when they were received (FTP and email), with at least
# UPLOAD_MIN_PHOTOS of them. A clock an hour slow shows as photos an hour late, which
# the import can't tell from a slow upload; one ahead is put right there (audit H-17).
UPLOAD_SAMPLE = 50
UPLOAD_MIN_PHOTOS = 5


def _upload_delays(db: Session, camera_ids: list) -> dict:
    """Minutes from capture to receipt, per camera, the median of its recent photos."""
    if not camera_ids:
        return {}
    lag = func.extract("epoch", Image.received_at - Image.captured_at) / 60
    recent = (
        select(Image.camera_id, lag.label("lag"), func.row_number().over(
            partition_by=Image.camera_id, order_by=Image.received_at.desc()).label("n"))
        # A photo filed at its receipt time (no camera time to go on) says nothing.
        .where(Image.camera_id.in_(camera_ids), Image.received_at.is_not(None),
               Image.received_at != Image.captured_at)
        .subquery()
    )
    rows = db.execute(
        select(recent.c.camera_id, func.percentile_cont(0.5).within_group(recent.c.lag),
               func.count())
        .where(recent.c.n <= UPLOAD_SAMPLE)
        .group_by(recent.c.camera_id)
    ).all()
    return {cam: round(median) for cam, median, n in rows if n >= UPLOAD_MIN_PHOTOS}


# A photo with no file yet is one of a camera's "not shown" this long: as far back as
# a fetch still asks the provider for it (ingestion.sync.LOOKBACK).
NO_FILE_DAYS = 62


def _not_shown(db: Session, camera_ids: list, now: datetime) -> dict:
    """What each camera sent that none of its lists show, for an admin: the photos
    held back as nothing but hidden animals, by the animal they were named as, and
    how many recent photos have no file yet (a download still being tried, or given
    up on).

    A photo the species model names as a hidden animal is in no list and no count,
    so a camera could send three mouflon and its card show nothing new, with nothing
    to say why. Photos of people and vehicles are an admin's too, and Photos counts
    those ("People & vehicles").
    """
    out: dict = {cid: {"hidden": [], "no_file": 0} for cid in camera_ids}
    if not camera_ids:
        return out
    n = func.count(func.distinct(Image.id))
    # Under other names: HIDDEN_ANIMAL asks about the photo's sightings itself.
    seen, animal = aliased(Detection), aliased(Species)
    for cid, sid, name, count in db.execute(
        select(Image.camera_id, animal.id, animal.common_name, n)
        .join(seen, seen.image_id == Image.id)
        .join(animal, animal.id == seen.species_id)
        .where(Image.camera_id.in_(camera_ids), Image.original_path.isnot(None),
               HIDDEN_ANIMAL, animal.hidden.is_(True))
        .group_by(Image.camera_id, animal.id, animal.common_name)
        .order_by(n.desc(), animal.common_name)
    ):
        out[cid]["hidden"].append(
            {"species_id": sid, "name": species_name(sid, name), "count": int(count)})
    for cid, count in db.execute(
        select(Image.camera_id, func.count(Image.id))
        .where(Image.camera_id.in_(camera_ids), Image.original_path.is_(None),
               Image.captured_at >= now - timedelta(days=NO_FILE_DAYS))
        .group_by(Image.camera_id)
    ):
        out[cid]["no_file"] = int(count)
    return out


@router.get("")
def list_cameras(
    user: User = Depends(get_current_user), db: Session = Depends(get_db)
) -> list[dict]:
    """The estate's cameras, each with its photo counts as the strip shows them.

    The strip lists `animal_count` + `unchecked_count` photos: the checked ones with
    an animal in them (not only a hidden animal, with a picture), and the ones the AI
    has not checked yet (or couldn't), which are often grass, so they are counted
    apart (for an admin; the team's are only those the detector has looked at for
    people and the species model hasn't named yet). `empty_count` is the "nothing in
    it" ones "Show empty photos" brings up.
    They used to be every frame minus the empty ones, so hidden rabbits and frames
    not checked yet counted as animals, and it took four queries a camera; now it is
    one for them all.

    `not_shown` is what the camera sent that none of those hold (_not_shown), for an
    admin; null for everyone else.
    """
    rows = db.scalars(
        select(Camera).where(Camera.estate_id == user.estate_id).order_by(Camera.name)
    ).all()
    now = datetime.now(UTC)
    login_states = camera_logins(db, rows, now)
    has_file = Image.original_path.isnot(None)
    counts = {r.camera_id: r for r in db.execute(
        select(
            Image.camera_id,
            func.max(Image.captured_at).label("last"),
            func.count(Image.id).label("count"),
            func.count(Image.id).filter(
                has_file, Image.is_empty_frame.is_(False), VISIBLE_ANIMAL).label("animals"),
            # For all but an admin, not a frame the AI hasn't looked at yet: the strip
            # leaves those out too (visibility.team_sees).
            func.count(Image.id).filter(
                has_file, Image.is_empty_frame.is_(None), VISIBLE_ANIMAL, team_sees(user),
            ).label("unchecked"),
            # Not a frame of people or vehicles: those are an admin's, in Photos.
            func.count(Image.id).filter(has_file, SHOWN_EMPTY).label("empty"),
        )
        .where(Image.camera_id.in_([c.id for c in rows]))
        .group_by(Image.camera_id)
    ).all()}
    delays = _upload_delays(db, [c.id for c in rows])
    not_shown = _not_shown(db, [c.id for c in rows], now) if user.role == "admin" else {}
    out = []
    for c in rows:
        n = counts.get(c.id)
        last, count = (n.last, n.count) if n else (None, 0)
        animals, unchecked, empty = (n.animals, n.unchecked, n.empty) if n else (0, 0, 0)
        lat = float(c.lat) if c.lat is not None else None
        lng = float(c.lon) if c.lon is not None else None
        out.append({
            "id": str(c.id), "name": c.name, "battery_pct": c.battery_pct,
            "provider_name": c.provider_name or c.name,
            "name_is_custom": c.name_is_custom,
            "can_rename": user.role in {"admin", "member"},
            "battery_level": c.battery_level,
            "signal_pct": c.signal_pct, "model": c.model, "active": c.active,
            "retired_at": c.retired_at,
            # False: a place an earlier camera stood, with its photos and no camera
            # fetched into it now (spots.move_to_new_spot).
            "has_device": spots.has_device(c),
            "last_sync_at": c.last_sync_at, "last_capture": last,
            "last_report_at": c.last_report_at,
            "photo_count": c.photo_count, "photo_limit": c.photo_limit,
            "plan_name": c.plan_name, "cycle_end": c.cycle_end,
            "sd_used_mb": c.sd_used_mb, "sd_total_mb": c.sd_total_mb,
            "image_count": count, "empty_count": empty, "animal_count": animals,
            "unchecked_count": unchecked,
            "not_shown": not_shown.get(c.id),
            "sightings": animals,
            "lat": lat, "lng": lng,
            # Minutes its photos take to arrive (FTP and email cameras), or None.
            "upload_delay_min": delays.get(c.id),
            "health": camera_health(c, now, login_states.get(c.id)),
        })
    return out


class CameraNameBody(BaseModel):
    # Explicit null restores the latest provider name; omission is not a reset.
    name: str | None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if any(unicodedata.category(char) in {"Cc", "Cf", "Cs"} for char in value):
            raise ValueError(t("cameras.name_hidden_chars"))
        value = value.strip()
        if not 1 <= len(value) <= 100:
            raise ValueError(t("cameras.name_length"))
        return value


@router.patch("/{camera_id}/name")
def rename_camera(
    camera_id: uuid.UUID,
    body: CameraNameBody,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    if user.role not in {"admin", "member"}:
        raise HTTPException(403, t("cameras.rename_forbidden"))
    camera = db.scalar(select(Camera).where(
        Camera.id == camera_id, Camera.estate_id == user.estate_id,
    ).with_for_update().execution_options(populate_existing=True))
    if camera is None:
        raise HTTPException(404, t("cameras.not_found"))
    # Local imports have no vendor label, so retain their initial name as default.
    if not camera.provider_name:
        camera.provider_name = camera.name
    name = camera.provider_name if body.name is None else body.name
    # Two cameras with one name merge into one row wherever sightings are counted by
    # camera, and nobody can tell which "Feeder" a photo came from (audit I-26).
    taken = db.scalar(select(Camera.id).where(
        Camera.estate_id == user.estate_id, Camera.id != camera.id,
        func.lower(Camera.name) == name.lower(),
    ).limit(1))
    if taken is not None:
        # Going back to the vendor's name too: two SPYPOINTs called "SPYPOINT" are the
        # same trap as two cameras a hunter called "Feeder".
        raise HTTPException(409, t("cameras.name_taken" if body.name is not None
                                   else "cameras.name_taken_reset", name=name))
    camera.name = name
    camera.name_is_custom = body.name is not None
    db.commit()
    return {
        "id": str(camera.id), "name": camera.name,
        "provider_name": camera.provider_name,
        "name_is_custom": camera.name_is_custom, "can_rename": True,
    }


class RetireBody(BaseModel):
    retired: bool


@router.patch("/{camera_id}/retired")
def retire_camera(
    camera_id: uuid.UUID,
    body: RetireBody,
    user: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """Retire a camera that was taken down, or bring it back. Admins only.

    Retired, it is left out of tonight's plan, the alerts, Insights and the track
    record, instead of topping Tonight for weeks on what it saw before it went in a
    drawer (audit K-01). Its photos stay in Photos, and its login keeps fetching.
    """
    camera = db.scalar(select(Camera).where(
        Camera.id == camera_id, Camera.estate_id == user.estate_id,
    ))
    if camera is None:
        raise HTTPException(404, t("cameras.not_found"))
    if body.retired and camera.retired_at is None:
        camera.retired_at = datetime.now(UTC)
    elif not body.retired and camera.retired_at is not None:
        camera.retired_at = None
        db.commit()
        # Back in the plan: its nights are counted again from where they stood.
        from app.forecasting.exposure import recompute_camera_nights

        recompute_camera_nights(db, camera_id=camera.id)
    db.commit()
    return {"id": str(camera.id), "name": camera.name, "retired_at": camera.retired_at}


def _own_camera(db: Session, user: User, camera_id: uuid.UUID) -> Camera:
    camera = db.scalar(select(Camera).where(
        Camera.id == camera_id, Camera.estate_id == user.estate_id,
    ).with_for_update().execution_options(populate_existing=True))
    if camera is None:
        raise HTTPException(404, t("cameras.not_found"))
    return camera


def _name_free(db: Session, user: User, name: str, *but: uuid.UUID) -> None:
    taken = db.scalar(select(Camera.id).where(
        Camera.estate_id == user.estate_id, Camera.id.not_in(but),
        func.lower(Camera.name) == name.lower(),
    ).limit(1))
    if taken is not None:
        raise HTTPException(409, t("cameras.name_taken", name=name))


def _fetch_held():
    """The fetch's lock, so no photo is stored for a camera while its rows change."""
    lock = jobs.try_acquire("pipeline", "cameras")
    if lock is None:
        raise HTTPException(409, _busy_words())
    return lock


class MovedBody(CameraNameBody):
    # The first day at the new spot. The old spot is called `name` from now, or it is
    # where the camera `replaced_by` now stands, under that camera's name.
    moved_on: date
    name: str | None = None
    replaced_by: uuid.UUID | None = None
    together: bool = False     # `replaced_by` stood at the old spot beside this camera


@router.post("/{camera_id}/moved")
def camera_moved(
    camera_id: uuid.UUID,
    body: MovedBody,
    user: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """The camera stands at another spot from a day on. Admins only.

    What it saw before that day stays with the old spot, under the name given, out
    of tonight's plan; the camera starts again at the new one under the name it has
    (app.spots). Without this the new spot was judged on the old one's animals.
    """
    if body.replaced_by == camera_id:
        raise HTTPException(409, t("cameras.replaces_itself"))
    if body.replaced_by is None and body.name is None:
        raise HTTPException(422, t("cameras.name_length"))
    with _fetch_held():
        ids = sorted({camera_id, body.replaced_by} - {None})
        rows = {i: _own_camera(db, user, i) for i in ids}
        camera, other = rows[camera_id], rows.get(body.replaced_by)
        if not spots.has_device(camera):
            raise HTTPException(409, t("cameras.no_device", name=camera.name))
        if body.moved_on > current_night():
            raise HTTPException(422, t("cameras.moved_future"))
        if not spots.photos_before(db, camera, body.moved_on):
            raise HTTPException(409, t("cameras.moved_nothing_before", name=camera.name))
        if other is not None:
            if not spots.has_device(other):
                raise HTTPException(409, t("cameras.no_device", name=other.name))
            if not body.together and spots.stood_elsewhere(
                    db, other, night_key_start(body.moved_on)):
                raise _stood_together(other, camera)
            old_name = other.name
        else:
            old_name = body.name
            _name_free(db, user, old_name, camera.id)
        # Both cameras keep the name they have. Only when the old spot is given the
        # camera's very name does the camera go back to what it calls itself.
        keeps = old_name.lower() != camera.name.lower()
        if not keeps:
            own = spots.device_name(camera)
            if own.lower() == old_name.lower():
                raise HTTPException(409, t("cameras.moved_same_name", name=own))
            _name_free(db, user, own, *ids)
        new = spots.move_to_new_spot(db, camera, body.moved_on, old_name, keep_name=keeps)
        if other is not None:
            spots.take_over_spot(db, other, camera)
        return {"old": {"id": str(camera.id), "name": camera.name},
                "camera": {"id": str(new.id), "name": new.name}}


class ReplacesBody(BaseModel):
    spot_id: uuid.UUID
    together: bool = False     # the camera stood at the spot beside its earlier one


def _stood_together(camera: Camera, spot: Camera) -> Refusal:
    """`camera` has photos from when `spot` still had its own camera. Two cameras do
    stand at one waterhole for a while, or it stood somewhere else then, and only
    whoever hung them knows which: the app asks (`together`) rather than guess. It
    refused outright at first, and an admin with two cameras on one waterhole could
    not make the second the spot's camera (14 December 2026)."""
    return Refusal(409, "stood_together", t(
        "cameras.replaces_earlier", name=camera.name, spot=spot.name))


@router.post("/{camera_id}/replaces")
def camera_replaces(
    camera_id: uuid.UUID,
    body: ReplacesBody,
    user: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """The camera stands where an earlier one stood. Admins only.

    Its photos join that spot's, which gets the camera and comes back into the plan
    under the spot's name; the camera's own row is gone (app.spots).
    """
    if body.spot_id == camera_id:
        raise HTTPException(409, t("cameras.replaces_itself"))
    with _fetch_held():
        # Both rows, locked in one order whichever way two requests name them.
        first, second = sorted((camera_id, body.spot_id))
        rows = {c.id: c for c in (_own_camera(db, user, first), _own_camera(db, user, second))}
        camera, spot = rows[camera_id], rows[body.spot_id]
        if not spots.has_device(camera):
            raise HTTPException(409, t("cameras.no_device", name=camera.name))
        if spots.has_device(spot):
            raise HTTPException(409, t("cameras.spot_in_use", name=spot.name))
        if not body.together and spots.stood_elsewhere(db, camera, spots.last_photo(db, spot)):
            raise _stood_together(camera, spot)
        kept = spots.take_over_spot(db, camera, spot)
        return {"id": str(kept.id), "name": kept.name}


@router.post("/{camera_id}/seen")
def mark_seen(
    camera_id: uuid.UUID,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """You opened this camera: its photos so far are no longer new to you.

    Any signed-in role, viewers included: it records what this person has looked
    at, not anything about the camera. What it records is the newest arrival or
    check stamp among the camera's photos, not the time now, so a photo a running
    sync is still storing, or one the detector hasn't passed yet, counts as new
    once it shows (routes_map.seen_mark).
    """
    camera = db.scalar(select(Camera.id).where(
        Camera.id == camera_id, Camera.estate_id == user.estate_id,
    ))
    if camera is None:
        raise HTTPException(404, t("cameras.not_found"))
    stmt = pg_insert(CameraView).values(
        user_id=user.id, camera_id=camera_id, seen_at=seen_mark(camera_id),
    )
    seen_at = db.scalar(
        stmt.on_conflict_do_update(
            index_elements=[CameraView.user_id, CameraView.camera_id],
            set_={"seen_at": stmt.excluded.seen_at},
        ).returning(CameraView.seen_at)
    )
    db.commit()
    return {"camera_id": str(camera_id), "seen_at": seen_at}


@router.post("/sync")
def trigger_sync(
    user: Annotated[User, Depends(get_current_user)], db: Annotated[Session, Depends(get_db)],
) -> dict:
    """"Check for new photos": members and admins (audit C-09, E-09). It is harmless
    to ask twice: the pipeline lock serves one fetch at a time, and one with nothing
    new is quick. Viewers wait for the fetch every 15 minutes."""
    if user.role not in {"admin", "member"}:
        raise HTTPException(403, t("cameras.check_viewer"))
    # `since` is what the Check button waits for: a fetch summary started after it
    # is this check's result; an older one is somebody else's.
    holder = jobs.holder("pipeline")
    if holder is not None and holder.owner in jobs.FETCH_MODES:
        return {"status": "busy", "since": holder.started,
                "note": t("cameras.check_running")}
    if jobs.holder("fetchqueue") is not None:
        asked = jobs.read_note(db, FETCH_REQUEST).get("at")
        return {"status": "queued", "since": asked,
                "note": t("cameras.check_asked")}
    since = datetime.now(UTC)
    if holder is None:
        _start(db, "sync")
        jobs.note(db, FETCH_REQUEST, at=since)
        return {"status": "started", "since": since}
    # Something else holds the fetch up (Look for repeats, tonight's plan): the fetch
    # waits for it and runs the moment it ends. It used to say "Already checking"
    # although no fetch had been asked for, and none came.
    _start(db, "sync", "queued")
    jobs.note(db, FETCH_REQUEST, at=since)
    return {"status": "queued", "since": since,
            "note": t("cameras.check_queued", what=busy_with(holder.owner))}


@router.post("/backfill")
def trigger_backfill(
    _: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
    months: Annotated[int, Query(ge=1, le=24)] = 13,
) -> dict:
    if _pipeline_busy():
        return {"status": "busy", "note": _busy_words()}
    _start(db, "backfill", str(months))
    jobs.note(db, FETCH_REQUEST, at=datetime.now(UTC))
    return {"status": "started", "months": months}


@router.post("/scan")
def trigger_scan(
    _: Annotated[User, Depends(get_current_admin)], db: Annotated[Session, Depends(get_db)],
) -> dict:
    if _pipeline_busy():
        return {"status": "busy", "note": _busy_words()}
    _start(db, "scan")
    return {"status": "started"}


@router.get("/sync/status")
def sync_status(_: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """Where the latest photo fetch is: running, identifying (photos in, the detector
    looking at them) or its result, with the logins that need attention in words."""
    from app.ingestion.fetch import latest_run

    row = latest_run(db)
    asked = jobs.read_note(db, FETCH_REQUEST).get("at")
    asked = datetime.fromisoformat(asked) if asked else None
    if not _pipeline_busy() and asked is not None and (
        # Queued behind another job, which has just ended: it takes the lock next.
        jobs.holder("fetchqueue") is not None
        or datetime.now(UTC) - asked < REQUEST_GRACE
    ) and (row is None or row.started_at is None or row.started_at < asked):
        # Asked for, and its process is still starting: not yet anyone's result.
        return {"status": "running", "started_at": asked}
    if _pipeline_busy():
        started = _lock_started()
        details = (row.details or {}) if row is not None else {}
        if (
            row is not None and started is not None
            and details.get("stage") == "identifying"
            and row.started_at >= started - timedelta(seconds=5)
        ):
            return {
                "status": "identifying", "result": row.status,
                "images_downloaded": row.images_downloaded, "started_at": row.started_at,
                "problems": _said(details.get("problems")),
            }
        return {"status": "running", "started_at": started}
    if row is None:
        return {"status": "never"}
    details = dict(row.details or {})
    problems = _said(details.get("problems"))
    if details.get("ai_error"):
        details["ai_error"] = localize(details["ai_error"])
    return {
        "status": row.status, "images_downloaded": row.images_downloaded,
        "started_at": row.started_at, "finished_at": row.finished_at,
        "error": "; ".join(f"{p['label']}: {p['error']}" for p in problems) or row.error,
        "problems": problems,
        "details": details,
    }


def _said(problems: list | None) -> list[dict]:
    """A run's problems ({"label", "error"}, kept in English) in the reader's language."""
    return [{**p, "label": localize(p.get("label")), "error": localize(p.get("error"))}
            for p in problems or []]


class LocationBody(BaseModel):
    # Finite and on the planet: one camera at latitude 1000 took the map down for
    # everyone (audit B-08).
    lat: float = Field(ge=-90, le=90, allow_inf_nan=False)
    lng: float = Field(ge=-180, le=180, allow_inf_nan=False)


def _location_out(cam: Camera) -> dict:
    return {
        "id": str(cam.id), "lat": cam.lat, "lng": cam.lon,
        "location_is_custom": cam.location_is_custom,
        "provider_location": cam.provider_lat is not None and cam.provider_lon is not None,
    }


def _camera_for_update(db: Session, user: User, camera_id: uuid.UUID) -> Camera:
    cam = db.scalar(select(Camera).where(
        Camera.id == camera_id, Camera.estate_id == user.estate_id,
    ).with_for_update().execution_options(populate_existing=True))
    if cam is None:
        raise HTTPException(404, t("cameras.not_found"))
    return cam


@router.put("/{camera_id}/location")
def set_location(
    camera_id: uuid.UUID,
    body: LocationBody,
    user: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """Place the camera by hand, admins only as on the map. It stays there: the
    provider's GPS no longer moves it at the next sync (audit B-09, E-16), until
    someone asks for the camera's own position again (DELETE)."""
    if not geo.plausible_position(body.lat, body.lng):
        raise HTTPException(422, t("cameras.off_map"))
    cam = _camera_for_update(db, user, camera_id)
    cam.lat, cam.lon = body.lat, body.lng
    cam.location_is_custom = True
    db.commit()
    return _location_out(cam)


@router.delete("/{camera_id}/location")
def use_provider_location(
    camera_id: uuid.UUID,
    user: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """Back to the position the camera itself last reported (SPYPOINT's GPS), and
    follow it from now on, as for a camera nobody placed."""
    cam = _camera_for_update(db, user, camera_id)
    if cam.provider_lat is None or cam.provider_lon is None:
        raise HTTPException(409, t("cameras.no_own_position"))
    cam.lat, cam.lon = cam.provider_lat, cam.provider_lon
    cam.location_is_custom = False
    db.commit()
    return _location_out(cam)


@router.get("/{camera_id}/images")
def camera_images(
    camera_id: uuid.UUID,
    limit: int = Query(40, ge=1, le=300),
    include_empty: bool = False,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    before: Annotated[datetime | None, Query(description="the last photo's time")] = None,
    before_id: Annotated[uuid.UUID | None, Query(description="the last photo's id")] = None,
) -> list[dict]:
    """The camera's photos, newest first; empties too with `include_empty`. Older ones
    a page at a time with the last photo's time and id (`before`, `before_id`).

    `label` is the photo's name as Photos and Animals write it: its surest sighting
    of a species that isn't hidden (routes_photos._items). This page used to build
    its own ("Boar ♂", "Red Deer herd (3)") from whichever sighting came last.
    """
    # A photo with no picture yet (still to download) has nothing to show.
    q = select(Image).where(Image.camera_id == camera_id, Image.original_path.isnot(None))
    # Photos of nothing but hidden species never show; empties only on request; and a
    # frame with a person or a vehicle in it never does (Photos' admin-only filter).
    q = q.where(or_(SHOWN_EMPTY, VISIBLE_ANIMAL) if include_empty else VISIBLE_ANIMAL)
    # Nor, for all but an admin, one the AI hasn't looked at yet: it could be one.
    q = q.where(team_sees(user))
    q = after_cursor(q, before, before_id)
    rows = db.scalars(q.order_by(Image.captured_at.desc(), Image.id.desc()).limit(limit)).all()
    rows = last_taken_first(db, rows, cut=len(rows) == limit)
    cam_name = db.scalar(select(Camera.name).where(Camera.id == camera_id))
    items = _items(db, [
        SimpleNamespace(id=i.id, captured_at=i.captured_at, camera_id=camera_id, name=cam_name)
        for i in rows
    ])
    out = []
    for i, it in zip(rows, items, strict=True):
        named = it["species_id"] is not None
        out.append({
            "id": str(i.id),
            "captured_at": i.captured_at,
            "file_url": f"/api/images/{i.id}/file" if i.original_path else None,
            # None while nobody has named it ("checking" says why, when the AI hasn't).
            "label": it["label"] if named else None,
            "species": it["label"] if named else None,  # what an older app reads
            "species_id": it["species_id"],
            "group_size": it["group_size"],
            "fixed_by": it["fixed_by"],
            "is_empty_frame": i.is_empty_frame,
            "reviewed": i.reviewed,
            "animal_conf": i.animal_conf,
            "notes_count": it["notes_count"],
            # "waiting" / "failed" while the AI has not finished with it (checking.photo_states).
            "checking": it["checking"],
        })
    return out
