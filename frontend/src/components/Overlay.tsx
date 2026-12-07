import { ArrowLeftIcon } from '@phosphor-icons/react/dist/csr/ArrowLeft'
import { XIcon } from '@phosphor-icons/react/dist/csr/X'
import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import './viewer.css'

/**
 * Every full-screen panel in the app: the photo lightbox, the herd-makeup
 * gallery, the species gallery, the bare image zooms.
 *
 * There used to be five copies of this. Only the lightbox handled Escape, none
 * of them stopped the page behind from scrolling — so dismissing a photo on a
 * phone left you somewhere else in the list — and all of them appeared as a hard
 * cut, which reads as the app changing screens rather than as something opening
 * on top of what you were already looking at.
 *
 * Children take a `close` callback so a panel's own Close button runs the exit
 * transition instead of yanking the element out from under it. Anything that
 * should scale in gets `className="ov-panel"`. `tools` go in the bar next to the
 * panel's name: the lightbox puts zoom there.
 *
 * `Sheet`, below, is the bottom sheet a panel opens over itself for a few facts
 * or a choice.
 */

// Matches --d-fast in theme.css. The element has to outlive the state that
// opened it for exactly this long.
const EXIT_MS = 150

// Nested overlays are real here — a gallery opens, then a photo zooms on top of
// it — so the scroll lock counts holders rather than toggling a flag, and Escape
// goes to whichever one is actually on top. Every instance listens on `window`,
// so without the stack one Escape would close the photo and the gallery under it
// in the same keystroke.
let locks = 0
const stack: symbol[] = []
// Each open panel is also one entry in the browser history, so the phone's Back
// gesture closes the panel instead of leaving the page it opened over. Ids only
// ever go up: a popstate whose id is below mine means my entry is gone. A reload
// lands on whatever entry was current, panel id and all, so the count starts
// above it rather than at zero.
let seq = (window.history.state?.ov as number | undefined) || 0

function lockScroll(): () => void {
  if (locks === 0) {
    document.body.dataset.prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  locks++
  return () => {
    locks = Math.max(0, locks - 1)
    if (locks === 0) {
      document.body.style.overflow = document.body.dataset.prevOverflow ?? ''
      delete document.body.dataset.prevOverflow
    }
  }
}

export default function Overlay({
  onClose,
  backdrop = 'rgba(0, 0, 0, 0.8)',
  zIndex = 50,
  style,
  className,
  label = t('overlay.gallery'),
  title,
  backLabel = t('common.back'),
  tools,
  children,
}: {
  onClose: () => void
  backdrop?: string
  zIndex?: number
  style?: CSSProperties
  className?: string
  /** The panel's name, for a screen reader and, unless `title` says otherwise, the bar. */
  label?: string
  /** What the bar shows in place of `label`. */
  title?: ReactNode
  backLabel?: string
  tools?: ReactNode
  children: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const closing = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const me = useRef(Symbol('overlay'))
  const root = useRef<HTMLDivElement>(null)
  const timer = useRef<number>()
  const hist = useRef(0)

  useEffect(() => {
    const release = lockScroll()
    const id_ = me.current
    stack.push(id_)
    // Same URL, one more entry. react-router's own state rides along so a reload
    // on this entry still lands on the right page. StrictMode runs this twice in
    // dev, so an entry this instance already pushed is reused, not doubled.
    if (!hist.current || window.history.state?.ov !== hist.current) {
      hist.current = ++seq
      window.history.pushState({ ...(window.history.state ?? {}), ov: hist.current }, '')
    }
    const hid = hist.current
    const onPop = () => {
      const cur = (window.history.state?.ov as number | undefined) ?? 0
      if (cur >= hid) return // still at (or ahead of) my entry: a Forward, not a Back
      dismiss()
    }
    window.addEventListener('popstate', onPop)
    // Flip on the next frame so the transition has two states to move between.
    const previousFocus = document.activeElement as HTMLElement | null
    const id = requestAnimationFrame(() => {
      setOpen(true)
      root.current?.querySelector<HTMLButtonElement>('button')?.focus()
    })
    return () => {
      cancelAnimationFrame(id)
      window.clearTimeout(timer.current)
      window.removeEventListener('popstate', onPop)
      const i = stack.indexOf(id_)
      if (i >= 0) stack.splice(i, 1)
      release()
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** The exit itself: fade out, then tell the owner to unmount us. */
  function dismiss() {
    if (closing.current) return
    closing.current = true
    setOpen(false)
    timer.current = window.setTimeout(() => onCloseRef.current(), EXIT_MS)
  }

  /**
   * A close asked for from inside (the back button, Escape, the backdrop). Leaves
   * at once — never waiting on the history round trip, which is what made the
   * old back button feel dead — and drops its own history entry so the next Back
   * goes where it would have before this panel opened. When Back itself did the
   * closing, the entry is already gone and there is nothing to pop.
   */
  function close() {
    if (closing.current) return
    dismiss()
    if ((window.history.state?.ov as number | undefined) === hist.current) window.history.back()
  }

  // Escape closes, on every overlay rather than just the one that remembered to,
  // and only on the topmost one. Tab stays inside the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== me.current) return
      if (e.key === 'Escape') { e.preventDefault(); close() }
      if (e.key === 'Tab') {
        const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, select, textarea, [tabindex="0"]') ?? [])
          .filter((el) => el.getClientRects().length > 0)
        e.preventDefault()
        const current = controls.indexOf(document.activeElement as HTMLElement)
        const next = current < 0 ? (e.shiftKey ? controls.length - 1 : 0)
          : (current + (e.shiftKey ? -1 : 1) + controls.length) % controls.length
        controls[next]?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      className={className ? `ov ${className}` : 'ov'}
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-open={open}
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
      style={{ background: backdrop, zIndex, ...style }}
    >
      <div className="ov-toolbar" onClick={(e) => e.stopPropagation()}>
        {/* The way back is an arrow at the thumb's corner; its name says where to
            ("Back to photos"), for a screen reader and a long press. */}
        <button type="button" className="icon-btn ov-back" onClick={close} aria-label={backLabel} title={backLabel}>
          <ArrowLeftIcon size={24} aria-hidden="true" />
        </button>
        <span className="ov-title">{title ?? label}</span>
        {tools && <div className="ov-tools">{tools}</div>}
      </div>
      {children(close)}
    </div>
  )
}

/**
 * The top of a bottom sheet: the grab handle, what the sheet is and what it is
 * about, and the button that closes it. Dragging it down a hand's width, or
 * flicking it, closes the sheet the same way the button does.
 */
export function SheetHead({ title, sub, onClose, disabled, closeLabel = t('common.close') }: {
  title: ReactNode
  sub?: ReactNode
  /** Asked to close: the button, or the sheet dragged down. */
  onClose: () => void
  /** A save is on its way: the sheet stays. */
  disabled?: boolean
  closeLabel?: string
}) {
  const drag = useRef<{ y: number; at: number; sheet: HTMLElement } | null>(null)

  function down(e: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || (e.target as HTMLElement).closest('button')) return
    const sheet = e.currentTarget.closest<HTMLElement>('.sheet')
    if (!sheet) return
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* pointer already gone */ }
    drag.current = { y: e.clientY, at: e.timeStamp, sheet }
    sheet.style.transition = 'none'
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (d) d.sheet.style.transform = `translateY(${Math.max(0, e.clientY - d.y)}px)`
  }
  function up(e: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    const d = drag.current
    if (!d) return
    drag.current = null
    const dy = e.clientY - d.y
    const flick = dy / Math.max(1, e.timeStamp - d.at) > 0.5
    // Back to its place either way: a sheet that asks before it closes stays open.
    d.sheet.style.transition = ''
    d.sheet.style.transform = ''
    if (!cancelled && (dy > 96 || (flick && dy > 24))) onClose()
  }

  return (
    <div className="sheet-grab" onPointerDown={down} onPointerMove={move} onPointerUp={(e) => up(e)} onPointerCancel={(e) => up(e, true)}>
      <span className="sheet-handle" aria-hidden="true" />
      <div className="sheet-head">
        <div className="sheet-head-text">
          <h2 className="sheet-title">{title}</h2>
          {sub && <p className="sheet-sub">{sub}</p>}
        </div>
        <button type="button" className="icon-btn" aria-label={closeLabel} onClick={onClose} disabled={disabled}><XIcon size={20} aria-hidden="true" /></button>
      </div>
    </div>
  )
}

/**
 * A bottom sheet over a panel: a few facts, or a choice of large buttons.
 *
 * It holds the panel under it still until it is done: a dim layer takes the taps,
 * Escape and the phone's Back close the sheet rather than the panel (the sheet is
 * one step in the history of its own), Tab goes round the sheet's own buttons, and
 * no other key reaches the panel. While `busy` (a save on its way) nothing closes it.
 *
 * Children that save take `finish`: it drops the sheet's history step and then runs
 * what follows, so Back afterwards goes where it would have before the sheet opened.
 */
export function Sheet({ label, title, sub, className, busy = false, closeLabel, onClose, children }: {
  /** The sheet's name for a screen reader. */
  label: string
  title: ReactNode
  sub?: ReactNode
  className?: string
  busy?: boolean
  closeLabel?: string
  /** Closed without a result: the button, the dim layer, Escape, Back, or dragged down. */
  onClose: () => void
  children: ReactNode | ((finish: (after: () => void) => void) => ReactNode)
}) {
  const root = useRef<HTMLDivElement>(null)
  const done = useRef(false)
  const mark = useRef(`sheet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  /** Gone (saved, or closed): take this sheet's step off the history too. */
  function finish(after: () => void) {
    done.current = true
    if (window.history.state?.sheet === mark.current) window.history.back()
    after()
  }
  const leave = () => { if (!busyRef.current) finish(() => onCloseRef.current()) }
  const leaveRef = useRef(leave)
  leaveRef.current = leave

  // Focus comes to the sheet, and goes back to what opened it.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    root.current?.focus({ preventScroll: true })
    return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }) }
  }, [])

  // The phone's Back closes this sheet, not the panel under it.
  useEffect(() => {
    const me = mark.current
    if (window.history.state?.sheet !== me) window.history.pushState({ ...(window.history.state ?? {}), sheet: me }, '')
    const onPop = () => {
      if (done.current || window.history.state?.sheet === me) return
      if (busyRef.current) {
        // Not yet: put the step back, and let the save finish.
        window.history.pushState({ ...(window.history.state ?? {}), sheet: me }, '')
        return
      }
      done.current = true
      onCloseRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // Escape and Tab belong to the sheet while it is open, before the panel hears them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        leaveRef.current()
      } else if (e.key === 'Tab') {
        const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])
          .filter((el) => el.getClientRects().length > 0)
        if (!controls.length) return
        e.preventDefault()
        e.stopPropagation()
        const at = controls.indexOf(document.activeElement as HTMLElement)
        const next = at < 0 ? (e.shiftKey ? controls.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + controls.length) % controls.length
        controls[next]?.focus()
      } else {
        // Arrows and + - 0 are not the panel's while the sheet is open.
        e.stopPropagation()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  return (
    <>
      <div className="sheet-scrim" aria-hidden="true" onClick={(e) => { e.stopPropagation(); leave() }} onPointerDown={(e) => e.stopPropagation()} />
      <div ref={root} className={className ? `sheet ${className}` : 'sheet'} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
        onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
        <SheetHead title={title} sub={sub} onClose={leave} disabled={busy} closeLabel={closeLabel} />
        <div className="sheet-body">{typeof children === 'function' ? children(finish) : children}</div>
      </div>
    </>
  )
}
