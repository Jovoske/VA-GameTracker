import { BellIcon } from '@phosphor-icons/react/dist/csr/Bell'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ageLabel, api } from '../api'
import {
  type DeviceState,
  applePush,
  askPermission,
  checkThisDevice,
  permission,
  pushSupport,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '../push'
import { type Key, cap, t } from '../i18n'
import CameraAlertRow from './CameraAlerts'
import SettingsSection, { say } from './SettingsSection'
import SwitchRow from './SwitchRow'

type SpeciesPref = { id: string; common_name: string; selected: boolean; detections: number }
type CameraPref = { id: string; name: string; alerts: boolean }
type Settings = {
  enabled: boolean
  configured: boolean
  species: SpeciesPref[]
  cameras: CameraPref[]
  quiet_start: string | null
  quiet_end: string | null
  plan_push: boolean
  public_key: string
  subscriptions: number
}
/** What PUT /notifications/settings takes, and answers with what it saved. */
type Changes = { species_ids?: string[]; quiet?: boolean; quiet_start?: string; quiet_end?: string; plan_push?: boolean }
type Saved = { enabled: boolean; species_ids: string[]; quiet_start: string | null; quiet_end: string | null; plan_push: boolean }
type NotifRow = {
  id: string
  kind: string
  title: string
  body: string
  url: string | null
  push_status: string | null
  created_at: string
  read_at: string | null
  /** Quiet updates folded into this alert (its title and body are the latest one's). */
  updates?: number
  updated_at?: string | null
}
type Feed = { unread: number; items: NotifRow[] }
type Device = 'checking' | DeviceState
type Failure = Error & { offline?: boolean; timeout?: boolean }

// Taps this close together go to the server as one save.
const SAVE_AFTER_MS = 500
const QUIET_DEFAULT = { start: '23:00', end: '07:00' }

/** What happened to an alert, in the Recent list. Nothing for one that got through. */
const DELIVERY: Record<string, { text: Key; warn?: boolean; why: Key }> = {
  updated: { text: 'alertsSet.d.updated', why: 'alertsSet.d.updatedWhy' },
  held: { text: 'alertsSet.d.held', why: 'alertsSet.d.heldWhy' },
  in_summary: { text: 'alertsSet.d.inSummary', why: 'alertsSet.d.inSummaryWhy' },
  skipped: { text: 'alertsSet.d.notSent', why: 'alertsSet.d.skippedWhy' },
  withdrawn: { text: 'alertsSet.d.notSent', why: 'alertsSet.d.withdrawnWhy' },
  no_subscription: { text: 'alertsSet.d.noDevice', warn: true, why: 'alertsSet.d.noDeviceWhy' },
  failed: { text: 'alertsSet.d.failed', warn: true, why: 'alertsSet.d.failedWhy' },
}

/** The line over the camera switches, true to them: how many are on, and what muting does. */
function camerasHint(cameras: { alerts: boolean }[]): string {
  const on = cameras.filter((c) => c.alerts).length
  if (on === cameras.length) return t('alertsSet.allOn')
  if (on === 0) return t('alertsSet.allMuted')
  return t('alertsSet.someOn', { on, count: cameras.length })
}

/** Where the count goes while an animal stays: an iPhone buzzes for every push, so it
 *  only gets the buzz (the server leaves it out of the quiet updates). */
function rhythmHint(): string {
  return applePush() ? t('alertsSet.rhythmIphone') : t('alertsSet.rhythm')
}

function failWords(e: unknown): string {
  const x = e as Failure
  if (x.offline) return t('common.noSignalNotSaved')
  if (x.timeout) return t('common.noAnswerNotSaved')
  return t('common.notSaved', { why: x.message })
}

/**
 * Settings → Alerts on my phone.
 *
 * Two independent switches: the account-level "Alerts" (do I want these at all,
 * and about which animals) and this device's push subscription. Alerts are turned
 * on once; each phone or tablet is then added from that device. Alerts off
 * silences all of them.
 *
 * What the phone line says is what the app found when it checked both sides: this
 * browser's subscription and the server's copy of it (push.checkThisDevice). It used
 * to ask the browser only, and said "This phone gets alerts" to a phone the server
 * had dropped (audit D-04).
 *
 * The animal switches, quiet hours and the plan switch save together a moment after
 * the last tap, one save at a time: quick taps used to cross on the way and leave the
 * server with a different list from the screen (audit D-14, I-14). When a save is
 * back the screen says so; when one fails it shows what the server has and says so,
 * rather than putting back a copy from before the tap. With no signal the server
 * can't be asked either, so the switches go back to the last copy it confirmed (on
 * opening, or at the last save that went through): never a choice that wasn't saved.
 *
 * The plan comes through Alerts: turning it on with Alerts off turns Alerts on from
 * the same tap, as the Alerts switch does, and says so. It used to say "Saved." and
 * never come.
 */
export default function NotificationSettings() {
  const [s, setS] = useState<Settings | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [device, setDevice] = useState<Device>('checking')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [feed, setFeed] = useState<Feed | null>(null)
  const support = pushSupport()

  // The save in the making: what changed since the last one went, whether one is on
  // its way, and the timer that sends it.
  const sRef = useRef(s)
  sRef.current = s
  const want = useRef<Changes>({})
  const sending = useRef(false)
  const timer = useRef(0)
  const alive = useRef(true)
  // What the server last said it has: from the last read, or the last save that
  // went through. What a failed save goes back to when the server can't be asked.
  const confirmed = useRef<Settings | null>(null)

  async function refreshSettings(): Promise<Settings | null> {
    try {
      const next = await api<Settings>('/notifications/settings')
      confirmed.current = next
      if (alive.current) setS(next)
      return next
    } catch (e) {
      if (alive.current) setLoadErr((e as Error).message)
      return null
    }
  }

  /** A save went through: the server's copy, as it answered. */
  function confirm(saved: Saved): Settings | null {
    const cur = confirmed.current
    if (!cur) return null
    confirmed.current = {
      ...cur,
      enabled: saved.enabled,
      species: cur.species.map((x) => ({ ...x, selected: saved.species_ids.includes(x.id) })),
      quiet_start: saved.quiet_start, quiet_end: saved.quiet_end, plan_push: saved.plan_push,
    }
    return confirmed.current
  }

  /** After a failed save: the switches show what the server has, asked again, or with
   *  no signal the last copy it confirmed. True when the server could be asked. */
  async function showSaved(): Promise<boolean> {
    const fresh = await refreshSettings()
    if (!fresh && alive.current && confirmed.current) setS(confirmed.current)
    return !!fresh
  }

  async function refreshFeed() {
    try {
      const f = await api<Feed>('/notifications?limit=8')
      setFeed(f)
      // Seeing the list is reading it.
      if (f.unread > 0) api('/notifications/read', { method: 'POST' }).catch(() => {})
    } catch {
      /* the list is a convenience; the switches still work without it */
    }
  }

  async function checkDevice() {
    setDevice('checking')
    const state = await checkThisDevice()
    if (!alive.current) return
    setDevice(state)
    // The check may have put the server's copy back: the device count follows.
    if (state === 'subscribed') refreshSettings()
  }

  useEffect(() => {
    alive.current = true
    refreshSettings()
    refreshFeed()
    checkDevice()
    return () => {
      alive.current = false
      // Leaving the page with a save waiting sends it now rather than losing it.
      window.clearTimeout(timer.current)
      void send()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Queue `changes` (each field whole, as the screen shows it now) and send them
   *  a moment after the last tap. */
  function save(changes: Changes) {
    Object.assign(want.current, changes)
    say(t('common.saving'), 'busy')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void send(), SAVE_AFTER_MS)
  }

  /** One save at a time; when it is back, the next if anything changed meanwhile. */
  async function send() {
    if (sending.current) return // the one on its way sends again when it is back
    const body = want.current
    if (Object.keys(body).length === 0) return
    want.current = {}
    sending.current = true
    try {
      const saved = await api<Saved>('/notifications/settings', {
        method: 'PUT', body: JSON.stringify(body), timeoutMs: 20_000,
      })
      sending.current = false
      if (Object.keys(want.current).length > 0) {
        // Tapped again while this one was out: that is the newer choice. Its own
        // timer may still be running; it finds nothing left to send.
        void send()
        return
      }
      confirm(saved)
      if (!alive.current) return
      // The server's copy is what the screen shows from here.
      setS((cur) => cur && {
        ...cur,
        species: cur.species.map((x) => ({ ...x, selected: saved.species_ids.includes(x.id) })),
        quiet_start: saved.quiet_start, quiet_end: saved.quiet_end, plan_push: saved.plan_push,
      })
      say(t('common.saved'))
    } catch (e) {
      sending.current = false
      // What the server has wins over any tap still waiting: the screen shows it.
      want.current = {}
      window.clearTimeout(timer.current)
      const asked = await showSaved()
      if (!alive.current) return
      say(`${failWords(e)} ${asked ? t('alertsSet.showSaved') : t('alertsSet.showSavedLast')}`, 'err')
    }
  }

  /** The Alerts switch; `withPlan` when the plan switch turned Alerts on with it. */
  async function setEnabled(next: boolean, withPlan = false) {
    if (!s) return
    // Asked first, straight from the tap: an iPhone shows the prompt only while the
    // tap is fresh, and the save below can take a while on one bar (audit D-19).
    const asked = next && support.ok && permission() !== 'denied' ? askPermission() : undefined
    asked?.catch(() => {})
    setBusy(true)
    setMsg('')
    setS({ ...s, enabled: next, plan_push: withPlan || s.plan_push })
    if (withPlan) say(t('common.saving'), 'busy')
    let saved = false
    try {
      const changes = withPlan ? { enabled: next, plan_push: true } : { enabled: next }
      confirm(await api<Saved>('/notifications/settings', { method: 'PUT', body: JSON.stringify(changes), timeoutMs: 20_000 }))
      saved = true
      if (withPlan) {
        say(t('alertsSet.planOn'))
      }
      if (next) {
        if (support.ok) {
          await subscribeThisDevice(s.public_key, asked)
          setDevice('subscribed')
          setMsg(t('alertsSet.onHere'))
        }
      } else {
        await unsubscribeThisDevice()
        setDevice('not_subscribed')
      }
    } catch (e) {
      if (withPlan && !saved) say(failWords(e), 'err')
      else setMsg(saved ? (e as Error).message : failWords(e))
    }
    if (saved) await refreshSettings()
    else await showSaved()
    setBusy(false)
  }

  async function subscribeHere() {
    if (!s) return
    const asked = askPermission()
    asked.catch(() => {})
    setBusy(true)
    setMsg('')
    try {
      await subscribeThisDevice(s.public_key, asked)
      setDevice('subscribed')
      setMsg(t('alertsSet.willGet'))
    } catch (e) {
      setMsg((e as Error).message)
    }
    await refreshSettings()
    setBusy(false)
  }

  function toggleSpecies(sp: SpeciesPref) {
    const cur = sRef.current
    if (!cur) return
    const species = cur.species.map((x) => (x.id === sp.id ? { ...x, selected: !x.selected } : x))
    setS({ ...cur, species })
    save({ species_ids: species.filter((x) => x.selected).map((x) => x.id) })
  }

  function setQuiet(start: string | null, end: string | null) {
    const cur = sRef.current
    if (!cur) return
    setS({ ...cur, quiet_start: start, quiet_end: end })
    if (start && end && start === end) {
      say(t('alertsSet.quietSame'), 'err')
      return
    }
    save(start && end ? { quiet: true, quiet_start: start, quiet_end: end } : { quiet: false })
  }

  function setPlan(on: boolean) {
    const cur = sRef.current
    if (!cur) return
    // The plan is sent to people with Alerts on: turning it on turns Alerts on too.
    if (on && !cur.enabled) return void setEnabled(true, true)
    setS({ ...cur, plan_push: on })
    save({ plan_push: on })
  }

  async function sendTest() {
    setBusy(true)
    setMsg('')
    try {
      const r = await api<{ sent: number; failed: number; subscriptions: number }>(
        '/notifications/test',
        { method: 'POST' },
      )
      setMsg(r.sent ? t('alertsSet.testSent', { count: r.sent }) : t('alertsSet.testFailed', { count: r.subscriptions }))
      refreshFeed()
    } catch (e) {
      setMsg((e as Error).message)
    }
    setBusy(false)
  }

  const selected = s ? s.species.filter((x) => x.selected).length : 0
  const perm = permission()
  const quietOn = !!(s?.quiet_start && s?.quiet_end)

  let deviceLine: string
  if (!support.ok) deviceLine = support.reason
  else if (perm === 'denied') deviceLine = t('alertsSet.blocked')
  else if (s && !s.enabled) deviceLine = t('alertsSet.off')
  else if (device === 'checking') deviceLine = t('alertsSet.checking')
  else if (device === 'subscribed')
    deviceLine = s && s.subscriptions > 1 ? t('alertsSet.getsTotal', { count: s.subscriptions }) : t('alertsSet.gets')
  else if (device === 'unconfirmed') deviceLine = t('alertsSet.unconfirmed')
  else deviceLine = t('alertsSet.notYet')

  const quietId = 'quiet-from'
  const summary = !s ? undefined
    : !s.enabled ? t('common.off')
    : s.species.length > 0 ? t('alertsSet.summary', { n: selected, count: s.species.length }) : undefined

  return (
    <SettingsSection id="notifications" icon={<BellIcon size={20} />} title={t('alertsSet.title')} summary={summary}>
      <p className="set-hint">{rhythmHint()}</p>

      {loadErr && !s ? (
        <div className="notice notice--danger" role="alert">
          <WarningIcon size={20} aria-hidden="true" />
          <div className="notice-body"><span className="notice-text">{t('alertsSet.couldnt', { why: loadErr })}</span></div>
        </div>
      ) : !s ? (
        <div className="set-wait" aria-hidden="true"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
      ) : (
        <>
          <div className="set-list">
            {/* The same whole-row switch as the cameras below and the map's sheets. */}
            <SwitchRow label={t('alertsSet.alerts')} note={deviceLine} on={s.enabled} disabled={busy} onChange={() => setEnabled(!s.enabled)} />
            <div className="set-inline">
              <div className="set-actions">
                {s.enabled && support.ok && perm !== 'denied' && device === 'not_subscribed' && (
                  <button type="button" className="btn btn--small btn--inline" onClick={subscribeHere} disabled={busy}>{t('alertsSet.getHere')}</button>
                )}
                {s.enabled && support.ok && perm !== 'denied' && device === 'unconfirmed' && (
                  <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={() => void checkDevice()} disabled={busy}>{t('alertsSet.checkAgain')}</button>
                )}
                {device === 'subscribed' && (
                  <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={sendTest} disabled={busy}
                    title={t('alertsSet.testTitle')}>{t('alertsSet.test')}</button>
                )}
              </div>
              {msg && <p className="set-note" role="status">{msg}</p>}
            </div>
            <SwitchRow label={t('alertsSet.plan')} on={s.enabled && s.plan_push} onChange={setPlan} disabled={busy}
              note={s.enabled ? t('alertsSet.planNote') : t('alertsSet.planNoteOff')} />
          </div>

          <h4 className="set-sub">{t('alertsSet.whichAnimals')}</h4>
          {s.species.length === 0 ? (
            <p className="set-hint">{t('alertsSet.noAnimals')}</p>
          ) : (
            <div className="set-list">
              {s.species.map((sp) => (
                <SwitchRow key={sp.id} label={sp.common_name} on={sp.selected}
                  note={t('alertsSet.sightings', { count: sp.detections })} onChange={() => toggleSpecies(sp)} />
              ))}
            </div>
          )}

          {s.cameras.length > 0 && (
            <>
              <h4 className="set-sub">{t('nav.cameras')}</h4>
              <p className="set-hint">{camerasHint(s.cameras)}</p>
              <div className="set-list">
                {s.cameras.map((c) => (
                  <CameraAlertRow
                    key={c.id}
                    id={c.id}
                    name={c.name}
                    alerts={c.alerts}
                    onSaid={(text, err) => say(text, err ? 'err' : 'ok')}
                    onSaved={(r) => {
                      const mark = (cur: Settings) => ({
                        ...cur, cameras: cur.cameras.map((x) => (x.id === c.id ? { ...x, alerts: r.alerts } : x)),
                      })
                      if (confirmed.current) confirmed.current = mark(confirmed.current)
                      setS((cur) => cur && mark(cur))
                    }}
                  />
                ))}
              </div>
            </>
          )}

          <h4 className="set-sub">{t('alertsSet.when')}</h4>
          <p className="set-hint">{t('alertsSet.whileSitting')}</p>
          <div className="set-list">
            <SwitchRow label={t('alertsSet.quiet')} on={quietOn}
              onChange={(on) => (on ? setQuiet(QUIET_DEFAULT.start, QUIET_DEFAULT.end) : setQuiet(null, null))}
              note={quietOn ? t('alertsSet.quietOn', { from: s.quiet_start, to: s.quiet_end }) : t('alertsSet.quietOff')} />
          </div>
          {quietOn && (
            <div className="quiet-hours">
              <div className="field">
                <label className="field-label" htmlFor={quietId}>{t('alertsSet.from')}</label>
                <input id={quietId} className="input" type="time" required value={s.quiet_start ?? ''}
                  onChange={(e) => e.target.value && setQuiet(e.target.value, s.quiet_end)} />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="quiet-to">{t('alertsSet.to')}</label>
                <input id="quiet-to" className="input" type="time" required value={s.quiet_end ?? ''}
                  onChange={(e) => e.target.value && setQuiet(s.quiet_start, e.target.value)} />
              </div>
            </div>
          )}

          {feed && feed.items.length > 0 && (
            <>
              <h4 className="set-sub">{t('alertsSet.recent')}</h4>
              <ul className="set-list">
                {feed.items.map((n) => {
                  const how = n.updates
                    ? { text: t('alertsSet.quietUpdates', { count: n.updates }), why: t('alertsSet.quietUpdatesWhy'), warn: false }
                    : n.push_status && DELIVERY[n.push_status]
                      ? { ...DELIVERY[n.push_status], text: t(DELIVERY[n.push_status].text), why: t(DELIVERY[n.push_status].why) }
                      : undefined
                  // The whole row opens the alert's photo, like every row that goes
                  // somewhere; why one didn't reach the phone is said under it (a phone
                  // has no hover for a tooltip).
                  const inner = (
                    <>
                      <span className="row-main">
                        <span className="row-label">{n.title}</span>
                        <span className="row-sub">{n.body}</span>
                        {how?.warn && <span className="row-sub alert-why">{how.why}</span>}
                      </span>
                      <span className="alert-when">
                        <span>{ageLabel(n.updated_at || n.created_at)}</span>
                        {how && <span className={`badge badge--plain${how.warn ? ' badge--warn' : ''}`} title={how.warn ? undefined : how.why}>{cap(how.text)}</span>}
                      </span>
                      {n.url && <span className="row-chevron"><CaretRightIcon size={18} aria-hidden="true" /></span>}
                    </>
                  )
                  return (
                    <li key={n.id} className={n.url ? 'alert-item' : 'set-item alert-line'}>
                      {n.url ? <Link className="set-item alert-line alert-link" to={n.url}>{inner}</Link> : inner}
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </>
      )}
    </SettingsSection>
  )
}
