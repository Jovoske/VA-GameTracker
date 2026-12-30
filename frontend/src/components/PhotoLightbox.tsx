import { CaretLeftIcon } from '@phosphor-icons/react/dist/csr/CaretLeft'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle'
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple'
import { ImageBrokenIcon } from '@phosphor-icons/react/dist/csr/ImageBroken'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { MagnifyingGlassMinusIcon } from '@phosphor-icons/react/dist/csr/MagnifyingGlassMinus'
import { MagnifyingGlassPlusIcon } from '@phosphor-icons/react/dist/csr/MagnifyingGlassPlus'
import { PauseIcon } from '@phosphor-icons/react/dist/csr/Pause'
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple'
import { PlayIcon } from '@phosphor-icons/react/dist/csr/Play'
import { UserMinusIcon } from '@phosphor-icons/react/dist/csr/UserMinus'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import { type Failure, api, imageUrl, plainWords, thumbUrl, whenLabel, whoAmI } from '../api'
import { useReducedMotion, useRoomy } from '../hooks'
import { cap, fmtDate, fmtTime, t } from '../i18n'
import { estateStamp } from '../night'
import Overlay, { Sheet } from './Overlay'
import { FixSheet, type PhotoFix, type Saved, fixSpecies, markEmpty, undoFix } from './PhotoFix'
import PhotoNotesPanel from './PhotoNotes'
import { FLICK, HOME, type Spot, type Trail, letGoSpeed, usePhotoStrip } from './photoStrip'
import { useVisitFilm, visitOf } from './visitFilm'

/**
 * The one photo viewer. Cameras, the species gallery on Animals and the class
 * gallery on Insights all open photos through this, so paging, zoom, download
 * and the back button behave the same everywhere. There used to be three: one
 * with paging and two that were a bare <img> you could only look at.
 *
 * A photo goes with the finger: sideways, with the next one coming in beside it, or
 * down, to put it away and be back where it was opened. The arrows and the back arrow
 * do the same, so no gesture has to be known. Where the list holds more photos of the
 * same visit, "Play" shows them one after the other (visitFilm) until the next tap.
 *
 * Under the photo are the team's notes on it and, for members and admins, the
 * "Worth a look" button (PhotoNotes). That band has a fixed height, so the photo
 * keeps its place as you page between photos with and without notes. On a phone
 * turned on its side (and a wide screen) the band goes beside the photo instead,
 * where it costs width the photo has to spare rather than height it hasn't.
 *
 * A photo with a person or a vehicle in it (Photos' "People & vehicles", admins only)
 * has neither notes nor "Wrong?": it never goes to the team. It has "Nobody in it?"
 * instead, for a feeder or a rock the detector read as a vehicle, with Undo.
 *
 * Members and admins also have "Wrong?" (PhotoFix): say what the animal really is,
 * or that there's nothing in it. The viewer shows the new name at once, with Undo,
 * on the photo and on the other photos of its visit that followed it; the list that
 * opened it hears of each through `onFixed`.
 *
 * A list that has more photos than it has loaded (Photos, the species gallery, a
 * camera's strip) says so with `hasMore`, and the viewer asks for the next page
 * (`onNeedMore`) as you swipe towards the end, rather than stopping at "Photo 60 of
 * 60" (audit C-13). When that page can't come, the list says why (`moreError`) and
 * the viewer says so at the end, with Try again, rather than waiting on it.
 */

/** Why the next page of photos didn't come, in words, for `moreError`. */
export function morePhotosFailed(e: unknown): string {
  const x = e as Failure
  if (x.offline) return t('lb.olderNoSignal')
  if (x.timeout) return t('lb.olderNoAnswer')
  return t('lb.olderFailed', { why: plainWords(x.message || '') }).trim()
}

export type LightboxPhoto = {
  id: string
  file_url: string
  captured_at: string
  camera: string
  /** What is in the frame: "Stag", "Sow + piglets (4)", "No animal". */
  label: string
  /** The team's notes on it, when the list knows; 0 spares a call per photo. */
  notes_count?: number
  /** Marked "nothing in it" (Cameras shows these on request). A note on it keeps it. */
  empty?: boolean
  /** The species it shows, when the list knows, to mark it on "Wrong?". */
  species_id?: string | null
  /** Who said what it is, when a hunter did ("Fixed by Pedro"). */
  fixed_by?: string | null
  /** A frame of people or vehicles (Photos' admin-only "People & vehicles"). */
  people?: { person: boolean; vehicle: boolean } | null
}

/** A fix made in this viewer, and how to take it back. */
type Change = { id: string; fix: Saved; before: PhotoFix; choice: string }

/**
 * Where the photo sits on the stage: scale, and offset from centre in px.
 * `snap` is true for a jump the user asked for (double-tap, button, key) and
 * false while a finger is driving it — one animates, the other must not lag.
 */
type View = { s: number; x: number; y: number; snap: boolean }
const FIT: View = { s: 1, x: 0, y: 0, snap: true }
const MAX_ZOOM = 6
const TAP_ZOOM = 2.5
/** A finger that moved less than this pressed; it didn't drag. */
const TAP_PX = 10
type Pt = { x: number; y: number }
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

/** `PL19_2026-09-04_22-05-07.jpg`: the camera and the moment on the estate's clock,
 * as the server names the same photo (routes_images.download_name). */
function downloadName(cam: string, capturedAt: string): string {
  const stem = cam.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'camera'
  return `${stem}_${estateStamp(capturedAt)}.jpg`
}

/** ", with the 2 other photos of this visit": the rest of a burst followed the fix. */
function visitWords(n: number): string {
  if (!n) return ''
  return t('lb.withVisit', { count: n })
}

/** A phone with a share sheet: that is where "Save image" lives. */
const canShareFiles = () =>
  typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
  && window.matchMedia('(pointer: coarse)').matches

export default function PhotoLightbox({
  photos,
  start = 0,
  backLabel,
  zIndex,
  onClose,
  onNotesChange,
  onKept,
  onFixed,
  onPeopleCleared,
  hasMore = false,
  onNeedMore,
  moreError,
}: {
  photos: LightboxPhoto[]
  start?: number
  backLabel: string
  zIndex?: number
  onClose: () => void
  /** A note was added or removed here: the photo's count now, for its tile and strips. */
  onNotesChange?: (imageId: string, count: number) => void
  /** A note kept a photo that was marked "nothing in it": it is an animal photo now. */
  onKept?: (imageId: string) => void
  /** "Wrong?" (or its Undo) changed what the photo is. A list drops a photo that no
   *  longer belongs in it when the viewer closes, never under it. */
  onFixed?: (imageId: string, fix: PhotoFix) => void
  /** An admin said nobody is in a frame of people (true), or took it back (false). */
  onPeopleCleared?: (imageId: string, cleared: boolean) => void
  /** The list has older photos than these; `onNeedMore` asks for the next page. */
  hasMore?: boolean
  onNeedMore?: () => void
  /** The next page didn't come, in words (morePhotosFailed); empty while it is asked again. */
  moreError?: string | null
}) {
  // The photo on show, by id: a list refreshed underneath (a new photo on top, a page
  // dropped) keeps showing the same photo instead of whatever took its place. When it
  // has left the list, the one now in its place, or the last.
  const [shownId, setShownId] = useState(() => photos[Math.min(Math.max(0, start), photos.length - 1)]?.id)
  const lastIdx = useRef(Math.min(Math.max(0, start), photos.length - 1))
  const found = photos.findIndex((p) => p.id === shownId)
  const idx = found >= 0 ? found : Math.max(0, Math.min(lastIdx.current, photos.length - 1))
  lastIdx.current = idx
  const im = photos[idx] as LightboxPhoto | undefined
  // Counts changed in this viewer, so paging back to a photo shows its new notes
  // even when the list that opened the viewer doesn't keep count itself.
  const [counts, setCounts] = useState<Record<string, number>>({})
  // Photos kept as animal photos by a note here, for the same reason.
  const [kept, setKept] = useState<Record<string, true>>({})
  // The note sheet is open: no paging, swiping or zooming until it is done, so a
  // note being written stays with its photo (PhotoNotes asks before throwing it away).
  const [sheetOpen, setSheetOpen] = useState(false)
  // "Wrong?": its sheet, the fixes made here (by photo), and the last one, for Undo.
  const [fixing, setFixing] = useState(false)
  // "Details": the photo's facts in a sheet.
  const [details, setDetails] = useState(false)
  const [fixes, setFixes] = useState<Record<string, PhotoFix>>({})
  const [change, setChange] = useState<Change | null>(null)
  const [undoing, setUndoing] = useState(false)
  const [changeErr, setChangeErr] = useState('')
  const [writer, setWriter] = useState(false)
  const [admin, setAdmin] = useState(false)
  // "Nobody in it?" on a frame of people: what was said here, by photo, and the last
  // one for its Undo.
  const [cleared, setCleared] = useState<Record<string, boolean>>({})
  const [peopleChange, setPeopleChange] = useState<{ id: string; cleared: boolean } | null>(null)
  const [peopleBusy, setPeopleBusy] = useState(false)
  const [peopleErr, setPeopleErr] = useState('')
  // Next was pressed at the end of what is loaded: go on once the next page is in.
  const [waitingMore, setWaitingMore] = useState(false)
  const holding = useRef(false)
  holding.current = sheetOpen || fixing || details
  // Which photos on the stage have come and which didn't, and whose small copy is there
  // meanwhile: each by its own id, so one that slid in is not loading all over again.
  const [came, setCame] = useState<Record<string, 'ready' | 'failed'>>({})
  const [smalls, setSmalls] = useState<Record<string, true>>({})
  // Another go at a photo that didn't come.
  const [tries, setTries] = useState<Record<string, number>>({})
  const imgReady = !!im && came[im.id] === 'ready'
  const imgError = !!im && came[im.id] === 'failed'
  const [saving, setSaving] = useState(false)
  const reduced = useReducedMotion()
  // The small copy every list shows stands in for a photo still on its way. A phone's
  // stage is never larger than the photo; a computer's can be, and there a stand-in
  // would change size when the photo comes.
  const small = !useRoomy()
  const [view, setView] = useState<View>(FIT)
  const viewRef = useRef(view)
  viewRef.current = view
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const smallRef = useRef<HTMLImageElement>(null)
  const strip = usePhotoStrip(im?.id)
  // One finger on a photo that isn't zoomed in. Which way it goes (`way`) is settled in
  // its first few px; from there (`x0`, `y0`) the photo goes along, from where it was.
  const drag = useRef<{ x: number; y: number; t: number; x0: number; y0: number; from: Spot; at: Spot; way: 'side' | 'down' | 'none' | null; trail: Trail } | null>(null)
  const unpulled = useRef<number>()
  useEffect(() => () => window.clearTimeout(unpulled.current), [])
  // The panel's own close (Overlay), for a photo pulled down.
  const closeRef = useRef<() => void>(onClose)
  // Every finger currently on the stage, by pointer id.
  const pointers = useRef(new Map<number, Pt>())
  // q0: the photo point (fit-scale px from its centre) that was under the fingers' midpoint.
  const pinch = useRef<{ d0: number; q0: Pt; s0: number } | null>(null)
  const pan = useRef<{ x: number; y: number; v0: View; moved: boolean } | null>(null)
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null)
  // This press stopped Play, and that is all it does: it is not half of a double-tap,
  // and the button under it waits for the next.
  const stopping = useRef(false)

  // The photos of this visit, for Play: a fix made here counts, as it does in the lists.
  const film = useVisitFilm(small)
  const visit = useMemo(() => visitOf(photos, im?.id, (p) => {
    const f = fixes[p.id] ?? p
    return f.empty && !kept[p.id] ? null : f.species_id ?? f.label
  }), [photos, im?.id, fixes, kept])
  const paused = useRef<string>()
  const filming = film.film?.state === 'playing' ? film.film : null
  const filmBusy = useRef(false)
  filmBusy.current = film.busy

  useEffect(() => {
    let live = true
    whoAmI().then((me) => {
      if (!live) return
      setWriter(me.role !== 'viewer')
      setAdmin(me.role === 'admin')
    }).catch(() => {})
    return () => { live = false }
  }, [])

  // Near the end of what is loaded, ask for the next page while this photo is looked at.
  const needMore = useRef(onNeedMore)
  needMore.current = onNeedMore
  useEffect(() => {
    if (hasMore && idx >= photos.length - 3) needMore.current?.()
  }, [idx, photos.length, hasMore])
  // Next pressed at the end: the next page came, so go on to it. None came: stop.
  useEffect(() => {
    if (!waitingMore) return
    if (idx < photos.length - 1) { setWaitingMore(false); strip.carry(0, 1); step(1, true) } else if (!hasMore) setWaitingMore(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photos.length, hasMore, waitingMore])
  // The page failed (no signal): stop waiting at once and say so at the end; the list
  // also gives up on one that never answers (its timeout), so this is a last resort.
  useEffect(() => { if (waitingMore && moreError) setWaitingMore(false) }, [waitingMore, moreError])
  useEffect(() => {
    if (!waitingMore) return
    const t = window.setTimeout(() => setWaitingMore(false), 25_000)
    return () => window.clearTimeout(t)
  }, [waitingMore])

  // "Changed to Fox. Undo" stays a while, then goes; a failed Undo stays until the next.
  useEffect(() => {
    if (!change || undoing || changeErr) return
    const t = window.setTimeout(() => setChange(null), 10_000)
    return () => window.clearTimeout(t)
  }, [change, undoing, changeErr])

  useEffect(() => {
    if (!peopleChange || peopleBusy || peopleErr) return
    const t = window.setTimeout(() => setPeopleChange(null), 10_000)
    return () => window.clearTimeout(t)
  }, [peopleChange, peopleBusy, peopleErr])

  // Off the stage, a photo is let go of: back on it, it loads again from the phone's
  // own cache, and one that didn't come gets another go.
  useEffect(() => {
    const on = new Set([photos[idx - 1]?.id, photos[idx]?.id, photos[idx + 1]?.id])
    const keep = <T,>(m: Record<string, T>) => (Object.keys(m).every((id) => on.has(id)) ? m
      : Object.fromEntries(Object.entries(m).filter(([id]) => on.has(id))))
    setCame(keep)
    setSmalls(keep)
  }, [idx, photos])

  // Stopped: the last photo played stays up until the one under it is there to take over.
  const stopped = film.film?.state === 'stopped'
  const clearFilm = film.clear
  useEffect(() => {
    if (!stopped) return
    if (imgReady || imgError) { clearFilm(); return }
    const t = window.setTimeout(clearFilm, 1500)
    return () => window.clearTimeout(t)
  }, [stopped, imgReady, imgError, clearFilm])
  // It couldn't play: said for a while, and only on the photo it was asked for.
  const { failed: filmFailed, forget: forgetFilm } = film
  useEffect(() => {
    if (!filmFailed) return
    const t = window.setTimeout(forgetFilm, 10_000)
    return () => window.clearTimeout(t)
  }, [filmFailed, forgetFilm])
  useEffect(forgetFilm, [im?.id, forgetFilm])
  // The phone went in the pocket.
  const haltRef = useRef(halt)
  haltRef.current = halt
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') haltRef.current() }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [])

  // Keyboard: ← → to move, + − 0 to zoom. Escape belongs to Overlay, so that
  // every panel in the app answers it rather than only this one.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (holding.current) return
      // Typing a note is not paging or zooming.
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      // While it plays, any of these only stops it, on the photo that is there.
      if (/^(ArrowLeft|ArrowRight|[+=0-])$/.test(e.key) && haltRef.current()) return
      if (e.key === 'ArrowLeft') step(-1)
      if (e.key === 'ArrowRight') step(1)
      if (e.key === '+' || e.key === '=') setView((v) => zoomAt(v.s * 1.5, { x: 0, y: 0 }, v, true))
      if (e.key === '-') setView((v) => zoomAt(v.s / 1.5, { x: 0, y: 0 }, v, true))
      if (e.key === '0') setView(FIT)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, photos])

  // Wheel zoom wants preventDefault (ctrl+wheel would otherwise zoom the whole
  // page), and React registers wheel as passive, so this one is bound by hand.
  useEffect(() => {
    const st = stageRef.current
    if (!st) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (filmBusy.current) return
      const v = viewRef.current
      // A trackpad pinch arrives as ctrl+wheel in small deltas, a mouse wheel in
      // big steps; exp() makes both feel proportional.
      setView(zoomAt(v.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), local(e.clientX, e.clientY), v, false))
    }
    st.addEventListener('wheel', onWheel, { passive: false })
    return () => st.removeEventListener('wheel', onWheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Move through the photos, stopping at both ends, or asking for more at the end.
   *  True when there was a photo to go to. */
  function step(d: number, force = false): boolean {
    const i = idx + d
    if (!force && holding.current) return false
    if (i >= photos.length && hasMore) {
      setWaitingMore(true)
      onNeedMore?.()
      return false
    }
    if (i < 0 || i >= photos.length) return false
    show(photos[i].id)
    return true
  }

  /** Make a photo the one on show. One that didn't come while it waited beside the last
   *  is asked for again: the signal may be back. */
  function show(id: string) {
    setView(FIT)
    if (came[id] === 'failed') retry(id)
    setShownId(id)
  }

  function retry(id: string) {
    setCame(({ [id]: _gone, ...rest }) => rest)
    setTries((n) => ({ ...n, [id]: (n[id] ?? 0) + 1 }))
  }

  /** Play this visit, from where it was paused or from its first photo. */
  function playVisit() {
    if (holding.current) return
    setView(FIT)
    film.play(visit, paused.current === im?.id ? paused.current : undefined)
  }

  /** Stop playing, on the photo that is there: from here on everything (the words, the
   *  notes, Save) is about that one. True when something was playing. */
  function halt(): boolean {
    if (!film.busy) return false
    const id = film.stop()
    if (id && photos.some((p) => p.id === id)) {
      paused.current = id
      if (id !== im?.id) show(id)
    }
    return true
  }

  /** A press anywhere but on Play itself stops it, and does nothing else: a note or a fix
   *  is about a photo somebody looked at, not the one that happened to be passing. */
  function pressed(e: ReactPointerEvent | ReactMouseEvent) {
    if ((e.target as Element).closest('.lb-play')) { stopping.current = false; return }
    if (e.type !== 'click') { stopping.current = halt(); return }
    // A key pressed on a button is a click without a press before it.
    if (!(stopping.current && e.detail) && !halt()) return
    stopping.current = false
    e.preventDefault()
    e.stopPropagation()
  }

  /** The photo's size on the stage at fit. Before it has come, its small copy's, which
   *  fills the stage as the photo will. */
  function fitSize(): { w: number; h: number } {
    const el = imgRef.current
    const st = stageRef.current
    if (el?.offsetWidth) return { w: el.offsetWidth, h: el.offsetHeight }
    const sm = smallRef.current
    if (!st || !sm?.naturalWidth) return { w: 0, h: 0 }
    const k = Math.min(st.clientWidth / sm.naturalWidth, st.clientHeight / sm.naturalHeight)
    return { w: sm.naturalWidth * k, h: sm.naturalHeight * k }
  }

  /** A pointer position in stage-centre coordinates, which is where the photo's transform is anchored. */
  function local(clientX: number, clientY: number): Pt {
    const r = stageRef.current?.getBoundingClientRect()
    if (!r) return { x: 0, y: 0 }
    return { x: clientX - (r.left + r.width / 2), y: clientY - (r.top + r.height / 2) }
  }

  /** Keep the photo on the stage: it may only slide as far as it overflows, and at fit it stays centred. */
  function clampView(v: View): View {
    const s = Math.min(MAX_ZOOM, Math.max(1, v.s))
    const st = stageRef.current
    if (!st) return { ...v, s }
    const { w, h } = fitSize()
    const ox = Math.max(0, (w * s - st.clientWidth) / 2)
    const oy = Math.max(0, (h * s - st.clientHeight) / 2)
    return { ...v, s, x: Math.min(ox, Math.max(-ox, v.x)), y: Math.min(oy, Math.max(-oy, v.y)) }
  }

  /** Put photo point `q` (fit-scale px from its centre) under stage point `m`, at scale `s`. */
  function place(s: number, q: Pt, m: Pt, snap: boolean): View {
    s = Math.min(MAX_ZOOM, Math.max(1, s))
    return clampView({ s, x: m.x - s * q.x, y: m.y - s * q.y, snap })
  }

  /** Rescale so the bit of photo under `p` stays put. */
  function zoomAt(s: number, p: Pt, from: View, snap: boolean): View {
    return place(s, { x: (p.x - from.x) / from.s, y: (p.y - from.y) / from.s }, p, snap)
  }

  /** The viewer around the photo: it thins out as the photo is pulled down. */
  const frame = () => stageRef.current?.closest<HTMLElement>('.lb')

  /** The photo `d` places on, with the strip at `x` now: it comes in from there. */
  function turn(d: 1 | -1, x: number) {
    strip.carry(x, d)
    if (step(d)) return
    strip.carry(0, null)
    strip.put(HOME, true)
  }

  /** The finger let go, or something took over (a second finger, a call): the photo
   *  goes back to its place. */
  function letGo() {
    const d = drag.current
    drag.current = null
    if (!d) return
    strip.put(HOME, true)
    const lb = frame()
    if (d.way !== 'down' || !lb) return
    lb.dataset.pull = 'back'
    lb.style.setProperty('--pull', '0')
    window.clearTimeout(unpulled.current)
    unpulled.current = window.setTimeout(() => { delete lb.dataset.pull }, 320)
  }

  /**
   * One finger on a photo at fit takes it along. Sideways, the next photo comes in
   * beside it; let go past 60 px, or with a flick, and it stays, short of that the
   * first goes back. Down, the photo leaves the viewer thinning out behind it; let go
   * a hand's width on, as a sheet is, and it closes.
   *
   * Once zoomed in, the same finger pans the photo instead, and two fingers
   * pinch. A double-tap toggles between fit and a close look at that spot.
   */
  function pointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (holding.current || (e.pointerType === 'mouse' && e.button !== 0)) return
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* pointer already gone */
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const v = viewRef.current
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      const m = local(mid(a, b).x, mid(a, b).y)
      pinch.current = { d0: Math.max(1, dist(a, b)), q0: { x: (m.x - v.x) / v.s, y: (m.y - v.y) / v.s }, s0: v.s }
      pan.current = null
      film.clear()
      letGo()
    } else if (pointers.current.size === 1) {
      pan.current = { x: e.clientX, y: e.clientY, v0: v, moved: false }
      const from = strip.hold()
      drag.current = v.s > 1 ? null : {
        x: e.clientX, y: e.clientY, t: e.timeStamp, x0: e.clientX, y0: e.clientY, from, at: from, way: null,
        trail: [{ t: e.timeStamp, x: e.clientX, y: e.clientY }],
      }
    }
  }

  function pointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(e.pointerId)) return
    // The mouse button came up where nobody told us (a menu was open).
    if (e.pointerType === 'mouse' && !e.buttons) { pointerCancel(e); return }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = pinch.current
    if (g && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()]
      const m = mid(a, b)
      setView(place(g.s0 * (dist(a, b) / g.d0), g.q0, local(m.x, m.y), false))
      return
    }
    const p = pan.current
    if (p && viewRef.current.s > 1) {
      const dx = e.clientX - p.x
      const dy = e.clientY - p.y
      if (Math.abs(dx) + Math.abs(dy) > 4) p.moved = true
      setView(clampView({ ...p.v0, x: p.v0.x + dx, y: p.v0.y + dy, snap: false }))
      return
    }
    const d = drag.current
    if (!d) return
    d.trail = [...d.trail.filter((q) => e.timeStamp - q.t < 200), { t: e.timeStamp, x: e.clientX, y: e.clientY }]
    if (!d.way) {
      const dx = Math.abs(e.clientX - d.x)
      const dy = e.clientY - d.y
      if (Math.hypot(dx, dy) < TAP_PX) return
      film.clear() // the last photo played may still be up; from here it is this one that moves
      d.way = dx >= Math.abs(dy) ? 'side' : dy > 0 ? 'down' : 'none'
      d.x0 = e.clientX
      d.y0 = e.clientY
      if (d.way === 'down') { window.clearTimeout(unpulled.current); const lb = frame(); if (lb) lb.dataset.pull = 'on' }
    }
    const dx = e.clientX - d.x0
    if (d.way === 'side') {
      // Nothing beside it that way: it gives a little, and that says so.
      const end = photos[idx + (dx < 0 ? 1 : -1)] ? 1 : 0.3
      d.at = { x: d.from.x + dx * end, y: d.from.y, k: 1 }
    } else if (d.way === 'down') {
      const down = Math.max(0, e.clientY - d.y0)
      const far = Math.min(1, down / (0.6 * (stageRef.current?.clientHeight || 1)))
      d.at = { x: d.from.x + dx, y: d.from.y + down, k: 1 - 0.15 * far }
      frame()?.style.setProperty('--pull', far.toFixed(3))
    } else return
    strip.put(d.at, false)
  }

  function pointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(e.pointerId)
    if (pinch.current) {
      if (pointers.current.size >= 2) return
      pinch.current = null
      // Let go with barely any zoom left and it means "back to fit".
      const v = viewRef.current.s < 1.05 ? FIT : viewRef.current
      setView(v)
      // A finger still down carries on as a pan from where it is now.
      const [rest] = [...pointers.current.values()]
      pan.current = rest ? { x: rest.x, y: rest.y, v0: v, moved: true } : null
      return
    }
    const p = pan.current
    pan.current = null
    if (viewRef.current.s > 1) {
      if (p && !p.moved) tap(e)
      return
    }
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    const dt = Math.max(1, e.timeStamp - d.t)
    const speed = letGoSpeed([...d.trail, { t: e.timeStamp, x: e.clientX, y: e.clientY }])
    const back = Math.abs(speed.x) > FLICK && Math.sign(speed.x) !== Math.sign(dx)
    if (d.way === 'side' && !back && (Math.abs(dx) > 60 || Math.abs(dx) / dt > FLICK)) {
      drag.current = null
      turn(dx < 0 ? 1 : -1, d.at.x)
    } else if (d.way === 'down' && speed.y > -FLICK && (dy > 96 || (dy > 24 && dy / dt > 0.5))) {
      drag.current = null
      strip.put({ ...d.at, y: d.at.y + 48 }, true)
      closeRef.current()
    } else {
      letGo()
      if (!d.way) tap(e)
    }
  }

  function pointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinch.current = null
    if (pointers.current.size === 0) {
      pan.current = null
      letGo()
    }
  }

  /** Two taps on the same spot within a third of a second: zoom in there, or back out. */
  function tap(e: ReactPointerEvent<HTMLDivElement>) {
    if (stopping.current) { lastTap.current = null; return }
    const l = lastTap.current
    if (l && e.timeStamp - l.t < 320 && Math.hypot(e.clientX - l.x, e.clientY - l.y) < 24) {
      lastTap.current = null
      const v = viewRef.current
      setView(v.s > 1 ? FIT : zoomAt(TAP_ZOOM, local(e.clientX, e.clientY), v, true))
      return
    }
    lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY }
  }

  function toggleZoom() {
    const v = viewRef.current
    setView(v.s > 1 ? FIT : zoomAt(TAP_ZOOM, { x: 0, y: 0 }, v, true))
  }

  // On a phone, the photo on show is also read into a file for the share sheet once
  // it has loaded (from the browser's cache, so it costs nothing more). The share has
  // to start inside the tap: it used to download the photo first, and on a slow link
  // the tap had expired by then and the phone opened the photo in a tab (C-29).
  const shareFile = useRef<{ id: string; file: File } | null>(null)
  useEffect(() => {
    if (!imgReady || !im || !canShareFiles()) return
    if (shareFile.current?.id === im.id) return
    let live = true
    const { id, file_url, camera, captured_at } = im
    fetch(imageUrl(file_url))
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((blob) => {
        if (live) shareFile.current = { id, file: new File([blob], downloadName(camera, captured_at), { type: blob.type || 'image/jpeg' }) }
      })
      .catch(() => {})
    return () => { live = false }
  }, [imgReady, im])

  // Nothing left to show (the list emptied under the viewer): close rather than crash.
  useEffect(() => { if (!im) onClose() }, [im, onClose])
  if (!im) return null

  function download() {
    if (saving || !im) return
    const src = imageUrl(im.file_url)
    const name = downloadName(im.camera, im.captured_at)
    const ready = shareFile.current?.id === im.id ? shareFile.current.file : null
    // On a phone the share sheet is where "Save Image" lives; a download link
    // on iOS opens the photo in a tab the user then has to find a way out of.
    if (ready && canShareFiles() && navigator.canShare({ files: [ready] })) {
      setSaving(true)
      navigator.share({ files: [ready], title: name })
        .catch(() => { /* dismissed, or refused: nothing to say */ })
        .finally(() => setSaving(false))
      return
    }
    // Everywhere else (and a phone still reading the photo): the server marks it as
    // an attachment and names it.
    const a = document.createElement('a')
    a.href = `${src}${src.includes('?') ? '&' : '?'}download=1`
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  /** What the photo is now, as this viewer knows it. */
  const current = (p: LightboxPhoto): PhotoFix => fixes[p.id] ?? {
    label: p.empty && kept[p.id] ? t('lb.animal') : p.label,
    species_id: p.species_id ?? null,
    empty: !!p.empty && !kept[p.id],
    hidden: false,
    fixed_by: p.fixed_by ?? null,
  }

  /** The photo is `fix` now, and the other photos of its visit what `fix.visit` says. */
  function apply(id: string, fix: Saved) {
    const { visit, ...mine } = fix
    setFixes((f) => ({ ...f, [id]: mine, ...Object.fromEntries(visit.map((v) => [v.id, v.fix])) }))
    onFixed?.(id, mine)
    for (const v of visit) onFixed?.(v.id, v.fix)
  }

  function fixed(id: string, fix: Saved, before: PhotoFix, choice: string) {
    apply(id, fix)
    setChange({ id, fix, before, choice })
    setChangeErr('')
  }

  /** Take the last fix back: "nothing here" is kept again; a species goes back to
   *  what it was (a hunter's earlier fix), or to what the AI said. */
  async function undo() {
    if (!change || undoing) return
    const { id, before, choice } = change
    setUndoing(true)
    setChangeErr('')
    try {
      let back: Saved
      if (choice === 'nothing') {
        await markEmpty(id, false)
        back = { ...before, empty: false, visit: [] }
      } else if (!before.empty && before.fixed_by && before.species_id) {
        back = await fixSpecies(id, before.species_id)
      } else {
        back = await undoFix(id)
      }
      apply(id, back)
      setChange(null)
    } catch (e) {
      const x = e as Failure
      setChangeErr(x.offline ? t('lb.undoNoSignal') : x.timeout ? t('lb.undoNoAnswer') : t('lb.undoFailed', { why: x.message }))
    } finally {
      setUndoing(false)
    }
  }

  /** Say nobody is in this frame of people (a feeder read as a vehicle), or take it back. */
  async function clearPeople(id: string, yes: boolean) {
    if (peopleBusy) return
    setPeopleBusy(true)
    setPeopleErr('')
    try {
      await api(`/images/${id}/people`, { method: 'POST', body: JSON.stringify({ cleared: yes }), timeoutMs: 20_000 })
      setCleared((c) => ({ ...c, [id]: yes }))
      setPeopleChange({ id, cleared: yes })
      onPeopleCleared?.(id, yes)
    } catch (e) {
      const x = e as Failure
      setPeopleChange({ id, cleared: yes })  // what was asked for, for Try again
      setPeopleErr(x.offline ? t('lb.saveNoSignal') : x.timeout ? t('lb.saveNoAnswer') : t('lb.saveFailed', { why: x.message }))
    } finally {
      setPeopleBusy(false)
    }
  }

  // Kept by a note here: no longer "No animal", and nothing for the sheet to keep.
  // A fix made here wins over what the list said.
  const now = current(im)
  const empty = now.empty
  const label = now.label
  const shownChange = change && change.id === im.id ? change : null
  const peopleFrame = !!im.people
  const nobody = !!cleared[im.id]
  const shownPeople = peopleChange && peopleChange.id === im.id ? peopleChange : null
  // The bar says when, as the photo list's headings do ("Last night, 21:40"); the
  // facts sheet has the whole date.
  const when = whenLabel(filming ? filming.frames[filming.at].taken : im.captured_at)
  const of = `${photos.length}${hasMore ? '+' : ''}`
  // A toast over the photo keeps its taps: they are not a swipe or a double-tap.
  const own = {
    onPointerDown: (e: { stopPropagation: () => void }) => e.stopPropagation(),
    onPointerUp: (e: { stopPropagation: () => void }) => e.stopPropagation(),
    onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  }
  const busySheet = sheetOpen || fixing || details

  // What can be done with the photo, after "Worth a look" (PhotoNotes puts that first).
  const actions = (
    <>
      {peopleFrame && admin && !nobody && (
        <button type="button" className="lb-action" onClick={() => clearPeople(im.id, true)} disabled={peopleBusy}
          aria-label={t('lb.nobodyLabel')} title={t('lb.nobodyTitle')}>
          <UserMinusIcon size={24} aria-hidden="true" /><span>{t('lb.nobody')}</span>
        </button>
      )}
      {writer && !peopleFrame && (
        <button type="button" className="lb-action lb-fix-open" onClick={() => { setChange(null); setFixing(true) }}
          disabled={busySheet} aria-label={t('lb.wrongLabel')} title={t('lb.wrongTitle')}>
          <PencilSimpleIcon size={24} aria-hidden="true" /><span>{t('lb.wrong')}</span>
        </button>
      )}
      <button type="button" className="lb-action" onClick={() => setDetails(true)} disabled={busySheet}>
        <InfoIcon size={24} aria-hidden="true" /><span>{t('lb.details')}</span>
      </button>
      <button type="button" className="lb-action" onClick={download} disabled={saving} aria-label={t('lb.save')}>
        <DownloadSimpleIcon size={24} aria-hidden="true" /><span>{t('common.save')}</span>
      </button>
    </>
  )

  return (
    <Overlay
      className="lb"
      label={t('lb.label', { camera: im.camera, n: idx + 1, of })}
      title={when}
      backLabel={backLabel}
      onClose={onClose}
      backdrop="transparent"
      zIndex={zIndex}
      tools={
        <button type="button" className="icon-btn" onClick={() => { if (!halt()) toggleZoom() }}
          aria-label={view.s > 1 ? t('lb.fitLabel') : t('lb.zoomIn')} title={view.s > 1 ? t('lb.fit') : t('lb.zoomTitle')}>
          {view.s > 1 ? <MagnifyingGlassMinusIcon size={24} aria-hidden="true" /> : <MagnifyingGlassPlusIcon size={24} aria-hidden="true" />}
        </button>
      }
    >
      {(close) => { closeRef.current = close; return (
        <>
          {/* The viewer's own ground, apart from the photo: pulled down, the photo stays
              whole while this lets the page under it through. */}
          <div className="lb-ground" aria-hidden="true" />
          {/* The photo with its pager, and under it (beside it on a phone on its side)
              what it is, the team's notes and what can be done with it. */}
          <div className="lb-body" data-playing={film.busy || undefined} onPointerDownCapture={pressed} onClickCapture={pressed}>
            <div className="lb-main">
              {/* A stage of fixed size. Photos come off the cameras at mixed aspect
                  ratios, and letting each one set the frame meant the picture jumped
                  around the screen as you paged through. */}
              <div
                ref={stageRef}
                className="ov-panel lb-stage"
                data-zoomed={view.s > 1 || undefined}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={pointerDown}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerCancel}
              >
                {imgError && !smalls[im.id] && (
                  <div role="alert" className="lb-status">
                    <ImageBrokenIcon size={32} aria-hidden="true" /><p>{t('lb.didntLoad')}</p>
                  </div>
                )}
                {!imgReady && !imgError && (
                  <div role="status" className={smalls[im.id] ? 'lb-status lb-status--corner' : 'lb-status'}>
                    <span className="spinner" aria-hidden="true" /><span className="sr-only">{t('lb.loading')}</span>
                  </div>
                )}
                {waitingMore && (
                  <div role="status" className="lb-status lb-status--more">
                    <span className="spinner" aria-hidden="true" /><p>{t('lb.loadingOlder')}</p>
                  </div>
                )}
                {/* The photo with its neighbours either side, moved as one (photoStrip). A
                    neighbour's photo waits for this one, so on a weak signal the one
                    looked at comes first; its small copy is there meanwhile. */}
                <div ref={strip.ref} className="lb-strip">
                  {[photos[idx - 1], im, photos[idx + 1]].map((p, i) => {
                    if (!p) return null
                    const shown = i === 1
                    const ready = came[p.id] === 'ready'
                    const snap = (shown && view.snap && !reduced) || undefined
                    // The one computed value: where the finger or the zoom has put the photo.
                    const place = shown ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` } : undefined
                    return (
                      <div key={p.id} className="lb-slide" data-side={i - 1 || undefined} aria-hidden={!shown || undefined}>
                        {small && (
                          <img ref={shown ? smallRef : undefined} className="lb-small" src={thumbUrl(p.id)} alt="" draggable={false} data-under={ready || undefined}
                            data-snap={snap} style={place} onLoad={() => setSmalls((s) => (s[p.id] ? s : { ...s, [p.id]: true }))} />
                        )}
                        {(shown || came[p.id] || imgReady || imgError) && (
                          <img
                            ref={shown ? imgRef : undefined}
                            key={tries[p.id] ?? 0}
                            className="lb-img"
                            src={imageUrl(p.file_url)}
                            alt={shown ? label : ''}
                            draggable={false}
                            hidden={came[p.id] === 'failed'}
                            data-ready={ready || undefined}
                            data-snap={snap}
                            onLoad={() => setCame((c) => ({ ...c, [p.id]: 'ready' }))}
                            onError={() => setCame((c) => ({ ...c, [p.id]: 'failed' }))}
                            style={place}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
                {film.film && film.film.state !== 'loading' && (
                  <div className="lb-film" aria-hidden="true">
                    {film.film.frames.map((f, i) => (
                      <div key={f.id} className="lb-frame" data-on={i === film.film!.at || undefined}>
                        {small && <img className="lb-small" src={f.small} alt="" decoding="sync" />}
                        {f.whole && <img className="lb-img" data-ready src={f.full} alt="" decoding="sync" />}
                      </div>
                    ))}
                  </div>
                )}
                <div className="lb-toasts">
                  {imgError && smalls[im.id] && (
                    <div className="lb-toast" role="alert" {...own}>
                      <WarningCircleIcon size={20} aria-hidden="true" />
                      <span>{t('lb.smallOnly')}</span>
                      <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={() => retry(im.id)}>{t('common.tryAgain')}</button>
                    </div>
                  )}
                  {film.failed && (
                    <div className="lb-toast" role="alert" {...own}>
                      <WarningCircleIcon size={20} aria-hidden="true" />
                      <span>{t('lb.playFailed')}</span>
                      <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={playVisit}>{t('common.tryAgain')}</button>
                    </div>
                  )}
                  {!waitingMore && moreError && hasMore && idx === photos.length - 1 && (
                    <div className="lb-toast lb-more-err" role="alert" {...own}>
                      <WarningCircleIcon size={20} aria-hidden="true" />
                      <span>{moreError}</span>
                      <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={() => step(1, true)}>{t('common.tryAgain')}</button>
                    </div>
                  )}
                  {shownChange && (
                    <div className="lb-toast" role={changeErr ? 'alert' : 'status'} {...own}>
                      {changeErr ? <WarningCircleIcon size={20} aria-hidden="true" /> : <CheckCircleIcon size={20} aria-hidden="true" />}
                      <span>
                        {changeErr || (shownChange.choice === 'nothing'
                          ? t('lb.markedNothing')
                          : `${t('lb.changedTo', { label: shownChange.fix.label, visit: visitWords(shownChange.fix.visit.length) })}${shownChange.fix.hidden ? ` ${t('lb.hiddenLeaves')}` : ''}`)}
                      </span>
                      <button type="button" className="btn btn--quiet btn--small btn--inline" onClick={undo} disabled={undoing}>{undoing ? t('lb.undoing') : t('common.undo')}</button>
                    </div>
                  )}
                  {shownPeople && (
                    <div className="lb-toast" role={peopleErr ? 'alert' : 'status'} {...own}>
                      {peopleErr ? <WarningCircleIcon size={20} aria-hidden="true" /> : <CheckCircleIcon size={20} aria-hidden="true" />}
                      <span>{peopleErr || (shownPeople.cleared ? t('lb.markedNobody') : t('lb.backWithPeople'))}</span>
                      {(shownPeople.cleared || peopleErr) && (
                        <button type="button" className="btn btn--quiet btn--small btn--inline" disabled={peopleBusy}
                          onClick={() => clearPeople(im.id, peopleErr ? shownPeople.cleared : false)}>
                          {peopleBusy ? t('common.saving') : peopleErr ? t('common.tryAgain') : t('common.undo')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div className="lb-pager" onClick={(e) => e.stopPropagation()}>
                <button type="button" className="icon-btn lb-nav lb-nav--prev" disabled={idx === 0 || busySheet}
                  onClick={() => step(-1)} aria-label={t('lb.prev')}>
                  <CaretLeftIcon size={24} aria-hidden="true" />
                </button>
                {/* Where you are, and Play where there is more of this visit to see: while
                    it runs, the count is the visit's. */}
                <div className="lb-mid">
                  <span className="lb-count">
                    <span data-off={!!filming || undefined}>{t('lb.count', { n: idx + 1, of })}</span>
                    {filming && <span>{t('lb.count', { n: filming.at + 1, of: filming.frames.length })}</span>}
                  </span>
                  {visit.length > 1 && (
                    <button type="button" className="btn btn--secondary btn--small btn--inline lb-play" disabled={busySheet}
                      aria-label={film.busy ? t('replay.pause') : t('lb.playLabel', { count: visit.length })}
                      title={film.busy ? t('replay.pause') : t('lb.playLabel', { count: visit.length })}
                      onClick={() => { if (!halt()) playVisit() }}>
                      {/* Both faces keep their room, so the button doesn't move under the thumb. */}
                      <span className="lb-play-face" data-off={!!filming || undefined} aria-hidden="true">
                        {film.busy ? <span className="spinner" /> : <PlayIcon size={18} weight="fill" />}
                        <span className="lb-play-word">{t('replay.play')}</span>
                      </span>
                      <span className="lb-play-face" data-off={!filming || undefined} aria-hidden="true">
                        <PauseIcon size={18} weight="fill" />
                        <span className="lb-play-word">{t('replay.pause')}</span>
                      </span>
                    </button>
                  )}
                </div>
                <button type="button" className="icon-btn lb-nav lb-nav--next"
                  disabled={(idx === photos.length - 1 && !hasMore) || busySheet || waitingMore}
                  onClick={() => step(1)} aria-label={t('lb.next')}>
                  <CaretRightIcon size={24} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="lb-side" onClick={(e) => e.stopPropagation()}>
              <div className="lb-caption">
                <span className="lb-label" data-label>{label}</span>
                <span className="lb-sub">
                  <span>{im.camera}</span>
                  {now.fixed_by && <span className="lb-fixed-by">{t('lb.fixedBy', { name: now.fixed_by })}</span>}
                </span>
              </div>
              {peopleFrame ? (
                <>
                  <div className="lb-people">
                    <div className="notice notice--people lb-people-note">
                      <UserMinusIcon size={20} aria-hidden="true" />
                      <div className="notice-body"><span>{nobody ? t('lb.nobodyNow') : t('lb.adminsOnly')}</span></div>
                    </div>
                  </div>
                  <div className="lb-actions">{actions}</div>
                </>
              ) : <PhotoNotesPanel
                key={im.id}
                imageId={im.id}
                label={label}
                camera={im.camera}
                count={counts[im.id] ?? im.notes_count}
                empty={empty}
                actions={actions}
                busy={fixing || details}
                onCount={(id, n) => {
                  setCounts((c) => ({ ...c, [id]: n }))
                  onNotesChange?.(id, n)
                }}
                onSheet={setSheetOpen}
                onKept={(id) => {
                  setKept((k) => ({ ...k, [id]: true }))
                  setFixes((f) => {
                    if (!f[id]) return f
                    const { [id]: _gone, ...rest } = f
                    return rest
                  })
                  onKept?.(id)
                }}
              />}
            </div>
          </div>
          {fixing && (
            <FixSheet
              imageId={im.id}
              label={label}
              camera={im.camera}
              speciesId={now.species_id}
              empty={empty}
              onClose={() => setFixing(false)}
              onFixed={(fix, choice) => {
                setFixing(false)
                fixed(im.id, fix, now, choice)
              }}
            />
          )}
          {details && (
            <Sheet label={t('lb.details')} title={t('lb.details')} onClose={() => setDetails(false)}>
              <dl className="facts lb-facts">
                <div><dt>{t('lb.factWhat')}</dt><dd>{label}</dd></div>
                <div><dt>{t('lb.factCamera')}</dt><dd>{im.camera}</dd></div>
                <div><dt>{t('lb.factTaken')}</dt><dd>{cap(fmtDate(im.captured_at, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}, {fmtTime(im.captured_at)}</dd></div>
                {!peopleFrame && <div><dt>{t('lb.factNamedBy')}</dt><dd>{now.fixed_by ?? t('lb.namedAuto')}</dd></div>}
                <div><dt>{t('lb.factPlace')}</dt><dd>{t('lb.count', { n: idx + 1, of })}</dd></div>
              </dl>
            </Sheet>
          )}
        </>
      ) }}
    </Overlay>
  )
}
