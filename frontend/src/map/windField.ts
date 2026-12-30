import { distanceM, downwind, validLngLat, windGeometry, type LngLat, type MapData } from './geometry'

/**
 * The air over the ground, for the moving wind on the map (useWindFlow).
 *
 * The forecast is one wind for the estate; on a calm evening each stand has its own
 * slope air instead. So the air at a place is a blend of what is known around it, the
 * nearest counting most: the estate's air at its centre, and each stand's own.
 *
 * It is only ever known near the estate. Somebody at home, looking at their own house
 * on the map, must not see the estate's wind blow over it.
 */
export type Air = { bearing: number; speed: number }
/** `air: null` is a place where the air is known to be too light to call. */
type Known = { at: LngLat; air: Air | null; reach: number }
export type Field = Known[]
/** A stand's scent, or your own: which way, how far and how wide it carries. */
export type Plume = { at: LngLat; status: string; bearing: number; speed: number; range: number; half: number; chosen: boolean }

// How far from a known place its air still says something: a forecast holds over
// kilometres, the air running down one slope doesn't.
const FORECAST_REACH_M = 10_000
const SLOPE_REACH_M = 1_500
// Close to a known place its own air wins; between two they change over smoothly.
const BLEND_M = 200

const reachOf = (source: string | undefined) => source === 'katabatic' || source === 'anabatic' ? SLOPE_REACH_M : FORECAST_REACH_M
const isNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

export function windField(data: MapData, centre: LngLat): Field {
  const field: Field = [], air = data.airflow
  if (air && air.source !== 'unknown' && isNumber(air.wind_dir_deg) && isNumber(air.wind_speed_kmh)) {
    field.push({ at: centre, air: { bearing: downwind(air.wind_dir_deg), speed: air.wind_speed_kmh }, reach: reachOf(air.source) })
  }
  for (const s of data.stands) {
    if (!validLngLat(s.lon, s.lat)) continue
    const at: LngLat = [s.lon!, s.lat!]
    if (s.wind.status === 'too_light') field.push({ at, air: null, reach: SLOPE_REACH_M })
    else if (windGeometry(s, data.scent_range_m)) {
      field.push({ at, air: { bearing: s.wind.scent_bearing!, speed: s.wind.speed_kmh ?? air?.wind_speed_kmh ?? 0 }, reach: reachOf(s.wind.source) })
    }
  }
  return field
}

/** The air at a place, or null where nothing is known or it is too light to call. */
export function airAt(field: Field, p: LngLat): Air | null {
  let nearest = Infinity, calm = false, x = 0, y = 0, speed = 0, total = 0
  for (const k of field) {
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

/** Every stand's scent as it was judged, and yours (`me`) where the air is known. */
export function windPlumes(data: MapData, field: Field, chosen?: string, me?: LngLat | null): Plume[] {
  const plumes: Plume[] = []
  for (const s of data.stands) {
    if (!validLngLat(s.lon, s.lat) || !windGeometry(s, data.scent_range_m)) continue
    plumes.push({
      at: [s.lon!, s.lat!], status: s.wind.status, bearing: s.wind.scent_bearing!, speed: s.wind.speed_kmh ?? 0,
      range: s.wind.range_m ?? data.scent_range_m, half: s.wind.half_deg ?? 22.5, chosen: s.id === chosen,
    })
  }
  const air = me && airAt(field, me)
  if (me && air) {
    // How far and how wide the server only works out at stands: the nearest one's will do.
    const near = [...plumes].sort((a, b) => distanceM(a.at, me) - distanceM(b.at, me))[0]
    plumes.push({ at: me, status: 'me', ...air, range: near?.range ?? data.scent_range_m, half: near?.half ?? 22.5, chosen: true })
  }
  return plumes
}
