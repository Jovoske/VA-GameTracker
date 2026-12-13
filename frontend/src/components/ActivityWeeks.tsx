import { useState } from 'react'
import { useReveal } from '../hooks'
import { type Key, fmtDate, fmtList, fmtNumber, t } from '../i18n'
import './activity-weeks.css'

/** One week of the chart (backend forecasting/weeks.py). `level` is the visits its
 *  cameras had over what the same cameras usually have on that many nights: 1 is a
 *  usual week. None when the week can't be compared, and `why` says which way. */
type Week = {
  from: string
  to: string
  visits: number
  nights: number
  cameras: number
  compared: number
  level: number | null
  why: string | null
}
export type Activity = {
  week_nights: number
  weeks: Week[]
  // Of the `of` other weeks that can be compared, how many were quieter and how many busier.
  this: { why: string | null; pct?: number; tone?: 'same' | 'more' | 'fewer'; quieter?: number; busier?: number; of?: number }
  too_new: string[]
}

const WHY: Record<string, Key> = {
  no_photos: 'weeks.why.no_photos',
  new: 'weeks.why.new',
  few_nights: 'weeks.why.few_nights',
  few_visits: 'weeks.why.few_visits',
}
const whyWords = (why: string | null) => t(WHY[why ?? ''] ?? 'weeks.why.few_nights')
const day = (iso: string) => fmtDate(`${iso}T12:00:00`, { day: 'numeric', month: 'short' })
const range = (w: Week) => t('tonight.fromTo', { from: day(w.from), to: day(w.to) })
const pctOf = (level: number) => Math.round((level - 1) * 100)
/** "+32%", "−12%", "0%": the figure over a bar and in the table. */
const signed = (level: number) => fmtNumber(pctOf(level) / 100, { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 })
/** The same in words: "32% more visits than usual". Within 10% is "about as many". */
const against = (level: number) => {
  const pct = pctOf(level)
  if (Math.abs(pct) < 10) return t('lately.usual')
  return t(pct > 0 ? 'weeks.more' : 'weeks.fewer', { pct: fmtNumber(Math.abs(pct)) })
}
const verdict = (w: Week) => (w.level == null ? whyWords(w.why) : against(w.level))
/** "3 visits", "No visits". */
const visitsOf = (w: Week) => (w.visits ? t('common.visits', { count: fmtNumber(w.visits) }) : t('weeks.none'))

/** Where the last seven nights stand against the weeks before them. Each camera is
 *  compared with itself, and only on nights it was sending photos, so a camera added
 *  last month or one that ran out of credits does not bend the picture. With too
 *  little to compare in every week, the same bars show the visits themselves.
 *  `picked`: the plan is narrowed to the animals chosen at the top, and so is this,
 *  to the cameras that have seen them. */
export default function ActivityWeeks({ activity, picked }: { activity: Activity; picked: boolean }) {
  const weeks = activity.weeks
  const last = weeks.length - 1
  const [sel, setSel] = useState(last)
  const grown = useReveal()
  const at = Math.min(sel, last)
  const now = weeks[last]
  const chosen = weeks[at]
  const th = activity.this

  // No week can be compared with usual (a rare animal: three ibex in eight weeks):
  // the bars are then the visits themselves. With photos from one week only there is
  // nothing to set beside it, and the words say why.
  const compared = weeks.some((w) => w.level != null)
  const plain = !compared && weeks.filter((w) => w.nights > 0).length >= 2
  const drawn = compared || plain
  // Against usual, the scale always holds "usual" and half as much again, so a usual
  // week is never a wall of full-height bars.
  const top = plain ? Math.max(1, ...weeks.map((w) => w.visits)) : Math.max(1.5, ...weeks.map((w) => w.level ?? 0))
  const usualAt = (1 / top) * 100
  /** How tall a week's bar is, 0 to 100, or null for a week with no bar. */
  const height = (w: Week) => (plain ? (w.nights > 0 ? (w.visits / top) * 100 : null) : w.level == null ? null : (w.level / top) * 100)
  const figure = (w: Week) => (plain ? fmtNumber(w.visits) : signed(w.level ?? 1))
  const said = (w: Week) => (plain ? (w.nights > 0 ? visitsOf(w) : whyWords('no_photos')) : verdict(w))

  const headline = plain ? said(now)
    : th.why != null || th.pct == null ? whyWords(th.why)
      : th.tone === 'same' ? t('lately.usual')
        : t(th.tone === 'more' ? 'weeks.more' : 'weeks.fewer', { pct: fmtNumber(Math.abs(th.pct)) })
  // Where it stands among the weeks that can be compared; with one or none, nothing.
  // Without a usual: in how many of the weeks before the animals came at all.
  const before = weeks.slice(0, last).filter((w) => w.nights > 0)
  const rank = plain
    ? before.length > 0 ? t('weeks.seenIn', { n: before.filter((w) => w.visits > 0).length, count: before.length }) : ''
    : th.why == null && th.of != null && th.quieter != null && th.of >= 2
      ? th.quieter === th.of ? t('weeks.busiest', { count: th.of })
        : th.busier === th.of ? t('weeks.quietest', { count: th.of })
          : t('weeks.busierThan', { n: th.quieter, count: th.of })
      : ''

  return (
    <div className="card group-pad aw">
      <p className="aw-kicker">{t('lately.title', { count: activity.week_nights })}</p>
      <p className="aw-headline">{headline}</p>
      {rank && <p className="aw-rank">{rank}</p>}

      {drawn && <div className={`aw-chart${plain ? ' aw-chart--plain' : ''}`}>
        {/* The one line the bars are read against, named beside it. */}
        {!plain && <div className="aw-axis" aria-hidden="true">
          <span style={{ flexBasis: `${100 - usualAt}%` }} />
          <span className="aw-usual">{t('weeks.usual')}</span>
        </div>}
        <div className="aw-plot" data-grown={grown}>
          {!plain && <span className="aw-line" style={{ bottom: `${usualAt}%` }} aria-hidden="true" />}
          {weeks.map((w, i) => {
            const h = height(w)
            const label = `${range(w)}: ${said(w)}`
            return (
              <button
                key={w.from}
                type="button"
                className={`aw-col${i === last ? ' aw-col--now' : ''}`}
                aria-pressed={i === at}
                aria-label={label}
                title={label}
                onClick={() => setSel(i)}
              >
                {h == null
                  ? <span className="aw-none" aria-hidden="true">–</span>
                  : <span className="bar-y aw-bar" style={{ height: `${h}%` }} />}
              </button>
            )
          })}
          {/* One figure, over this week's bar, and one over the week tapped. Beside the
              columns, not inside them: on a narrow phone it is wider than its bar. */}
          {weeks.map((w, i) => height(w) != null && (i === last || i === at) && (
            <span
              key={w.from}
              className={`aw-value${i === at ? ' aw-value--sel' : ''}`}
              style={{ left: `${((i + 0.5) / weeks.length) * 100}%`, bottom: `${height(w)}%` }}
              aria-hidden="true"
            >
              {figure(w)}
            </span>
          ))}
        </div>
        {!plain && <span />}
        <div className="aw-x" aria-hidden="true">
          {weeks.map((w, i) => <span key={w.from}>{(last - i) % 2 === 0 ? day(w.from) : ''}</span>)}
        </div>
      </div>}

      {/* The week tapped (this one, until another is): what it is made of. */}
      <p className="aw-detail" role="status">
        <strong>{range(chosen)}</strong>
        {chosen !== now && (plain ? chosen.nights === 0 && <span>{said(chosen)}</span> : <span>{verdict(chosen)}</span>)}
        <span>
          {t('common.visits', { count: fmtNumber(chosen.visits) })}
          {chosen.cameras > 0 && ` · ${t('weeks.counted', { count: chosen.nights, cameras: t('animals.cameras', { count: chosen.cameras }) })}`}
        </span>
      </p>

      {drawn && <details className="fold aw-fold">
        <summary>{t('weeks.table')}</summary>
        <table className="aw-table">
          <thead>
            <tr>
              <th scope="col">{t('weeks.col.week')}</th>
              <th scope="col">{t('weeks.col.visits')}</th>
              <th scope="col">{t('nav.cameras')}</th>
              <th scope="col">{t('weeks.col.nights')}</th>
              {!plain && <th scope="col">{t('weeks.col.usual')}</th>}
            </tr>
          </thead>
          <tbody>
            {[...weeks].reverse().map((w) => (
              <tr key={w.from} className={w === now ? 'is-now' : undefined}>
                <th scope="row">{day(w.from)}</th>
                <td>{fmtNumber(w.visits)}</td>
                <td>{fmtNumber(w.cameras)}</td>
                <td>{fmtNumber(w.nights)}</td>
                {!plain && <td title={w.level == null ? whyWords(w.why) : undefined}>{w.level == null ? '–' : signed(w.level)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </details>}

      <p className="aw-note">{t(plain ? 'weeks.plain' : 'weeks.note')}</p>
      {!plain && activity.too_new.length > 0 && (
        <p className="aw-note">{t('weeks.tooNew', { count: activity.too_new.length, names: fmtList(activity.too_new) })}</p>
      )}
      {picked && <p className="aw-note">{t('weeks.picked')}</p>}
    </div>
  )
}
