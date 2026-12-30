import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { dropOldSaved, getFresh, peek, thumbUrl, whenLabel } from '../api'
import { fmtTime, t } from '../i18n'
import { whenShort } from '../night'
import PhotoLightbox, { type LightboxPhoto } from './PhotoLightbox'
import { visitsIn } from './visitFilm'
import { NoteMark } from './WorthALook'

/** Where the animals stand in a photo, as parts of it: left, top, width, height. */
type Box = [number, number, number, number]
type Photo = Omit<LightboxPhoto, 'id'> & { image_id: string; group_size?: number | null; animal_box?: Box | null }

const SHOWN = 3
const LIST = '/photos?cameras='
/** The place changes with the plan, and each place's list is kept for no signal: one
 *  nobody asked for in this many days goes. */
const KEEP_DAYS = 14

/** The photo to show a visit by: the most animals, then the biggest in the picture, then
 *  the one nearest the middle of the visit, when they have walked into it. */
function bestOf(visit: Photo[]): Photo {
  const size = ({ animal_box: b }: Photo) => (b ? b[2] * b[3] : 0)
  const off = (p: Photo) => Math.abs(visit.indexOf(p) - (visit.length >> 1))
  return [...visit].sort((a, b) => (b.group_size ?? 1) - (a.group_size ?? 1) || size(b) - size(a) || off(a) - off(b))[0]
}

/** The part of the photo to show at the row's size, where a deer in the whole of it is a
 *  few dots: the animals with some room round them, at most two and a half times closer,
 *  and never past the photo's edge. Where they stand isn't known, the whole photo. */
function closeUp(box?: Box | null): CSSProperties | undefined {
  if (!box) return undefined
  const [left, top, width, height] = box
  const part = Math.max(width * 1.5, height * 1.5, 0.4)
  if (part >= 1) return undefined
  const middle = [left + width / 2, top + height / 2]
  const at = (parts: number[]) => parts.map((p) => `${(Math.min(1, Math.max(0, p)) * 100).toFixed(1)}%`).join(' ')
  return {
    // A squarer photo than the tile fills it too, cut above and below the animals.
    objectFit: 'cover', objectPosition: at(middle),
    transform: `scale(${(1 / part).toFixed(3)})`, transformOrigin: at(middle.map((m) => (m - part / 2) / (1 - part))),
  }
}

/** The row's shape while its photos are on their way, at the row's own height. */
export function LastVisitsWait() {
  return (
    <div className="tn-last" aria-hidden="true">
      <p className="tn-last-title">{t('tonight.lastVisits')}</p>
      <div className="tn-last-row">
        {Array.from({ length: SHOWN }, (_, i) => <span key={i} className="tn-last-tile"><span className="skeleton tn-last-photo" /><span>&nbsp;</span><span>&nbsp;</span></span>)}
      </div>
    </div>
  )
}

/**
 * The last visits of an animal to a camera, a photo of each: what the plan is about, to
 * look at. Tapping one opens the viewer over the plan, on the whole list, where the
 * visit plays. Nothing to show, or no answer and nothing kept, is no row at all: the
 * plan above it stands on its own. `asked` is the plan's own time, null while that is
 * being asked for: on a weak signal the plan has the line to itself, then these come.
 */
export default function LastVisits({ cameraId, speciesId, asked }: { cameraId: string; speciesId?: string; asked: string | null }) {
  const path = `${LIST}${encodeURIComponent(cameraId)}${speciesId ? `&species=${encodeURIComponent(speciesId)}` : ''}&limit=60&checked=true`
  const [got, setGot] = useState<{ path: string; photos: Photo[] } | null>(null)
  // The viewer keeps the list it was opened with: a new plan can name another place
  // while somebody is still looking at a photo.
  const [open, setOpen] = useState<{ photos: Photo[]; start: number } | null>(null)
  const [again, setAgain] = useState(0)
  const fixed = useRef(false)

  useEffect(() => {
    if (!asked) return
    const ctl = new AbortController()
    const show = (photos: Photo[]) => setGot({ path, photos })
    getFresh<{ items: Photo[] }>(path, { signal: ctl.signal, save: true })
      .then((x) => {
        if (ctl.signal.aborted) return
        show(x.data.items)
        if (!x.stale) dropOldSaved(LIST, KEEP_DAYS) // with no signal an old copy is all there is
      })
      .catch(() => { if (!ctl.signal.aborted) setGot((was) => (was?.path === path ? was : { path, photos: peek<{ items: Photo[] }>(path)?.data.items ?? [] })) })
    return () => ctl.abort()
  }, [path, asked, again])

  // What the phone has for this place paints with the plan, on the same frame.
  const photos = useMemo(() => (got?.path === path ? got.photos : peek<{ items: Photo[] }>(path)?.data.items ?? null), [got, path])
  const visits = useMemo(() => photos && visitsIn(photos).slice(0, SHOWN), [photos])
  const viewer = useMemo<LightboxPhoto[]>(() => (open?.photos ?? []).map(({ image_id, ...p }) => ({ ...p, id: image_id })), [open])

  const noted = (id: string, n: number) => {
    const count = (ps: Photo[]) => ps.map((p) => (p.image_id === id ? { ...p, notes_count: n } : p))
    setGot((was) => was && { ...was, photos: count(was.photos) })
    setOpen((was) => was && { ...was, photos: count(was.photos) })
  }

  return (
    <>
      {!visits ? <LastVisitsWait /> : visits.length > 0 && (
        <div className="tn-last">
          <p className="tn-last-title" id="tn-last-h">{t('tonight.lastVisits')}</p>
          <ul className="tn-last-row" aria-labelledby="tn-last-h">
            {visits.map((visit) => {
              const p = bestOf(visit)
              return (
                <li key={visit[0].image_id}>
                  <button type="button" className="tn-last-tile" aria-label={t('camSheet.tile', { label: p.label, when: whenLabel(p.captured_at, true) })}
                    onClick={() => setOpen({ photos: photos!, start: photos!.indexOf(p) })}>
                    <span className="tn-last-photo">
                      <img src={thumbUrl(p.image_id)} alt="" decoding="async" draggable={false} style={closeUp(p.animal_box)} />
                      <NoteMark count={visit.reduce((n, x) => n + (x.notes_count || 0), 0)} />
                    </span>
                    <span>{whenShort(p.captured_at)}</span>
                    <span>{fmtTime(p.captured_at, { timeZone: 'Europe/Madrid' })}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {open && createPortal(
        <PhotoLightbox photos={viewer} start={open.start} backLabel={t('tonight.backToPlan')}
          onClose={() => { setOpen(null); if (fixed.current) { fixed.current = false; setAgain((n) => n + 1) } }}
          onFixed={() => { fixed.current = true }}
          onNotesChange={noted} />, document.body)}
    </>
  )
}
