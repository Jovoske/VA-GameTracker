"""The year of each animal, for the Calendar: when it ruts, gives birth, casts and
regrows its antlers, and when the acorns fall, beside what the estate's own cameras
saw of it month by month.

The periods are what is usual in Spain, written down once here. They move a few weeks
with the region, the altitude and the year, and the app says so: they are a guide to
read the cameras by, not a forecast. The legal hunting seasons are not here on
purpose: they differ by region and change every year.

The cameras' side follows the week chart on Tonight (weeks.py):

- Every visit counts, by day and by night: an ibex is out at three in the afternoon.
  A "night" below is the app's night key, the whole day from 06:00 to 06:00.
- Only nights a camera was working and its photos are checked count. A month it was
  out of credits, or not yet put up, is a month with nothing to say, not a quiet one.
- Each camera is compared with itself (weeks.against_usual): a month's level is the
  visits its cameras had over what those cameras usually see of that animal on that
  many nights in their other months. So is a period's: the nights inside it against
  the same cameras' nights outside it.
- Too little to go on is no level, and says which way. The visits and the counted
  nights are still there, and the page draws those.
- An animal's year is read off the cameras that have seen it: a camera that never
  had an ibex says nothing about ibex.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import NamedTuple

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.forecasting.exposure import current_night, night_key_start
from app.forecasting.model import WATCHED
from app.forecasting.visits import class_visits
from app.forecasting.weeks import against_usual
from app.i18n import species_name, t
from app.models import Camera, CameraNight, Species

# What the cameras' side reads: the last year of nights.
HISTORY_NIGHTS = 365
# A camera's other months (or its nights outside a period) must hold this many counted
# nights to say what is usual for it.
MIN_OTHER_NIGHTS = 14
# Counted camera-nights, of the cameras that can be compared, for a level.
MIN_MONTH_NIGHTS = 7
MIN_PERIOD_NIGHTS = 14
# What those cameras would usually have seen: under this many visits a level is a
# ratio of handfuls.
MIN_USUAL_VISITS = 5.0

# The lanes of a species' year, in the order they are drawn.
KINDS = ("rut", "births", "cast", "velvet", "mast")


class Period(NamedTuple):
    kind: str
    start: tuple[int, int]  # (month, day): its first day
    end: tuple[int, int]    # its last day; earlier in the year than `start` when it
    #                         runs over New Year


_ACORNS = Period("mast", (10, 15), (1, 31))

# Usual in Spain. Never 29 February: a period is the same days every year.
SEASONS: dict[str, tuple[Period, ...]] = {
    "wild_boar": (
        Period("rut", (11, 1), (1, 15)),
        Period("births", (2, 15), (4, 30)),
        _ACORNS,
    ),
    "red_deer": (
        Period("rut", (9, 10), (10, 15)),
        Period("births", (5, 10), (6, 20)),
        Period("cast", (3, 1), (4, 30)),
        Period("velvet", (4, 1), (7, 31)),
        _ACORNS,
    ),
    "roe_deer": (
        Period("rut", (7, 10), (8, 20)),
        Period("births", (4, 20), (6, 15)),
        Period("cast", (10, 20), (12, 15)),
        Period("velvet", (12, 1), (3, 31)),
    ),
    "fallow_deer": (
        Period("rut", (9, 25), (11, 5)),
        Period("births", (5, 25), (6, 30)),
        Period("cast", (4, 1), (5, 15)),
        Period("velvet", (5, 1), (8, 31)),
        _ACORNS,
    ),
    "mouflon": (
        Period("rut", (10, 15), (12, 15)),
        Period("births", (3, 15), (5, 15)),
    ),
    "ibex": (
        Period("rut", (11, 1), (12, 31)),
        Period("births", (5, 1), (6, 15)),
    ),
}

# The class that shows the young are on the ground (model.class_key's last part),
# for the species the photos are split by class.
YOUNG = {"wild_boar": "sow_piglets", "red_deer": "hind_calf"}


def in_period(p: Period, day: date) -> bool:
    md = (day.month, day.day)
    if p.start <= p.end:
        return p.start <= md <= p.end
    return md >= p.start or md <= p.end


def _next(md: tuple[int, int], today: date) -> date:
    """The next day of the year with this month and day, today included."""
    d = date(today.year, *md)
    return d if d >= today else date(today.year + 1, *md)


def when(p: Period, today: date) -> dict:
    """Where today stands to the period: on now with `days_left` (0 on its last day),
    or `starts_in` days from now."""
    if in_period(p, today):
        return {"now": True, "days_left": (_next(p.end, today) - today).days, "starts_in": None}
    return {"now": False, "days_left": None, "starts_in": (_next(p.start, today) - today).days}


def _md(md: tuple[int, int]) -> str:
    return f"{md[0]:02d}-{md[1]:02d}"


def species_year(species_id: str, watched: dict, visits: dict, young: dict, today: date) -> dict:
    """One species' periods and months. `watched[camera]` is the nights that count,
    `visits[camera][night]` this species' visits, `young[night]` those of them with
    young at heel (every camera together). Only the cameras that saw the species on a
    night that counts are read."""
    seen = {
        c: {n: v for n, v in visits.get(c, {}).items() if n in nights}
        for c, nights in watched.items()
    }
    watched = {c: nights for c, nights in watched.items() if any(seen[c].values())}

    def cells(bucket_of) -> dict:
        out: dict = {}
        for c, nights in watched.items():
            row: dict = {}
            for n in nights:
                b = bucket_of(n)
                had = row.get(b, (0, 0))
                row[b] = (had[0] + 1, had[1] + seen[c].get(n, 0))
            if row:
                out[c] = row
        return out

    by_month = cells(lambda n: n.month)
    months = [
        {"month": m, **against_usual(by_month, m, min_other=MIN_OTHER_NIGHTS,
                                     min_nights=MIN_MONTH_NIGHTS, min_usual=MIN_USUAL_VISITS)}
        for m in range(1, 13)
    ]

    periods = []
    for p in SEASONS[species_id]:
        inside = against_usual(cells(lambda n, p=p: in_period(p, n)), True,
                               min_other=MIN_OTHER_NIGHTS, min_nights=MIN_PERIOD_NIGHTS,
                               min_usual=MIN_USUAL_VISITS)
        row = {
            "kind": p.kind, "from": _md(p.start), "to": _md(p.end), **when(p, today),
            # The nights inside the period against the same cameras' other nights.
            "seen": {k: inside[k] for k in ("visits", "nights", "cameras", "level", "why")},
        }
        if p.kind == "births" and species_id in YOUNG:
            row["young"] = {
                "label": t(f"class.{YOUNG[species_id]}"),
                "visits": sum(young.values()),
                # The months they were on the cameras, January first.
                "months": sorted({n.month for n, v in young.items() if v}),
            }
        periods.append(row)

    return {
        "visits": sum(m["visits"] for m in months),
        "periods": periods,
        "months": months,
    }


def animal_year(db: Session) -> dict:
    """Every species the calendar knows, the ones most on the cameras first, each
    with its periods (and where today stands to them) and its last twelve months on
    the cameras. A hidden species is not in it."""
    today = current_night()
    first = today - timedelta(days=HISTORY_NIGHTS)
    cams = db.scalars(
        select(Camera).where(Camera.active.is_(True), Camera.retired_at.is_(None))
    ).all()
    cam_ids = [c.id for c in cams]
    rows = {s.id: s for s in db.scalars(select(Species).where(Species.id.in_(list(SEASONS))))}
    shown = [sid for sid in SEASONS if not (sid in rows and rows[sid].hidden)]

    watched: dict = {}
    visits: dict = {sid: {} for sid in shown}
    young: dict = {sid: {} for sid in shown}
    if cam_ids:
        for cam_id, night in db.execute(
            select(CameraNight.camera_id, CameraNight.night).where(
                CameraNight.camera_id.in_(cam_ids), CameraNight.exposure_state.in_(WATCHED),
                CameraNight.night >= first, CameraNight.night < today,
            )
        ).all():
            watched.setdefault(cam_id, set()).add(night)
        for r in class_visits(db, start=night_key_start(first), end=night_key_start(today),
                              camera_ids=cam_ids, species_ids=shown, nights=False):
            sid, night = r["species_id"], r["night"]
            if sid not in visits or night not in watched.get(r["camera_id"], ()):
                continue
            per_cam = visits[sid].setdefault(r["camera_id"], {})
            per_cam[night] = per_cam.get(night, 0) + r["visits"]
            if r["key"] == f"{sid}.{YOUNG.get(sid)}":
                young[sid][night] = young[sid].get(night, 0) + r["visits"]

    species = [
        {
            "id": sid,
            "name": species_name(sid, rows[sid].common_name if sid in rows else None),
            **species_year(sid, watched, visits[sid], young[sid], today),
        }
        for sid in shown
    ]
    order = {sid: i for i, sid in enumerate(SEASONS)}
    species.sort(key=lambda s: (-s["visits"], order[s["id"]]))
    return {
        "today": today.isoformat(),
        "nights": HISTORY_NIGHTS,
        # The cameras with at least one night that counts in the year read.
        "cameras": len(watched),
        "species": species,
    }
