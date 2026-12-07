import { type ReactNode, useEffect, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import SettingsSection from './SettingsSection'

type AccessRequest = { id: string; email: string }
type Decision = 'approve' | 'decline'

/**
 * Settings → People → Access requests: who asked to sign in, to approve or decline.
 * The row says how many wait, so an admin sees it without opening it.
 */
export default function AccessRequests({ onApproved, icon }: { onApproved: () => void; icon?: ReactNode }) {
  const [requests, setRequests] = useState<AccessRequest[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    setError('')
    try {
      await action()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function refresh() {
    return run(async () => setRequests(await api<AccessRequest[]>('/users/access-requests')))
  }

  useEffect(() => { void refresh() }, [])

  function review(request: AccessRequest, decision: Decision) {
    if (decision === 'decline' && !window.confirm(t('signup.confirmDecline', { email: request.email }))) return
    return run(async () => {
      await api(`/users/access-requests/${request.id}/decision`, {
        method: 'POST', body: JSON.stringify({ decision }),
      })
      setRequests((current) => current?.filter(({ id }) => id !== request.id) ?? null)
      setMessage(t(decision === 'approve' ? 'signup.approved' : 'signup.declined', { email: request.email }))
      if (decision === 'approve') onApproved()
    })
  }

  return (
    <SettingsSection id="access-requests" icon={icon} title={t('signup.queue')}
      summary={requests == null ? undefined
        : requests.length > 0 ? <span className="badge badge--people">{t('set.reqWaiting', { count: requests.length })}</span>
        : t('set.noneWaiting')}>
      <p className="set-hint">{t('signup.verifyPerson')}</p>
      {requests == null && !error && <div className="set-wait" aria-hidden="true"><span className="skeleton" /></div>}
      {requests?.length === 0 && <p className="set-lead">{t('signup.empty')}</p>}
      {requests && requests.length > 0 && (
        <div className="set-list">
          {requests.map((request) => (
            <div key={request.id} className="set-request">
              <span className="row-label">{request.email}</span>
              <div className="set-actions">
                <button type="button" className="btn btn--small btn--inline" disabled={busy}
                  onClick={() => void review(request, 'approve')}>{t('signup.approve')}</button>
                <button type="button" className="btn btn--danger btn--small btn--inline" disabled={busy}
                  onClick={() => void review(request, 'decline')}>{t('signup.decline')}</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {error && <p className="set-note set-note--err" role="alert">{error}</p>}
      {message && <p className="set-note" role="status">{message}</p>}
      <div className="set-actions">
        <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={() => void refresh()} disabled={busy}>
          {t('signup.refresh')}
        </button>
      </div>
    </SettingsSection>
  )
}
