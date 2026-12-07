import { getToken } from './api'

/**
 * What broke on this phone, sent to the owner.
 *
 * A black screen in a valley used to leave no trace: the hunter killed the app,
 * opened it again and maybe mentioned it a week later (audit K-14). Every uncaught
 * error, unhandled promise and page crash is now posted to /api/client-errors with
 * the page and the build, and admins read them in Settings. With no signal the
 * report waits on the phone and goes when signal is back.
 *
 * Only faults in the app are sent. No signal, a request that timed out or was
 * called off, a session that ran out, a file a reload brings back after a deploy,
 * the browser's own notices and other sites' or extensions' scripts are conditions
 * of the day, not bugs: reported, they buried the real ones. And one fault is sent
 * once a day from a phone, however often it happens, with a cap per day overall.
 */

export type CrashKind = 'error' | 'rejection' | 'render' | 'chunk'
// `at` is when it happened: a report that waits on the phone for signal arrives later.
type Report = { kind: CrashKind; message: string; stack: string | null; route: string; build: string; at: string }

const OUTBOX = 'gs_crash_outbox'
const OUTBOX_MAX = 10
// What this phone has sent lately (key -> when), so the same fault is sent once a day.
const SENT = 'gs_crash_sent'
const DAY = 24 * 3600_000
const PER_DAY = 20
const PER_LOAD = 5
let sent = 0
const seen = new Set<string>()

// The words browsers use for a request that never got an answer (Chrome, Safari,
// Firefox) and for one the app called off itself. Whole messages only: "timeout"
// anywhere also matched "setTimeout is not a function" and "(reading 'timeout')".
// Safari's "The operation couldn't be completed" is no signal only with the error
// domains it uses for the network: with any other (IndexedDB, a Blob) it is a fault.
// The app's own timeouts say so with `timeout: true` (api.ts). The server's
// is_noise (backend/app/api/routes_client_errors.py) has the same rules.
const NO_ANSWER =
  /^(TypeError: )?(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|Network request failed|The network connection was lost\.?|The Internet connection appears to be offline\.?|The request timed out\.?|cancelled\.?$|The operation couldn.t be completed.*\b(NSURLErrorDomain|kCFErrorDomainCFNetwork)\b)|AbortError|The (operation|user|request) (was )?abort|signal is aborted/i
// The browser's own notices and scripts that are not the app's.
const NOT_OURS = /ResizeObserver loop|^Script error\.?$|^You were signed out/i

// A line of a stack that is a frame: Chrome's "    at fn (url:1:2)", Firefox's and
// Safari's "fn@url:1:2" (Safari's "global code@url:1:2" too, and "[native code]").
const FRAME = /^\s*at\s|@(\S+:\d+(:\d+)?|\[native code\])\s*$/
const WHERE = /((?:\b[a-z][\w+.-]*-extension|\bwebkit-masked-url|\bhttps?|\bblob|\bfile):\/\/[^\s)]*|<anonymous>)/i
const EXTENSION = /^((chrome|moz|safari(-web)?)-extension|webkit-masked-url):/i

/** Whether a stack says the fault is not the app's: the frame that threw (the first)
 *  is an extension's, or no frame at all is from the app's own host (another site's
 *  script, an extension's eval: "at <anonymous>"). A crash of the app's that merely
 *  passes through an extension wrapping fetch (an ad blocker) is the app's. No frame
 *  that says where it ran: it is kept. */
export function notTheApps(stack: string, host: string): boolean {
  const frames = stack.split('\n').filter((line) => FRAME.test(line))
  if (!frames.length) return false
  const where = frames.map((line) => WHERE.exec(line)?.[1] ?? '')
  if (EXTENSION.test(where[0])) return true
  if (!where.some(Boolean)) return false // nothing says where it ran ("at Map"): kept
  return !where.some((url) => {
    try {
      return new URL(url).host === host
    } catch {
      return false
    }
  })
}

/** Noise that isn't a fault in the app: an observer that skipped a frame, another
 *  site's script, a request this app gave up on itself, a phone with no signal. */
export function ignorable(message: string, err: unknown, host = location.host): boolean {
  const x = err as { name?: string; offline?: boolean; timeout?: boolean; signedOut?: boolean; status?: number; stack?: string }
  if (x?.name === 'AbortError' || x?.name === 'TimeoutError' || x?.offline || x?.timeout || x?.signedOut) return true
  // A refusal (4xx) is an answer and a dead server (5xx) is the server's own log's
  // business, not a crash on the phone; so is being signed out.
  if (x?.status && x.status >= 400) return true
  // "Failed to fetch dynamically imported module" is a file of the app, not the network.
  if (NOT_OURS.test(message) || (NO_ANSWER.test(message) && !isChunkError(message))) return true
  return notTheApps(typeof x?.stack === 'string' ? x.stack : '', host)
}

/** A file of the app that didn't arrive: a deploy deleted it, or it never reached the phone. */
export function isChunkError(err: unknown): boolean {
  const x = err as { name?: string; message?: string }
  return (
    x?.name === 'ChunkLoadError' ||
    /dynamically imported module|Importing a module script failed|Unable to preload CSS|error loading dynamically imported|Expected a JavaScript/i.test(
      String(x?.message ?? err),
    )
  )
}

/** The same fault with different numbers in it (an id, a line, a size) is one fault. */
const keyOf = (kind: CrashKind, message: string) => `${kind === 'rejection' ? 'error' : kind}|${message.replace(/[0-9a-f]{8,}|\d+/gi, '#')}`

/** Whether this phone sent `key` within a day, or has sent its fill today; if not,
 *  it is noted as sent now. Storage that can't be read lets the report through. */
function sentLately(key: string): boolean {
  try {
    const now = Date.now()
    const box = JSON.parse(localStorage.getItem(SENT) || '{}') as Record<string, number>
    for (const k of Object.keys(box)) if (!(now - box[k] < DAY)) delete box[k]
    if (key in box || Object.keys(box).length >= PER_DAY) return true
    box[key] = now
    localStorage.setItem(SENT, JSON.stringify(box))
  } catch {
    // Private browsing or a full store: the per-load limits below still hold.
  }
  return false
}

export function reportCrash(kind: CrashKind, err: unknown, stack?: string): void {
  const e = err as { message?: unknown; stack?: unknown } | null
  const message = String((e && e.message) || err || 'Unknown error').slice(0, 500)
  if (ignorable(message, err)) return
  const key = keyOf(kind, message)
  if (seen.has(key) || sent >= PER_LOAD) return
  seen.add(key)
  if (sentLately(key)) return
  sent += 1
  const trace = stack ?? (typeof e?.stack === 'string' ? e.stack : '')
  send({ kind, message, stack: trace.slice(0, 4000) || null, route: location.pathname, build: __GS_BUILD__, at: new Date().toISOString() })
}

/**
 * One of the app's own files didn't arrive. After a deploy that is expected: the
 * phone reloads once for the new build and nobody needs to hear of it. Only a file
 * still missing after that reload (or one a reload can't be tried for, because one
 * was just tried) is a fault worth sending. No signal, or the server down, is not.
 */
export function chunkFailed(err: unknown, stack?: string): Promise<ReloadResult> {
  return reloadOnce().then((why) => {
    if (why === 'recent') reportCrash('chunk', err, stack)
    return why
  })
}

function send(report: Report): void {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  fetch('/api/client-errors', { method: 'POST', headers, body: JSON.stringify(report), keepalive: true })
    .then((r) => { if (r.status >= 500) keep(report) })
    .catch(() => keep(report))
}

function keep(report: Report): void {
  try {
    const box = JSON.parse(localStorage.getItem(OUTBOX) || '[]') as Report[]
    box.push(report)
    localStorage.setItem(OUTBOX, JSON.stringify(box.slice(-OUTBOX_MAX)))
  } catch {
    // Storage full or blocked: the report is lost, the app carries on.
  }
}

/** Send what waited on the phone for signal. */
function flushOutbox(): void {
  let box: Report[] = []
  try {
    box = JSON.parse(localStorage.getItem(OUTBOX) || '[]')
    localStorage.removeItem(OUTBOX)
  } catch {
    return
  }
  box.forEach(send)
}

const RELOAD_KEY = 'gs_reloaded_at'
let reloading = false
let pending: Promise<ReloadResult> | null = null

/** A reload for the app's own files is on its way: nothing to show or report. */
export const isReloading = () => reloading

/** What came of asking for a reload: done, refused because one was just tried,
 *  refused because the phone has no signal, or because the server (or its tunnel)
 *  is down while the phone has signal. */
export type ReloadResult = 'reloading' | 'recent' | 'no-signal' | 'server'

/**
 * Reload once to pick up the files of the build the server has now.
 *
 * Refused within a minute of the last one (sessionStorage), so a file that is truly
 * missing ends on a message with a Reload button instead of a loop. Refused, too,
 * when the server doesn't answer: a reload with no signal is the browser's own
 * offline page, which is worse than the message. /api/health is never answered by
 * the service worker, so it is a real test of the link.
 */
export function reloadOnce(): Promise<ReloadResult> {
  if (pending) return pending
  const attempt = (async (): Promise<ReloadResult> => {
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOAD_KEY) || 0) < 60_000) return 'recent'
    } catch {
      return 'recent' // no guard, no reload: a loop is worse than a message
    }
    if (navigator.onLine === false) return 'no-signal'
    const ctl = new AbortController()
    const timer = window.setTimeout(() => ctl.abort(), 5000)
    try {
      const r = await fetch('/api/health', { cache: 'no-store', signal: ctl.signal })
      // A 5xx or Cloudflare's 530 is an answer: the phone has signal, the server is out.
      if (!r.ok) return 'server'
    } catch {
      return 'no-signal'
    } finally {
      window.clearTimeout(timer)
    }
    try {
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
    } catch {
      return 'recent'
    }
    reloading = true
    location.reload()
    return 'reloading'
  })()
  pending = attempt
  // Refused: a later failure (signal back, another tap on Map) may try again.
  attempt.then((r) => { if (r !== 'reloading' && pending === attempt) pending = null })
  return attempt
}

export function installCrashReporting(): void {
  window.addEventListener('error', (ev) => {
    if (isChunkError(ev.error ?? ev.message)) return // the page boundary deals with these
    // A script of another site, or one an extension put in the page: not ours to fix.
    try {
      if (ev.filename && new URL(ev.filename, location.href).origin !== location.origin) return
    } catch {
      return
    }
    reportCrash('error', ev.error ?? ev.message)
  })
  window.addEventListener('unhandledrejection', (ev) => {
    if (isChunkError(ev.reason)) return
    reportCrash('rejection', ev.reason)
  })
  // Vite's own signal that a lazily loaded file failed (the map, after a deploy
  // deleted it). The failure still goes on to the page boundary, which says so
  // while this finds out whether a reload can get the new build.
  window.addEventListener('vite:preloadError', (ev) => {
    const payload = (ev as Event & { payload?: unknown }).payload
    void chunkFailed(payload)
  })
  window.addEventListener('online', flushOutbox)
  flushOutbox()
}
