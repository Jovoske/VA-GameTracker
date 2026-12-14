import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowsClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowsClockwise'
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { ImagesIcon } from '@phosphor-icons/react/dist/csr/Images'
import { InfoIcon } from '@phosphor-icons/react/dist/csr/Info'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { Link, useSearchParams } from 'react-router-dom'
import { type Got, ageLabel, api, getFresh, noAnswerWords, peek, peekMe, thumbUrl } from '../api'
import PhotoLightbox, { type LightboxPhoto, morePhotosFailed } from '../components/PhotoLightbox'
import HighlightStrip, { NoteMark } from '../components/WorthALook'
import type { PhotoFix } from '../components/PhotoFix'
import { useOnServerLanguage, useRefetchOnReturn } from '../hooks'
import { fmtNumber, fmtTime, t, useLang } from '../i18n'
import { photoHeading } from '../night'
import './photos.css'

/**
 * Every animal photo from every camera, newest first, under headings by night as
 * the server counts nights ("Last night", "Thu night": 18:00 to 06:00 on the estate's
 * clock) and by day for the daytime ones ("Today", "Yesterday"), three square tiles
 * to a row as a phone's own gallery has them. Pick the animals with the chips and the
 * cameras in the sheet the Cameras chip opens, or none for everything ("Everything"
 * is the reset). Empty frames and hidden animals (Settings) never appear here. Above
 * them, the photos the team marked "Worth a look", once there are any.
 *
 * Frames with a person or a vehicle in them are never in the feed. An admin has them
 * apart, behind the "People & vehicles" chip (feature 25); nobody else ever sees them.
 *
 * A photo of nothing but animals hidden in Settings is in no list either, and used to
 * be nowhere at all. An admin has those behind the "Hidden animals" chip, so a photo
 * the cameras sent is never silently missing: the note says why, and the viewer's
 * "Fix" names one that was read as the wrong animal.
 */

type Filters = {
  /** How many photos "People & vehicles" has: admins only, null for everyone else. */
  people?: number | null
  /** How many photos "Hidden animals" has: admins only, null for everyone else. */
  hidden?: number | null
  species: { id: string; common_name: string; count: number }[]
  cameras: { id: string; name: string; count: number }[]
}
type Photo = {
  image_id: string
  file_url: string
  captured_at: string
  camera: string
  camera_id: string
  label: string
  species_id: string | null
  group_size: number | null
  notes_count: number
  fixed_by?: string | null
  /** In "People & vehicles" only: what the detector saw. */
  has_person?: boolean
  has_vehicle?: boolean
}
/** A page, and where the next starts: the last photo's time and id (a burst can
 *  share one time, and paging by time alone skipped its frames at a page break). */
type Page = { items: Photo[]; next_before: string | null; next_before_id?: string | null }
type Cursor = { before: string; before_id: string | null }
const cursorOf = (p: Page): Cursor | null => (p.next_before ? { before: p.next_before, before_id: p.next_before_id ?? null } : null)
type Failure = Error & { status?: number }

const toViewer = (p: Photo): LightboxPhoto => ({
  id: p.image_id, file_url: p.file_url, captured_at: p.captured_at, camera: p.camera, label: p.label, notes_count: p.notes_count,
  species_id: p.species_id, fixed_by: p.fixed_by,
  people: p.has_person != null || p.has_vehicle != null ? { person: !!p.has_person, vehicle: !!p.has_vehicle } : null,
})

const PICK_KEY = 'gs.photos.pick'
const PAGE = 60

const TOP_ANIMALS = 5

type Pick = { species: string[]; cameras: string[]; people?: boolean; hidden?: boolean }

function readPick(): Pick {
  try {
    const v = JSON.parse(localStorage.getItem(PICK_KEY) || '')
    // "People & vehicles" and "Hidden animals" only for an admin: a phone signed in as
    // someone else since never asks for them.
    const admin = peekMe()?.role === 'admin'
    return { species: v.species ?? [], cameras: v.cameras ?? [], people: !!v.people && admin, hidden: !!v.hidden && !v.people && admin }
  } catch {
    return { species: [], cameras: [] }
  }
}

/** The feed's address for a choice of chips, and for the page after `after`. */
function feedPath(pick: Pick, after?: Cursor | null): string {
  const q = new URLSearchParams()
  if (pick.people) q.set('people', 'true')
  else if (pick.hidden) q.set('hidden', 'true')
  else if (pick.species.length) q.set('species', pick.species.join(','))
  if (pick.cameras.length) q.set('cameras', pick.cameras.join(','))
  if (after) {
    q.set('before', after.before)
    if (after.before_id) q.set('before_id', after.before_id)
  }
  q.set('limit', String(PAGE))
  return `/photos?${q.toString()}`
}

const timeOf = (iso: string) => fmtTime(iso)

/** Newest first, as the server orders the feed: by when the photo was taken, then id. */
const feedOrder = (a: Photo, b: Photo) =>
  Date.parse(b.captured_at) - Date.parse(a.captured_at) || (b.image_id < a.image_id ? -1 : b.image_id > a.image_id ? 1 : 0)

/**
 * One day of the feed: its heading and its tiles.
 *
 * Each older page used to build every tile on the page again, so by the fourth page
 * a swipe that reached the end stalled while 240 photos were made over. A day whose
 * photos have not changed is left as it is. Off screen, the browser skips laying it
 * out and painting it (content-visibility), with its height held by an estimate from
 * its rows so the scroll bar and the position do not jump.
 */
const DayGroup = memo(function DayGroup({ label, start, items, onOpen }: {
  label: string; start: number; items: Photo[]; lang: string; onOpen: (i: number) => void
}) {
  const rows = Math.ceil(items.length / 3)
  return (
    <section className="photos-day-group" aria-label={label} style={{ ['--rows' as string]: rows }}>
      <h2 className="photos-day">{label}</h2>
      <div className="photos-grid">
        {items.map((p, j) => (
          <button
            key={p.image_id}
            type="button"
            className={`photos-tile${p.has_person != null ? ' photos-tile--people' : ''}`}
            onClick={() => onOpen(start + j)}
            aria-label={`${t('wal.atCamera', { label: p.label, camera: p.camera })}, ${timeOf(p.captured_at)}`}
          >
            <img src={thumbUrl(p.image_id)} loading="lazy" decoding="async" draggable={false} alt="" />
            <NoteMark count={p.notes_count} />
            <span className="photos-tile-meta" aria-hidden="true">
              <span className="photos-tile-label">{p.label}</span>
              {p.group_size && p.group_size > 1 ? <span className="photos-tile-n">{p.group_size}</span> : null}
              <span className="photos-tile-when">{timeOf(p.captured_at)}</span>
              <span className="photos-tile-cam">{p.camera}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}, (a, b) => a.label === b.label && a.start === b.start && a.lang === b.lang && a.onOpen === b.onOpen
  && a.items.length === b.items.length && a.items.every((p, i) => p === b.items[i]))

export default function Photos() {
  const [params, setParams] = useSearchParams()
  // The chips and the feed this session already has paint on the first frame: set
  // from an effect, the page showed its skeleton for a frame on every return to it.
  const [filters, setFilters] = useState<Filters | null>(() => peek<Filters>('/photos/filters')?.data ?? null)
  const [pick, setPick] = useState<Pick>(() => {
    // A link from a notification names the animal and camera; otherwise last choice.
    const sp = params.get('species')
    const cam = params.get('camera')
    // A camera's card links to what it holds back: its photos of hidden animals.
    const held = params.get('hidden') === '1' && peekMe()?.role === 'admin'
    if (sp || cam || held) return { species: sp && !held ? sp.split(',') : [], cameras: cam ? cam.split(',') : [], hidden: held }
    return readPick()
  })
  // The newest page from earlier in this session paints at once, then the network
  // replaces it: coming back to Photos from another tab is not "Loading…" again.
  const [photos, setPhotos] = useState<Photo[] | null>(() => peek<Page>(feedPath(pick))?.data.items ?? null)
  const [nextBefore, setNextBefore] = useState<Cursor | null>(() => { const hit = peek<Page>(feedPath(pick)); return hit ? cursorOf(hit.data) : null })
  const [loadingMore, setLoadingMore] = useState(false)
  // Why the last older page didn't come: under "Show older photos", and in the viewer.
  const [moreErr, setMoreErr] = useState('')
  // A new choice of chips is on its way: the old photos dim under a "Loading…".
  const [pending, setPending] = useState(false)
  const [err, setErr] = useState('')
  // The feed on screen is what this session saw earlier, because the network didn't answer.
  const [savedCopy, setSavedCopy] = useState<Got<Page> | null>(null)
  const [zoom, setZoom] = useState<number | null>(null)
  // A photo a link named that isn't in the loaded pages: opened with the frames
  // taken just before it (its burst), or on its own.
  const [single, setSingle] = useState<{ items: Photo[]; start: number } | null>(null)
  const [notice, setNotice] = useState('')
  // Bumped when a note changes from the grid, so the strip above asks again.
  const [notesTick, setNotesTick] = useState(0)
  const wantImage = useRef<string | null>(params.get('image'))
  // When that photo was taken (an alert's link carries it), to find it however many
  // newer photos came in since (audit K-07).
  const wantAt = useRef<string | null>(params.get('at'))
  const request = useRef(0)
  // The older page being asked for, by the request it belongs to. A new choice of
  // chips drops it, so a slow page can neither hold "Loading…" for good nor land in
  // the new list (audit C-01).
  const inFlight = useRef<number | null>(null)
  // Photos a fix in the viewer took out of this list: they go when the viewer closes.
  const leaving = useRef(new Set<string>())
  const anyFix = useRef(false)
  const sentinel = useRef<HTMLDivElement>(null)
  const photosRef = useRef(photos)
  photosRef.current = photos
  const nextBeforeRef = useRef(nextBefore)
  nextBeforeRef.current = nextBefore
  // What the page is still asking for; leaving the page drops it (audit K-08).
  const ctl = useRef<AbortController | null>(null)
  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController()
    return ctl.current.signal
  }
  useEffect(() => () => ctl.current?.abort(), [])

  const query = useCallback((after?: Cursor | null) => feedPath(pick, after), [pick])

  const load = useCallback(() => {
    const id = ++request.current
    inFlight.current = null
    setLoadingMore(false)
    setMoreErr('')
    setErr('')
    const hit = peek<Page>(query())
    if (hit) { setPhotos(hit.data.items); setNextBefore(cursorOf(hit.data)) } else setPending(true)
    getFresh<Page>(query(), { signal: signal() })
      .then((got) => {
        if (id !== request.current) return
        setPhotos(got.data.items)
        setNextBefore(cursorOf(got.data))
        setSavedCopy(got.stale ? got : null)
      })
      .catch((e) => { if (id === request.current && (e as Error).name !== 'AbortError') setErr(e.message) })
      .finally(() => { if (id === request.current) setPending(false) })
  }, [query])

  // The chips, once they arrive, also clean the saved pick: an animal hidden or
  // turned off since, or a camera taken down, filtered the feed invisibly with no
  // chip lit (audit C-27, I-07). Only against a fresh list, never a saved one.
  const loadFilters = useCallback(() => {
    const hit = peek<Filters>('/photos/filters')
    if (hit) setFilters(hit.data)
    getFresh<Filters>('/photos/filters', { signal: signal() })
      .then((got) => {
        setFilters(got.data)
        if (got.stale) return
        const sp = new Set(got.data.species.map((x) => x.id))
        const cams = new Set(got.data.cameras.map((x) => x.id))
        // "People & vehicles" is an admin's: gone for anyone the server doesn't count it for.
        const people = got.data.people != null
        const hidden = got.data.hidden != null
        setPick((p) => {
          const next = { species: p.species.filter((x) => sp.has(x)), cameras: p.cameras.filter((x) => cams.has(x)), people: !!p.people && people, hidden: !!p.hidden && hidden }
          if (next.species.length === p.species.length && next.cameras.length === p.cameras.length && next.people === !!p.people && next.hidden === !!p.hidden) return p
          try { localStorage.setItem(PICK_KEY, JSON.stringify(next)) } catch { /* private mode */ }
          return next
        })
      })
      .catch(() => {})
  }, [])

  // Not with a photo open: the list would change under it (and under a note being
  // written, which is often when someone steps out to copy a message). The strip
  // above asks again by itself.
  const viewing = useRef(false)
  viewing.current = zoom != null || single != null

  /**
   * Back in the app: put the photos that came in since into the list.
   *
   * This used to start the list over from the newest 60, which threw away every
   * page scrolled through and, with a photo open, pulled the list out from under
   * the viewer (a black screen, audit C-02 and I-01). Now the pages already loaded
   * stay, and only when more than a page of new photos came in (the hunter was away
   * a long time) does it start over from the newest.
   *
   * Merged by when each photo was taken, not only put on top: the cameras deliver
   * at different delays (SPYPOINT's sync, UBox, an FTP upload), so a photo that
   * arrives late can be older than the newest one already on screen. Anything down
   * to the oldest photo loaded belongs in the list; older ones come with "Show older".
   */
  const loadNewer = useCallback(() => {
    const top = photosRef.current?.[0]
    if (!top) { load(); return }
    const id = request.current
    loadFilters()
    getFresh<Page>(query(), { signal: signal() })
      .then((got) => {
        if (id !== request.current || viewing.current) return
        setSavedCopy(got.stale ? got : null)
        if (got.stale) return
        const page = got.data
        const since = Date.parse(top.captured_at)
        const oldest = page.items[page.items.length - 1]
        if (page.items.length >= PAGE && oldest && Date.parse(oldest.captured_at) > since) {
          // The list starts over: an older page still on its way belongs to the one
          // thrown away. Landing after the new newest page, it left a hole in the feed
          // down to where the old list had got to (audit C-01).
          request.current++
          inFlight.current = null
          setLoadingMore(false)
          setPending(false)
          setMoreErr('')
          setPhotos(page.items)
          setNextBefore(cursorOf(page))
          return
        }
        setPhotos((prev) => {
          if (!prev?.length) return page.items
          const have = new Set(prev.map((p) => p.image_id))
          const floor = Date.parse(prev[prev.length - 1].captured_at)
          const fresh = page.items.filter((p) => !have.has(p.image_id) && (!nextBeforeRef.current || Date.parse(p.captured_at) >= floor))
          return fresh.length ? [...prev, ...fresh].sort(feedOrder) : prev
        })
      })
      .catch(() => {})
  }, [load, loadFilters, query])

  useEffect(load, [load])

  // The button at the top: ask the cameras for new photos (a member or an admin;
  // a viewer's are fetched every 15 minutes) and put what came in into the list.
  // It follows the fetch to its end and never spins for ever.
  const [refreshing, setRefreshing] = useState(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const refresh = useCallback(async () => {
    setRefreshing(true)
    const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms))
    try {
      if (peekMe()?.role !== 'viewer') {
        await api('/cameras/sync', { method: 'POST' })
        const began = Date.now()
        let seen = false
        while (alive.current && Date.now() - began < 3 * 60_000) {
          await wait(2500)
          let st: { status: string }
          try { st = await api<{ status: string }>('/cameras/sync/status') } catch { continue }
          if (st.status === 'running') { seen = true; continue }
          // Photos are in and being looked at: show them as they are named.
          if (st.status === 'identifying') { seen = true; loadNewer(); continue }
          if (seen || Date.now() - began > 15_000) break
        }
      }
    } catch (e) {
      if (alive.current) setNotice(t('cameras.couldntStart', { why: (e as Error).message }))
    }
    if (!alive.current) return
    loadNewer()
    setRefreshing(false)
  }, [loadNewer])
  useEffect(loadFilters, [loadFilters])
  useRefetchOnReturn(() => { if (!viewing.current) loadNewer() }, 120_000)
  // Each photo's animal is named by the server in the person's language: a new one
  // there names them all again, not only the ones that came in since.
  useOnServerLanguage(() => { if (!viewing.current) load() })

  // Open the photo a notification pointed at: in the list when it is on the first
  // page; otherwise, by the time the alert carries, with the frames just before it
  // (a push tapped the next morning can be many pages down by then); otherwise
  // asked for by itself. A photo gone since (hidden, or deleted) says so.
  useEffect(() => {
    const want = wantImage.current
    if (!want || !photos) return
    const taken = Date.parse(wantAt.current ?? '')
    wantImage.current = null
    wantAt.current = null
    setParams({}, { replace: true })
    const at = photos.findIndex((p) => p.image_id === want)
    if (at >= 0) { setZoom(at); return }
    const alone = () => api<Photo>(`/photos/${encodeURIComponent(want)}`, { timeoutMs: 20_000 })
      .then((p) => setSingle({ items: [p], start: 0 }))
    const burst = () => {
      const q = new URLSearchParams()
      if (pick.species.length) q.set('species', pick.species.join(','))
      q.set('before', new Date(taken + 1).toISOString())
      q.set('limit', '6')
      return api<Page>(`/photos?${q.toString()}`, { timeoutMs: 20_000 }).then((page) => {
        const i = page.items.findIndex((p) => p.image_id === want)
        if (i < 0) return alone()
        setSingle({ items: page.items, start: i })
      })
    }
    ;(Number.isFinite(taken) ? burst() : alone())
      .catch((e: Failure) => setNotice(e.status === 404 || e.status === 422
        ? t('photos.gone')
        : t('photos.couldntOpen', { why: e.message })))
  }, [photos, setParams, pick])

  /** A note was added or removed in a viewer: the tile's marker and the strip follow. */
  const notesChanged = useCallback((id: string, n: number) => {
    setPhotos((prev) => prev && prev.map((p) => (p.image_id === id ? { ...p, notes_count: n } : p)))
  }, [])

  const loadMore = useCallback(() => {
    if (!nextBefore || inFlight.current === request.current) return
    const id = request.current
    inFlight.current = id
    setLoadingMore(true)
    setMoreErr('')
    api<Page>(query(nextBefore), { signal: signal(), timeoutMs: 20_000 })
      .then((page) => {
        if (id !== request.current) return
        // Never twice: a late photo merged on return may sit on a page boundary.
        setPhotos((prev) => {
          const have = new Set((prev ?? []).map((p) => p.image_id))
          return [...(prev ?? []), ...page.items.filter((p) => !have.has(p.image_id))]
        })
        setNextBefore(cursorOf(page))
      })
      .catch((e) => { if (id === request.current && (e as Error).name !== 'AbortError') setMoreErr(morePhotosFailed(e)) })
      .finally(() => {
        if (inFlight.current !== id) return
        inFlight.current = null
        setLoadingMore(false)
      })
  }, [nextBefore, query])

  /** "Wrong?" in the viewer: the tile takes the new name now; a photo that no longer
   *  belongs here (nothing in it, a hidden animal, or not one of the chosen animals)
   *  goes when the viewer closes. */
  /** "Nobody in it?" in the viewer: the photo leaves "People & vehicles" when it
   *  closes (and comes back with Undo). */
  const peopleCleared = useCallback((id: string, cleared: boolean) => {
    if (cleared) leaving.current.add(id)
    else leaving.current.delete(id)
    anyFix.current = true
  }, [])
  const photoFixed = useCallback((id: string, fix: PhotoFix) => {
    setPhotos((prev) => prev && prev.map((p) => (p.image_id === id
      ? { ...p, label: fix.empty ? p.label : fix.label, species_id: fix.species_id, fixed_by: fix.fixed_by }
      : p)))
    // In "Hidden animals" it is the other way round: named as an animal that shows,
    // or as nothing, the photo is no longer one of them.
    const off = pick.hidden
      ? fix.empty || !fix.hidden
      : fix.empty || fix.hidden || (pick.species.length > 0 && !pick.species.includes(fix.species_id ?? ''))
    if (off) leaving.current.add(id)
    else leaving.current.delete(id)
    anyFix.current = true
  }, [pick])
  const closeViewer = useCallback(() => {
    setZoom(null)
    setSingle(null)
    if (!anyFix.current) return
    anyFix.current = false
    const gone = new Set(leaving.current)
    leaving.current.clear()
    if (gone.size) setPhotos((prev) => prev && prev.filter((p) => !gone.has(p.image_id)))
    // The chips' counts and the team's strip above say what the photos are now.
    loadFilters()
    setNotesTick((t) => t + 1)
  }, [loadFilters])

  // Keep filling as the person scrolls; the button below is for when that is not wanted.
  useEffect(() => {
    const el = sentinel.current
    if (!el || !nextBefore || !('IntersectionObserver' in window)) return
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMore() }, { rootMargin: '600px' })
    io.observe(el)
    return () => io.disconnect()
  }, [nextBefore, loadMore])

  function choose(next: Pick) {
    setPick(next)
    try { localStorage.setItem(PICK_KEY, JSON.stringify(next)) } catch { /* private mode */ }
  }
  const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  const apart = !!pick.people || !!pick.hidden
  const everything = pick.species.length === 0 && pick.cameras.length === 0 && !apart
  const peopleChip = filters?.people != null && (filters.people > 0 || !!pick.people)
  const hiddenChip = filters?.hidden != null && (filters.hidden > 0 || !!pick.hidden)
  // The animals seen most, in view; the rest behind one tile. A chosen one stays out.
  const [allSpecies, setAllSpecies] = useState(false)
  const bySeen = useMemo(() => [...(filters?.species ?? [])].sort((a, b) => b.count - a.count), [filters])
  const shownSpecies = allSpecies ? bySeen : bySeen.filter((s, i) => i < TOP_ANIMALS || pick.species.includes(s.id))
  const hiddenSpecies = bySeen.length - bySeen.filter((s, i) => i < TOP_ANIMALS || pick.species.includes(s.id)).length
  // Under the title: how many photos the choice holds, when the counts can say.
  const total = useMemo(() => {
    if (!filters) return null
    if (pick.people) return pick.cameras.length ? null : filters.people ?? null
    if (pick.hidden) return pick.cameras.length ? null : filters.hidden ?? null
    const sum = (xs: { count: number }[]) => xs.reduce((n, x) => n + x.count, 0)
    if (!pick.cameras.length) return sum(pick.species.length ? filters.species.filter((x) => pick.species.includes(x.id)) : filters.species)
    if (!pick.species.length) return sum(filters.cameras.filter((x) => pick.cameras.includes(x.id)))
    return null
  }, [filters, pick])
  // By night, as the server counts them: last night's photos after midnight are
  // under "Last night" with the rest of it, not under "Today" (audit I-27); and the
  // daytime ones under the day, as whenSeen says them ("Today", "Yesterday").
  const lang = useLang()
  const grouped = useMemo(() => {
    const out: { day: string; label: string; start: number; items: Photo[] }[] = []
    const now = Date.now()
    ;(photos ?? []).forEach((p, i) => {
      const { key, label } = photoHeading(p.captured_at, now)
      const last = out[out.length - 1]
      if (last && last.day === key) last.items.push(p)
      else out.push({ day: key, label, start: i, items: [p] })
    })
    return out
  }, [photos, lang])

  return (
    <div className="photos">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.photos')}</h1>
          {/* The count written as the language writes numbers ("1,809 photos"); a grouped
              number is never 1, so the plural form still comes out right. */}
          <p className="page-sub photos-sub">{total != null ? t('common.photos', { count: fmtNumber(total) }) : '\u00a0'}</p>
        </div>
        <div className="page-head-actions">
          <button type="button" className="icon-btn photos-refresh" onClick={() => void refresh()} disabled={refreshing}
            aria-label={refreshing ? t('common.checking') : t('cameras.check')} aria-busy={refreshing}>
            <ArrowsClockwiseIcon size={22} aria-hidden="true" />
          </button>
        </div>
      </header>

      {notice && (
        <div className="notice photos-notice" role="status">
          <InfoIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            <span>{notice}</span>
            <div className="notice-actions"><button type="button" className="btn btn--secondary btn--small btn--inline" onClick={() => setNotice('')}>{t('common.ok')}</button></div>
          </div>
        </div>
      )}
      <HighlightStrip refreshKey={notesTick} backLabel={t('photos.back')} onChange={notesChanged}
        onFixed={photoFixed} onClosed={closeViewer} />

      {/* Everything to choose from in view, no sideways scrolling, in about a third
          of a phone's screen: the animals seen most (the rest one tap away) and
          every camera, as small pills. "Everything" and "All cameras"
          head their rows, so the rows need no titles. "Everything" is
          the reset. An animal chosen from the rest stays in view. */}
      <div className="photos-filters" role="group" aria-label={t('photos.filters')} aria-busy={pending}>
        <h2 className="sr-only">{t('nav.animals')}</h2>
        <div className="photos-filter-grid">
          <button type="button" className="choice photos-chip" aria-pressed={everything} onClick={() => choose({ species: [], cameras: [] })}>
            {t('photos.everything')}
          </button>
          {shownSpecies.map((s) => (
            <button key={s.id} type="button" className="choice photos-chip" aria-pressed={!apart && pick.species.includes(s.id)}
              title={t('common.photos', { count: s.count })}
              onClick={() => choose({ cameras: pick.cameras, species: toggleIn(apart ? [] : pick.species, s.id) })}>
              {s.common_name}
            </button>
          ))}
          {hiddenSpecies > 0 && (
            <button type="button" className="choice photos-chip photos-chip--more" aria-expanded={allSpecies}
              onClick={() => setAllSpecies((v) => !v)}>
              {allSpecies ? t('photos.fewerAnimals') : t('photos.moreAnimals', { count: hiddenSpecies })}
            </button>
          )}
          {peopleChip && (
            <button type="button" className="choice photos-chip photos-chip--people" aria-pressed={!!pick.people}
              title={t('photos.peopleTitle', { count: filters?.people ?? 0 })}
              onClick={() => choose({ species: [], cameras: pick.cameras, people: !pick.people })}>
              {t('photos.people')}
            </button>
          )}
          {hiddenChip && (
            <button type="button" className="choice photos-chip photos-chip--hidden" aria-pressed={!!pick.hidden}
              title={t('photos.peopleTitle', { count: filters?.hidden ?? 0 })}
              onClick={() => choose({ species: [], cameras: pick.cameras, hidden: !pick.hidden })}>
              {t('photos.hiddenAnimals')}
            </button>
          )}
          {!filters && [0, 1, 2].map((i) => <span key={i} className="skeleton photos-chip-wait" aria-hidden="true" />)}
        </div>
        {filters && filters.cameras.length > 1 && (
          <>
            <h2 className="sr-only">{t('nav.cameras')}</h2>
            <div className="photos-filter-grid photos-camera-choices" role="group" aria-label={t('nav.cameras')}>
              <button type="button" className="choice" aria-pressed={pick.cameras.length === 0}
                onClick={() => choose({ ...pick, cameras: [] })}>{t('photos.allCameras')}</button>
              {filters.cameras.map((c) => (
                <button key={c.id} type="button" className="choice" aria-pressed={pick.cameras.includes(c.id)}
                  title={t('common.photos', { count: c.count })}
                  onClick={() => choose({ ...pick, cameras: toggleIn(pick.cameras, c.id) })}>
                  {c.name}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {err && (
        <div className="notice notice--danger photos-notice" role="alert">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            <span>{t('photos.couldntLoad', { why: err })}</span>
            <div className="notice-actions"><button type="button" className="btn btn--secondary btn--small btn--inline" onClick={load}>{t('common.tryAgain')}</button></div>
          </div>
        </div>
      )}
      {savedCopy && !err && (
        <div className="notice notice--warn photos-notice" role="status">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            <span>{noAnswerWords(savedCopy.why)} {t('photos.savedCopy', { ago: ageLabel(savedCopy.at) })}</span>
            <div className="notice-actions"><button type="button" className="btn btn--secondary btn--small btn--inline" onClick={load}>{t('common.tryAgain')}</button></div>
          </div>
        </div>
      )}
      {pick.people && (
        <div className="notice notice--people photos-notice photos-people-note">
          <InfoIcon size={20} aria-hidden="true" />
          <div className="notice-body"><span>{t('photos.peopleNote')}</span></div>
        </div>
      )}
      {pick.hidden && (
        <div className="notice photos-notice photos-hidden-note">
          <InfoIcon size={20} aria-hidden="true" />
          <div className="notice-body">
            <span>{t('photos.hiddenNote')}</span>
            <div className="notice-actions"><Link to="/settings" className="btn btn--secondary btn--small btn--inline">{t('nav.settings')}</Link></div>
          </div>
        </div>
      )}
      {/* A new choice of chips on its way: said to a screen reader; the photos dim. */}
      {pending && photos && <span role="status" className="sr-only">{t('common.loading')}</span>}

      {!photos && !err && (
        <div className="photos-grid photos-grid--wait" role="status">
          {Array.from({ length: 12 }, (_, i) => <span key={i} className="skeleton photos-tile-wait" aria-hidden="true" />)}
          <span className="sr-only">{t('photos.loading')}</span>
        </div>
      )}
      {photos && photos.length === 0 && (
        <div className="empty">
          <ImagesIcon size={40} aria-hidden="true" />
          <h2 className="empty-title">{pick.people ? t('photos.noPeople') : pick.hidden ? t('photos.noHidden') : everything ? t('photos.none') : t('photos.noMatch')}</h2>
          {everything && <p className="empty-text">{t('photos.noneHint')}</p>}
          {!everything && (
            <button type="button" className="btn btn--secondary btn--inline" onClick={() => choose({ species: [], cameras: [] })}>{t('photos.showEverything')}</button>
          )}
        </div>
      )}

      <div className="photos-feed" data-pending={pending || undefined}>
        {grouped.map((g) => (
          <DayGroup key={g.day + g.start} label={g.label} start={g.start} items={g.items} lang={lang} onOpen={setZoom} />
        ))}
      </div>

      <div ref={sentinel} aria-hidden="true" className="photos-sentinel" />
      {moreErr && nextBefore && !loadingMore && (
        <div className="notice notice--danger photos-notice" role="alert">
          <WarningCircleIcon size={20} aria-hidden="true" />
          <div className="notice-body"><span>{moreErr}</span></div>
        </div>
      )}
      {nextBefore && (
        <button type="button" className="btn btn--secondary photos-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? t('common.loading') : t('photos.older')}
        </button>
      )}

      <div className="group photos-animals">
        <Link to="/animals" className="row">
          <span className="row-icon"><PawPrintIcon size={20} aria-hidden="true" /></span>
          <span className="row-main"><span className="row-label">{t('photos.animalsLink')}</span></span>
          <span className="row-chevron"><CaretRightIcon size={18} aria-hidden="true" /></span>
        </Link>
      </div>


      {zoom != null && photos && (
        <PhotoLightbox
          photos={photos.map(toViewer)}
          start={zoom}
          backLabel={t('photos.back')}
          onClose={closeViewer}
          onNotesChange={(id, n) => { notesChanged(id, n); setNotesTick((t) => t + 1) }}
          onFixed={photoFixed}
          onPeopleCleared={peopleCleared}
          hasMore={!!nextBefore}
          onNeedMore={loadMore}
          moreError={moreErr}
        />
      )}
      {single && (
        <PhotoLightbox
          photos={single.items.map(toViewer)}
          start={single.start}
          backLabel={t('photos.back')}
          onClose={closeViewer}
          onNotesChange={(id, n) => { notesChanged(id, n); setNotesTick((t) => t + 1) }}
          onFixed={(id, fix) => {
            photoFixed(id, fix)
            setSingle((cur) => cur && { ...cur, items: cur.items.map((p) => (p.image_id === id ? { ...p, label: fix.label } : p)) })
          }}
        />
      )}
    </div>
  )
}
