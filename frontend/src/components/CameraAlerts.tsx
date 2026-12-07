import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { XIcon } from '@phosphor-icons/react/dist/csr/X'
import { useEffect, useState, type ReactNode } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import SwitchRow from './SwitchRow'

type Failure = Error & { offline?: boolean; timeout?: boolean }
type Saved = { camera_id: string; alerts: boolean; enabled: boolean }

/**
 * One camera's alert switch for the person holding the phone: on, or muted (the busy
 * feeder). The same switch sits in Settings → Alerts and on the camera's sheet on the
 * map, and both save one camera at a time, so neither can undo the other.
 *
 * It saves the moment it is tapped and says what happened in a line over the tab
 * bar, so the rows under it never move under the thumb (or hands the words to
 * `onSaid`: Settings has one such line for the whole page). The knob moves at once; if the save fails it goes
 * back and says why, rather than snapping back with no word. While a save is out the
 * row is held, so two quick taps can't cross.
 */
export default function CameraAlertRow({ id, name, alerts, label, note, onSaved, onSaid }: {
  id: string
  name: string
  /** What the server last said. */
  alerts: boolean
  /** The row's words; the camera's name when left out (the Settings list). */
  label?: ReactNode
  note?: ReactNode
  onSaved?: (saved: Saved) => void
  /** Takes what the row has to say, in place of its own line. */
  onSaid?: (text: string, err: boolean) => void
}) {
  const [pending, setPending] = useState<boolean | null>(null)
  const [line, setLine] = useState<{ text: string; err: boolean } | null>(null)
  const said = onSaid ? null : line
  function setSaid(next: { text: string; err: boolean } | null) {
    if (onSaid) { if (next) onSaid(next.text, next.err) } else setLine(next)
  }
  const on = pending ?? alerts

  // A different camera in the same sheet starts with nothing said.
  useEffect(() => { setLine(null); setPending(null) }, [id])
  // "Saved" is news for a few seconds; a failure stays until the next tap.
  useEffect(() => {
    if (!said || said.err) return
    const t = window.setTimeout(() => setLine(null), 8000)
    return () => window.clearTimeout(t)
  }, [said])

  async function change(next: boolean) {
    if (pending != null) return
    setPending(next)
    setSaid(null)
    try {
      const r = await api<Saved>(`/notifications/cameras/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify({ alerts: next }), timeoutMs: 20_000,
      })
      onSaved?.(r)
      setSaid({ err: false, text: r.alerts ? t('alerts.savedOn', { name }) : t('alerts.savedOff', { name }) })
    } catch (e) {
      const x = e as Failure
      const why = x.offline ? t('common.noSignalNotSaved') : x.timeout ? t('common.noAnswerNotSaved') : t('common.notSaved', { why: x.message })
      setSaid({ err: true, text: `${why} ${alerts ? t('alerts.stillOn', { name }) : t('alerts.stillOff', { name })}` })
    } finally {
      setPending(null)
    }
  }

  return <>
    <SwitchRow label={label ?? name} note={pending != null ? t('common.saving') : note} on={on} onChange={change} disabled={pending != null} />
    {/* Said over the tab bar as Settings says it (ui.css .said), so the rows under
        the switch don't move under the thumb. */}
    {said && (
      <div className={`said said--${said.err ? 'err' : 'ok'} switch-said${said.err ? ' switch-said--err' : ''}`} role={said.err ? 'alert' : 'status'}>
        {said.err ? <WarningIcon size={20} aria-hidden="true" /> : <CheckCircleIcon size={20} aria-hidden="true" />}
        <span className="said-text">{said.text}</span>
        {said.err && (
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={() => setLine(null)}><XIcon size={18} aria-hidden="true" /></button>
        )}
      </div>
    )}
  </>
}
