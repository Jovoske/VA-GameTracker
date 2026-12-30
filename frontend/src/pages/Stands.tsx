import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { CloudSlashIcon } from '@phosphor-icons/react/dist/csr/CloudSlash'
import { LadderIcon } from '@phosphor-icons/react/dist/csr/Ladder'
import { MapPinIcon } from '@phosphor-icons/react/dist/csr/MapPin'
import { MinusCircleIcon } from '@phosphor-icons/react/dist/csr/MinusCircle'
import { SpiralIcon } from '@phosphor-icons/react/dist/csr/Spiral'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { WindIcon } from '@phosphor-icons/react/dist/csr/Wind'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  type Failure,
  type Got,
  type Me,
  ageLabel,
  api,
  fromEarlierNight,
  getFresh,
  nightOf,
  noAnswer,
  noAnswerWords,
  peek,
  peekMe,
  whoAmI,
} from '../api'
import HarvestPrompt from '../components/Harvest'
import SitPrompts from '../components/SitPrompts'
import { WindWeekLine, WindWeekStrip, judgedWind, useWindWeek, weekSaysWhy } from '../components/WindWeek'
import { useRefetchOnReturn } from '../hooks'
import { type Key, cap, fmtList, fmtTime, minutesSince, t, tOr } from '../i18n'
import { isCall, windFor, type WindReport } from '../map/geometry'
import { flushSits, isOn, onSitSync, saveSit, withPending } from '../sits'
import './stands.css'

type Stand = { id: string; name: string; lat: number | null; lon: number | null; claimed_tonight: boolean; claimed_by: string | null }
// `wind_at`: the moment the verdict saved at the reservation was for.
type Sit = { id: string; stand_id: string; night: string; user_id: string | null; outcome: string; started_at: string | null; ended_at: string | null; wind_status?: string | null; wind_text: string | null; claimed_at?: string | null; wind_at?: string | null }
const OUTCOMES: [string, Key][] = [['nothing', 'outcome.nothing'], ['seen', 'outcome.seen'], ['shootable_no_shot', 'outcome.shootable_no_shot'], ['shot', 'outcome.shot']]
// The verdict in three words, to scan down the list ("Wind is right"), as Sit mode
// says it. The forecast's own sentence sits behind "Wind hour by hour".
const windVerdict = (status: string) => tOr(`sitWind.${status}`, '') || null

// The estate's clock, whatever the phone's is set to.
const estateClock = (iso: string) => fmtTime(iso, { timeZone: 'Europe/Madrid' })
// When a wind line is for: tonight's sit (45 min after sunset), or now once dark.
// Only a call has a time: "Not on the map yet" is not a verdict for 20:39.
const windWhen = (w: WindReport) => cap(windFor(w))

/** The verdict as a shape, so right and wrong never rest on colour alone: a tick, a
 *  warning, a dash for too light to call, a spiral where it swirls, the wind itself when
 *  there is no verdict. */
function WindMark({ status }: { status?: string | null }) {
  const Icon = status === 'clean' ? CheckCircleIcon : status === 'scent_carries' ? WarningIcon : status === 'too_light' ? MinusCircleIcon : status === 'swirls' ? SpiralIcon : WindIcon
  return <Icon size={20} aria-hidden="true" className="stand-wind-mark" data-wind={status && judgedWind(status) ? status : undefined} />
}

// A write that never answers must not leave every button on "Reserving…".
const WRITE_TIMEOUT_MS = 20_000
// Start sit waits this long for the server, then opens Sit mode anyway: the start is
// saved on the phone and goes with the next signal, and the seat works without it.
const START_WAIT_MS = 4000

export default function Stands() {
  const nav = useNavigate()
  const [params] = useSearchParams()
  // The last good list paints first, from this session or saved on the phone, and
  // the network replaces it. With no signal at the stand the page still opens on
  // the stands and your reservation, with its age (audit A-18, I-10).
  const [standsGot, setStandsGot] = useState<Got<Stand[]> | null>(() => peek<Stand[]>('/stands'))
  const [sitsGot, setSitsGot] = useState<Got<Sit[]> | null>(() => peek<Sit[]>('/sits'))
  // Tonight's wind at each stand and its week, in one call: the verdict at the sit
  // (as the map and Sit mode give it) and "Right wind for Charca: tonight 19–21 h,
  // Thu, Sat", with the hours behind the fold (feature 22).
  const wk = useWindWeek('/forecast/wind-week')
  // Who you are, as the phone last knew it, so your own stand reads "Yours
  // tonight" at once; /auth/me confirms it when it answers.
  const [me, setMe] = useState<Me | null>(peekMe)
  // True until this load's stands and sits have both answered (or given up).
  const [checking, setChecking] = useState(true)
  const [err, setErr] = useState('')
  // The stand whose button failed: its message is said on that stand, where the
  // thumb is, not at the top of a list scrolled out of sight.
  const [errAt, setErrAt] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const saving = useRef(false)
  const [filter, setFilter] = useState('all')
  const focused = useRef(false)
  const loaded = useRef(false)
  const ctl = useRef<AbortController | null>(null)
  // A stand just reserved moves to the top of the list: the page goes with it.
  const follow = useRef<string | null>(null)
  // Re-render when a report waiting on the phone goes out, so "Saved on this phone" clears.
  const [, setSynced] = useState(0)

  function load() {
    ctl.current?.abort()
    const c = new AbortController()
    ctl.current = c
    const opts = { signal: c.signal, save: true }
    setErr('')
    setErrAt(null)
    setChecking(true)
    // Each on its own: who you are, the wind or the reservations failing must not
    // take the list of stands down with them. The wind asks for itself on opening.
    if (loaded.current) wk.reload()
    loaded.current = true
    whoAmI().then(setMe).catch(() => {})
    const sitsDone = getFresh<Sit[]>('/sits', opts).then(setSitsGot).catch(() => {})
    const standsDone = getFresh<Stand[]>('/stands', opts)
      .then(setStandsGot)
      .catch((e: Failure) => { if (!c.signal.aborted) setErr(t('stands.couldntLoad', { why: e.message })) })
    Promise.all([sitsDone, standsDone]).then(() => { if (ctl.current === c) setChecking(false) })
  }
  useEffect(() => {
    load()
    // Reports saved on the phone go at the same time, not before: a queue waiting on
    // a thin link must not hold the list back (A-05). One sender for the whole app
    // (sits.ts), so this joins a send already under way instead of racing it.
    const off = onSitSync((r) => {
      setSynced((n) => n + 1)
      if (r.sent && !saving.current) getFresh<Sit[]>('/sits', { save: true }).then(setSitsGot).catch(() => {})
    })
    flushSits().then((r) => {
      // Counted by reports: a START or END SIT that went on its own is not a report.
      if (r.reports) setNotice(t('stands.reportsWent', { count: r.reports }))
      else if (r.sent) setNotice(t('stands.sitUpdated'))
    })
    return () => {
      off()
      ctl.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useRefetchOnReturn(() => { if (!saving.current) load() })

  // A saved copy from an earlier night knows the stands but not tonight's
  // reservations: those are dropped rather than shown as tonight's, whether the
  // copy is on screen because there is no signal or because the network hasn't
  // answered yet (the page paints its saved copy first).
  const tonightKey = nightOf(Date.now())
  const standsOld = !!standsGot && fromEarlierNight(standsGot.at)
  const stands = standsGot && standsGot.data.map((s) => (standsOld ? { ...s, claimed_tonight: false, claimed_by: null } : s))
  // /sits lists tonight's by default, and a sit still on from the night before (a
  // dawn sit after 06:00, A-20); each says its night, so a saved copy from an earlier
  // night drops out here. Each is shown as this phone knows it: with a report or
  // END SIT still waiting for signal.
  const sits = (sitsGot?.data ?? [])
    .map(withPending)
    .filter((s) => s.outcome !== 'cancelled' && (!s.night || s.night === tonightKey || isOn(s)))
  const reservationsUnknown = standsOld
  const staleGot = [standsGot, sitsGot].find((g) => g?.stale)
  // The copy on screen while the network is asked: how old it is, as Tonight says.
  const waitingOn = !staleGot && checking && standsGot && minutesSince(standsGot.at) >= 2 ? standsGot : null

  useEffect(() => {
    if (!stands || focused.current || !params.get('stand')) return
    document.getElementById(`stand-${params.get('stand')}`)?.scrollIntoView({ block: 'center' }); focused.current = true
  }, [stands, params])
  async function run(id: string, action: () => Promise<unknown>, message: string, next?: string, bring = false) {
    if (saving.current) return
    saving.current = true; setBusy(id); setErr(''); setErrAt(null); setNotice('')
    try {
      const said = await action(); setNotice(typeof said === 'string' ? said : message)
      if (next) nav(next); else { if (bring) follow.current = id; load() }
    }
    catch (e) {
      setErr(noAnswer(e) === 'timeout' ? t('stands.maybeSaved') : t('common.notSaved', { why: (e as Error).message }))
      setErrAt(id)
    }
    finally { saving.current = false; setBusy(null) }
  }
  // Sit mode works with no signal: the start goes onto the phone and out with the
  // signal. Only a refusal (cancelled, not yours) keeps the hunter here.
  async function start(sitId: string) {
    const sent = saveSit(sitId, { start: true })
    const slow = await Promise.race([sent.then(() => false), new Promise<boolean>((done) => window.setTimeout(() => done(true), START_WAIT_MS))])
    if (slow) sent.catch(() => {})
  }
  // "What happened?" is the hunter saying so on purpose: it may lower what Sit mode
  // saved (a correction), and it waits on the phone with no signal.
  async function report(sitId: string, outcome: string) {
    const how = await saveSit(sitId, { outcome, correct: true })
    return how === 'queued' ? t('stands.reportQueued') : undefined
  }
  const sitsAt = (id: string) => sits.filter(s => s.stand_id === id)
  // Your own sit first, the one on now before tonight's: a dawn sit still on and
  // tonight's reservation can share a stand.
  const sitFor = (id: string) => {
    const here = sitsAt(id), own = here.filter(s => !!me && s.user_id === me.id)
    return own.find(s => isOn(s)) ?? own[0] ?? here.find(s => s.night === tonightKey) ?? here[0]
  }
  const owned = (s: Stand) => !!me && (sitFor(s.id)?.user_id === me.id || s.claimed_by === me.id)
  // Tonight is the coming evening. A dawn sit from before 06:00, still on, doesn't
  // hold it: the stand can be reserved for the evening.
  const occupied = (s: Stand) => s.claimed_tonight || sitsAt(s.id).some(x => x.night === tonightKey)
  const yoursTonight = (s: Stand) => !!me && (s.claimed_by === me.id || sitsAt(s.id).some(x => x.night === tonightKey && x.user_id === me.id))
  // Somebody else is in it right now, from a dawn sit.
  const otherIn = (s: Stand) => !!me && sitsAt(s.id).some(x => x.night !== tonightKey && isOn(x) && x.user_id !== me.id)
  // Your own stand first: it is the one this page is opened for once it is reserved.
  const shown = (stands?.filter(s => filter === 'all' || (filter === 'mine' ? owned(s) : !occupied(s))) ?? [])
    .map((s, i) => ({ s, i, mine: owned(s) }))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || a.i - b.i)
    .map((x) => x.s)
  const free = stands?.filter(s => !occupied(s)) ?? []
  const yours = stands?.filter(owned) ?? []
  const reservedByYou = stands?.filter(yoursTonight) ?? []
  // The badge beside a stand's name: the words, and whether it is good news (green)
  // or wants something from you (amber). Somebody else's is plain grey.
  const stateOf = (sit: Sit | undefined, mine: boolean, taken: boolean): { label: string; tone: '' | 'ok' | 'warn' } => {
    // An earlier night's copy can't say who has what tonight; "Free tonight" would be a guess.
    if (!mine && reservationsUnknown) return { label: t('stands.notKnown'), tone: '' }
    // Until the phone knows who you are, a reserved stand may well be yours.
    if (!mine && taken && !me) return { label: t('stands.reserved'), tone: '' }
    if (!mine) return taken ? { label: t('stands.taken'), tone: '' } : { label: t('stands.free'), tone: 'ok' }
    const reported = !!sit && sit.outcome !== 'unreported'
    if (sit && isOn(sit)) return { label: t('sitAsk.onLabel'), tone: 'ok' }
    if (sit?.ended_at && !reported) return { label: t('stands.sitOver'), tone: 'warn' }
    return reported
      ? { label: t('stands.reported', { what: tOr(`outcome.said.${sit!.outcome}`, t('stands.notReported').toLocaleLowerCase()) }), tone: '' }
      : { label: t('stands.yours'), tone: 'ok' }
  }
  const canReserve = me?.role !== 'viewer'

  // The list in the order on screen: when a stand just reserved has moved up it, the
  // page follows it there.
  const order = shown.map((s) => s.id).join()
  useEffect(() => {
    const id = follow.current
    if (!id || !stands?.some((s) => s.id === id && owned(s))) return
    follow.current = null
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    document.getElementById(`stand-${id}`)?.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order])

  const known = !!stands && stands.length > 0 && !reservationsUnknown
  const failed = !!err && <div className="notice notice--danger" role="alert">
    <WarningCircleIcon size={20} aria-hidden="true" />
    <div className="notice-body">
      <span className="notice-text">{err}</span>
      <div className="notice-actions"><button className="btn btn--secondary btn--small btn--inline" onClick={load} disabled={!!busy}>{t('common.tryAgain')}</button></div>
    </div>
  </div>
  // On the stand it is about, when that stand is on screen; at the top otherwise.
  const failedOnStand = !!errAt && shown.some((s) => s.id === errAt)

  return <div className="stands-page">
    <header className="page-head">
      <div className="page-head-text">
        <h1 className="page-title">{t('nav.stands')}</h1>
        {known
          ? <p className="page-sub stand-tonight">
            {free.length === 0 ? t('stands.allTaken') : free.length === stands.length ? t('stands.allFree') : t('stands.someFree', { n: free.length, count: stands.length })}
            {reservedByYou.length > 0 && ` ${t('stands.youHave', { names: fmtList(reservedByYou.map(s => s.name)) })}`}
          </p>
          : <p className="page-sub">{t('stands.intro')}</p>}
      </div>
    </header>
    {staleGot && <div className="notice notice--warn stand-fresh" role="status">
      <CloudSlashIcon size={20} aria-hidden="true" />
      <div className="notice-body">
        <span className="notice-text">{noAnswerWords(staleGot.why)} {t('stands.from', { ago: ageLabel(staleGot.at) })} {reservationsUnknown ? t('stands.whenSignal') : t('stands.mayHaveChanged')}</span>
        <div className="notice-actions"><button className="btn btn--secondary btn--small btn--inline" onClick={load} disabled={!!busy}>{t('common.tryAgain')}</button></div>
      </div>
    </div>}
    {waitingOn && <div className="notice stand-fresh stand-fresh--checking" role="status">
      <span className="spinner" aria-hidden="true" />
      <div className="notice-body"><span className="notice-text">{t('stands.from', { ago: ageLabel(waitingOn.at) })} {t('common.checking')}{reservationsUnknown && ` ${t('stands.notKnownYet')}`}</span></div>
    </div>}
    {!failedOnStand && failed}
    {notice && <div className="notice notice--ok" role="status">
      <CheckCircleIcon size={20} aria-hidden="true" />
      <div className="notice-body">{notice}</div>
    </div>}
    <SitPrompts page="stands" />
    <HarvestPrompt />
    {!stands && !err && <div className="stand-list" role="status" aria-busy="true">
      <span className="sr-only">{t('stands.loading')}</span>
      {[0, 1, 2].map((i) => <div key={i} className="skeleton skeleton--block stand-skeleton" />)}
    </div>}
    {known && <div className="segmented stands-filter" role="group" aria-label={t('stands.filter')}>
      {[['all', t('stands.all', { n: stands.length })], ['available', t('stands.freeN', { n: free.length })], ['mine', t('stands.yoursN', { n: yours.length })]].map(([value, label]) =>
        <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
    </div>}
    {stands?.length === 0 && <div className="empty">
      <LadderIcon size={40} aria-hidden="true" />
      <h2 className="empty-title">{t('stands.noneYet')}</h2>
      <p className="empty-text">{t('stands.noneHint')}</p>
      <Link className="btn btn--inline" to="/map">{me?.role === 'admin' ? t('stands.addOnMap') : t('stands.openMap')}</Link>
    </div>}
    {stands && stands.length > 0 && shown.length === 0 && <div className="empty stands-none"><p className="empty-text">{filter === 'mine' ? t('stands.noneYours') : t('stands.noneFree')}</p></div>}
    {shown.length > 0 && <div className="stand-list">
      {shown.map(s => {
        const sit = sitFor(s.id), mine = owned(s), taken = occupied(s)
        // In the stand now: "Back to sit" until END SIT, whatever was reported (A-06).
        const on = !!sit && isOn(sit), fresh = !!sit && !sit.started_at && sit.outcome === 'unreported'
        // Ended with nothing said: ask, instead of hiding the question behind a fold.
        const ask = !!sit?.ended_at && sit.outcome === 'unreported'
        const week = wk.week?.stands.find((x) => x.stand_id === s.id)
        const wind = week?.tonight as WindReport | undefined
        // A stand that can't be judged, or a week with no forecast, says why once, in the
        // week's line: "Not on the map yet." over "Loma isn't on the map yet, so…" said it twice.
        const verdict = wind && week && !(weekSaysWhy(week) && !judgedWind(wind.status)) ? windVerdict(wind.status) : null
        // No forecast for the week at all: the line on the card says so once, and the
        // fold, which would only say it again (the week, tonight, when you reserved), is
        // not offered.
        const noForecast = !!week && week.status === 'ok' && !week.evenings.some((e) => e.hours.some((h) => h.wind_dir_deg != null))
        // What the wind was when you reserved, only when it isn't what tonight says now.
        const reservedSaid = mine && sit?.wind_text && sit.wind_text !== wind?.text && !(noForecast && !isCall(sit.wind_status)) ? sit.wind_text : ''
        const windFold = !noForecast || !!reservedSaid
        // A copy kept with no signal says how old it is.
        const windAge = wk.got?.stale ? t('stands.windFrom', { ago: ageLabel(wk.got.at) }) : ''
        const windFor_ = verdict ? [windWhen(wind!), windAge].filter(Boolean).join(', ') : ''
        // In your dawn sit, Back to sit comes first; reserving the evening is the lesser thing.
        const later = mine && on
        const state = stateOf(sit, mine, taken)
        const placed = s.lat != null && s.lon != null
        // Reserve is every free stand's button, so it is the quiet one: the filled
        // green is kept for the stand that is yours (Start sit, Back to sit).
        const reserve = !taken && !reservationsUnknown && canReserve && <button className="btn btn--secondary btn--main" disabled={!!busy}
          onClick={() => run(s.id, () => api('/sits', { method: 'POST', body: JSON.stringify({ stand_id: s.id }), timeoutMs: WRITE_TIMEOUT_MS }), t('stands.isYours', { name: s.name }), undefined, true)}>
          {busy === s.id ? t('stands.reserving') : later ? t('stands.reserveTonight') : t('stands.reserve')}
        </button>
        return <article key={s.id} id={`stand-${s.id}`} className="card stand-entry" aria-labelledby={`stand-name-${s.id}`} data-mine={mine || undefined} data-selected={params.get('stand') === s.id || undefined}>
          <div className="stand-head">
            <h2 className="stand-name" id={`stand-name-${s.id}`}>{s.name}</h2>
            <span className={`badge stand-state${state.tone ? ` badge--${state.tone}` : ''}`}>{state.label}</span>
          </div>
          {/* Held open from the first paint, so the wind arriving doesn't move Reserve
              under a thumb (audit I-08). */}
          <div className="stand-wind-slot">
            <div className="stand-wind-row">
              <WindMark status={verdict ? wind!.status : null} />
              <div className="stand-wind-words">
                {week ? <>
                  {verdict && <p className="stand-wind-line"><span>{verdict}</span>{windFor_ && <span className="stand-wind-for">{windFor_}</span>}</p>}
                  <WindWeekLine stand={week} />
                </> : <p className="stand-wind-wait">{wk.wait}</p>}
              </div>
            </div>
          </div>
          {otherIn(s) && <p className="stand-now">{t('stands.otherIn')}</p>}
          {!later && reserve}
          {mine && sit && (on || fresh) && <div className="stand-actions">
            <button className="btn btn--main" disabled={!!busy} onClick={() => run(s.id, () => (on ? Promise.resolve() : start(sit.id)), '', `/sit/${sit.id}`)}>{busy === s.id ? t('common.saving') : on ? t('sitAsk.back') : t('stands.startSit')}</button>
            {fresh && <button className="btn btn--secondary btn--main btn--inline" disabled={!!busy} onClick={() => run(s.id, () => api(`/sits/${sit.id}`, { method: 'PATCH', body: JSON.stringify({ outcome: 'cancelled', at: new Date().toISOString() }), timeoutMs: WRITE_TIMEOUT_MS }), t('stands.cancelled'))}>{t('common.cancel')}</button>}
          </div>}
          {mine && sit?.unsent && <p className="stand-unsent"><CloudSlashIcon size={16} aria-hidden="true" />{t('stands.unsent')}</p>}
          {later && reserve}
          {errAt === s.id && failed}
          <div className="stand-more">
            {mine && sit && <details className="fold fold--quiet stand-outcome" open={ask || undefined}>
              <summary>{t('stands.whatHappened')}</summary>
              <div className="choices stand-fold-body">
                {OUTCOMES.map(([value, label]) => <button key={value} type="button" className="choice" aria-pressed={sit.outcome === value} disabled={!!busy} onClick={() => run(s.id, () => report(sit.id, value), t('stands.reportSaved'))}>{t(label)}</button>)}
              </div>
            </details>}
            {windFold && <details className="fold fold--quiet stand-wind">
              <summary>{t('stands.windHours')}</summary>
              <div className="stand-fold-body">
                {!noForecast && (wk.week && week ? <WindWeekStrip week={wk.week} stand={week} /> : <p className="ww-note">{wk.wait}</p>)}
                {!noForecast && wind?.text && <p className="stand-said">{wind.text}</p>}
                {reservedSaid && sit && <p className="stand-said">
                  <span className="stand-said-when">{sit.claimed_at ? t('stands.whenReservedAt', { time: estateClock(sit.claimed_at) }) : t('stands.whenReserved')}{sit.wind_at && isCall(sit.wind_status) ? `, ${t('wind.forTime', { time: estateClock(sit.wind_at) })}` : ''}</span>
                  {reservedSaid}
                </p>}
              </div>
            </details>}
            {/* On the card itself, as it always was: not something to find inside "Wind hours".
                Only an admin can place a stand; for anyone else the map has nothing to show. */}
            {(placed || me?.role === 'admin') && <Link className="link stand-map-link" to={`/map?stand=${s.id}`}>
              <MapPinIcon size={18} aria-hidden="true" />{placed ? t('stands.seeOnMap') : t('stands.placeOnMap')}
            </Link>}
          </div>
        </article>
      })}
    </div>}
    {!!stands?.length && <p className="group-note">{t('stands.footnote')}</p>}
  </div>
}
