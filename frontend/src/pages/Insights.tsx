import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight'
import { ChartBarIcon } from '@phosphor-icons/react/dist/csr/ChartBar'
import { MoonIcon } from '@phosphor-icons/react/dist/csr/Moon'
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, getFresh, peek, thumbUrl } from '../api'
import Overlay from '../components/Overlay'
import PhotoLightbox from '../components/PhotoLightbox'
import WeatherPatterns, { type Patterns } from '../components/WeatherPatterns'
import { useRefetchOnReturn, useReveal } from '../hooks'
import { fmtDate, fmtNumber, fmtTime, fmtWeekday, t, tOr } from '../i18n'
import './insights.css'

/** `species_id` and `species`: the animal the class is of ("Stag" is a red deer). An
 *  older server sends neither. */
type ClassRow = { label: string; key?: string; species_id?: string | null; species?: string | null; count: number; visits?: number; photos?: number; top_camera: string | null; cameras?: { name: string; visits: number }[] }
type Insights = {
  outlook: {
    date: string
    moon_phase: string
    moon_phase_key?: string | null
    moon_illum: number
    darkness_minutes: number | null
    sunset: string | null
    civil_twilight_end: string | null
  }[]
  // count = visits; photos behind the fold.
  /** `key`: the class the same in every language (a newer server sends it). */
  composition: ClassRow[]
  /** Visits by animals nobody has named: in the findings, in no line of the makeup. */
  unidentified?: number
  correlations: { kind?: string; statement: string; strength: number; sample: number }[]
}
type ClassImg = { image_id: string; file_url: string; captured_at: string; camera: string; group_size: number | null }
// A page of a class's photos, newest first; next_before (and _id) ask for the next.
type ClassPage = { items: ClassImg[]; next_before: string | null; next_before_id: string | null }
const dayName = (iso: string) => fmtWeekday(iso + 'T12:00:00')
const dayNum = (iso: string) => new Date(iso + 'T12:00:00').getDate()
const clock = (iso: string | null) => (iso ? fmtTime(iso) : '–')
/** "10 Aug", with the year only when it is not this year's. */
const dayOf = (iso: string) => fmtDate(`${iso}T12:00:00`, iso.slice(0, 4) === String(new Date().getFullYear()) ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })
/** "Full Moon" as the server names the phase, in the language on screen. */
// By the phase's key where the server sends one (its words are the reader's; an older
// server sent the English name only).
const moonWords = (phase: string, key?: string | null) =>
  tOr(`moon.${(key || phase).toLowerCase().replace(/[\s_]+/g, '_')}`, phase.replace(/_/g, ' '))

const visitsOf = (x: ClassRow) => x.visits ?? x.count
const isPlain = (x: ClassRow) => !!x.key?.split(',').some((k) => !k.includes('.'))

/** One animal: its visits, and the classes they split into, most visits first. */
type AnimalRow = { id: string; name: string; key: string | null; visits: number; photos: number | null; where: string | null; classes: ClassRow[] }
/** The makeup by animal. As one list of classes, "Wild boar 240" stood beside "Sounder
 *  144" as if they were two animals, and a sow, a stag and a hind each counted as a
 *  kind of animal. */
function byAnimal(rows: ClassRow[]): AnimalRow[] {
  const groups = new Map<string, ClassRow[]>()
  for (const x of rows) {
    const id = x.species_id ?? x.label
    groups.set(id, [...(groups.get(id) ?? []), x])
  }
  return [...groups].map(([id, classes]) => {
    const sorted = [...classes].sort((a, b) => visitsOf(b) - visitsOf(a))
    const keys = sorted.flatMap((x) => (x.key ? x.key.split(',') : []))
    const at = new Map<string, number>()
    for (const cam of sorted.flatMap((x) => x.cameras ?? [])) at.set(cam.name, (at.get(cam.name) ?? 0) + cam.visits)
    const busiest = [...at].sort((a, b) => b[1] - a[1])[0]
    return {
      id,
      name: sorted[0].species ?? sorted[0].label,
      key: keys.length > 0 && sorted.every((x) => x.key) ? [...new Set(keys)].sort().join(',') : null,
      visits: sorted.reduce((n, x) => n + visitsOf(x), 0),
      photos: sorted.every((x) => x.photos != null) ? sorted.reduce((n, x) => n + (x.photos ?? 0), 0) : null,
      where: busiest?.[0] ?? (sorted.length === 1 ? sorted[0].top_camera : null),
      classes: sorted,
    }
  }).sort((a, b) => b.visits - a.visits)
}

// The numbers behind a finding, under it.
function backing(c: Insights['correlations'][number]) {
  const pct = Math.round(c.strength * 100)
  const visits = t('insights.visitsN', { count: c.sample, n: fmtNumber(c.sample) })
  if (c.kind === 'time') return t('insights.backTime', { pct, visits })
  if (c.kind === 'location') return t('insights.backPlace', { pct, visits })
  return t('insights.backFrom', { visits })
}

// The findings read every photo on the estate box: slower than a page, but never forever.
const SLOW_MS = 30_000

export default function Insights() {
  // What this session last saw paints at once; the network replaces it (audit K-08).
  const [d, setD] = useState<Insights | null>(() => peek<Insights>('/insights')?.data ?? null)
  const [err, setErr] = useState('')
  const [classErr, setClassErr] = useState('')
  const classRequest = useRef(0)
  const [openClass, setOpenClass] = useState<string | null>(null)
  // Its key, when the makeup gave one: asked for by that, not by a word in one language.
  const openKey = useRef<string | null>(null)
  const [classImgs, setClassImgs] = useState<ClassImg[] | null>(null)
  // Where the next page of the open class starts; null when there is no more.
  const [classNext, setClassNext] = useState<{ before: string; id: string | null } | null>(null)
  const [classMore, setClassMore] = useState(false)
  // Index into classImgs of the photo open in the viewer.
  const [zoom, setZoom] = useState<number | null>(null)
  const [pat, setPat] = useState<Patterns | null>(() => peek<Patterns>('/insights/patterns')?.data ?? null)
  const [patScope, setPatScope] = useState('all')
  const [patErr, setPatErr] = useState('')
  const [patLoading, setPatLoading] = useState(true)
  const patternRequest = useRef(0)
    // Bars grow from their baseline once the numbers land, then track the data
  // from there: a refetch slides them to the new value rather than cutting.
  const grown = useReveal(!!d)

  // Leaving the page drops what it was still asking for, so the next tab on a thin
  // link isn't queued behind it (K-08).
  const ctl = useRef<AbortController | null>(null)
  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController()
    return ctl.current.signal
  }
  useEffect(() => () => ctl.current?.abort(), [])

  function loadPatterns() {
    const request = ++patternRequest.current
    const sig = signal()
    setPatErr('')
    setPatLoading(true)
    getFresh<Patterns>('/insights/patterns', { signal: sig, timeoutMs: SLOW_MS })
      .then(got => { if (request === patternRequest.current) setPat(got.data) })
      .catch(e => { if (request === patternRequest.current && !sig.aborted) setPatErr(e.message) })
      .finally(() => { if (request === patternRequest.current) setPatLoading(false) })
  }
  function load() {
    const sig = signal()
    setErr('')
    getFresh<Insights>('/insights', { signal: sig, timeoutMs: SLOW_MS })
      .then((got) => setD(got.data))
      .catch((e) => { if (!sig.aborted) setErr(e.message) })
    loadPatterns()
  }
  useEffect(load, [])
  useRefetchOnReturn(load, 120_000)

  function classPath(label: string, from: { before: string; id: string | null } | null) {
    const q = new URLSearchParams(openKey.current ? { key: openKey.current } : { label })
    if (from) {
      q.set('before', from.before)
      if (from.id) q.set('before_id', from.id)
    }
    return '/insights/class?' + q.toString()
  }
  function nextOf(page: ClassPage | ClassImg[]) {
    // An older server sent every photo as one list.
    if (Array.isArray(page) || !page.next_before) return null
    return { before: page.next_before, id: page.next_before_id }
  }
  async function openClassImages(label: string, key?: string | null) {
    const request = ++classRequest.current
    setClassErr('')
    openKey.current = key ?? null
    setOpenClass(label)
    setClassImgs(null)
    setClassNext(null)
    try {
      const page = await api<ClassPage | ClassImg[]>(classPath(label, null), { signal: signal(), timeoutMs: SLOW_MS })
      if (request !== classRequest.current) return
      setClassImgs(Array.isArray(page) ? page : page.items)
      setClassNext(nextOf(page))
    } catch {
      if (request === classRequest.current) setClassErr(t('insights.couldntPhotos'))
    }
  }
  async function moreClassImages() {
    if (!openClass || !classNext || classMore) return
    const request = classRequest.current
    setClassMore(true)
    setClassErr('')
    try {
      const page = await api<ClassPage | ClassImg[]>(classPath(openClass, classNext), { signal: signal(), timeoutMs: SLOW_MS })
      if (request !== classRequest.current) return
      const items = Array.isArray(page) ? page : page.items
      setClassImgs((prev) => [...(prev ?? []), ...items])
      setClassNext(nextOf(page))
    } catch {
      if (request === classRequest.current) setClassErr(t('insights.couldntOlder'))
    } finally {
      if (request === classRequest.current) setClassMore(false)
    }
  }
  function closeClass() {
    classRequest.current++
    setOpenClass(null)
    setClassImgs(null)
    setClassNext(null)
    setClassMore(false)
  }
  // During a rolling update the old API may still send untyped moon summaries.
  // Typed location summaries can legitimately include camera names like Moon Meadow.
  const findings = d?.correlations.filter(c => c.kind ? c.kind !== 'moon' : !/moon|bright nights|dark nights/i.test(c.statement)) || []
  const animals = byAnimal(d?.composition ?? [])
  const unnamed = d?.unidentified ?? 0
  const totalVisits = animals.reduce((n, x) => n + x.visits, unnamed)
  const top = animals[0] ?? null
  const maxCount = Math.max(top?.visits ?? 0, 1)
  // Nothing on the cameras yet: one honest empty state, not four empty sections.
  const nothingYet = !!d && findings.length === 0 && d.composition.length === 0
  const failed = (text: string, retry: () => void) => <div className="notice notice--danger" role="alert">
    <WarningCircleIcon size={20} aria-hidden="true" />
    <div className="notice-body">
      <span className="notice-text">{text}</span>
      <div className="notice-actions"><button type="button" className="btn btn--secondary btn--small btn--inline" onClick={retry}>{t('common.tryAgain')}</button></div>
    </div>
  </div>

  return (
    <div className="insights-page">
      <header className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">{t('nav.insights')}</h1>
          <p className="page-sub">{t('insights.intro')}</p>
        </div>
        <div className="page-head-actions">
          <Link to="/" className="btn btn--secondary btn--small btn--inline">{t('insights.planTonight')}</Link>
        </div>
      </header>
      {err && <div className="insights-error">{failed(d ? t('insights.couldntRefresh') : t('insights.couldntLoad'), load)}</div>}

      {/* The figures first, held at their size from the first paint so nothing below
          moves when the numbers land. */}
      {!nothingYet && (d || !err) && <div className="stat-grid insights-stats" aria-busy={!d || undefined}>
        <div className="stat">
          <span className="stat-label">{t('insights.statVisits')}</span>
          <span className="stat-value">{d ? fmtNumber(totalVisits) : <span className="skeleton skeleton--text insights-stat-skel" />}</span>
          <span className="stat-note">{pat?.range ? t('insights.statSince', { date: dayOf(pat.range[0]) }) : t('insights.statAll')}</span>
        </div>
        <div className="stat">
          <span className="stat-label">{t('insights.statNights')}</span>
          <span className="stat-value">{pat ? fmtNumber(pat.nights) : '–'}</span>
          <span className="stat-note">{t('insights.statNightsNote')}</span>
        </div>
        <div className="stat">
          <span className="stat-label">{t('insights.statTop')}</span>
          <span className="stat-value insights-stat-word">{top ? top.name : d ? '–' : <span className="skeleton skeleton--text insights-stat-skel" />}</span>
          <span className="stat-note">{top ? t('insights.visitsN', { count: top.visits, n: fmtNumber(top.visits) }) : '\u00a0'}</span>
        </div>
        <div className="stat">
          <span className="stat-label">{t('insights.statKinds')}</span>
          <span className="stat-value">{d ? fmtNumber(animals.length) : <span className="skeleton skeleton--text insights-stat-skel" />}</span>
          <span className="stat-note">{t('insights.statKindsNote')}</span>
        </div>
      </div>}

      {!d && !err && <div className="insights-loading" role="status" aria-busy="true">
        <span className="sr-only">{t('insights.reading')}</span>
        <div className="skeleton skeleton--block insights-skel" />
      </div>}

      {nothingYet && <div className="empty">
        <ChartBarIcon size={40} aria-hidden="true" />
        <h2 className="empty-title">{t('insights.emptyTitle')}</h2>
        <p className="empty-text">{t('insights.notEnough')}</p>
      </div>}

      {d && !nothingYet && <section className="insights-section" aria-labelledby="insights-seen">
        <h2 className="sect" id="insights-seen">{t('insights.seen')}</h2>
        {findings.length === 0
          ? <p className="group-note insights-none">{t('insights.notEnough')}</p>
          : <ul className="group insights-findings">
            {findings.map((c, i) => <li key={i} className="row">
              <div className="row-main">
                <span className="row-label">{c.statement}</span>
                <span className="row-sub">{backing(c)}</span>
              </div>
            </li>)}
          </ul>}
      </section>}

      {animals.length > 0 && <section className="insights-section" aria-labelledby="insights-who">
        <h2 className="sect" id="insights-who">{t('insights.who')}</h2>
        {/* A bar chart as a list: each animal's visits printed and drawn, the most seen
            in the accent and the rest in grey; a tap opens its photos. Under a boar or a
            red deer, what they were, each with its own photos. */}
        <ul className="group insights-classes">
          {animals.map((x) => <li key={x.id} className="insights-animal">
            <button
              type="button"
              className="row insights-class"
              onClick={() => openClassImages(x.name, x.key)}
              title={t('insights.seePhotos', { label: x.name })}
            >
              <span className="row-main">
                <span className="insights-class-top">
                  <span className="row-label insights-class-label">{x.name}</span>
                  <span className="insights-class-n">{t('insights.visitsN', { count: x.visits, n: fmtNumber(x.visits) })}</span>
                </span>
                <span className="insights-class-bar" aria-hidden="true">
                  <span className={`bar-x${x === top ? ' is-top' : ''}`} style={{ transform: `scaleX(${grown ? x.visits / maxCount : 0})` }} />
                </span>
                {(x.where || x.photos != null) && <span className="row-sub insights-class-where">
                  {[x.where && t('insights.mostlyAt', { camera: x.where }), x.photos != null && t('insights.photosN', { count: x.photos, n: fmtNumber(x.photos) })].filter(Boolean).join(', ')}
                </span>}
              </span>
              <CaretRightIcon size={18} aria-hidden="true" className="row-chevron" />
            </button>
            {x.classes.length > 1 && <div className="chips insights-split">
              {/* The animal's own name beside "Stag" and "Hind" is those nobody could tell
                  apart: said so, and last. */}
              {[...x.classes].sort((a, b) => Number(isPlain(a)) - Number(isPlain(b))).map((cl) => {
                const label = isPlain(cl) ? t('insights.unsorted') : cl.label
                return <button key={cl.label} type="button" className="chip" onClick={() => openClassImages(cl.label, cl.key)}>{label} {fmtNumber(visitsOf(cl))}</button>
              })}
            </div>}
          </li>)}
          {unnamed > 0 && <li className="row insights-unnamed">
            <span className="row-main"><span className="insights-class-top">
              <span className="row-label insights-class-label">{t('insights.unnamed')}</span>
              <span className="insights-class-n">{t('insights.visitsN', { count: unnamed, n: fmtNumber(unnamed) })}</span>
            </span></span>
          </li>}
        </ul>
      </section>}

      {/* After the findings, not before them: the weather is often back first, and the
          findings then pushed it (and the chip under a thumb) 547 px down (audit G-21). */}
      {(d || err) && !nothingYet && <WeatherPatterns patterns={pat} scope={patScope} onScope={setPatScope} error={patErr} loading={patLoading} retry={loadPatterns} />}

      {d && d.outlook.length > 0 && <section className="insights-section" aria-labelledby="insights-moon">
        <h2 className="sect" id="insights-moon">{t('insights.moonWeek')}</h2>
        <ul className="group insights-moon">
          {d.outlook.map((o) => <li key={o.date} className="row">
            <span className="row-icon"><MoonIcon size={20} aria-hidden="true" weight={o.moon_illum > 65 ? 'fill' : 'regular'} /></span>
            <span className="row-main">
              <span className="row-label">{dayName(o.date)} {dayNum(o.date)}</span>
              <span className="row-sub insights-moon-phase">{moonWords(o.moon_phase, o.moon_phase_key)}, {t('insights.lit', { pct: Math.round(o.moon_illum) })}</span>
            </span>
            <span className="row-value insights-moon-light">
              <span className="insights-moon-light-label">{t('insights.lastLight')}</span>
              <span className="insights-moon-light-time">{clock(o.civil_twilight_end)}</span>
            </span>
          </li>)}
        </ul>
        <p className="group-note">{t('insights.lastLightNote')}</p>
      </section>}

      {d && <details className="fold fold--quiet insights-how">
        <summary>{t('insights.howToRead')}</summary>
        <p>{t('insights.howToReadText')}</p>
      </details>}

      {openClass && (
        <Overlay
          onClose={closeClass}
          className="insights-ov"
          backdrop="var(--bg)"
          label={t('insights.classPhotos', { label: openClass })}
          title={openClass}
          tools={<span className="insights-ov-count">{classImgs ? t('insights.classCount', { count: classImgs.length === 1 && !classNext ? 1 : 2, n: `${classImgs.length}${classNext ? '+' : ''}` }) : ''}</span>}
          backLabel={t('insights.back')}
        >{() => (
          <div onClick={(e) => e.stopPropagation()} className="ov-panel insights-gallery">
            {classErr && failed(classErr, () => (classImgs ? void moreClassImages() : void openClassImages(openClass, openKey.current)))}
            {!classImgs && !classErr && <div className="insights-gallery-grid" role="status" aria-busy="true">
              <span className="sr-only">{t('photos.loading')}</span>
              {[0, 1, 2, 3].map((i) => <span key={i} className="skeleton skeleton--block insights-gallery-skel" />)}
            </div>}
            {classImgs && classImgs.length === 0 && <div className="empty"><p className="empty-text">{t('cameras.noPhotos')}</p></div>}
            {classImgs && classImgs.length > 0 && <div className="insights-gallery-grid">
              {classImgs.map((im, i) => (
                <button key={im.image_id} type="button" className="insights-gallery-item" onClick={() => setZoom(i)}>
                  <img src={thumbUrl(im.image_id)} loading="lazy" alt={openClass} />
                  <span className="insights-gallery-caption">
                    <span className="insights-gallery-cam">{im.camera}</span>
                    <span>{fmtDate(im.captured_at, { month: 'short', day: 'numeric' })}</span>
                  </span>
                </button>
              ))}
            </div>}
            {classImgs && classNext && (
              <button type="button" className="btn btn--secondary insights-more" onClick={() => void moreClassImages()} disabled={classMore} aria-busy={classMore}>
                {classMore && <span className="spinner" aria-hidden="true" />}
                {classMore ? t('lb.loadingOlder') : t('photos.older')}
              </button>
            )}
          </div>
        )}</Overlay>
      )}

      {zoom != null && openClass && classImgs && (
        <PhotoLightbox
          photos={classImgs.map((im) => ({ id: im.image_id, file_url: im.file_url, captured_at: im.captured_at, camera: im.camera, label: openClass }))}
          start={zoom}
          backLabel={t('insights.backGallery')}
          zIndex={60}
          onClose={() => setZoom(null)}
        />
      )}
    </div>
  )
}
