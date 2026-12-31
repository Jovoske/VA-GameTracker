import { CaretDownIcon } from '@phosphor-icons/react/dist/csr/CaretDown'
import { WindIcon } from '@phosphor-icons/react/dist/csr/Wind'
import { useRef, type CSSProperties, type ReactNode } from 'react'
import { t } from '../i18n/core'
import { downwind } from './geometry'

/** The same angle, reached the short way round: 350° to 10° is 20° on, not 340° back. */
function useShortWay(angle: number): number {
  const last = useRef(angle)
  last.current += ((angle - last.current) % 360 + 540) % 360 - 180
  return last.current
}
const TICKS = Array.from({ length: 36 }, (_, i) => i * 10)
/** Five steps from a breath to a gale, for a glance. None for still air. */
const strength = (kmh: number) => [1, 6, 12, 20, 30].filter(limit => Math.round(kmh) >= limit).length

/** The dial: its ring turns with the map, and the air streams across it the way it goes
 *  over the ground, as fast as the forecast has it. The same pink as the wind on the map. */
function Dial({ from, speed, bearing }: { from: number; speed: number; bearing: number }) {
  const ring = useShortWay(-bearing), air = useShortWay(downwind(from) - bearing)
  return <svg className="wind-dial" viewBox="0 0 64 64" aria-hidden="true" style={{ '--stream': `${Math.max(.7, 3.4 - speed * .085).toFixed(2)}s` } as CSSProperties}>
    <defs>
      <radialGradient id="wind-face" cx=".5" cy=".35" r=".75"><stop offset="0" stopColor="var(--surface-3)" /><stop offset="1" stopColor="var(--bg)" /></radialGradient>
      <linearGradient id="wind-fade" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stopColor="#fff" stopOpacity="0" /><stop offset=".45" stopColor="#fff" stopOpacity=".9" /><stop offset="1" stopColor="#fff" /></linearGradient>
      <mask id="wind-mask"><circle cx="32" cy="32" r="19.5" fill="url(#wind-fade)" /></mask>
    </defs>
    <circle cx="32" cy="32" r="31" fill="url(#wind-face)" />
    <g className="wind-ring" style={{ transform: `rotate(${ring}deg)` }}>
      {TICKS.map(a => <path key={a} d={a % 90 ? 'M32 3.5v2.6' : 'M32 3.5v4.6'} className={a % 90 ? undefined : 'is-main'} transform={`rotate(${a} 32 32)`} />)}
      <path className="wind-north" d="M32 2.2 35 8.4h-6z" />
    </g>
    <g className="wind-air" style={{ transform: `rotate(${air}deg)` }}>
      <g mask="url(#wind-mask)">
        <path className="wind-stream" d="M23.5 54V8" /><path className="wind-stream wind-stream--mid" d="M32 54V8" /><path className="wind-stream wind-stream--late" d="M40.5 54V8" />
      </g>
      <path className="wind-tip" d="M32 9.5 37.6 19.2 32 16.6 26.4 19.2z" />
    </g>
  </svg>
}

/**
 * Tonight's wind as an instrument over the map: where it comes from, where scent goes,
 * how hard up where forecasts are for and down where people sit. A tap folds out what it is
 * based on, in the same card.
 */
export default function WindHud({ from, speed, ground, bearing, label, word, scent, open, onToggle, children }: {
  /** Where it blows from; null when there is no call (too light, no forecast, not loaded). */
  from: number | null
  /** The forecast's, 10 m up. */
  speed: number | null
  /** What there is of it where people sit; null with no hill shape to work it out over. */
  ground: number | null
  bearing: number
  label: string
  word: string
  scent: string | null
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return <section className="wind-hud" data-open={open || undefined}>
    <button type="button" className="map-windbar" aria-expanded={open} aria-controls="map-wind-more" onClick={onToggle}>
      {from != null ? <Dial from={from} speed={speed ?? 0} bearing={bearing} /> : <span className="wind-dial wind-dial--none" aria-hidden="true"><WindIcon size={24} /></span>}
      <span className="map-wind-reading">
        <span>{label}</span>
        <strong>{word}</strong>
        {scent && <em>{scent}</em>}
      </span>
      {speed != null && ground != null ? <span className="map-wind-both">
        <span className="map-wind-speed"><span className="map-wind-number"><strong>{Math.round(ground)}</strong><small>km/h</small></span><small>{t('mapPage.speedGround')}</small></span>
        <span className="map-wind-aloft">{t('mapPage.speedForecast')} <b>{Math.round(speed)}</b></span>
      </span> : speed != null && <span className="map-wind-speed">
        <span className="map-wind-number"><strong>{Math.round(speed)}</strong><small>km/h</small></span>
        <span className="map-wind-strength" aria-hidden="true">{[1, 2, 3, 4, 5].map(n => <i key={n} className={n <= strength(speed) ? 'is-on' : undefined} />)}</span>
      </span>}
      <CaretDownIcon className="map-wind-chevron" size={16} aria-hidden="true" />
    </button>
    <div id="map-wind-more" className="map-wind-more"><div><div className="map-wind-why">{children}</div></div></div>
  </section>
}
