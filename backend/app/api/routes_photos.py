"""One feed of every animal photo across every camera in use.

The camera gallery answers "what did PL19 see", the species gallery "where were the
boar". Most evenings the question is just "what came through last night", so this
lists everything newest first, filtered by any mix of animals and cameras, and
leaves out empty frames and hidden species. The team's "Worth a look" photos have
their own strip (highlights), and one photo can be asked for by id, which is what a
push opens.

Frames with a person or a vehicle in them are never in the feed (visibility.PEOPLE).
An admin has them apart, with `people=true`: "People & vehicles" (feature 25). Nor
is a frame the AI hasn't looked at yet, except for an admin (visibility.team_sees).

A photo of nothing but hidden species is in no list. An admin has those apart too,
with `hidden=true` ("Hidden animals"): the species model can name an animal wrongly
as a hidden one, and what nobody can see nobody can put right.
"""
import uuid
from datetime import datetime
from itertools import groupby
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select, tuple_
from sqlalchemy.orm import Session

from app.ai.checking import COULD_NOT_CHECK, NOT_CHECKED_YET, photo_states
from app.ai.grouping import animals_box
from app.api.deps import get_current_user
from app.api.visibility import (
    CAMERA_IN_USE,
    HAS_PERSON,
    HAS_VEHICLE,
    HIDDEN_ANIMAL,
    NO_PEOPLE,
    PEOPLE,
    VISIBLE_ANIMAL,
    team_sees,
)
from app.core.db import get_db
from app.forecasting.model import class_label
from app.i18n import species_name, t
from app.models import Camera, Detection, Image, PhotoNote, Species, User
from app.notes import note_counts, notes_for
from app.people import name_for

router = APIRouter(prefix="/photos", tags=["photos"])


def _csv(value: str | None) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()] if value else []


@router.get("/filters")
def filters(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """The chips: every animal that is not hidden and every camera, with photo counts.

    Counted as the feed shows them: a photo marked "nothing in it" (a false alarm),
    one with a person or a vehicle in it, or one without its file is not one of the
    animal's photos. `people` is how many photos "People & vehicles" has, for an
    admin; null for everyone else, who never sees them. `hidden` likewise: how many
    photos are held back as nothing but hidden animals ("Hidden animals").
    """
    shown = (
        select(Detection.image_id, Detection.species_id)
        .join(Image, Image.id == Detection.image_id)
        .join(Camera, Camera.id == Image.camera_id)
        .where(Image.original_path.isnot(None), Image.is_empty_frame.isnot(True), NO_PEOPLE,
               CAMERA_IN_USE)
        .subquery()
    )
    n_photos = func.count(func.distinct(shown.c.image_id))
    sp_rows = db.execute(
        select(Species.id, Species.common_name, n_photos)
        .outerjoin(shown, shown.c.species_id == Species.id)
        .where(Species.hidden.is_(False))
        .group_by(Species.id, Species.common_name)
        .order_by(n_photos.desc(), Species.common_name)
    ).all()
    # Only cameras still in use: one whose login was removed, or that was retired,
    # has no chip and none of its photos are in the feed (they are kept).
    cam_rows = db.execute(
        select(Camera.id, Camera.name, Camera.active, func.count(Image.id))
        .outerjoin(Image, (Image.camera_id == Camera.id) & VISIBLE_ANIMAL & team_sees(user))
        .where(CAMERA_IN_USE)
        .group_by(Camera.id, Camera.name, Camera.active)
        .order_by(Camera.name)
    ).all()
    people = hidden = None
    if user.role == "admin":
        people, hidden = (
            db.scalar(
                select(func.count(Image.id))
                .join(Camera, Camera.id == Image.camera_id)
                .where(Camera.estate_id == user.estate_id, Image.original_path.isnot(None),
                       apart, CAMERA_IN_USE)
            ) or 0
            for apart in (PEOPLE, HIDDEN_ANIMAL)
        )
    return {
        "people": people,
        "hidden": hidden,
        "species": [
            # Written as every tile and the map write it: "Roe deer", not "Roe Deer".
            {"id": sid, "common_name": species_name(sid, name), "count": int(n)}
            for sid, name, n in sp_rows if n
        ],
        "cameras": [{"id": str(cid), "name": name, "count": int(n), "connected": bool(active)}
                    for cid, name, active, n in cam_rows],
    }


@router.get("")
def feed(
    species: str | None = Query(None, description="Comma-separated species ids; omit for all"),
    cameras: str | None = Query(None, description="Comma-separated camera ids; omit for all"),
    before: datetime | None = Query(None, description="Only photos taken before this instant"),
    before_id: Annotated[uuid.UUID | None, Query(
        description="With `before`: the last photo of the page before (next_before_id)",
    )] = None,
    limit: int = Query(60, ge=1, le=200),
    checked: bool = Query(
        False, description="Only photos the detector has checked and kept, as on the map",
    ),
    people: bool = Query(
        False, description="Admins: the photos with a person or a vehicle in them instead",
    ),
    hidden: Annotated[bool, Query(
        description="Admins: the photos of nothing but hidden animals instead",
    )] = False,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    """Newest first. `next_before` and `next_before_id` page on; null on the last page.

    The page ends at a photo, not a moment: a Suntek burst can stamp three frames
    with one minute, and paging by the time alone skipped whichever of them fell
    past the page break (often the frame that shows the tusks). Asked for with
    `before` alone (an older app), it pages by time as it used to.

    `checked` leaves out frames the detector hasn't reached yet (most turn out
    empty): the camera sheet's strip asks for it so it agrees with the map's photo.
    For all but an admin they are left out anyway until the AI has looked at them
    for people (visibility.team_sees): minutes after a sync.

    `people` lists the frames with a person or a vehicle in them instead, whatever
    else is in them, for an admin only (the animal chips don't apply). Each says
    `has_person` and `has_vehicle`, and its label leads with them.

    `hidden` lists the photos held back because every animal named in them is hidden
    in Settings, for an admin only, each labelled with that animal: where a mouflon
    the species model read as a hidden sheep is found and named (POST
    /images/{id}/species), which puts it back in every list.
    """
    if people and user.role != "admin":
        raise HTTPException(403, t("photos.people_admin_only"))
    if hidden and user.role != "admin":
        raise HTTPException(403, t("photos.hidden_admin_only"))
    apart = PEOPLE if people else HIDDEN_ANIMAL if hidden else None
    species_ids = _csv(species)
    camera_ids = []
    for c in _csv(cameras):
        try:
            camera_ids.append(uuid.UUID(c))
        except ValueError:
            continue

    q = (
        select(Image.id, Image.captured_at, Image.camera_id, Camera.name)
        .join(Camera, Camera.id == Image.camera_id)
        .where(Image.original_path.isnot(None),
               VISIBLE_ANIMAL if apart is None else apart, team_sees(user), CAMERA_IN_USE)
    )
    if apart is not None:
        q = q.where(Camera.estate_id == user.estate_id)
    elif species_ids:
        q = q.where(
            select(Detection.id)
            .where(Detection.image_id == Image.id, Detection.species_id.in_(species_ids))
            .exists()
        )
    if camera_ids:
        q = q.where(Image.camera_id.in_(camera_ids))
    if checked and apart is None:
        q = q.where(Image.is_empty_frame.is_(False))
    q = after_cursor(q, before, before_id)
    rows = db.execute(q.order_by(Image.captured_at.desc(), Image.id.desc()).limit(limit + 1)).all()
    more = len(rows) > limit
    rows = rows[:limit]
    page = last_taken_first(db, rows, more)
    return {
        "items": (people_items(db, page) if people
                  else _items(db, page, hidden_too=apart is not None)),
        **next_cursor(rows, more),
    }


def people_items(db: Session, rows) -> list[dict]:
    """Feed items for frames of people or vehicles: labelled "Person", "Vehicle" or
    "Person and vehicle" first, then the animal when one is named ("Person · Boar"),
    with `has_person` and `has_vehicle`. No team notes: they never go on these."""
    items = _items(db, rows)
    ids = [r.id for r in rows]
    flags = {r[0]: (bool(r[1]), bool(r[2])) for r in db.execute(
        select(Image.id, HAS_PERSON, HAS_VEHICLE).where(Image.id.in_(ids))
    )} if ids else {}
    for item, r in zip(items, rows, strict=True):
        person, vehicle = flags.get(r.id, (False, False))
        who = t(PEOPLE_WORDS[(person, vehicle)])
        item.update(
            label=f"{who} · {item['label']}" if item["species_id"] else who,
            has_person=person, has_vehicle=vehicle, notes_count=0,
        )
    return items


PEOPLE_WORDS = {
    (True, True): "people.person_vehicle", (True, False): "people.person",
    (False, True): "people.vehicle", (False, False): "people.person_or_vehicle",
}


def after_cursor(q, before: datetime | None, before_id: uuid.UUID | None):
    """Photos after the page that ended at (`before`, `before_id`), newest first."""
    if before is None:
        return q
    if before_id is None:
        return q.where(Image.captured_at < before)
    return q.where(tuple_(Image.captured_at, Image.id) < tuple_(before, before_id))


def next_cursor(rows, more: bool) -> dict:
    """Where the next page starts: the last photo of this one, by time and id."""
    last = rows[-1] if more and rows else None
    return {
        "next_before": last.captured_at if last else None,
        "next_before_id": str(last.id) if last else None,
    }


def last_taken_first(db: Session, rows, cut: bool) -> list:
    """A page of photos (newest first, by time and id) with those stamped one moment
    in the order they were taken, the last one first like the rest of the list.

    Suntek stamps minutes, so a whole burst can share one. By id, which is random, its
    photos came in any order, and an animal stepped through or played photo by photo
    walked backwards. The source knows better: when each photo arrived (FTP, email), or
    the source's own id, which counts up (SPYPOINT, Nordic). What it knows nothing
    about stays as it was.

    So does the moment a page break may fall in (`cut`: there are, or may be, more
    photos): the next page carries on from this page's last photo.
    """
    moments = [list(run) for _, run in groupby(rows, key=lambda r: r.captured_at)]
    tied = [r.id for run in (moments[:-1] if cut else moments) if len(run) > 1 for r in run]
    if not tied:
        return list(rows)
    came = {}
    for i in db.execute(select(
        Image.id, Image.camera_id, Image.received_at, Image.spypoint_photo_id,
        Image.nordic_photo_id,
    ).where(Image.id.in_(tied))):
        theirs = i.spypoint_photo_id or i.nordic_photo_id or ""
        came[i.id] = (str(i.camera_id), i.received_at.timestamp() if i.received_at else 0.0,
                      len(theirs), theirs)
    return [
        r for run in moments
        for r in (sorted(run, key=lambda r: came[r.id], reverse=True)
                  if all(r.id in came for r in run) else run)
    ]


def _items(db: Session, rows, hidden_too: bool = False) -> list[dict]:
    """Feed items for rows of (id, captured_at, camera_id, name), labelled the way
    every tile is: the photo's surest sighting of a species that is not hidden, or
    "Animal" when nobody has named it. `checking` is "waiting" or "failed" while the
    AI has not finished with it, and the label says so. `notes_count` marks the
    team's notes on it. `fixed_by` names the hunter who said what it is (the photo
    viewer's "Wrong?"), when one did. `animal_box` is where the animals stand in it,
    for a small copy that shows them (grouping.animals_box). With `hidden_too` a hidden
    species names the photo like any other: the admin's "Hidden animals" says what each
    was taken for."""
    ids = [r.id for r in rows]
    labels: dict[uuid.UUID, tuple[str, str | None, int | None]] = {}
    fixed: dict[uuid.UUID, uuid.UUID | None] = {}
    boxes: dict[uuid.UUID, list[float] | None] = {}
    if ids:
        drows = db.execute(
            select(
                Detection.image_id, Detection.species_id, Species.common_name, Species.hidden,
                Detection.sex, Detection.group_type, Detection.group_size, Detection.species_conf,
                Detection.corrected_at, Detection.corrected_by,
                Detection.bbox, Image.width, Image.height,
            )
            .join(Species, Species.id == Detection.species_id)
            .join(Image, Image.id == Detection.image_id)
            .where(Detection.image_id.in_(ids))
            .order_by(Detection.species_conf.desc().nullslast())
        ).all()
        for d in drows:
            if (d.hidden and not hidden_too) or d.image_id in labels:
                continue  # first row per image is the surest sighting
            labels[d.image_id] = (
                class_label(d.species_id, d.common_name, d.sex, d.group_type),
                d.species_id,
                d.group_size,
            )
            boxes[d.image_id] = animals_box(d.bbox, d.width, d.height)
            if d.corrected_at is not None:
                fixed[d.image_id] = d.corrected_by
    fixers = fixed_names(db, fixed.values())
    counts = note_counts(db, ids)
    # A photo nobody has named is "Animal" only once the AI has looked at it.
    states = photo_states(db, [i for i in ids if i not in labels])
    unfinished = {"waiting": t(NOT_CHECKED_YET), "failed": t(COULD_NOT_CHECK)}

    items = []
    for r in rows:
        unnamed = unfinished.get(states.get(r.id)) or t("class.animal")
        label, sid, size = labels.get(r.id, (unnamed, None, None))
        items.append({
            "image_id": str(r.id),
            "file_url": f"/api/images/{r.id}/file",
            "captured_at": r.captured_at,
            "camera": r.name,
            "camera_id": str(r.camera_id),
            "label": label,
            "species_id": sid,
            "group_size": size,
            "animal_box": boxes.get(r.id),
            "notes_count": counts.get(r.id, 0),
            "checking": states.get(r.id),
            "fixed_by": fixers.get(fixed[r.id]) if r.id in fixed else None,
        })
    return items


def fixed_names(db: Session, user_ids) -> dict:
    """{user id: the name "Fixed by …" shows}; a removed login is "a hunter"."""
    ids = {u for u in user_ids if u is not None}
    users = {u.id: u for u in db.scalars(select(User).where(User.id.in_(ids)))} if ids else {}
    out: dict = {uid: name_for(u) for uid, u in users.items()}
    out[None] = "a hunter"
    for uid in ids - users.keys():
        out[uid] = "a hunter"
    return out


@router.get("/highlights")
def highlights(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
    camera_id: uuid.UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> dict:
    """The team's "Worth a look" photos, the most recently marked first.

    Each is a feed item with its notes (oldest first: who said what, and when, and
    whether it is yours to remove). `camera_id` narrows it to one camera, for its
    sheet on the map. Photos marked "nothing in it" and photos of hidden species
    never show, even with a note on them.
    """
    marked = func.max(PhotoNote.created_at).label("marked_at")
    q = (
        select(Image.id, Image.captured_at, Image.camera_id, Camera.name, marked)
        .join(PhotoNote, PhotoNote.image_id == Image.id)
        .join(Camera, Camera.id == Image.camera_id)
        .where(
            Camera.estate_id == user.estate_id, Image.original_path.isnot(None), VISIBLE_ANIMAL,
            team_sees(user), CAMERA_IN_USE,
        )
        .group_by(Image.id, Camera.id)
        .order_by(marked.desc(), Image.id.desc())
        .limit(limit)
    )
    if camera_id is not None:
        q = q.where(Image.camera_id == camera_id)
    rows = db.execute(q).all()
    notes = notes_for(db, [r.id for r in rows], user)
    items = _items(db, rows)
    for item, r in zip(items, rows, strict=True):
        item["notes"] = notes.get(r.id, [])
        item["marked_at"] = r.marked_at
    return {"items": items}


@router.get("/{image_id}")
def one_photo(
    image_id: uuid.UUID,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """One photo as the feed lists it, for a link that names it (a push, a note).

    The feed pages newest first, so the photo a push was about can be pages down by
    the time it is tapped. 404 when it is gone or no longer shown (marked "nothing
    in it", or only a hidden species in it).
    """
    row = db.execute(
        select(Image.id, Image.captured_at, Image.camera_id, Camera.name)
        .join(Camera, Camera.id == Image.camera_id)
        .where(
            Image.id == image_id, Camera.estate_id == user.estate_id,
            Image.original_path.isnot(None), VISIBLE_ANIMAL, team_sees(user),
        )
    ).first()
    if row is None:
        raise HTTPException(404, t("photos.gone"))
    return _items(db, [row])[0]
