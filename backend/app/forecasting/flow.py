"""An evening's air as a fluid: heated, cooled and pushed about, minute by minute.

airflow.py works out the air at one moment from that moment alone. Real air has a memory:
a slope that baked all afternoon still draws air up it after sunset, cold air takes an
hour to fill a valley, and where two streams meet, or a wind comes over a ridge, it curls.
Here the air next to the ground is a layer that flows. It has a depth, a temperature
and a way it moves at every post of the hill shape, and is stepped through the evening a
few seconds at a time from what drives it:

- **The heat of each hillside** (`Warmth`). The sun as the forecast has it, straight from
  the sun and scattered by the sky apart, on each slope by how square it stands to it and
  whether a ridge is in the way. Cloud by its height: low cloud holds the heat in like a
  lid, thin high cloud hardly at all. What the damp in the ground takes by drying, and
  what the soil under it took up by day and gives back at night. What is left warms or
  cools the air.
- **Its weight.** Cold air is heavy: it runs down, gathers in the low ground, deepens and
  goes on along the valley. Warm air is drawn up the slopes.
- **Its own motion.** It carries its speed, its cold and its depth along with it, so
  streams run into one another, overshoot and turn round: that is where eddies come from.
- **The wind above**, as the land bends it (Ground.over). It drags the layer along where
  the air is well stirred, and slides over it where it lies cold and still.
- **The lee.** Behind a ridge that falls away steeply the wind lets go of the ground, and
  the air under it turns back towards the ridge.

A shallow-water model with heat, in the line of the drainage models of the literature
(Manins and Sawford 1979; Ellison and Turner's mixing; Louis' damping of the exchange by
cold air), with the third dimension left out: no towers of warm air, no gusts one by one.
How much the air swings about its mean is given with it (`swirl`), and where that is as
much as the wind itself there is no direction to be had. A tendency, not a measurement,
as in airflow.py.

All of it is the air a hunter sits in, SCENT_M up. The forecast's wind is let down to there
by what grows on the land (`Ground.left`): on flat ground a wind that is not a light one is
the forecast's, times that. What stirs the cold air away is the whole of the wind above it.
"""
from __future__ import annotations

import math
import threading
from bisect import bisect_right
from dataclasses import dataclass
from datetime import UTC, datetime

import numpy as np
from astral import Observer
from astral.sun import azimuth, elevation

from app.forecasting.airflow import ALBEDO, KMH, Air, G, Ground, _blur, _shifted, wind_over

F = np.float32
RHO_CP = 1.15 * 1005.0  # J to warm a cubic metre of air by a degree
BUOY = G / 288.0        # the push on air a degree warmer than what lies over it, m/s2
SIGMA = 5.67e-8

# ── the ground's warmth ──
SOIL_GIVES = 8.0        # W/m2 between the skin of the ground and the soil, a degree apart
SOIL_HOLDS = 1.5e5      # J/m2 to warm the soil that takes part in a day by a degree
GLOWS = 0.96            # how well ground gives off heat
WARM_STEP = 600.0       # s, through the day up to the evening
HEAT_STEP = 300.0       # s, how often the ground is asked again while the air flows
FALLS = 0.5             # K an hour, how fast the air above cools after the afternoon

# ── the layer of air on it ──
DEEP, SHALLOW, THINNEST = 25.0, 10.0, 6.0  # m: well stirred; cold and just forming; least
COMES_IN = 20.0         # m, the most that runs in over the edge of the land we know
DRAG = 0.04             # of grass and brush on the air among them
WOODS_DRAG = 2.0        # and this much more of it among the trunks of a closed wood,
WOODS_ROOF = 0.5        # whose crowns keep this share of the stirring above them out
STIR, STIR_SUN, STIR_LEAST = 0.015, 0.035, 3e-4  # exchange with the air above
STIR_LEE = 0.02
HOLDS_OFF = 5.0         # how well cold air keeps the wind above from doing that
MIXES = 0.6             # how readily running cold air takes in the air above it
LAYERED = 0.003         # K a metre, how much warmer it is higher up on a clear night
RISES = 800.0           # m, how high sun-warmed air goes
HARDEST = 0.06          # m/s2, no slope pushes air harder
TOPS = 1.8              # the most a crest makes of a wind
STRIDE = 0.65           # of a post's spacing at most in one step

# ── the lee ──
LETS_GO = (0.17, 0.29)  # a slope this steep away from the wind: it starts to let go; it has
COMES_BACK = 8.0        # the still air reaches this many times the ridge's height
TURNS_BACK = 0.3        # and flows back at this share of the wind

MEAN_OVER = 900.0       # s, the air at a moment is the mean of this long


@dataclass(frozen=True)
class Hour:
    """The forecast at an hour. Only the wind has to be known."""

    at: float                       # unix seconds
    wind_from: float
    wind_kmh: float
    cloud: float = 0.0              # 0 to 1, all of it
    low: float | None = None        # and by height, 0 to 1
    mid: float | None = None
    high: float | None = None
    temp_c: float | None = None
    humidity: float | None = None   # 0 to 1
    beam: float | None = None       # W/m2 square to the sun
    spread: float | None = None     # W/m2 from the rest of the sky, on level ground
    temp_up_c: float | None = None  # a hundred metres or so up
    soil_wet: float | None = None   # m3 of water in a m3 of soil


def _part(a, b, f: float, other: float) -> float:
    a, b = (b if a is None else a), (a if b is None else b)
    return other if a is None else a + (b - a) * f


class Skies:
    """The forecast between its hours."""

    def __init__(self, hours: list[Hour], lat: float, lon: float) -> None:
        self.hours = sorted(hours, key=lambda h: h.at)
        self.times = [h.at for h in self.hours]
        self.where = Observer(latitude=lat, longitude=lon, elevation=0.0)
        temps = [h.temp_c for h in self.hours if h.temp_c is not None]
        self.mean_c = sum(temps) / len(temps) if temps else 15.0
        # Between hours the sun moves on but what the clouds leave of it changes slowly, so
        # that share is what is carried from hour to hour.
        self.clear = [self._share(h) for h in self.hours]

    def sun(self, at: float) -> tuple[float, float, float, float]:
        """How high and where the sun stands (degrees), and what a clear sky would let
        through: square to the sun, and from the rest of the sky on level ground."""
        when = datetime.fromtimestamp(at, tz=UTC)
        height = float(elevation(self.where, when, with_refraction=False))
        if height <= 0:
            return height, 0.0, 0.0, 0.0
        up = math.sin(math.radians(height))
        air = 1.0 / (up + 0.50572 * (height + 6.07995) ** -1.6364)
        full = 1.1 * 1361.0 * 0.7 ** (air ** 0.678)
        return height, float(azimuth(self.where, when)), 0.88 * full, 0.12 * full * up

    def _share(self, h: Hour) -> tuple[float, float]:
        """How much of a clear sky's beam and spread light gets through at an hour."""
        height, _, beam, spread = self.sun(h.at)
        left = 1.0 - 0.75 * h.cloud ** 3.4  # Kasten and Czeplak 1980
        some = 0.12 + 0.88 * h.cloud ** 2
        guess = left * (1.0 - some) / 0.88, left * some / 0.12
        if height < 4.0 or h.beam is None or h.spread is None:
            return guess
        return min(1.2, max(0.0, h.beam / beam)), min(8.0, max(0.0, h.spread / spread))

    def at(self, at: float) -> dict:
        k = min(max(bisect_right(self.times, at) - 1, 0), len(self.hours) - 1)
        a, b = self.hours[k], self.hours[min(k + 1, len(self.hours) - 1)]
        f = min(1.0, max(0.0, (at - a.at) / (b.at - a.at))) if b.at > a.at else 0.0
        # As arrows: halfway between 350 and 10 degrees is north. The speed is the hours'.
        e, n = (sum(w * h.wind_kmh * turn(math.radians(h.wind_from))
                    for h, w in ((a, 1 - f), (b, f))) for turn in (math.sin, math.cos))
        kmh = _part(a.wind_kmh, b.wind_kmh, f, 0.0)
        cloud = _part(a.cloud, b.cloud, f, 0.0)
        height, side, beam, spread = self.sun(at)
        through = [_part(x, y, f, 1.0) for x, y in zip(self.clear[k], self.clear[
            min(k + 1, len(self.hours) - 1)], strict=True)]
        # With no word on its height, most of the cloud is taken to hang low.
        low, mid, high = (_part(x, y, f, d) for x, y, d in (
            (a.low, b.low, 0.6 * cloud), (a.mid, b.mid, 0.4 * cloud), (a.high, b.high, 0.0)))
        hour = (at / 3600.0 + self.where.longitude / 15.0) % 24.0
        usual = self.mean_c + 6.0 * (1 - 0.6 * cloud) * math.cos(2 * math.pi * (hour - 15) / 24)
        return {
            "wind_from": (math.degrees(math.atan2(e, n)) % 360.0
                          if math.hypot(e, n) > 1e-6 else a.wind_from),
            "wind_kmh": kmh, "cloud": cloud, "low": low, "mid": mid, "high": high,
            "temp_c": _part(a.temp_c, b.temp_c, f, usual),
            "humidity": _part(a.humidity, b.humidity, f, 0.55),
            "up_c": (_part(a.temp_up_c, b.temp_up_c, f, 0.0)
                     if a.temp_up_c is not None or b.temp_up_c is not None else None),
            "wet": min(1.0, _part(a.soil_wet, b.soil_wet, f, 0.10) / 0.35),
            "height": height, "side": side,
            "beam": beam * through[0], "spread": spread * through[1],
        }


def _and_level(a: np.ndarray, level: float) -> np.ndarray:
    """A field in a row, with what it is over level ground last."""
    return np.append(a.ravel(), F(level)).astype(F)


def _sky_seen(g: Ground) -> np.ndarray:
    """How much of the sky each post sees, 0 to 1: deep in a valley less of its heat gets
    away, and less light gets in."""
    seen, ways, cell = np.zeros_like(g.z), 12, (g.dx + g.dy) / 2
    for a in range(ways):
        e, n = math.sin(2 * math.pi * a / ways), math.cos(2 * math.pi * a / ways)
        rise = np.zeros_like(g.z)
        for far in (50.0, 100.0, 150.0, 250.0, 400.0, 600.0, 900.0, 1300.0):
            di, dj = round(n * max(far, cell) / g.dy), round(e * max(far, cell) / g.dx)
            if di or dj:
                np.maximum(rise, (_shifted(g.z, di, dj) - g.z)
                           / math.hypot(di * g.dy, dj * g.dx), out=rise)
        seen += 1.0 / (1.0 + rise * rise)
    return seen / ways


class Warmth:
    """How warm the ground is, and so what it gives the air over it or takes from it. The
    last row of every array is not a place on the land but level, open ground: what the
    forecast's own thermometer stands over."""

    def __init__(self, g: Ground, skies: Skies, at: float) -> None:
        self.g, self.skies = g, skies
        w = skies.at(at)
        self.up_c = w["up_c"] if w["up_c"] is not None else w["temp_c"]
        self.seen = np.append(_sky_seen(g).ravel(), 1.0).astype(F)
        self.skin = np.full(g.z.size + 1, w["temp_c"] - 2.0, F)
        self.soil = np.full(g.z.size + 1, skies.mean_c, F)
        self.tilt = np.sqrt(1.0 + g.up_e ** 2 + g.up_n ** 2)

    def _sunlight(self, w: dict) -> np.ndarray:
        """What each piece of ground takes in of the sun (W/m2)."""
        g, height = self.g, w["height"]
        if height <= 0:
            return np.zeros(g.z.size + 1, F)
        up, out = math.sin(math.radians(height)), math.cos(math.radians(height))
        e, n = math.sin(math.radians(w["side"])) * out, math.cos(math.radians(w["side"])) * out
        square = np.maximum(0.0, (up - g.up_e * e - g.up_n * n) / self.tilt)
        square = np.append((square * g.shade(w["side"], height)).ravel(), up)
        level = w["beam"] * up + w["spread"]
        return ((w["beam"] * square + w["spread"] * self.seen
                 + ALBEDO * level * (1.0 - self.seen)) * (1.0 - ALBEDO)).astype(F)

    def step(self, dt: float, w: dict, warmer: np.ndarray, moves: np.ndarray) -> np.ndarray:
        """On by dt: how fast heat goes into the air (K m/s), given how much warmer than
        the air above it already is and how fast it moves (m/s)."""
        # After the afternoon the thermometer falls because the air on the ground cools,
        # which is this very layer; the air above it holds what it had.
        self.up_c = (w["up_c"] if w["up_c"] is not None else
                     max(w["temp_c"], self.up_c - (FALLS + 1.5 * w["cloud"] ** 4) * dt / 3600.0))
        k = w["temp_c"] + 273.15
        damp = w["humidity"] * 6.112 * math.exp(17.67 * w["temp_c"] / (w["temp_c"] + 243.5))
        clear = 1.24 * (damp / k) ** (1.0 / 7.0)  # Brutsaert 1975
        # A cloud glows by how warm it is, so by how low it hangs.
        lid = 1.0 - (1 - 0.95 * w["low"]) * (1 - 0.75 * w["mid"]) * (1 - 0.35 * w["high"])
        sky = (clear + (1.0 - clear) * 0.95 * lid) * SIGMA * k ** 4
        air = self.up_c + warmer
        gap = self.skin - air
        takes = RHO_CP * (0.006 * moves + 0.0022 * np.cbrt(np.maximum(gap, 0.0)) + 0.0015)
        kelvin = self.skin + 273.15
        won = (self._sunlight(w) + GLOWS * (self.seen * sky + (1 - self.seen) * SIGMA * k ** 4)
               - GLOWS * SIGMA * kelvin ** 4)
        # Drying takes its share of what is won: more from wet ground, and on a warm day.
        kept = 1.0 - np.where(won > 0, w["wet"] * (0.40 + 0.012 * np.clip(self.skin - 5, 0, 30)), 0)
        glow = 4.0 * GLOWS * SIGMA * kelvin ** 3
        # The skin of the ground (litter, the top millimetres) keeps pace with all this.
        self.skin = (((won + glow * self.skin) * kept + takes * air + SOIL_GIVES * self.soil)
                     / (glow * kept + takes + SOIL_GIVES)).astype(F)
        self.soil += F(dt) * (SOIL_GIVES * (self.skin - self.soil) / SOIL_HOLDS
                              - (self.soil - self.skies.mean_c) / (1.5 * 86400.0)).astype(F)
        return (takes * (self.skin - air) / RHO_CP).astype(F)


def _behind(g: Ground, wind_from: float) -> np.ndarray:
    """Where the wind has let go of the ground, 0 to 1: under a line that leaves each
    sharp edge and comes down COMES_BACK times as far off as the edge stands high."""
    away = math.radians(wind_from + 180.0)
    e, n, cell = math.sin(away), math.cos(away), (g.dx + g.dy) / 2

    def on(a: np.ndarray, m: float) -> np.ndarray:
        return _shifted(a, round(n * m / g.dy), round(e * m / g.dx))

    ahead = max(100.0, cell)
    steep = (g.z - on(g.z, ahead)) / ahead
    edge = np.clip((steep - LETS_GO[0]) / (LETS_GO[1] - LETS_GO[0]), 0.0, 1.0)
    tops = g.z - 80.0 * (1.0 - edge)
    over, m = np.full_like(g.z, -np.inf), cell
    while m <= min(1500.0, COMES_BACK * float(np.ptp(g.z))):
        np.maximum(over, on(tops, -m) - m / COMES_BACK, out=over)
        m += cell
    under = np.clip(_blur(np.maximum(0.0, over - g.z), 35.0 / cell) / 18.0, 0.0, 1.0)
    return under * under * (3.0 - 2.0 * under)


def _turned_back(g: Ground, wind: np.ndarray, wind_from: float, behind: np.ndarray) -> np.ndarray:
    """The wind over the land, with the air behind the ridges turned back to them: against
    the fall of the slope it lies on; what blows along the ridge goes on, slower."""
    if not behind.any():
        return wind
    cell = (g.dx + g.dy) / 2
    away = math.radians(wind_from + 180.0)
    e, n = math.sin(away), math.cos(away)
    zn, ze = np.gradient(_blur(g.z, 100.0 / cell, land=True), g.dy, g.dx)
    steep = np.hypot(ze, zn)
    de, dn = _blur(-ze * steep, 100.0 / cell), _blur(-zn * steep, 100.0 / cell)
    size = np.maximum(np.hypot(de, dn), 1e-9)
    de, dn = de / size, dn / size
    # Where the ground doesn't fall the wind's way (across the valley already) it is the
    # wind itself that is turned back.
    odd = np.clip((0.35 - (de * e + dn * n)) / 0.3, 0.0, 1.0)
    de, dn = de * (1 - odd) + e * odd, dn * (1 - odd) + n * odd
    size = np.maximum(np.hypot(de, dn), 1e-9)
    de, dn = de / size, dn / size
    off, along = wind[0] * de + wind[1] * dn, wind[0] * dn - wind[1] * de
    off = off * (1 - behind) - behind * TURNS_BACK * np.maximum(off, 0.0)
    along = along * (1 - 0.4 * behind)
    return np.stack([off * de + along * dn, off * dn - along * de])


TINY = F(1e-30)
IN = (slice(2, -2), slice(2, -2))  # the land itself, inside two posts of margin


def _margin(a: np.ndarray) -> None:
    """What lies past the edge is as it is at the edge."""
    a[..., :2, :], a[..., -2:, :] = a[..., 2:3, :], a[..., -3:-2, :]
    a[..., :, :2], a[..., :, -2:] = a[..., :, 2:3], a[..., :, -3:-2]


def _from_outside(carried: np.ndarray, air: np.ndarray) -> None:
    """What runs in over the edge. How deep the cold lies out there nobody knows; were it
    taken to be as deep as here, the deeper it got the more would come, without end."""
    for move, inner, outer in (
            (air[0, :, 2], (slice(None), slice(None), 2), np.s_[2:, :, :2]),
            (-air[0, :, -3], (slice(None), slice(None), -3), np.s_[2:, :, -2:])):
        share = np.where(move > 0, np.minimum(1, COMES_IN / carried[inner][2]), F(1))
        carried[outer] *= share[None, :, None]
    for move, inner, outer in (
            (air[1, 2], (slice(None), 2), np.s_[2:, :2]),
            (-air[1, -3], (slice(None), -3), np.s_[2:, -2:])):
        share = np.where(move > 0, np.minimum(1, COMES_IN / carried[inner][2]), F(1))
        carried[outer] *= share[None, None, :]


def _padded(a: np.ndarray) -> np.ndarray:
    out = np.zeros((*a.shape[:-2], a.shape[-2] + 4, a.shape[-1] + 4), F)
    out[..., 2:-2, 2:-2] = a
    _margin(out)
    return out


def _lean(one: np.ndarray, two: np.ndarray) -> np.ndarray:
    """Half the slope between two steps that go the same way; none where they don't."""
    return np.maximum(one * two, 0) / (one + two + TINY)


class Layer:
    """The air on the ground: `air` holds how it moves (east, north, m/s), how deep it is
    (m) and how much warmer it is than the air above (K), at every post and two beyond."""

    def __init__(self, g: Ground, wind: np.ndarray) -> None:
        rows, cols = g.z.shape
        self.dx, self.dy = F(g.dx), F(g.dy)
        self.air = np.zeros((4, rows + 4, cols + 4), F)
        self.air[:2, 2:-2, 2:-2] = wind
        self.air[2] = DEEP
        _margin(self.air)
        fall = 1.0 + g.up_e ** 2 + g.up_n ** 2
        self.up_e, self.up_n = (g.up_e / fall).astype(F), (g.up_n / fall).astype(F)
        self.drag = (DRAG * (1.0 + WOODS_DRAG * g.woods)).astype(F)
        self.reached = (1.0 - WOODS_ROOF * g.woods).astype(F)
        # The same over level ground, which the forecast's wind is for.
        self.level_k, self.level_m = 0.0, DEEP

    def copy(self) -> Layer:
        twin = object.__new__(Layer)
        twin.__dict__.update(self.__dict__)
        twin.air = self.air.copy()
        return twin

    def drive(self, above: np.ndarray, left: np.ndarray, blows: float, heat: np.ndarray,
              level_heat: float, behind: np.ndarray) -> None:
        """What pushes it for the next few minutes (m/s and K m/s): the wind `above`, and
        how much of it is `left` down here."""
        self.above, self.blows = above.astype(F), blows
        self.wind = (above * left).astype(F)
        self.size = np.sqrt((self.wind ** 2).sum(0))
        self.over = np.sqrt((self.above ** 2).sum(0))
        self.heat, self.level_heat = heat, level_heat
        # Sun-warmed air rises in bubbles that stir the whole of it (Deardorff 1970).
        self.bubbles = np.cbrt(BUOY * RISES * np.maximum(heat, 0.0))
        self.level_bubbles = (BUOY * RISES * max(level_heat, 0.0)) ** (1 / 3)
        self.lee = (STIR_LEE * behind * self.over).astype(F)
        self._stirs()

    def _stirs(self) -> None:
        """How hard the wind above takes hold of it. Cold air lying still is let be; the
        harder it blows, the less it can. The gentle, long-tailed form weather models use:
        a sharper one (Louis 1979) has a valley flip from all to nothing on a hair."""
        e, n, deep, warm = self.air[(slice(None), *IN)]
        apart = np.sqrt((self.above[0] - e) ** 2 + (self.above[1] - n) ** 2) * self.reached
        over = self.over * self.reached
        cold = np.maximum(-BUOY * warm, 0.0)
        holds = 1.0 / (1.0 + HOLDS_OFF * cold * deep
                       / (np.maximum(apart, 0.6 * over) ** 2 + 0.05))
        level = 1.0 / (1.0 + HOLDS_OFF * max(-BUOY * self.level_k, 0.0) * self.level_m
                       / ((0.6 * self.blows) ** 2 + 0.05))
        # The forecast knows how still the night is over level ground: only what is
        # stiller than that keeps its wind out.
        self.lets = np.minimum(1.0, 1.15 * holds / level)
        self.stir = (STIR * np.maximum(apart, 0.35 * over) * holds
                     + STIR_SUN * self.bubbles + STIR_LEAST + self.lee * holds)
        self.level_stir = (STIR * 0.35 * self.blows * level + STIR_SUN * self.level_bubbles
                           + STIR_LEAST)
        self.steady = _padded(self.lets * self.wind)

    def felt(self) -> np.ndarray:
        """How fast the air goes that takes the ground's warmth, as fast as it would ten
        metres up over the open: what that exchange is measured by (m/s)."""
        e, n = self.air[(slice(0, 2), *IN)] + self.lets * (self.above - self.wind)
        return np.hypot(e, n)

    def stride(self) -> float:
        """The longest step it can be taken by, s: nothing may cross more than half the
        way to the next post, not the air nor a wave on it."""
        e, n = np.abs(self.air[0]), np.abs(self.air[1])
        wave = 1.4 * np.sqrt(np.maximum(-BUOY * self.air[3], 0.0) * self.air[2])
        return STRIDE / max(0.02, float(
            (e / self.dx + n / self.dy + wave / min(self.dx, self.dy)).max()))

    def _carried(self, a: np.ndarray, fe: np.ndarray, fn: np.ndarray) -> np.ndarray:
        """What flows out of each post's square through its sides, less what flows in. Each
        side takes the value upwind of it, leaning on the slope of the values but never
        past them (van Leer 1974), so no eddy is smeared out and none made up."""
        along, up = a[:, 2:-2], a[:, :, 2:-2]
        step = along[:, :, 1:] - along[:, :, :-1]
        lean = _lean(step[:, :, :-1], step[:, :, 1:])
        side = (np.maximum(fe, 0) * (along[:, :, 1:-2] + lean[:, :, :-1])
                + np.minimum(fe, 0) * (along[:, :, 2:-1] - lean[:, :, 1:]))
        out = (side[:, :, 1:] - side[:, :, :-1]) * (1 / self.dx)
        step = up[:, 1:] - up[:, :-1]
        lean = _lean(step[:, :-1], step[:, 1:])
        side = (np.maximum(fn, 0) * (up[:, 1:-2] + lean[:, :-1])
                + np.minimum(fn, 0) * (up[:, 2:-1] - lean[:, 1:]))
        out += (side[:, 1:] - side[:, :-1]) * (1 / self.dy)
        return out

    def step(self, dt: float) -> None:
        air = self.air
        dx, dy = self.dx, self.dy
        e, n, deep, warm = air[(slice(None), *IN)]
        fe = 0.5 * (air[0, 2:-2, 1:-2] + air[0, 2:-2, 2:-1])
        fn = 0.5 * (air[1, 1:-2, 2:-2] + air[1, 2:-1, 2:-2])
        # The wind over the land is held in its shape by the pressure the land makes, so
        # what is carried along is what differs from it.
        carried = np.stack([air[0] - self.steady[0], air[1] - self.steady[1], air[2],
                            air[2] * air[3]])
        _from_outside(carried, air)
        gone = self._carried(carried, fe, fn)
        spreads = (fe[:, 1:] - fe[:, :-1]) / dx + (fn[1:] - fn[:-1]) / dy
        differs_e, differs_n = carried[0][IN], carried[1][IN]

        speed = np.sqrt(e * e + n * n)
        # What of it is slope air rather than the wind's: only that takes in air from above.
        own = np.sqrt(differs_e ** 2 + differs_n ** 2)
        cold = np.maximum(-BUOY * warm, 0.0)
        still = cold * deep / (own * own + 0.02)
        takes_in = (MIXES * np.maximum(0.0, (0.08 - 0.1 * still) / (1.0 + 5.0 * still)) * own
                    * (cold > 0.003))
        # ── its depth and its warmth ──
        holds = np.clip(warm / -0.5, 0.0, 1.0)  # 1 where it is cold and keeps together
        rest = DEEP + (SHALLOW - DEEP) * np.clip(warm / -0.1, 0.0, 1.0)
        back = (1.0 - holds) * dt / 120.0
        fills = np.maximum(THINNEST - deep, 0.0) / 600.0
        new_deep = np.clip(deep + dt * (takes_in + fills - gone[2]), 3.0, 400.0)
        # Coming down it meets air that was warmer all along; going up, colder.
        heat = (self.heat - self.stir * warm - gone[3]
                - LAYERED * deep * holds * (e * self.up_e + n * self.up_n))
        air[3][IN] = np.clip((deep * warm + dt * heat) / new_deep, -9.0, 6.0)
        air[2][IN] = (new_deep + back * rest) / (1.0 + back)
        _margin(air[2:])
        # And over level ground, by the same rules.
        k, m = self.level_k, self.level_m
        rest = DEEP + (SHALLOW - DEEP) * min(1.0, max(0.0, k / -0.1))
        back = (1.0 - min(1.0, max(0.0, k / -0.5))) * dt / 120.0
        self.level_k = k + dt * (self.level_heat - self.level_stir * k) / m
        self.level_m = (m + back * rest) / (1.0 + back)
        # ── how it moves ──
        push = BUOY * air[3]
        deep, lift = air[2][IN], push[IN]
        sinks = np.minimum(lift, 0.0)
        pe = (lift * self.up_e + sinks * (air[2, 2:-2, 3:-1] - air[2, 2:-2, 1:-3]) / (2 * dx)
              + deep * (push[2:-2, 3:-1] - push[2:-2, 1:-3]) / (4 * dx))
        pn = (lift * self.up_n + sinks * (air[2, 3:-1, 2:-2] - air[2, 1:-3, 2:-2]) / (2 * dy)
              + deep * (push[3:-1, 2:-2] - push[1:-3, 2:-2]) / (4 * dy))
        slows = (self.drag * speed + self.stir + takes_in) / deep
        pulls = (self.drag * self.size * self.lets + self.stir) / deep
        for k, p, differs in ((0, pe, differs_e), (1, pn, differs_n)):
            u = air[k][IN]
            turn = gone[k] - differs * spreads
            air[k][IN] = ((u + dt * (pulls * self.wind[k] + np.clip(p, -HARDEST, HARDEST) - turn))
                          / (1.0 + dt * slows))
        _margin(air[:2])


class Evening:
    """The air of one evening over one Ground, worked out as far as it is asked for. The
    same forecast gives the same evening, whoever asks and in whatever order."""

    def __init__(self, g: Ground, hours: list[Hour], start: datetime) -> None:
        self.g = g
        self.skies = Skies(hours, (g.south + g.north) / 2, (g.west + g.east) / 2)
        self.start = start.timestamp()
        self._lock = threading.Lock()
        self._kept: dict[float, tuple] = {}  # the state to go on from
        self._done: dict[float, tuple] = {}  # what the air was at each quarter hour so far

    def _begin(self) -> None:
        # The ground has the whole day behind it before the air is let go.
        at = min(self.skies.times[0], self.start - 6 * 3600.0)
        warmth = Warmth(self.g, self.skies, at)
        none, heat = np.zeros(self.g.z.size + 1, F), None
        while at < self.start - 1:
            w = self.skies.at(at)
            heat = warmth.step(min(WARM_STEP, self.start - at), w, none,
                               np.full_like(none, max(0.3, w["wind_kmh"] / KMH)))
            at += WARM_STEP
        above, *_ = self._wind(self.skies.at(self.start), 0.0)
        self._kept[self.start] = (Layer(self.g, above * self.g.left), warmth, heat)

    def _wind(self, w: dict, still: float) -> tuple[np.ndarray, np.ndarray, float]:
        """The wind above as the land bends it and lets go of it, m/s, ten metres up."""
        wind, blows = wind_over(self.g, w["wind_from"], w["wind_kmh"], still)
        # Over a long ridge all of it has to go over the top; no crest doubles a wind.
        wind = wind * np.minimum(1.0, TOPS * blows / np.maximum(np.hypot(*wind), 1e-6))
        behind = _behind(self.g, w["wind_from"]) * (1.0 - 0.5 * still)
        return _turned_back(self.g, wind / KMH, w["wind_from"], behind), behind, blows / KMH

    def _on(self, at: float) -> None:
        """A quarter of an hour on from the state at `at`."""
        layer, warmth, _ = self._kept[at]
        layer, twin = layer.copy(), object.__new__(Warmth)
        twin.__dict__.update(warmth.__dict__)
        twin.soil = warmth.soil.copy()
        warmth, end = twin, at + MEAN_OVER
        shape = self.g.z.shape
        total, square, wind_part, count = np.zeros((2, *shape)), np.zeros(shape), 0.0, 0
        while at < end - 1:
            w = self.skies.at(at)
            inside = layer.air[(slice(None), *IN)]
            felt = layer.felt() if hasattr(layer, "lets") else np.hypot(inside[0], inside[1])
            heat = warmth.step(HEAT_STEP, w, _and_level(inside[3], layer.level_k),
                               _and_level(felt, w["wind_kmh"] / KMH))
            still = min(1.0, max(0.0, -layer.level_k / 1.5))
            above, behind, blows = self._wind(w, still)
            layer.drive(above, self.g.left, blows, heat[:-1].reshape(shape), float(heat[-1]),
                        behind)
            left = HEAT_STEP
            while left > 1e-3:
                longest = layer.stride()
                n = max(1, min(6, math.ceil(left / longest)))
                dt = F(min(longest, left / n))
                for _ in range(n):
                    layer.step(dt)
                    u = layer.air[:2, 2:-2, 2:-2]
                    total += u
                    square += (u * u).sum(0)
                    wind_part = wind_part + layer.steady[:, 2:-2, 2:-2]
                    count += 1
                left -= n * float(dt)
                layer._stirs()
            at += HEAT_STEP
        mean, wind_part = total / count, wind_part / count
        swings = np.sqrt(
            np.maximum(0.0, square / count - (mean ** 2).sum(0))  # eddies going by
            + (0.6 * layer.bubbles) ** 2                          # warm air rising by turns
            # The lee's edge. Gusts come down better than the wind they are part of.
            + (0.45 * behind * blows) ** 2 * self.g.left)
        self._kept[end] = (layer, warmth, heat)
        self._done[end] = tuple(a.astype(F) for a in (
            wind_part * KMH, (mean - wind_part) * KMH, heat[:-1].reshape(shape) * RHO_CP,
            swings * KMH))

    def air(self, when: datetime, forecast: tuple[float, float]) -> Air:
        """The air at the quarter hour nearest `when`, under a forecast wind blowing
        (east, north) km/h."""
        k = max(1, round((when.timestamp() - self.start) / MEAN_OVER))
        done = len(self._done)
        for j in range(done, k):
            # A quarter hour at a time, so whoever asks for one that is done never waits
            # for somebody asking further on.
            with self._lock:
                if self.start not in self._kept and not self._done:
                    self._begin()
                if self.start + (j + 1) * MEAN_OVER not in self._done:
                    self._on(self.start + j * MEAN_OVER)
                    # Only the way on is needed again, never the way here.
                    self._kept.pop(self.start + j * MEAN_OVER, None)
        wind, slope, heat, swirl = self._done[self.start + k * MEAN_OVER]
        before = self._done[self.start + max(1, k - 1) * MEAN_OVER]
        # Still turning over: going another way than a quarter of an hour ago, or from
        # warming to cooling since.
        ways, was = wind + slope, before[0] + before[1]
        apart = (ways * was).sum(0) < 0.75 * np.hypot(*ways) * np.hypot(*was)
        turning = (apart | (np.sign(heat) != np.sign(before[2]))).astype(F)
        return Air(self.g, forecast, wind, slope, heat, turning, swirl)
