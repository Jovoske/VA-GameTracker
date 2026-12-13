"""Activity week by week, for the chart on Tonight: where the last seven nights stand
against the weeks before them.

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
  not given a level at all: a ratio off three visits is noise.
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


def weekly_activity(cams: list, ev: dict, tonight: date) -> dict | None:
    """The last WEEKS weeks, oldest first, each with its level against usual.

    `ev` is the plan's own evidence (model._evidence): per camera, the nights that
    count and its visits per species and night, already narrowed to the animals the
    plan is about. None when no camera counted a night in the window."""
    first = tonight - timedelta(days=WEEK_NIGHTS * WEEKS)
    nights: dict = {}
    visits: dict = {}
    names: dict = {}
    for cam in cams:
        e = ev.get(cam.id)
        if not e:
            continue
        per_night: dict[date, int] = {}
        for sp in e["species"].values():
            for night, n in sp["nights"].items():
                per_night[night] = per_night.get(night, 0) + n
        n_w, v_w = [0] * WEEKS, [0] * WEEKS
        for night in e["watched"]:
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

    def usual(cam_id, i: int) -> tuple[int, float] | None:
        """(nights in its other weeks, visits a night over them), once there are enough."""
        other = sum(nights[cam_id]) - nights[cam_id][i]
        if other < MIN_OTHER_NIGHTS:
            return None
        return other, (sum(visits[cam_id]) - visits[cam_id][i]) / other

    weeks = []
    for i in range(WEEKS):
        working = [c for c in nights if nights[c][i]]
        seen = expected = 0.0
        compared = compared_nights = 0
        for c in working:
            u = usual(c, i)
            if u is None:
                continue
            seen += visits[c][i]
            expected += u[1] * nights[c][i]
            compared += 1
            compared_nights += nights[c][i]
        why = (
            "no_photos" if not working
            else "new" if not compared
            else "few_nights" if compared_nights < MIN_WEEK_NIGHTS
            else "few_visits" if expected < MIN_USUAL_VISITS
            else None
        )
        weeks.append({
            "from": (tonight - timedelta(days=WEEK_NIGHTS * (i + 1))).isoformat(),
            "to": (tonight - timedelta(days=WEEK_NIGHTS * i + 1)).isoformat(),
            # Everything the cameras counted that week, compared or not.
            "visits": sum(visits[c][i] for c in working),
            "nights": sum(nights[c][i] for c in working),
            "cameras": len(working),
            "compared": compared,
            "level": None if why else round(seen / expected, 2),
            "why": why,
        })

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
        names[c] for c in nights if nights[c][0] and usual(c, 0) is None
    )
    return {
        "week_nights": WEEK_NIGHTS,
        "weeks": weeks[::-1],
        "this": this,
        # Working this week, with too little before it to say what is usual for them.
        "too_new": too_new,
    }
