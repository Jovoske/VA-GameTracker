"""Activity week by week, for the chart on Tonight: where the last seven days stand
against the weeks before them.

Every visit counts, by day and by night. The plan above the chart reads the nights
only (18:00 to 06:00, when somebody sits); the chart is how much is moving, and an
ibex at three in the afternoon is part of that. A day is the app's night key, 06:00
to 06:00 (exposure.night_expr), so "night" below is that whole day.

The estate's cameras are not the same from week to week. One was added a month ago,
one ran out of credits for ten days, one sits on a feeder and counts more visits than
the other five together. Adding the visits up, or even dividing them by the cameras
working, says more about which cameras were on than about the animals: the week the
feeder camera went up reads as the busiest of the year.

So each camera is compared with itself. For a week, a camera's usual is its visits a
night over its OTHER weeks in the window; what it would usually have had that week is
that rate times the nights it counted that week. A week's level is everything its
cameras saw over everything they would usually have seen: 1.0 is a usual week, 1.3 is
30% more visits than usual.

- A night counts only when the camera was working and its photos are checked
  (camera_nights CONFIRMED or PRESUMED_UP). A night it was out of credits, switched
  off, not yet put up, or still being checked is not a quiet night: it is left out of
  both sides.
- A camera with under MIN_OTHER_NIGHTS counted nights in its other weeks has no usual
  to compare with yet, so it is left out of that week's level (and named, for the last
  week, as too new). Its visits still show in the week's count.
- A week with too few counted nights, or cameras that usually see next to nothing, is
  not given a level at all: a ratio off three visits is noise. Its visits and counted
  nights are still there, and with no level in any week the chart draws those.
- Only the cameras that have seen the animals at all are counted. With the plan
  narrowed to ibex, the twelve cameras that never had one say nothing about ibex:
  their nights would only bury the one camera that does.
"""
from __future__ import annotations

from datetime import date, timedelta

WEEK_NIGHTS = 7
WEEKS = 8
# A camera's other weeks must hold this many counted nights to say what is usual for it.
MIN_OTHER_NIGHTS = 7
# Counted camera-nights (of the cameras that can be compared) for a week to get a level.
MIN_WEEK_NIGHTS = 4
# What those cameras would usually have seen that week: under this many visits, a
# level is a ratio of handfuls.
MIN_USUAL_VISITS = 5.0
# Within this many percent of usual is "about as many as usual".
SAME_PCT = 10


def _week_of(night: date, tonight: date) -> int:
    """0 for the seven nights up to last night, 1 for the seven before, and so on."""
    return ((tonight - night).days - 1) // WEEK_NIGHTS


def against_usual(cells: dict, bucket, *, min_other: int = MIN_OTHER_NIGHTS,
                  min_nights: int = MIN_WEEK_NIGHTS,
                  min_usual: float = MIN_USUAL_VISITS) -> dict:
    """One stretch of time (a week, a month, a season) against what the same cameras
    usually see. `cells[camera][bucket]` is (counted nights, visits on them); a
    camera's usual is its visits a night over its other buckets.

    {"visits", "nights", "cameras": everything counted in the bucket, compared or not;
    "compared": the cameras with a usual; "level": seen over usual, or None with
    "why": "no_photos", "new", "few_nights" or "few_visits"}."""
    working = [c for c, row in cells.items() if row.get(bucket, (0, 0))[0]]
    seen = expected = 0.0
    compared = compared_nights = 0
    for c in working:
        n, v = cells[c][bucket]
        other_n = sum(x[0] for k, x in cells[c].items() if k != bucket)
        if other_n < min_other:
            continue
        other_v = sum(x[1] for k, x in cells[c].items() if k != bucket)
        seen += v
        expected += other_v / other_n * n
        compared += 1
        compared_nights += n
    why = (
        "no_photos" if not working
        else "new" if not compared
        else "few_nights" if compared_nights < min_nights
        else "few_visits" if expected < min_usual
        else None
    )
    return {
        "visits": sum(cells[c][bucket][1] for c in working),
        "nights": sum(cells[c][bucket][0] for c in working),
        "cameras": len(working),
        "compared": compared,
        "level": None if why else round(seen / expected, 2),
        "why": why,
    }


def weekly_activity(cams: list, watched: dict, by_day: dict, tonight: date) -> dict | None:
    """The last WEEKS weeks, oldest first, each with its level against usual.

    `watched[camera]` is the days that count for it (camera_nights CONFIRMED or
    PRESUMED_UP); `by_day[camera][day]` its visits, round the clock, of the animals
    the plan is about (model._visits_by_day), over as far back as the plan reads. A
    camera that has not had one of those animals in all of it is left out. None when
    no camera that has counted a day in the window."""
    first = tonight - timedelta(days=WEEK_NIGHTS * WEEKS)
    nights: dict = {}
    visits: dict = {}
    names: dict = {}
    for cam in cams:
        per_night: dict[date, int] = by_day.get(cam.id) or {}
        if not any(per_night.values()):
            continue
        n_w, v_w = [0] * WEEKS, [0] * WEEKS
        for night in watched.get(cam.id, ()):
            if not first <= night < tonight:
                continue
            i = _week_of(night, tonight)
            n_w[i] += 1
            # Only the visits of counted nights: a throttled camera's few photos on a
            # night it was out of credits are not that night's count.
            v_w[i] += per_night.get(night, 0)
        if any(n_w):
            nights[cam.id], visits[cam.id], names[cam.id] = n_w, v_w, cam.name
    if not nights:
        return None

    cells = {
        c: {i: (nights[c][i], visits[c][i]) for i in range(WEEKS)} for c in nights
    }
    weeks = [
        {
            "from": (tonight - timedelta(days=WEEK_NIGHTS * (i + 1))).isoformat(),
            "to": (tonight - timedelta(days=WEEK_NIGHTS * i + 1)).isoformat(),
            **against_usual(cells, i),
        }
        for i in range(WEEKS)
    ]

    now = weeks[0]
    this: dict = {"why": now["why"]}
    if now["level"] is not None:
        others = [w["level"] for w in weeks[1:] if w["level"] is not None]
        pct = round((now["level"] - 1) * 100)
        this = {
            "why": None,
            "pct": pct,
            "tone": "same" if abs(pct) < SAME_PCT else "more" if pct > 0 else "fewer",
            # How many of the other weeks were quieter, and busier, out of those with a level.
            "quieter": sum(1 for level in others if level < now["level"]),
            "busier": sum(1 for level in others if level > now["level"]),
            "of": len(others),
        }
    too_new = sorted(
        names[c] for c in nights
        if nights[c][0] and sum(nights[c]) - nights[c][0] < MIN_OTHER_NIGHTS
    )
    return {
        "week_nights": WEEK_NIGHTS,
        "weeks": weeks[::-1],
        "this": this,
        # Working this week, with too little before it to say what is usual for them.
        "too_new": too_new,
    }
