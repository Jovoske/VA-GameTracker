import type { Icon } from '@phosphor-icons/react'
import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise'
import { ArrowsDownUpIcon } from '@phosphor-icons/react/dist/csr/ArrowsDownUp'
import { BatteryLowIcon } from '@phosphor-icons/react/dist/csr/BatteryLow'
import { BellIcon } from '@phosphor-icons/react/dist/csr/Bell'
import { BinocularsIcon } from '@phosphor-icons/react/dist/csr/Binoculars'
import { CameraSlashIcon } from '@phosphor-icons/react/dist/csr/CameraSlash'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { CloudSlashIcon } from '@phosphor-icons/react/dist/csr/CloudSlash'
import { HourglassIcon } from '@phosphor-icons/react/dist/csr/Hourglass'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { MinusCircleIcon } from '@phosphor-icons/react/dist/csr/MinusCircle'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { PlayCircleIcon } from '@phosphor-icons/react/dist/csr/PlayCircle'
import { PlusCircleIcon } from '@phosphor-icons/react/dist/csr/PlusCircle'
import { QuestionIcon } from '@phosphor-icons/react/dist/csr/Question'
import { SlidersHorizontalIcon } from '@phosphor-icons/react/dist/csr/SlidersHorizontal'
import { TrendDownIcon } from '@phosphor-icons/react/dist/csr/TrendDown'
import { TrendUpIcon } from '@phosphor-icons/react/dist/csr/TrendUp'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { WifiSlashIcon } from '@phosphor-icons/react/dist/csr/WifiSlash'
import { WindIcon } from '@phosphor-icons/react/dist/csr/Wind'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  type Failure,
  type Got,
  ageLabel,
  fromEarlierNight,
  getFresh,
  nightBefore,
  nightOf,
  noAnswer,
  noAnswerWords,
  peek,
  peekMe,
} from '../api'
import ActivityWeeks, { type Activity } from '../components/ActivityWeeks'
import PhotoFreshness, { type Freshness } from '../components/PhotoFreshness'
import HarvestPrompt from '../components/Harvest'
import LastVisits, { LastVisitsWait } from '../components/LastVisits'
import { MoreChip, inFront } from '../components/MoreChip'
import { useSitPrompts } from '../components/SitPrompts'
import { WindWeekLine, WindWeekStrip, judgedWind, useWindWeek } from '../components/WindWeek'
import { type Key, fmtNumber, fmtTime, minutesSince, t, tOr } from '../i18n'
import type { ReplayNight } from '../map/activity'
import { compass, isCall } from '../map/geometry'
import { nightParts } from '../night'
import { useRefetchOnReturn, useReveal, useRoomy } from '../hooks'
import './tonight.css'

type Overview = {
  totals: { sightings: number; empty: number; nights: number; cameras: number }
  by_hour: { hour: number; count: number }[]
  by_camera: { id?: string; name: string; sightings: number }[]
  by_species: { species: string; count: number }[]
  best_window: { start_hour: number; end_hour: number; share_pct: number }
}

// Visits: arrivals at the camera, so one sow loitering for forty frames counts once.
// `count` is what a plan saved before visits were counted still carries.
type ClassCount = { label: string; visits?: number; photos?: number; count?: number }
type Verdict = 'BEST_ODDS' | 'WORTH_A_LOOK' | 'QUIET' | 'NO_DATA'
type Changed = { kind: string; camera: string | null; text: string }
// One verdict for a stand, as the map, Stands and Sit mode give it, for the sit time
// (`at_local`: 45 min after sunset, or `now` once that has passed).
type Wind = { status: string; text: string; is_advice: boolean; at_local?: string; now?: boolean; stand?: string | null; stand_id?: string | null }
// Clock times on the estate's clock ("20:45"); the hours are what an older plan carries.
// None when the animals were never seen at an hour somebody can sit.
type Window = { start_hour: number; end_hour: number; start?: string; end?: string } | null
// How each verdict turned out: "When it said Best odds, animals came 7 of 9 nights."
type Calibration = { available: boolean; n_evaluated: number; statement?: string; lines?: string[]; beats_baseline?: boolean | null }
type Forecast = {
  verdict: Verdict
  reason?: string
  changed?: Changed
  wind?: Wind
  calibration?: Calibration
  recommended?: {
    camera: string
    camera_id?: string
    species: string
    species_id?: string
    runner_up: string | null
    probability: number
    best_window: Window
    expect?: string
    classes?: ClassCount[]
    // Of the last `lately_nights` nights, the ones that count (the camera sent photos
    // and they are checked); a plan kept from before that was sent counted the year here.
    nights_present: number
    active_nights: number
    reason: string
    caveat: string
  }
  conditions: {
    moon_phase: string
    moon_illum: number | null
    darkness_minutes: number | null
    wind_dir_deg: number | null
    wind_speed_kmh: number | null
    /** The moment itself, and as the estate's clock says it. */
    sunset?: string | null
    sunset_local?: string | null
    // When Open-Meteo made the forecast, and whether it is an old copy (no answer since).
    forecast_fetched_at?: string | null
    forecast_stale?: boolean
  }
  factors?: { text: string; impact: string }[]
  where?: {
    camera: string
    camera_id?: string
    // The animal its nights are counted for (a newer server sends it).
    species?: string
    species_id?: string
    verdict: Verdict
    visits?: number
    photos?: number
    probability: number
    nights_present: number
    active_nights: number
    best_window: Window
    classes: ClassCount[]
  }[]
  alternates: {
    camera: string
    camera_id?: string
    species: string
    verdict: Verdict
    nights_present: number
    active_nights: number
  }[]
  // `ranked`: still in the plan on what it saw before it stopped; false once it has
  // sent nothing for over a week.
  alerts?: { camera: string; camera_id?: string; status: string; detail: string; ranked?: boolean }[]
  exposure?: { excluded_nights: number; note: string }
  // How many nights the ranking counts ("of the last 14 nights"). Not on a plan kept
  // from before it was sent: that one's counts are over the year.
  lately_nights?: number
  // What each place is usually like over the year, beside tonight's ranking.
  overall?: { camera: string; camera_id?: string; species: string; species_id?: string; nights_present: number; active_nights: number }[]
  // The last weeks against each other (forecasting/weeks.py). Not on a plan kept from
  // before it was sent, and null when no camera sent photos in those weeks.
  activity?: Activity | null
  nights_of_data: number
  freshness?: Freshness | null
}

type Alert = { type: string; severity: string; title: string; text: string; camera?: string }
type SpeciesOpt = { id: string; common_name: string; huntable: boolean; detections: number }

const hh = (n: number) => String(n).padStart(2, '0') + ':00'
const hours = (w: Window) => w ? t('tonight.hours', { from: w.start ?? hh(w.start_hour), to: w.end ?? hh(w.end_hour) }) : t('tonight.notSeenSit')
/** Which stand and when the wind line is for: "Puente, for 20:41" or "Puente, now".
 *  Only a call has a time: "isn't on the map yet" is not a verdict for 20:41. */
const windFor = (w: Wind) => [w.stand, isCall(w.status) && (w.now ? t('wind.now') : w.at_local && t('wind.forTime', { time: w.at_local }))].filter(Boolean).join(', ')
const estateTime = (iso: string) => fmtTime(iso, { timeZone: 'Europe/Madrid' })
/** How far off sunset is: "in 3 h 12 min"; then "42 min ago", for as long as somebody
 *  still reckons the light by it. */
const sunsetNote = (iso: string) => {
  const min = Math.ceil((Date.parse(iso) - Date.now()) / 60_000)
  if (!(min > 0)) return min > -120 ? ageLabel(iso) : undefined
  const h = Math.floor(min / 60)
  return t('tonight.sunsetIn', { time: [h > 0 && t('time.h', { n: h }), min % 60 > 0 && t('time.min', { n: min % 60 })].filter(Boolean).join(' ') })
}
const visitsOf = (cl: ClassCount) => cl.visits ?? cl.count ?? 0
/** What a camera saw lately, every night accounted for: "Seen on 6 of the last 14
 *  nights (3 nights missing)". `counted` is the nights of them the camera can vouch for;
 *  the rest it sent no photos on, or they are not checked yet. A plan kept from before
 *  the ranking counted the last nights says its year. */
const seenWords = (f: Forecast, n: number, counted: number) => {
  if (!f.lately_nights) return t('tonight.seenOf', { n, count: counted })
  const skipped = f.lately_nights - counted
  const seen = t('tonight.seenLately', { n, count: f.lately_nights })
  return skipped > 0 ? `${seen} (${t('tonight.notCounted', { count: skipped })})` : seen
}

// A verdict is its word and its icon; the tone (the one accent, amber, or none) is a
// third channel, never the only one.
type Tone = 'ok' | 'warn' | 'plain'
const VERDICTS: Record<Verdict, { label: Key; Ico: Icon; tone: Tone }> = {
  BEST_ODDS: { label: 'verdict.best', Ico: CheckCircleIcon, tone: 'ok' },
  WORTH_A_LOOK: { label: 'verdict.look', Ico: BinocularsIcon, tone: 'warn' },
  QUIET: { label: 'verdict.quiet', Ico: MinusCircleIcon, tone: 'plain' },
  NO_DATA: { label: 'verdict.noData', Ico: QuestionIcon, tone: 'plain' },
}
const verdictOf = (v: string) => VERDICTS[v as Verdict] ?? VERDICTS.NO_DATA
const badgeTone = (tone: Tone) => (tone === 'plain' ? '' : ` badge--${tone}`)
const iconTone = (tone: Tone) => (tone === 'plain' ? 'row-icon' : `row-icon row-icon--${tone}`)

// A reason counts for the place ("+++"), against it ("--"), or is only worth knowing ("•").
const factorOf = (impact: string): { Ico: Icon; tone: Tone; label: Key } =>
  impact.startsWith('+') ? { Ico: PlusCircleIcon, tone: 'ok', label: 'tonight.for' }
    : impact === '•' ? { Ico: InfoIcon, tone: 'plain', label: 'tonight.neutral' }
      : { Ico: MinusCircleIcon, tone: 'warn', label: 'tonight.against' }

// What changed since last night, by kind (backend forecasting/changes.py).
const CHANGED_ICON: Record<string, Icon> = {
  camera_down: CameraSlashIcon,
  return: TrendUpIcon,
  gone_quiet: TrendDownIcon,
  silence: TrendDownIcon,
  shift: ArrowsDownUpIcon,
  checking: HourglassIcon,
}
// The feed under the plan (backend forecasting/alerts.py): an animal seen, a flat
// battery, a camera gone quiet.
const ALERT_ICON: Record<string, Icon> = { sighting: PawPrintIcon, camera: BatteryLowIcon, quiet: TrendDownIcon }
const alertTone = (severity: string): Tone => (severity === 'high' ? 'ok' : severity === 'warn' ? 'warn' : 'plain')

const PICK_KEY = 'gs_species_filter'
// A plan left on screen through the evening asks again this often, and its age
// label moves on every minute (audit I-24).
const REFRESH_EVERY_MS = 15 * 60_000
// "The numbers" don't change by the minute and cost the server the most (G-19).
const OVERVIEW_EVERY_MS = 10 * 60_000

const planPath = (sel: string[]) => `/forecast/tonight${sel.length ? `?species=${encodeURIComponent(sel.join(','))}` : ''}`

function readPick(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PICK_KEY) || '[]')
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}
function savePick(sel: string[]) {
  try { localStorage.setItem(PICK_KEY, JSON.stringify(sel)) } catch { /* private mode */ }
}
const huntable = (all: SpeciesOpt[]) => all.filter((s) => s.huntable && s.detections > 0)
const samePick = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))

/** On a phone, with more animals than this the rest wait behind "2 more", "Edit list"
 *  with them: two rows of chips, so where to sit stays high on the first screen. */
const TOP_ANIMALS = 4

// The week's wind asks again this often while Tonight stays open.
const WEEK_EVERY_MS = 15 * 60_000

/** The stand the wind line is for, through the week: "Right wind for Charca: tonight
 *  19–21 h, Thu, Sat", with the hours behind a fold (feature 22). Its room is kept
 *  while it loads, so nothing under it moves when it comes. */
function TonightWeek({ standId }: { standId: string }) {
  const wk = useWindWeek(`/forecast/wind-week?stand=${encodeURIComponent(standId)}`)
  const reload = wk.reload
  useEffect(() => {
    const tick = window.setInterval(() => { if (document.visibilityState === 'visible') reload() }, WEEK_EVERY_MS)
    return () => window.clearInterval(tick)
  }, [reload])
  useRefetchOnReturn(reload)
  const row = wk.week?.stands.find((x) => x.stand_id === standId)
  return (
    <li className="row-rule tn-week">
      <span className="tn-week-k">{t('tonight.thisWeek')}</span>
      {row ? <WindWeekLine stand={row} className="tn-week-line" /> : <span className="tn-week-wait" role="status">{wk.wait}</span>}
      {/* A copy kept with no signal says how old it is, as the plan above does; its
          line only offers tonight's hours not yet over (WindWeekLine). */}
      {row && wk.got?.stale && <span className="tn-week-age">{noAnswerWords(wk.got.why)} {t('tonight.checkedAgo', { ago: ageLabel(wk.got.at) })}</span>}
      <details className="fold tn-week-hours">
        <summary>{t('tonight.hourByHour')}</summary>
        {row && wk.week ? <WindWeekStrip week={wk.week} stand={row} /> : <p className="ww-note">{wk.wait}</p>}
      </details>
    </li>
  )
}

const LAST_NIGHT = '/map/replay/nights?limit=1'

/** Last night on the map, playing: offered through the day, while it is news. From 18:00
 *  the evening itself is what matters. Not when nothing came, nor with no signal: the
 *  map has no copy of a night to play. */
function PlayLastNight() {
  const now = Date.now()
  const byDay = nightParts(nightOf(now), now).kind === 'today'
  const last = nightBefore(nightOf(now))
  const [night, setNight] = useState<ReplayNight | null | undefined>(() => peek<ReplayNight[]>(LAST_NIGHT)?.data[0])
  useEffect(() => {
    if (!byDay) return
    const ctl = new AbortController()
    getFresh<ReplayNight[]>(LAST_NIGHT, { signal: ctl.signal })
      .then((got) => { if (!ctl.signal.aborted) setNight(got.stale ? null : got.data[0] ?? null) })
      .catch(() => { if (!ctl.signal.aborted) setNight(null) })
    return () => ctl.abort()
  }, [byDay, last])
  if (!byDay || night === null || (night && (night.night !== last || !night.visits))) return null
  // Its room is held while the answer is on its way, so nothing under it moves.
  const words = (label: ReactNode, sub: ReactNode) => <span className="row-main"><span className="row-label">{label}</span><span className="row-sub">{sub}</span></span>
  return (
    <div className="group tn-play">
      {night ? (
        <Link className="row" to="/map?view=replay&play=1">
          <span className="row-icon row-icon--ok"><PlayCircleIcon size={28} aria-hidden="true" /></span>
          {words(t('tonight.playNight'), t('tonight.playNightSub', { count: night.visits }))}
          <span className="row-chevron"><CaretRightIcon size={18} aria-hidden="true" /></span>
        </Link>
      ) : <div className="row tn-play-wait" aria-hidden="true">{words(<span className="skeleton" />, <span className="skeleton" />)}</div>}
    </div>
  )
}

/** A place in a list, opening the photos the row speaks of: this animal at this camera. */
function PlaceRow({ cameraId, speciesId, className, children }: { cameraId?: string; speciesId?: string; className?: string; children: ReactNode }) {
  const cls = `row${className ? ` ${className}` : ''}`
  if (!cameraId) return <div className={cls}>{children}</div>
  return (
    <Link className={cls} to={`/photos?${new URLSearchParams({ camera: cameraId, ...(speciesId ? { species: speciesId } : {}) })}`}>
      {children}
      <span className="row-chevron"><CaretRightIcon size={18} aria-hidden="true" /></span>
    </Link>
  )
}

/** The plan's shape while it is worked out, at the plan's own size: the place, the
 *  four figures, the last visits. Nothing moves when the answer takes its place. */
function PlanSkeleton() {
  return (
    <>
      <div className="card tn-hero tn-hero--wait" aria-hidden="true">
        <span className="skeleton tn-skel-badge" />
        <span className="skeleton tn-skel-place" />
        <span className="skeleton tn-skel-reason" />
        <span className="skeleton tn-skel-reason tn-skel-reason--more" />
        <span className="skeleton skeleton--block tn-skel-figures" />
        <LastVisitsWait />
      </div>
      <p className="sr-only" role="status">{t('tonight.working')}</p>
    </>
  )
}

export default function Tonight() {
  // Which animals the verdict is ranked for. Empty = every species left on in
  // Settings. Kept in localStorage because it is a standing preference.
  const [picked, setPicked] = useState<string[]>(readPick)
  const pickedRef = useRef(picked)
  pickedRef.current = picked
  // The pick the plan on screen answers. The chips can be ahead of it while a new
  // question is out; only an answer moves this, and only this is saved, so a tap
  // that never got an answer (no signal, the hunter left) can't strand the next
  // launch on a pick with no saved plan (audit A-15).
  const confirmed = useRef(picked)

  // The saved plan is painted first, with its real age, and the network replaces
  // it when it answers. On one bar of signal that is the plan in a second instead
  // of a spinner for minutes (audit A-05, D-03).
  const [plan, setPlan] = useState<Got<Forecast> | null>(() => peek<Forecast>(planPath(picked)))
  const [d, setD] = useState<Overview | null>(() => peek<Overview>('/analytics/overview')?.data ?? null)
  const [alerts, setAlerts] = useState<Alert[]>(() => peek<Alert[]>('/alerts')?.data ?? [])
  const [species, setSpecies] = useState<SpeciesOpt[]>(() => huntable(peek<SpeciesOpt[]>('/species')?.data ?? []))
  // Whether the chips are known yet (a saved list, or an answer). Until then their
  // row is held open, so the plan under it doesn't drop when they come.
  const [speciesKnown, setSpeciesKnown] = useState(() => !!peek<SpeciesOpt[]>('/species'))
  const [allAnimals, setAllAnimals] = useState(false)
  // Worked out when the list comes and when it folds, not at each tap: an animal let go
  // of keeps its place, so a second tap on the same spot is still that animal.
  const roomy = useRoomy()
  const front = useMemo(() => inFront(species, pickedRef.current, roomy ? Infinity : TOP_ANIMALS), [species, allAnimals, roomy])
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [checking, setChecking] = useState(true)
  // True while a species chip has changed the question but the answer has not
  // caught up yet.
  const [settling, setSettling] = useState(false)
  const [, setTick] = useState(0)
  const sit = useSitPrompts('tonight')

  const planRef = useRef(plan)
  planRef.current = plan
  const planCtl = useRef<AbortController | null>(null)
  const restCtl = useRef<AbortController | null>(null)
  const lastLoad = useRef(0)

  /** Ask for the plan. A newer question cancels the one before it. A question
   *  the chips asked that can't be answered goes back to the plan on screen. */
  function loadPlan(sel: string[]) {
    planCtl.current?.abort()
    const ctl = new AbortController()
    planCtl.current = ctl
    setChecking(true)
    getFresh<Forecast>(planPath(sel), { signal: ctl.signal, save: true })
      .then((got) => {
        if (ctl.signal.aborted) return
        setPlan(got)
        keepPick(sel)
        setErr('')
      })
      .catch((e: Failure) => {
        if (ctl.signal.aborted) return
        if (!samePick(sel, confirmed.current)) {
          setPicked(confirmed.current)
          const why = noAnswer(e)
          setNotice(`${why ? noAnswerWords(why) : t('tonight.couldntSwitch', { why: e.message })} ${t('tonight.stillShowing')}`)
          if (planRef.current) return
        }
        setErr(e.message)
      })
      .finally(() => {
        if (planCtl.current !== ctl) return
        setChecking(false)
        setSettling(false)
      })
  }

  /** Everything around the plan. None of it depends on the chips (G-19). */
  function loadRest() {
    restCtl.current?.abort()
    const ctl = new AbortController()
    restCtl.current = ctl
    const opts = { signal: ctl.signal }
    const had = peek<Overview>('/analytics/overview')
    if (!had || Date.now() - Date.parse(had.at) > OVERVIEW_EVERY_MS) {
      getFresh<Overview>('/analytics/overview', opts).then((got) => setD(got.data)).catch(() => {})
    }
    // Last night's alerts are not tonight's: an old copy is dropped, not shown.
    getFresh<Alert[]>('/alerts', opts)
      .then((got) => setAlerts(got.stale && fromEarlierNight(got.at) ? [] : got.data))
      .catch(() => {})
    // Refetched with the plan, so a species switched on in Settings shows up here
    // on the way back without a reload. Saved, so the chips are there with no signal.
    getFresh<SpeciesOpt[]>('/species', { ...opts, save: true })
      .then((got) => {
        const offered = huntable(got.data)
        setSpecies(offered)
        setSpeciesKnown(true)
        if (got.stale) return
        // A saved pick of an animal no longer offered (turned off or hidden in
        // Settings) filtered the plan invisibly, with no chip lit (A-16, I-07).
        // Drop it; with nothing left that is "Anything".
        const ids = new Set(offered.map((s) => s.id))
        const kept = pickedRef.current.filter((id) => ids.has(id))
        if (kept.length === pickedRef.current.length) return
        // The old pick is no question to go back to, so this one stands at once.
        setPicked(kept)
        keepPick(kept)
        const hit = peek<Forecast>(planPath(kept))
        if (hit) setPlan(hit)
        loadPlan(kept)
      })
      // No list and no answer: the row closes rather than wait for ever.
      .catch(() => { if (!ctl.signal.aborted) setSpeciesKnown(true) })
  }

  function load() {
    lastLoad.current = Date.now()
    loadPlan(pickedRef.current)
    loadRest()
  }
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    loadRef.current()
    const tick = window.setInterval(() => {
      setTick((n) => n + 1)
      if (document.visibilityState === 'visible' && Date.now() - lastLoad.current > REFRESH_EVERY_MS) loadRef.current()
    }, 60_000)
    // Leaving the page drops what it was still asking for: on a thin link the next
    // tab should not queue behind this one (K-08).
    return () => {
      window.clearInterval(tick)
      planCtl.current?.abort()
      restCtl.current?.abort()
    }
  }, [])
  useRefetchOnReturn(() => load())

  /** The plan on screen now answers `sel`: that is the pick to keep. */
  function keepPick(sel: string[]) {
    confirmed.current = sel
    savePick(sel)
  }

  /** A chip changes the question. The answer saved for it, if any, shows at once;
   *  with nothing saved and no signal, the chips go back and the plan stays (A-15). */
  function switchTo(next: string[]) {
    setPicked(next)
    setNotice('')
    const hit = peek<Forecast>(planPath(next))
    if (hit) {
      setPlan(hit)
      keepPick(next)
    }
    setSettling(!hit)
    loadPlan(next)
  }
  function toggleSpecies(id: string) {
    switchTo(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id])
  }
  function pickAll() {
    switchTo([])
  }

  const f = plan?.data ?? null
  const verdictIn = useReveal(!!f)
  const grown = useReveal(!!d)

  /* Which animals the ground is ranked for. Chips list only species left on in Settings
     that the cameras have actually recorded. They wrap, and the least seen of a long
     list wait behind "2 more": nothing to scroll sideways for.
     Also on the "could not load" screen: the plan saved for another pick
     ("Anything") is one tap away. */
  const folds = front.length < species.length
  const chips = species.length > 0 ? (
    <div className="tn-after" role="group" aria-label={t('tonight.after')}>
      <div className="chips tn-chips">
        <button className="chip tn-chip" aria-pressed={picked.length === 0} onClick={pickAll}>
          {t('tonight.anything')}
        </button>
        {(allAnimals ? species : front).map((s) => (
          <button
            key={s.id}
            className="chip tn-chip"
            aria-pressed={picked.includes(s.id)}
            onClick={() => toggleSpecies(s.id)}
            title={t('alertsSet.sightings', { count: s.detections })}
          >
            {s.common_name}
          </button>
        ))}
        {folds && <MoreChip count={species.length - front.length} open={allAnimals} onToggle={() => setAllAnimals((v) => !v)} />}
        {(!folds || allAnimals) && (
          <Link to="/settings#advice" className="chip-quiet tn-chip-edit">
            <SlidersHorizontalIcon size={18} aria-hidden="true" />{t('tonight.editList')}
          </Link>
        )}
      </div>
    </div>
  ) : !speciesKnown && (
    <div className="tn-after" aria-hidden="true">
      <div className="chips tn-chips-wait">
        {[0, 1, 2, 3, 4, 5].map((i) => <span key={i} className="skeleton" />)}
      </div>
    </div>
  )
  const noticeLine = notice && (
    <div className="notice" role="status">
      <WifiSlashIcon size={20} aria-hidden="true" />
      <div className="notice-body">
        <span>{notice}</span>
        <div className="notice-actions"><button className="btn btn--secondary btn--small btn--inline" onClick={() => setNotice('')}>{t('common.ok')}</button></div>
      </div>
    </div>
  )

  // One shape in every state below (loading, failed, loaded), so the plan arriving
  // doesn't start a half-answered question or an open harvest form over.
  // The page's head, then a sit that is on right now ("Back to sit" after the phone
  // closed the app mid-sit; with no plan saved and no signal the way back into the
  // seat must still be there), then the answer: where to sit and the figures, above
  // the fold. The questions about a past night ("What happened last night?") and the
  // morning's "log what you shot" (the harvest book) come straight after the plan's
  // main card, or after the failure or the skeleton, before Why and the rest.
  const shell = (o: { sub?: ReactNode; actions?: ReactNode; pre?: ReactNode; main: ReactNode; rest?: ReactNode; after?: ReactNode; plan?: boolean }) => (
    <div className="tonight">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.tonight')}</h1>
          {o.sub}
        </div>
        {o.actions && <div className="page-head-actions">{o.actions}</div>}
      </header>
      {sit.live}
      {o.pre}
      <section className={o.plan ? `tn-verdict${settling ? ' settling' : ''}` : 'tn-plan'} aria-labelledby={o.plan ? 'tn-verdict-h' : undefined}>
        {o.main}
        <div className="tn-asks">
          {sit.asks}
          <HarvestPrompt />
        </div>
        {o.rest}
      </section>
      {o.after}
    </div>
  )

  if (!f && err) return shell({
    main: (
      <div className="empty tn-failed" role="alert">
        <CloudSlashIcon size={40} aria-hidden="true" />
        <h2 className="empty-title">{t('tonight.couldntLoadTitle')}</h2>
        <p className="empty-text">{err}</p>
        <button className="btn btn--inline" onClick={() => load()}>{t('common.tryAgain')}</button>
      </div>
    ),
    after: <>{noticeLine}{chips}</>,
  })
  if (!f) return shell({ sub: <span className="skeleton skeleton--text tn-skel-sub" aria-hidden="true" />, pre: chips, main: <PlanSkeleton /> })

  const c = f.conditions
  const r = f.recommended
  const v = verdictOf(f.verdict)
  const maxH = Math.max(...(d?.by_hour ?? []).map((x) => x.count), 1)
  const maxCam = Math.max(...(d?.by_camera ?? []).map((x) => x.sightings), 1)
  const maxSp = Math.max(...(d?.by_species ?? []).map((x) => x.count), 1)
  // The marked band is the headline's Best hours, so the chart can't name other ones
  // (audit A-26). Without a recommendation there is no band.
  const bw = r?.best_window
  const inWindow = (hr: number) => !!bw && (
    bw.start_hour <= bw.end_hour ? hr >= bw.start_hour && hr < bw.end_hour : hr >= bw.start_hour || hr < bw.end_hour)
  // Made before this morning's 06:00: that was an earlier night's plan.
  const old = fromEarlierNight(plan!.at)
  const oldWords = nightOf(plan!.at) === nightOf(Date.now() - 86_400_000) ? t('tonight.madeLastNight') : t('tonight.madeEarlier')
  // A camera the Changed line is already about isn't said again further down as
  // "quiet" (audit G-23). The server uses one rule for both, so "Nothing changed"
  // never has a quiet camera beside it; a plan kept from earlier (no signal) could,
  // and then the line wins.
  const nothingChanged = f.changed?.kind === 'none' && !!f.changed.text
  const shownAlerts = alerts.filter((a) => !(a.type === 'quiet' && (nothingChanged || (a.camera && a.camera === f.changed?.camera))))
  const sightings = shownAlerts.filter((a) => a.type === 'sighting')
  const others = shownAlerts.filter((a) => a.type !== 'sighting')

  // The wind at the sit. Wrong, or not judged at all, is a thing to know and goes
  // under the answer as a message; right (or too light to call) is a row under Wind.
  const wind = f.wind?.text ? f.wind : null
  const windJudged = !!wind && judgedWind(wind.status)
  const windWrong = wind?.status === 'scent_carries'
  const windWord = wind && windJudged ? tOr(`sitWind.${wind.status}`, '') : ''
  const windWhen = wind ? windFor(wind) : ''
  const oldForecast = c.forecast_stale && c.forecast_fetched_at ? t('week.oldForecast', { time: estateTime(c.forecast_fetched_at) }) : ''
  const windAsRow = !!wind && windJudged && !windWrong
  const windAsNotice = !!wind && !windAsRow

  // The figures under the place: when, the sunset the hours follow, the wind, the moon.
  // Best hours follow sunset; the sunset they follow is said beside them.
  const dark = c.darkness_minutes != null ? Math.round(c.darkness_minutes / 60) : null
  const figures: { key: string; label: string; value: string; note?: string; warn?: boolean; long?: boolean }[] = []
  if (r) figures.push({ key: 'hours', label: t('tonight.bestHours'), value: hours(r.best_window), long: !r.best_window })
  if (c.sunset_local) figures.push({ key: 'sunset', label: t('tonight.sunsetLabel'), value: c.sunset_local, note: c.sunset && !old ? sunsetNote(c.sunset) : undefined })
  if (c.wind_dir_deg != null) {
    figures.push({ key: 'wind', label: t('weather.wind'), value: t('tonight.windFigure', { from: compass(c.wind_dir_deg), kmh: Math.round(c.wind_speed_kmh ?? 0) }), note: windWord || undefined, warn: windWrong })
  } else if (r && wind) {
    figures.push({ key: 'wind', label: t('weather.wind'), value: t('tonight.noForecast'), long: true })
  }
  if (c.moon_illum != null) {
    figures.push({ key: 'moon', label: t('weather.moon'), value: t('tonight.moonLit', { pct: fmtNumber(c.moon_illum, { maximumFractionDigits: 0 }) }), note: dark != null ? t('tonight.dark', { h: dark }) : undefined })
  } else if (dark != null) {
    figures.push({ key: 'dark', label: t('weather.moon'), value: t('tonight.dark', { h: dark }), long: true })
  }

  const changed = f.changed?.text ? f.changed : null
  const ChangedIcon = changed ? CHANGED_ICON[changed.kind] ?? InfoIcon : InfoIcon
  // A first run: no camera has sent a night of photos yet, so there is nothing to rank.
  const firstRun = !r && f.verdict === 'NO_DATA' && f.nights_of_data === 0

  return shell({
    /* How old the plan on screen really is, always in the same place. A saved copy
       says why it is on screen ("No signal."), and one from an earlier night says so. */
    sub: (
      <p className="page-sub tn-fresh" data-stale={old || plan!.stale} data-old={old || undefined} role={plan!.stale ? 'status' : undefined}>
        {plan!.stale ? <WifiSlashIcon size={16} aria-hidden="true" /> : old && <WarningIcon size={16} aria-hidden="true" />}
        {plan!.stale && <span>{noAnswerWords(plan!.why)} </span>}
        <span>{old ? t('tonight.planFromOld', { ago: ageLabel(plan!.at), night: oldWords }) : t('tonight.planFrom', { ago: ageLabel(plan!.at) })}</span>
        {checking && !plan!.stale && minutesSince(plan!.at) >= 2 && <span> {t('tonight.checkingNewer')}</span>}
      </p>
    ),
    actions: plan!.stale && (checking
      ? <span className="tn-busy" role="status" aria-label={t('common.checking')}><span className="spinner" aria-hidden="true" /></span>
      : <button className="icon-btn" aria-label={t('common.tryAgain')} onClick={() => load()}><ArrowClockwiseIcon size={22} aria-hidden="true" /></button>),
    pre: (
      <>
        {err && (
          <div className="notice notice--warn" role="alert">
            <WarningIcon size={20} aria-hidden="true" />
            <div className="notice-body">
              <span>{t('tonight.couldntRefresh', { why: err })}</span>
              <div className="notice-actions"><button className="btn btn--secondary btn--small btn--inline" onClick={() => load()}>{t('common.tryAgain')}</button></div>
            </div>
          </div>
        )}
        {noticeLine}
        {chips}
        <PhotoFreshness freshness={f.freshness} />
      </>
    ),
    plan: true,
    /* ── The answer: where, what the odds are, when ── */
    main: (
      <>
        <div className="card tn-hero hero-enter" data-in={verdictIn}>
          <div className="tn-hero-top">
            {/* An earlier night's plan is not about tonight. */}
            {r && !old && <span className="tn-eyebrow">{t('tonight.bestSpot')}</span>}
            <h2 id="tn-verdict-h" className={`badge badge--plain tn-verdict-label${badgeTone(v.tone)}`}>
              <v.Ico size={18} aria-hidden="true" />{t(v.label)}
            </h2>
          </div>
          {r && <p className="tn-place">{r.camera}</p>}
          {(r?.reason ?? f.reason) && <p className="tn-reason">{r ? r.reason : f.reason}</p>}
          {figures.length > 0 && (
            <div className="stat-grid tn-figures">
              {figures.map((x) => (
                <div key={x.key} className="stat">
                  <div className="stat-label">{x.label}</div>
                  <div className={`stat-value${x.long ? ' tn-figure-long' : ''}`}>{x.value}</div>
                  {x.note && <div className={`stat-note${x.warn ? ' tn-figure-warn' : ''}`}>{x.note}</div>}
                </div>
              ))}
            </div>
          )}
          {r?.camera_id && <LastVisits cameraId={r.camera_id} speciesId={r.species_id} asked={checking ? null : plan!.at} />}
          {firstRun && <Link className="btn btn--secondary tn-first" to="/cameras">{t('nav.cameras')}</Link>}
        </div>

        {/* ── Things to know, under the answer ── */}
        {(windAsNotice || (changed && changed.kind !== 'none')) && (
          <div className="tn-notices">
            {windAsNotice && (
              <div className={`notice${windWrong ? ' notice--warn' : ''}`}>
                <WindIcon size={20} aria-hidden="true" />
                <div className="notice-body">
                  {windWord && <strong className="notice-title">{windWord}</strong>}
                  <span>{wind!.text}</span>
                  {windWhen && <span className="tn-when">{windWhen}</span>}
                  {oldForecast && <span className="tn-when">{oldForecast}</span>}
                  {wind!.status === 'off_map' && r?.camera_id && peekMe()?.role === 'admin' && (
                    <div className="notice-actions"><Link className="btn btn--secondary btn--small btn--inline" to={`/map?camera=${r.camera_id}`}>{t('tonight.moveIt')}</Link></div>
                  )}
                </div>
              </div>
            )}
            {changed && changed.kind !== 'none' && (
              <div className={`notice${changed.kind === 'camera_down' ? ' notice--warn' : ''}`}>
                <ChangedIcon size={20} aria-hidden="true" />
                <div className="notice-body">{changed.text}</div>
              </div>
            )}
          </div>
        )}
        {changed?.kind === 'none' && <p className="group-note tn-same">{changed.text}</p>}
        <PlayLastNight />
      </>
    ),
    rest: (
      <>
        {(windAsRow || wind?.stand_id) && (
          <>
            <h3 className="sect tn-sect">{t('weather.wind')}</h3>
            <ul className="group">
              {windAsRow && (
                <li className="row">
                  <span className={iconTone(wind!.status === 'clean' ? 'ok' : 'plain')}><WindIcon size={24} aria-hidden="true" /></span>
                  <span className="row-main">
                    <span className="row-label">{windWord}</span>
                    <span className="row-sub">{wind!.text}</span>
                    {windWhen && <span className="row-sub tn-when">{windWhen}</span>}
                    {oldForecast && <span className="row-sub tn-when">{oldForecast}</span>}
                  </span>
                </li>
              )}
              {wind?.stand_id && <TonightWeek standId={wind.stand_id} />}
            </ul>
          </>
        )}

        {r && f.factors && f.factors.length > 0 && (
          <>
            <h3 className="sect tn-sect">{t('tonight.why', { place: r.camera })}</h3>
            <ul className="group">
              {f.factors.map((fac, i) => {
                const k = factorOf(fac.impact)
                return (
                  <li key={i} className="row">
                    <span className={iconTone(k.tone)}><k.Ico size={24} aria-hidden="true" /></span>
                    <span className="row-main">
                      <span className="row-label"><span className="sr-only">{t(k.label)}: </span>{fac.text}</span>
                    </span>
                  </li>
                )
              })}
            </ul>
          </>
        )}

        {r?.classes && r.classes.length > 0 && (
          <>
            <h3 className="sect tn-sect">{t('tonight.seenHere', { place: r.camera, nights: f.lately_nights ?? 14 })}</h3>
            <ul className="group">
              {r.classes.map((cl) => (
                <li key={cl.label} className="row">
                  <span className="row-main"><span className="row-label">{cl.label}</span></span>
                  <span className="row-value">{t('common.visits', { count: visitsOf(cl) })}</span>
                </li>
              ))}
            </ul>
          </>
        )}

        {f.alternates.length > 0 && (
          <>
            <h3 className="sect tn-sect">{t('tonight.otherPlaces')}</h3>
            <ul className="group tn-places">
              {f.alternates.map((a) => {
                const av = verdictOf(a.verdict)
                return (
                  <li key={a.camera_id ?? a.camera}>
                    <PlaceRow cameraId={a.camera_id} speciesId={f.where?.find((w) => w.camera_id === a.camera_id)?.species_id}>
                      <span className="row-main">
                        <span className="tn-where-top">
                          <span className="row-label">{a.camera}</span>
                          <span className={`badge${badgeTone(av.tone)}`}>{t(av.label)}</span>
                        </span>
                        <span className="row-sub">{`${a.species} · ${seenWords(f, a.nights_present, a.active_nights)}`}</span>
                      </span>
                    </PlaceRow>
                  </li>
                )
              })}
            </ul>
          </>
        )}
        {f.exposure?.note && <p className="group-note tn-foot">{f.exposure.note}</p>}
      </>
    ),
    after: (
      <>
        {/* What came these two days, then the rest of the feed: a flat battery, a camera
            gone quiet. */}
        {([['tn-seen-h', 'tonight.seenDays', sightings], ['tn-known-h', 'tonight.neutral', others]] as const).map(([id, title, list]) => list.length > 0 && (
          <section key={id} className="tn-section" aria-labelledby={id}>
            <h2 id={id} className="sect tn-sect">{t(title)}</h2>
            <ul className="group">
              {list.map((a, i) => {
                const AlertIcon = ALERT_ICON[a.type] ?? BellIcon
                return (
                  <li key={i} className="row">
                    <span className={iconTone(alertTone(a.severity))}><AlertIcon size={24} aria-hidden="true" /></span>
                    <span className="row-main">
                      <span className="row-label">{a.title}</span>
                      <span className="row-sub">{a.text}</span>
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}

        {/* Where this week stands against the weeks before it, for the animals picked. */}
        {f.activity && f.activity.weeks.length > 0 && (
          <section className={`tn-section${settling ? ' settling' : ''}`} aria-labelledby="tn-weeks-h">
            <h2 id="tn-weeks-h" className="sect tn-sect">{t('weeks.title')}</h2>
            <ActivityWeeks activity={f.activity} />
          </section>
        )}

        {/* Cameras that are not sending. Their silence is a hardware fact, not an
            empty wood, so it is reported rather than folded into the ranking. */}
        {f.alerts && f.alerts.length > 0 && (
          <section className="tn-section" aria-labelledby="tn-cams-h">
            <h2 id="tn-cams-h" className="sect tn-sect">{t('tonight.notSending')}</h2>
            <div className="group">
              {f.alerts.map((a) => (
                <div key={a.camera_id ?? a.camera} className="row">
                  <span className="row-icon row-icon--warn"><CameraSlashIcon size={24} aria-hidden="true" /></span>
                  <span className="row-main">
                    <span className="row-label">{a.camera}</span>
                    <span className="row-sub">{a.detail}</span>
                  </span>
                </div>
              ))}
              <Link className="row" to="/cameras">
                <span className="row-main"><span className="row-label">{t('nav.cameras')}</span></span>
                <span className="row-chevron"><CaretRightIcon size={18} aria-hidden="true" /></span>
              </Link>
            </div>
            {f.alerts.some((a) => a.ranked !== false) && (
              <p className="group-note">
                {f.alerts.every((a) => a.ranked !== false) ? t('tonight.rankedAll') : t('tonight.rankedSome')}
              </p>
            )}
          </section>
        )}

        {/* What each place is usually like. The plan above is the last nights only, so a
            spot that was busy all summer and is empty now is here, not in the answer. */}
        {f.overall && f.overall.length > 0 && (
          <section className={`tn-section${settling ? ' settling' : ''}`} aria-labelledby="tn-overall-h">
            <h2 id="tn-overall-h" className="sect tn-sect">{t('tonight.overall')}</h2>
            <ul className="group tn-places">
              {f.overall.map((o) => (
                <li key={o.camera_id ?? o.camera}>
                  <PlaceRow cameraId={o.camera_id} speciesId={o.species_id}>
                    <span className="row-main">
                      <span className="row-label">{o.camera}</span>
                      <span className="row-sub">{`${o.species} · ${t('tonight.seenOf', { n: o.nights_present, count: o.active_nights })}`}</span>
                    </span>
                  </PlaceRow>
                </li>
              ))}
            </ul>
            <p className="group-note">{t('tonight.overallNote', { nights: f.lately_nights ?? 14 })}</p>
          </section>
        )}

        {/* ── The detail, folded away, each fold named for what is in it ── */}
        <div className="tn-folds">
          {f.where && f.where.length > 0 && (
            <details className={`fold tn-details${settling ? ' settling' : ''}`}>
              <summary>{t('tonight.everyCamera')}</summary>
              <ul className="group tn-places">
                {f.where.map((w) => {
                  const wv = verdictOf(w.verdict)
                  const visits = w.classes.reduce((n, cl) => n + visitsOf(cl), 0)
                  const kinds = w.classes.length === 1 ? w.classes[0].label : w.classes.map((cl) => `${cl.label} ${fmtNumber(visitsOf(cl))}`).join(', ')
                  return (
                    <li key={w.camera_id ?? w.camera}>
                      <PlaceRow cameraId={w.camera_id} speciesId={w.species_id} className="tn-where">
                        <span className="row-main">
                          <span className="tn-where-top">
                            <span className="row-label">{w.camera}</span>
                            <span className={`badge${badgeTone(wv.tone)}`}>{t(wv.label)}</span>
                          </span>
                          <span className="row-sub">{[w.species, seenWords(f, w.nights_present, w.active_nights)].filter(Boolean).join(' · ')}</span>
                          <span className="row-sub">{w.best_window ? `${t('tonight.bestHours')} ${hours(w.best_window)}` : hours(w.best_window)}</span>
                          {visits > 0 && <span className="row-sub">{t('common.visits', { count: fmtNumber(visits) })}: {kinds}</span>}
                        </span>
                      </PlaceRow>
                    </li>
                  )
                })}
              </ul>
              <p className="group-note">{t('tonight.visitIs')}</p>
            </details>
          )}

          {f.calibration?.statement && (
            <details className="fold tn-details">
              <summary>{t('tonight.howOften')}</summary>
              {f.calibration.lines && f.calibration.lines.length > 0
                ? <ul className="group tn-record">{f.calibration.lines.map((line) => <li key={line} className="row">{line}</li>)}</ul>
                : <p className="card group-pad tn-record-one">{f.calibration.statement}</p>}
            </details>
          )}

          {d && (
            <details className="fold tn-details">
              <summary>{t('tonight.charts')}</summary>
            <section>
              <h2 className="sect tn-sect">{t('tonight.byHour')}</h2>
              <div className="card group-pad">
                <div className="tn-bars-y" data-grown={grown}>
                  {d.by_hour.map((x) => (
                    <div key={x.hour} title={`${hh(x.hour)}: ${x.count}`}>
                      <div className={`bar-y${inWindow(x.hour) ? ' tn-bar--best' : ''}`} style={{ height: `${(x.count / maxH) * 100}%`, minHeight: x.count ? 2 : 0 }} />
                    </div>
                  ))}
                </div>
                <div className="tn-bars-x" aria-hidden="true">
                  {d.by_hour.map((x) => (
                    <div key={x.hour}>{x.hour % 6 === 0 ? String(x.hour).padStart(2, '0') : ''}</div>
                  ))}
                </div>
                {bw && <p className="tn-legend"><span className="tn-swatch" aria-hidden="true" />{t('tonight.bestBand')}</p>}
              </div>
            </section>

            <section>
              <h2 className="sect tn-sect">{t('tonight.byCamera')}</h2>
              <ul className="card group-pad tn-hbars" data-grown={grown}>
                {d.by_camera.map((cam) => (
                  <li key={cam.id ?? cam.name} className="tn-hrow">
                    <span className="tn-hrow-name">{cam.name}</span>
                    <span className="tn-hrow-track"><span className="bar-x" style={{ width: `${(cam.sightings / maxCam) * 100}%` }} /></span>
                    <span className="tn-hrow-n">{fmtNumber(cam.sightings)}</span>
                  </li>
                ))}
              </ul>
            </section>

            {d.by_species.length > 0 && (
              <section>
                <h2 className="sect tn-sect">{t('insights.who')}</h2>
                <ul className="card group-pad tn-hbars" data-grown={grown}>
                  {d.by_species.slice(0, 8).map((s) => (
                    <li key={s.species} className="tn-hrow">
                      <span className="tn-hrow-name">{s.species}</span>
                      <span className="tn-hrow-track"><span className="bar-x" style={{ width: `${(s.count / maxSp) * 100}%` }} /></span>
                      <span className="tn-hrow-n">{fmtNumber(s.count)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <p className="group-note tn-totals">
              {t('tonight.totals', { animals: fmtNumber(d.totals.sightings), empty: fmtNumber(d.totals.empty), nights: fmtNumber(d.totals.nights) })}
            </p>
            </details>
          )}
        </div>
      </>
    ),
  })
}
