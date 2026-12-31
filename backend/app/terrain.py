"""Terrain: the shape of the ground over the estate, fetched once and kept.

Needed because on a calm evening the synoptic forecast is not the wind the hunter
is standing in. Cold air drains downhill after sunset, and which way "downhill"
points is a property of the ground, not the weather — so it is fetched once and
kept.

In Spain it is the national 25 m model of the Instituto Geográfico Nacional (MDT25,
CC BY 4.0), whose map and air photos the app already shows: one request for the whole
estate, kept as posts 50 m apart, which is what forecasting/airflow.py needs to see a
valley as a valley. Elsewhere, and when that service is away, it is Open-Meteo's
elevation API (Copernicus DEM, ~90 m), asked for posts 250 m apart because it is free,
shared, and counts every point.

Neither sees the small gully you are actually sitting in, which is why everything
downstream of this reports a tendency rather than a certainty.
"""
from __future__ import annotations

import math
import re
import time
from datetime import UTC, datetime, timedelta

import httpx
import numpy as np
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.logging import get_logger
from app.estate_area import side_m, terrain_box
from app.i18n import localize, stored
from app.models import TerrainGrid

log = get_logger(__name__)

ELEVATION_API = "https://api.open-meteo.com/v1/elevation"
MAX_POINTS_PER_CALL = 100  # Open-Meteo's documented limit
IGN_API = "https://servicios.idee.es/wcs-inspire/mdt"
IGN_MODEL = "Elevacion4258_25"
# What that model covers: Spain with its islands. Outside it there is nothing to ask for.
IGN_BOX = {"south": 27.63, "north": 43.93, "west": -18.21, "east": 4.94}

# The IGN's heights are kept 50 m apart: a valley 200 m across is four posts wide, and
# finer than that is finer than a stand is placed by hand. A large estate's posts are
# further apart, so that its air is still worked out in milliseconds.
FINE_POST_M = 50.0
FINE_MAX_STEPS = 161
# Posts wider than this were loaded before that, or from the fallback: worth another try.
COARSE_M = 100.0

# The fallback: ~250 m posts over a 5 km box, in 4 requests.
GRID_STEPS = 20
BOX_KM = 5.0
# The box grows to take in every stand, camera and bedding outline (plus a margin):
# a stand 3 km out of a fixed 5 km box was told its ground was flat (audit B-20).
# Posts stay about POST_M apart, up to MAX_STEPS a side (16 requests).
MAX_BOX_KM = 12.0
POST_M = 250.0
MAX_STEPS = 40

# Open-Meteo is free and unauthenticated, so it is rate limited and we should be
# polite: pace the chunks and back off rather than hammering it.
CHUNK_PAUSE_S = 1.5
MAX_RETRIES = 4


def _get_elevations(lats: list[float], lons: list[float]) -> list[float]:
    """One elevation request, retrying politely through rate limits."""
    params = {
        "latitude": ",".join(f"{v:.5f}" for v in lats),
        "longitude": ",".join(f"{v:.5f}" for v in lons),
    }
    delay = 3.0
    for attempt in range(MAX_RETRIES):
        r = httpx.get(ELEVATION_API, params=params, timeout=45)
        if r.status_code == 429:
            if attempt == MAX_RETRIES - 1:
                raise RuntimeError(
                    "Elevation service is rate limiting us. It is free and shared — "
                    "wait a few minutes and load the terrain again."
                )
            log.info("terrain.rate_limited", attempt=attempt + 1, sleeping=delay)
            time.sleep(delay)
            delay *= 2
            continue
        r.raise_for_status()
        return [float(v) for v in r.json().get("elevation", [])]
    return []


def _from_ign(box: dict) -> tuple[int, list[float]]:
    """(posts a side, their heights, south to north and west to east) for a box in
    Spain, from the IGN's 25 m model in one request."""
    if not (box["south"] > IGN_BOX["south"] and box["north"] < IGN_BOX["north"]
            and box["west"] > IGN_BOX["west"] and box["east"] < IGN_BOX["east"]):
        raise LookupError("outside the IGN's model")
    pad = 0.001  # ~100 m, so the outermost posts have heights on both sides
    r = httpx.get(IGN_API, timeout=60, params=[
        ("service", "WCS"), ("version", "2.0.1"), ("request", "GetCoverage"),
        ("coverageId", IGN_MODEL),
        ("subset", f"Lat({box['south'] - pad:.6f},{box['north'] + pad:.6f})"),
        ("subset", f"Long({box['west'] - pad:.6f},{box['east'] + pad:.6f})"),
        ("format", "ArcGrid"),
    ])
    r.raise_for_status()
    z, south, west, dlat, dlon = _arc_grid(r.text)
    steps = min(FINE_MAX_STEPS,
                max(GRID_STEPS, math.ceil(max(side_m(box)) / FINE_POST_M) + 1))
    rows = (np.linspace(box["south"], box["north"], steps) - south) / dlat - 0.5
    cols = (np.linspace(box["west"], box["east"], steps) - west) / dlon - 0.5
    if rows[0] < 0 or cols[0] < 0 or rows[-1] > z.shape[0] - 1 or cols[-1] > z.shape[1] - 1:
        raise ValueError("the IGN's answer doesn't cover the box")
    i, j = np.minimum(rows.astype(int), len(z) - 2), np.minimum(cols.astype(int), len(z[0]) - 2)
    di, dj = (rows - i)[:, None], (cols - j)[None, :]
    at = ((z[np.ix_(i, j)] * (1 - dj) + z[np.ix_(i, j + 1)] * dj) * (1 - di)
          + (z[np.ix_(i + 1, j)] * (1 - dj) + z[np.ix_(i + 1, j + 1)] * dj) * di)
    return steps, [round(float(v), 1) for v in at.ravel()]


def _arc_grid(answer: str) -> tuple[np.ndarray, float, float, float, float]:
    """The heights in an ArcGrid answer (which comes wrapped in a multipart one), the
    south first, with its south-west corner and the size of a cell in degrees."""
    start = answer.lower().index("ncols")
    lines = list(re.finditer(
        r"^\s*(ncols|nrows|xllcorner|yllcorner|cellsize|dx|dy|nodata_value)\s+(\S+)\s*$",
        answer[start:start + 600], re.M | re.I))
    head = {m[1].lower(): float(m[2]) for m in lines}
    rows, cols = int(head["nrows"]), int(head["ncols"])
    body = answer[start + lines[-1].end():]
    z = np.array(body.split(maxsplit=rows * cols)[:rows * cols], dtype=float)
    if z.size != rows * cols or not np.isfinite(z).all() or z.min() < -100 or z.max() > 4000:
        # The sea and the ground abroad come as a filler no hill in Spain is as high as.
        raise ValueError("the IGN's answer has holes in it")
    size = head.get("cellsize")
    return (z.reshape(rows, cols)[::-1], head["yllcorner"], head["xllcorner"],
            size or head["dy"], size or head["dx"])


def _from_open_meteo(box: dict) -> tuple[int, list[float]]:
    """The same from Open-Meteo, anywhere on earth, with its posts further apart."""
    steps = min(MAX_STEPS, max(GRID_STEPS, math.ceil(max(side_m(box)) / POST_M) + 1))
    lats: list[float] = []
    lons: list[float] = []
    for i in range(steps):
        for j in range(steps):
            lats.append(box["south"] + (box["north"] - box["south"]) * i / (steps - 1))
            lons.append(box["west"] + (box["east"] - box["west"]) * j / (steps - 1))

    elevations: list[float] = []
    for start in range(0, len(lats), MAX_POINTS_PER_CALL):
        if start:
            time.sleep(CHUNK_PAUSE_S)
        elevations.extend(
            _get_elevations(
                lats[start:start + MAX_POINTS_PER_CALL],
                lons[start:start + MAX_POINTS_PER_CALL],
            )
        )

    if len(elevations) != len(lats):
        raise RuntimeError(f"elevation API returned {len(elevations)} of {len(lats)} points")
    return steps, elevations


def fetch_grid(
    db: Session, centre_lat: float, centre_lon: float, *, force: bool = False
) -> TerrainGrid:
    """Download and store the elevation grid over the estate: the square round its
    centre, grown to take in every stand, camera and bedding outline. Idempotent."""
    existing = db.scalar(select(TerrainGrid).order_by(TerrainGrid.created_at.desc()))
    if existing is not None and not force:
        return existing

    box = terrain_box(db, centre_lat, centre_lon, BOX_KM * 1000, MAX_BOX_KM * 1000)
    try:
        steps, elevations = _from_ign(box)
    except Exception as e:
        log.info("terrain.ign_unavailable", error=f"{type(e).__name__}: {e}"[:200])
        if existing is not None and post_m(existing) <= COARSE_M:
            raise  # what there is is better than the fallback: keep it, and say so
        steps, elevations = _from_open_meteo(box)
    return _keep(db, existing, box, steps, elevations)


def _keep(db: Session, grid: TerrainGrid | None, box: dict, steps: int,
          elevations: list[float]) -> TerrainGrid:
    """Store it, over the one there was."""
    if grid is None:
        grid = TerrainGrid(min_lat=0, min_lon=0, max_lat=0, max_lon=0, steps=0, elevations=[])
        db.add(grid)
    grid.min_lat, grid.min_lon = box["south"], box["west"]
    grid.max_lat, grid.max_lon = box["north"], box["east"]
    grid.steps, grid.elevations = steps, elevations
    grid.cover = None  # measured for the posts there were: cover.refresh asks for these
    db.commit()
    log.info("terrain.loaded", points=len(elevations), post_m=round(post_m(grid)),
             relief_m=round(max(elevations) - min(elevations)))
    return grid


def get_grid(db: Session) -> TerrainGrid | None:
    return db.scalar(select(TerrainGrid).order_by(TerrainGrid.created_at.desc()))


def post_m(grid: TerrainGrid) -> float:
    """How far apart the hill shape's posts are, in metres."""
    return max(side_m({"south": grid.min_lat, "north": grid.max_lat,
                       "west": grid.min_lon, "east": grid.max_lon})) / (grid.steps - 1)


def covers(grid: TerrainGrid, lat: float, lon: float) -> bool:
    """Whether the hill shape reaches this spot."""
    return grid.min_lat <= lat <= grid.max_lat and grid.min_lon <= lon <= grid.max_lon


# ── loading it from the map ─────────────────────────────────────────────────
# The download takes 5 to 30 s when the service is kind and minutes when it rate
# limits us, so the map's button starts it and asks how it went (audit B-18) instead
# of holding a request (and the hunter) for all of it. Where it is lives in
# app_settings, so every worker process of the server reads the same answer.

STATUS_KEY = "terrain_status"
# A download "loading" for longer than this died with its process: start another.
LOADING_STALE_S = 10 * 60
# Kept in English in the status, and said in the reader's language (load_status).
FAILED_WORDS = {
    "busy": stored("terrain.busy"),
    "down": stored("terrain.down"),
}


def load_status(db: Session) -> dict:
    """{"state": "none" | "loading" | "loaded" | "failed", "error": words or None, ...}."""
    from app.models import AppSetting

    row = db.get(AppSetting, STATUS_KEY)
    value = dict(row.value) if row else {}
    grid = get_grid(db)
    if value.get("state") == "loading" and _age_s(value.get("started_at")) > LOADING_STALE_S:
        value = {**value, "state": "failed", "error": FAILED_WORDS["down"]}
    if value.get("state") not in ("loading", "failed"):
        value = {"state": "loaded" if grid is not None else "none",
                 "finished_at": value.get("finished_at")}
    value["error"] = localize(value.get("error"))
    # A reload updates the grid's row in place, so its created_at is the first load.
    loaded = value.get("finished_at") if value["state"] == "loaded" else None
    value["loaded_at"] = loaded or (grid.created_at if grid is not None else None)
    return value


def _age_s(iso: str | None) -> float:
    try:
        return (datetime.now(UTC) - datetime.fromisoformat(iso)).total_seconds()
    except (TypeError, ValueError):
        return float("inf")


def _set_status(db: Session, value: dict) -> None:
    from app.models import AppSetting

    row = db.get(AppSetting, STATUS_KEY, with_for_update=True)
    if row is None:
        db.add(AppSetting(key=STATUS_KEY, value=value))
    else:
        row.value = value
    db.commit()


def start_load(db: Session) -> tuple[dict, bool]:
    """Mark a download as started, unless one already is. (status, started)."""
    from sqlalchemy.dialects.postgresql import insert

    from app.models import AppSetting

    # The row first, so two first-ever presses queue on its lock rather than both
    # inserting it.
    db.execute(insert(AppSetting).values(key=STATUS_KEY, value={})
               .on_conflict_do_nothing(index_elements=[AppSetting.key]))
    row = db.get(AppSetting, STATUS_KEY, with_for_update=True,
                 populate_existing=True)
    now = row.value if row else {}
    if now.get("state") == "loading" and _age_s(now.get("started_at")) <= LOADING_STALE_S:
        db.rollback()
        return load_status(db), False
    _set_status(db, {"state": "loading", "started_at": datetime.now(UTC).isoformat()})
    return load_status(db), True


def load_in_background(centre_lat: float, centre_lon: float) -> None:
    """fetch_grid on its own session, after the button's answer has gone back. What
    went wrong is logged in full; the map gets a short line it can show."""
    from app.core import db as core_db

    with core_db.SessionLocal() as db:
        try:
            fetch_grid(db, centre_lat, centre_lon, force=True)
            _set_status(db, {"state": "loaded", "finished_at": datetime.now(UTC).isoformat()})
        except Exception as e:
            db.rollback()
            log.warning("terrain.load_failed", error=f"{type(e).__name__}: {e}"[:500])
            busy = isinstance(e, RuntimeError) and "rate limit" in str(e).lower() or (
                isinstance(e, httpx.HTTPStatusError) and e.response.status_code == 429)
            _set_status(db, {"state": "failed", "finished_at": datetime.now(UTC).isoformat(),
                             "error": FAILED_WORDS["busy" if busy else "down"]})


# One go a day at a better hill shape: the ground is not going anywhere.
SHARPEN_EVERY = timedelta(hours=20)
SHARPEN_KEY = "terrain_sharpened"


def sharpen(db: Session, centre_lat: float, centre_lon: float) -> bool:
    """Load the hill shape again when it is missing, or was loaded coarse (every one was,
    before airflow.py needed to see the valleys). Run by the routine fetch, so nobody has
    to know there is a button for it. Whether it loaded one."""
    from app.models import AppSetting

    grid = get_grid(db)
    if grid is not None and post_m(grid) <= COARSE_M:
        return False
    row = db.get(AppSetting, SHARPEN_KEY)
    if row and _age_s(row.value.get("at")) < SHARPEN_EVERY.total_seconds():
        return False
    db.merge(AppSetting(key=SHARPEN_KEY, value={"at": datetime.now(UTC).isoformat()}))
    db.commit()
    if grid is None:
        fetch_grid(db, centre_lat, centre_lon)
        return True
    box = terrain_box(db, centre_lat, centre_lon, BOX_KM * 1000, MAX_BOX_KM * 1000)
    try:
        steps, elevations = _from_ign(box)
    except Exception as e:
        log.info("terrain.ign_unavailable", error=f"{type(e).__name__}: {e}"[:200])
        return False
    _keep(db, grid, box, steps, elevations)
    return True
