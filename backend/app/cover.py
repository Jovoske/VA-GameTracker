"""What stands on the land: how high and how thick the trees and the brush are.

A forecast's wind is the one 10 m up over open ground. At the height a hunter sits and an
animal smells, brush halves it and a pine wood leaves a fifth of it, so without the cover
no wind model speaks for the ground (forecasting/airflow.py, `near_ground`). The laser that
measured the ground of Spain (terrain.py, relief.py) measured what stands on it too, and
the Instituto Geográfico Nacional's LiDAR map gives the height of every plant and building
on squares of 2.5 m (Mapa LiDAR, CC BY 4.0).

- **As pictures.** The service draws maps and has no table of heights to give. It does take
  a style to draw by (the WMS standard's SLD), so it is asked for a grey that is the height.
- **Kept with the hill shape** (terrain_grid.cover), three numbers a post: how much of the
  ground round it has something tall on it, how tall that is, and how high the rest is.
- **From the first flight** (2009 to 2015): what was felled, burnt or planted since isn't in
  it. Where there is none to be had (abroad, the service away), the land counts as brush.
"""
from __future__ import annotations

import io
import math
from datetime import UTC, datetime, timedelta

import httpx
import numpy as np
from PIL import Image
from sqlalchemy.orm import Session

from app.core.logging import get_logger
from app.estate_area import side_m
from app.models import AppSetting, TerrainGrid
from app.terrain import IGN_BOX, _age_s, get_grid

log = get_logger(__name__)

MAP_API = "https://wms-mapa-lidar.idee.es/lidar"
PLANTS, HOUSES = "gfi-vegetacion-h30", "gfi-edificios-h30"
# Told apart from what an older version kept by this: raise it when the numbers change.
RECIPE = 1
KEY = "cover"
TRY_EVERY = timedelta(hours=20)

PIXEL_M = 2.5         # the squares of the measurement
MOST_PIXELS = 2_000   # in one picture (the service draws up to 4096)
# The heights told apart, m: finest where it matters for somebody sitting.
STEPS = (0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 5.0, 6.0, 7.0, 8.0, 10.0, 12.0, 15.0,
         20.0, 25.0)
TALL_M = 2.5          # over the head of somebody sitting: it shelters rather than rubs


def _style(layer: str) -> str:
    """Draw this layer's heights as a grey of ten times the metres."""
    greys = "".join(f'<ColorMapEntry color="#{round(h * 10):02x}{round(h * 10):02x}'
                    f'{round(h * 10):02x}" quantity="{h:g}"/>' for h in STEPS)
    return (f"<NamedLayer><Name>{layer}</Name><UserStyle><FeatureTypeStyle><Rule>"
            f"<RasterSymbolizer><ColorMap>{greys}</ColorMap></RasterSymbolizer></Rule>"
            "</FeatureTypeStyle></UserStyle></NamedLayer>")


def _ask(south: float, west: float, north: float, east: float, high: int, wide: int
         ) -> np.ndarray:
    """The height of what stands on each square of the box, m, the south first; -1 where
    nothing does."""
    last: Exception | None = None
    for _ in range(3):
        try:
            r = httpx.get(MAP_API, timeout=90, params={
                "service": "WMS", "version": "1.3.0", "request": "GetMap",
                "layers": f"{PLANTS},{HOUSES}", "styles": ",", "crs": "EPSG:4258",
                "bbox": f"{south:.6f},{west:.6f},{north:.6f},{east:.6f}",
                "width": wide, "height": high, "format": "image/png", "transparent": "true",
                "sld_body": ('<StyledLayerDescriptor version="1.0.0">'
                             f"{_style(PLANTS)}{_style(HOUSES)}</StyledLayerDescriptor>"),
            })
            r.raise_for_status()
            if not r.headers.get("content-type", "").startswith("image/png"):
                raise ValueError(f"no picture: {r.text[:120]}")
            seen = np.asarray(Image.open(io.BytesIO(r.content)).convert("RGBA"))
            grey, there = seen[..., 0], seen[..., 3] > 127
            known = np.isin(grey[there], [round(h * 10) for h in STEPS])
            if seen.shape[:2] != (high, wide) or (known.size and known.mean() < 0.99):
                # A colour that is no height of ours: it was drawn some other way.
                raise ValueError("the picture isn't one of heights")
            return np.where(there, grey / 10.0, -1.0)[::-1].astype(np.float32)
        except (httpx.HTTPError, ValueError, OSError) as e:
            last = e
    raise last or RuntimeError("no cover")


def measure(box: dict, steps: int) -> dict:
    """The three numbers at each post of a hill shape over this box, `steps` a side, the
    south first and west to east: `tall`, the share of the ground round it under something
    taller than TALL_M (%), `high`, how tall that is, and `low`, how high the rest is, bare
    ground included (both in tenths of a metre)."""
    if not (box["south"] > IGN_BOX["south"] and box["north"] < IGN_BOX["north"]
            and box["west"] > IGN_BOX["west"] and box["east"] < IGN_BOX["east"]):
        raise LookupError("outside the IGN's map")
    # A square of ground round each post, a whole number of the measurement's across.
    d_lat = (box["north"] - box["south"]) / (steps - 1)
    d_lon = (box["east"] - box["west"]) / (steps - 1)
    wide, high = side_m(box)
    n = max(4, math.ceil(max(wide, high) / (steps - 1) / PIXEL_M))
    at_once = max(1, MOST_PIXELS // n)
    out = np.zeros((3, steps, steps))
    seen = 0
    for i in range(0, steps, at_once):
        for j in range(0, steps, at_once):
            rows, cols = min(at_once, steps - i), min(at_once, steps - j)
            south, west = box["south"] + (i - 0.5) * d_lat, box["west"] + (j - 0.5) * d_lon
            h = _ask(south, west, south + rows * d_lat, west + cols * d_lon, rows * n, cols * n)
            seen += int((h >= 0).sum())
            h = np.maximum(h, 0.0).reshape(rows, n, cols, n).swapaxes(1, 2).reshape(
                rows, cols, n * n)
            tall = h >= TALL_M
            count = tall.sum(-1)
            here = (slice(i, i + rows), slice(j, j + cols))
            out[0][here] = count / (n * n)
            out[1][here] = np.where(count, (h * tall).sum(-1) / np.maximum(count, 1), 0.0)
            out[2][here] = np.where(count < n * n, (h * ~tall).sum(-1)
                                    / np.maximum(n * n - count, 1), 0.0)
    if seen < 0.005 * (steps * n) ** 2:
        # Not a plant in all that ground is a map that isn't there, not a desert.
        raise ValueError("nothing measured here")
    return {"recipe": RECIPE,
            "tall": np.rint(100 * out[0]).astype(int).ravel().tolist(),
            "high": np.rint(10 * out[1]).astype(int).ravel().tolist(),
            "low": np.rint(10 * out[2]).astype(int).ravel().tolist()}


def read(kept: dict | None, steps: int) -> np.ndarray | None:
    """What was kept, as [share under tall cover 0 to 1, its height m, the rest's height m]
    by post; None where there is none that fits this hill shape."""
    if not kept or kept.get("recipe") != RECIPE:
        return None
    try:
        a = np.array([kept["tall"], kept["high"], kept["low"]], dtype=float)
    except (KeyError, TypeError, ValueError):
        return None
    if a.shape != (3, steps * steps):
        return None
    return a.reshape(3, steps, steps) / np.array([100.0, 10.0, 10.0])[:, None, None]


def refresh(db: Session, _lat: float = 0.0, _lon: float = 0.0) -> bool:
    """Measure the cover of the hill shape there is, if that has none (a new hill shape
    comes without). Run by the routine fetch, one go a day. Whether it did."""
    grid: TerrainGrid | None = get_grid(db)
    if grid is None or read(grid.cover, grid.steps) is not None:
        return False
    box = {"south": grid.min_lat, "west": grid.min_lon, "north": grid.max_lat,
           "east": grid.max_lon}
    tried = db.get(AppSetting, KEY)
    asked = {**{k: round(v, 5) for k, v in box.items()}, "steps": grid.steps, "recipe": RECIPE}
    if (tried and tried.value.get("for") == asked
            and _age_s(tried.value.get("at")) < TRY_EVERY.total_seconds()):
        return False
    db.merge(AppSetting(key=KEY, value={"at": datetime.now(UTC).isoformat(), "for": asked}))
    db.commit()
    steps = grid.steps
    try:
        cover = measure(box, steps)
    except Exception as e:
        log.info("cover.unavailable", error=f"{type(e).__name__}: {e}"[:200])
        return False
    # The hill shape may have been loaded again meanwhile, over another box.
    db.refresh(grid)
    if (grid.steps, grid.min_lat, grid.max_lon) != (steps, box["south"], box["east"]):
        return False
    grid.cover = cover
    db.commit()
    log.info("cover.measured", tall_pct=round(float(np.mean(cover["tall"]))),
             posts=len(cover["tall"]))
    return True
