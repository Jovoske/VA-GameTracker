import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { WifiSlashIcon } from '@phosphor-icons/react/dist/csr/WifiSlash'
import { Component, type ErrorInfo, type ReactNode, useEffect, useState } from 'react'
import { Link, useRouteError } from 'react-router-dom'
import { forgetSaved } from '../api'
import { type ReloadResult, chunkFailed, isChunkError, isReloading, reportCrash } from '../crash'
import { type Key, t, useLang } from '../i18n'
import './status.css'

/**
 * The app never goes blank.
 *
 * A page that throws used to take the whole app with it: React unmounted
 * everything and the hunter was left with a black screen and no tab bar, and had
 * to kill the app (audit B-02, C-02, D-01). Now a page that breaks is replaced by
 * a short message with Reload, the tab bar stays, and moving to another tab clears
 * it. When the page broke because one of the app's own files didn't arrive (the
 * map after a deploy), it reloads once by itself to get the new build.
 */
type Why = ReloadResult | 'checking' | null

export class PageBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: unknown; why: Why }> {
  state = { error: null as unknown, why: null as Why }

  static getDerivedStateFromError(error: unknown) {
    // i18n-ok: never on screen, only in the crash report.
    return { error: error ?? new Error('Unknown error'), why: isChunkError(error) ? 'checking' : null }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (isReloading()) return
    const stack = `${(error as Error)?.stack ?? ''}\n${info.componentStack ?? ''}`.trim()
    // A file of the app that didn't arrive is reported only if a reload can't bring
    // it back (src/crash.ts): after a deploy it can, and nothing is wrong.
    if (isChunkError(error)) chunkFailed(error, stack).then((why) => { if (this.state.error === error) this.setState({ why }) })
    else {
      reportCrash('render', error, stack)
      // Pages paint their saved copy first; if that copy is what broke, the next try
      // would break the same way before it could ask for a fresh one. Only this
      // page's copies: the plan saved for tonight is not Photos' to throw away.
      forgetSaved(location.pathname)
    }
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null, why: null })
  }

  // "Go to Tonight" on Tonight itself goes nowhere (the reset above follows the
  // path), so Tonight is tried again here. Elsewhere the move to "/" clears it.
  retry = () => { if (location.pathname === '/') this.setState({ error: null, why: null }) }

  render() {
    if (this.state.error) return <Crashed error={this.state.error} why={this.state.why} onRetry={this.retry} />
    return this.props.children
  }
}

/** For the router: a crash outside any page (the frame, the sign-in screen, Sit mode). */
export function RouteCrash() {
  const error = useRouteError()
  // Outside App, so it follows the language itself.
  useLang()
  const [why, setWhy] = useState<Why>(() => (isChunkError(error) ? 'checking' : null))
  // The router caught it, so the window never saw it: report it here.
  useEffect(() => {
    if (isReloading()) return
    if (isChunkError(error)) chunkFailed(error).then(setWhy)
    else {
      reportCrash('render', error)
      forgetSaved(location.pathname)
    }
  }, [error])
  return (
    <div className="page crashed-page">
      <Crashed error={error} why={why} />
    </div>
  )
}

const CHUNK_WORDS: Record<string, Key> = {
  checking: 'crash.gettingLatest',
  reloading: 'crash.gettingLatest',
  'no-signal': 'crash.noSignal',
  server: 'crash.server',
  recent: 'crash.recent',
}

export function Crashed({ error, why = null, onRetry }: { error: unknown; why?: Why; onRetry?: () => void }) {
  if (isReloading()) {
    return (
      <div className="crashed crashed--busy" role="status">
        <span className="spinner" aria-hidden />
        <p className="crashed-text">{t('crash.opening')}</p>
      </div>
    )
  }
  const chunk = isChunkError(error)
  const busy = chunk && (why === 'checking' || why === 'reloading')
  const Icon = chunk && (why === 'no-signal' || why === 'server') ? WifiSlashIcon : WarningCircleIcon
  return (
    <div className="crashed" role="alert" aria-busy={busy || undefined}>
      {busy ? <span className="spinner crashed-spinner" aria-hidden /> : <Icon className="crashed-icon" size={40} aria-hidden />}
      <h1 className="crashed-title">{chunk ? t('crash.pageDidntLoad') : t('crash.broke')}</h1>
      <p className="crashed-text">
        {chunk ? t(CHUNK_WORDS[why ?? 'recent']) : t('crash.reported')}
      </p>
      <div className="crashed-actions">
        <button type="button" className="btn btn--main crashed-reload" onClick={() => location.reload()}>
          <ArrowClockwiseIcon size={20} aria-hidden />
          {t('common.reload')}
        </button>
        <Link className="btn btn--quiet crashed-home" to="/" onClick={onRetry}>{t('crash.goTonight')}</Link>
      </div>
    </div>
  )
}
