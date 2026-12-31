import type { MapData, WindGrid, WindReport } from './geometry'
import { t } from '../i18n/core'

/**
 * The evening on the map, half hour by half hour (GET /map/evening), for the time slider.
 *
 * Every moment on the slider is one the server judged: the wind over the land, each
 * stand's verdict and the scent-safe ground all belong to it, and nothing on the map is
 * made up between two of them. The moment the rest of the app judges for (the sit, 45
 * minutes after sunset, or now once it is dark) is on it too, as tonight's map has it.
 */
/** thermal.wind_field as the evening packs it: signed bytes, the eastward ones first, times
 *  `scale`; `swings` (how much it swings) the same way, left out by an older server. */
type PackedGrid = Omit<WindGrid, 'e' | 'n' | 's'> & { scale: number; bytes: string; swings?: string }
export type EveningStep = {
  at: string; at_local: string
  wind_dir_deg: number; wind_speed_kmh: number
  airflow: MapData['airflow']; wind_field: PackedGrid | null
  stands: Record<string, WindReport>
  /** A letter for each of `squares`: s safe, r scent reaches bedding, - no call. */
  safe: string; safe_status: string
}
export type Evening = {
  night: string; sunset: string | null; sunrise: string | null
  squares: [number, number][]; steps: EveningStep[]
  forecast_fetched_at: string | null; forecast_stale: boolean
}
/** A place on the slider. `step` is null for the sit: tonight's map as it is. */
export type Moment = { at: number; time: string; step: EveningStep | null }

// The half hour this close to the sit gives way to it.
const SAME_MS = 16 * 60_000
/** The slider's moments, in order; none when there is no evening to slide through. */
export function momentsOf(data: MapData | null, evening: Evening | null): Moment[] {
  const c = data?.conditions, sit = Date.parse(c?.wind_at ?? '')
  // A saved evening from another night is that night's wind: its sunset gives it away.
  if (!c || !evening || c.wind_dir_deg == null || !Number.isFinite(sit) || !evening.sunset || evening.sunset !== c.sunset) return []
  const steps: Moment[] = evening.steps.map(step => ({ at: Date.parse(step.at), time: step.at_local, step }))
  const near = nearest(steps, sit)
  const moments = [...steps.filter((m, i) => i !== near || Math.abs(m.at - sit) > SAME_MS), { at: sit, time: c.wind_at_local ?? '', step: null }]
  return moments.length < 3 ? [] : moments.sort((a, b) => a.at - b.at)
}
/** The moment closest to `at`; -1 with none. */
export const nearest = (moments: { at: number }[], at: number) =>
  moments.reduce((best, m, i) => best < 0 || Math.abs(m.at - at) < Math.abs(moments[best].at - at) ? i : best, -1)

function unpack(g: PackedGrid | null): WindGrid | null {
  if (!g) return null
  const { scale, bytes, swings, ...box } = g
  const read = (packed: string) => Array.from(Int8Array.from(atob(packed), c => c.charCodeAt(0)), v => v * scale)
  const both = read(bytes), half = both.length / 2
  return { ...box, e: both.slice(0, half), n: both.slice(half), ...(swings && { s: read(swings) }) }
}
/** Tonight's map as it is at a step: the same ground, that moment's wind. */
export function mapAt(data: MapData, evening: Evening, step: EveningStep): MapData {
  return {
    ...data,
    conditions: {
      ...data.conditions, wind_dir_deg: step.wind_dir_deg, wind_speed_kmh: step.wind_speed_kmh,
      wind_at: step.at, wind_at_local: step.at_local, wind_now: false,
      forecast_fetched_at: evening.forecast_fetched_at, forecast_stale: evening.forecast_stale,
    },
    airflow: step.airflow,
    wind_field: unpack(step.wind_field),
    // A stand put on the map since: no call at this time, never the sit's under another hour.
    stands: data.stands.map(s => ({ ...s, wind: step.stands[s.id] ?? { status: 'no_wind_data', text: t('sitWind.no_wind_data'), at_local: step.at_local } })),
    safe_ground: {
      status: step.safe_status,
      cells: evening.squares.flatMap(([lat, lon], i) => step.safe[i] === '-' ? [] : [{ lat, lon, safe: step.safe[i] === 's' }]),
    },
  }
}
