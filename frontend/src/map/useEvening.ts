import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getFresh, savedCopy } from '../api'
import { mapAt, momentsOf, nearest, type Evening, type EveningStep, type Moment } from './evening'
import type { MapData } from './geometry'

const PATH = '/map/evening'
const LOAD_TIMEOUT_MS = 30_000
/** Playing, a half hour takes this long: enough for the wind to turn and be seen. */
const STEP_MS = 1200

/**
 * The time slider's evening: loaded once tonight's map is in (`loads` counts those), kept
 * on the phone for a valley with no signal, and which moment of it the map shows.
 *
 * With no evening to be had (an older server, no forecast, never loaded) there are no
 * moments and so no slider, and the map is tonight's as it always was.
 */
export function useEvening(data: MapData | null, loads: number, on: boolean) {
  const [evening, setEvening] = useState<Evening | null>(null)
  // The time chosen, or null at the sit. A time rather than a place in the list: the list
  // is made again when a newer forecast comes, or as the night goes on.
  const [chosen, setChosen] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const asked = useRef(-1)

  useEffect(() => {
    if (!on || asked.current === loads) return
    const first = asked.current < 0
    asked.current = loads
    let live = true, answered = false
    // What the phone has shows at once; the answer takes its place.
    if (first) savedCopy<Evening>(PATH).then(got => { if (got && live && !answered) setEvening(got.data) })
    if (loads) getFresh<Evening>(PATH, { timeoutMs: LOAD_TIMEOUT_MS, save: true })
      .then(got => { answered = true; if (live) setEvening(got.data) }).catch(() => { /* no slider, or the one there was */ })
    return () => { live = false; if (!answered) asked.current = first ? -1 : loads - 1 }
  }, [on, loads])

  const moments = useMemo(() => momentsOf(data, evening), [data, evening])
  const sit = moments.findIndex(m => !m.step)
  const index = chosen == null || !on ? sit : nearest(moments, chosen)
  const now = moments[index] as Moment | undefined

  // Each step's map is made once: sliding back over it costs nothing.
  const made = useMemo(() => new Map<EveningStep, MapData>(), [data, evening])
  let shown = data
  if (data && evening && now?.step) {
    shown = made.get(now.step) ?? mapAt(data, evening, now.step)
    made.set(now.step, shown)
  }

  const pick = useCallback((i: number) => {
    const m = moments[i]
    if (m) setChosen(m.step ? m.at : null)
  }, [moments])
  const go = useCallback((i: number) => { setPlaying(false); pick(i) }, [pick])
  const back = useCallback(() => { setPlaying(false); setChosen(null) }, [])
  /** Play on from here; from the start when it is at rest, or at the end. */
  const play = useCallback(() => {
    if (!playing && (index === sit || index === moments.length - 1)) pick(0)
    setPlaying(!playing)
  }, [playing, index, sit, moments.length, pick])
  useEffect(() => { if (!on) setPlaying(false) }, [on])
  useEffect(() => {
    if (!playing) return
    if (index < 0 || index >= moments.length - 1) { setPlaying(false); return }
    const timer = window.setTimeout(() => pick(index + 1), STEP_MS)
    return () => window.clearTimeout(timer)
  }, [playing, index, moments.length, pick])

  /** The sit's own verdict on a stand: the one moment that isn't a step. */
  const sitStatus = (id: string) => data?.stands.find(s => s.id === id)?.wind.status
  return { shown, evening, moments, sitStatus, index, sit, playing, away: index !== sit, go, back, play }
}
