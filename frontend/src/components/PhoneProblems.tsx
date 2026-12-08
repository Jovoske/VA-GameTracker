import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { WarningOctagonIcon } from '@phosphor-icons/react/dist/csr/WarningOctagon'
import { useEffect, useState } from 'react'
import { type Failure, ageLabel, api, whenLabel } from '../api'
import { type Key, t } from '../i18n'
import SettingsSection from './SettingsSection'
import './status.css'

/**
 * Admins only: what broke on hunters' phones lately, as the app reported it
 * (src/crash.ts, /api/client-errors). One entry per fault, however often it came:
 * what it was, on which page, how many times on how many phones and when last; who,
 * which phones and which version behind a fold with the technical detail for
 * whoever fixes it. Lost signal and the like never get here. "Dealt with" clears
 * one; reports older than a month go by themselves.
 */
type Fault = {
  key: string
  kind: string
  message: string
  stack: string | null
  count: number
  phones: number
  first_at: string | null
  last_at: string | null
  people: string[]
  devices: string[]
  routes: string[]
  builds: string[]
}

// Which page it was on, in the tab bar's words.
const PAGES: [string, Key][] = [
  ['/photos', 'nav.photos'], ['/stands', 'nav.stands'], ['/cameras', 'nav.cameras'], ['/map', 'nav.map'], ['/insights', 'nav.insights'],
  ['/animals', 'nav.animals'], ['/settings', 'nav.settings'], ['/sit/', 'nav.sitMode'], ['/login', 'nav.signIn'],
]
const pageOf = (route: string) => {
  if (route === '/') return t('nav.tonight')
  const page = PAGES.find(([p]) => route.startsWith(p))?.[1]
  return page ? t(page) : route
}

const KIND: Record<string, Key> = {
  chunk: 'problems.chunk',
  render: 'problems.render',
  error: 'problems.error',
  rejection: 'problems.error',
  server: 'problems.server',
}

export default function PhoneProblems() {
  const [faults, setFaults] = useState<Fault[] | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  function load() {
    setErr('')
    api<Fault[]>('/client-errors/groups', { timeoutMs: 20_000 })
      .then((rows) => setFaults(Array.isArray(rows) ? rows : []))
      .catch((e: Failure) => setErr(e.offline ? t('problems.noSignal') : t('problems.couldnt', { why: e.message })))
  }
  useEffect(load, [])

  async function clear(key: string | null) {
    setBusy(key ?? 'all')
    setErr('')
    try {
      await api(key ? `/client-errors?key=${encodeURIComponent(key)}` : '/client-errors', { method: 'DELETE', timeoutMs: 20_000 })
      setFaults((f) => (key ? (f ?? []).filter((x) => x.key !== key) : []))
    } catch (e) {
      setErr(t('problems.clearFailed', { why: (e as Failure).message }))
    }
    setBusy(null)
  }

  const summary = faults == null ? undefined
    : faults.length === 0 ? t('problems.none')
    : <span className="badge badge--warn">{t('problems.open', { count: faults.length })}</span>
  return (
    <SettingsSection id="problems" title={t('problems.title')} summary={summary}>
      {err && (
        <div className="notice notice--danger" role="alert">
          <WarningOctagonIcon size={20} aria-hidden />
          <div className="notice-body">
            <span className="status-notice-text">{err}</span>
            <div className="notice-actions">
              <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={load}>{t('common.tryAgain')}</button>
            </div>
          </div>
        </div>
      )}
      {!err && faults == null && (
        <div className="status-list" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="row status-row">
              <div className="row-main">
                <span className="skeleton skeleton--text phone-problem-skeleton" />
                <span className="skeleton skeleton--text phone-problem-skeleton phone-problem-skeleton--short" />
              </div>
            </div>
          ))}
        </div>
      )}
      {faults?.length === 0 && (
        <div className="notice notice--ok" role="status">
          <CheckCircleIcon size={20} aria-hidden />
          <div className="notice-body">
            <strong className="notice-title">{t('problems.nothingTitle')}</strong>
            <span className="notice-text">{t('problems.nothing')}</span>
          </div>
        </div>
      )}
      {!!faults?.length && (
        <>
          <p className="status-line">{t('problems.hint')}</p>
          <div className="status-list">
            {faults.map((f) => (
              <div key={f.key} className="row status-row phone-problem" data-fault={f.key}>
                <div className="row-main">
                  <span className="row-label phone-problem-head">
                    {t(KIND[f.kind] ?? 'problems.error')}
                    {f.routes.length > 0 && <> {t('problems.onPage', { page: f.routes.map(pageOf).filter((p, i, all) => all.indexOf(p) === i).join(', ') })}</>}
                  </span>
                  <span className="row-sub phone-problem-who">
                    {t('problems.times', { count: f.count })}{f.kind !== 'server' && <> {t('problems.onPhones', { count: f.phones })}</>}
                    {f.last_at ? `, ${t('problems.last', { ago: ageLabel(f.last_at) })}` : ''}
                  </span>
                  <details className="fold fold--quiet status-fold phone-problem-more">
                    <summary>{t('problems.details')}</summary>
                    <dl className="facts">
                      {f.kind !== 'server' && <div><dt>{t('problems.who')}</dt><dd>{f.people.join(', ')}</dd></div>}
                      {f.kind !== 'server' && <div><dt>{t('problems.phones')}</dt><dd>{f.devices.join(', ')}</dd></div>}
                      {f.first_at && f.count > 1 && <div><dt>{t('problems.first')}</dt><dd>{whenLabel(f.first_at)}</dd></div>}
                      {f.builds.length > 0 && <div><dt>{t('problems.version')}</dt><dd>{f.builds.join(', ')}</dd></div>}
                    </dl>
                    <p className="status-detail phone-problem-msg">{f.message}</p>
                    {f.stack && <pre className="status-pre">{f.stack}</pre>}
                  </details>
                  <div className="phone-problem-actions">
                    <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={busy != null}
                      onClick={() => void clear(f.key)}>
                      {busy === f.key ? <span className="spinner" aria-hidden /> : null}
                      {t('problems.dealt')}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          {faults.length > 1 && (
            <button type="button" className="btn btn--quiet phone-problems-clear" disabled={busy != null} onClick={() => void clear(null)}>
              {t('problems.clearAll', { count: faults.length })}
            </button>
          )}
        </>
      )}
    </SettingsSection>
  )
}
