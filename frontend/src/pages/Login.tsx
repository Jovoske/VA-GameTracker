import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { type FormEvent, useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { LAST_EMAIL_KEY, api, getToken, login, safeNext } from '../api'
import BrandMark from '../components/BrandMark'
import LanguagePicker from '../components/LanguagePicker'
import { t } from '../i18n'

export default function Login() {
  const nav = useNavigate()
  const params = new URLSearchParams(window.location.search)
  const expired = params.has('expired')
  // The page to go back to: the photo an alert opened, or where the sign-in ran out.
  const next = safeNext(params.get('next'))
  // Whoever signed in last on this phone, never a guess: the admin's address used to
  // be filled in for every visitor to the public page (audit D-06).
  const [email, setEmail] = useState(() => {
    try { return localStorage.getItem(LAST_EMAIL_KEY) ?? '' } catch { return '' }
  })
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [requesting, setRequesting] = useState(false)
  const [requestSent, setRequestSent] = useState(false)

  // Already signed in (Back from Tonight lands here): straight on, not a sign-in form
  // that looks like being signed out (audit D-16).
  if (getToken() && !busy) return <Navigate to={next} replace />

  function switchMode() {
    setRequesting(!requesting)
    setRequestSent(false)
    setPassword('')
    setError('')
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (requesting) {
        await api('/auth/access-request', {
          method: 'POST', body: JSON.stringify({ email: email.trim(), password }),
        })
        switchMode()
        setRequestSent(true)
        return
      }
      await login(email, password)
      // Replacing the sign-in page, so Back from there never comes back to it.
      nav(next, { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : t('login.couldnt'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-page">
      <form onSubmit={onSubmit} className="login-card">
        <div className="login-brand"><BrandMark className="login-mark" />GameSense</div>
        <h1 className="login-title">{requesting ? t('signup.request') : t('nav.signIn')}</h1>

        {requestSent && (
          <div className="notice notice--ok" role="status">
            <CheckCircleIcon size={20} aria-hidden="true" />
            <div className="notice-body">{t('signup.sent')}</div>
          </div>
        )}
        {requesting && <p className="login-hint">{t('signup.hint')}</p>}

        {expired && !requesting && !requestSent && (
          <div className="notice notice--warn" role="status">
            <WarningIcon size={20} aria-hidden="true" />
            <div className="notice-body">{t('api.signedOut')}</div>
          </div>
        )}

        <div className="field">
          <label htmlFor="login-email" className="field-label">{t('login.email')}</label>
          <input
            id="login-email"
            className="input"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus={!email}
            required={requesting}
            maxLength={requesting ? 254 : undefined}
            readOnly={busy}
          />
        </div>

        <div className="field">
          <label htmlFor="login-password" className="field-label">{t('login.password')}</label>
          <input
            id="login-password"
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={requesting ? 'new-password' : 'current-password'}
            required={requesting}
            minLength={requesting ? 8 : undefined}
            maxLength={requesting ? 128 : undefined}
            readOnly={busy}
            aria-invalid={error ? true : undefined}
          />
        </div>

        {error && <p role="alert" className="field-error login-error">{error}</p>}

        <button className="btn btn--main" type="submit" disabled={busy}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {requesting ? t('signup.submit') : busy ? t('login.signingIn') : t('nav.signIn')}
        </button>
        <button className="btn btn--quiet" type="button" onClick={switchMode} disabled={busy}>
          {requesting ? t('signup.back') : t('signup.request')}
        </button>
      </form>
      <LanguagePicker compact />
    </div>
  )
}
