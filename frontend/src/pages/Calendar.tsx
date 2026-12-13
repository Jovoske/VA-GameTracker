import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { getFresh, peek } from '../api'
import { useRefetchOnReturn, useReveal } from '../hooks'
import { type Key, cap, fmtDate, fmtList, fmtNumber, t } from '../i18n'
import '../components/activity-weeks.css'
import './calendar.css'

/** What the cameras saw in a stretch of time, against what the same cameras usually
 *  see (backend forecasting/weeks.against_usual): `level` 1 is usual, None says `why`. */
type Seen = { visits: number; nights: number; cameras: number; level: number | null; why: string | null }
type Kind = 'rut' | 'births' | 'cast' | 'velvet' | 'mast'
/** A period of the year ("MM-DD" to "MM-DD", the same every year) and where today
 *  stands to it. `young`: the class that shows the young are on the ground. */
type Period = {
  kind: Kind
  from: string
  to: string
  now: boolean
  days_left: number | null
  starts_in: number | null
  seen: Seen
  young?: { label: string; visits: number; months: number[] }
}
type Month = Seen & { month: number }
type SpeciesYear = { id: string; name: string; visits: number; periods: Period[]; months: Month[] }
type Year = { today: string; nights: number; cameras: number; species: SpeciesYear[] }

const KIND: Record<Kind, { label: Key; about: Key }> = {
  rut: { label: 'cal.kind.rut', about: 'cal.about.rut' },
  births: { label: 'cal.kind.births', about: 'cal.about.births' },
  cast: { label: 'cal.kind.cast', about: 'cal.about.cast' },
  velvet: { label: 'cal.kind.velvet', about: 'cal.about.velvet' },
  mast: { label: 'cal.kind.mast', about: 'cal.about.mast' },
}
const SEEN_WHY: Record<string, Key> = {
  no_photos: 'cal.seen.no_photos',
  new: 'cal.seen.new',
  few_nights: 'cal.seen.few_nights',
  few_visits: 'cal.seen.few_visits',
}
const MONTH_WHY: Record<string, Key> = {
  no_photos: 'weeks.why.no_photos',
  new: 'weeks.why.new',
  few_nights: 'weeks.why.few_nights',
  few_visits: 'weeks.why.few_visits',
}

// A year that is not a leap year: the periods are the same days every year.
const YEAR = 2025
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const parts = (md: string) => md.split('-').map(Number) as [number, number]
const dayOf = (md: string) => fmtDate(new Date(YEAR, parts(md)[0] - 1, parts(md)[1], 12), { day: 'numeric', month: 'short' })
const monthName = (m: number, style: 'long' | 'narrow' = 'long') => fmtDate(new Date(YEAR, m - 1, 15, 12), { month: style })
/** How far through the year a day is, 0 to 1, every month the same width (so the
 *  bands sit under the month letters). `end`: the far edge of the day. */
const along = (md: string, end = false) => {
  const [m, d] = parts(md)
  return (m - 1 + (d - (end ? 0 : 1)) / DAYS[m - 1]) / 12
}
/** The band of a period: one stretch, or two when it runs over New Year. */
const stretches = (p: Period): { left: number; width: number; open?: 'left' | 'right' }[] => {
  const a = along(p.from), b = along(p.to, true)
  return a < b ? [{ left: a, width: b - a }]
    : [{ left: 0, width: b, open: 'left' }, { left: a, width: 1 - a, open: 'right' }]
}
const pctOf = (level: number) => Math.round((level - 1) * 100)
const signed = (level: number) => fmtNumber(pctOf(level) / 100, { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 })
const against = (level: number) => {
  const pct = pctOf(level)
  if (Math.abs(pct) < 10) return t('lately.usual')
  return t(pct > 0 ? 'weeks.more' : 'weeks.fewer', { pct: fmtNumber(Math.abs(pct)) })
}
const range = (p: Period) => t('tonight.fromTo', { from: dayOf(p.from), to: dayOf(p.to) })
/** "On now, 33 days left", "Starts in 9 weeks". */
const status = (p: Period) => {
  if (p.now) return p.days_left ? t('cal.daysLeft', { count: p.days_left }) : t('cal.lastDay')
  const days = p.starts_in ?? 0
  return days < 14 ? t('cal.startsDays', { count: days }) : t('cal.startsWeeks', { count: Math.round(days / 7) })
}
/** What the cameras saw inside a period, against the same cameras' other nights. */
const seenWords = (s: Seen) => {
  if (s.level == null) return t(SEEN_WHY[s.why ?? ''] ?? 'cal.seen.few_nights')
  const pct = pctOf(s.level)
  if (Math.abs(pct) < 10) return t('cal.seen.same')
  return t(pct > 0 ? 'cal.seen.more' : 'cal.seen.fewer', { pct: fmtNumber(Math.abs(pct)) })
}
const monthVerdict = (m: Month) => (m.level == null ? t(MONTH_WHY[m.why ?? ''] ?? 'weeks.why.few_nights') : against(m.level))
const visitsOf = (m: Month) => (m.visits ? t('common.visits', { count: fmtNumber(m.visits) }) : t('weeks.none'))

type Pick = { kind: Kind } | { month: number }

/** One animal's year: a lane for each period, the months under them, and what the
 *  cameras saw month by month. The accent is "now": a period that is on, this month. */
function SpeciesCard({ sp, today }: { sp: SpeciesYear; today: string }) {
  const grown = useReveal()
  const [, tm, td] = today.split('-').map(Number)
  const todayAt = (tm - 1 + (td - 0.5) / DAYS[tm - 1]) / 12
  // Read first: what is on now, or else what comes next.
  const first = sp.periods.find((p) => p.now) ?? [...sp.periods].sort((a, b) => (a.starts_in ?? 0) - (b.starts_in ?? 0))[0]
  const [pick, setPick] = useState<Pick | null>(first ? { kind: first.kind } : null)
  const period = pick && 'kind' in pick ? sp.periods.find((p) => p.kind === pick.kind) : undefined
  const month = pick && 'month' in pick ? sp.months.find((m) => m.month === pick.month) : undefined

  // No month can be compared with usual (a rare animal, or cameras put up this
  // autumn): the bars are then the visits themselves, as on Tonight's week chart.
  const plain = !sp.months.some((m) => m.level != null)
  const top = plain ? Math.max(1, ...sp.months.map((m) => m.visits)) : Math.max(1.5, ...sp.months.map((m) => m.level ?? 0))
  const usualAt = (1 / top) * 100
  const counted = sp.months.filter((m) => m.nights > 0)
  /** How tall a month's bar is, 0 to 100, or null for a month with no bar. */
  const height = (m: Month) => (plain ? (m.nights > 0 ? (m.visits / top) * 100 : null) : m.level == null ? null : (m.level / top) * 100)
  const said = (m: Month) => (m.nights === 0 ? t('weeks.why.no_photos') : plain ? visitsOf(m) : monthVerdict(m))

  // The months, under the lanes and again under the bars: J F M A M J J A S O N D.
  const axis = (
    <div className="cal-axis" aria-hidden="true">
      {DAYS.map((_, i) => <span key={i} className={i + 1 === tm ? 'is-now' : undefined}>{monthName(i + 1, 'narrow')}</span>)}
    </div>
  )

  return (
    <div className="card group-pad cal">
      <div className="cal-lanes">
        {sp.periods.map((p) => (
          <button key={p.kind} type="button" className="cal-lane" aria-pressed={period === p} onClick={() => setPick({ kind: p.kind })}>
            <span className="cal-lane-head">
              <span className="cal-kind">{t(KIND[p.kind].label)}</span>
              {p.now && <span className="badge badge--ok cal-now">{t('cal.now')}</span>}
              <span className="cal-dates">{range(p)}</span>
            </span>
            <span className={`cal-track${p.now ? ' cal-track--now' : ''}`}>
              {stretches(p).map((s) => (
                <span key={s.left} className={`cal-band${s.open ? ` cal-band--${s.open}` : ''}`} style={{ left: `${s.left * 100}%`, width: `${s.width * 100}%` }} />
              ))}
              <span className="cal-today" style={{ left: `${todayAt * 100}%` }} />
            </span>
          </button>
        ))}
      </div>
      {axis}

      {/* ── what the cameras saw, under the same months ── */}
      <h3 className="cal-sub">{t('cal.onCameras')}</h3>
      {sp.visits === 0 ? <p className="cal-none">{t('cal.notSeen', { name: sp.name })}</p> : (
        <>
          <p className="cal-sub-note">{t(plain ? 'cal.onCamerasPlain' : 'cal.onCamerasSub')}</p>
          <div className="cal-strip" data-grown={grown}>
            {!plain && <span className="cal-usual" style={{ bottom: `${usualAt}%` }} aria-hidden="true" />}
            {sp.months.map((m) => {
              const h = height(m)
              const label = `${cap(monthName(m.month))}: ${said(m)}`
              return (
                <button
                  key={m.month}
                  type="button"
                  className={`cal-month${m.month === tm ? ' cal-month--now' : ''}`}
                  aria-pressed={month === m}
                  aria-label={label}
                  title={label}
                  onClick={() => setPick({ month: m.month })}
                >
                  {h != null
                    ? <span className="bar-y cal-bar" style={{ height: `${h}%` }} />
                    : m.nights > 0 && <span className="cal-dash" aria-hidden="true">–</span>}
                </button>
              )
            })}
          </div>
          {axis}
        </>
      )}

      {/* ── the period or the month tapped ── */}
      {period && (
        <div className="cal-detail" role="status">
          <p className="cal-detail-head"><strong>{t(KIND[period.kind].label)}</strong><span>{range(period)}</span></p>
          <p className={`cal-status${period.now ? ' cal-status--now' : ''}`}>{status(period)}</p>
          <p>{t(KIND[period.kind].about)}</p>
          {/* An animal the cameras never had: the line above the months says so, once. */}
          {sp.visits > 0 && (
            <p>
              {seenWords(period.seen)}
              {period.seen.nights > 0 && ` ${t('cal.seen.counted', { count: period.seen.nights, visits: t('common.visits', { count: fmtNumber(period.seen.visits) }) })}`}
            </p>
          )}
          {sp.visits > 0 && period.young && (
            <p>
              {period.young.visits > 0
                ? t('cal.young.seen', { label: period.young.label, months: fmtList(period.young.months.map((m) => monthName(m))), visits: t('common.visits', { count: fmtNumber(period.young.visits) }) })
                : t('cal.young.none', { label: period.young.label })}
            </p>
          )}
        </div>
      )}
      {month && (
        <div className="cal-detail" role="status">
          <p className="cal-detail-head"><strong>{cap(monthName(month.month))}</strong></p>
          {!(plain && month.nights > 0) && <p>{said(month)}</p>}
          {month.nights > 0 && (
            <p>{`${t('common.visits', { count: fmtNumber(month.visits) })} · ${t('weeks.counted', { count: month.nights, cameras: t('animals.cameras', { count: month.cameras }) })}`}</p>
          )}
        </div>
      )}

      {counted.length > 0 && sp.visits > 0 && (
        <details className="fold aw-fold">
          <summary>{t('cal.table')}</summary>
          <table className="aw-table">
            <thead>
              <tr>
                <th scope="col">{t('cal.col.month')}</th>
                <th scope="col">{t('weeks.col.visits')}</th>
                <th scope="col">{t('nav.cameras')}</th>
                <th scope="col">{t('weeks.col.nights')}</th>
                {!plain && <th scope="col">{t('weeks.col.usual')}</th>}
              </tr>
            </thead>
            <tbody>
              {counted.map((m) => (
                <tr key={m.month} className={m.month === tm ? 'is-now' : undefined}>
                  <th scope="row">{cap(monthName(m.month))}</th>
                  <td>{fmtNumber(m.visits)}</td>
                  <td>{fmtNumber(m.cameras)}</td>
                  <td>{fmtNumber(m.nights)}</td>
                  {!plain && <td title={m.level == null ? monthVerdict(m) : undefined}>{m.level == null ? '–' : signed(m.level)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <p className="aw-note">{t('cal.noteDates')}</p>
      {sp.visits > 0 && <p className="aw-note">{t(plain ? 'cal.notePlain' : 'cal.noteCameras')}</p>}
    </div>
  )
}

/** Each animal's year: pick one for when it ruts, gives birth, casts and regrows its
 *  antlers and when the acorns fall, with what the cameras saw of it month by month. */
export default function Calendar() {
  const [year, setYear] = useState<Year | null>(() => {
    const kept = peek<Year>('/calendar')?.data
    return Array.isArray(kept?.species) ? kept : null
  })
  const [err, setErr] = useState('')
  const [params, setParams] = useSearchParams()
  const ctl = useRef<AbortController | null>(null)
  const card = useRef<HTMLDivElement>(null)

  function load() {
    ctl.current?.abort()
    const mine = (ctl.current = new AbortController())
    setErr('')
    getFresh<Year>('/calendar', { signal: mine.signal, save: true })
      .then((got) => {
        // An answer that is not a calendar (a proxy's page, an old server) is a failure, not a blank page.
        if (!Array.isArray(got.data?.species)) throw new Error(t('cal.couldntLoad'))
        setYear(got.data)
      })
      .catch((e) => { if (!mine.signal.aborted) setErr(e.message) })
  }
  useEffect(() => {
    load()
    return () => ctl.current?.abort()
  }, [])
  useRefetchOnReturn(load, 120_000)

  const wanted = params.get('animal')
  const sp = year?.species.find((s) => s.id === wanted) ?? year?.species[0]
  const choose = (id: string, show = false) => {
    setParams({ animal: id }, { replace: true })
    if (show) requestAnimationFrame(() => card.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }
  // What is on now, for the animals the cameras see; for every animal before any has.
  const seen = year?.species.filter((s) => s.visits > 0) ?? []
  const onNow = (seen.length ? seen : year?.species ?? [])
    .map((s) => ({ s, on: s.periods.filter((p) => p.now) }))
    .filter((x) => x.on.length > 0)

  return (
    <div className="calendar-page">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.calendar')}</h1>
          <p className="page-sub">{t('cal.intro')}</p>
        </div>
      </header>

      {err && (
        <div className="notice notice--danger cal-error" role="alert">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            <span className="notice-text">{year ? t('cal.couldntRefresh') : t('cal.couldntLoad')}</span>
            <div className="notice-actions"><button type="button" className="btn btn--secondary btn--small btn--inline" onClick={load}>{t('common.tryAgain')}</button></div>
          </div>
        </div>
      )}
      {!year && !err && <div className="skeleton skeleton--block cal-skel" aria-hidden="true" />}

      {year && sp && (
        <>
          <div className="chips cal-chips" role="radiogroup" aria-label={t('cal.pick')}>
            {year.species.map((s) => (
              <button key={s.id} type="button" className="chip" role="radio" aria-checked={s.id === sp.id} onClick={() => choose(s.id)}>
                {s.name}
              </button>
            ))}
          </div>

          <section ref={card} className="cal-section" aria-labelledby="cal-year-h">
            <h2 id="cal-year-h" className="sr-only">{sp.name}</h2>
            <SpeciesCard key={sp.id} sp={sp} today={year.today} />
          </section>

          {onNow.length > 0 && (
            <section className="cal-section" aria-labelledby="cal-now-h">
              <h2 id="cal-now-h" className="sect cal-sect">{t('cal.onNow')}</h2>
              <div className="group">
                {onNow.map(({ s, on }) => (
                  <button key={s.id} type="button" className="row cal-now-row" onClick={() => choose(s.id, true)}>
                    <span className="row-main">
                      <span className="row-label">{s.name}</span>
                      <span className="row-sub">{on.map((p) => t('cal.until', { kind: t(KIND[p.kind].label), date: dayOf(p.to) })).join(' · ')}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}
