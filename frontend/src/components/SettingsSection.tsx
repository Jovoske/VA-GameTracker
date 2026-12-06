import { CaretDownIcon } from '@phosphor-icons/react/dist/csr/CaretDown'
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useReducedMotion } from '../hooks'

/**
 * One part of the Settings page, folded behind its heading: a row until it is
 * wanted, with its state said on the row ("3 of 7 shown"). The choice is
 * remembered per section on this device.
 *
 * It opens by growing (theme.css, .settings-section-fold), so what is under it
 * slides down instead of jumping. What is inside is only made while it is open or
 * closing: a section nobody opened asks the server for nothing.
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

export default function SettingsSection({
  id,
  title,
  summary,
  defaultOpen = false,
  style,
  children,
}: {
  /** Stable key for remembering whether it is open. */
  id: string
  title: string
  /** A short status shown beside the title even when folded: "3 of 7 shown". */
  summary?: ReactNode
  defaultOpen?: boolean
  style?: CSSProperties
  children: ReactNode
}) {
  // A link to /settings#<id> (the map's "Turn them on in Settings") opens this one.
  const linked = typeof window !== 'undefined' && window.location.hash === `#${id}`
  const [open, setOpen] = useState(() => linked || remembered(id, defaultOpen))
  // Made, and grown: `mounted` goes first on the way in and last on the way out.
  const [mounted, setMounted] = useState(open)
  const [grown, setGrown] = useState(open)
  const root = useRef<HTMLElement>(null)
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

  function toggle() {
    setOpen((o) => {
      try {
        localStorage.setItem(KEY + id, o ? '0' : '1')
      } catch {
        // Private mode or blocked storage: the section still folds, it just forgets.
      }
      return !o
    })
  }

  return (
    <section ref={root} id={id} className="card settings-section" style={style}>
      <h2 className="sect settings-section-title">
        <button type="button" className="settings-section-head" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          <span className="settings-section-name">{title}</span>
          {summary && <span className="sect-note">{summary}</span>}
          <CaretDownIcon className="settings-section-caret" size={18} aria-hidden />
        </button>
      </h2>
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
