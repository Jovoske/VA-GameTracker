"""Which air is running at a place: the forecast's wind, or the slope's own.

The forecast comes from one grid point of order 2-11 km. On a calm evening that is not
the wind a hunter is standing in, and on a windy one it is bent by the ground it blows
over. forecasting/airflow.py works out both for the whole estate at once (the land, the
sun on each slope, the cooling after it, the valleys); this keeps the estate's ground and
the last airs worked out, says which of the two is in charge at a place, and puts it in
words. Every wind call in the app asks here, so the map, the stands, Sit mode, a
reservation and the week can't tell different stories.

The air of an evening the forecast covers is stepped through that evening as a fluid
(forecasting/flow.py), from the forecast's own hours of sun, cloud, temperature and wind.
Tonight's is worked out on every post of the ground, the later evenings of the week on
every other one. `keep_ready` has them done before anybody asks. A wind that is not the
forecast's (a photo's, a what-if) has no evening round it, and gets airflow.air_over.

What it says at a place is one of:

- `synoptic`: the forecast's wind, as the land leaves it there.
- `katabatic`: cold air running down the slope or along the valley. It is remarkably
  reliable: the same way every clear calm night.
- `anabatic`: the reverse by day, as sun-warmed slopes draw air up them.
- `unknown`: the wind swirls, behind a ridge that breaks it; or it is too light to call.
  There is no slope to speak of, the sky holds the heat in, or a light wind and the slope
  pull different ways and either may win.

It is a tendency, not a measurement: it reverses around dusk and dawn, and a 25 m model
of the ground knows the hillside but not the gully. So it says so, every time.
"""
from __future__ import annotations

import math
import threading
from collections import OrderedDict
from datetime import UTC, date, datetime, time, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo

import numpy as np
from sqlalchemy import literal_column, select
from sqlalchemy.orm import Session

from app import cover
from app.core.config import settings
from app.core.logging import get_logger
from app.enrichment import weather
from app.forecasting import flow
from app.forecasting.airflow import Air, Ground, air_over, bearing_of
from app.forecasting.exposure import current_night
from app.forecasting.wind import LIGHT_WIND_KMH, compass
from app.i18n import t
from app.models import TerrainGrid

log = get_logger(__name__)

# Ground flatter than this has no way down worth speaking of: no drainage verdict there
# rather than a bearing off the noise in the elevation model.
MIN_FALL_PCT = 1.0

# The ground cooling is what drives drainage. Under heavy cloud it holds its heat and the
# effect largely fails to develop.
MAX_CLOUD_PCT = 75.0

# Drainage builds after sunset and is established within about this long.
SETTLING = timedelta(minutes=45)

# Air slower than this goes nowhere in particular.
STILL_KMH = 1.0
# A light wind within this of the slope's own way helps it along rather than fights it.
AGREE_DEG = 45.0
# From this far off the forecast, or this much of its speed more or less, the land is
# worth naming as the reason.
BENT_DEG, BENT_SHARE = 20.0, 0.15
# Air that swings by this much, and by this share of its own speed, is worth a word; from
# the second share on it has no way to go by. Sun-warmed air on a calm day swings too, but
# by less than the first: that is said by its own name. Once the ground is cooling there is
# none of that, and less of it says as much.
SWIRL_KMH, SWIRL_COLD_KMH, SWIRL_SOME, SWIRL_ALL = 4.0, 3.0, 0.7, 1.1


# ── the estate's ground, and its air at a moment ─────────────────────────────

_guard = threading.Lock()
_ground: tuple[tuple, Ground] | None = None
_airs: OrderedDict[tuple, Air] = OrderedDict()
_evenings: OrderedDict[tuple, flow.Evening] = OrderedDict()
# An evening of the week for every stand is 56 moments, asked for stand by stand, and the
# map's own evening (evening.py) some 20 more.
KEEP_AIRS = 96
# The week's seven, and as many again while a newer forecast takes over.
KEEP_EVENINGS = 14

# An evening's air is let go this long before sunset, or at this hour if that is sooner,
# and followed to this hour of the morning after.
LET_GO, LET_GO_BY, FOLLOWED_TO = timedelta(hours=3, minutes=45), time(16, 15), time(9)


def _the_ground(db: Session) -> tuple[tuple, Ground] | None:
    """The hill shape as Ground, made once and again only when its row is written: a row's
    xmin is the transaction that last wrote it, so asking costs next to nothing."""
    global _ground
    row = db.execute(
        select(TerrainGrid.id, literal_column("terrain_grid.xmin::text"))
        .order_by(TerrainGrid.created_at.desc()).limit(1)).first()
    if row is None:
        return None
    key = tuple(row)
    kept = _ground
    if kept is not None and kept[0] == key:
        return kept
    g = db.execute(select(TerrainGrid.min_lat, TerrainGrid.min_lon, TerrainGrid.max_lat,
                          TerrainGrid.max_lon, TerrainGrid.steps, TerrainGrid.elevations,
                          TerrainGrid.cover)
                   .where(TerrainGrid.id == row.id)).one()
    z = np.array(g.elevations, dtype=float).reshape(g.steps, g.steps)
    made = (key, Ground.build(g.min_lat, g.min_lon, g.max_lat, g.max_lon, z,
                              cover.read(g.cover, g.steps)))
    with _guard:
        _ground = made
        _airs.clear()
        _evenings.clear()
    return made


@lru_cache(maxsize=32)
def _let_go(night: date) -> datetime:
    from app.forecasting.conditions import sunset_of

    zone = ZoneInfo(settings.estate_timezone)
    by = datetime.combine(night, LET_GO_BY, tzinfo=zone)
    sunset = sunset_of(night)
    if sunset is None:
        return by
    quarter = flow.MEAN_OVER
    return min(by, datetime.fromtimestamp((sunset - LET_GO).timestamp() // quarter * quarter, zone))


def _share(pct) -> float | None:
    return None if pct is None else min(1.0, max(0.0, pct / 100.0))


def _hour(at: int, w: dict) -> flow.Hour | None:
    if w.get("wind_dir_deg") is None or w.get("wind_speed_kmh") is None:
        return None
    return flow.Hour(
        at, float(w["wind_dir_deg"]), float(w["wind_speed_kmh"]),
        _share(w["cloud_cover_pct"]) or 0.0,
        _share(w["cloud_low_pct"]), _share(w["cloud_mid_pct"]), _share(w["cloud_high_pct"]),
        w["temp_c"], _share(w["humidity_pct"]), w["sun_wm2"], w["sky_wm2"], w["temp_120m_c"],
        w["soil_wet"])


def _evening_of(ground: tuple[tuple, Ground], when: datetime, wind_dir_deg: float,
                wind_speed_kmh: float) -> tuple[tuple, flow.Evening] | None:
    """The evening of the forecast this wind is from, and what it is kept by; None for a
    wind that isn't the forecast's for then, and for a moment outside the evenings."""
    night = current_night(when)
    start = _let_go(night)
    end = datetime.combine(night + timedelta(days=1), FOLLOWED_TO, tzinfo=start.tzinfo)
    if not start + timedelta(minutes=10) <= when <= end:
        return None
    hours = weather.kept_hours(settings.estate_lat, settings.estate_lon, night, 2,
                               tz=settings.estate_timezone)
    # The screens show an hour of the forecast, or halfway between two (evening.py).
    asked = (wind_dir_deg, wind_speed_kmh)
    at = round(when.timestamp() / 3600.0) * 3600
    for w in (hours.get(at), weather.between(hours, when) if hours else None):
        if w is not None and (w["wind_dir_deg"], w["wind_speed_kmh"]) == asked:
            break
    else:
        return None
    until = end.timestamp() + 3600.0
    known = tuple(h for at, w in sorted(hours.items()) if at <= until
                  and (h := _hour(at, w)) is not None)
    if known[-1].at < when.timestamp() - 3600.0:
        return None
    tonight = night == current_night()
    key = (ground[0], tonight, night, known)
    with _guard:
        kept = _evenings.get(key)
        if kept is None:
            land = ground[1] if tonight else ground[1].coarser()
            kept = _evenings[key] = flow.Evening(land, list(known), start)
        _evenings.move_to_end(key)
        while len(_evenings) > KEEP_EVENINGS:
            _evenings.popitem(last=False)
    return key, kept


def estate_air(
    db: Session, *, when: datetime, wind_dir_deg: float | None, wind_speed_kmh: float | None,
    cloud_pct: float | None = None,
) -> Air | None:
    """The air over the whole estate at `when`, or None with no forecast or no hill shape.
    The same moment and forecast give the same one, whoever asks."""
    if wind_dir_deg is None or wind_speed_kmh is None:
        return None
    ground = _the_ground(db)
    if ground is None:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=ZoneInfo(settings.estate_timezone))
    when = when.replace(second=0, microsecond=0)
    wind_dir_deg, wind_speed_kmh = float(wind_dir_deg), float(wind_speed_kmh)
    evening = _evening_of(ground, when, wind_dir_deg, wind_speed_kmh)
    # Of the forecast's own evening the cloud is known hour by hour, whatever is passed.
    key = ((evening[0], when.timestamp()) if evening
           else (ground[0], when.timestamp(), wind_dir_deg, wind_speed_kmh, cloud_pct))
    with _guard:
        air = _airs.get(key)
        if air is not None:
            _airs.move_to_end(key)
            return air
    if evening:
        to = math.radians(wind_dir_deg + 180.0)
        air = evening[1].air(when, (wind_speed_kmh * math.sin(to), wind_speed_kmh * math.cos(to)))
    else:
        air = air_over(ground[1], when, wind_dir_deg, wind_speed_kmh, cloud_pct)
    with _guard:
        _airs[key] = air
        while len(_airs) > KEEP_AIRS:
            _airs.popitem(last=False)
    return air


# ── ready before anybody asks ────────────────────────────────────────────────

READY_EVERY_SECONDS = 5 * 60
_keeping = threading.Lock()


def make_ready() -> int:
    """Work out tonight's air, then the later evenings', on the forecast as it now is.
    How many moments there are. An evening takes a few seconds, so a phone that opens the
    map finds it done."""
    from app.core.db import SessionLocal
    from app.forecasting.evening import moments
    from app.forecasting.wind_week import EVENINGS, evening_hours

    now = datetime.now(UTC)
    night = current_night(now)
    hours = weather.forecast_hours(settings.estate_lat, settings.estate_lon, night, EVENINGS + 2,
                                   tz=settings.estate_timezone,
                                   ahead=READY_EVERY_SECONDS + 60)["hours"]
    asked = [now, *moments(now)] + [at for d in range(EVENINGS + 1)
                                    for at in evening_hours(night + timedelta(days=d))]
    done = 0
    with SessionLocal() as db:
        ground = _the_ground(db)
        db.commit()  # no connection held while this works
    for at in asked if ground else []:
        w = weather.between(hours, at)
        evening = w and _evening_of(ground, at, w["wind_dir_deg"], w["wind_speed_kmh"])
        if evening:
            evening[1].air(at, (0.0, 0.0))
            done += 1
    return done


def keep_ready(stop: threading.Event) -> None:
    """make_ready every few minutes until told to stop (app.main starts it). The same
    forecast costs nothing the second time."""
    if not _keeping.acquire(blocking=False):
        return
    try:
        while True:
            try:
                make_ready()
            except Exception as e:  # the screens work it out themselves then
                log.warning("thermal.not_ready", error=str(e))
            if stop.wait(READY_EVERY_SECONDS):
                return
    finally:
        _keeping.release()


# ── who is in charge ─────────────────────────────────────────────────────────

UNKNOWN, SYNOPTIC, KATABATIC, ANABATIC = range(4)
SOURCES = ("unknown", "synoptic", "katabatic", "anabatic")


def calls(air: Air, lat, lon) -> dict[str, np.ndarray]:
    """What runs at each of these places, for one or for a map of them: `source` (an index
    into SOURCES), `to_deg` and `speed_kmh` where somebody sits, `carries_kmh`, the speed
    that takes scent off once it has risen out of the brush (the wind's, higher up), `left`,
    how much of the wind reaches down to the seat, `sure` (False while it is still turning),
    `fall_pct`, and `swirls` with `swirl_kmh`: how much it swings about that way, where
    that is enough to spoil it."""
    r = air.read(lat, lon)
    e, n = r["wind_e"] + r["slope_e"], r["wind_n"] + r["slope_n"]
    speed, wind = np.hypot(e, n), np.hypot(r["wind_e"], r["wind_n"])
    slope = np.hypot(r["slope_e"], r["slope_n"])
    apart = np.abs((bearing_of(r["slope_e"], r["slope_n"])
                    - bearing_of(r["wind_e"], r["wind_n"]) + 180.0) % 360.0 - 180.0)
    light = np.hypot(*air.forecast) < LIGHT_WIND_KMH - 1e-6
    # Behind a ridge that breaks the wind it curls: a way with a lot of give in it, or none.
    swirls = ((r["swirl"] >= np.where(r["warming"], SWIRL_KMH, SWIRL_COLD_KMH))
              & (r["swirl"] >= SWIRL_SOME * speed))
    lost = swirls & (r["swirl"] >= SWIRL_ALL * speed)
    # The slope decides where its own air is the stronger, or a light wind goes its way.
    # In a real wind not by day, when warm air going up a slope never outdoes it, nor where
    # that wind curls: what comes back to the ridge is no cold air running down.
    leads = np.where(light, (slope >= wind) | ((apart <= AGREE_DEG) & (slope >= STILL_KMH)),
                     (slope >= wind) & ~r["warming"] & ~swirls)
    moves = (speed >= STILL_KMH) & (r["fall_pct"] >= MIN_FALL_PCT)
    source = np.where(leads & moves, np.where(r["warming"], ANABATIC, KATABATIC),
                      np.where(light | (speed < STILL_KMH), UNKNOWN, SYNOPTIC))
    source = np.where(lost, UNKNOWN, source)
    return {
        "source": source, "to_deg": bearing_of(e, n), "speed_kmh": speed,
        "carries_kmh": np.where(source == SYNOPTIC, np.hypot(
            r["wind_e"] / r["left"] + r["slope_e"], r["wind_n"] / r["left"] + r["slope_n"]), speed),
        "left": r["left"],
        "sure": ~swirls & ((source == SYNOPTIC) | (
            (source == KATABATIC) & ~r["turning"] & ((apart <= 90.0) | (wind < slope / 2)))),
        "swirls": swirls, "swirl_kmh": r["swirl"],
        "fall_pct": r["fall_pct"], "known": r["known"],
    }


def regime(
    db: Session,
    *,
    lat: float | None,
    lon: float | None,
    when: datetime,
    wind_dir_deg: float | None,
    wind_speed_kmh: float | None,
    cloud_pct: float | None = None,
) -> dict:
    """Which wind is actually running at this spot, and where it goes.

    Returns a dict with `source` ('synoptic' | 'katabatic' | 'anabatic' | 'unknown'),
    an effective `wind_dir_deg` (the direction it blows FROM, matching the forecast
    convention so callers need no special case) and `wind_speed_kmh` at the height of the
    seat, `carries_kmh` and `left` (`calls`), and `text` explaining itself (None for
    the forecast's wind). `bent` is True where that is not the forecast's wind any more
    (with a hill shape it seldom is: the brush alone halves it), `sheltered` where cold air
    runs under a real wind, and `swirls` where it curls behind a ridge (with `swirl_kmh`).
    """
    # No forecast is not a calm one: it could be blowing 30 km/h. The slope says
    # nothing until the wind is known (audit B-05).
    if wind_speed_kmh is None or wind_dir_deg is None:
        return {"source": "unknown", "wind_dir_deg": None, "wind_speed_kmh": None,
                "text": t("wind.no_forecast")}

    plain = {"wind_dir_deg": wind_dir_deg, "wind_speed_kmh": wind_speed_kmh, "text": None}
    light = wind_speed_kmh < LIGHT_WIND_KMH
    if lat is None or lon is None:
        return {"source": "unknown" if light else "synoptic", **plain}
    air = estate_air(db, when=when, wind_dir_deg=wind_dir_deg, wind_speed_kmh=wind_speed_kmh,
                     cloud_pct=cloud_pct)
    here = calls(air, lat, lon) if air is not None else None
    if here is None or not here["known"]:
        # Past the edge of the hill shape is not flat ground (audit B-20). A real wind
        # is still the wind there, with nothing known of what the ground does to it.
        if not light:
            return {"source": "synoptic", **plain}
        return {"source": "unknown", **plain,
                "text": t("thermal.no_terrain" if here is None else "thermal.off_terrain")}

    source = SOURCES[int(here["source"])]
    fall = float(here["fall_pct"])
    slope = {"slope_pct": round(fall, 1)}
    swirl = ({"swirls": True, "swirl_kmh": round(float(here["swirl_kmh"]), 1)}
             if here["swirls"] else {})
    if source == "unknown":
        if swirl:
            return {"source": "unknown", **plain, **swirl, "text": t("thermal.swirls"),
                    "slope": slope}
        if fall < MIN_FALL_PCT:
            why = t("thermal.flat")
        elif cloud_pct is not None and cloud_pct > MAX_CLOUD_PCT:
            why = t("thermal.overcast", pct=round(cloud_pct))
        else:
            why = t("thermal.undecided")
        return {"source": "unknown", **plain, "text": why, "slope": slope}

    to, speed = float(here["to_deg"]), float(here["speed_kmh"])
    out = {"source": source, "wind_dir_deg": (to + 180.0) % 360.0,
           "wind_speed_kmh": round(speed, 1), "carries_kmh": round(float(here["carries_kmh"]), 1),
           "left": round(float(here["left"]), 2), "slope": slope, **swirl}
    if source == "synoptic":
        off = abs((to - wind_dir_deg) % 360.0 - 180.0)
        bent = off >= BENT_DEG or abs(speed / wind_speed_kmh - 1.0) >= BENT_SHARE
        return {**out, "confidence": "low" if swirl else None, "bent": bent, "text": None}
    sure = bool(here["sure"])
    # Halves go up, as the app rounds the same figure on the phone.
    words = {"dir": compass(to), "speed": int(out["wind_speed_kmh"] + 0.5)}
    if source == "anabatic":
        return {**out, "confidence": "low", "text": t("thermal.anabatic", dir=compass(to))}
    return {**out, "confidence": "moderate" if sure else "low", "sheltered": not light,
            "text": t("thermal.sheltered" if not light else "thermal.katabatic" if sure
                      else "thermal.katabatic_settling", **words)}


# ── the wind on the map ──────────────────────────────────────────────────────

# On a calm evening the map's headline is the slopes' once this much of the land has them.
SLOPES_SHARE = 0.4
# And a real wind that curls behind the ridges on this much of it gets a word about that.
SWIRLS_SHARE = 0.02
# Air this far off the forecast's way goes a way of its own; where that much of the land
# does, one arrow doesn't speak for it.
OWN_WAY_DEG, SPLIT_SHARE = 30.0, 0.2


def estate_regime(db: Session, *, lat: float, lon: float, **at) -> dict:
    """The one line over the map, for the whole estate (estate_air's arguments; `lat` and
    `lon` are its centre, asked where there is no hill shape).

    A real wind is the forecast's: how the land bends it is in wind_field, and in each
    stand's own line. On a calm evening every slope has its own air, so there is no one
    direction to give, and the forecast's speed stays what it is.

    `ground_kmh` is how fast the air goes where people sit, over half the land faster and
    over half slower. `split` is True under a real wind that a good part of the land
    (SPLIT_SHARE) doesn't follow."""
    reg = regime(db, lat=lat, lon=lon, **at)
    air = estate_air(db, **at)
    plain = {**reg, "wind_dir_deg": at["wind_dir_deg"], "wind_speed_kmh": at["wind_speed_kmh"]}
    if air is None:
        return {**plain, "text": None} if reg["source"] == "synoptic" else reg
    g = air.ground
    here = calls(air, *np.meshgrid(np.linspace(g.south, g.north, 41),
                                   np.linspace(g.west, g.east, 41), indexing="ij"))
    cold, warm = (here["source"] == KATABATIC).mean(), (here["source"] == ANABATIC).mean()
    windy = at["wind_speed_kmh"] >= LIGHT_WIND_KMH
    drawn = (here["source"] != UNKNOWN) | here["swirls"]
    plain["ground_kmh"] = round(float(np.median(here["speed_kmh"][drawn] if drawn.any()
                                                else here["speed_kmh"])), 1)
    off = np.abs((here["to_deg"] - at["wind_dir_deg"]) % 360.0 - 180.0)
    own = float((drawn & ((off > OWN_WAY_DEG) | here["swirls"])).mean())
    split = t("thermal.estate.split", pct=5 * round(20 * own))
    if windy and max(cold, warm) < SLOPES_SHARE:
        curls = t("thermal.estate.swirls") if here["swirls"].mean() >= SWIRLS_SHARE else ""
        parted = own >= SPLIT_SHARE
        return {**plain, "source": "synoptic", "confidence": None, "split": parted,
                "text": " ".join(filter(None, [split if parted else "", curls])) or None}
    if max(cold, warm) >= SLOPES_SHARE:
        settled = cold >= warm and here["sure"][here["source"] == KATABATIC].mean() > 0.5
        return {**plain, "source": SOURCES[KATABATIC if cold >= warm else ANABATIC],
                "wind_dir_deg": None, "confidence": "moderate" if settled else "low",
                "text": split if windy else t(
                    "thermal.estate.uphill" if warm > cold else "thermal.estate.downhill"
                    if settled else "thermal.estate.settling")}
    if (at.get("cloud_pct") or 0) > MAX_CLOUD_PCT:
        why = t("thermal.overcast", pct=round(at["cloud_pct"]))
    else:
        why = t("thermal.estate.flat" if np.median(here["fall_pct"]) < MIN_FALL_PCT
                else "thermal.estate.undecided")
    return {**plain, "source": "unknown", "confidence": None, "text": why}


FIELD_POST_M = 75.0  # near enough for the streaks to curl where the air does
# Some 180 m apart on an estate 17 km across. Finer is heavy to send where the signal is weak.
FIELD_MAX = 97


def wind_field(db: Session, **at) -> dict | None:
    """The air over the estate for the map to move (estate_air's arguments): a grid of it,
    the south first and west to east, in tenths of a km/h eastwards and northwards, and `s`,
    how much it swings about that. 0, 0 where it is too light to call: nothing is drawn
    there. Where it swirls it is drawn, swirling."""
    air = estate_air(db, **at)
    if air is None:
        return None
    g = air.ground
    rows, cols = g.z.shape
    rows = max(2, min(FIELD_MAX, round((rows - 1) * g.dy / FIELD_POST_M) + 1))
    cols = max(2, min(FIELD_MAX, round((cols - 1) * g.dx / FIELD_POST_M) + 1))
    lat, lon = np.meshgrid(np.linspace(g.south, g.north, rows), np.linspace(g.west, g.east, cols),
                           indexing="ij")
    here = calls(air, lat, lon)
    drawn = (here["source"] != UNKNOWN) | here["swirls"]
    size = np.where(drawn, 10.0 * here["speed_kmh"], 0.0)
    to = np.radians(here["to_deg"])
    return {
        "south": g.south, "west": g.west, "north": g.north, "east": g.east,
        "rows": rows, "cols": cols,
        "e": np.rint(size * np.sin(to)).astype(int).ravel().tolist(),
        "n": np.rint(size * np.cos(to)).astype(int).ravel().tolist(),
        # Air that hardly swings is sent as going straight: there is nothing to draw, and
        # noughts are light to send.
        "s": np.rint(np.where(drawn & (here["swirl_kmh"] >= 0.3 * here["speed_kmh"]),
                              10.0 * here["swirl_kmh"], 0.0)).astype(int).ravel().tolist(),
    }
