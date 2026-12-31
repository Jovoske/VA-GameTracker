"""Bedding-aware wind advice: where your scent goes, and whether it lands on deer.

The wind module already does the trigonometry, but it stays silent without approach
arcs, and arcs never got entered because nobody thinks in bearings. Bedding does the
job instead: if they lie up over there, that is the direction they come from, and it
is also the ground your scent must not reach.

Two products, in decreasing order of how much they can be trusted:

1. **Approach bearings per stand** — derived, not guessed: the bearing from the stand
   to each bedding area within range. This is plain geometry over ground the hunter
   drew, so it is as good as the drawing.
2. **Safe ground for tonight** — a grid of where a person could sit without their
   scent drifting into bedding, in the air each spot has (forecasting/thermal.py). It
   knows nothing about cover, access or safe backstops, so it narrows the choice
   rather than making it.

Scent goes where the air goes: with the hill shape loaded the plume bends with it, down
the slope and then along the valley. Without, it is a straight cone down the forecast's
wind.

The "routes" from each bedding area to every camera near it are gone: they encoded
distance, not movement (audit G-25). The map's likely paths come from the cameras'
own sequence of visits (activity.usual_paths).
"""
from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from functools import lru_cache

import numpy as np
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import geo
from app.forecasting.wind import SCENT_CONE_DEG
from app.i18n import fixed, t
from app.models import Zone

# How far a hunter's scent stays concentrated enough for a deer to act on it. A
# working figure, not a measurement: it varies with humidity, cover and the animal.
# Deliberately generous, because the cost of a false "clean" is a burnt stand.
SCENT_RANGE_M = 800.0
# Where less of the wind than this reaches the seat it stands in a wood (airflow.near_ground).
WOODED = 0.3

# Bedding further than this from a stand is not what that stand is hunting, and
# including it would make every stand look compromised from every wind.
BEDDING_RELEVANT_M = 1500.0

# Points along a plume's middle line, the first at the stand: every 20 to 35 m.
PLUME_POINTS = 25

# Squares along each side of the ground that is judged round the bedding.
GROUND_STEPS = 26


def bedding_zones(db: Session) -> list[Zone]:
    return list(db.scalars(select(Zone).where(Zone.kind == "bedding")).all())


def _zone_point(z: Zone) -> tuple[float, float] | None:
    return geo.centroid(z.polygon)


def scent_geometry(speed_kmh: float, source: str, confidence: str | None = None,
                   swirls: float = 0.0, *, left: float = 1.0) -> dict:
    """How far and how wide the plume reaches, given the air that is moving it.

    A fixed cone was drawn the same in a gale and a drift, which flattered both. Two
    honest dependencies:

    - **Range grows with speed.** Faster air pushes scent further before it dilutes
      below the point a deer reacts to. The speed is the wind's above the brush
      (`carries_kmh`): scent rises into it within a few tens of metres.
    - **Width grows with uncertainty.** A steady strong wind holds a tight line;
      light air wanders, and drainage meanders with the ground it is running over,
      so both deserve a wider cone than a confident forecast does. Where it swirls
      (`swirls`, how much it swings behind a ridge, as a share of its speed there) the
      cone takes in the swings.
      In a wood, where little of the wind is `left`, it wanders between the trunks.

    Returned to the client as well as used for the hit test, so the shape drawn on
    the map is exactly the shape that was tested — a cone that looked narrower than
    the test would quietly excuse a stand the app had already condemned.
    """
    range_m = max(350.0, min(1100.0, 300.0 + speed_kmh * 40.0))
    if source != "synoptic" or left < WOODED:
        half = 32.0          # slope air is light and wanders about its way
    elif speed_kmh >= 20:
        half = 16.0
    elif speed_kmh >= 12:
        half = 20.0
    else:
        half = 28.0
    if confidence == "low":
        half += 8.0          # dusk reversal, or a regime still turning over
    half = min(half, 45.0)
    if swirls > 0:
        half = max(half, min(60.0, math.degrees(math.atan(swirls))))
    return {"range_m": round(range_m), "half_deg": round(half, 1)}


def scent_hits_zone(
    lat: float, lon: float, zone: Zone, scent_bearing: float, *,
    max_range: float = SCENT_RANGE_M, half_deg: float = SCENT_CONE_DEG / 2.0,
) -> tuple[bool, float]:
    """Does scent from (lat, lon) drift into this zone? Returns (hit, distance_m):
    on a hit, how far to the nearest bedding the plume reaches; otherwise how far to
    the bedding at all.

    Tested against the outline, not its middle, so scent blowing into the near end
    of a long strip is a hit (audit B-03). Being inside the polygon counts as a hit
    at any wind — you are in their bedroom.
    """
    if not geo.ring(zone.polygon):
        return (False, float("inf"))
    reach = geo.cone_reaches_polygon(zone.polygon, lat, lon, scent_bearing, half_deg, max_range)
    if reach is not None:
        return (True, reach)
    return (False, geo.distance_to_polygon_m(zone.polygon, lat, lon))


def _plumes(air, lat, lon, range_m, half_deg) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """The middle lines of the scent from these places through the air of the estate
    (thermal.estate_air), and how far along them each point is."""
    length, _ = geo.plume_width(np.atleast_1d(range_m), np.atleast_1d(half_deg))
    lats, lons = air.path(lat, lon, length, PLUME_POINTS)
    return lats, lons, length[:, None] * np.linspace(0.0, 1.0, PLUME_POINTS)


def approach_bearings(db: Session, lat: float | None, lon: float | None) -> list[dict]:
    """Directions animals approach from, derived from drawn bedding.

    `approach_dirs_deg` on a stand means "where they come FROM", which is exactly
    the bearing from the stand to the bedding.
    """
    if lat is None or lon is None:
        return []
    out = []
    for z in bedding_zones(db):
        pt = _zone_point(z)
        if pt is None:
            continue
        dist = geo.distance_to_polygon_m(z.polygon, lat, lon)
        if dist > BEDDING_RELEVANT_M:
            continue
        out.append({
            "zone_id": str(z.id),
            "zone": z.name,
            "approach_deg": round(geo.bearing(lat, lon, pt[0], pt[1])),
            "distance_m": round(dist),
        })
    return sorted(out, key=lambda r: r["distance_m"])


def stand_wind_report(
    db: Session, *, stand_name: str, lat: float | None, lon: float | None,
    wind_dir_deg: float | None, wind_speed_kmh: float | None,
    cloud_pct: float | None = None, when: datetime | None = None,
) -> dict:
    """Tonight's verdict for one position, using bedding as the thing to protect.

    When the forecast is too light to mean anything, the slope is consulted instead:
    on a clear calm evening cold air drains downhill and takes the hunter's scent
    with it, which is a far more useful answer than "read it at the truck". The
    refusal is kept for the cases that genuinely cannot be called — flat ground,
    heavy cloud, a light wind against the slope, or no terrain loaded.

    `path` is the middle line of the scent through the air there ([lon, lat] points), for
    the map to draw the very plume that was judged.
    """
    from app.forecasting import thermal
    from app.forecasting.wind import compass

    zones = [z for z in bedding_zones(db) if _zone_point(z)]
    if lat is None or lon is None:
        return {"status": "no_position", "text": t("bedding.no_position", stand=stand_name)}
    if not zones:
        return {"status": "no_bedding", "text": t("bedding.none")}
    if wind_dir_deg is None or wind_speed_kmh is None:
        return {"status": "no_wind_data", "text": t("wind.no_forecast")}

    tonight = {"when": when or datetime.now(timezone.utc), "wind_dir_deg": wind_dir_deg,
               "wind_speed_kmh": wind_speed_kmh, "cloud_pct": cloud_pct}
    reg = thermal.regime(db, lat=lat, lon=lon, **tonight)
    source = reg["source"]
    if source == "unknown" and reg.get("swirls"):
        return {
            "status": "swirls", "source": "unknown",
            "text": t("bedding.swirls", dir=compass(wind_dir_deg), speed=round(wind_speed_kmh)),
        }
    if source == "unknown":
        return {
            "status": "too_light",
            "source": "unknown",
            "scent_bearing": round((wind_dir_deg + 180.0) % 360.0),
            "text": t("bedding.too_light", dir=compass(wind_dir_deg),
                      speed=round(wind_speed_kmh),
                      why=reg.get("text") or t("bedding.thermals_decide")),
        }

    eff_dir = float(reg["wind_dir_deg"])
    eff_speed = float(reg["wind_speed_kmh"])
    carries = float(reg.get("carries_kmh", eff_speed))
    scent_bearing = (eff_dir + 180.0) % 360.0
    swirl = float(reg.get("swirl_kmh") or 0.0)
    geom = scent_geometry(carries, source, reg.get("confidence"),
                          swirl / max(eff_speed, 0.1),
                          left=reg.get("left", 1.0))

    air = thermal.estate_air(db, **tonight)
    hits, path = [], None
    if air is not None:
        lats, lons, along = _plumes(air, lat, lon, geom["range_m"], geom["half_deg"])
        path = [[round(float(x), 5), round(float(y), 5)]
                for x, y in zip(lons[0], lats[0], strict=True)]
    for z in zones:
        if air is not None:
            dist = float(geo.plumes_reach_polygon(
                z.polygon, lats, lons, along, np.array([geom["half_deg"]]))[0])
            hit = dist < float("inf")
        else:
            hit, dist = scent_hits_zone(
                lat, lon, z, scent_bearing,
                max_range=geom["range_m"], half_deg=geom["half_deg"],
            )
        if hit:
            hits.append({"zone": z.name, "zone_id": str(z.id), "distance_m": round(dist)})
    hits.sort(key=lambda h: h["distance_m"])

    # Name what is moving the air before what it does, so a slope-driven verdict is
    # never mistaken for a forecast one — but say it once. The regime module's own
    # sentence is for the map headline; repeating it here read as a stutter.
    slope_pct = (reg.get("slope") or {}).get("slope_pct")
    if source == "synoptic":
        lead = t("bedding.lead.bent" if reg.get("bent") else "wind.reading",
                 dir=compass(eff_dir), speed=int(eff_speed + 0.5),
                 forecast=f"{compass(wind_dir_deg)} {int(wind_speed_kmh + 0.5)}")
    elif source == "katabatic":
        # In the language's decimal mark ("1,5 km/h"); English reads as it did.
        lead = t("bedding.lead.sheltered" if reg.get("sheltered") else "bedding.lead.katabatic",
                 dir=compass(scent_bearing),
                 speed=fixed(eff_speed, 1),
                 fall=t("bedding.fall", pct=fixed(slope_pct, 1)) if slope_pct else "")
    else:
        lead = t("bedding.lead.anabatic", dir=compass(scent_bearing), speed=fixed(eff_speed, 1))

    # A drainage call is only as good as the conditions holding; dusk is when it turns.
    caveat = ""
    if source != "synoptic":
        caveat = (t("bedding.caveat.dusk") if reg.get("confidence") == "low" and not swirl
                  else t("bedding.caveat.dem"))
    if swirl:
        caveat = t("bedding.caveat.swirls")

    if hits:
        first = hits[0]
        # A seat drawn inside the bedding is in it whatever the wind: "0 m away" read
        # like a measuring error.
        where = (t("bedding.into_own", zone=first["zone"])
                 if first["distance_m"] == 0 else None)
        return {
            "status": "scent_carries",
            "source": source,
            "confidence": reg.get("confidence"),
            "scent_bearing": round(scent_bearing),
            "speed_kmh": round(eff_speed, 1),
            "range_m": geom["range_m"],
            "half_deg": geom["half_deg"],
            "slope": reg.get("slope"),
            "path": path,
            "hit_zones": hits, **({"swirls": True} if swirl else {}),
            "text": (
                t("bedding.carries.thermal", lead=lead, caveat=caveat,
                  where=where or t("bedding.into_near", zone=first["zone"],
                                   m=first["distance_m"]))
                if source != "synoptic"
                else t("bedding.carries.wind", lead=lead, dir=compass(scent_bearing),
                       where=where or t("bedding.into_far", zone=first["zone"],
                                        m=first["distance_m"])) + caveat
            ),
        }
    nearest = min(
        (geo.distance_to_polygon_m(z.polygon, lat, lon) for z in zones), default=float("inf")
    )
    return {
        "status": "clean",
        "source": source,
        "confidence": reg.get("confidence"),
        "scent_bearing": round(scent_bearing),
        "speed_kmh": round(eff_speed, 1),
        "range_m": geom["range_m"],
        "half_deg": geom["half_deg"],
        "slope": reg.get("slope"),
        "path": path,
        "hit_zones": [], **({"swirls": True} if swirl else {}),
        "text": (
            t("bedding.clean.thermal", lead=lead, m=round(nearest), caveat=caveat)
            if source != "synoptic"
            else t("bedding.clean.wind", lead=lead, dir=compass(scent_bearing),
                   m=round(nearest)) + caveat
        ),
    }


def _outlines(zones: list[Zone]) -> str:
    return json.dumps([z.polygon for z in zones], sort_keys=True)


@lru_cache(maxsize=8)
def _ground_round(outlines: str, steps: int) -> list[tuple[float, float, float]]:
    """The squares of ground round the bedding (`_outlines`) that get a call, and how far
    each is from it. The wind has no part in it, so it is worked out once for the outlines
    rather than for every half hour of the evening."""
    polygons = json.loads(outlines)
    b = geo.bounds(polygons)
    if b is None:
        return []
    min_lat, min_lon, max_lat, max_lon = b
    # Expand the box by roughly the scent range so the useful ground around the
    # bedding is included, not just the bedding itself.
    pad_lat = SCENT_RANGE_M / 111_000.0
    pad_lon = pad_lat * 1.4
    min_lat, max_lat = min_lat - pad_lat, max_lat + pad_lat
    min_lon, max_lon = min_lon - pad_lon, max_lon + pad_lon

    ground = []
    for i in range(steps):
        for j in range(steps):
            lat = min_lat + (max_lat - min_lat) * (i + 0.5) / steps
            lon = min_lon + (max_lon - min_lon) * (j + 0.5) / steps
            near = min(geo.distance_to_polygon_m(p, lat, lon) for p in polygons)
            if near > 0:  # standing in the bedding is not a "spot", safe or otherwise
                ground.append((lat, lon, near))
    return ground


def squares(db: Session) -> list[tuple[float, float]]:
    """Where safe_ground's squares can be, as its cells give their places."""
    zones = [z for z in bedding_zones(db) if _zone_point(z)]
    return [(round(lat, 6), round(lon, 6))
            for lat, lon, _ in _ground_round(_outlines(zones), GROUND_STEPS)] if zones else []


def safe_ground(
    db: Session, *, wind_dir_deg: float | None, wind_speed_kmh: float | None,
    steps: int = GROUND_STEPS,
    cloud_pct: float | None = None, when: datetime | None = None,
) -> dict:
    """Grid of ground where scent would not reach bedding tonight.

    Returned as points with a safe flag rather than a polygon: the honest shape is
    ragged, and smoothing it into a tidy outline would imply precision the inputs
    (one weather grid point, a hand-drawn outline) do not have.
    """
    zones = [z for z in bedding_zones(db) if _zone_point(z)]
    if not zones:
        return {"status": "no_bedding", "cells": [], "note": t("bedding.draw")}
    if wind_dir_deg is None or wind_speed_kmh is None:
        return {"status": "no_wind_data", "cells": [], "note": t("bedding.no_forecast")}

    # Each square has its own air: the forecast's wind as the land leaves it there, or
    # the slope's. With no hill shape loaded they all share the forecast's.
    from app.forecasting import thermal

    tonight = {"when": when or datetime.now(timezone.utc), "wind_dir_deg": wind_dir_deg,
               "wind_speed_kmh": wind_speed_kmh, "cloud_pct": cloud_pct}
    air = thermal.estate_air(db, **tonight)
    probe_lat, probe_lon = _zone_point(zones[0])
    probe = thermal.regime(db, lat=probe_lat, lon=probe_lon, **tonight)
    nothing = {"status": "too_light", "cells": [],
               "note": probe.get("text") or t("bedding.too_light_map")}
    if air is None and probe["source"] == "unknown":
        return nothing

    ground = _ground_round(_outlines(zones), steps)
    if not ground:
        return {"status": "no_bedding", "cells": [], "note": t("bedding.draw")}
    lats, lons, nears = (np.array(v) for v in zip(*ground, strict=True))

    # The same air and the same plume a stand placed there would be judged by, so the
    # shading and the markers can never tell different stories about the same evening
    # (audit B-14). Squares too light for a stand to get a verdict get none either.
    if air is not None:
        here = thermal.calls(air, lats, lons)
        sources = [thermal.SOURCES[k] for k in here["source"]]
        bearings, sure = here["to_deg"], here["sure"]
        speeds, left = np.round(here["carries_kmh"], 1), np.round(here["left"], 2)
        swirls = np.where(here["swirls"], np.round(here["swirl_kmh"], 1), 0.0
                          ) / np.maximum(np.round(here["speed_kmh"], 1), 0.1)
    else:
        sources = [probe["source"]] * len(lats)
        bearings = np.full(len(lats), (float(probe["wind_dir_deg"]) + 180.0) % 360.0)
        speeds, sure = np.full(len(lats), float(probe["wind_speed_kmh"])), np.ones(len(lats), bool)
        swirls, left = np.zeros(len(lats)), np.ones(len(lats))
    called = np.array([s != "unknown" for s in sources])
    if not called.any():
        return nothing
    shapes = [scent_geometry(float(v), s, None if ok else "low", float(w), left=float(k))
              for v, s, ok, w, k in zip(speeds, sources, sure, swirls, left, strict=True)]
    ranges = np.array([g["range_m"] for g in shapes], dtype=float)
    halves = np.array([g["half_deg"] for g in shapes])
    # Further off than this is no decision about this bedding.
    keep = np.flatnonzero(called & (nears <= 1.5 * np.median(ranges[called])))
    if air is not None:
        paths = _plumes(air, lats[keep], lons[keep], ranges[keep], halves[keep])
        hit = np.zeros(len(keep), bool)
        for z in zones:
            hit |= np.isfinite(geo.plumes_reach_polygon(z.polygon, *paths, halves[keep]))
    else:
        hit = [any(scent_hits_zone(lats[k], lons[k], z, bearings[k], max_range=ranges[k],
                                   half_deg=halves[k])[0] for z in zones) for k in keep]
    cells = [{"lat": round(float(lats[k]), 6), "lon": round(float(lons[k]), 6),
              "safe": not reached, "nearest_m": round(float(nears[k])),
              "bearing": round(float(bearings[k]))}
             for k, reached in zip(keep, hit, strict=True)]
    # What most of it was judged by.
    kinds = [sources[k] for k in keep] or [probe["source"]]
    mode = max(set(kinds), key=kinds.count)

    note = t("bedding.safe.note") if mode == "synoptic" else t("bedding.safe.note_calm")
    return {
        "status": "ok",
        "source": mode,
        "scent_bearing": round((float(probe["wind_dir_deg"]) + 180.0) % 360.0),
        "cells": cells,
        "note": note,
    }

