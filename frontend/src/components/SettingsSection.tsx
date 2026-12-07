import { CaretDownIcon } from '@phosphor-icons/react/dist/csr/CaretDown'
import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { DeviceMobileIcon } from '@phosphor-icons/react/dist/csr/DeviceMobile'
import { WarningIcon } from '@phosphor-icons/react/dist/csr/Warning'
import { XIcon } from '@phosphor-icons/react/dist/csr/X'
import { type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useReducedMotion } from '../hooks'
import { t } from '../i18n'
import '../pages/settings.css'

/**
 * One row of the Settings page that opens in place: its icon, its name, its state
 * said on the row ("English", "7 of 8 on", a badge when it needs a look), and a
 * chevron. The choice is remembered per section on this device.
 *
 * It opens by growing (settings.css, .settings-section-fold), so what is under it
 * slides down instead of jumping, and once open its heading comes to the top of the
 * screen and stays there while its contents scroll under it: on a phone a long
 * section never leaves the reader without its name or a way to shut it. What is
 * inside is only made while it is open or closing: a section nobody opened asks the
 * server for nothing.
 */
const KEY = 'gs.settings.open.'
const CLOSE_MS = 200

function remembered(id: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(KEY + id)
    return v == null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

// A section made by its own component (PhoneProblems) can't be handed its icon by
// the page: it is found here, by the section's id.
const OWN_ICON: Record<string, ReactNode> = {
  problems: <DeviceMobileIcon size={20} />,
}

export default function SettingsSection({
  id,
  title,
  icon,
  summary,
  defaultOpen = false,
  children,
}: {
  /** Stable key for remembering whether it is open, and the target of /settings#<id>. */
  id: string
  title: string
  /** The row's leading icon (20 px). */
  icon?: ReactNode
  /** A short status shown on the row even when folded: "7 of 8 on", or a badge. */
  summary?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}) {
  // A link to /settings#<id> (the map's "Turn them on in Settings") opens this one.
  const linked = typeof window !== 'undefined' && window.location.hash === `#${id}`
  const [open, setOpen] = useState(() => linked || remembered(id, defaultOpen))
  // Made, and grown: `mounted` goes first on the way in and last on the way out.
  const [mounted, setMounted] = useState(open)
  const [grown, setGrown] = useState(open)
  const root = useRef<HTMLElement>(null)
  // Opened by a tap just now (not found open, not opened by a link): its heading
  // is brought to the top once it has grown.
  const tapped = useRef(false)
  useEffect(() => {
    if (linked) root.current?.scrollIntoView({ block: 'start' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const reduced = useReducedMotion()
  const bodyId = useId()

  useEffect(() => {
    if (open) {
      setMounted(true)
      if (reduced) { setGrown(true); return }
      // The next frame, so the browser has drawn it shut before it grows.
      const frame = requestAnimationFrame(() => setGrown(true))
      return () => cancelAnimationFrame(frame)
    }
    setGrown(false)
    if (reduced) { setMounted(false); return }
    const timer = window.setTimeout(() => setMounted(false), CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [open, reduced])

  // Once it has grown (the page is only then tall enough to scroll that far), the
  // heading goes to the top of the screen, unless it is already in the top third.
  useEffect(() => {
    if (!open || !grown || !tapped.current) return
    tapped.current = false
    const timer = window.setTimeout(() => {
      const el = root.current
      if (!el) return
      const top = el.getBoundingClientRect().top
      if (top >= 0 && top < window.innerHeight / 3) return
      el.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
    }, reduced ? 0 : CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [open, grown, reduced])

  function toggle() {
    tapped.current = !open
    setOpen((o) => {
      try {
        localStorage.setItem(KEY + id, o ? '0' : '1')
      } catch {
        // Private mode or blocked storage: the section still folds, it just forgets.
      }
      return !o
    })
  }

  const lead = icon ?? OWN_ICON[id]
  return (
    <section ref={root} id={id} className="settings-section" data-open={open || undefined}>
      <h3 className="settings-section-title">
        <button type="button" className="settings-section-head" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          {lead && <span className="row-icon" aria-hidden="true">{lead}</span>}
          <span className="settings-section-text">
            <span className="settings-section-name">{title}</span>
            {summary != null && summary !== false && summary !== '' && <span className="settings-section-value">{summary}</span>}
          </span>
          <CaretDownIcon className="settings-section-caret" size={18} aria-hidden />
        </button>
      </h3>
      {(open || mounted) && (
        <div className="settings-section-fold" data-open={open && grown}>
          <div>
            <div id={bodyId} className="settings-section-body">
              {children}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

/**
 * What a change just did, said once where the thumb is: a line over the tab bar
 * that takes no room in the page, so a switch tapped in the middle of a long list
 * never moves under the finger and its answer is never off the screen. "Saved" is
 * news for a few seconds; a failure stays until the next change or until it is
 * closed. One line for the whole Settings page: the newest thing said replaces the
 * one before.
 */
type Saying = { text: string; kind: 'ok' | 'err' | 'busy' }
let saying: Saying | null = null
let fade = 0
const hearers = new Set<() => void>()
const tell = () => hearers.forEach((f) => f())

export function say(text: string, kind: Saying['kind'] = 'ok'): void {
  window.clearTimeout(fade)
  saying = { text, kind }
  if (kind === 'ok') fade = window.setTimeout(hush, 6000)
  tell()
}

/** Take the line away (a failure that was read, or the page being left). */
export function hush(): void {
  window.clearTimeout(fade)
  if (!saying) return
  saying = null
  tell()
}

const listen = (f: () => void) => { hearers.add(f); return () => { hearers.delete(f) } }

/** The line itself; the Settings page holds one. */
export function Said() {
  const s = useSyncExternalStore(listen, () => saying)
  useEffect(() => hush, [])
  if (!s) return null
  // `switch-said` is the name the line has always had, under a switch or over the bar.
  return (
    <div className={`said said--${s.kind} switch-said${s.kind === 'err' ? ' switch-said--err' : ''}`} role={s.kind === 'err' ? 'alert' : 'status'}>
      {s.kind === 'busy' ? <span className="spinner" aria-hidden="true" />
        : s.kind === 'err' ? <WarningIcon size={20} aria-hidden="true" /> : <CheckCircleIcon size={20} aria-hidden="true" />}
      <span className="said-text">{s.text}</span>
      {s.kind === 'err' && (
        <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={hush}><XIcon size={18} aria-hidden="true" /></button>
      )}
    </div>
  )
}
