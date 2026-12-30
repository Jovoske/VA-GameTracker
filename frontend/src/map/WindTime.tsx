import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowCounterClockwise'
import { PauseIcon } from '@phosphor-icons/react/dist/csr/Pause'
import { PlayIcon } from '@phosphor-icons/react/dist/csr/Play'
import { SunHorizonIcon } from '@phosphor-icons/react/dist/csr/SunHorizon'
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { t } from '../i18n'
import { nearest } from './evening'
import { windToken } from './geometry'
import type { useEvening } from './useEvening'

// A press this close to the thumb takes hold of it where it is; further off, it comes to you.
const GRAB_PX = 30
const HOUR_MS = 3600_000

/**
 * The time slider under the map: the evening from the afternoon sun to midnight, its light
 * going as the track runs on, with a mark for the sit. It slides under a thumb or a glove
 * and settles on the nearest half hour, because those are the ones the server judged.
 *
 * With a stand open a line along it shows that stand's evening: when its scent stays off
 * the bedding, and when it doesn't.
 */
export default function WindTime({ time: e, now, words, stand }: {
  time: ReturnType<typeof useEvening>
  /** The rest of the app judges for now (it is dark), not for a sit still to come. */
  now: boolean
  /** What the map says at the chosen time, for a screen reader. */
  words: string
  /** The open stand's id. */
  stand?: string
}) {
  const track = useRef<HTMLDivElement>(null)
  // Under a finger the thumb goes where the finger is, and the map with the nearest moment.
  const [held, setHeld] = useState<number | null>(null)
  const grab = useRef(0)
  const { moments, index, sit } = e
  if (!moments.length) return null
  const first = moments[0].at, last = moments[moments.length - 1].at, span = last - first
  const pct = (at: number) => (at - first) / span * 100
  const here = moments[index]

  const under = (x: number) => {
    const r = track.current!.getBoundingClientRect()
    return Math.min(last, Math.max(first, first + (x - grab.current - r.left) / r.width * span))
  }
  const slide = (at: number) => {
    setHeld(at)
    const i = nearest(moments, at)
    if (i !== index || e.playing) e.go(i)
  }
  const down = (ev: PointerEvent<HTMLDivElement>) => {
    if (ev.button) return
    ev.currentTarget.setPointerCapture(ev.pointerId)
    const r = track.current!.getBoundingClientRect(), off = ev.clientX - (r.left + pct(here.at) / 100 * r.width)
    grab.current = Math.abs(off) <= GRAB_PX ? off : 0
    slide(under(ev.clientX))
  }
  const keys = (ev: KeyboardEvent) => {
    const to = { ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, PageUp: index + 4, PageDown: index - 4, Home: 0, End: moments.length - 1 }[ev.key]
    if (to == null) return
    ev.preventDefault()
    e.go(Math.min(moments.length - 1, Math.max(0, to)))
  }

  const hours: { at: number; label: string }[] = []
  for (const s of e.evening?.steps ?? []) if (s.at_local.endsWith(':00')) hours.push({ at: Date.parse(s.at), label: s.at_local.slice(0, 2) })
  const sunset = Date.parse(e.evening?.sunset ?? ''), sunrise = Date.parse(e.evening?.sunrise ?? '')
  const light = { '--set': `${pct(sunset)}%`, '--rise': `${Number.isFinite(sunrise) ? pct(sunrise) : 400}%`, '--hour': `${HOUR_MS / span * 100}%` } as CSSProperties
  // The stand's evening: each moment speaks for the time halfway to its neighbours.
  const line: { from: number; to: number; status?: string }[] = []
  if (stand) moments.forEach((m, i) => {
    const status = m.step ? m.step.stands[stand]?.status : e.sitStatus(stand), to = i < moments.length - 1 ? (m.at + moments[i + 1].at) / 2 : last, was = line[line.length - 1]
    if (was && was.status === status) was.to = to
    else line.push({ from: was?.to ?? first, to, status })
  })
  const backTo = now ? t('windTime.backNow') : t('windTime.back', { time: moments[sit]?.time ?? '' })

  return <section className="wind-time" aria-label={t('windTime.label')} data-held={held != null ? '' : undefined}>
    <button type="button" className="wind-time-btn wind-time-play" aria-label={e.playing ? t('replay.pause') : t('windTime.play')} onClick={e.play}>
      {e.playing ? <PauseIcon size={20} weight="fill" aria-hidden="true" /> : <PlayIcon size={20} weight="fill" aria-hidden="true" />}
    </button>
    <div className="wind-time-slide" role="slider" tabIndex={0} aria-label={t('windTime.label')}
      aria-valuemin={0} aria-valuemax={moments.length - 1} aria-valuenow={index} aria-valuetext={`${here.time}. ${words}`}
      onPointerDown={down} onPointerMove={ev => { if (held != null) slide(under(ev.clientX)) }}
      onPointerUp={() => setHeld(null)} onPointerCancel={() => setHeld(null)} onKeyDown={keys}>
      <div className="wind-time-track" ref={track} style={light}>
        <i className="wind-time-light" />
        {sunset > first && sunset < last && <SunHorizonIcon className="wind-time-sun" size={14} weight="fill" aria-hidden="true" style={{ left: `${pct(sunset)}%` }} />}
        {line.map(s => <i key={s.from} className="wind-time-verdict" style={{ left: `${pct(s.from)}%`, width: `${pct(s.to) - pct(s.from)}%`, background: s.status === 'clean' || s.status === 'scent_carries' ? `var(${windToken(s.status)})` : undefined }} />)}
        <i className="wind-time-sit" style={{ left: `${pct(moments[sit].at)}%` }} />
        {hours.map(h => <span key={h.at} className="wind-time-hour" style={{ left: `${pct(h.at)}%` }} aria-hidden="true">{h.label}</span>)}
        <b className="wind-time-thumb" style={{ left: `${pct(held ?? here.at)}%` }}><span>{here.time}</span></b>
      </div>
    </div>
    <button type="button" className="wind-time-btn" aria-label={backTo} title={backTo} disabled={!e.away} onClick={e.back}>
      <ArrowCounterClockwiseIcon size={20} weight="bold" aria-hidden="true" />
    </button>
  </section>
}
