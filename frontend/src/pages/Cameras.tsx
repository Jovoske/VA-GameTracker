import type { Icon } from '@phosphor-icons/react'
import { ArchiveIcon } from '@phosphor-icons/react/dist/csr/Archive'
import { ArrowsClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowsClockwise'
import { CameraIcon } from '@phosphor-icons/react/dist/csr/Camera'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { ClockIcon } from '@phosphor-icons/react/dist/csr/Clock'
import { CloudSlashIcon } from '@phosphor-icons/react/dist/csr/CloudSlash'
import { DotsThreeIcon } from '@phosphor-icons/react/dist/csr/DotsThree'
import { EyeIcon } from '@phosphor-icons/react/dist/csr/Eye'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { MapPinIcon } from '@phosphor-icons/react/dist/csr/MapPin'
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple'
import { SwapIcon } from '@phosphor-icons/react/dist/csr/Swap'
import { UserCheckIcon } from '@phosphor-icons/react/dist/csr/UserCheck'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { type Failure, type Got, ageLabel, api, getFresh, noAnswer, noAnswerWords, peek, peekMe, plainWords, thumbUrl, whoAmI } from '../api'
import PhotoLightbox, { type LightboxPhoto, morePhotosFailed } from '../components/PhotoLightbox'
import SwitchRow from '../components/SwitchRow'
import { NoteMark } from '../components/WorthALook'
import { useRefetchOnReturn } from '../hooks'
import { ago, cap, fmtDate, fmtNumber, t } from '../i18n'
import { whenHeard, whenSeen } from '../night'
import './cameras.css'

type Health = {
  status: string
  detail: string
  producing: boolean
  credits_left: number | null
  hours_since_report: number | null
  // With status not_syncing: the login that fetches this camera, and what is wrong.
  // `camera`: the login works, only this camera's photos could not be listed.
  login?: { label: string | null; error: string | null; camera?: boolean }
}
/** What /cameras/sync/status says about the latest photo fetch. */
type SyncStatus = {
  status: string
  result?: string
  images_downloaded?: number | null
  started_at?: string | null
  problems?: { label: string; error: string }[]
  // The run's summary; ai_error: why looking for animals in the photos stopped.
  details?: { ai_error?: string | null } | null
}
type SyncLine = { state: 'idle' | 'running' | 'ok' | 'quiet' | 'warn' | 'error'; msg: string; logins?: boolean }
type Camera = {
  id: string
  name: string
  provider_name: string | null
  name_is_custom: boolean
  can_rename: boolean
  battery_pct: number | null
  battery_level: string | null
  signal_pct: number | null
  model: string | null
  image_count: number
  empty_count: number
  /** Checked photos with an animal in them, as the strip and Photos show them. */
  animal_count?: number
  /** Photos the strip shows that the AI hasn't checked yet (often grass). */
  unchecked_count?: number
  last_capture: string | null
  last_report_at: string | null
  photo_count: number | null
  photo_limit: number | null
  plan_name: string | null
  /** When the plan's month ends and its photo count starts again. */
  cycle_end: string | null
  sd_used_mb: number | null
  sd_total_mb: number | null
  health: Health | null
  // When an admin retired it (taken down): out of the plan and the numbers.
  retired_at?: string | null
  /** False: a spot an earlier camera stood at, with its photos and no camera now. */
  has_device?: boolean
  /** Minutes its photos take to arrive (Suntek, by FTP or email), the middle of the last 50. */
  upload_delay_min?: number | null
  /** Admins only: what it sent that no list shows. Photos named as nothing but animals
   *  hidden in Settings, by animal; and recent photos with no file yet. */
  not_shown?: { hidden: { species_id: string; name: string; count: number }[]; no_file: number } | null
}
type Img = {
  id: string
  captured_at: string
  file_url: string | null
  is_empty_frame: boolean | null
  reviewed: boolean
  animal_conf: number | null
  /** Its name as Photos and Animals write it ("Stag", "Sounder"); null while nobody has named it. */
  label: string | null
  species_id?: string | null
  group_size: number | null
  fixed_by?: string | null
  notes_count: number
  // The AI hasn't finished with it: still to be checked, or given up on after failing.
  checking?: 'waiting' | 'failed' | null
}

/** What a photo nobody has named is called: an animal only once the AI has looked,
 *  and "Animal" then, as Photos and the viewer call it (routes_photos._items). */
function unnamed(im: Img): string {
  if (im.checking === 'waiting') return t('cameras.notChecked')
  if (im.checking === 'failed') return t('cameras.couldntCheck')
  return t('lb.animal')
}

/** The photo's name as the server writes it everywhere (routes_photos._items), with
 *  the head count of a group: this page used to make up its own ("Boar ♂"). */
function classLabel(im: Img): string {
  if (!im.label) return ''
  return im.group_size && im.group_size > 1 ? `${im.label} ×${im.group_size}` : im.label
}

/** When the camera was last in touch: "3 h ago" within the day, then the calendar day
 *  its badge and Tonight name. */
function heardAgo(ts: string): string {
  return Date.now() - new Date(ts).getTime() < 86_400_000 ? ago(ts) : whenHeard(ts)
}

/** "12 min ago", "11 h ago" within a day; before that the night it was, as Photos and
 *  Animals say it ("Friday night", "3 Sep"), by the estate's nights (audit C-14). */
function seenAgo(ts: string): string {
  return Date.now() - new Date(ts).getTime() < 86_400_000 ? ago(ts) : whenSeen(ts)
}

/** "60%", as the language writes a percentage ("60 %" in Finnish). */
const pct = (n: number) => fmtNumber(n / 100, { style: 'percent', maximumFractionDigits: 0 })

/** A badge's colour, and how soon a camera comes in the list: what stopped first,
 *  then what needs a visit, then what is only set aside, then the ones that work. */
type Tone = 'danger' | 'warn' | 'plain' | 'ok'
const RANK: Record<Tone, number> = { danger: 0, warn: 1, plain: 2, ok: 3 }

/** Camera health in words a hunter uses, not a status code. */
function healthWords(c: Camera): { label: string; tone: Tone } {
  const status = c.health?.status ?? 'ok'
  switch (status) {
    // The camera may be fine; its photos are not reaching us. Settings, not batteries.
    case 'not_syncing':
      return { label: t('cameras.h.notSyncing'), tone: 'danger' }
    case 'disconnected':
      return { label: t('cameras.h.disconnected'), tone: 'plain' }
    case 'retired':
      return { label: t('cameras.h.retired'), tone: 'plain' }
    // A Suntek sends photos only: a week without one is worth a look, nothing more.
    case 'quiet':
      return {
        label: c.last_report_at ? t('cameras.h.noPhotosSince', { when: whenHeard(c.last_report_at) }) : t('cameras.h.noPhotosYet'),
        tone: 'warn',
      }
    case 'offline':
      return {
        label: c.last_report_at ? t('cameras.h.quietSince', { when: whenHeard(c.last_report_at) }) : t('cameras.h.never'),
        tone: 'danger',
      }
    case 'out_of_credits':
      return { label: t('cameras.h.credits'), tone: 'warn' }
    case 'low_battery':
      return { label: t('cameras.h.battery'), tone: 'warn' }
    default:
      return { label: t('cameras.h.ok'), tone: 'ok' }
  }
}

/** What a card has to say besides its badge: what happened and what to do about it. */
function Note({ tone, icon: Mark, className = '', children }: { tone: Exclude<Tone, 'ok'>; icon: Icon; className?: string; children: ReactNode }) {
  return (
    <div className={`notice${tone === 'plain' ? '' : ` notice--${tone}`} cam-note ${className}`.trim()}>
      <Mark size={20} aria-hidden="true" />
      <div className="notice-body">{children}</div>
    </div>
  )
}

/** Under a camera that is not working: why, and the way on. */
function HealthNote({ c }: { c: Camera }) {
  const h = c.health
  switch (h?.status) {
    case 'not_syncing':
      // With an error, the login is the problem; without one, fetching has stopped.
      return (
        <Note tone="danger" icon={WarningCircleIcon} className="cam-health-note">
          {h.login?.camera
            ? t('cameras.lastFetch', { why: h.login.error ?? '' })
            : h.login?.error
              ? h.login.label ? t('cameras.loginNamed', { label: h.login.label, why: h.login.error }) : t('cameras.login', { why: h.login.error })
              : t('cameras.noFetch')}
          <div className="notice-actions">
            <Link className="btn btn--small btn--inline btn--secondary" to="/settings#accounts">{t('fresh.cameraLogins')}</Link>
          </div>
        </Note>
      )
    case 'disconnected':
      return <Note tone="plain" icon={InfoIcon} className="cam-health-note">{t('cameras.disconnectedNote')}</Note>
    case 'quiet':
      return <Note tone="warn" icon={WarningIcon} className="cam-health-note">{t('cameras.quietNote')}</Note>
    case 'offline':
      return <Note tone="danger" icon={WarningCircleIcon} className="cam-health-note">{t('cameras.offlineNote')}</Note>
    case 'out_of_credits':
      return (
        <Note tone="warn" icon={WarningIcon} className="cam-health-note">
          {c.photo_limit == null ? t('cameras.creditsNotePlain')
            : c.cycle_end ? t('cameras.creditsNote', { of: fmtNumber(c.photo_limit), date: fmtDate(c.cycle_end, { day: 'numeric', month: 'short' }) })
              : t('cameras.creditsNoteNoDate', { of: fmtNumber(c.photo_limit) })}
        </Note>
      )
    case 'low_battery':
      return <Note tone="warn" icon={WarningIcon} className="cam-health-note">{t('cameras.batteryNote')}</Note>
    default:
      return null
  }
}

/** How long a camera's photos take to reach the app, in words. */
function delayWords(min: number): string {
  if (min <= 1) return t('cameras.delayMinute')
  if (min < 90) return t('cameras.delayMin', { n: min })
  return t('cameras.delayH', { n: Math.round(min / 60) })
}

/**
 * Photos an hour late, every time, is a camera clock an hour slow: the import can't
 * tell that from a slow upload, but a camera that sends at once doesn't wait an hour
 * (audit H-17). One ahead is put right on import and said in the health line.
 */
function ClockNote({ c }: { c: Camera }) {
  const d = c.upload_delay_min
  if (d == null || d < 50 || d > 75 || c.health?.status === 'retired') return null
  return <Note tone="warn" icon={ClockIcon}>{t('cameras.clockNote')}</Note>
}

/** One figure a camera reports, with its bar: what it is, how much, and amber when
 *  it is the reason to visit. */
function Meter({ label, value, fill, warn }: { label: string; value: string; fill?: number; warn?: boolean }) {
  return (
    <div className={`cam-meter${warn ? ' cam-meter--warn' : ''}`}>
      <dt>{label}</dt>
      <dd>
        <span className="cam-meter-value">{value}</span>
        {fill != null && (
          <span className="cam-meter-bar" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, fill))}%` }} /></span>
        )}
      </dd>
    </div>
  )
}

/** What a finished fetch came to, count first, then what needs a look. */
function resultLine(s: SyncStatus): SyncLine {
  const line = fetchLine(s)
  const ai = s.details?.ai_error
  if (!ai || line.state === 'error') return line
  // The photos came in, but the animal check did not run: they show as not checked
  // yet. The technical detail (in brackets) is for Settings, not this line.
  const why = plainWords(ai)
  const which = (s.images_downloaded ?? 0) > 0 ? t('cameras.aiThey') : t('cameras.aiPhotos')
  return { ...line, state: 'warn', msg: `${line.msg} ${which} ${why}`.trim() }
}

function fetchLine(s: SyncStatus): SyncLine {
  const n = s.images_downloaded ?? 0
  const photos = n > 0 ? t('cameras.newPhotos', { count: n }) : ''
  const problems = s.problems ?? []
  const issue = problems.length
    ? `${problems[0].label}: ${problems[0].error}${problems.length > 1 ? ` ${t('cameras.andMore', { n: problems.length - 1 })}` : ''}`
    : ''
  switch (s.result ?? s.status) {
    case 'skipped':
      return { state: 'quiet', msg: t('cameras.noLogins'), logins: true }
    case 'ok':
      return n > 0 ? { state: 'ok', msg: photos } : { state: 'quiet', msg: t('cameras.nothingNew') }
    case 'error':
      if (n === 0) return { state: 'error', msg: `${t('cameras.couldntFetch')} ${issue}`.trim(), logins: true }
      break
  }
  return { state: 'warn', msg: `${photos || t('cameras.noNewWorked')} ${issue}`.trim(), logins: !!issue }
}

const wait = (ms: number) => new Promise((res) => setTimeout(res, ms))

/** The viewer, over one camera's strip: it pages on into the strip's older photos. */
type Zoom = { camId: string; start: number }
/** Where a photo is counted on its card: checked with an animal, not checked yet, or empty. */
type Kind = 'animal' | 'unchecked' | 'empty'
const kindOf = (im: Pick<Img, 'is_empty_frame'>): Kind =>
  im.is_empty_frame === true ? 'empty' : im.is_empty_frame === false ? 'animal' : 'unchecked'

/** Why a hide or keep wasn't saved, in words: a reload never helps with no signal. */
function notSaved(e: unknown): string {
  const x = e as Failure
  if (x.offline) return t('cameras.notSavedNoSignal')
  if (x.timeout) return t('cameras.notSavedNoAnswer')
  return t('cameras.notSaved', { why: plainWords(x.message || '') }).trim()
}
type CameraName = Pick<Camera, 'id' | 'name' | 'provider_name' | 'name_is_custom' | 'can_rename'>

/** The "…" on a card: the few things done to a camera once a season. Shut by a
 *  choice, a tap elsewhere or Escape. */
function CardMenu({ id, label, children }: { id: string; label: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); button.current?.focus() } }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <div className="menu-wrap" ref={wrap}>
      <button ref={button} id={id} type="button" className="icon-btn cam-more" aria-label={label} aria-expanded={open} aria-controls={`${id}-menu`} onClick={() => setOpen((v) => !v)}>
        <DotsThreeIcon size={24} weight="bold" aria-hidden="true" />
      </button>
      {open && <div className="menu" id={`${id}-menu`}>{children(() => setOpen(false))}</div>}
    </div>
  )
}

/** A camera's name, changed in place on its card. The camera's own name can come back. */
function RenameForm({ camera, onSaved, onClose }: { camera: Camera; onSaved: (value: CameraName, said: string) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(camera.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const fieldId = `camera-name-${camera.id}`

  async function save(name: string | null) {
    if (saving) return
    if (name !== null && !name.trim()) {
      setError(t('cameras.typeName'))
      return
    }
    if (name !== null && /[\p{Cc}\p{Cf}]/u.test(name)) {
      setError(t('cameras.hiddenChars'))
      return
    }
    setSaving(true)
    setError('')
    try {
      const updated = await api<CameraName>(`/cameras/${camera.id}/name`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name === null ? null : name.trim() }),
      })
      onSaved(updated, name === null ? t('cameras.ownName', { name: updated.name }) : t('cameras.renamed', { name: updated.name }))
      onClose()
    } catch (e) {
      const detail = (e as Error).message
      setError(t('cameras.couldntName', { why: detail && !detail.includes('[object Object]') ? detail : t('cameras.tryAgainDot') }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="cam-rename"
      aria-label={t('cameras.renameNamed', { name: camera.name })}
      aria-busy={saving}
      onSubmit={(e) => { e.preventDefault(); void save(draft) }}
      onKeyDown={(e) => { if (e.key === 'Escape' && !saving) { e.preventDefault(); e.stopPropagation(); onClose() } }}
    >
      <div className="field">
        <label className="field-label" htmlFor={fieldId}>{t('cameras.nameLabel')}</label>
        <input
          id={fieldId}
          className="input"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); setError('') }}
          onFocus={(e) => e.currentTarget.select()}
          maxLength={100}
          required
          autoFocus
          autoComplete="off"
          autoCapitalize="words"
          enterKeyHint="done"
          disabled={saving}
          aria-invalid={!!error}
          aria-describedby={`${fieldId}-hint${error ? ` ${fieldId}-error` : ''}`}
        />
        <p id={`${fieldId}-hint`} className="field-hint">
          {camera.name_is_custom && camera.provider_name
            ? t('cameras.callsItself', { name: camera.provider_name })
            : t('cameras.nameStays')}
        </p>
        {error && <p id={`${fieldId}-error`} className="field-error" role="alert">{error}</p>}
      </div>
      <div className="btn-row">
        <button className="btn btn--small" type="submit" disabled={saving || !draft.trim()}>
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button className="btn btn--small btn--secondary" type="button" onClick={onClose} disabled={saving}>{t('common.cancel')}</button>
      </div>
      {camera.name_is_custom && camera.provider_name && (
        <button className="btn btn--small btn--quiet" type="button" onClick={() => void save(null)} disabled={saving}>
          {t('cameras.useOwnName')}
        </button>
      )}
    </form>
  )
}

/** Today on this phone's calendar, as a date field writes it. */
function todayIso(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const sayWhy = (e: unknown) => {
  const detail = (e as Error).message
  return t('cameras.couldntSave', { why: detail && !detail.includes('[object Object]') ? detail : t('cameras.tryAgainDot') })
}

/** The server asks before it joins two cameras' photos from the same weeks: both
 *  stood at the spot then, or one stood elsewhere, and only the admin knows. */
const asksTogether = (e: unknown) => (e as { code?: string }).code === 'stood_together'

function StoodTogether({ name, on, onChange, disabled }: { name: string; on: boolean; onChange: (on: boolean) => void; disabled: boolean }) {
  return <SwitchRow label={t('cameras.stoodTogether')} note={t('cameras.stoodTogetherNote', { name })} on={on} onChange={onChange} disabled={disabled} />
}

/** The camera hangs somewhere else: what it saw before stays with the old spot, and
 *  the camera starts again under its own name. The old spot is named here, or it is
 *  where one of `others` hangs now and carries on under that one's name (backend
 *  app/spots.py). */
function MovedForm({ camera, others, onDone, onClose }: { camera: Camera; others: Camera[]; onDone: (said: string) => void; onClose: () => void }) {
  const [day, setDay] = useState(todayIso)
  const [name, setName] = useState('')
  const [other, setOther] = useState('')
  const [ask, setAsk] = useState(false)
  const [together, setTogether] = useState(false)
  const again = () => { setError(''); setAsk(false); setTogether(false) }
  // The camera keeps the name it has. Only when the old spot is given that very
  // name does the camera go back to what the provider calls it.
  const takesName = !other && name.trim().toLowerCase() === camera.name.toLowerCase()
  const after = takesName ? camera.provider_name || camera.name : camera.name
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const id = `camera-moved-${camera.id}`

  async function save() {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      const r = await api<{ old: { name: string }; camera: { name: string } }>(`/cameras/${camera.id}/moved`, {
        method: 'POST', body: JSON.stringify(other ? { moved_on: day, replaced_by: other, ...(together ? { together } : {}) } : { moved_on: day, name: name.trim() }),
      })
      onDone(t('cameras.movedDone', { old: r.old.name, name: r.camera.name }))
    } catch (e) {
      if (asksTogether(e)) { setAsk(true); setError((e as Error).message) } else setError(sayWhy(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="cam-rename"
      aria-label={t('cameras.movedNamed', { name: camera.name })}
      aria-busy={saving}
      onSubmit={(e) => { e.preventDefault(); void save() }}
      onKeyDown={(e) => { if (e.key === 'Escape' && !saving) { e.preventDefault(); e.stopPropagation(); onClose() } }}
    >
      <div className="field">
        <label className="field-label" htmlFor={`${id}-day`}>{t('cameras.movedOn')}</label>
        <input id={`${id}-day`} className="input" type="date" value={day} max={todayIso()} required autoFocus disabled={saving}
          onChange={(e) => { setDay(e.target.value); again() }} />
      </div>
      {others.length > 0 && (
        <div className="field">
          <label className="field-label" htmlFor={`${id}-other`}>{t('cameras.atOldSpot')}</label>
          <select id={`${id}-other`} className="select" value={other} disabled={saving} onChange={(e) => { setOther(e.target.value); again() }}>
            <option value="">{t('cameras.atOldSpotNone')}</option>
            {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </div>
      )}
      {!other && (
        <div className="field">
          <label className="field-label" htmlFor={`${id}-name`}>{t('cameras.oldSpotName')}</label>
          <input id={`${id}-name`} className="input" value={name} maxLength={100} required autoComplete="off" autoCapitalize="words"
            enterKeyHint="done" disabled={saving} onChange={(e) => { setName(e.target.value); setError('') }} />
        </div>
      )}
      <p className="field-hint">{other
        ? t('cameras.movedHintReplaced', { name: after, other: others.find((o) => o.id === other)?.name ?? '' })
        : t('cameras.movedHint', { name: after })}</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      {ask && <StoodTogether name={others.find((o) => o.id === other)?.name ?? ''} on={together} onChange={setTogether} disabled={saving} />}
      <div className="btn-row">
        <button className="btn btn--small" type="submit" disabled={saving || !day || (!other && !name.trim()) || (ask && !together)}>
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button className="btn btn--small btn--secondary" type="button" onClick={onClose} disabled={saving}>{t('common.cancel')}</button>
      </div>
    </form>
  )
}

/** The camera hangs where an earlier one did: its photos join that spot's, which
 *  gets the camera and keeps its name (backend app/spots.py). */
function ReplacesForm({ camera, spots, onDone, onClose }: { camera: Camera; spots: Camera[]; onDone: (said: string) => void; onClose: () => void }) {
  const [spot, setSpot] = useState(spots[0]?.id ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [ask, setAsk] = useState(false)
  const [together, setTogether] = useState(false)
  const id = `camera-replaces-${camera.id}`

  async function save() {
    if (saving || !spot) return
    setSaving(true)
    setError('')
    try {
      const r = await api<{ name: string }>(`/cameras/${camera.id}/replaces`, { method: 'POST', body: JSON.stringify({ spot_id: spot, ...(together ? { together } : {}) }) })
      onDone(t('cameras.replacesDone', { name: r.name }))
    } catch (e) {
      if (asksTogether(e)) { setAsk(true); setError((e as Error).message) } else setError(sayWhy(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="cam-rename"
      aria-label={t('cameras.replacesNamed', { name: camera.name })}
      aria-busy={saving}
      onSubmit={(e) => { e.preventDefault(); void save() }}
      onKeyDown={(e) => { if (e.key === 'Escape' && !saving) { e.preventDefault(); e.stopPropagation(); onClose() } }}
    >
      <div className="field">
        <label className="field-label" htmlFor={id}>{t('cameras.replacesWhich')}</label>
        <select id={id} className="select" value={spot} autoFocus disabled={saving} aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
          onChange={(e) => { setSpot(e.target.value); setError(''); setAsk(false); setTogether(false) }}>
          {spots.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <p id={`${id}-hint`} className="field-hint">{t('cameras.replacesHint')}</p>
        {error && <p id={`${id}-error`} className="field-error" role="alert">{error}</p>}
      </div>
      {ask && <StoodTogether name={camera.name} on={together} onChange={setTogether} disabled={saving} />}
      <div className="btn-row">
        <button className="btn btn--small" type="submit" disabled={saving || !spot || (ask && !together)}>
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button className="btn btn--small btn--secondary" type="button" onClick={onClose} disabled={saving}>{t('common.cancel')}</button>
      </div>
    </form>
  )
}

function toPhoto(cam: string, im: Img): LightboxPhoto {
  return {
    id: im.id,
    file_url: im.file_url as string,
    captured_at: im.captured_at,
    camera: cam,
    label: im.is_empty_frame ? t('cameras.noAnimal') : classLabel(im) || unnamed(im),
    notes_count: im.notes_count,
    // Where a hunter finds what the detector missed: a note keeps it (PhotoNotes).
    empty: im.is_empty_frame === true,
    species_id: im.species_id,
    fixed_by: im.fixed_by,
  }
}

/** The one line that matters over the photos: what the camera last saw, and when. */
function lastSeenLine(c: Camera, imgs: Img[]): string {
  // A frame the AI hasn't checked (or couldn't) is often grass: not "seen" until checked.
  const latest = imgs.find((im) => im.is_empty_frame !== true && !im.checking)
  if (latest) {
    const what = classLabel(latest) || unnamed(latest)
    return t('cameras.lastSeen', { what, ago: seenAgo(latest.captured_at) })
  }
  if (c.last_capture) return t('cameras.lastPhoto', { ago: seenAgo(c.last_capture) })
  return t('cameras.h.noPhotosYet')
}

const STRIP = 80
/** Photos a strip puts on the page at first, and adds each time it nears its end. */
const STRIP_FIRST = 16
// The most one reload asks for (the server's cap): a strip paged further back than
// this starts over at this many.
const STRIP_MAX = 300
const imagesPath = (camId: string, includeEmpty: boolean, after?: Img, limit = STRIP) =>
  `/cameras/${camId}/images?limit=${limit}&include_empty=${includeEmpty}${after
    ? `&before=${encodeURIComponent(after.captured_at)}&before_id=${encodeURIComponent(after.id)}` : ''}`

export default function Cameras() {
  // What this session last saw paints at once; the network replaces it (audit K-08).
  const [cameras, setCameras] = useState<Camera[]>(() => peek<Camera[]>('/cameras')?.data ?? [])
  const [images, setImages] = useState<Record<string, Img[]>>(() => Object.fromEntries(
    cameras.flatMap((c) => { const hit = peek<Img[]>(imagesPath(c.id, false)); return hit ? [[c.id, hit.data]] : [] }),
  ))
  const [showHidden, setShowHidden] = useState<Record<string, boolean>>({})
  const [syncing, setSyncing] = useState(false)
  // What the last check came to, so the line under the button reads as a
  // result and not a running commentary: a tick when photos came in, amber when
  // some did and a login needs a look, red when nothing could be fetched, quiet
  // otherwise. Good news clears itself after a moment; a problem stays.
  const [sync, setSync] = useState<SyncLine>({ state: 'idle', msg: '' })
  useEffect(() => {
    if (sync.state !== 'ok' && sync.state !== 'quiet') return
    const t = setTimeout(() => setSync({ state: 'idle', msg: '' }), 8000)
    return () => clearTimeout(t)
  }, [sync])
  const [err, setErr] = useState('')
  // The list on screen is what this session saw earlier, because the network didn't answer.
  const [savedCopy, setSavedCopy] = useState<Got<Camera[]> | null>(null)
  const [loading, setLoading] = useState(true)
  const [actionErr, setActionErr] = useState('')
  const [zoom, setZoom] = useState<Zoom | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  // Viewers look; only members and admins hide or keep photos (the server refuses them).
  const [writer, setWriter] = useState(() => (peekMe()?.role ?? 'viewer') !== 'viewer')
  useEffect(() => {
    let live = true
    whoAmI().then((me) => { if (live) setWriter(me.role !== 'viewer') }).catch(() => {})
    return () => { live = false }
  }, [])
  // Photos being marked empty/animal, held long enough to leave rather than
  // blink out when the strip reloads underneath them.
  const [flagging, setFlagging] = useState<Set<string>>(new Set())
  // The strip a moment before it changes shape. See toggleHidden.
  const [swapping, setSwapping] = useState<string | null>(null)
  // Only an admin can retire a camera.
  const [admin, setAdmin] = useState(() => peekMe()?.role === 'admin')
  useEffect(() => { whoAmI().then((me) => setAdmin(me.role === 'admin')).catch(() => {}) }, [])
  // Retiring asks first; a retired camera keeps its photos and can come back.
  const [confirmRetire, setConfirmRetire] = useState<string | null>(null)
  const [retiring, setRetiring] = useState<string | null>(null)
  // The card whose name is being changed, and what a rename came to, for a screen reader.
  const [renaming, setRenaming] = useState<string | null>(null)
  const [said, setSaid] = useState('')
  // The card whose camera is being moved to a new spot, or put at an earlier one's.
  const [moving, setMoving] = useState<string | null>(null)
  const [replacing, setReplacing] = useState<string | null>(null)
  /** Back to the card's "…", which opened the form or the question that just closed. */
  const backToMenu = (camId: string) => requestAnimationFrame(() => document.getElementById(`cam-more-${camId}`)?.focus())

  async function setRetired(c: Camera, next: boolean) {
    if (retiring) return
    setRetiring(c.id)
    setActionErr('')
    try {
      const r = await api<{ retired_at: string | null }>(`/cameras/${c.id}/retired`, {
        method: 'PATCH', body: JSON.stringify({ retired: next }),
      })
      setCameras((cs) => cs.map((x) => (x.id === c.id ? { ...x, retired_at: r.retired_at } : x)))
      setConfirmRetire(null)
      void loadCameras()
    } catch (e) {
      setActionErr(t('cameras.couldntSave', { why: (e as Error).message }))
    } finally {
      setRetiring(null)
    }
  }

  // Leaving the page drops the lists it was still asking for, so the next tab on a
  // thin link isn't queued behind them.
  const ctl = useRef<AbortController | null>(null)
  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController()
    return ctl.current.signal
  }

  // The newest request for each camera's strip: an older answer arriving late (a
  // slow first load, then "Show empty photos") must not overwrite it (audit C-16).
  const stripRequest = useRef<Record<string, number>>({})
  // Read when a strip is fetched, not when the fetch was set up: a refetch started
  // before the toggle still asks for what is on screen.
  const hiddenRef = useRef(showHidden)
  hiddenRef.current = showHidden
  // Whether each strip has older photos than it shows ("Show older photos"), and why
  // the last older page didn't come.
  const [older, setOlder] = useState<Record<string, boolean>>({})
  const [olderBusy, setOlderBusy] = useState<string | null>(null)
  const [olderErr, setOlderErr] = useState<Record<string, string>>({})
  const imagesRef = useRef(images)
  imagesRef.current = images
  // How many of each strip's photos are on the page. Four cameras of eighty photos
  // each were 320 thumbnails built on every visit, a quarter-second stall on a phone
  // and every one of them fetched; a strip shows a screenful and a bit, and more as
  // it is swiped towards its end (the photos themselves are all loaded: the viewer
  // pages through all of them).
  const [stripShown, setStripShown] = useState<Record<string, number>>({})
  const stripScrolled = (camId: string, el: HTMLElement, total: number) => {
    const shown = stripShown[camId] ?? STRIP_FIRST
    if (shown >= total || el.scrollLeft + el.clientWidth < el.scrollWidth - 600) return
    setStripShown((prev) => ({ ...prev, [camId]: shown + STRIP_FIRST }))
  }

  /** A camera's strip, again. As far back as it had been paged (a hide, a fix or a
   *  return to the app used to drop the older photos shown), or the first page. */
  async function loadImages(camId: string, includeEmpty = !!hiddenRef.current[camId], fresh = false) {
    const id = (stripRequest.current[camId] ?? 0) + 1
    stripRequest.current[camId] = id
    const shown = fresh ? 0 : imagesRef.current[camId]?.length ?? 0
    const limit = Math.min(STRIP_MAX, Math.max(STRIP, shown))
    const { data: imgs } = await getFresh<Img[]>(imagesPath(camId, includeEmpty, undefined, limit), { signal: signal() })
    if (stripRequest.current[camId] !== id) return
    setImages((prev) => ({ ...prev, [camId]: imgs }))
    setOlder((prev) => ({ ...prev, [camId]: imgs.length >= limit }))
  }

  /** The next page of a camera's strip, older than the last photo it shows. */
  async function loadOlder(camId: string) {
    const shown = images[camId]
    const last = shown?.[shown.length - 1]
    if (!last || olderBusy) return
    const id = stripRequest.current[camId] ?? 0
    setOlderBusy(camId)
    setOlderErr((prev) => ({ ...prev, [camId]: '' }))
    try {
      const more = await api<Img[]>(imagesPath(camId, !!hiddenRef.current[camId], last), { signal: signal(), timeoutMs: 20_000 })
      if (stripRequest.current[camId] !== id) return
      setImages((prev) => {
        const have = new Set((prev[camId] ?? []).map((im) => im.id))
        return { ...prev, [camId]: [...(prev[camId] ?? []), ...more.filter((im) => !have.has(im.id))] }
      })
      setOlder((prev) => ({ ...prev, [camId]: more.length >= STRIP }))
      // The page asked for comes on screen at once, where the strip was swiped to.
      setStripShown((prev) => ({ ...prev, [camId]: shown.length + STRIP_FIRST }))
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && stripRequest.current[camId] === id) {
        setOlderErr((prev) => ({ ...prev, [camId]: morePhotosFailed(e) }))
      }
    } finally {
      setOlderBusy(null)
    }
  }

  async function loadCameras() {
    setLoading(true)
    try {
      const got = await getFresh<Camera[]>('/cameras', { signal: signal() })
      const cams = got.data
      setCameras(cams)
      setSavedCopy(got.stale ? got : null)
      setErr('')
      try {
        await Promise.all(cams.map((c) => loadImages(c.id)))
      } catch (e) {
        // Of the saved list the line above it says there is no signal. "Cameras did not
        // load" over the cameras would be wrong: only photos not seen before are missing.
        if (!got.stale || !noAnswer(e)) throw e
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setErr((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCameras()
    return () => ctl.current?.abort()
  }, [])
  // Not with a photo open: the strip it pages through would change under it.
  useRefetchOnReturn(() => { if (!zoomRef.current) void loadCameras() })

  // Showing empties turns the scroll strip into a wrapped grid. A short fade
  // over the reflow hides the jump.
  function toggleHidden(camId: string) {
    const next = !showHidden[camId]
    setSwapping(camId)
    window.setTimeout(() => {
      setShowHidden((p) => ({ ...p, [camId]: next }))
      setOlderErr((prev) => ({ ...prev, [camId]: '' }))
      loadImages(camId, next, true).catch(() => setActionErr(t('cameras.couldntPhotos')))
      requestAnimationFrame(() => setSwapping(null))
    }, 110)
  }

  async function flag(camId: string, im: Img, isEmpty: boolean) {
    const imgId = im.id
    setActionErr('')
    setFlagging((s) => new Set(s).add(imgId))
    try {
      // The photo leaves while the write is in flight, so the strip does not
      // simply re-render minus one frame.
      await Promise.all([
        api(`/images/${imgId}/flag`, {
          method: 'POST',
          body: JSON.stringify({ is_empty: isEmpty }),
          timeoutMs: 20_000,
        }),
        new Promise((res) => setTimeout(res, 180)),
      ])
      // The card's counts follow at once; they used to stay as they were until a reload.
      recount(camId, kindOf(im), isEmpty ? 'empty' : 'animal')
      await loadImages(camId)
    } catch (e) {
      setActionErr(notSaved(e))
    }
    setFlagging((s) => {
      const n = new Set(s)
      n.delete(imgId)
      return n
    })
  }

  /** A photo moved from one count on its card to another. One not checked yet that
   *  is hidden was never one of the animal photos, so that count stays. */
  function recount(camId: string, from: Kind, to: Kind) {
    if (from === to) return
    const key = { animal: 'animal_count', unchecked: 'unchecked_count', empty: 'empty_count' } as const
    setCameras((cs) => cs.map((c) => {
      if (c.id !== camId) return c
      const n: Record<Kind, number> = {
        animal: c.animal_count ?? Math.max(0, c.image_count - c.empty_count),
        unchecked: c.unchecked_count ?? 0,
        empty: c.empty_count,
      }
      return { ...c, [key[from]]: Math.max(0, n[from] - 1), [key[to]]: n[to] + 1 }
    }))
  }

  // Fixes made in the viewer ("Wrong?"): that camera's strip and counts are asked
  // again once the viewer closes, so nothing moves under it while it is open.
  const fixedCams = useRef(new Set<string>())
  function photoFixed(id: string) {
    const camId = Object.keys(images).find((cam) => images[cam].some((im) => im.id === id))
    if (camId) fixedCams.current.add(camId)
  }
  function closeViewer() {
    setZoom(null)
    if (!fixedCams.current.size) return
    fixedCams.current.clear()
    void loadCameras()
  }

  // Ask for a fetch, then follow it to its end: the count as soon as the photos are
  // in, then the result. A check already running (the scheduled one) is followed the
  // same way, and nothing here spins for ever: past ten minutes it says it carries on.
  async function syncNow() {
    setSyncing(true)
    setSync({ state: 'running', msg: t('cameras.asking') })
    // A fetch summary started after this is this check's result; an older one isn't.
    let since = -Infinity
    try {
      const r = await api<{ status: string; since?: string | null; note?: string }>('/cameras/sync', { method: 'POST' })
      if (r.since) since = new Date(r.since).getTime() - 5000
      if (r.status === 'busy') setSync({ state: 'running', msg: t('cameras.already') })
      // Another job (Look for repeats, tonight's plan) holds the fetch up: it runs next.
      if (r.status === 'queued') setSync({ state: 'running', msg: r.note ?? t('cameras.otherJob') })
    } catch (e) {
      setSync({ state: 'error', msg: t('cameras.couldntStart', { why: (e as Error).message }) })
      setSyncing(false)
      return
    }
    const began = Date.now()
    let done = false
    let counted = false
    while (!done && Date.now() - began < 10 * 60_000) {
      await wait(Date.now() - began < 60_000 ? 2500 : 10_000)
      let s: SyncStatus
      try {
        s = await api<SyncStatus>('/cameras/sync/status')
      } catch {
        continue // no signal for a moment: keep following it
      }
      const ours = !s.started_at || new Date(s.started_at).getTime() >= since
      if (s.status === 'running') continue
      if (s.status === 'identifying') {
        if (!ours) continue
        const n = s.images_downloaded ?? 0
        if (n === 0) {
          // Nothing came in to look at: this is the result, whatever else the
          // detector is still working through.
          done = true
          setSync(resultLine(s))
        } else if (!counted) {
          counted = true
          setSync({ state: 'running', msg: t('cameras.lookingIn', { count: n }) })
          void loadCameras()
        }
        continue
      }
      done = true
      setSync(ours ? resultLine(s) : { state: 'quiet', msg: t('cameras.doneChecking') })
    }
    if (!done) setSync({ state: 'quiet', msg: t('cameras.stillGoing') })
    await loadCameras()
    setSyncing(false)
  }

  // Problems first: what stopped, then what needs a visit, then the ones that work,
  // each group in the order the server lists them. Retired cameras come last, one
  // line each, and only for an admin, who can bring one back.
  const live = cameras.filter((c) => !c.retired_at)
    .map((c, i) => ({ c, i, health: healthWords(c) }))
    .sort((a, b) => RANK[a.health.tone] - RANK[b.health.tone] || a.i - b.i)
  const retired = admin ? cameras.filter((c) => c.retired_at) : []
  // Spots an earlier camera stood at, with no camera now: one can be taken over.
  const spots = admin ? cameras.filter((c) => c.has_device === false) : []
  const attention = live.filter((x) => x.health.tone !== 'ok').length
  const problem = sync.state === 'warn' || sync.state === 'error'

  return (
    <div className="cam-page">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.cameras')}</h1>
          {live.length > 0 && (
            <p className="page-sub">
              {t('animals.cameras', { count: live.length })} · {attention > 0 ? t('cameras.needLook', { count: attention }) : t('cameras.allSending', { count: live.length })}
            </p>
          )}
        </div>
      </header>

      {/* The page's one action, and under it one line: what a check is doing or came
          to. Members and admins can ask; a viewer is told it happens by itself (E-09),
          and so is everyone while nothing is being checked, so the line never jumps. */}
      <div className="cam-sync">
        {writer && (
          <button type="button" className="btn btn--secondary cam-sync-btn" onClick={syncNow} disabled={syncing} aria-busy={syncing}>
            <ArrowsClockwiseIcon size={20} aria-hidden="true" />
            {syncing ? t('common.checking') : t('cameras.check')}
          </button>
        )}
        {sync.state === 'idle' && <p className="cam-sync-note" data-viewer-sync={writer ? undefined : true}>{t('cameras.every15')}</p>}
        <div className={`cam-sync-status cam-sync-status--${sync.state}${problem ? ` notice notice--${sync.state === 'error' ? 'danger' : 'warn'}` : ''}`} role="status" aria-live="polite">
          {sync.state === 'running' && <span className="spinner cam-sync-spinner" aria-hidden="true" />}
          {sync.state === 'ok' && <CheckCircleIcon size={20} aria-hidden="true" />}
          {sync.state === 'warn' && <WarningIcon size={20} aria-hidden="true" />}
          {sync.state === 'error' && <WarningCircleIcon size={20} aria-hidden="true" />}
          {sync.msg && (
            <div className="cam-sync-body">
              <span>{sync.msg}</span>
              {sync.logins && sync.state !== 'running' && (
                <div className="notice-actions">
                  <Link className="btn btn--small btn--inline btn--secondary cam-sync-link" to="/settings#accounts">{t('fresh.cameraLogins')}</Link>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {err && (
        <div className="notice notice--danger cam-msg cam-error" role="alert">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            {t('cameras.didntLoad', { why: err })}
            <div className="notice-actions">
              <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={loadCameras}>{t('common.tryAgain')}</button>
            </div>
          </div>
        </div>
      )}
      {savedCopy && !err && (
        <div className="notice cam-msg" role="status">
          <CloudSlashIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            {noAnswerWords(savedCopy.why)} {t('photos.savedCopy', { ago: ageLabel(savedCopy.at) })}
            <div className="notice-actions">
              <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={loadCameras}>{t('common.tryAgain')}</button>
            </div>
          </div>
        </div>
      )}
      {actionErr && (
        <div className="notice notice--danger cam-msg" role="alert">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            {actionErr}
            <div className="notice-actions">
              <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={() => { setActionErr(''); loadCameras() }}>{t('common.reload')}</button>
            </div>
          </div>
        </div>
      )}

      {/* The shape of the cards that are coming, so nothing moves when they arrive. */}
      {loading && cameras.length === 0 && (
        <div className="cam-list" role="status" aria-label={t('cameras.loading')}>
          <div className="skeleton skeleton--block cam-skeleton" />
          <div className="skeleton skeleton--block cam-skeleton" />
          <div className="skeleton skeleton--block cam-skeleton" />
        </div>
      )}
      {!loading && !err && cameras.length === 0 && (
        <div className="empty">
          <CameraIcon size={40} aria-hidden="true" />
          <h2 className="empty-title">{t('cameras.noneYet')}</h2>
          <p className="empty-text">{writer ? t('cameras.noneWriter') : t('cameras.noneViewer')}</p>
          {writer && <Link className="btn btn--inline" to="/settings#accounts">{t('cameras.openSettings')}</Link>}
        </div>
      )}

      <div className="cam-list">
        {live.map(({ c, health }) => {
          const hidden = !!showHidden[c.id]
          const imgs = (images[c.id] || []).filter((im) => im.file_url)
          const animalPhotos = c.animal_count ?? Math.max(0, c.image_count - c.empty_count)
          const unchecked = c.unchecked_count ?? 0
          const sdFull = c.sd_total_mb ? Math.round(((c.sd_used_mb ?? 0) / c.sd_total_mb) * 100) : null
          const planFull = c.photo_limit && c.photo_count != null ? (c.photo_count / c.photo_limit) * 100 : null
          // What the camera reports about itself: a bar each, amber when it is why to go. Open
          // on a card with something wrong; on one that works they are a line, and the bars
          // are in Details.
          const meters = (c.battery_pct != null || c.signal_pct != null || sdFull != null || c.photo_limit != null) && (
            <dl className="cam-meters">
              {c.battery_pct != null && <Meter label={t('cameras.battery')} value={pct(c.battery_pct)} fill={c.battery_pct} warn={c.battery_pct < 20} />}
              {c.signal_pct != null && <Meter label={t('cameras.signal')} value={pct(c.signal_pct)} fill={c.signal_pct} />}
              {sdFull != null && <Meter label={t('cameras.sd')} value={t('cameras.sdFull', { pct: sdFull })} fill={sdFull} />}
              {c.photo_limit != null && (
                <Meter
                  label={t('cameras.plan')}
                  value={c.photo_count != null ? t('cameras.planUsed', { n: fmtNumber(c.photo_count), of: fmtNumber(c.photo_limit) }) : t('cameras.planLimit', { of: fmtNumber(c.photo_limit) })}
                  fill={planFull ?? undefined}
                  warn={planFull != null && planFull >= 80}
                />
              )}
            </dl>
          )
          const working = health.tone === 'ok'
          const planLow = planFull != null && planFull >= 80
          const figures = [
            c.battery_pct != null && `${t('cameras.battery')} ${pct(c.battery_pct)}`,
            c.signal_pct != null && `${t('cameras.signal')} ${pct(c.signal_pct)}`,
          ].filter(Boolean).join(' · ')
          const menu = c.can_rename || (c.empty_count > 0 && !hidden) || admin
          return (
            <article key={c.id} className="card cam-card" aria-labelledby={`cam-name-${c.id}`}>
              <div className="cam-card-head">
                <div className="cam-card-title">
                  <h2 className="camera-name-title" id={`cam-name-${c.id}`}>{c.name}</h2>
                  <span className={`badge${health.tone === 'plain' ? '' : ` badge--${health.tone}`} cam-health`}>{health.label}</span>
                </div>
                {menu && (
                  <CardMenu id={`cam-more-${c.id}`} label={t('cameras.more', { name: c.name })}>{(close) => (
                    <>
                      {c.can_rename && (
                        <button type="button" onClick={() => { close(); setSaid(''); setConfirmRetire(null); setMoving(null); setReplacing(null); setRenaming(c.id) }}>
                          <PencilSimpleIcon size={20} aria-hidden="true" />{t('cameras.rename')}
                        </button>
                      )}
                      {admin && c.has_device && (
                        <button type="button" onClick={() => { close(); setSaid(''); setConfirmRetire(null); setRenaming(null); setReplacing(null); setMoving(c.id) }}>
                          <MapPinIcon size={20} aria-hidden="true" />{t('cameras.moved')}
                        </button>
                      )}
                      {admin && c.has_device && spots.length > 0 && (
                        <button type="button" onClick={() => { close(); setSaid(''); setConfirmRetire(null); setRenaming(null); setMoving(null); setReplacing(c.id) }}>
                          <SwapIcon size={20} aria-hidden="true" />{t('cameras.replaces')}
                        </button>
                      )}
                      {c.empty_count > 0 && !hidden && (
                        <button type="button" onClick={() => { close(); toggleHidden(c.id) }}>
                          <EyeIcon size={20} aria-hidden="true" />{t('cameras.showEmpty', { count: c.empty_count })}
                        </button>
                      )}
                      {admin && (
                        <button type="button" className="menu-danger" onClick={() => { close(); setRenaming(null); setMoving(null); setReplacing(null); setConfirmRetire(c.id) }}>
                          <ArchiveIcon size={20} aria-hidden="true" />{t('cameras.retire')}
                        </button>
                      )}
                    </>
                  )}</CardMenu>
                )}
              </div>

              {renaming === c.id && (
                <RenameForm
                  camera={c}
                  onSaved={(updated, words) => { setCameras((current) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item)); setSaid(words) }}
                  onClose={() => { setRenaming(null); backToMenu(c.id) }}
                />
              )}
              {moving === c.id && (
                <MovedForm camera={c} others={live.map((x) => x.c).filter((x) => x.has_device && x.id !== c.id)} onDone={(words) => { setMoving(null); setSaid(words); void loadCameras() }} onClose={() => { setMoving(null); backToMenu(c.id) }} />
              )}
              {replacing === c.id && (
                <ReplacesForm camera={c} spots={spots} onDone={(words) => { setReplacing(null); setSaid(words); void loadCameras() }} onClose={() => { setReplacing(null); backToMenu(c.id) }} />
              )}
              {confirmRetire === c.id && (
                <div className="notice notice--danger cam-note" role="alertdialog" aria-labelledby={`cam-retire-${c.id}`} aria-describedby={`cam-retire-text-${c.id}`}>
                  <ArchiveIcon size={20} aria-hidden="true" />
                  <div className="notice-body">
                    <strong className="notice-title" id={`cam-retire-${c.id}`}>{t('cameras.retireAsk', { name: c.name })}</strong>
                    <span className="notice-text" id={`cam-retire-text-${c.id}`}>{t('cameras.retireAskText')}</span>
                    <div className="notice-actions">
                      <button className="btn btn--small btn--inline btn--danger-solid" type="button" onClick={() => void setRetired(c, true)} disabled={retiring === c.id}>
                        {retiring === c.id ? t('common.saving') : t('cameras.retire')}
                      </button>
                      <button className="btn btn--small btn--inline btn--secondary" type="button" autoFocus onClick={() => { setConfirmRetire(null); backToMenu(c.id) }} disabled={retiring === c.id}>{t('common.cancel')}</button>
                    </div>
                  </div>
                </div>
              )}
              <HealthNote c={c} />
              <ClockNote c={c} />
              {!working && meters}
              <div className="cam-lines">
                <p className="cam-last-seen">{lastSeenLine(c, imgs)}</p>
                {working && (figures || planLow) && (
                  <p className="cam-figures">
                    {figures}
                    {planLow && <>{figures && ' · '}<strong className="cam-figure-low">{t('cameras.plan')} {t('cameras.planUsed', { n: fmtNumber(c.photo_count ?? 0), of: fmtNumber(c.photo_limit ?? 0) })}</strong></>}
                  </p>
                )}
              </div>
              {/* Empty photos on show: the strip is a grid to go through, with the way back on top. */}
              {hidden && (
                <div className="cam-review">
                  <p>{writer ? t('cameras.reviewHintWriter') : t('cameras.reviewHint')}</p>
                  <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={() => toggleHidden(c.id)} aria-pressed="true">{t('cameras.hideEmpty')}</button>
                </div>
              )}
              <div className={`cam-strip${hidden ? ' cam-strip--all' : ''}`} data-swapping={swapping === c.id || undefined}
                onScroll={hidden ? undefined : (e) => stripScrolled(c.id, e.currentTarget, imgs.length)}>
                {(hidden ? imgs : imgs.slice(0, stripShown[c.id] ?? STRIP_FIRST)).map((im) => {
                  const isEmpty = im.is_empty_frame === true
                  const leaving = flagging.has(im.id)
                  return (
                    <div key={im.id} className="cam-tile" data-leaving={leaving || undefined}>
                      <button
                        type="button"
                        className="cam-thumb"
                        data-empty={isEmpty || undefined}
                        aria-label={t('cameras.openPhoto', { name: c.name, what: isEmpty ? t('cameras.noAnimal').toLocaleLowerCase() : (classLabel(im) || unnamed(im)).toLocaleLowerCase() })}
                        onClick={() => setZoom({ camId: c.id, start: imgs.indexOf(im) })}
                      >
                        <img src={thumbUrl(im.id)} alt="" loading="lazy" decoding="async" draggable={false} />
                        <NoteMark count={im.notes_count} />
                        {/* A person kept, hid or renamed it: their word, not the detector's. */}
                        {im.reviewed && <span className="cam-reviewed" title={t('cameras.reviewed')}><UserCheckIcon size={14} weight="bold" aria-hidden="true" /></span>}
                        {hidden && isEmpty && im.animal_conf != null && im.animal_conf >= 0.05 && (
                          <span className="cam-tag">{t('cameras.maybe')}</span>
                        )}
                        {!isEmpty && im.label && <span className="cam-tag">{classLabel(im)}</span>}
                        {!isEmpty && !im.label && im.checking && (
                          <span className="cam-tag" data-checking={im.checking}>{unnamed(im)}</span>
                        )}
                      </button>
                      {hidden && writer && (
                        <button
                          type="button"
                          className="btn btn--small btn--secondary cam-flag"
                          onClick={() => flag(c.id, im, !isEmpty)}
                          disabled={leaving}
                          aria-label={isEmpty ? t('cameras.keepLabel') : t('cameras.hideLabel')}
                        >
                          {isEmpty ? t('cameras.keep') : t('cameras.hide')}
                        </button>
                      )}
                    </div>
                  )
                })}
                {/* More of the strip, where the strip ends. */}
                {older[c.id] && imgs.length > 0 && !hidden && (stripShown[c.id] ?? STRIP_FIRST) >= imgs.length && (
                  <button type="button" className="cam-older" onClick={() => loadOlder(c.id)} disabled={olderBusy === c.id}>
                    {olderBusy === c.id ? t('common.loading') : t('photos.older')}
                  </button>
                )}
                {imgs.length === 0 && (images[c.id] == null
                  ? <><span className="skeleton cam-thumb-skeleton" /><span className="skeleton cam-thumb-skeleton" /><span className="skeleton cam-thumb-skeleton" /></>
                  : <p className="cam-strip-empty">{hidden ? t('cameras.noPhotos') : t('photos.none') + (writer ? ` ${t('cameras.tapCheck')}` : '')}</p>)}
              </div>
              {olderErr[c.id] && older[c.id] && olderBusy !== c.id && <p className="field-error cam-older-err" role="alert">{olderErr[c.id]}</p>}
              {older[c.id] && imgs.length > 0 && hidden && (
                <button type="button" className="btn btn--secondary cam-older-all" onClick={() => loadOlder(c.id)} disabled={olderBusy === c.id}>
                  {olderBusy === c.id ? t('common.loading') : t('photos.older')}
                </button>
              )}

              {/* Never silently missing: photos it sent that are in no list, and why. */}
              {admin && !!c.not_shown?.hidden.length && (
                <p className="cam-held">
                  <Link to={`/photos?hidden=1&camera=${c.id}`}>
                    {t('cameras.heldHidden', { names: c.not_shown.hidden.map((h) => `${h.name} (${fmtNumber(h.count)})`).join(', ') })}
                  </Link>
                </p>
              )}
              {admin && !!c.not_shown?.no_file && (
                <p className="cam-held">{t('cameras.heldNoFile', { count: c.not_shown.no_file })}</p>
              )}
              <div className="cam-foot">
                {/* Every photo it has, without going along the strip for them. */}
                {imgs.length > 0 && !hidden && (
                  <Link className="cam-all" to={`/photos?camera=${encodeURIComponent(c.id)}`} aria-label={`${t('camSheet.seeAll')}: ${c.name}`}>
                    {t('camSheet.seeAll')}<CaretRightIcon size={16} aria-hidden="true" />
                  </Link>
                )}
                <details className="fold fold--quiet cam-details">
                  <summary>{t('problems.details')}</summary>
                  {working && meters}
                  <dl className="facts">
                    <div><dt>{t('cameras.lastCheckIn')}</dt><dd>{cap(c.last_report_at ? heardAgo(c.last_report_at) : t('cameras.never'))}</dd></div>
                    <div><dt>{t('nav.photos')}</dt><dd>{[t('cameras.withAnimals', { n: fmtNumber(animalPhotos) }), unchecked > 0 ? t('cameras.uncheckedN', { n: fmtNumber(unchecked) }) : '', c.empty_count > 0 ? t('cameras.emptyN', { n: fmtNumber(c.empty_count) }) : ''].filter(Boolean).join(', ')}</dd></div>
                    {c.upload_delay_min != null && <div><dt>{t('cameras.arrive')}</dt><dd>{delayWords(c.upload_delay_min)}</dd></div>}
                    {c.plan_name ? <div><dt>{t('cameras.planName')}</dt><dd>{c.plan_name}</dd></div> : null}
                    {c.photo_limit != null && c.cycle_end ? <div><dt>{t('cameras.planRenews')}</dt><dd>{fmtDate(c.cycle_end, { day: 'numeric', month: 'short' })}</dd></div> : null}
                    {c.model ? <div><dt>{t('cameras.model')}</dt><dd>{c.model}</dd></div> : null}
                  </dl>
                </details>
              </div>
            </article>
          )
        })}
      </div>

      {retired.length > 0 && (
        <section className="cam-retired" aria-labelledby="cam-retired-title">
          <h2 className="group-title" id="cam-retired-title">{t('cameras.retiredTitle')}</h2>
          <div className="group">
            {retired.map((c) => (
              <div key={c.id} className="row">
                <div className="row-main">
                  <span className="row-label camera-name-title">{c.name}</span>
                  <span className="row-sub cam-health">{c.retired_at ? t('cameras.retiredOn', { date: fmtDate(c.retired_at, { day: 'numeric', month: 'short' }) }) : t('cameras.h.retired')}</span>
                </div>
                <button className="btn btn--small btn--inline btn--secondary" type="button" onClick={() => void setRetired(c, false)} disabled={retiring === c.id}>
                  {t('cameras.bringBack')}
                </button>
              </div>
            ))}
          </div>
          <p className="group-note">{t('cameras.retiredNote')}</p>
        </section>
      )}
      <span className="sr-only" role="status">{said}</span>

      {zoom && <PhotoLightbox photos={(images[zoom.camId] || []).filter((im) => im.file_url)
        .map((im) => toPhoto(cameras.find((c) => c.id === zoom.camId)?.name ?? '', im))}
        start={zoom.start} backLabel={t('cameras.back')} onClose={closeViewer}
        hasMore={!!older[zoom.camId]} onNeedMore={() => void loadOlder(zoom.camId)} moreError={olderErr[zoom.camId]}
        onFixed={photoFixed}
        onNotesChange={(id, n) => setImages((prev) => Object.fromEntries(Object.entries(prev).map(([cam, imgs]) =>
          [cam, imgs.map((im) => (im.id === id ? { ...im, notes_count: n } : im))])))}
        onKept={(id) => {
          // Kept as an animal photo, as its Keep button would: the tile and the count follow.
          const camId = Object.keys(images).find((cam) => images[cam].some((im) => im.id === id))
          const was = camId ? images[camId].find((im) => im.id === id) : undefined
          setImages((prev) => Object.fromEntries(Object.entries(prev).map(([cam, imgs]) =>
            [cam, imgs.map((im) => (im.id === id ? { ...im, is_empty_frame: false, reviewed: true } : im))])))
          if (camId && was) recount(camId, kindOf(was), 'animal')
        }} />}
    </div>
  )
}
