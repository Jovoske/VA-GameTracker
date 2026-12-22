import { CameraIcon } from '@phosphor-icons/react/dist/csr/Camera'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { CompassIcon } from '@phosphor-icons/react/dist/csr/Compass'
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple'
import { EyeSlashIcon } from '@phosphor-icons/react/dist/csr/EyeSlash'
import { HardDrivesIcon } from '@phosphor-icons/react/dist/csr/HardDrives'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { KeyIcon } from '@phosphor-icons/react/dist/csr/Key'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple'
import { ScanIcon } from '@phosphor-icons/react/dist/csr/Scan'
import { SignOutIcon } from '@phosphor-icons/react/dist/csr/SignOut'
import { TranslateIcon } from '@phosphor-icons/react/dist/csr/Translate'
import { UserCircleIcon } from '@phosphor-icons/react/dist/csr/UserCircle'
import { UserPlusIcon } from '@phosphor-icons/react/dist/csr/UserPlus'
import { UsersIcon } from '@phosphor-icons/react/dist/csr/Users'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ageLabel, api, changePassword, noAnswer, peekMe, plainWords, signOut, whenLabel, whoAmI } from '../api'
import { confirmSignOut } from '../sits'
import { useOnServerLanguage } from '../hooks'
import LanguagePicker from '../components/LanguagePicker'
import { type Key, LANGS, fmtList, fmtNumber, lasted, t, tOr, tn, useLang } from '../i18n'
import AccessRequests from '../components/AccessRequests'
import NotificationSettings from '../components/NotificationSettings'
import { resetChoices } from '../components/PhotoFix'
import PhoneProblems from '../components/PhoneProblems'
import { BackupRows, type BackupStatus, DiskRow, type Disk, JobRows, type RestoreCheck, type ScheduledJob, ServerHealth, UpdateStatus, type VersionInfo, serverProblems } from '../components/ServerStatus'
import SettingsSection, { Said, say } from '../components/SettingsSection'
import { device, installed } from '../install'
import Toggle from '../components/Toggle'
import { InstallSteps, showWelcome } from '../components/Welcome'
import './settings.css'

type Status = {
  cameras: number
  images: number
  detections: number
  empty: number
  last_sync: { status: string; at: string | null } | null
  // Suntek (FTP or email) photos waiting to be imported and parked after failing;
  // null when this server has no Suntek spool.
  suntek: { ready: number | null; failed: number | null } | null
  ai?: AiStatus
  sex_pass?: SexStatus
  // Free space where the photos are kept. Null when unreadable.
  disk?: Disk | null
  // The nightly backup and the weekly restore test; null when never run here.
  backup?: BackupStatus | null
  restore_check?: RestoreCheck | null
  // The scheduled jobs (fetching photos, alerts, the plan), each with how its last run went.
  jobs?: ScheduledJob[] | null
}
/** The AI pass (app.ai.checking): its backlog, what it gave up on, why it stopped. */
type AiStatus = {
  waiting: number
  failed: number
  // Photos of the last month whose file never downloaded (older servers leave it out).
  lost?: number
  running_since: string | null
  last_run_at: string | null
  last_ok_at: string | null
  stopped: string | null
  last_error: string | null
  last_error_at: string | null
  // Where the whole story is on the server (pipeline.log).
  log_file?: string
}
/** The cloud stag/hind pass (app.ai.vision_sex). */
type SexStatus = {
  enabled: boolean
  running: boolean
  waiting: number
  last_run_at: string | null
  labelled: number | null
  stopped: string | null
  last_error: string | null
  last_error_at: string | null
}
type Species = {
  id: string
  common_name: string
  /** What the app calls it unless an admin names it otherwise. */
  default_name?: string
  huntable: boolean
  hidden: boolean
  is_priority: boolean
  // The big game the evening advice is for (boar, deer, mouflon, ibex): anything else
  // in the advice was switched on by an older build.
  big_game?: boolean
  detections: number
}
type Me = { id: string; email: string; role: string }
type UserRow = { id: string; email: string; role: string; is_you: boolean }
type CameraProvider = 'spypoint' | 'ubox' | 'nordic' | 'suntek_email' | 'suntek_ftp'
type ImportLimits = { interval: string; daily: string }
/** Whether a login still works, as the last fetch found it (app.ingestion.logins). */
type LoginStatus = {
  // busy: no fetch lately because a long job (the AI pass) holds the server.
  state: 'ok' | 'failing' | 'stale' | 'busy' | 'unknown' | 'off'
  error: string | null
  last_ok_at: string | null
  last_attempt_at: string | null
  // A new password would fix it (refused, signed out, unreadable), not a network blip.
  password_problem: boolean
  // Its cameras whose photos didn't come on the last fetch although the login worked.
  cameras_failing: number
  camera_error: string | null
}
type CamAccount = {
  id: string
  label: string
  username: string | null
  provider: CameraProvider
  owner: string | null
  // Added by someone since removed (their email): it kept fetching, and the admin
  // who removed them owns it now.
  added_by_removed?: string | null
  active: boolean
  // The estate's main SPYPOINT login, from the server's .env: shown, not removable here.
  primary: boolean
  cameras: number
  // Its first import is still running: `cameras` is what the provider listed.
  importing: boolean
  status: LoginStatus
  can_remove: boolean
  can_edit: boolean
  ubox_min_interval_seconds: number
  ubox_max_images_per_day: number
  last_import: {
    at: string | null
    status: string | null
    error: string | null
    downloaded: number
    interval_skipped: number
    daily_limit_skipped: number
    no_image: number
    failed: number
  } | null
}
// The fetch summary's status (app.ingestion.fetch), in words.
const fetchWords = (status: string) => tOr(`admin.fetch.${status}`, status)
const NUDGE_KEY = 'gs.settings.advice-nudge-done'

/** One short line on the AI pass for the folded section: what matters first. */
function aiSummary(ai: AiStatus): { text: string; warn: boolean } {
  if (ai.stopped) return { text: t('admin.ai.stopped'), warn: true }
  if (ai.failed > 0) return { text: t('admin.ai.failedN', { n: ai.failed }), warn: true }
  if (ai.waiting > 0) return { text: t('admin.ai.waitingN', { n: ai.waiting }), warn: false }
  return { text: t('admin.ai.allChecked'), warn: false }
}
const providerNames: Record<CameraProvider, string> = {
  spypoint: 'SPYPOINT',
  ubox: 'UBox Pro',
  nordic: 'Nordic Gamekeeper',
  suntek_email: 'Suntek · Email',
  suntek_ftp: 'Suntek · FTP / FTPS',
}
const providerName = (provider: CameraProvider | '') => provider ? providerNames[provider] : ''
const emptyCamera = (provider: CameraProvider | '' = '') => ({
  username: '', password: '', label: '', provider, interval: '60', daily: '500',
  host: '', port: provider === 'suntek_email' ? '993' : '21',
  folder: provider === 'suntek_email' ? 'INBOX' : '/', sender: '',
  transport: provider === 'suntek_email' ? 'imap_tls' : 'ftps', timezone: 'Europe/Helsinki',
})
const needsLook = (a: CamAccount) => a.active
  && (a.status.state === 'failing' || a.status.state === 'stale' || a.status.cameras_failing > 0)
/** "3 h", "2 d": how long. */
const forLabel = (iso: string) => lasted(iso)

/** One line on whether the login works, in words: what is wrong comes first. */
function loginLine(a: CamAccount): { text: string; warn: boolean } {
  const s = a.status
  if (!a.active) return { text: t('admin.login.copy'), warn: false }
  if (a.importing) return { text: t('admin.login.importing'), warn: false }
  const where = a.primary && s.password_problem ? ` ${t('admin.login.env')}` : ''
  if ((s.state === 'ok' || s.state === 'busy') && s.cameras_failing > 0) {
    return { text: `${t('admin.login.camerasFailing', { count: s.cameras_failing })} ${s.camera_error ?? ''}`.trim(), warn: true }
  }
  switch (s.state) {
    case 'failing':
      return { text: `${s.error ?? t('admin.login.lastFailed')}${where}`, warn: true }
    case 'stale':
      return {
        text: s.last_ok_at ? t('admin.login.staleFor', { time: forLabel(s.last_ok_at) }) : t('admin.login.staleYet'),
        warn: true,
      }
    case 'busy':
      return { text: t('admin.login.busy'), warn: false }
    case 'ok':
      return { text: t('admin.login.working', { ago: s.last_ok_at ? ageLabel(s.last_ok_at) : t('time.justNow') }), warn: false }
    default:
      return { text: t('admin.login.notYet'), warn: false }
  }
}

function UboxImportFields({
  prefix, limits, onChange, disabled,
}: {
  prefix: string
  limits: ImportLimits
  onChange: (limits: ImportLimits) => void
  disabled: boolean
}) {
  return (
    <fieldset disabled={disabled}>
      <legend>{t('admin.limits')}</legend>
      <div className="set-pair">
        <div className="field">
          <label className="field-label" htmlFor={`${prefix}-interval`}>{t('admin.minGap')}</label>
          <input id={`${prefix}-interval`} className="input" type="number" inputMode="numeric"
            min={10} max={3600} step={1} required value={limits.interval}
            aria-describedby={`${prefix}-help`}
            onChange={(e) => onChange({ ...limits, interval: e.target.value })} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${prefix}-daily`}>{t('admin.maxDay')}</label>
          <input id={`${prefix}-daily`} className="input" type="number" inputMode="numeric"
            min={1} max={5000} step={1} required value={limits.daily}
            aria-describedby={`${prefix}-help`}
            onChange={(e) => onChange({ ...limits, daily: e.target.value })} />
        </div>
      </div>
      <p id={`${prefix}-help`} className="field-hint">{t('admin.limitsHelp')}</p>
    </fieldset>
  )
}

/** A short answer under a form: what it did, or why it didn't. */
function Answer({ text, err = false }: { text: string; err?: boolean }) {
  return (
    <div className={`notice set-msg${err ? ' notice--danger' : ''}`} role={err ? 'alert' : 'status'}>
      {err && <WarningIcon size={20} aria-hidden="true" />}
      <div className="notice-body"><span className="notice-text">{text}</span></div>
    </div>
  )
}

/**
 * An animal's name in the app, which an admin can change: "Hare" for the hares and
 * rabbits the model can't tell apart, on an estate that has no rabbits. Every list,
 * chip, alert and gallery uses it. Tap the name to change it; "Use the app's name"
 * goes back to the one it started with. The row's switch and Hide sit beside it.
 */
function SpeciesRow({ sp, admin, busy, onSaved, onToggle, onHide }: {
  sp: Species
  admin: boolean
  busy: boolean
  onSaved: (s: Species) => void
  onToggle: () => void
  onHide: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(sp.common_name)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const field = `species-name-${sp.id}`

  async function save(name: string | null) {
    if (saving) return
    const clean = name === null ? null : name.replace(/\s+/g, ' ').trim()
    if (clean !== null && !clean) { setErr(t('cameras.typeName')); return }
    if (clean === sp.common_name) { setEditing(false); return }
    setSaving(true)
    setErr('')
    try {
      const r = await api<Species>(`/species/${sp.id}`, { method: 'PATCH', body: JSON.stringify({ common_name: clean }), timeoutMs: 20_000 })
      // The photo viewer's "Wrong?" list offers it by its new name from now on.
      resetChoices()
      onSaved({ ...sp, common_name: r.common_name, default_name: r.default_name ?? sp.default_name })
      setEditing(false)
    } catch (e) {
      const x = e as Error & { offline?: boolean; timeout?: boolean }
      setErr(x.offline ? t('admin.nameNoSignal') : x.timeout ? t('admin.nameNoAnswer') : t('admin.nameFailed', { why: x.message }))
    } finally {
      setSaving(false)
    }
  }

  const seen = <span className="row-sub">{t('alertsSet.sightings', { count: sp.detections })}</span>
  return (
    <div>
      <div className="set-item" data-off={!sp.huntable || undefined}>
        {admin ? (
          <button type="button" className="species-name" aria-expanded={editing}
            aria-label={t('cameras.renameNamed', { name: sp.common_name })}
            onClick={() => { setDraft(sp.common_name); setErr(''); setEditing(!editing) }}>
            <span className="row-label">{sp.common_name}<PencilSimpleIcon size={14} aria-hidden="true" /></span>
            {seen}
          </button>
        ) : (
          <div className="row-main"><span className="row-label">{sp.common_name}</span>{seen}</div>
        )}
        {admin ? (
          <>
            <button type="button" className="icon-btn" disabled={busy}
              aria-label={t('admin.hideLabel', { name: sp.common_name })} title={t('admin.hideLabel', { name: sp.common_name })}
              onClick={onHide}>
              <EyeSlashIcon size={20} aria-hidden="true" />
            </button>
            <Toggle on={sp.huntable} disabled={busy} onChange={onToggle} label={t('admin.inAdviceOf', { name: sp.common_name })} />
          </>
        ) : (
          <span className="row-value">{sp.huntable ? t('admin.inAdvice') : t('common.off')}</span>
        )}
      </div>
      {editing && (
        <form className="species-edit" aria-busy={saving} onSubmit={(e) => { e.preventDefault(); void save(draft) }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !saving) { e.preventDefault(); setEditing(false) } }}>
          <div className="field">
            <label htmlFor={field} className="field-label">{t('admin.nameFor', { name: sp.common_name })}</label>
            <input id={field} className="input" value={draft} maxLength={40} autoFocus disabled={saving} enterKeyHint="done"
              aria-invalid={!!err} onChange={(e) => { setDraft(e.target.value); setErr('') }} />
            {err && <p className="field-error" role="alert">{err}</p>}
          </div>
          <div className="set-actions">
            <button type="submit" className="btn btn--small btn--inline" disabled={saving}>{saving ? t('common.saving') : t('common.save')}</button>
            <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={saving} onClick={() => setEditing(false)}>{t('common.cancel')}</button>
            {sp.default_name && sp.default_name !== sp.common_name && (
              <button type="button" className="btn btn--quiet btn--small btn--inline" disabled={saving} onClick={() => void save(null)}>
                {t('admin.appName', { name: sp.default_name })}
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  )
}

/** Anything in System the owner should act on: shown beside its heading when folded. */
function systemNeedsLook(s: Status): boolean {
  return serverProblems(s) > 0
}

/** A login's state as a badge on its name: working, or needs a look. */
function loginBadge(a: CamAccount): JSX.Element | null {
  if (!a.active) return <span className="badge">{t('common.off')}</span>
  if (a.importing) return null
  if (needsLook(a)) return <span className="badge badge--warn">{t('admin.needsLook')}</span>
  if (a.status.state === 'ok' || a.status.state === 'busy') return <span className="badge badge--ok">{t('set.working')}</span>
  return null
}

const warnBadge = (text: string) => <span className="badge badge--warn">{text}</span>

export default function Admin() {
  const nav = useNavigate()
  const lang = useLang()
  const [version, setVersion] = useState<VersionInfo | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const [sexMsg, setSexMsg] = useState('')
  const [sexBusy, setSexBusy] = useState(false)
  const [retryBusy, setRetryBusy] = useState(false)
  const [retryMsg, setRetryMsg] = useState('')
  const [nudgeGone, setNudgeGone] = useState(() => {
    try { return localStorage.getItem(NUDGE_KEY) === '1' } catch { return false }
  })
  const [species, setSpecies] = useState<Species[]>([])
  // Whether the list has come: an empty one is "no animals yet", not "Loading…" (D-13).
  const [speciesLoaded, setSpeciesLoaded] = useState(false)
  const [speciesErr, setSpeciesErr] = useState('')
  const [savingId, setSavingId] = useState<string | null>(null)
  const [me, setMe] = useState<Me | null>(() => peekMe())
  const [users, setUsers] = useState<UserRow[]>([])
  const [newUser, setNewUser] = useState({ email: '', password: '', role: 'member' })
  const [userMsg, setUserMsg] = useState('')
  // One add or removal at a time: a second tap on a slow link used to send it twice,
  // and the second answer said it had failed (audit D-24).
  const [userBusy, setUserBusy] = useState(false)
  const [accounts, setAccounts] = useState<CamAccount[]>([])
  const [newAcct, setNewAcct] = useState(emptyCamera)
  const acctSubmitting = useRef(false)
  const inbox = newAcct.provider === 'suntek_email' || newAcct.provider === 'suntek_ftp'
  const [acctMsg, setAcctMsg] = useState('')
  const [acctBusy, setAcctBusy] = useState(false)
  const [editingLimits, setEditingLimits] = useState<(ImportLimits & { id: string }) | null>(null)
  const [limitsBusy, setLimitsBusy] = useState(false)
  // A login's password being typed in again (it changed, or can't be read here).
  const [reentering, setReentering] = useState<{ id: string; password: string } | null>(null)
  const [reenterBusy, setReenterBusy] = useState(false)
  const [reenterMsg, setReenterMsg] = useState<{ id: string; text: string } | null>(null)
  const importPoll = useRef<number | null>(null)
  const [pw, setPw] = useState({ current: '', next: '', again: '' })
  const [pwMsg, setPwMsg] = useState<{ text: string; err: boolean } | null>(null)
  const [pwTried, setPwTried] = useState(false)
  const [pwBusy, setPwBusy] = useState(false)
  // Only an admin changes the animals, the people and the server's own settings; the
  // server refuses anyone else, so nobody else is offered them (audit D-12, I-15).
  const admin = me?.role === 'admin'
  const viewer = me?.role === 'viewer'

  async function runSexPass() {
    setSexBusy(true)
    try {
      const r = await api<{ note?: string }>('/admin/sex-pass', { method: 'POST' })
      setSexMsg(r.note || t('admin.started'))
      loadStatus()
    } catch (e) {
      setSexMsg((e as Error).message)
    }
    setSexBusy(false)
  }

  function loadStatus() {
    api<Status>('/admin/status').then(setStatus).catch(() => {})
  }

  async function retryFailed() {
    setRetryBusy(true)
    try {
      const r = await api<{ note: string }>('/admin/ai/retry', { method: 'POST' })
      setRetryMsg(r.note)
      loadStatus()
    } catch (e) {
      setRetryMsg((e as Error).message)
    }
    setRetryBusy(false)
  }

  // Once, for the animals an older build put in the advice (dogs, sheep, birds…).
  async function adviceGameOnly(list: Species[]) {
    setSavingId('nudge')
    try {
      for (const sp of list) {
        await api(`/species/${sp.id}`, { method: 'PATCH', body: JSON.stringify({ huntable: false }) })
        setSpecies((all) => all.map((x) => (x.id === sp.id ? { ...x, huntable: false } : x)))
      }
      dismissNudge()
    } catch (e) {
      say((e as Error).message, 'err')
    }
    setSavingId(null)
  }

  function dismissNudge() {
    setNudgeGone(true)
    try { localStorage.setItem(NUDGE_KEY, '1') } catch { /* private window: asks again next time */ }
  }

  useEffect(() => {
    loadSpecies()
    whoAmI().then(setMe).catch(() => {})
    api<CamAccount[]>('/camera-accounts').then(setAccounts).catch(() => {})
    return () => { if (importPoll.current) window.clearTimeout(importPoll.current) }
  }, [])
  // The admin-only parts, once it is known this is an admin: nobody else is answered.
  useEffect(() => {
    if (!admin) return
    api<VersionInfo>('/admin/version').then(setVersion).catch(() => {})
    loadStatus()
    api<UserRow[]>('/users').then(setUsers).catch(() => {})
  }, [admin])
  // A language picked above reached the server: the animals' names, the logins'
  // states and the AI's status come again in it.
  useOnServerLanguage(() => {
    loadSpecies()
    api<CamAccount[]>('/camera-accounts').then(setAccounts).catch(() => {})
    if (admin) loadStatus()
  })

  // A login just added imports in the background: look again every few seconds, for
  // two minutes at most, so its cameras and "Working" show without a reload.
  function followImport(tries = 24) {
    if (importPoll.current) window.clearTimeout(importPoll.current)
    importPoll.current = window.setTimeout(async () => {
      try {
        const list = await api<CamAccount[]>('/camera-accounts')
        setAccounts(list)
        if (tries > 1 && list.some((a) => a.importing)) followImport(tries - 1)
      } catch {
        if (tries > 1) followImport(tries - 1)
      }
    }, 5000)
  }

  async function reenterPassword() {
    if (!reentering || !reentering.password) return
    setReenterBusy(true)
    setReenterMsg(null)
    const { id } = reentering
    try {
      const r = await api<{ note: string }>(`/camera-accounts/${id}/password`, {
        method: 'PUT',
        body: JSON.stringify({ password: reentering.password }),
      })
      setReentering(null)
      setAccounts(await api<CamAccount[]>('/camera-accounts'))
      setReenterMsg({ id, text: r.note })
    } catch (e) {
      setReenterMsg({ id, text: (e as Error).message })
    } finally {
      setReenterBusy(false)
    }
  }

  // Its own failure, in words: a swallowed one left the list on "Loading…" for good (audit I-10).
  function loadSpecies() {
    setSpeciesErr('')
    api<Species[]>('/species', { timeoutMs: 20_000 })
      .then((list) => { setSpecies(list); setSpeciesLoaded(true) })
      .catch((e) => setSpeciesErr((e as Error).message))
  }

  async function addUser() {
    if (userBusy) return
    setUserBusy(true)
    setUserMsg('')
    const email = newUser.email.trim()
    try {
      await api('/users', { method: 'POST', body: JSON.stringify({ ...newUser, email }), timeoutMs: 20_000 })
      setNewUser({ email: '', password: '', role: 'member' })
      setUserMsg(t('admin.added', { email }))
      setUsers(await api<UserRow[]>('/users'))
    } catch (e) {
      setUserMsg(noAnswer(e) === 'timeout'
        ? t('admin.maybeAdded')
        : t('admin.notAdded', { email, why: (e as Error).message }))
    } finally {
      setUserBusy(false)
    }
  }

  async function delUser(u: UserRow) {
    if (userBusy) return
    if (!window.confirm(t('admin.removeUser', { email: u.email }))) return
    setUserBusy(true)
    setUserMsg('')
    try {
      const r = await api<{ note: string; camera_logins_moved: number }>(`/users/${u.id}`, { method: 'DELETE', timeoutMs: 20_000 })
      setUserMsg(r.note)
      setUsers(await api<UserRow[]>('/users'))
      if (r.camera_logins_moved) setAccounts(await api<CamAccount[]>('/camera-accounts'))
    } catch (e) {
      setUserMsg((e as Error).message)
    } finally {
      setUserBusy(false)
    }
  }

  async function addAccount() {
    if (acctSubmitting.current || !newAcct.provider) return
    acctSubmitting.current = true
    setAcctMsg('')
    setAcctBusy(true)
    try {
      const r = await api<{ note?: string }>('/camera-accounts', {
        method: 'POST',
        body: JSON.stringify({
          username: newAcct.username,
          password: newAcct.password,
          label: newAcct.label || null,
          provider: newAcct.provider,
          ...(newAcct.provider === 'ubox' ? {
            ubox_min_interval_seconds: Number(newAcct.interval),
            ubox_max_images_per_day: Number(newAcct.daily),
          } : {}),
          ...(inbox ? { connection: {
            host: newAcct.host.trim(), port: Number(newAcct.port), folder: newAcct.folder.trim(),
            transport: newAcct.transport, sender: newAcct.sender.trim(), timezone: newAcct.timezone.trim(),
          } } : {}),
        }),
      })
      setNewAcct(emptyCamera())
      setAcctMsg(r.note || t('admin.addedShort'))
      try {
        setAccounts(await api<CamAccount[]>('/camera-accounts'))
      } catch {
        setAcctMsg(`${r.note || t('admin.addedShort')} ${t('cameraSetup.refreshPending')}`)
      }
      followImport()
    } catch (e) {
      setAcctMsg((e as Error).message)
    }
    acctSubmitting.current = false
    setAcctBusy(false)
  }

  async function saveImportLimits() {
    if (!editingLimits) return
    setAcctMsg('')
    setLimitsBusy(true)
    try {
      const r = await api<{ note: string }>(`/camera-accounts/${editingLimits.id}/import-settings`, {
        method: 'PATCH',
        body: JSON.stringify({
          ubox_min_interval_seconds: Number(editingLimits.interval),
          ubox_max_images_per_day: Number(editingLimits.daily),
        }),
      })
      setAccounts(await api<CamAccount[]>('/camera-accounts'))
      setEditingLimits(null)
      setAcctMsg(r.note)
    } catch (e) {
      setAcctMsg((e as Error).message)
    } finally {
      setLimitsBusy(false)
    }
  }

  async function delAccount(a: CamAccount) {
    if (!window.confirm(t('admin.removeLogin', { label: a.label }))) return
    setAcctMsg('')
    try {
      await api(`/camera-accounts/${a.id}`, { method: 'DELETE' })
      setAccounts(await api<CamAccount[]>('/camera-accounts'))
    } catch (e) {
      setAcctMsg((e as Error).message)
    }
  }

  // One change at a time: a second tap used to report "That is not your current
  // password" after the first had changed it (audit D-24).
  async function changePw() {
    if (pwBusy) return
    // The new one typed twice, so a slip of the thumb doesn't lock anyone out.
    setPwTried(true)
    if (pw.next !== pw.again) return
    setPwBusy(true)
    setPwMsg(null)
    try {
      const note = await changePassword(pw.current, pw.next)
      setPw({ current: '', next: '', again: '' })
      setPwTried(false)
      setPwMsg({ text: note, err: false })
    } catch (e) {
      setPwMsg(noAnswer(e) === 'timeout'
        ? { text: t('admin.pwMaybe'), err: false }
        : { text: t('admin.pwNot', { why: (e as Error).message }), err: true })
    } finally {
      setPwBusy(false)
    }
  }

  async function toggleSpecies(s: Species) {
    const next = !s.huntable
    setSavingId(s.id)
    setSpecies((list) => list.map((x) => (x.id === s.id ? { ...x, huntable: next } : x)))
    try {
      await api(`/species/${s.id}`, { method: 'PATCH', body: JSON.stringify({ huntable: next }) })
      say(t('common.saved'))
    } catch (e) {
      // Back as it was, and why: a switch that just flips back reads as a bug.
      setSpecies((list) => list.map((x) => (x.id === s.id ? { ...x, huntable: !next } : x)))
      say(t('admin.spNotChanged', { name: s.common_name, why: (e as Error).message }), 'err')
    }
    setSavingId(null)
  }

  // Hidden animals (rabbits) leave the whole app: photos, counts, alerts, advice. Asked
  // first: it sits beside the advice switch, and a gloved miss hid an animal for
  // everyone (audit I-16).
  async function hideSpecies(s: Species, hidden: boolean) {
    if (hidden && !window.confirm(t('admin.hideConfirm', { name: s.common_name }))) return
    setSavingId(s.id)
    const before = s
    setSpecies((list) => list.map((x) => (x.id === s.id ? { ...x, hidden, huntable: hidden ? false : x.huntable } : x)))
    try {
      await api(`/species/${s.id}`, { method: 'PATCH', body: JSON.stringify({ hidden }) })
      resetChoices()
      say(t('common.saved'))
    } catch (e) {
      setSpecies((list) => list.map((x) => (x.id === s.id ? before : x)))
      say(t('admin.spNotChanged', { name: s.common_name, why: (e as Error).message }), 'err')
    }
    setSavingId(null)
  }

  const rows: [Key, number][] = status
    ? [
        ['nav.cameras', status.cameras],
        ['nav.photos', status.images],
        ['admin.spotted', status.detections],
        ['admin.emptySkipped', status.empty],
      ]
    : []

  const shown = species.filter((s) => !s.hidden)
  const notGame = shown.filter((s) => s.huntable && s.big_game === false)
  const hiddenOnes = species.filter((s) => s.hidden)
  const onCount = shown.filter((s) => s.huntable).length
  const loginsToLook = accounts.filter(needsLook).length
  const versionLook = !!version && (version.deploy?.late || (!!version.deploy?.failed && version.deploy.failed.commit !== version.deploy.running))
  const pwMismatch = pwTried && pw.again !== '' && pw.next !== pw.again

  function leave() {
    if (!confirmSignOut()) return
    signOut()
    nav('/login')
  }

  return (
    <div className="settings">
      <header className="page-head"><div className="page-head-text"><h1 className="page-title">{t('nav.settings')}</h1></div></header>

      {/* ── Account ── who this is first, sign out last. */}
      <h2 className="group-title">{t('set.account')}</h2>
      <div className="group set-group" id="account">
        <div className="row set-id">
          <span className="row-icon" aria-hidden="true"><UserCircleIcon size={20} /></span>
          <div className="row-main">
            <span className="row-sub">{t('admin.signedInAs')}</span>
            {/* Too long for the row, an address breaks after its @, not mid-word. */}
            <span className="row-label">{me ? <>{me.email.split('@')[0]}@<wbr />{me.email.split('@').slice(1).join('@')}</> : <span className="skeleton skeleton--text set-name-wait" />}</span>
          </div>
          {me && <span className="badge badge--plain">{tOr(`role.${me.role}Cap`, me.role)}</span>}
        </div>

        <SettingsSection id="language" icon={<TranslateIcon size={20} />} title={t('lang.title')} summary={LANGS.find((l) => l.code === lang)?.name}>
          <LanguagePicker onSaid={say} />
        </SettingsSection>

        <SettingsSection id="password" icon={<KeyIcon size={20} />} title={t('login.password')}>
          <form className="set-form" onSubmit={(e) => { e.preventDefault(); void changePw() }} aria-busy={pwBusy} noValidate>
            <div className="field">
              <label className="field-label" htmlFor="pw-current">{t('admin.currentPw')}</label>
              <input id="pw-current" className="input" type="password" value={pw.current} disabled={pwBusy}
                onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" enterKeyHint="next" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="pw-new">{t('admin.newPw')}</label>
              <input id="pw-new" className="input" type="password" value={pw.next} disabled={pwBusy} aria-describedby="pw-new-hint"
                onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" enterKeyHint="next" />
              <p id="pw-new-hint" className="field-hint">{t('set.pwHint')}</p>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="pw-again">{t('set.pwAgain')}</label>
              <input id="pw-again" className="input" type="password" value={pw.again} disabled={pwBusy} aria-invalid={pwMismatch}
                onChange={(e) => setPw({ ...pw, again: e.target.value })} autoComplete="new-password" enterKeyHint="done" />
              {pwMismatch && <p className="field-error" role="alert">{t('set.pwMismatch')}</p>}
            </div>
            <button className="btn" type="submit" disabled={pwBusy || !pw.current || pw.next.length < 8 || !pw.again}>
              {pwBusy ? t('admin.changing') : t('admin.changePw')}
            </button>
          </form>
          {pwMsg && <Answer text={pwMsg.text} err={pwMsg.err} />}
        </SettingsSection>

        {/* On a phone, in the browser: how to have it as an app, whatever was said to
            the card on Tonight. */}
        {device() !== 'other' && !installed() && (
          <SettingsSection id="install" icon={<DownloadSimpleIcon size={20} />} title={t('install.title')}>
            <div className="set-install"><InstallSteps /></div>
          </SettingsSection>
        )}

        {/* The welcome a first sign-in gave, for anyone who wants it again. */}
        <button type="button" className="row" data-welcome="again" onClick={showWelcome}>
          <span className="row-icon" aria-hidden="true"><CompassIcon size={20} /></span>
          <span className="row-main"><span className="row-label">{t('welcome.again')}</span></span>
          <span className="row-chevron" aria-hidden="true"><CaretRightIcon size={18} /></span>
        </button>

        <button type="button" className="row row--danger" onClick={leave}>
          <span className="row-icon" aria-hidden="true"><SignOutIcon size={20} /></span>
          <span className="row-main"><span className="row-label">{t('nav.signOut')}</span></span>
        </button>
      </div>

      {/* ── Alerts ── what this phone is told, and when. */}
      <h2 className="group-title">{t('set.alerts')}</h2>
      <div className="group set-group">
        <NotificationSettings />
      </div>

      {/* ── Hunting ── the animals the evening advice is about. */}
      <h2 className="group-title">{t('set.hunting')}</h2>
      <div className="group set-group">
        <SettingsSection id="advice" icon={<PawPrintIcon size={20} />} title={t('admin.advice')}
          summary={species.length > 0 ? t('admin.adviceOn', { n: onCount, count: shown.length }) : undefined}>
          {admin || !me ? (
            <p className="set-hint">{t('admin.adviceHint')}{admin ? ` ${t('admin.adviceRename')}` : ''}</p>
          ) : (
            <p className="set-hint" data-readonly="advice">{t('admin.adviceReadonly')}</p>
          )}
          {!nudgeGone && admin && notGame.length > 0 && (
            <div className="notice notice--warn set-nudge" data-nudge role="status">
              <WarningIcon size={20} aria-hidden="true" />
              <div className="notice-body">
                <span className="notice-text">{t('admin.nudge', { count: notGame.length, names: fmtList(notGame.map((sp) => sp.common_name)) })}</span>
                <div className="notice-actions">
                  <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={savingId === 'nudge'} onClick={() => adviceGameOnly(notGame)}>
                    {savingId === 'nudge' ? t('admin.turningOff') : t('admin.turnOff')}
                  </button>
                  <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={dismissNudge}>{t('admin.keepThem')}</button>
                </div>
              </div>
            </div>
          )}
          {species.length === 0 ? (
            speciesErr ? (
              <div className="notice notice--danger" role="alert">
                <WarningIcon size={20} aria-hidden="true" />
                <div className="notice-body">
                  <span className="notice-text">{t('admin.couldntAnimals', { why: speciesErr })}</span>
                  <div className="notice-actions">
                    <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={loadSpecies}>{t('common.tryAgain')}</button>
                  </div>
                </div>
              </div>
            ) : speciesLoaded ? (
              <p className="set-hint" data-species="none">{t('admin.noAnimals')}</p>
            ) : (
              <div className="set-wait" aria-hidden="true"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
            )
          ) : (
            <div className="set-list">
              {shown.map((s) => (
                <SpeciesRow key={s.id} sp={s} admin={admin} busy={savingId === s.id}
                  onSaved={(next) => setSpecies((list) => list.map((x) => (x.id === next.id ? next : x)))}
                  onToggle={() => toggleSpecies(s)} onHide={() => hideSpecies(s, true)} />
              ))}
            </div>
          )}
          {hiddenOnes.length > 0 && (
            <>
              <h4 className="set-sub">{t('admin.hiddenEverywhere')}</h4>
              <div className="set-list">
                {hiddenOnes.map((s) => (
                  <div key={s.id} className="set-item" data-off>
                    <div className="row-main"><span className="row-label">{s.common_name}</span></div>
                    {admin && <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={savingId === s.id}
                      aria-label={t('admin.showAgainLabel', { name: s.common_name })} onClick={() => hideSpecies(s, false)}>
                      {t('admin.showAgain')}
                    </button>}
                  </div>
                ))}
              </div>
            </>
          )}
        </SettingsSection>

      </div>

      {/* ── Cameras ── the logins their photos come through. */}
      <h2 className="group-title">{t('set.cameras')}</h2>
      <div className="group set-group">
        <SettingsSection id="accounts" icon={<CameraIcon size={20} />} title={t('fresh.cameraLogins')}
          summary={loginsToLook > 0 ? warnBadge(t('admin.needAttention', { count: loginsToLook }))
            : accounts.length > 0 ? t('admin.logins', { count: accounts.length }) : undefined}>
          <p className="set-hint">{t('admin.loginsHint')}</p>
          {accounts.length > 0 && (
            <div className="set-list">
              {accounts.map((a) => {
                const line = loginLine(a)
                const owner = a.primary ? t('admin.estatesOwn') : a.added_by_removed ? '' : a.owner ? t('admin.addedBy', { name: a.owner }) : ''
                return (
                  <div key={a.id} className="login" data-login={a.id}>
                    <div className="login-head">
                      <div className="row-main">
                        <span className="login-name">{a.label}</span>
                        <span className="login-meta">
                          <span>{providerName(a.provider)}</span>
                          {` · ${t('animals.cameras', { count: a.cameras })}`}{owner ? ` · ${owner}` : ''}
                        </span>
                      </div>
                      {loginBadge(a)}
                    </div>
                    {a.added_by_removed && (
                      <p className="login-fact" data-removed-owner>
                        {a.owner ? t('admin.removedOwnerNow', { name: a.added_by_removed, owner: a.owner }) : t('admin.removedOwner', { name: a.added_by_removed })}
                      </p>
                    )}
                    <div className="login-status" data-state={a.importing ? 'importing' : a.status.state} role={line.warn ? 'alert' : undefined}>
                      {line.text}
                    </div>
                    {a.provider === 'ubox' && editingLimits?.id !== a.id && (
                      <p className="login-fact">{t('admin.perCamera', { s: a.ubox_min_interval_seconds, n: a.ubox_max_images_per_day })}</p>
                    )}
                    {a.provider === 'ubox' && a.last_import && (
                      <p className="login-fact">
                        {t('admin.lastImport', {
                          when: a.last_import.at ? ` (${whenLabel(a.last_import.at, true)})` : '',
                          added: a.last_import.downloaded, close: a.last_import.interval_skipped, daily: a.last_import.daily_limit_skipped,
                        })}
                        {a.last_import.no_image > 0 && ` ${t('admin.noPhotoN', { n: a.last_import.no_image })}`}
                        {a.last_import.failed > 0 && ` ${t('admin.failedN', { n: a.last_import.failed })}`}
                        {a.last_import.error && a.last_import.error !== a.status.error && <><br />{t('admin.problem', { why: a.last_import.error })}</>}
                      </p>
                    )}
                    {reentering?.id === a.id && (
                      <form className="set-form login-form" onSubmit={(e) => { e.preventDefault(); void reenterPassword() }}>
                        <div className="field">
                          <label className="field-label" htmlFor={`reenter-${a.id}`}>
                            {t('admin.passwordFor', { provider: providerName(a.provider), user: a.username ?? '' })}
                          </label>
                          <input id={`reenter-${a.id}`} className="input" type="password" required autoFocus value={reentering.password}
                            disabled={reenterBusy} autoComplete="new-password" enterKeyHint="done"
                            onChange={(e) => setReentering({ id: a.id, password: e.target.value })} />
                        </div>
                        <div className="set-actions">
                          <button className="btn btn--small btn--inline" type="submit" disabled={reenterBusy || !reentering.password}>
                            {reenterBusy ? t('admin.checkingWith', { provider: providerName(a.provider) }) : t('admin.savePassword')}
                          </button>
                          <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={reenterBusy} onClick={() => setReentering(null)}>{t('common.cancel')}</button>
                        </div>
                      </form>
                    )}
                    {a.provider === 'ubox' && editingLimits?.id === a.id && (
                      <form className="set-form login-form" onSubmit={(e) => { e.preventDefault(); void saveImportLimits() }}>
                        <UboxImportFields prefix={`account-${a.id}`} limits={editingLimits} disabled={limitsBusy}
                          onChange={(limits) => setEditingLimits({ id: a.id, ...limits })} />
                        <div className="set-actions">
                          <button className="btn btn--small btn--inline" type="submit" disabled={limitsBusy}>
                            {limitsBusy ? t('common.saving') : t('admin.saveLimits')}
                          </button>
                          <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={limitsBusy}
                            onClick={() => setEditingLimits(null)}>{t('common.cancel')}</button>
                        </div>
                      </form>
                    )}
                    {reenterMsg?.id === a.id && <p className="login-fact" role="status">{reenterMsg.text}</p>}
                    {(() => {
                      const reenter = a.can_edit && !a.primary && a.active && reentering?.id !== a.id && a.status.password_problem
                      const limits = a.provider === 'ubox' && a.can_edit && editingLimits?.id !== a.id
                      if (!reenter && !limits && !a.can_remove) return null
                      return (
                        <div className="set-actions">
                          {reenter && (
                            <button type="button" className="btn btn--small btn--inline" onClick={() => { setReenterMsg(null); setReentering({ id: a.id, password: '' }) }}
                              aria-label={t('admin.reenterLabel', { name: a.label })}>{t('admin.reenter')}</button>
                          )}
                          {limits && (
                            <button type="button" className="btn btn--secondary btn--small btn--inline" disabled={limitsBusy}
                              aria-label={t('admin.editLimitsFor', { name: a.label })}
                              onClick={() => setEditingLimits({
                                id: a.id, interval: String(a.ubox_min_interval_seconds), daily: String(a.ubox_max_images_per_day),
                              })}>{t('admin.editLimits')}</button>
                          )}
                          {a.can_remove && (
                            <button type="button" className="btn btn--danger btn--small btn--inline" onClick={() => delAccount(a)}
                              disabled={limitsBusy} aria-label={t('admin.removeNamed', { name: a.label })}>{t('common.remove')}</button>
                          )}
                        </div>
                      )
                    })()}
                  </div>
                )
              })}
            </div>
          )}
          {viewer ? (
            <p className="set-note">{t('admin.membersAdd')}</p>
          ) : (
            <form className="set-form set-add" aria-label={t('cameraSetup.add')} onSubmit={(e) => { e.preventDefault(); void addAccount() }}>
              <h4 className="set-sub">{t('cameraSetup.add')}</h4>
              <div className="field">
                <label className="field-label" htmlFor="camera-provider">{t('cameraSetup.brand')}</label>
                <select id="camera-provider" className="select" value={newAcct.provider} disabled={acctBusy} aria-describedby="camera-provider-hint"
                  onChange={(e) => { setNewAcct(emptyCamera(e.target.value as CameraProvider | '')); setAcctMsg('') }}>
                  <option value="">{t('cameraSetup.choose')}</option>
                  <option value="spypoint">SPYPOINT</option>
                  <option value="ubox">UBox Pro</option>
                  <option value="nordic">{t('cameraSetup.nordicLabel')}</option>
                  {admin && <option value="suntek_email">{t('cameraSetup.emailOption')}</option>}
                  {admin && <option value="suntek_ftp">{t('cameraSetup.ftpOption')}</option>}
                </select>
                <p id="camera-provider-hint" className="field-hint">
                  {newAcct.provider && inbox
                    ? t(newAcct.provider === 'suntek_email' ? 'cameraSetup.emailHint' : 'cameraSetup.ftpHint')
                    : !newAcct.provider ? `${t('cameraSetup.chooseHint')}${admin ? '' : ` ${t('cameraSetup.adminInbox')}`}` : ''}
                </p>
              </div>
              {newAcct.provider && <>
                {inbox && <>
                  {newAcct.provider === 'suntek_ftp' && (
                    <div className="field">
                      <label className="field-label" htmlFor="camera-transport">{t('cameraSetup.transport')}</label>
                      <select id="camera-transport" className="select" disabled={acctBusy} value={newAcct.transport}
                        onChange={(e) => setNewAcct({ ...newAcct, transport: e.target.value })}>
                        <option value="ftps">{t('cameraSetup.ftpsLabel')}</option>
                        <option value="ftp">{t('cameraSetup.ftpLabel')}</option>
                      </select>
                      {newAcct.transport === 'ftp' && <p className="field-hint">{t('cameraSetup.plainFtp')}</p>}
                    </div>
                  )}
                  <div className="field">
                    <label className="field-label" htmlFor="camera-host">{t('cameraSetup.host')}</label>
                    <input id="camera-host" className="input" required disabled={acctBusy} value={newAcct.host}
                      placeholder={t(newAcct.provider === 'suntek_email' ? 'cameraSetup.mailHost' : 'cameraSetup.ftpHost')}
                      autoCapitalize="none" autoCorrect="off" spellCheck={false} inputMode="url" onChange={(e) => setNewAcct({ ...newAcct, host: e.target.value })} />
                  </div>
                  <div className="set-pair">
                    <div className="field">
                      <label className="field-label" htmlFor="camera-port">{t('cameraSetup.port')}</label>
                      <input id="camera-port" className="input" type="number" inputMode="numeric" min="1" max="65535" required disabled={acctBusy}
                        value={newAcct.port} onChange={(e) => setNewAcct({ ...newAcct, port: e.target.value })} />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="camera-folder">{t('cameraSetup.folder')}</label>
                      <input id="camera-folder" className="input" required disabled={acctBusy} value={newAcct.folder} autoCapitalize="none" spellCheck={false}
                        onChange={(e) => setNewAcct({ ...newAcct, folder: e.target.value })} />
                    </div>
                  </div>
                  {newAcct.provider === 'suntek_email' && (
                    <div className="field">
                      <label className="field-label" htmlFor="camera-sender">{t('cameraSetup.sender')}</label>
                      <input id="camera-sender" className="input" type="email" disabled={acctBusy} value={newAcct.sender} autoCapitalize="none"
                        onChange={(e) => setNewAcct({ ...newAcct, sender: e.target.value })} />
                    </div>
                  )}
                  <div className="field">
                    <label className="field-label" htmlFor="camera-timezone">{t('cameraSetup.timezone')}</label>
                    <input id="camera-timezone" className="input" required disabled={acctBusy} value={newAcct.timezone} autoCapitalize="none" spellCheck={false}
                      placeholder={t('cameraSetup.timezoneExample')} onChange={(e) => setNewAcct({ ...newAcct, timezone: e.target.value })} />
                  </div>
                </>}
                <div className="field">
                  <label className="field-label" htmlFor="camera-email">
                    {inbox ? t('cameraSetup.username') : t('admin.providerEmail', { provider: providerName(newAcct.provider) })}
                  </label>
                  <input id="camera-email" className="input" type={inbox ? 'text' : 'email'} required value={newAcct.username}
                    disabled={acctBusy} autoCapitalize="none" spellCheck={false}
                    onChange={(e) => setNewAcct({ ...newAcct, username: e.target.value })} autoComplete="off" />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="camera-password">
                    {inbox ? t('cameraSetup.password') : t('admin.providerPassword', { provider: providerName(newAcct.provider) })}
                  </label>
                  <input id="camera-password" className="input" type="password" required value={newAcct.password}
                    disabled={acctBusy} onChange={(e) => setNewAcct({ ...newAcct, password: e.target.value })} autoComplete="new-password" />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="camera-label">{inbox ? t('cameraSetup.cameraName') : t('admin.nameOptional')}</label>
                  <input required={inbox} id="camera-label" className="input" placeholder={t('admin.namePlaceholder')} value={newAcct.label}
                    disabled={acctBusy} onChange={(e) => setNewAcct({ ...newAcct, label: e.target.value })} />
                </div>
                {newAcct.provider === 'ubox' && (
                  <UboxImportFields prefix="new-account" limits={newAcct} disabled={acctBusy}
                    onChange={(limits) => setNewAcct({ ...newAcct, ...limits })} />
                )}
                <button className="btn" type="submit" disabled={acctBusy || !newAcct.username.trim() || !newAcct.password}>
                  {acctBusy ? t('admin.checkingWith', { provider: providerName(newAcct.provider) }) : t('cameraSetup.connect')}
                </button>
              </>}
            </form>
          )}
          {acctMsg && <Answer text={acctMsg} />}
        </SettingsSection>
      </div>

      {/* ── People ── who can sign in, and who is asking to. Admins only. */}
      {admin && <>
        <h2 className="group-title">{t('set.people')}</h2>
        <div className="group set-group">
          <SettingsSection id="people" icon={<UsersIcon size={20} />} title={t('admin.people')}
            summary={users.length > 0 ? t('admin.peopleN', { count: users.length }) : undefined}>
            <p className="set-hint">{t('admin.peopleHint')}</p>
            <div className="set-list">
              {users.map((u) => (
                <div key={u.id} className="set-item">
                  <div className="row-main">
                    <span className="row-label">{u.email}</span>
                    <span className="row-sub set-person-sub">
                      <span className={`badge badge--plain${u.role === 'admin' ? ' badge--people' : ''}`}>{tOr(`role.${u.role}Cap`, u.role)}</span>
                      {u.is_you && <span>{t('set.thisIsYou')}</span>}
                    </span>
                  </div>
                  {!u.is_you && (
                    <button type="button" className="btn btn--danger btn--small btn--inline" onClick={() => delUser(u)} disabled={userBusy}
                      aria-label={t('admin.removeNamed', { name: u.email })}>{t('common.remove')}</button>
                  )}
                </div>
              ))}
            </div>
            <form className="set-form" onSubmit={(e) => { e.preventDefault(); void addUser() }} aria-busy={userBusy}>
              <h4 className="set-sub">{t('set.newPerson')}</h4>
              <div className="field">
                <label className="field-label" htmlFor="new-email">{t('admin.newEmail')}</label>
                <input id="new-email" className="input" type="email" inputMode="email" autoCapitalize="none" spellCheck={false}
                  value={newUser.email} disabled={userBusy} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} autoComplete="off" />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="new-password">{t('admin.newPassword')}</label>
                <input id="new-password" className="input" value={newUser.password} disabled={userBusy} aria-describedby="new-password-hint"
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} autoComplete="new-password" autoCapitalize="none" spellCheck={false} />
                <p id="new-password-hint" className="field-hint">{t('set.pwHint')}</p>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="new-role">{t('admin.role')}</label>
                <select id="new-role" className="select" value={newUser.role} disabled={userBusy}
                  onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}>
                  <option value="member">{t('role.memberCap')}</option>
                  <option value="admin">{t('role.adminCap')}</option>
                </select>
              </div>
              <button className="btn" type="submit" disabled={userBusy || !newUser.email.trim() || newUser.password.length < 8}>
                {userBusy ? t('admin.adding') : t('admin.addPerson')}
              </button>
            </form>
            {userMsg && <Answer text={userMsg} />}
          </SettingsSection>

          <AccessRequests icon={<UserPlusIcon size={20} />} onApproved={() => {
            api<UserRow[]>('/users').then(setUsers).catch(() => {})
          }} />
        </div>
      </>}

      {/* ── System ── the server's own state. Admins only; the version last. */}
      {admin && <>
        <h2 className="group-title">{t('admin.system')}</h2>
        <div className="group set-group">
          {status?.ai && (() => {
            const ai = status.ai
            const sex = status.sex_pass
            const sum = aiSummary(ai)
            return (
              <SettingsSection id="ai" icon={<ScanIcon size={20} />} title={t('admin.ai.title')}
                summary={sum.warn ? warnBadge(sum.text) : sum.text}>
                {ai.stopped ? (
                  <div className="notice notice--danger" role="alert" data-ai="stopped">
                    <WarningIcon size={20} aria-hidden="true" />
                    <div className="notice-body">
                      <strong className="notice-title">{t('admin.ai.notChecking')}</strong>
                      <span className="notice-text">{plainWords(ai.stopped)} {ai.log_file
                        ? tn('admin.ai.showsLog', { file: <span className="set-path">{ai.log_file}</span> })
                        : t('admin.ai.shows')}</span>
                    </div>
                  </div>
                ) : ai.waiting > 0 ? (
                  <p className="set-lead" data-ai="waiting">
                    {t('admin.ai.waiting', { count: ai.waiting })}{' '}
                    {ai.running_since ? t('admin.ai.checkingNow') : t('admin.ai.fewHundred')}
                  </p>
                ) : ai.failed === 0 ? (
                  <p className="set-lead" data-ai="ok">
                    {ai.last_run_at ? t('admin.ai.everyLast', { ago: ageLabel(ai.last_run_at) }) : t('admin.ai.every')}
                  </p>
                ) : null}
                {ai.failed > 0 && (
                  // The lead when nothing is waiting: never under "every photo has been checked".
                  <div data-ai="failed" className="set-block">
                    <p className={ai.stopped || ai.waiting > 0 ? 'set-hint' : 'set-lead'}>{t('admin.ai.failed', { count: ai.failed })}</p>
                    <div className="set-actions">
                      <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={retryFailed} disabled={retryBusy}>
                        {retryBusy ? t('admin.starting') : t('admin.ai.retry')}
                      </button>
                    </div>
                  </div>
                )}
                {retryMsg && <p className="set-note" role="status">{retryMsg}</p>}
                {(ai.lost ?? 0) > 0 && <p className="set-detail" data-ai="lost">{t('admin.ai.lost', { count: ai.lost ?? 0 })}</p>}
                {(ai.stopped || ai.last_error) && (
                  <details className="fold fold--quiet">
                    <summary>{ai.stopped ? t('common.detail') : t('admin.ai.lastProblem')}{ai.last_error_at ? `, ${ageLabel(ai.last_error_at)}` : ''}</summary>
                    <p className="set-detail">{ai.stopped ?? ai.last_error}</p>
                  </details>
                )}

                <h4 className="set-sub">{t('admin.sex.title')}</h4>
                <p className="set-hint">{t('admin.sex.hint')}</p>
                {sex && !sex.enabled ? (
                  <p className="set-detail">{t('admin.sex.needsKey')}</p>
                ) : sex?.stopped ? (
                  <div className="notice notice--danger" role="alert" data-sex="stopped">
                    <WarningIcon size={20} aria-hidden="true" />
                    <div className="notice-body"><span className="notice-text">
                      {sex.last_run_at ? t('admin.sex.stoppedAgo', { ago: ageLabel(sex.last_run_at), why: sex.stopped }) : t('admin.sex.stopped', { why: sex.stopped })}
                    </span></div>
                  </div>
                ) : sex ? (
                  <p className="set-lead">
                    {sex.running ? t('admin.sex.now') : sex.waiting > 0 ? t('admin.sex.toLabel', { count: sex.waiting }) : t('admin.sex.all')}
                  </p>
                ) : null}
                {sex?.enabled && (
                  <div className="set-actions">
                    <button type="button" className="btn btn--secondary btn--small btn--inline" onClick={runSexPass} disabled={sexBusy || sex.running}>
                      {sexBusy ? t('admin.starting') : sex.running ? t('admin.sex.labelling') : t('admin.sex.run')}
                    </button>
                  </div>
                )}
                {sexMsg && <p className="set-note" role="status">{sexMsg}</p>}
              </SettingsSection>
            )
          })()}

          {status && (
            <SettingsSection id="system" icon={<HardDrivesIcon size={20} />} title={t('set.server')}
              summary={systemNeedsLook(status) ? warnBadge(t('admin.needsLook')) : t('set.allWell')}>
              <ServerHealth status={status} />
              <dl className="facts">
                {rows.map(([k, v]) => (
                  <div key={k}><dt>{t(k)}</dt><dd>{fmtNumber(v)}</dd></div>
                ))}
                {status.last_sync && (
                  <div><dt>{t('admin.lastFetch')}</dt><dd>{fetchWords(status.last_sync.status)}{status.last_sync.at ? `, ${ageLabel(status.last_sync.at)}` : ''}</dd></div>
                )}
                {status.suntek && (
                  <div data-tone={status.suntek.failed ? 'bad' : undefined}>
                    <dt>{t('admin.suntek')}</dt>
                    <dd>{status.suntek.failed
                      ? t('admin.suntekFailed', { n: status.suntek.ready ?? '?', failed: status.suntek.failed })
                      : t('admin.suntekWaiting', { n: status.suntek.ready ?? '?' })}</dd>
                  </div>
                )}
              </dl>
              <div className="set-server">
                {status.disk && <DiskRow disk={status.disk} />}
                {'backup' in status && <BackupRows backup={status.backup ?? null} restore={status.restore_check ?? null} />}
                <JobRows jobs={status.jobs} />
              </div>
            </SettingsSection>
          )}

          <PhoneProblems />

          <SettingsSection id="version" icon={<InfoIcon size={20} />} title={t('admin.version')}
            summary={version ? (versionLook ? warnBadge(t('admin.needsLook')) : `v${version.version}`) : undefined}>
            <p className="set-version">GameSense v{version?.version ?? '…'}</p>
            <UpdateStatus info={version} />
          </SettingsSection>
        </div>
      </>}

      <Said />
    </div>
  )
}
