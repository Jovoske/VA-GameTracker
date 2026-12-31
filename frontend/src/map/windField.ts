import { distanceM, downwind, offset, plumeWidth, validLngLat, windGeometry, type LngLat, type MapData, type WindGrid } from './geometry'

/**
 * The air over the ground, for the moving wind on the map (useWindFlow).
 *
 * With the hill shape loaded the server works out the air over the whole estate (the
 * land bending the forecast's wind, the slopes the sun has left, cold air following the
 * valleys) and sends it as a grid. Without, the forecast is one wind for the estate, and
 * the air at a place is a blend of what is known around it, the nearest counting most:
 * the estate's air at its centre, and each stand's own.
 *
 * It is only ever known near the estate. Somebody at home, looking at their own house
 * on the map, must not see the estate's wind blow over it.
 */
export type Air = { bearing: number; speed: number
  /** How much it swings about that way, km/h: behind a ridge, or in the sun on a calm day. */
  swirl?: number }
/** `air: null` is a place where the air is known to be too light to call. */
type Known = { at: LngLat; air: Air | null; reach: number }
export type Field = { grid: WindGrid | null; known: Known[] }
/** A stand's scent, or your own: the line it follows, how far and how wide it carries. */
export type Plume = { id: string; path: LngLat[]; status: string; speed: number; range: number; half: number; chosen: boolean }

// How far from a known place its air still says something: a forecast holds over
// kilometres, the air running down one slope doesn't.
const FORECAST_REACH_M = 10_000
const SLOPE_REACH_M = 1_500
// Close to a known place its own air wins; between two they change over smoothly.
const BLEND_M = 200
// Slower than this is a place between two the server calls: nothing to show there.
const STILL_KMH = .5
// Where air that swings has no way to go by, and where its scent takes the swings in: as
// the server judges the stands (thermal.py, bedding.scent_geometry).
const SWIRL_KMH = 4
/** Once the ground cools there is none of the sun's flutter, and less of it says as much. */
const SWIRL_COLD_KMH = 3
const SWIRL_SOME = .7
const SWIRL_ALL = 1.1
const WIDEST_DEG = 60
/** Points along a plume's line. */
const PATH_POINTS = 25

const reachOf = (source: string | undefined) => source === 'katabatic' || source === 'anabatic' ? SLOPE_REACH_M : FORECAST_REACH_M
const isNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

function gridOf(g: WindGrid | null | undefined): WindGrid | null {
  return g && g.rows > 1 && g.cols > 1 && g.e?.length === g.rows * g.cols && g.n?.length === g.e.length && (!g.s || g.s.length === g.e.length) && g.north > g.south && g.east > g.west ? g : null
}

export function windField(data: MapData, centre: LngLat): Field {
  const known: Known[] = [], air = data.airflow, grid = gridOf(data.wind_field)
  if (air && air.source !== 'unknown' && isNumber(air.wind_dir_deg) && isNumber(air.wind_speed_kmh)) {
    // Past the grid's edge the forecast's wind still blows; one slope's air says nothing there.
    if (!grid || air.source === 'synoptic') known.push({ at: centre, air: { bearing: downwind(air.wind_dir_deg), speed: air.ground_kmh ?? air.wind_speed_kmh }, reach: reachOf(air.source) })
  }
  if (!grid) for (const s of data.stands) {
    if (!validLngLat(s.lon, s.lat)) continue
    const at: LngLat = [s.lon!, s.lat!]
    if (s.wind.status === 'too_light') known.push({ at, air: null, reach: SLOPE_REACH_M })
    else if (windGeometry(s, data.scent_range_m)) {
      known.push({ at, air: { bearing: s.wind.scent_bearing!, speed: s.wind.speed_kmh ?? air?.wind_speed_kmh ?? 0 }, reach: reachOf(s.wind.source) })
    }
  }
  return { grid, known }
}
/** Whether there is any air to show. */
export const hasAir = (field: Field) => !!field.grid || field.known.length > 0

/** The air at a place, or null where nothing is known or it is too light to call. */
export function airAt({ grid: g, known }: Field, p: LngLat): Air | null {
  if (g && p[0] >= g.west && p[0] <= g.east && p[1] >= g.south && p[1] <= g.north) {
    const y = (p[1] - g.south) / (g.north - g.south) * (g.rows - 1), x = (p[0] - g.west) / (g.east - g.west) * (g.cols - 1)
    const i = Math.min(Math.floor(y), g.rows - 2), j = Math.min(Math.floor(x), g.cols - 2), v = y - i, u = x - j, k = i * g.cols + j
    const read = (a: number[]) => ((a[k] * (1 - u) + a[k + 1] * u) * (1 - v) + (a[k + g.cols] * (1 - u) + a[k + g.cols + 1] * u) * v) / 10
    const e = read(g.e), n = read(g.n), speed = Math.hypot(e, n), swirl = g.s ? read(g.s) : 0
    return speed < STILL_KMH && swirl < SWIRL_COLD_KMH ? null : { bearing: (Math.atan2(e, n) * 180 / Math.PI + 360) % 360, speed, swirl }
  }
  let nearest = Infinity, calm = false, x = 0, y = 0, speed = 0, total = 0
  for (const k of known) {
    const d = distanceM(k.at, p)
    if (d > k.reach) continue
    if (d < nearest) { nearest = d; calm = !k.air }
    if (!k.air) continue
    const w = 1 / (d * d + BLEND_M * BLEND_M), r = k.air.bearing * Math.PI / 180
    x += w * Math.sin(r); y += w * Math.cos(r); speed += w * k.air.speed; total += w
  }
  // Slopes that pull opposite ways cancel out halfway between them: no direction there.
  if (calm || !total || Math.hypot(x, y) < total * .2) return null
  return { bearing: (Math.atan2(x, y) * 180 / Math.PI + 360) % 360, speed: speed / total }
}

/** The eddies in the air at a place on the map and a moment, by how much it swings there:
 *  [east, north] km/h. Not where each eddy is, which nobody can say: only that it curls
 *  there, and how much. Rolling cells of `size` across, side by side, that drift and change;
 *  `x` and `y` in the same measure as `size`. Nothing where the air goes straight. */
export function eddy({ speed, swirl = 0 }: Air, x: number, y: number, seconds: number, size: number): [number, number] {
  const u = Math.min(1, Math.max(0, (swirl / Math.max(speed, 1) - .3) / .4))
  if (!u) return [0, 0]
  const a = swirl * u * u * (3 - 2 * u), k = 2 * Math.PI / size
  return [
    a * (Math.sin(k * y + .5 * seconds) + .5 * Math.sin(k * 1.7 * y - .8 * seconds + 2)),
    a * (Math.sin(k * x - .6 * seconds + 1) + .5 * Math.sin(k * 1.6 * x + .7 * seconds + 4)),
  ]
}

/** The line air from a place follows for `metres`. Where it stands still it goes on the
 *  way it had. The server does the same for the stands (airflow.py). */
export function follow(field: Field, from: LngLat, bearing: number, metres: number): LngLat[] {
  const step = metres / (PATH_POINTS - 1), path = [from]
  const way = (p: LngLat, was: number) => airAt(field, p)?.bearing ?? was
  for (let k = 1, at = from, b = bearing; k < PATH_POINTS; k++) {
    // Half a step on the way here, then the whole step the way it goes there.
    b = way(offset(at[1], at[0], b, step / 2), b)
    at = offset(at[1], at[0], b, step)
    b = way(at, b)
    path.push(at)
  }
  return path
}

/** A plume on its way from one shape to another, `u` of the way: it swings round, the short
 *  way, and never folds through itself. */
export function between(a: Plume, b: Plume, u: number): Plume {
  const mix = (x: number, y: number) => x + (y - x) * u, both = { ...b, speed: mix(a.speed, b.speed), range: mix(a.range, b.range), half: mix(a.half, b.half) }
  if (a.path.length !== b.path.length) return both
  const k = Math.cos(b.path[0][1] * Math.PI / 180), path = [b.path[0]]
  for (let i = 1; i < b.path.length; i++) {
    const [p, q] = [a, b].map(({ path: l }) => { const x = (l[i][0] - l[i - 1][0]) * k, y = l[i][1] - l[i - 1][1]; return { way: Math.atan2(x, y), long: Math.hypot(x, y) } })
    const turn = ((q.way - p.way) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI, way = p.way + turn * u, long = mix(p.long, q.long)
    path.push([path[i - 1][0] + long * Math.sin(way) / k, path[i - 1][1] + long * Math.cos(way)])
  }
  return { ...both, path }
}

/** Every stand's scent as it was judged, and yours (`me`) where the air is known. */
export function windPlumes(data: MapData, field: Field, chosen?: string, me?: LngLat | null): Plume[] {
  const plumes: Plume[] = []
  for (const s of data.stands) {
    if (!validLngLat(s.lon, s.lat) || !windGeometry(s, data.scent_range_m)) continue
    const range = s.wind.range_m ?? data.scent_range_m, half = s.wind.half_deg ?? 22.5, at: LngLat = [s.lon!, s.lat!]
    plumes.push({
      id: s.id,
      // An older server, or no hill shape: straight down the wind.
      path: s.wind.path?.length ? s.wind.path : [at, offset(at[1], at[0], s.wind.scent_bearing!, plumeWidth(range, half).length)],
      status: s.wind.status, speed: s.wind.speed_kmh ?? 0, range, half, chosen: s.id === chosen,
    })
  }
  const air = me && airAt(field, me)
  const { wind_at, sunset } = data.conditions, cold = !!sunset && Date.parse(wind_at ?? '') >= Date.parse(sunset)
  const { speed = 0, swirl = 0 } = air ?? {}, swirls = swirl >= (cold ? SWIRL_COLD_KMH : SWIRL_KMH) && swirl >= SWIRL_SOME * speed
  // Where it only swirls there is no line to draw: a stand there gets none either.
  if (me && air && speed >= STILL_KMH && !(swirls && swirl >= SWIRL_ALL * speed)) {
    // How far and how wide the server only works out at stands: the nearest one's will do.
    const near = [...plumes].sort((a, b) => distanceM(a.path[0], me) - distanceM(b.path[0], me))[0]
    const range = near?.range ?? data.scent_range_m, usual = near?.half ?? 22.5
    const half = swirls ? Math.max(usual, Math.min(WIDEST_DEG, Math.atan2(swirl, speed) * 180 / Math.PI)) : usual
    plumes.push({ id: 'me', path: follow(field, me, air.bearing, plumeWidth(range, half).length), status: 'me', speed: air.speed, range, half, chosen: true })
  }
  return plumes
}
