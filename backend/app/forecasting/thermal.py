"""Which air is running at a place: the forecast's wind, or the slope's own.

The forecast comes from one grid point of order 2-11 km. On a calm evening that is not
the wind a hunter is standing in, and on a windy one it is bent by the ground it blows
over. forecasting/airflow.py works out both for the whole estate at once (the land, the
sun on each slope, the cooling after it, the valleys); this keeps the estate's ground and
the last airs worked out, says which of the two is in charge at a place, and puts it in
words. Every wind call in the app asks here, so the map, the stands, Sit mode, a
reservation and the week can't tell different stories.

What it says at a place is one of:

- `synoptic`: the forecast's wind, as the land leaves it there.
- `katabatic`: cold air running down the slope or along the valley. It is remarkably
  reliable: the same way every clear calm night.
- `anabatic`: the reverse by day, as sun-warmed slopes draw air up them.
- `unknown`: too light to call. There is no slope to speak of, the sky holds the heat in,
  or a light wind and the slope pull different ways and either may win.

It is a tendency, not a measurement: it reverses around dusk and dawn, and a 25 m model
of the ground knows the hillside but not the gully. So it says so, every time.
"""
from __future__ import annotations

import threading
from collections import OrderedDict
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import numpy as np
from sqlalchemy import literal_column, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.forecasting.airflow import Air, Ground, air_over, bearing_of
from app.forecasting.wind import LIGHT_WIND_KMH, compass
from app.i18n import t
from app.models import TerrainGrid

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


# ── the estate's ground, and its air at a moment ─────────────────────────────

_guard = threading.Lock()
_ground: tuple[tuple, Ground] | None = None
_airs: OrderedDict[tuple, Air] = OrderedDict()
# An evening of the week for every stand is 56 moments, asked for stand by stand, and the
# map's own evening (evening.py) some 20 more.
KEEP_AIRS = 96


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
                          TerrainGrid.max_lon, TerrainGrid.steps, TerrainGrid.elevations)
                   .where(TerrainGrid.id == row.id)).one()
    z = np.array(g.elevations, dtype=float).reshape(g.steps, g.steps)
    made = (key, Ground.build(g.min_lat, g.min_lon, g.max_lat, g.max_lon, z))
    with _guard:
        _ground = made
        _airs.clear()
    return made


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
    key = (ground[0], when.timestamp(), wind_dir_deg, wind_speed_kmh, cloud_pct)
    with _guard:
        air = _airs.get(key)
        if air is not None:
            _airs.move_to_end(key)
            return air
    air = air_over(ground[1], when, float(wind_dir_deg), float(wind_speed_kmh), cloud_pct)
    with _guard:
        _airs[key] = air
        while len(_airs) > KEEP_AIRS:
            _airs.popitem(last=False)
    return air


# ── who is in charge ─────────────────────────────────────────────────────────

UNKNOWN, SYNOPTIC, KATABATIC, ANABATIC = range(4)
SOURCES = ("unknown", "synoptic", "katabatic", "anabatic")


def calls(air: Air, lat, lon) -> dict[str, np.ndarray]:
    """What runs at each of these places, for one or for a map of them: `source` (an index
    into SOURCES), `to_deg` and `speed_kmh`, `sure` (False while it is still turning), and
    `fall_pct`."""
    r = air.read(lat, lon)
    e, n = r["wind_e"] + r["slope_e"], r["wind_n"] + r["slope_n"]
    speed, wind = np.hypot(e, n), np.hypot(r["wind_e"], r["wind_n"])
    slope = np.hypot(r["slope_e"], r["slope_n"])
    apart = np.abs((bearing_of(r["slope_e"], r["slope_n"])
                    - bearing_of(r["wind_e"], r["wind_n"]) + 180.0) % 360.0 - 180.0)
    light = np.hypot(*air.forecast) < LIGHT_WIND_KMH - 1e-6
    # The slope decides where its own air is the stronger, or a light wind goes its way.
    # By day only when it is calm: warm air going up a slope never outdoes a real wind.
    leads = np.where(light, (slope >= wind) | ((apart <= AGREE_DEG) & (slope >= STILL_KMH)),
                     (slope >= wind) & ~r["warming"])
    moves = (speed >= STILL_KMH) & (r["fall_pct"] >= MIN_FALL_PCT)
    source = np.where(leads & moves, np.where(r["warming"], ANABATIC, KATABATIC),
                      np.where(light | (speed < STILL_KMH), UNKNOWN, SYNOPTIC))
    return {
        "source": source, "to_deg": bearing_of(e, n), "speed_kmh": speed,
        "sure": (source == SYNOPTIC)
        | ((source == KATABATIC) & ~r["turning"] & ((apart <= 90.0) | (wind < slope / 2))),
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
    convention so callers need no special case), and `text` explaining itself (None for
    the forecast's wind). `bent` is True where the land changes that wind enough to say
    so, and `sheltered` where cold air runs under a real wind.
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
    if source == "unknown":
        if fall < MIN_FALL_PCT:
            why = t("thermal.flat")
        elif cloud_pct is not None and cloud_pct > MAX_CLOUD_PCT:
            why = t("thermal.overcast", pct=round(cloud_pct))
        else:
            why = t("thermal.undecided")
        return {"source": "unknown", **plain, "text": why, "slope": slope}

    to, speed = float(here["to_deg"]), float(here["speed_kmh"])
    out = {"source": source, "wind_dir_deg": (to + 180.0) % 360.0,
           "wind_speed_kmh": round(speed, 1), "slope": slope}
    if source == "synoptic":
        off = abs((to - wind_dir_deg) % 360.0 - 180.0)
        bent = off >= BENT_DEG or abs(speed / wind_speed_kmh - 1.0) >= BENT_SHARE
        return {**out, "confidence": None, "bent": bent, "text": None}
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


def estate_regime(db: Session, *, lat: float, lon: float, **at) -> dict:
    """The one line over the map, for the whole estate (estate_air's arguments; `lat` and
    `lon` are its centre, asked where there is no hill shape).

    A real wind is the forecast's: how the land bends it is in wind_field, and in each
    stand's own line. On a calm evening every slope has its own air, so there is no one
    direction to give, and the forecast's speed stays what it is."""
    reg = regime(db, lat=lat, lon=lon, **at)
    air = estate_air(db, **at)
    plain = {**reg, "wind_dir_deg": at["wind_dir_deg"], "wind_speed_kmh": at["wind_speed_kmh"]}
    if reg["source"] == "synoptic":
        return {**plain, "text": None}
    if air is None:
        return reg
    g = air.ground
    here = calls(air, *np.meshgrid(np.linspace(g.south, g.north, 41),
                                   np.linspace(g.west, g.east, 41), indexing="ij"))
    cold, warm = (here["source"] == KATABATIC).mean(), (here["source"] == ANABATIC).mean()
    if max(cold, warm) >= SLOPES_SHARE:
        settled = cold >= warm and here["sure"][here["source"] == KATABATIC].mean() > 0.5
        return {**plain, "source": SOURCES[KATABATIC if cold >= warm else ANABATIC],
                "wind_dir_deg": None, "confidence": "moderate" if settled else "low",
                "text": t("thermal.estate.uphill" if warm > cold else "thermal.estate.downhill"
                          if settled else "thermal.estate.settling")}
    if (at.get("cloud_pct") or 0) > MAX_CLOUD_PCT:
        why = t("thermal.overcast", pct=round(at["cloud_pct"]))
    else:
        why = t("thermal.estate.flat" if np.median(here["fall_pct"]) < MIN_FALL_PCT
                else "thermal.estate.undecided")
    return {**plain, "source": "unknown", "confidence": None, "text": why}


FIELD_POST_M = 100.0
FIELD_MAX = 81


def wind_field(db: Session, **at) -> dict | None:
    """The air over the estate for the map to move (estate_air's arguments): a grid of it,
    the south first and west to east, in tenths of a km/h eastwards and northwards. 0, 0
    where it is too light to call: nothing is drawn there."""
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
    size = np.where(here["source"] == UNKNOWN, 0.0, 10.0 * here["speed_kmh"])
    to = np.radians(here["to_deg"])
    return {
        "south": g.south, "west": g.west, "north": g.north, "east": g.east,
        "rows": rows, "cols": cols,
        "e": np.rint(size * np.sin(to)).astype(int).ravel().tolist(),
        "n": np.rint(size * np.cos(to)).astype(int).ravel().tolist(),
    }
