import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { WarningOctagonIcon } from '@phosphor-icons/react/dist/csr/WarningOctagon'
import type { ReactNode } from 'react'
import { ageLabel, plainWords, whenLabel } from '../api'
import { type Key, fmtNumber, t } from '../i18n'
import './status.css'

/**
 * What the server's own upkeep last did, from the files its scheduled tasks leave
 * (backend app.ops): the self-update (deploy/update.ps1), the nightly backup, the
 * weekly restore test and the jobs Task Scheduler runs by the clock. "Up to date"
 * used to come from GitHub's release tags, which stopped long ago, so it said so
 * whatever the server ran (audit D-22); a backup nobody could see was a backup
 * nobody knew had stopped (H-10).
 *
 * Said for an estate owner, not a developer: one row per thing, a badge that says
 * whether it is working, and a sentence that says what to do when it is not. The
 * technical detail is behind a fold.
 */

export type DeployStatus = {
  checked_at: string | null
  /** The self-update stopped looking: three missed runs of a 10-minute task. */
  late: boolean
  /** "deploy": only commits that passed the tests go in; "main": every push. */
  source: 'deploy' | 'main' | null
  running: string | null
  running_subject: string | null
  running_since: string | null
  waiting_for_tests: number | null
  offline: boolean
  failed: {
    commit: string | null
    subject: string | null
    step: string | null
    reason: string | null
    at: string | null
    attempts: number | null
    gave_up: boolean
    rolled_back: boolean
  } | null
}
export type VersionInfo = { version: string; commit: string | null; deploy: DeployStatus | null }

export type BackupStatus = {
  at: string | null
  ok: boolean
  last_ok_at: string | null
  /** No good backup for 36 hours. */
  late: boolean
  target: string | null
  dump_mb: number | null
  photos_on_server: number | null
  photos_in_backup: number | null
  target_free_gb: number | null
  error: string | null
}
export type RestoreCheck = {
  at: string | null
  ok: boolean
  late: boolean
  photos_checked: number | null
  photos_found: number | null
  error: string | null
}
/** Free space where the photos are kept: `low` under 20 GB, `full` under 5 GB (the
 *  photo fetch stops downloading there). */
export type Disk = { free_gb: number; total_gb: number; low: boolean; full?: boolean }

/** How the last run of one scheduled job went (backend app.ops.scheduled_jobs). */
export type ScheduledJob = {
  job: 'sync' | 'notify' | 'sex' | 'plan' | 'score'
  at: string | null
  ok: boolean
  /** No finished run for several of its intervals: its task may have stopped. */
  late: boolean
  last_ok_at: string | null
  /** What went wrong, in plain words (already in the reader's language). */
  problem: string | null
  /** What the log said, for whoever looks on the server. */
  detail: string | null
  log: string
}

type Tone = 'ok' | 'warn' | 'danger'

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '')

/** A notice: the answer first, in a sentence. role="alert" when something failed. */
function Notice({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = tone === 'ok' ? CheckCircleIcon : tone === 'warn' ? WarningIcon : WarningOctagonIcon
  return (
    <div className={`notice notice--${tone}`} role={tone === 'ok' ? 'status' : 'alert'}>
      <Icon size={20} aria-hidden />
      <div className="notice-body">{children}</div>
    </div>
  )
}

/** The self-update, lead with the answer: what runs, whether an update got stuck. */
export function UpdateStatus({ info }: { info: VersionInfo | null }) {
  const d = info?.deploy
  if (!info) return null
  if (!d) {
    return <p className="status-line">{t('server.noUpdates')}</p>
  }
  const lookedAt = d.checked_at ? ageLabel(d.checked_at) : null
  const failed = d.failed && d.failed.commit !== d.running ? d.failed : null
  const what = d.running_subject ? `“${d.running_subject}”` : short(d.running)
  return (
    <div className="status-lines" data-deploy={d.late ? 'late' : failed ? 'failed' : 'ok'}>
      {failed && (
        <Notice tone="danger">
          <span className="status-notice-text">
            {failed.subject ? t('server.failedNamed', { subject: failed.subject }) : t('server.failed')} {failed.reason ? plainWords(failed.reason) : ''}{' '}
            {failed.rolled_back ? t('server.rolledBack') : t('server.nothingChanged')}{' '}
            {failed.gave_up ? t('server.gaveUp') : t('server.retrySoon')}
          </span>
        </Notice>
      )}
      {d.late && (
        <Notice tone="warn">
          <span className="status-notice-text">
            {lookedAt ? t('server.lastLooked', { ago: lookedAt }) : t('server.neverLooked')}{' '}
            {t('server.taskStopped')}
          </span>
        </Notice>
      )}
      {d.running && (
        <p className="status-line status-line--main">
          {d.running_since ? t('server.runningSince', { what, when: whenLabel(d.running_since, true) }) : t('server.running', { what })}
        </p>
      )}
      {!d.late && (
        <p className="status-line">
          {d.source === 'main' ? t('server.everyChange') : t('server.onlyTested')}{' '}
          {lookedAt ? t('server.looksEveryLast', { ago: lookedAt }) : t('server.looksEvery')}
          {d.offline ? ` ${t('server.noGithub')}` : ''}
        </p>
      )}
      {!!d.waiting_for_tests && <p className="status-line">{t('server.waiting', { count: d.waiting_for_tests })}</p>}
      {(info.commit || failed) && (
        <details className="fold fold--quiet status-fold">
          <summary>{t('common.detail')}</summary>
          <p className="status-detail">
            {t('server.runsCommit', { commit: short(info.commit) || '?' })}
            {failed ? ` ${t(failed.at ? 'server.failedDetailAt' : 'server.failedDetail', {
              commit: short(failed.commit), step: failed.step ?? '?', count: failed.attempts ?? 1, ago: failed.at ? ageLabel(failed.at) : '',
            })} ${failed.reason ?? ''}` : ''}
          </p>
        </details>
      )}
    </div>
  )
}

const BADGE: Record<Tone, Key> = { ok: 'health.working', warn: 'health.attention', danger: 'health.failed' }

/**
 * One thing the server looks after: its name, then either its value on the right
 * (all well) or a badge and, under the name, what is wrong and what to do.
 */
function StatusRow({ label, value, sub, tone, badge, data, children }: {
  label: string
  value?: ReactNode
  sub?: ReactNode
  tone?: Tone
  badge?: string
  data: Record<string, string>
  children?: ReactNode
}) {
  const bad = tone === 'warn' || tone === 'danger'
  return (
    <div className="row status-row" {...data}>
      <div className="row-main" role={bad ? 'alert' : undefined}>
        <span className="row-label">{label}</span>
        {sub && <span className={`row-sub${bad ? ` status-sub--${tone}` : ''}`}>{sub}</span>}
        {children}
      </div>
      {bad
        ? <span className={`badge badge--${tone}`}>{badge ?? t(BADGE[tone])}</span>
        : value != null && <span className="row-value">{value}</span>}
    </div>
  )
}

/** Free space where the photos are kept, amber when getting full, red when full. */
export function DiskRow({ disk }: { disk: Disk }) {
  const gb = fmtNumber(disk.free_gb)
  if (disk.full || disk.low) {
    return (
      <div className="status-list">
        <StatusRow label={t('server.space')} data={{ 'data-disk': disk.full ? 'full' : 'low' }}
          tone={disk.full ? 'danger' : 'warn'} badge={t(disk.full ? 'health.full' : 'health.gettingFull')}
          sub={disk.full ? t('server.diskFull', { gb }) : t('server.diskLow', { gb })} />
      </div>
    )
  }
  return (
    <div className="status-list">
      <StatusRow label={t('server.space')} data={{ 'data-disk': 'ok' }} value={t('server.diskFree', { gb })} />
    </div>
  )
}

/** The nightly backup and the weekly restore test. */
export function BackupRows({ backup, restore }: { backup: BackupStatus | null; restore: RestoreCheck | null }) {
  let backupRow: ReactNode
  if (!backup) {
    backupRow = <StatusRow label={t('server.lastBackup')} data={{ 'data-backup': 'bad' }} tone="danger"
      badge={t('health.notSetUp')} sub={t('server.noBackup')} />
  } else if (!backup.ok) {
    backupRow = <StatusRow label={t('server.lastBackup')} data={{ 'data-backup': 'bad' }} tone="danger"
      sub={`${t('server.failedAt', { ago: backup.at ? ageLabel(backup.at) : '', why: backup.error ?? t('server.noReason') })} ${backup.last_ok_at ? t('server.lastGood', { ago: ageLabel(backup.last_ok_at) }) : t('server.noGood')}`} />
  } else if (backup.late) {
    backupRow = <StatusRow label={t('server.lastBackup')} data={{ 'data-backup': 'bad' }} tone="danger" badge={t('health.late')}
      sub={t('server.backupLate', { ago: backup.last_ok_at ? ageLabel(backup.last_ok_at) : t('server.longAgo') })} />
  } else {
    const detail = [
      backup.dump_mb != null ? t('server.database', { mb: fmtNumber(backup.dump_mb) }) : null,
      backup.photos_in_backup != null ? t('server.photos', { count: backup.photos_in_backup, n: fmtNumber(backup.photos_in_backup) }) : null,
      backup.target_free_gb != null ? t('server.freeThere', { gb: fmtNumber(backup.target_free_gb) }) : null,
    ].filter(Boolean).join(' · ')
    backupRow = <StatusRow label={t('server.lastBackup')} data={{ 'data-backup': 'ok' }}
      value={backup.last_ok_at ? ageLabel(backup.last_ok_at) : t('common.done')} sub={detail || undefined} />
  }

  let restoreRow: ReactNode
  if (!restore) {
    restoreRow = <StatusRow label={t('server.restoreTest')} data={{ 'data-restore': 'ok' }} value={t('server.notRun')} />
  } else if (!restore.ok) {
    restoreRow = <StatusRow label={t('server.restoreTest')} data={{ 'data-restore': 'bad' }} tone="danger"
      sub={t('server.failedAt', { ago: restore.at ? ageLabel(restore.at) : '', why: restore.error ?? t('server.noReason') })} />
  } else if (restore.late) {
    restoreRow = <StatusRow label={t('server.restoreTest')} data={{ 'data-restore': 'warn' }} tone="warn" badge={t('health.late')}
      sub={t('server.passedLate', { ago: restore.at ? ageLabel(restore.at) : '' })} />
  } else {
    restoreRow = <StatusRow label={t('server.restoreTest')} data={{ 'data-restore': 'ok' }}
      value={t('server.passed', { ago: restore.at ? ageLabel(restore.at) : '' })} />
  }
  return <div className="status-list">{backupRow}{restoreRow}</div>
}

const JOB_NAME: Record<ScheduledJob['job'], Key> = {
  sync: 'health.job.sync', notify: 'health.job.notify', sex: 'health.job.sex', plan: 'health.job.plan', score: 'health.job.score',
}

/** One row per job Task Scheduler runs: working, late (its task may have stopped), or
 *  failed with what went wrong, and the log line behind a fold. */
export function JobRows({ jobs }: { jobs: ScheduledJob[] | null | undefined }) {
  if (!jobs?.length) return null
  return (
    <div className="status-list">
      {jobs.map((j) => {
        const name = t(JOB_NAME[j.job] ?? 'health.job.other')
        const data = { 'data-job': j.job, 'data-job-state': !j.ok ? 'failed' : j.late ? 'late' : 'ok' }
        if (!j.ok) {
          return (
            <StatusRow key={j.job} label={name} data={data} tone="danger"
              sub={`${j.problem ?? t('health.job.stopped')} ${j.last_ok_at ? t('health.job.lastWorked', { ago: ageLabel(j.last_ok_at) }) : t('health.job.neverWorked')}`}>
              {j.detail && (
                <details className="fold fold--quiet status-fold">
                  <summary>{t('common.detail')}</summary>
                  <p className="status-detail">{j.detail}</p>
                  <p className="status-detail">{t('health.job.log', { file: j.log })}</p>
                </details>
              )}
            </StatusRow>
          )
        }
        if (j.late) {
          return <StatusRow key={j.job} label={name} data={data} tone="warn" badge={t('health.late')}
            sub={j.at ? t('health.job.late', { ago: ageLabel(j.at) }) : t('health.job.neverRan')} />
        }
        return <StatusRow key={j.job} label={name} data={data} value={j.at ? ageLabel(j.at) : ''} />
      })}
    </div>
  )
}

/** What needs a look on the server, counted: the backup, the restore test, the
 *  space for photos and the scheduled jobs. */
export function serverProblems(s: { disk?: Disk | null; backup?: BackupStatus | null; restore_check?: RestoreCheck | null; jobs?: ScheduledJob[] | null }): number {
  let n = 0
  if (s.disk && (s.disk.low || s.disk.full)) n += 1
  if ('backup' in s && (!s.backup || !s.backup.ok || s.backup.late)) n += 1
  if (s.restore_check && (!s.restore_check.ok || s.restore_check.late)) n += 1
  n += (s.jobs ?? []).filter((j) => !j.ok || j.late).length
  return n
}

/** The answer first: "Everything is working", or how many things need a look. */
export function ServerHealth({ status }: { status: Parameters<typeof serverProblems>[0] }) {
  const n = serverProblems(status)
  return (
    <div className="status-head" data-health={n ? 'needs-look' : 'ok'}>
      {n === 0
        ? <Notice tone="ok"><strong className="notice-title">{t('health.allGood')}</strong></Notice>
        : <Notice tone="warn"><strong className="notice-title">{t('health.needsLook', { count: n })}</strong></Notice>}
    </div>
  )
}
