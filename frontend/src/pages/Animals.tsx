import { CheckIcon } from '@phosphor-icons/react/dist/csr/Check'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { type Failure, api, getFresh, peek, peekMe, thumbUrl, whoAmI } from '../api'
import Overlay from '../components/Overlay'
import type { PhotoFix } from '../components/PhotoFix'
import PhotoLightbox, { type LightboxPhoto, morePhotosFailed } from '../components/PhotoLightbox'
import { NoteMark } from '../components/WorthALook'
import { useRefetchOnReturn } from '../hooks'
import { type Key, cap, fmtDate, fmtNumber, t } from '../i18n'
import { nightBefore, nightOf, whenSeen } from '../night'
import './animals.css'

type SpeciesRow = {
  id: string
  name: string
  count: number
  last_seen: string | null
  thumb_image_id: string | null
  /** `key` asks for a class's photos the same in every language (a newer server sends
   *  it); its label is a word in one. */
  classes: { label: string; count: number; key?: string }[]
}
type SpImg = {
  image_id: string
  file_url: string
  captured_at: string
  camera: string
  label: string
  species_id?: string | null
  group_size: number | null
  notes_count: number
  fixed_by?: string | null
}
/** A page of a species' photos; the next starts after the last photo (time and id). */
type SpPage = { items: SpImg[]; next_before: string | null; next_before_id: string | null }
type Cursor = { before: string; before_id: string | null }
const GALLERY_PAGE = 60
type RepeatStatus = {
  state: 'never' | 'queued' | 'waiting' | 'running' | 'done' | 'failed'
  result: { new_candidates?: number; still_to_embed?: number } | null
  error: string | null
}
type Animal = {
  id: string
  label: string
  species: string | null
  species_id: string | null
  status: string
  sightings: number
  first_seen: string | null
  last_seen: string | null
  cameras: number
  confirmed: boolean
  thumb_image_id: string | null
}

/** One animal as GET /animals/{id} gives it: every sighting, newest first. */
type Profile = {
  id: string
  label: string
  species: string | null
  first_seen: string | null
  last_seen: string | null
  sightings: { image_id: string; captured_at: string; camera: string; confirmed: boolean }[]
}

const day = (s: string) => fmtDate(s, { month: 'short', day: 'numeric' })

/** "Seen last night", "Seen Tuesday night", "Last seen 3 Sep": nights as Photos files
 *  them, not 24-hour spans (audit C-14). */
function lastSeen(s: string | null): string {
  if (!s) return t('animals.notSeen')
  const thisWeek = nightOf(s) > nightBefore(nightOf(Date.now()), 7)
  return thisWeek ? t('animals.seen', { when: whenSeen(s) }) : t('animals.lastSeen', { when: whenSeen(s) })
}

/** "Wild boar #3": the name "Look for repeats" gives; anything else a hunter chose. */
const autoName = (label: string) => /^.+ #\d+$/.test(label.trim())

/** A refusal or a lost signal, in plain words, and what didn't happen. */
function failedWords(e: unknown, what: Key): string {
  const x = e as Failure
  if (x.offline) return t('book.failNoSignal', { what: t(what) })
  if (x.timeout) return t('book.failTimeout', { what: t(what) })
  return t('animals.failed', { what: cap(t(what)), why: x.message })
}

// Counting every sighting is slower than a page on the estate box, but never forever.
const SLOW_MS = 30_000

export default function Animals() {
  // Leaving the page drops what it was still asking for, so the next tab on a thin
  // link isn't queued behind it; what this session last saw paints at once (K-08).
  const ctl = useRef<AbortController | null>(null)
  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController()
    return ctl.current.signal
  }
  useEffect(() => () => ctl.current?.abort(), [])

  // ── species browser ─────────────────────────────────────
  const [species, setSpecies] = useState<SpeciesRow[]>(() => peek<SpeciesRow[]>('/species/spotted')?.data ?? [])
  const [spErr, setSpErr] = useState('')
  const [spLoading, setSpLoading] = useState(true)
  const [galleryErr, setGalleryErr] = useState('')
  const galleryRequest = useRef(0)
  const [gallery, setGallery] = useState<{ sp: SpeciesRow; label: string | null; key?: string | null } | null>(null)
  const [galleryImgs, setGalleryImgs] = useState<SpImg[] | null>(null)
  // Where the next page of the gallery starts; null when it is all here.
  const [galleryNext, setGalleryNext] = useState<Cursor | null>(null)
  const [galleryMore, setGalleryMore] = useState(false)
  // Why the last older page didn't come: under "Show older photos", and in the viewer.
  const [galleryMoreErr, setGalleryMoreErr] = useState('')
  const galleryInFlight = useRef<number | null>(null)
  const galleryEnd = useRef<HTMLDivElement>(null)
  const galleryBody = useRef<HTMLDivElement>(null)
  // Index into galleryImgs of the photo open in the viewer.
  const [zoom, setZoom] = useState<number | null>(null)
  // Photos a fix in the viewer took out of this gallery: they go when it closes.
  const leaving = useRef(new Set<string>())
  const [me, setMe] = useState<{ role: string } | null>(() => peekMe())
  useEffect(() => { whoAmI().then(setMe).catch(() => {}) }, [])
  const admin = me?.role === 'admin'

  // A sighting notification lands here as /animals?species=…&image=…: open that
  // species' gallery on that photo, then drop the query so closing the viewer or
  // pressing back behaves as if the person had browsed there themselves.
  const [params, setParams] = useSearchParams()
  const deepLink = useRef<{ species: string; image: string | null } | null>(
    params.get('species') ? { species: params.get('species')!, image: params.get('image') } : null,
  )

  function loadSpecies() {
    const sig = signal()
    setSpErr('')
    setSpLoading(true)
    getFresh<SpeciesRow[]>('/species/spotted', { signal: sig, timeoutMs: SLOW_MS }).then(({ data: rows }) => {
      setSpecies(rows)
      const want = deepLink.current
      if (!want) return
      const sp = rows.find((r) => r.id === want.species)
      if (sp) openGallery(sp, null)
      else { deepLink.current = null; setParams({}, { replace: true }) }
    }).catch((e) => { if (!sig.aborted) setSpErr(e.message) }).finally(() => setSpLoading(false))
  }
  useEffect(loadSpecies, [])
  useEffect(() => {
    const want = deepLink.current
    if (!want || !galleryImgs) return
    deepLink.current = null
    setParams({}, { replace: true })
    if (galleryImgs.length === 0) return
    const at = want.image ? galleryImgs.findIndex((im) => im.image_id === want.image) : -1
    setZoom(at >= 0 ? at : 0)
  }, [galleryImgs, setParams])
  useRefetchOnReturn(loadSpecies, 120_000)

  const galleryPath = (sp: SpeciesRow, label: string | null, key: string | null | undefined, after: Cursor | null) => {
    const q = new URLSearchParams({ limit: String(GALLERY_PAGE) })
    // By its key where there is one: the label is in the language the list came in,
    // which may not be the one the server reads now.
    if (key) q.set('key', key)
    else if (label) q.set('label', label)
    if (after) {
      q.set('before', after.before)
      if (after.before_id) q.set('before_id', after.before_id)
    }
    return `/species/${sp.id}/photos?${q.toString()}`
  }
  const cursorOf = (p: SpPage): Cursor | null => (p.next_before ? { before: p.next_before, before_id: p.next_before_id } : null)

  async function openGallery(sp: SpeciesRow, label: string | null, key?: string | null) {
    const request = ++galleryRequest.current
    galleryInFlight.current = null
    setGalleryMore(false)
    setGalleryMoreErr('')
    setGalleryErr('')
    setGallery({ sp, label, key })
    setGalleryImgs(null)
    setGalleryNext(null)
    try {
      const page = await api<SpPage>(galleryPath(sp, label, key, null), { signal: signal(), timeoutMs: SLOW_MS })
      if (request !== galleryRequest.current) return
      setGalleryImgs(page.items)
      setGalleryNext(cursorOf(page))
    } catch {
      if (request === galleryRequest.current) setGalleryErr(t('animals.photosDidntLoad'))
    }
  }

  /** The next page of the gallery: it used to stop at 300 while the chip said 684. */
  function moreGallery() {
    const request = galleryRequest.current
    if (!gallery || !galleryNext || galleryInFlight.current === request) return
    galleryInFlight.current = request
    setGalleryMore(true)
    setGalleryMoreErr('')
    api<SpPage>(galleryPath(gallery.sp, gallery.label, gallery.key, galleryNext), { signal: signal(), timeoutMs: SLOW_MS })
      .then((page) => {
        if (request !== galleryRequest.current) return
        setGalleryImgs((prev) => {
          const have = new Set((prev ?? []).map((p) => p.image_id))
          return [...(prev ?? []), ...page.items.filter((p) => !have.has(p.image_id))]
        })
        setGalleryNext(cursorOf(page))
      })
      .catch((e) => { if (request === galleryRequest.current && (e as Error).name !== 'AbortError') setGalleryMoreErr(morePhotosFailed(e)) })
      .finally(() => {
        if (galleryInFlight.current !== request) return
        galleryInFlight.current = null
        setGalleryMore(false)
      })
  }
  const moreRef = useRef(moreGallery)
  moreRef.current = moreGallery
  // Keep filling as the gallery scrolls; the button is there for when that is not wanted.
  useEffect(() => {
    const el = galleryEnd.current
    if (!el || !galleryNext || !('IntersectionObserver' in window)) return
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) moreRef.current() },
      { root: galleryBody.current, rootMargin: '400px' })
    io.observe(el)
    return () => io.disconnect()
  }, [galleryNext, galleryImgs])

  function closeGallery() {
    galleryRequest.current++
    galleryInFlight.current = null
    setGallery(null)
    setGalleryImgs(null)
    setGalleryNext(null)
  }

  /** "Wrong?" in the viewer: the tile takes the new name now; a photo that isn't this
   *  animal any more (or has nothing in it) leaves when the viewer closes. */
  function photoFixed(id: string, fix: PhotoFix) {
    setGalleryImgs((imgs) => imgs && imgs.map((im) => (im.image_id === id
      ? { ...im, label: fix.empty ? im.label : fix.label, species_id: fix.species_id, fixed_by: fix.fixed_by } : im)))
    const off = fix.empty || fix.hidden || (!!gallery && fix.species_id !== gallery.sp.id)
      || (!!gallery?.label && fix.label !== gallery.label)
    if (off) leaving.current.add(id)
    else leaving.current.delete(id)
  }
  function closeViewer() {
    setZoom(null)
    if (!leaving.current.size) return
    const gone = new Set(leaving.current)
    leaving.current.clear()
    setGalleryImgs((imgs) => imgs && imgs.filter((im) => !gone.has(im.image_id)))
    loadSpecies()
  }

  // ── named animals (experimental) ────────────────────────
  const [items, setItems] = useState<Animal[]>(() => peek<Animal[]>('/animals')?.data ?? [])
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [showAll, setShowAll] = useState(false)
  const [busy, setBusy] = useState('')

  function load() {
    const sig = signal()
    setErr('')
    setLoading(true)
    getFresh<Animal[]>('/animals', { signal: sig, timeoutMs: SLOW_MS })
      .then((got) => setItems(got.data))
      .catch((e) => { if (!sig.aborted) setErr(e.message) })
      .finally(() => setLoading(false))
  }
  useEffect(load, [])

  const grouped = useMemo(() => items.filter((a) => a.sightings >= 2), [items])
  const shown = showAll ? items : grouped

  function toggle(id: string) {
    setSel((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  // Naming an animal (admins): an inline field on its card, not a browser prompt.
  // Naming it confirms it, so "Look for repeats" keeps it as it is (audit C-10).
  const [naming, setNaming] = useState<{ id: string; draft: string; saving: boolean; err: string } | null>(null)

  async function saveName() {
    if (!naming || naming.saving) return
    const name = naming.draft.replace(/\s+/g, ' ').trim()
    const a = items.find((x) => x.id === naming.id)
    if (!name) { setNaming({ ...naming, err: t('cameras.typeName') }); return }
    if (!a || name === a.label) { setNaming(null); return }
    setNaming({ ...naming, saving: true, err: '' })
    try {
      const r = await api<{ label: string }>(`/animals/${a.id}`, { method: 'PATCH', body: JSON.stringify({ label: name }), timeoutMs: 20_000 })
      setItems((xs) => xs.map((x) => (x.id === a.id ? { ...x, label: r.label, confirmed: true } : x)))
      setNaming(null)
    } catch (e) {
      setNaming((n) => n && { ...n, saving: false, err: failedWords(e, 'animals.what.name') })
    }
  }

  // Merging keeps a name a hunter gave (audit C-11): the named one is the one merged
  // into, and with two or more names on the chosen animals the app asks which to keep.
  const [askName, setAskName] = useState<string[] | null>(null)

  async function mergeSelected(keep?: string) {
    const chosen = items.filter((a) => sel.has(a.id))
    if (chosen.length < 2) return
    const named = [...new Set(chosen.filter((a) => !autoName(a.label)).map((a) => a.label))]
    if (keep === undefined && named.length > 1) { setAskName(named); return }
    setAskName(null)
    const pool = chosen.filter((a) => (keep ? a.label === keep : !autoName(a.label)))
    const target = (pool.length ? pool : chosen).reduce((a, b) => (b.sightings > a.sightings ? b : a))
    setBusy('merge')
    setErr('')
    try {
      await api('/animals/merge', {
        method: 'POST',
        body: JSON.stringify({
          target_id: target.id,
          source_ids: chosen.filter((a) => a.id !== target.id).map((a) => a.id),
          ...(keep ? { label: keep } : {}),
        }),
        timeoutMs: 20_000,
      })
      setSel(new Set())
      load()
    } catch (e) {
      setErr(failedWords(e, 'animals.what.merged'))
    } finally {
      setBusy('')
    }
  }

  async function confirmSelected() {
    setBusy('confirm')
    try {
      for (const id of sel) await api(`/animals/${id}/confirm`, { method: 'POST' })
      setSel(new Set())
      load()
    } catch (e) {
      setErr(failedWords(e, 'animals.what.confirmed'))
    } finally {
      setBusy('')
    }
  }

  // "Look for repeats" runs on the server as a job of its own (minutes, the first time):
  // start it, then follow it here, and say in words where it is. Leaving the page
  // stops only the following; the job carries on.
  const [repeatMsg, setRepeatMsg] = useState('')
  const following = useRef(false)
  useEffect(() => () => { following.current = false }, [])

  async function followRepeats() {
    following.current = true
    const began = Date.now()
    while (following.current && Date.now() - began < 20 * 60_000) {
      await new Promise((res) => setTimeout(res, Date.now() - began < 60_000 ? 3000 : 10_000))
      if (!following.current) return
      let s: RepeatStatus
      try {
        s = await api<RepeatStatus>('/animals/recompute/status', { timeoutMs: 15_000 })
      } catch {
        continue // no signal for a moment: keep following it
      }
      if (s.state === 'waiting') setRepeatMsg(t('animals.waitingCheck'))
      else if (s.state === 'queued' || s.state === 'running') setRepeatMsg(t('animals.lookingFew'))
      else {
        following.current = false
        setBusy('')
        if (s.state === 'done') {
          const n = s.result?.new_candidates ?? 0
          const more = s.result?.still_to_embed ? ` ${t('animals.olderToGo')}` : ''
          setRepeatMsg(`${t('animals.done', { count: n })}${more}`)
          setSel(new Set())
          load()
        } else {
          // The technical detail (in brackets) is for the server's log, not this line.
          const why = (s.error ?? '').replace(/\s*\([^)]*\)/g, '')
          setRepeatMsg(t('animals.stopped', { why }).replace(/\s+/g, ' ').trim())
        }
        return
      }
    }
    if (following.current) {
      following.current = false
      setBusy('')
      setRepeatMsg(t('animals.stillGoing'))
    }
  }

  async function recompute() {
    setBusy('look')
    setErr('')
    try {
      const r = await api<{ status: string; note?: string }>('/animals/recompute', { method: 'POST' })
      setRepeatMsg(r.note ?? t('animals.looking'))
      void followRepeats()
    } catch (e) {
      setErr(failedWords(e, 'animals.what.start'))
      setBusy('')
    }
  }

  // ── one animal ──────────────────────────────────────────
  // Its profile: what it is, how often and where it shows up, and its photos.
  const [profile, setProfile] = useState<{ a: Animal; data: Profile | null; err: string } | null>(null)
  const [profileZoom, setProfileZoom] = useState<number | null>(null)
  const profileRequest = useRef(0)
  const profileFixed = useRef(false)

  async function openProfile(a: Animal) {
    const request = ++profileRequest.current
    setProfile({ a, data: null, err: '' })
    try {
      const data = await api<Profile>(`/animals/${a.id}`, { signal: signal(), timeoutMs: SLOW_MS })
      if (request === profileRequest.current) setProfile({ a, data, err: '' })
    } catch (e) {
      if (request === profileRequest.current && (e as Error).name !== 'AbortError') setProfile({ a, data: null, err: t('animals.profileDidntLoad') })
    }
  }
  function closeProfile() {
    profileRequest.current++
    setProfile(null)
  }
  function closeProfileViewer() {
    setProfileZoom(null)
    if (!profileFixed.current || !profile) return
    // A photo said to be something else leaves this animal: ask for it again.
    profileFixed.current = false
    void openProfile(profile.a)
    load()
  }
  /** Where it shows up: each camera, most visits first. */
  const where = useMemo(() => {
    const n = new Map<string, number>()
    for (const s of profile?.data?.sightings ?? []) n.set(s.camera, (n.get(s.camera) ?? 0) + 1)
    return [...n.entries()].sort((x, y) => y[1] - x[1])
  }, [profile?.data])
  const profilePhotos: LightboxPhoto[] = (profile?.data?.sightings ?? []).map((s) => ({
    id: s.image_id, file_url: `/api/images/${s.image_id}/file`, captured_at: s.captured_at, camera: s.camera, label: profile?.data?.label ?? '',
  }))

  const galleryCount = gallery
    // The whole count, as the chip says it, not only what has loaded.
    ? (gallery.label ? gallery.sp.classes.find((c) => c.label === gallery.label)?.count : gallery.sp.count)
    : undefined

  return (
    <div className="an-page">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.animals')}</h1>
          {species.length > 0 && <p className="page-sub">{t('animals.kinds', { count: species.length })}</p>}
        </div>
      </header>

      {/* ── On your cameras: one card per kind of animal ── */}
      <section aria-labelledby="an-species-title">
        <h2 className="sect an-sect" id="an-species-title">{t('animals.onCameras')}</h2>
        {spErr && (
          <div role="alert" className="notice notice--danger an-msg">
            <WarningCircleIcon size={20} aria-hidden="true" />
            <div className="notice-body">
              {t('animals.didntLoad', { why: spErr })}
              <div className="notice-actions">
                <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={loadSpecies}>{t('common.tryAgain')}</button>
              </div>
            </div>
          </div>
        )}
        {spLoading && species.length === 0 && (
          <div className="an-species-grid" role="status" aria-label={t('common.loading')}>
            {[0, 1, 2, 3].map((i) => <span key={i} className="skeleton skeleton--block an-species-skeleton" />)}
          </div>
        )}
        {!spLoading && !spErr && species.length === 0 && (
          <div className="empty">
            <PawPrintIcon size={40} aria-hidden="true" />
            <h3 className="empty-title">{t('animals.none')}</h3>
          </div>
        )}
        {species.length > 0 && (
          <div className="an-species-grid">
            {species.map((sp) => (
              <button key={sp.id} type="button" className="an-species" onClick={() => openGallery(sp, null)} title={t('animals.allPhotos', { name: sp.name })}>
                <span className="an-photo">
                  {sp.thumb_image_id && <img src={thumbUrl(sp.thumb_image_id)} loading="lazy" decoding="async" alt="" />}
                </span>
                <span className="an-species-text">
                  <span className="an-species-name">{sp.name}</span>
                  <span className="an-species-meta">{cap(lastSeen(sp.last_seen))}</span>
                  <span className="an-species-meta">{t('common.photos', { count: fmtNumber(sp.count) })}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* ── Named animals: the individuals "Look for repeats" told apart ── */}
      <details className="fold an-fold">
        <summary>
          <span className="an-fold-title">{t('animals.named')}</span>
          <span className="badge badge--plain">{t('animals.badgeTrial')}</span>
        </summary>

        <div className="an-fold-body">
          <p className="an-fold-note">{admin ? t('animals.roughAdminNote') : t('animals.rough')}</p>

          {/* The admin's tools, apart from what everyone reads. */}
          {admin && (
            <section className="an-admin" aria-labelledby="an-admin-title">
              <h3 className="an-admin-title" id="an-admin-title">{t('animals.adminTitle')}</h3>
              <p className="an-admin-text">{t('animals.adminText')}</p>
              <button type="button" onClick={recompute} disabled={!!busy} aria-busy={busy === 'look'} className="btn btn--secondary btn--small btn--inline">
                {busy === 'look' && <span className="spinner" aria-hidden="true" />}
                {busy === 'look' ? t('animals.lookingShort') : t('animals.lookRepeats')}
              </button>
              {repeatMsg && <p className="an-admin-status" role="status" data-repeats>{repeatMsg}</p>}
            </section>
          )}
          {!admin && repeatMsg && <p className="an-admin-status" role="status" data-repeats>{repeatMsg}</p>}

          {err && (
            <div className="notice notice--danger an-msg" role="alert">
              <WarningCircleIcon size={20} aria-hidden="true" />
              <div className="notice-body">{err}</div>
            </div>
          )}

          {items.length > 0 && (
            <div className="chips an-filter" role="group" aria-label={t('animals.named')}>
              <button type="button" className="chip" aria-pressed={!showAll} onClick={() => setShowAll(false)}>
                {t('animals.chipRepeat')} <span className="an-chip-n">{fmtNumber(grouped.length)}</span>
              </button>
              <button type="button" className="chip" aria-pressed={showAll} onClick={() => setShowAll(true)}>
                {t('animals.chipAll')} <span className="an-chip-n">{fmtNumber(items.length)}</span>
              </button>
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className="an-grid" role="status" aria-label={t('common.loading')}>
              {[0, 1].map((i) => <span key={i} className="skeleton skeleton--block an-species-skeleton" />)}
            </div>
          ) : items.length === 0 ? (
            <div className="empty an-empty">
              <PawPrintIcon size={40} aria-hidden="true" />
              <h3 className="empty-title">{t('animals.noneNamed')}</h3>
              <p className="empty-text">{admin ? t('animals.nothingAdminText') : t('animals.nothingMember')}</p>
            </div>
          ) : shown.length === 0 ? (
            <p className="an-none">{t('animals.noRepeatsYet')}</p>
          ) : (
            <div className="an-grid">
              {shown.map((a) => {
                const on = sel.has(a.id)
                return (
                  <article key={a.id} className="an-animal" data-picked={on || undefined}>
                    <button type="button" className="an-animal-open" onClick={() => openProfile(a)}>
                      <span className="an-photo">
                        {a.thumb_image_id && <img src={thumbUrl(a.thumb_image_id)} loading="lazy" decoding="async" alt="" />}
                      </span>
                      <span className="an-species-text">
                        {naming?.id !== a.id && <span className="an-species-name">{a.label}</span>}
                        {a.species && a.species !== a.label && <span className="an-species-meta">{a.species}</span>}
                        <span className="an-species-meta">{cap(lastSeen(a.last_seen))}</span>
                        <span className="an-species-meta">{t('common.visits', { count: a.sightings })} · {t('animals.cameras', { count: a.cameras })}</span>
                      </span>
                    </button>
                    {a.confirmed && <span className="badge badge--ok an-confirmed">{t('animals.badgeConfirmed')}</span>}
                    {/* An admin picks animals to merge, confirm or name: a tick on the photo's corner. */}
                    {admin && (
                      <button type="button" className="an-pick" aria-pressed={on} aria-label={t('animals.pick', { name: a.label })} onClick={() => toggle(a.id)}>
                        <span className="an-pick-box">{on && <CheckIcon size={16} weight="bold" aria-hidden="true" />}</span>
                      </button>
                    )}
                    {naming?.id === a.id && (
                      <form className="an-name-form" aria-busy={naming.saving}
                        onSubmit={(e) => { e.preventDefault(); void saveName() }}
                        onKeyDown={(e) => { if (e.key === 'Escape' && !naming.saving) { e.stopPropagation(); setNaming(null) } }}>
                        <div className="field">
                          <label className="field-label" htmlFor={`name-${a.id}`}>{t('animals.nameThis')}</label>
                          <input id={`name-${a.id}`} className="input" value={naming.draft} maxLength={60} autoFocus autoComplete="off" enterKeyHint="done"
                            disabled={naming.saving} aria-invalid={!!naming.err}
                            onChange={(e) => setNaming({ ...naming, draft: e.target.value, err: '' })} />
                          {naming.err && <p className="field-error" role="alert">{naming.err}</p>}
                        </div>
                        <div className="btn-row">
                          <button type="submit" className="btn btn--small" disabled={naming.saving}>{naming.saving ? t('common.saving') : t('common.save')}</button>
                          <button type="button" className="btn btn--small btn--secondary" disabled={naming.saving} onClick={() => setNaming(null)}>{t('common.cancel')}</button>
                        </div>
                      </form>
                    )}
                  </article>
                )
              })}
            </div>
          )}

          {/* What to do with the picked ones, in thumb reach above the tab bar. */}
          {admin && sel.size > 0 && (
            <div className="an-selbar" role="region" aria-label={t('animals.picked', { n: sel.size })}>
              <div className="an-selbar-head">
                <span className="an-selbar-count">{t('animals.picked', { n: sel.size })}</span>
                <button type="button" onClick={() => { setSel(new Set()); setAskName(null) }} className="btn btn--quiet btn--small btn--inline">{t('animals.clear')}</button>
              </div>
              <div className="an-selbar-actions">
                <button type="button" onClick={() => mergeSelected()} disabled={sel.size < 2 || !!busy} className="btn btn--small">
                  {t('animals.merge')}
                </button>
                <button type="button" onClick={confirmSelected} disabled={!!busy} className="btn btn--small btn--secondary">{t('animals.confirm')}</button>
                {sel.size === 1 && (() => {
                  const one = items.find((a) => sel.has(a.id))
                  return one && (
                    <button type="button" className="btn btn--small btn--secondary" disabled={!!busy || naming?.id === one.id}
                      onClick={() => setNaming({ id: one.id, draft: one.label, saving: false, err: '' })}>
                      {t('animals.name')}
                    </button>
                  )
                })()}
              </div>
              {askName && (
                <div className="an-askname" role="group" aria-label={t('animals.whichName')}>
                  <span>{t('animals.differentNames')}</span>
                  <div className="an-selbar-actions">
                    {askName.map((n) => (
                      <button key={n} type="button" className="btn btn--small btn--secondary" disabled={!!busy} onClick={() => mergeSelected(n)}>{n}</button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </details>

      {/* ── One kind's photos ── */}
      {gallery && (
        <Overlay onClose={closeGallery} backdrop="var(--bg)" label={t('insights.classPhotos', { label: gallery.sp.name })} title={gallery.sp.name} backLabel={t('animals.back')}>{() => (
          <div onClick={(e) => e.stopPropagation()} className="ov-panel an-sheet" ref={galleryBody}>
            <p className="an-sheet-sub">
              {[galleryCount != null ? t('common.photos', { count: fmtNumber(galleryCount) }) : '', cap(lastSeen(gallery.sp.last_seen))].filter(Boolean).join(' · ')}
            </p>
            {gallery.sp.classes.length > 1 && (
              <div className="chips an-sheet-chips">
                <button type="button" onClick={() => openGallery(gallery.sp, null)} className="chip" aria-pressed={gallery.label === null}>
                  {t('animals.chipAll')} <span className="an-chip-n">{fmtNumber(gallery.sp.count)}</span>
                </button>
                {gallery.sp.classes.map((cl) => (
                  <button type="button" key={cl.label} onClick={() => openGallery(gallery.sp, cl.label, cl.key)} className="chip" aria-pressed={gallery.label === cl.label}>
                    {cl.label} <span className="an-chip-n">{fmtNumber(cl.count)}</span>
                  </button>
                ))}
              </div>
            )}
            {galleryErr && (
              <div className="notice notice--danger" role="alert">
                <WarningCircleIcon size={20} aria-hidden="true" />
                <div className="notice-body">
                  {galleryErr}
                  <div className="notice-actions">
                    <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={() => openGallery(gallery.sp, gallery.label, gallery.key)}>{t('common.tryAgain')}</button>
                  </div>
                </div>
              </div>
            )}
            {!galleryImgs && !galleryErr && (
              <div className="an-photo-grid" role="status" aria-label={t('photos.loading')}>
                {Array.from({ length: 9 }, (_, i) => <span key={i} className="skeleton an-tile-skeleton" />)}
              </div>
            )}
            {galleryImgs && galleryImgs.length === 0 && <p className="an-none">{t('animals.noPhotos')}</p>}
            {galleryImgs && galleryImgs.length > 0 && (
              <div className="an-photo-grid">
                {galleryImgs.map((im, i) => (
                  <button type="button" key={im.image_id} className="an-tile" onClick={() => setZoom(i)}
                    aria-label={`${im.label}, ${day(im.captured_at)}, ${im.camera}`}>
                    <img src={thumbUrl(im.image_id)} loading="lazy" decoding="async" alt="" />
                    <NoteMark count={im.notes_count} />
                    <span className="an-tile-date">{day(im.captured_at)}</span>
                  </button>
                ))}
              </div>
            )}
            <div ref={galleryEnd} aria-hidden="true" className="an-sentinel" />
            {galleryMoreErr && galleryNext && !galleryMore && <p className="field-error" role="alert">{galleryMoreErr}</p>}
            {galleryNext && (
              <button type="button" className="btn btn--secondary an-more" onClick={moreGallery} disabled={galleryMore}>
                {galleryMore ? t('common.loading') : t('photos.older')}
              </button>
            )}
          </div>
        )}</Overlay>
      )}

      {/* ── One named animal: a profile ── */}
      {profile && (
        <Overlay onClose={closeProfile} backdrop="var(--bg)" label={profile.data?.label ?? profile.a.label} backLabel={t('animals.back')}>{() => {
          const p = profile.data
          return (
            <div onClick={(e) => e.stopPropagation()} className="ov-panel an-sheet">
              <div className="an-profile-head">
                <span className="an-photo an-profile-photo">
                  {profile.a.thumb_image_id && <img src={thumbUrl(profile.a.thumb_image_id)} alt="" />}
                </span>
                <div className="an-profile-text">
                  <h2 className="an-profile-name">{p?.label ?? profile.a.label}</h2>
                  {(p?.species ?? profile.a.species) && <p className="an-sheet-sub">{p?.species ?? profile.a.species}</p>}
                  {profile.a.confirmed && <span className="badge badge--ok">{t('animals.badgeConfirmed')}</span>}
                </div>
              </div>
              <div className="stat-grid an-profile-stats">
                <div className="stat"><div className="stat-label">{t('animals.figVisits')}</div><div className="stat-value">{fmtNumber(p ? p.sightings.length : profile.a.sightings)}</div></div>
                <div className="stat"><div className="stat-label">{t('animals.figCameras')}</div><div className="stat-value">{fmtNumber(p ? where.length : profile.a.cameras)}</div></div>
                <div className="stat"><div className="stat-label">{t('animals.figFirst')}</div><div className="stat-value an-stat-date">{(p?.first_seen ?? profile.a.first_seen) ? day((p?.first_seen ?? profile.a.first_seen) as string) : t('animals.notSeen')}</div></div>
                <div className="stat"><div className="stat-label">{t('animals.figLast')}</div><div className="stat-value an-stat-date">{(p?.last_seen ?? profile.a.last_seen) ? cap(whenSeen((p?.last_seen ?? profile.a.last_seen) as string)) : t('animals.notSeen')}</div></div>
              </div>
              {profile.err && (
                <div className="notice notice--danger" role="alert">
                  <WarningCircleIcon size={20} aria-hidden="true" />
                  <div className="notice-body">
                    {profile.err}
                    <div className="notice-actions">
                      <button type="button" className="btn btn--small btn--inline btn--secondary" onClick={() => openProfile(profile.a)}>{t('common.tryAgain')}</button>
                    </div>
                  </div>
                </div>
              )}
              {!p && !profile.err && <span className="skeleton skeleton--block an-where-skeleton" role="status" aria-label={t('common.loading')} />}
              {p && where.length > 0 && (
                <>
                  <h3 className="group-title an-group-title">{t('animals.where')}</h3>
                  <div className="group an-where">
                    {where.map(([cam, n]) => (
                      <div key={cam} className="row">
                        <div className="row-main"><span className="row-label">{cam}</span></div>
                        <span className="row-value">{t('common.visits', { count: n })}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {p && p.sightings.length > 0 && (
                <>
                  <h3 className="group-title an-group-title">{t('animals.photosHead')}</h3>
                  <div className="an-photo-grid">
                    {p.sightings.map((s, i) => (
                      <button type="button" key={s.image_id} className="an-tile" onClick={() => setProfileZoom(i)}
                        aria-label={`${p.label}, ${day(s.captured_at)}, ${s.camera}`}>
                        <img src={thumbUrl(s.image_id)} loading="lazy" decoding="async" alt="" />
                        <span className="an-tile-date">{day(s.captured_at)}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )
        }}</Overlay>
      )}

      {/* ── Fullscreen photo ──────────────────────────────── */}
      {zoom != null && galleryImgs && (
        <PhotoLightbox
          photos={galleryImgs.map((im) => ({
            id: im.image_id, file_url: im.file_url, captured_at: im.captured_at, camera: im.camera, label: im.label,
            notes_count: im.notes_count, species_id: im.species_id, fixed_by: im.fixed_by,
          }))}
          start={zoom}
          backLabel={t('insights.backGallery')}
          zIndex={60}
          onClose={closeViewer}
          onNotesChange={(id, n) => setGalleryImgs((imgs) => imgs && imgs.map((im) => (im.image_id === id ? { ...im, notes_count: n } : im)))}
          onFixed={photoFixed}
          hasMore={!!galleryNext}
          onNeedMore={moreGallery}
          moreError={galleryMoreErr}
        />
      )}
      {profileZoom != null && profilePhotos.length > 0 && (
        <PhotoLightbox
          photos={profilePhotos}
          start={profileZoom}
          backLabel={t('animals.backProfile', { name: profile?.data?.label ?? '' })}
          zIndex={60}
          onClose={closeProfileViewer}
          onFixed={() => { profileFixed.current = true }}
        />
      )}
    </div>
  )
}
