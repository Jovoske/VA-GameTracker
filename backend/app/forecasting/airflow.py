"""The air over the ground: what the forecast's one wind becomes in these valleys.

The forecast is one wind for some kilometres, 10 m up over open ground. Down here five
things change it, and they are worked out for every spot of the estate at once, at a given
moment:

- **The shape of the land.** Air squeezes over a crest and round a hill, and slows in
  the wide of a valley. Solved as a layer of air that may not pile up anywhere (what
  goes in must come out: a mass-consistent flow, as WindNinja does it), shallow on a
  still night, when it goes round a hill, and deep on a warm day, when it goes over.
- **The sun.** Where it stands, how square it falls on each slope, and which slopes the
  next ridge already shades. A warm slope draws air up it. An east slope starts to cool
  while the one across the valley is still in the sun.
- **The cooling.** Ground that has lost the sun chills the air on it, which runs down
  the slope, gathers in the valley and follows it. A cloudy sky holds the heat in and
  this fades out.
- **The valleys.** Cold air lying in one keeps a light wind off its floor. What gets in
  goes along it rather than across. A strong wind sweeps both away.
- **What grows on it** (`near_ground`). All of this is the air at SCENT_M, where a hunter
  sits and an animal smells. Grass leaves seven tenths of the forecast's wind down there,
  brush half, a pine wood a fifth or less. So the slopes' own air, which is made on the
  ground, wins far more often there than ten metres up.

The slope wind's speed is the balance of the push down the slope against drag (Mahrt
1982, in the form of the CALMET model, with CALMET's numbers).

It is a tendency, not a measurement. Nobody has held this against an instrument on the
estate, the ground is known to 25 m or so and the trees as they stood when they were last
measured (app/cover.py): what a gully does the last few metres is still read with a puff
of powder. Everything built on this keeps its width for that (bedding.scent_geometry).

Pure numpy, and no database: thermal.py asks for the estate's air and puts it in words.
"""
from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta

import numpy as np
from astral import Observer
from astral.sun import azimuth, elevation

M_PER_DEG = 111_320.0
KMH = 3.6
G = 9.81
RHO_CP_T = 1.15 * 1005.0 * 288.0  # what a watt has to warm: air's density, heat, temperature

# ── the ground's heat, W/m2 ──
ALBEDO = 0.2
SKY_LOSS = 90.0        # what dry ground radiates away under a clear sky
DAY_SHARE = 0.45       # of what the sun leaves, the share that warms the air (dry ground)
NIGHT_SHARE = 0.35     # and of what the sky takes, the share the air gives up
# The air follows the ground's heat with a lag, so that drainage has settled everywhere
# about three quarters of an hour after sunset and is on its way before that.
LAG = timedelta(minutes=30)
HISTORY = [timedelta(minutes=20 * k) for k in range(6)]

# ── the slope wind ──
DEPTH = 0.05           # the moving layer, as a part of the height it has come down
DRAG_DOWN, DRAG_UP = 0.08, 2.0
LONGEST_M = 3_000.0    # a valley wind stops gaining after some kilometres
AHEAD_M = 200.0        # which way air leaves a spot: where it is this much further on
# Cloud over this holds the heat in, and by the second number nothing drains.
CLOUD_FADE = (75.0, 95.0)
MIXED_OUT_MS = 4.0     # a wind near this stirs the slope wind away

# ── the forecast's wind over the land ──
LAYER_NIGHT_M, LAYER_DAY_M = 120.0, 400.0
STABLE_N = 0.025       # how hard a still night's layers resist being stirred, 1/s
VALLEY_REACH_M = 600.0 # a valley is ground with higher ground this near on both sides
LIGHT_KMH = 8.0        # under this a forecast's wind hardly reaches the ground

# ── how much of it is left near the ground ──
SCENT_M = 2.0          # where somebody sits, and where an animal has its nose
FORECAST_M = 10.0      # the forecast's height,
OPEN_ROUGH_M = 0.03    # over the short grass its wind is for
BLEND_M = 60.0         # up here the wind no longer knows what it blows over
WOOD = 0.25            # from this share of tall cover it is a wood, not trees in the open
LEAST_LEFT = 0.1
# With nobody to say what grows there: brush and the odd tree.
UNKNOWN_COVER = (0.05, 4.0, 0.7)


def near_ground(tall, high, low):
    """How much of the forecast's wind is left at SCENT_M, 0 to 1, where this share of the
    ground has something `high` metres tall on it and the rest `low` metres.

    In the open, the way wind grows with height over ground this rough (the log law), from
    BLEND_M down. In a wood, the measured rule of the wildfire models (Albini and Baughman
    1979; Andrews 2012), which know the wind at eye level under trees better than anybody.
    Between a few trees and a wood, between the two."""
    h = np.minimum(low, 1.4)
    rough = np.maximum(OPEN_ROUGH_M, 0.13 * h)
    aloft = math.log(BLEND_M / OPEN_ROUGH_M) / math.log(FORECAST_M / OPEN_ROUGH_M)
    open_ = aloft * np.log((SCENT_M - 0.65 * h) / rough) / np.log((BLEND_M - 0.65 * h) / rough)
    feet = np.maximum(high, 3.0) / 0.3048
    # The crowns fill about a fifth of the room under their tops, times their share of it.
    filled = 0.2 * np.maximum(tall, WOOD)
    wood = 0.87 * 0.555 / (np.sqrt(filled * feet)
                           * np.log((20.0 + 0.36 * feet) / (0.13 * feet)))
    into = np.minimum(1.0, np.asarray(tall) / WOOD)
    return np.clip(open_ * (1.0 - into) + np.minimum(wood, open_) * into, LEAST_LEFT, 1.0)


def _blur(a: np.ndarray, sigma: float, land: bool = False) -> np.ndarray:
    """A soft average, `sigma` in cells. Past the edge the values stay as they were there;
    `land` goes on sloping as it did."""
    if sigma < 0.3:
        return a
    r = max(1, int(3 * sigma + 0.5))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    for axis in (0, 1):
        pad = [(r, r) if ax == axis else (0, 0) for ax in (0, 1)]
        p = (np.pad(a, pad, mode="reflect", reflect_type="odd") if land
             else np.pad(a, pad, mode="edge"))
        a = sum(w * np.take(p, np.arange(i, i + a.shape[axis]), axis=axis)
                for i, w in enumerate(k))
    return a


@dataclass(eq=False)
class Ground:
    """What never changes about a piece of land, worked out once. Row 0 is the south."""

    south: float
    west: float
    north: float
    east: float
    z: np.ndarray                     # metres, smoothed to the size of a hillside
    dx: float                         # metres between posts, eastwards
    dy: float
    up_e: np.ndarray = field(repr=False)     # the slope's gradient, eastwards
    up_n: np.ndarray = field(repr=False)
    drain_e: np.ndarray = field(repr=False)  # which way air runs off, unit length
    drain_n: np.ndarray = field(repr=False)
    fall: np.ndarray = field(repr=False)     # how steeply, along that way (sine)
    above_m: np.ndarray = field(repr=False)  # how far it has run to get here
    below_m: np.ndarray = field(repr=False)  # and how far it still can
    depth_m: np.ndarray = field(repr=False)  # how deep in a valley this lies
    axis_e: np.ndarray = field(repr=False)   # which way that valley runs, unit length
    axis_n: np.ndarray = field(repr=False)
    long: np.ndarray = field(repr=False)     # 1 a trench, 0 a bowl with no long way
    cover: np.ndarray | None = field(default=None, repr=False)  # cover.read: what grows there
    left: np.ndarray = field(init=False, repr=False)   # of the forecast's wind, near_ground
    woods: np.ndarray = field(init=False, repr=False)  # 1 a closed wood, 0 no trees
    _over: dict = field(default_factory=dict, repr=False)
    _coarser: Ground | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        if self.cover is None:
            tall, high, low = (np.full(self.z.shape, v) for v in UNKNOWN_COVER)
        else:
            # The wind takes a hundred metres or so to get used to what it blows into.
            wide = 60.0 / ((self.dx + self.dy) / 2)
            tall, low = _blur(self.cover[0], wide), _blur(self.cover[2], wide)
            high = _blur(self.cover[0] * self.cover[1], wide) / np.maximum(tall, 1e-3)
        self.left = near_ground(tall, high, low)
        self.woods = np.minimum(1.0, tall / (2 * WOOD))

    @classmethod
    def build(cls, south: float, west: float, north: float, east: float,
              elevations: np.ndarray, cover: np.ndarray | None = None) -> Ground:
        z0 = np.asarray(elevations, dtype=float)
        rows, cols = z0.shape
        dy = (north - south) / (rows - 1) * M_PER_DEG
        dx = (east - west) / (cols - 1) * M_PER_DEG * math.cos(math.radians((north + south) / 2))
        cell = (dx + dy) / 2
        z = _blur(z0, 50.0 / cell, land=True)
        up_n, up_e = np.gradient(z, dy, dx)
        to, dist, filled = _runoff(z, dx, dy)
        order = np.argsort(-filled, axis=None, kind="stable")
        above, below = np.zeros(z.size), np.zeros(z.size)
        for c in order:
            t = to[c]
            if t >= 0:
                above[t] = max(above[t], above[c] + dist[c])
        for c in order[::-1]:
            t = to[c]
            if t >= 0:
                below[c] = below[t] + dist[c]
        # Follow the run-off a couple of hundred metres: down the slope from high up,
        # along the valley from its floor.
        at, gone = np.arange(z.size), np.zeros(z.size)
        for _ in range(max(1, round(AHEAD_M / cell))):
            nxt = to[at]
            on = nxt >= 0
            gone[on] += dist[at[on]]
            at = np.where(on, nxt, at)
        rc = np.arange(z.size)
        de = ((at % cols) - (rc % cols)) * dx
        dn = ((at // cols) - (rc // cols)) * dy
        drop = np.maximum(0.0, z.ravel() - z.ravel()[at])
        fall = np.where(gone > 0, drop / np.maximum(gone, 1.0), 0.0).reshape(rows, cols)
        far = np.maximum(np.hypot(de, dn), 1.0)
        # Eight ways only, from post to post: smoothed over a post or two they are not.
        de = _blur((de / far).reshape(rows, cols), 70.0 / cell)
        dn = _blur((dn / far).reshape(rows, cols), 70.0 / cell)
        size = np.hypot(de, dn)
        ok = size > 0.05
        de = np.where(ok, de / np.maximum(size, 1e-9), 0.0)
        dn = np.where(ok, dn / np.maximum(size, 1e-9), 0.0)
        return cls(
            south, west, north, east, z, dx, dy, up_e, up_n, de, dn,
            # Where the ways round about it disagree (a pass, a flat), little runs.
            np.sin(np.arctan(_blur(fall, 50.0 / cell))) * np.minimum(1.0, size / 0.6),
            np.minimum(LONGEST_M, _blur(above.reshape(rows, cols), 50.0 / cell)),
            np.minimum(LONGEST_M, below.reshape(rows, cols)),
            *_valleys(z, dx, dy), cover,
        )

    # ── places ──
    def spot(self, lat, lon) -> tuple[np.ndarray, np.ndarray]:
        """(row, column) of a place, as fractions; outside the grid they run off it."""
        rows, cols = self.z.shape
        return ((np.asarray(lat, float) - self.south) / (self.north - self.south) * (rows - 1),
                (np.asarray(lon, float) - self.west) / (self.east - self.west) * (cols - 1))

    def coarser(self) -> Ground:
        """The same land on every other post: an eighth of the work for flow.py, and the
        same air but for the narrowest gullies."""
        if self._coarser is None:
            rows, cols = self.z.shape
            every = np.s_[..., :rows - (rows + 1) % 2:2, :cols - (cols + 1) % 2:2]
            z = self.z[every]
            (last_r, last_c) = 2 * (z.shape[0] - 1), 2 * (z.shape[1] - 1)
            self._coarser = Ground.build(
                self.south, self.west,
                self.south + (self.north - self.south) * last_r / (rows - 1),
                self.west + (self.east - self.west) * last_c / (cols - 1), z,
                self.cover[every] if self.cover is not None else None)
        return self._coarser

    def covers(self, lat, lon) -> np.ndarray:
        fi, fj = self.spot(lat, lon)
        rows, cols = self.z.shape
        return (fi >= 0) & (fi <= rows - 1) & (fj >= 0) & (fj <= cols - 1)

    def read(self, a: np.ndarray, lat, lon) -> np.ndarray:
        """A field's value at places, between its posts; of several stacked, each one's."""
        fi, fj = self.spot(lat, lon)
        rows, cols = a.shape[-2:]
        fi, fj = np.clip(fi, 0, rows - 1), np.clip(fj, 0, cols - 1)
        i, j = np.minimum(fi.astype(int), rows - 2), np.minimum(fj.astype(int), cols - 2)
        di, dj = fi - i, fj - j
        return ((a[..., i, j] * (1 - dj) + a[..., i, j + 1] * dj) * (1 - di)
                + (a[..., i + 1, j] * (1 - dj) + a[..., i + 1, j + 1] * dj) * di)

    # ── the forecast's wind over it ──
    def over(self, layer_m: float) -> np.ndarray:
        """How a wind of 1 blowing east, and one blowing north, go over this land in a
        layer of air this deep: [[east of E, north of E], [east of N, north of N]].
        Any other wind is those two added up, so it is solved once."""
        if layer_m not in self._over:
            self._over[layer_m] = _squeeze(self.z, self.dx, self.dy, layer_m)
        return self._over[layer_m]

    def shade(self, sun_deg: float, height_deg: float) -> np.ndarray:
        """1 where the sun reaches the ground, 0 where the land is in its way."""
        if height_deg <= 0:
            return np.zeros_like(self.z)
        rows, cols = self.z.shape
        step = min(self.dx, self.dy)
        e, n = math.sin(math.radians(sun_deg)), math.cos(math.radians(sun_deg))
        rise = math.tan(math.radians(height_deg))
        ridge = np.full_like(self.z, -np.inf)
        tallest = float(self.z.max() - self.z.min())
        reach = min(max(rows, cols), int(tallest / (rise * step)) + 1)
        k = 1
        while k <= reach:
            di, dj = round(n * step * k / self.dy), round(e * step * k / self.dx)
            if abs(di) >= rows or abs(dj) >= cols:
                break
            # The land k steps towards the sun, less the height a ray gains on the way.
            here = (slice(max(0, -di), rows - max(0, di)), slice(max(0, -dj), cols - max(0, dj)))
            there = (slice(max(0, di), rows - max(0, -di)), slice(max(0, dj), cols - max(0, -dj)))
            if di or dj:
                far = math.hypot(di * self.dy, dj * self.dx)
                np.maximum(ridge[here], self.z[there] - far * rise, out=ridge[here])
            k += 1 if k < 12 else 2
        # A soft edge a few metres high: the last sun goes over minutes, not at once.
        return np.clip((self.z - ridge) / 6.0 + 1.0, 0.0, 1.0)


def _runoff(z: np.ndarray, dx: float, dy: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """For each post, the post its air runs to (-1 off the edge), how far that is, and
    the land with its hollows filled to the brim so that everything runs off (Barnes'
    priority flood)."""
    rows, cols = z.shape
    flat = z.ravel().tolist()
    filled = [math.inf] * len(flat)
    to = np.full(len(flat), -1)
    dist = np.zeros(len(flat))
    around = [(di, dj, math.hypot(di * dy, dj * dx))
              for di in (-1, 0, 1) for dj in (-1, 0, 1) if di or dj]
    heap = []
    for i in range(rows):
        for j in range(cols):
            if i in (0, rows - 1) or j in (0, cols - 1):
                c = i * cols + j
                filled[c] = flat[c]
                heap.append((flat[c], c))
    heapq.heapify(heap)
    while heap:
        level, c = heapq.heappop(heap)
        i, j = divmod(c, cols)
        for di, dj, _ in around:
            a, b = i + di, j + dj
            if 0 <= a < rows and 0 <= b < cols:
                o = a * cols + b
                if filled[o] == math.inf:
                    filled[o] = max(flat[o], level + 1e-3)
                    heapq.heappush(heap, (filled[o], o))
    f = np.array(filled).reshape(rows, cols)
    best = np.zeros((rows, cols))
    padded = np.pad(f, 1, constant_values=np.inf)
    index = np.arange(rows * cols).reshape(rows, cols)
    to2, dist2 = to.reshape(rows, cols), dist.reshape(rows, cols)
    for di, dj, d in around:
        drop = (f - padded[1 + di:rows + 1 + di, 1 + dj:cols + 1 + dj]) / d
        on = drop > best
        best[on] = drop[on]
        to2[on] = index[on] + di * cols + dj
        dist2[on] = d
    return to, dist, f


def _shifted(z: np.ndarray, di: int, dj: int) -> np.ndarray:
    """The land (di, dj) posts further on, the edge carried on outwards."""
    rows, cols = z.shape
    return z[np.clip(np.arange(rows) + di, 0, rows - 1)][
        :, np.clip(np.arange(cols) + dj, 0, cols - 1)]


def _valleys(z: np.ndarray, dx: float, dy: float
             ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """How deep in a valley each post lies, which way the valley runs (east, north), and
    how much of a trench it is. Looking both ways along a line, the lower of the two
    sides is how deep this lies across it; the line it lies deepest across is the
    valley's width, and the valley runs square to that."""
    cell, lines = (dx + dy) / 2, 8
    depth = np.zeros_like(z)
    ee, en, nn = np.zeros_like(z), np.zeros_like(z), np.zeros_like(z)
    for a in range(lines):
        e, n = math.sin(math.pi * a / lines), math.cos(math.pi * a / lines)
        sides = []
        for way in (1, -1):
            top = np.zeros_like(z)
            for k in range(1, max(1, round(VALLEY_REACH_M / cell)) + 1):
                far = way * k * cell
                np.maximum(top, _shifted(z, round(n * far / dy), round(e * far / dx)) - z, out=top)
            sides.append(top)
        lower = np.minimum(*sides)
        np.maximum(depth, lower, out=depth)
        ee, en, nn = ee + lower * e * e, en + lower * e * n, nn + lower * n * n
    ee, en, nn = (_blur(a, 70.0 / cell) for a in (ee, en, nn))
    across = 0.5 * np.arctan2(2 * en, ee - nn)  # from the east, anticlockwise
    spread = np.hypot(ee - nn, 2 * en) / np.maximum(ee + nn, 1e-9)
    # Eight lines all round a straight trench still leave some of its length in the sum.
    return (_blur(depth, 50.0 / cell), -np.sin(across), np.cos(across),
            np.clip(spread / 0.5, 0.0, 1.0))


def _squeeze(z: np.ndarray, dx: float, dy: float, layer_m: float) -> np.ndarray:
    """A wind of 1 from the west, and one from the south, over the land, where no air
    may pile up: the least change to an even wind that makes div(h u) nothing, with h
    the depth of the moving layer over each post. Conjugate gradients."""
    cell = (dx + dy) / 2
    # The layer rides over the lie of the land at large; the hills on it stand into it.
    lie = _blur(z, 1200.0 / cell, land=True)
    h = np.maximum(0.25 * layer_m, lie + layer_m - _blur(z, 60.0 / cell, land=True))
    he, hn = (h[:, 1:] + h[:, :-1]) / 2, (h[1:] + h[:-1]) / 2  # between posts
    ce, cn = he / dx ** 2, hn / dy ** 2
    diag = np.zeros_like(h)
    diag[:, 1:] += ce
    diag[:, :-1] += ce
    diag[1:] += cn
    diag[:-1] += cn
    inside = np.zeros(h.shape, bool)
    inside[1:-1, 1:-1] = True

    def apply(p: np.ndarray) -> np.ndarray:
        out = diag * p
        out[:, 1:] -= ce * p[:, :-1]
        out[:, :-1] -= ce * p[:, 1:]
        out[1:] -= cn * p[:-1]
        out[:-1] -= cn * p[1:]
        return np.where(inside, out, 0.0)

    winds = []
    for e, n in ((1.0, 0.0), (0.0, 1.0)):
        b = np.zeros_like(h)
        b[:, 1:-1] += e * (he[:, 1:] - he[:, :-1]) / dx
        b[1:-1] += n * (hn[1:] - hn[:-1]) / dy
        b = np.where(inside, b, 0.0)
        p, r = np.zeros_like(h), b.copy()
        y = r / diag
        d = y.copy()
        rho = float((r * y).sum())
        stop = rho * 1e-6
        for _ in range(400):
            if rho <= stop or rho == 0:
                break
            q = apply(d)
            a = rho / float((d * q).sum())
            p += a * d
            r -= a * q
            y = r / diag
            rho, last = float((r * y).sum()), rho
            d = y + (rho / last) * d
        pn, pe = np.gradient(p, dy, dx)
        winds.append((e + pe, n + pn))
    return np.array(winds)


@dataclass(eq=False)
class Air:
    """The air over a Ground at one moment, SCENT_M up, in km/h, by where it goes TO. Past
    the edge of that ground it is the forecast's one wind, as it would be with no ground
    known."""

    ground: Ground
    forecast: tuple[float, float]             # its wind, eastwards and northwards
    wind: np.ndarray = field(repr=False)      # what is left of it over this land: [east, north]
    slope: np.ndarray = field(repr=False)     # and what the sun and the cooling make
    heat: np.ndarray = field(repr=False)      # what the ground gives the air, W/m2
    turning: np.ndarray = field(repr=False)   # whether that is still changing over
    swirl: np.ndarray | None = field(default=None, repr=False)  # how much it swings, km/h

    def __post_init__(self) -> None:
        self._both = self.wind + self.slope

    def read(self, lat, lon) -> dict[str, np.ndarray]:
        """The air at places: the wind's part and the slope's, east and north."""
        g = self.ground
        known = g.covers(lat, lon)
        (we, wn), (se, sn) = g.read(self.wind, lat, lon), g.read(self.slope, lat, lon)
        return {
            "known": known,
            "wind_e": np.where(known, we, self.forecast[0]),
            "wind_n": np.where(known, wn, self.forecast[1]),
            "slope_e": np.where(known, se, 0.0),
            "slope_n": np.where(known, sn, 0.0),
            "left": np.where(known, g.read(g.left, lat, lon), 1.0),
            "warming": known & (g.read(self.heat, lat, lon) > 0),
            "turning": known & (g.read(self.turning, lat, lon) > 0.5),
            "swirl": (np.where(known, g.read(self.swirl, lat, lon), 0.0)
                      if self.swirl is not None else np.zeros(np.shape(known))),
            "fall_pct": np.where(known, 100.0 * g.read(g.fall, lat, lon), 0.0),
        }

    def path(self, lat, lon, length_m, points: int = 25) -> tuple[np.ndarray, np.ndarray]:
        """Where air from these places goes: (lats, lons), a row for each, `points` along
        it evenly from the place itself to `length_m` on. Where the air stands still it
        holds the way it had."""
        lat, lon = np.atleast_1d(np.asarray(lat, float)), np.atleast_1d(np.asarray(lon, float))
        step = np.broadcast_to(np.asarray(length_m, float), lat.shape) / (points - 1)
        up = step / M_PER_DEG
        over = up / math.cos(math.radians((self.ground.south + self.ground.north) / 2))
        size = max(1e-9, math.hypot(*self.forecast))
        e, n = self._way(lat, lon, self.forecast[0] / size, self.forecast[1] / size)
        lats, lons = [lat], [lon]
        for _ in range(points - 1):
            # Half a step on the way here, then the whole step the way it goes there.
            e, n = self._way(lat + n * up / 2, lon + e * over / 2, e, n)
            lat, lon = lat + n * up, lon + e * over
            e, n = self._way(lat, lon, e, n)
            lats.append(lat)
            lons.append(lon)
        return np.stack(lats, 1), np.stack(lons, 1)

    def _way(self, lat, lon, e0, n0) -> tuple[np.ndarray, np.ndarray]:
        g = self.ground
        e, n = g.read(self._both, lat, lon)
        size = np.hypot(e, n)
        moves = (size > 0.3) & g.covers(lat, lon)
        size = np.maximum(size, 1e-9)
        return np.where(moves, e / size, e0), np.where(moves, n / size, n0)


def bearing_of(e, n):
    """The compass bearing of a way east and north."""
    return np.degrees(np.arctan2(e, n)) % 360.0


def _heat(g: Ground, when: datetime, cloud: float) -> np.ndarray:
    """What each piece of ground gives the air (W/m2): more than nothing where the sun
    warms it, less where it loses heat to the sky. `cloud` 0 to 1."""
    obs = Observer(latitude=(g.south + g.north) / 2, longitude=(g.west + g.east) / 2,
                   elevation=0.0)
    height = float(elevation(obs, when, with_refraction=False))
    lost = SKY_LOSS * (1.0 - 0.75 * cloud ** 2)
    won = np.zeros_like(g.z)
    if height > 0:
        side = float(azimuth(obs, when))
        up = math.sin(math.radians(height))
        air_mass = 1.0 / (up + 0.50572 * (height + 6.07995) ** -1.6364)
        beam = 1361.0 * 0.7 ** (air_mass ** 0.678)
        # What clouds leave of it, and how much of that comes from the whole sky
        # (Kasten and Czeplak 1980).
        total = 1.1 * beam * up * (1.0 - 0.75 * cloud ** 3.4)
        spread = total * (0.12 + 0.88 * cloud ** 2)
        flat = max(0.0, total - spread)  # the beam, on level ground
        tilt = np.sqrt(1.0 + g.up_e ** 2 + g.up_n ** 2)
        e = math.sin(math.radians(side)) * math.cos(math.radians(height))
        n = math.cos(math.radians(side)) * math.cos(math.radians(height))
        square = np.maximum(0.0, (up - g.up_e * e - g.up_n * n) / tilt)
        won = (spread + flat / max(up, 0.02) * square * g.shade(side, height)) * (1.0 - ALBEDO)
    net = won - lost
    return np.where(net > 0, DAY_SHARE * net, NIGHT_SHARE * net)


def wind_over(g: Ground, wind_from_deg: float, wind_kmh: float, still: float
              ) -> tuple[np.ndarray, float]:
    """The forecast's wind as the shape of the land bends it, [east, north] in km/h, on a
    night this settled (`still`, 0 to 1); and how much of it there is on level ground. Still
    ten metres up: `Ground.left` is what comes down."""
    away = math.radians(wind_from_deg + 180.0)
    # A light wind is mostly noise by day, and by night it rides over the cold air on the
    # ground rather than reach it: the lighter, the less it counts.
    blow = wind_kmh * min(1.0, wind_kmh / LIGHT_KMH) ** (1.0 + 2.0 * still)
    e0, n0 = blow * math.sin(away), blow * math.cos(away)
    east, north = still * g.over(LAYER_NIGHT_M) + (1.0 - still) * g.over(LAYER_DAY_M)
    return e0 * east + n0 * north, blow


def air_over(g: Ground, when: datetime, wind_from_deg: float, wind_kmh: float,
             cloud_pct: float | None = None) -> Air:
    """The air over this land at a moment, under a forecast wind and this much cloud."""
    cloud = min(1.0, max(0.0, (cloud_pct or 0.0) / 100.0))
    # The ground's heat now, and what the air still has of the last two hours'.
    past = [_heat(g, when - ago, cloud) for ago in HISTORY]
    weight = np.array([math.exp(-ago / LAG) for ago in HISTORY])
    heat = sum(w * q for w, q in zip(weight / weight.sum(), past, strict=True))
    # Still turning over: the ground went from warm to cold or back just now, or the air
    # has yet to catch up with it.
    turning = (np.sign(past[0]) != np.sign(past[2])) | (heat / np.where(
        past[0] == 0, 1e-9, past[0]) < 0.9)

    # ── the wind over the hills ──
    still = float(np.clip(-heat.mean() / 15.0, 0.0, 1.0))  # a settled night, 0 to 1
    away = math.radians(wind_from_deg + 180.0)
    (we, wn), _ = wind_over(g, wind_from_deg, wind_kmh, still)
    # Cold air lying in a valley keeps a light wind out of it (its Froude number): what
    # would blow across the valley most, what blows along it hardly.
    held = still * (STABLE_N * g.depth_m / max(0.3, wind_kmh / KMH)) ** 2
    along = (we * g.axis_e + wn * g.axis_n) / (1.0 + held * (1.0 - 0.9 * g.long))
    across = (we * g.axis_n - wn * g.axis_e) / (1.0 + held)
    we, wn = along * g.axis_e + across * g.axis_n, along * g.axis_n - across * g.axis_e

    # ── the slope wind ──
    down = heat < 0
    run = np.where(down, g.above_m, np.minimum(g.below_m, 1_000.0)) + min(g.dx, g.dy) / 2
    drag = np.where(down, DRAG_DOWN, DRAG_UP)
    full = np.cbrt(np.abs(heat) * G * run * g.fall / (RHO_CP_T * drag))
    speed = KMH * full * np.sqrt(1.0 - np.exp(-drag / (DEPTH * np.maximum(g.fall, 1e-3))))
    clear, shut = CLOUD_FADE
    speed = speed * min(1.0, max(0.0, (shut - 100.0 * cloud) / (shut - clear)))
    # The wind above a wood reaches less of the way down; its trunks slow the slope's too.
    speed = speed * np.exp(-((np.hypot(we, wn) / KMH / MIXED_OUT_MS
                              * (1.0 - 0.5 * g.woods)) ** 2)) / np.sqrt(1.0 + 2.0 * g.woods)
    we, wn = we * g.left, wn * g.left
    way = np.where(down, 1.0, -1.0) * speed
    se, sn = way * g.drain_e, way * g.drain_n
    # Kept for as long as anybody asks about this moment, so half the size.
    parts = (np.array(a, dtype=np.float32) for a in ((we, wn), (se, sn), heat, turning))
    return Air(g, (wind_kmh * math.sin(away), wind_kmh * math.cos(away)), *parts)
