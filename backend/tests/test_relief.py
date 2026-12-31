"""The LiDAR map (app/relief.py): the estate's ground drawn from the IGN's heights.

What is checked: that the heights land where they belong, that the drawing shows what it is
for (a slope's light, a track, a hollow, a contour), that it is drawn once and again only
when it has to be, and that only somebody signed in gets it.
"""
from __future__ import annotations

import io
import math
from datetime import UTC, datetime, timedelta

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import mend, relief, terrain
from app.core.config import settings
from app.core.security import create_access_token
from app.models import AppSetting, Estate, Stand, User

from .conftest import requires_db

LAT, LON = 39.09, -1.36
REAL_ASK = relief._ask


def _box(km: float) -> dict:
    d = km / 2 / 111.32
    e = d / math.cos(math.radians(LAT))
    return {"south": LAT - d, "north": LAT + d, "west": LON - e, "east": LON + e}


def _heights(monkeypatch, height) -> list:
    """The IGN's service, answering with this ground; the boxes asked for."""
    asked = []

    def ask(south, west, north, east):
        asked.append((south, west, north, east))
        d = 5e-5
        lat = south + d * (np.arange(math.ceil((north - south) / d)) + 0.5)
        lon = west + d * (np.arange(math.ceil((east - west) / d)) + 0.5)
        return height(*np.meshgrid(lon, lat)), south, west, d, d

    def around(box):
        pad, d = 0.001, 0.000225
        south, west = box["south"] - pad, box["west"] - pad
        lat = np.arange(south + d / 2, box["north"] + pad, d)
        lon = np.arange(west + d / 2, box["east"] + pad, d)
        return height(*np.meshgrid(lon, lat)), south, west, d, d

    monkeypatch.setattr(relief, "_ask", ask)
    monkeypatch.setattr(terrain, "ign_25", around)
    monkeypatch.setattr(mend, "elsewhere", lambda la, lo: slope(*np.meshgrid(lo, la)))
    return asked


def slope(lon, lat):
    """Rising to the north, and a little to the east."""
    return 700 + (lat - LAT) * 9000 + (lon - LON) * 2000


def test_every_height_lands_on_its_own_spot(monkeypatch):
    asked = _heights(monkeypatch, slope)
    z, x0, y0 = relief.heights(_box(4.4))
    assert len(asked) == 9, "in pieces a request can carry"
    zoom = relief.HEIGHTS_ZOOM
    lat = relief._lats(np.arange(y0, y0 + z.shape[0]) + 0.5, zoom)
    lon = relief._lons(np.arange(x0, x0 + z.shape[1]) + 0.5, zoom)
    assert lat[0] > lat[-1], "the north first"
    # No seam between the pieces either.
    assert np.abs(z - slope(*np.meshgrid(lon, lat))).max() < 0.02
    with pytest.raises(LookupError):
        relief.heights({"south": 60.0, "north": 60.1, "west": 24.0, "east": 24.1})


def test_the_service_is_asked_for_heights_between_its_own(monkeypatch):
    """Without it every fifth height comes twice, which shows as stripes on the map."""
    seen = {}

    class Answer:
        text = ("ncols 2\nnrows 2\nxllcorner -1.4\nyllcorner 39.0\ndx 0.1\ndy 0.1\n"
                "1 2\n3 4\n")

        def raise_for_status(self):
            pass

    def get(url, params, timeout):
        seen["url"], seen["params"] = url, params
        return Answer()

    monkeypatch.setattr(relief.httpx, "get", get)
    z, *_ = REAL_ASK(39.0, -1.4, 39.2, -1.2)
    assert z.tolist() == [[3, 4], [1, 2]]
    assert ("interpolation", "BILINEAR") in seen["params"] and seen["url"] == terrain.IGN_API
    assert ("subset", "Lat(39.000000,39.200000)") in seen["params"]


def _tone(z: np.ndarray, zoom: int = 15, cell: float = 1.85) -> np.ndarray:
    return relief._paint(z.astype(np.float32), cell, 600.0, 900.0, zoom).mean(axis=2)


def test_the_drawing_shows_the_ground():
    n = 160
    y, x = np.mgrid[0:n, 0:n] * 1.85
    # Lit from the north-west: a side facing it is lighter than the one facing away.
    hill = 700 + 40 * np.exp(-((x - 148) ** 2 + (y - 148) ** 2) / 50 ** 2)
    tone = _tone(hill)
    assert tone[60, 60] > tone[100, 100] + 15 and tone[100, 100] > 20
    # A track worn a hand deep across a field shows, and a ravine is dark at the bottom.
    field = np.full((n, n), 703.0)
    field[78:81] -= 0.25
    tone = _tone(field)
    assert tone[79, 80] < tone[40, 80] - 6
    ravine = 700 + np.minimum(20.0, np.abs(x - 148) * 0.8)
    tone = _tone(ravine)
    assert tone[80, 80] < 0.75 * tone[80, 20]
    # A line every ten metres up an even slope, and none on the level.
    lines = relief._contours(700 + x * 0.2, 1.85, 10.0, np.full((n, n), 0.2))[80]
    ups = (np.diff((lines > 0.3).astype(int)) == 1).sum()
    assert ups == pytest.approx(n * 1.85 * 0.2 / 10, abs=1)
    assert relief._contours(field, 1.85, 10.0, np.zeros((n, n))).max() == 0


def test_the_pictures_fit_together_and_fade_out_at_the_edge(monkeypatch):
    _heights(monkeypatch, slope)
    z, x0, y0 = relief.heights(_box(1.6))
    made = {(zoom, x, y): np.asarray(im)
            for zoom, x, y, im in relief.pictures(z, x0, y0, LAT, range(13, 17))}
    assert {k[0] for k in made} == {13, 14, 15, 16}
    for zoom in (13, 14, 15, 16):
        px, py = relief._x(LON, zoom), relief._y(LAT, zoom)
        a = made[zoom, int(px // relief.SIDE), int(py // relief.SIDE)]
        assert a[int(py % relief.SIDE), int(px % relief.SIDE), 3] == 255
    # Past the ground there is nothing, so the IGN's picture shows.
    edges = np.concatenate([a[..., 3].ravel() for k, a in made.items() if k[0] == 13])
    assert edges.min() == 0 and edges.max() == 255 and ((edges > 60) & (edges < 200)).any()
    # Two squares side by side carry on without a step: neither knew of the other.
    pairs = [(k, (k[0], k[1] + 1, k[2])) for k in made
             if k[0] == 16 and (k[0], k[1] + 1, k[2]) in made]
    seen = 0
    for a, b in pairs:
        left, right = made[a][:, -1].astype(int), made[b][:, 0].astype(int)
        solid = (left[:, 3] == 255) & (right[:, 3] == 255)
        if solid.any():
            seen += 1
            assert np.abs(left[solid, :3] - right[solid, :3]).mean() < 8
    assert seen


# ── drawn once, and kept ─────────────────────────────────────────────────────


@pytest.fixture
def estate(db_session, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "media_root", str(tmp_path / "media"))
    monkeypatch.setattr(terrain, "BOX_KM", 1.2)
    # A square or two of each: the drawing itself is checked above.
    monkeypatch.setattr(relief, "MAX_ZOOM", 13)
    monkeypatch.setattr(relief, "FAR_M", 6_000.0)
    e = Estate(name="Piedras Lisas", timezone="Europe/Madrid", lat=LAT, lon=LON)
    db_session.add(e)
    db_session.commit()
    return e


def _a_day_later(db) -> None:
    row = db.get(AppSetting, relief.KEY)
    row.value = {**row.value,
                 "tried_at": (datetime.now(UTC) - timedelta(days=1)).isoformat()}
    db.commit()


def _files() -> list:
    return sorted(relief.folder("x").parent.rglob("*.webp"))


@requires_db
def test_it_is_drawn_once_and_again_when_the_estate_outgrows_it(
        db_session, estate, monkeypatch):
    assert relief.info(db_session) is None
    asked = _heights(monkeypatch, slope)
    assert relief.refresh(db_session, LAT, LON) is True and asked
    first = relief.info(db_session)
    assert (first["min_zoom"], first["max_zoom"]) == (11, 13)
    assert _files() and all(first["version"] in str(f) for f in _files())
    # Drawn is drawn, today and any other day.
    asked.clear()
    _a_day_later(db_session)
    assert relief.refresh(db_session, LAT, LON) is False and asked == []
    # A stand put down outside it.
    db_session.add(Stand(estate_id=estate.id, name="Lejos", lat=LAT + 0.02, lon=LON))
    db_session.commit()
    assert relief.refresh(db_session, LAT, LON) is True
    second = relief.info(db_session)
    assert second["version"] != first["version"] and second["box"]["north"] > LAT + 0.02
    assert all(second["version"] in str(f) for f in _files()), "the old one is cleared away"
    # Another way of drawing it, or its files gone.
    monkeypatch.setattr(relief, "RECIPE", relief.RECIPE + 1)
    _a_day_later(db_session)
    assert relief.refresh(db_session, LAT, LON) is True
    third = relief.info(db_session)["version"]
    assert third != second["version"]
    relief.shutil.rmtree(relief.folder(third))
    _a_day_later(db_session)
    assert relief.refresh(db_session, LAT, LON) is True and _files()


@requires_db
def test_the_land_round_the_estate_is_drawn_with_it(db_session, estate, monkeypatch):
    """One picture of both for the zooms further out, in the same light and colours."""
    _heights(monkeypatch, slope)
    relief.refresh(db_session, LAT, LON)
    told = relief.info(db_session)
    near, far = told["box"], told["far"]["box"]
    assert (told["far"]["min_zoom"], told["far"]["max_zoom"]) == (8, 12)
    assert far["north"] - near["north"] == pytest.approx(6 / 111.32, rel=0.01)
    zooms = {int(f.parent.parent.name) for f in _files()}
    assert zooms == {8, 9, 10, 11, 12, 13}

    def colour(zoom, lat, lon):
        px, py = relief._x(lon, zoom), relief._y(lat, zoom)
        at = relief.picture(told["version"], zoom, int(px // relief.SIDE), int(py // relief.SIDE))
        a = np.asarray(Image.open(at).convert("RGBA")).astype(int)
        return a[int(py % relief.SIDE), int(px % relief.SIDE)]

    inside, past = (colour(12, near["north"] + d, LON) for d in (-0.0008, 0.0008))
    assert inside[3] == past[3] == 255 and np.abs(inside - past).max() < 45, "no edge there"
    assert colour(12, far["north"] - 0.001, LON)[3] < 60, "but one far out, and a soft one"


def _read(im: Image.Image) -> np.ndarray:
    """A picture of heights back as metres, the way the map does it."""
    return np.asarray(im.convert("RGB")).astype(float) @ np.array([256, 1, 1 / 256]) - 32768


def test_the_heights_for_3d_are_the_lands_own_over_its_lowest_spot(monkeypatch):
    monkeypatch.setattr(relief, "FAR_FADE_M", 300.0)
    n = 600
    x0, y0 = int(relief._x(LON, 12)) - n // 2, int(relief._y(LAT, 12)) - n // 2
    rows = np.arange(n)[:, None]
    z = (500 + 0.3 * rows + 40 * np.sin(np.arange(n) / 30)[None, :]).astype(np.float32)
    made = {(zoom, x, y): _read(im) for zoom, x, y, im in relief.shapes(z, x0, y0, LAT)}
    assert {k[0] for k in made} == set(range(8, 14))
    # Every post of the closest zoom, where the land is away from its edge.
    seen = 0
    for (zoom, x, y), a in made.items():
        if zoom != 13:
            continue
        assert a.shape == (256, 256) and a.min() >= 0
        for i in range(0, 256, 15):
            for j in range(0, 256, 15):
                r, c = y * 256 + i - y0, x * 256 + j - x0
                if 60 < r < n - 60 and 60 < c < n - 60:
                    seen += 1
                    assert a[i, j] == pytest.approx(z[r, c] - z.min(), abs=0.13)
                elif not (0 <= r < n and 0 <= c < n):
                    assert a[i, j] == 0, "past the land there is nothing"
    assert seen > 300
    # At its edge it comes down to that, instead of ending in a cliff.
    whole = {k: a for k, a in made.items() if k[0] == 13}
    edge = max(a[i, x0 - k[1] * 256] for k, a in whole.items() if k[1] == x0 // 256
               for i in range(256))
    assert edge < 1


@requires_db
def test_a_drawing_from_before_3d_gets_its_heights_without_being_drawn_again(
        db_session, estate, monkeypatch):
    asked = _heights(monkeypatch, slope)
    relief.refresh(db_session, LAT, LON)
    whole = relief.info(db_session)
    assert whole["ground"] == {"box": whole["far"]["box"], "min_zoom": 8, "max_zoom": 13}
    x, y = (int(f(v, 12) // 256) for f, v in ((relief._x, LON), (relief._y, LAT)))
    with Image.open(relief.shape(whole["version"], 13, x, y)) as im:
        assert _read(im).max() > 100
    # As the version before this one left it.
    row = db_session.get(AppSetting, relief.KEY)
    row.value = {k: v for k, v in row.value.items() if k != "ground"}
    db_session.commit()
    relief.shutil.rmtree(relief.folder(whole["version"]) / "ground")
    asked.clear()
    assert relief.refresh(db_session, LAT, LON) is True and asked == [], "the same day, at once"
    assert relief.info(db_session) == whole
    assert relief.shape(whole["version"], 13, x, y).is_file()
    assert relief.refresh(db_session, LAT, LON) is False


@requires_db
def test_the_mistakes_in_the_heights_are_not_drawn(db_session, estate, monkeypatch):
    def pit(lon, lat):
        return slope(lon, lat) - 300 * ((abs(lat - LAT) < 0.002) & (abs(lon - LON) < 0.002))

    drawn = []
    pieces = relief._pieces
    monkeypatch.setattr(relief, "_pieces", lambda z, *a: drawn.append(
        z[z.shape[0] // 2, z.shape[1] // 2]) or pieces(z, *a))
    asked = _heights(monkeypatch, pit)
    whole = mend.elsewhere
    # Nobody to say so: they are drawn as they came, and looked at again another day.
    monkeypatch.setattr(mend, "elsewhere", lambda la, lo: [][0])
    assert relief.refresh(db_session, LAT, LON) is True and max(drawn) < 500
    before = relief.info(db_session)["version"]
    asked.clear()
    assert relief.refresh(db_session, LAT, LON) is False
    _a_day_later(db_session)
    assert relief.refresh(db_session, LAT, LON) is False and asked == [], "not all of it again"
    monkeypatch.setattr(mend, "elsewhere", whole)
    _a_day_later(db_session)
    drawn.clear()
    assert relief.refresh(db_session, LAT, LON) is True and min(drawn) > 600
    assert relief.info(db_session)["version"] != before, "a phone keeps a version for good"
    _a_day_later(db_session)
    assert relief.refresh(db_session, LAT, LON) is False


@requires_db
def test_where_the_ign_has_no_land_the_other_source_goes_on(db_session, estate, monkeypatch):
    """The sea and the neighbours, within sight of an estate near the edge of Spain."""
    _heights(monkeypatch, slope)

    def abroad(box):
        raise ValueError("the IGN's answer has holes in it")

    monkeypatch.setattr(terrain, "ign_25", abroad)
    z, x0, y0, patches, checked = relief.far_heights(relief._grown(_box(1.2), 3_000))
    lat = relief._lats(np.arange(y0, y0 + z.shape[0]) + 0.5, relief.FAR_ZOOM)
    assert z[:, 0] == pytest.approx(slope(relief._lons(np.array([x0 + 0.5]), relief.FAR_ZOOM),
                                          lat), abs=0.1)
    assert patches == [] and checked


@requires_db
def test_with_the_ign_away_the_old_one_stays_and_it_is_asked_once_a_day(
        db_session, estate, monkeypatch):
    _heights(monkeypatch, slope)
    relief.refresh(db_session, LAT, LON)
    before, files = relief.info(db_session), _files()
    monkeypatch.setattr(relief, "RECIPE", relief.RECIPE + 1)
    tries = []

    def away(*box):
        tries.append(box)
        raise relief.httpx.ConnectError("no route")

    monkeypatch.setattr(relief, "_ask", away)
    _a_day_later(db_session)
    with pytest.raises(relief.httpx.ConnectError):
        relief.refresh(db_session, LAT, LON)
    n = len(tries)
    assert n and relief.refresh(db_session, LAT, LON) is False and len(tries) == n
    assert relief.info(db_session) == before and _files() == files


@requires_db
def test_the_map_gets_it_and_only_for_somebody_signed_in(db_session, estate, monkeypatch):
    from app.core.db import get_db
    from app.main import app

    _heights(monkeypatch, slope)
    relief.refresh(db_session, LAT, LON)
    viewer = User(estate_id=estate.id, email="viewer@x.es", password_hash="x", role="viewer")
    db_session.add(viewer)
    db_session.commit()
    app.dependency_overrides[get_db] = lambda: db_session
    try:
        client = TestClient(app)
        me = {"Authorization": f"Bearer {create_access_token(str(viewer.id))}"}
        told = client.get("/api/map/tonight", headers=me).json()["relief"]
        assert told == relief.info(db_session)
        x, y = (int(f(v, 13) // relief.SIDE) for f, v in ((relief._x, LON), (relief._y, LAT)))
        path = f"/api/map/relief/13/{x}/{y}"
        assert client.get(f"{path}?v={told['version']}").status_code in (401, 403)
        got = client.get(f"{path}?v={told['version']}", headers=me)
        assert got.status_code == 200 and got.headers["content-type"] == "image/webp"
        assert "immutable" in got.headers["cache-control"]
        assert Image.open(io.BytesIO(got.content)).size == (512, 512)
        # And the land's heights, for the map in 3D, the same way.
        g = f"/api/map/relief/ground/13/{x}/{y}"
        assert client.get(f"{g}?v={told['version']}").status_code in (401, 403)
        got = client.get(f"{g}?v={told['version']}", headers=me)
        assert got.status_code == 200 and "immutable" in got.headers["cache-control"]
        assert Image.open(io.BytesIO(got.content)).size == (256, 256)
        assert client.get(f"{g}?v=000000000000", headers=me).status_code == 404
        # Past the estate, an older drawing, and nothing that is not one.
        assert client.get(f"/api/map/relief/13/0/0?v={told['version']}",
                          headers=me).status_code == 404
        assert client.get(f"{path}?v=000000000000", headers=me).status_code == 404
        assert client.get(f"{path}?v=../../secrets", headers=me).status_code == 422
        assert client.get(path, headers=me).status_code == 422
    finally:
        app.dependency_overrides.clear()
