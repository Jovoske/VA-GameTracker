import type { Icon } from '@phosphor-icons/react'
import { ArrowLeftIcon } from '@phosphor-icons/react/dist/csr/ArrowLeft'
import { BellIcon } from '@phosphor-icons/react/dist/csr/Bell'
import { CameraIcon } from '@phosphor-icons/react/dist/csr/Camera'
import { ChartLineUpIcon } from '@phosphor-icons/react/dist/csr/ChartLineUp'
import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { DeviceMobileIcon } from '@phosphor-icons/react/dist/csr/DeviceMobile'
import { DotsThreeVerticalIcon } from '@phosphor-icons/react/dist/csr/DotsThreeVertical'
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple'
import { ExportIcon } from '@phosphor-icons/react/dist/csr/Export'
import { GearIcon } from '@phosphor-icons/react/dist/csr/Gear'
import { ImagesIcon } from '@phosphor-icons/react/dist/csr/Images'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { MapTrifoldIcon } from '@phosphor-icons/react/dist/csr/MapTrifold'
import { MoonStarsIcon } from '@phosphor-icons/react/dist/csr/MoonStars'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { TranslateIcon } from '@phosphor-icons/react/dist/csr/Translate'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { XIcon } from '@phosphor-icons/react/dist/csr/X'
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { type Failure, api, finishWelcome, peekMe } from '../api'
import { type Key, t, tn, useLang } from '../i18n'
import { askToInstall, device, installLater, installed, iosNotSafari, useInstall } from '../install'
import { askPermission, checkThisDevice, pushSupport, subscribeThisDevice } from '../push'
import LanguagePicker from './LanguagePicker'
import '../pages/settings.css'
import './welcome.css'

/**
 * The welcome a first sign-in gives, and Settings gives again when asked.
 *
 * Three questions, then a look round. The language first, each named in itself, so
 * everything after it is read in it. Then how to put the app on the home screen, in
 * the steps of the phone in the hand (left out when it is already opened from
 * there). Then alerts, yes or not now: yes asks the phone's permission straight from
 * the tap and turns them on for the person and this phone, as Settings does.
 *
 * The look round shows the pages themselves: Tonight, Photos and Settings open
 * behind a card that says what each is for, with the app's own bar showing where it
 * lives. Nothing behind the card can be tapped until the welcome is over, and at the
 * end the person is back on the page they were going to.
 *
 * The server keeps whether a person has had it (api.ts finishWelcome), so it comes
 * once, on the phone they sign in on first. A new person answers the three
 * questions before anything can be skipped; from Settings it closes at any step.
 */
type Step = 'language' | 'install' | 'alerts' | 'tonight' | 'photos' | 'settings' | 'more'

/** The page behind each stop of the look round. Settings opens at its alerts. */
const BEHIND: Partial<Record<Step, string>> = { tonight: '/', photos: '/photos', settings: '/settings#notifications' }

const HEAD: Record<Step, { Ico: Icon; title: Key }> = {
  language: { Ico: TranslateIcon, title: 'welcome.langTitle' },
  install: { Ico: DeviceMobileIcon, title: 'welcome.installTitle' },
  alerts: { Ico: BellIcon, title: 'welcome.alertsTitle' },
  tonight: { Ico: MoonStarsIcon, title: 'nav.tonight' },
  photos: { Ico: ImagesIcon, title: 'nav.photos' },
  settings: { Ico: GearIcon, title: 'nav.settings' },
  more: { Ico: MapTrifoldIcon, title: 'welcome.moreTitle' },
}

// ── open or shut ── one welcome for the app: Layout opens it for a new person,
// Settings for anyone who asks.
let open = false
const hearers = new Set<() => void>()
const tell = () => hearers.forEach((f) => f())
const listen = (f: () => void) => { hearers.add(f); return () => { hearers.delete(f) } }

export function showWelcome(): void {
  if (open) return
  open = true
  tell()
}

export function hideWelcome(): void {
  if (!open) return
  open = false
  tell()
}

export function useWelcomeOpen(): boolean {
  return useSyncExternalStore(listen, () => open)
}

type AlertSettings = { enabled: boolean; public_key: string }

export default function Welcome() {
  useLang()
  const nav = useNavigate()
  // Given because the person is new, or asked for again from Settings.
  const [first] = useState(() => peekMe()?.welcomed === false)
  const [steps] = useState<Step[]>(() => [
    'language', ...(installed() ? [] : ['install' as const]), 'alerts', 'tonight', 'photos', 'settings', 'more',
  ])
  const [at, setAt] = useState(0)
  const step = steps[at]
  const tour = step in BEHIND
  const last = at === steps.length - 1
  // Where the person was going when the welcome came up: back there at the end.
  const [from] = useState(() => window.location.pathname + window.location.search + window.location.hash)
  const title = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const to = BEHIND[step]
    // In place of the page before: Back never walks through the look round.
    if (to) nav(to, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step])

  // Each step is read from its heading, by a screen reader too.
  useEffect(() => { title.current?.focus({ preventScroll: true }) }, [at])

  function leave() {
    if (first) finishWelcome()
    hideWelcome()
    if (window.location.pathname + window.location.search + window.location.hash !== from) nav(from, { replace: true })
  }
  const offer = useInstall()
  function next() {
    // Shown how and gone on without: the card on Tonight doesn't ask the same again.
    if (step === 'install' && offer !== 'installed') installLater()
    if (last) leave()
    else setAt(at + 1)
  }

  // ── alerts ── what the server and this phone already have, asked as the welcome
  // opens so the answer (and the server's key) is here by the time the step is.
  const [alerts, setAlerts] = useState<'ask' | 'busy' | 'on'>('ask')
  const [alertsErr, setAlertsErr] = useState('')
  const settings = useRef<AlertSettings | null>(null)
  useEffect(() => {
    let alive = true
    const got = api<AlertSettings>('/notifications/settings').then((s) => (settings.current = s))
    got.catch(() => {})
    if (pushSupport().ok) {
      Promise.all([got, checkThisDevice()]).then(([s, here]) => {
        if (alive && s.enabled && here === 'subscribed') setAlerts((cur) => (cur === 'ask' ? 'on' : cur))
      }).catch(() => {})
    }
    return () => { alive = false }
  }, [])

  async function turnOn() {
    // Asked first, straight from the tap: an iPhone shows the prompt only while the
    // tap is fresh (push.ts askPermission).
    const asked = askPermission()
    asked.catch(() => {})
    setAlerts('busy')
    setAlertsErr('')
    try {
      // Refused on the phone: nothing is turned on for the person either.
      const perm = await asked
      if (perm !== 'granted') throw new Error(perm === 'denied' ? t('push.blocked') : t('push.notGiven'))
      const s = settings.current ?? (settings.current = await api<AlertSettings>('/notifications/settings', { timeoutMs: 20_000 }))
      await api('/notifications/settings', { method: 'PUT', body: JSON.stringify({ enabled: true }), timeoutMs: 20_000 })
      await subscribeThisDevice(s.public_key, asked)
      setAlerts('on')
    } catch (e) {
      const x = e as Failure
      setAlerts('ask')
      setAlertsErr(x.offline ? t('common.noSignalNotSaved') : x.timeout ? t('common.noAnswerNotSaved') : x.message || t('common.wentWrong'))
    }
  }

  const support = pushSupport()
  const { Ico, title: titleKey } = HEAD[step]
  // The two buttons under an answer: the way on, and for alerts the two answers.
  let actions: ReactNode
  if (step === 'alerts' && support.ok && alerts !== 'on') {
    actions = (
      <>
        <button type="button" className="btn btn--secondary" onClick={next} disabled={alerts === 'busy'}>{t('welcome.alertsNo')}</button>
        <button type="button" className="btn" onClick={() => void turnOn()} disabled={alerts === 'busy'}>
          {alerts === 'busy' && <span className="spinner" aria-hidden="true" />}
          {alertsErr ? t('common.tryAgain') : t('welcome.alertsYes')}
        </button>
      </>
    )
  } else {
    actions = <button type="button" className="btn" onClick={next}>{last ? t('welcome.start') : t('welcome.next')}</button>
  }

  return (
    <div className="welcome" data-tour={tour || undefined} data-step={step}>
      <div className="welcome-scrim" aria-hidden="true" />
      <div className="welcome-card" role="dialog" aria-modal="true" aria-label={t('welcome.label')}>
        <div className="welcome-bar">
          {at > 0 ? (
            <button type="button" className="icon-btn" aria-label={t('common.back')} title={t('common.back')} onClick={() => setAt(at - 1)} disabled={alerts === 'busy'}>
              <ArrowLeftIcon size={22} aria-hidden="true" />
            </button>
          ) : <span className="welcome-bar-gap" aria-hidden="true" />}
          <span className="welcome-dots" aria-hidden="true">
            {steps.map((s, i) => <i key={s} data-on={i === at || undefined} data-done={i < at || undefined} />)}
          </span>
          <span className="sr-only" role="status">{t('welcome.step', { n: at + 1, count: steps.length })}</span>
          {!first ? (
            <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} onClick={leave} disabled={alerts === 'busy'}>
              <XIcon size={20} aria-hidden="true" />
            </button>
          ) : tour ? (
            <button type="button" className="btn btn--quiet btn--small btn--inline welcome-skip" onClick={leave}>{t('welcome.skip')}</button>
          ) : <span className="welcome-bar-gap" aria-hidden="true" />}
        </div>

        <div className="welcome-body" key={step}>
          <h2 className="welcome-title" ref={title} tabIndex={-1}>
            <span className="welcome-icon" aria-hidden="true"><Ico size={24} weight="fill" /></span>
            {t(titleKey)}
          </h2>

          {step === 'language' && (
            <>
              <p className="welcome-text">{t('welcome.langText')}</p>
              <LanguagePicker />
            </>
          )}

          {step === 'install' && <InstallSteps />}

          {step === 'alerts' && (
            <>
              <p className="welcome-text">{t('welcome.alertsText')}</p>
              {!support.ok ? (
                <div className="notice" role="status">
                  <InfoIcon size={20} aria-hidden="true" />
                  <div className="notice-body">{support.reason}<span className="notice-text welcome-later">{t('welcome.alertsLater')}</span></div>
                </div>
              ) : alerts === 'on' ? (
                <div className="notice notice--ok" role="status">
                  <CheckCircleIcon size={20} aria-hidden="true" />
                  <div className="notice-body">{t('alertsSet.onHere')}</div>
                </div>
              ) : alertsErr ? (
                <div className="notice notice--warn" role="alert">
                  <WarningIcon size={20} aria-hidden="true" />
                  <div className="notice-body">{alertsErr}<span className="notice-text welcome-later">{t('welcome.alertsLater')}</span></div>
                </div>
              ) : null}
            </>
          )}

          {step === 'tonight' && <p className="welcome-text">{t('welcome.tonightText')}</p>}
          {step === 'photos' && <p className="welcome-text">{t('welcome.photosText')}</p>}
          {step === 'settings' && <p className="welcome-text">{t('welcome.settingsText')}</p>}

          {step === 'more' && (
            <>
              <ul className="welcome-list">
                <More Ico={MapTrifoldIcon} name="nav.map" text="welcome.moreMap" />
                <More Ico={CameraIcon} name="nav.cameras" text="welcome.moreCameras" />
                <More Ico={PawPrintIcon} name="nav.animals" text="welcome.moreAnimals" />
                <More Ico={ChartLineUpIcon} name="nav.insights" text="welcome.moreInsights" />
              </ul>
              <p className="welcome-note">{t('welcome.moreAgain')}</p>
            </>
          )}
        </div>

        <div className="welcome-actions">{actions}</div>
      </div>
    </div>
  )
}

function More({ Ico, name, text }: { Ico: Icon; name: Key; text: Key }) {
  return (
    <li>
      <span className="row-icon" aria-hidden="true"><Ico size={20} /></span>
      <span className="row-main"><span className="row-label">{t(name)}</span><span className="row-sub">{t(text)}</span></span>
    </li>
  )
}

/**
 * How to put the app on the home screen, for the phone in the hand: Safari's Share
 * sheet on an iPhone or iPad, Chrome's menu on Android, and a button where the
 * browser lets the page ask. A laptop is shown both phones' steps. In Settings too.
 */
export function InstallSteps() {
  const kind = device()
  const offer = useInstall()
  const [asking, setAsking] = useState(false)
  const share = <ExportIcon className="welcome-glyph" size={18} weight="bold" aria-hidden="true" />
  const menu = <DotsThreeVerticalIcon className="welcome-glyph" size={18} weight="bold" aria-hidden="true" />

  async function install() {
    setAsking(true)
    await askToInstall()
    setAsking(false)
  }

  const ios = (
    <ol className="welcome-steps" data-for="ios">
      <li>{tn('welcome.ios1', { icon: share })}</li>
      <li>{t('welcome.ios2')}</li>
      <li>{t('welcome.ios3')}</li>
    </ol>
  )
  const android = (
    <ol className="welcome-steps" data-for="android">
      <li>{tn('welcome.android1', { icon: menu })}</li>
      <li>{t('welcome.android2')}</li>
      <li>{t('welcome.android3')}</li>
    </ol>
  )

  if (offer === 'installed') {
    return (
      <div className="notice notice--ok" role="status">
        <CheckCircleIcon size={20} aria-hidden="true" />
        <div className="notice-body">{t('welcome.installDone')}</div>
      </div>
    )
  }
  return (
    <>
      <p className="welcome-text">{t('welcome.installText')}</p>
      {offer === 'offered' && (
        <button type="button" className="btn btn--secondary welcome-install" onClick={() => void install()} disabled={asking}>
          <DownloadSimpleIcon size={20} aria-hidden="true" />{t('welcome.installButton')}
        </button>
      )}
      {kind === 'ios' && (
        <>
          {iosNotSafari() && <p className="welcome-note">{t('welcome.iosSafari')}</p>}
          {ios}
          <p className="welcome-note">{t('welcome.iosAlerts')}</p>
        </>
      )}
      {kind === 'android' && (
        <>
          {offer === 'offered' && <p className="welcome-note">{t('welcome.installByHand')}</p>}
          {android}
        </>
      )}
      {kind === 'other' && (
        <>
          <p className="welcome-note">{t('welcome.installPhone')}</p>
          <h3 className="welcome-sub">{t('welcome.iosName')}</h3>
          {ios}
          <h3 className="welcome-sub">{t('welcome.androidName')}</h3>
          {android}
        </>
      )}
    </>
  )
}
