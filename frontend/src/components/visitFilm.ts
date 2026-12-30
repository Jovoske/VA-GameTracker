import { useCallback, useEffect, useRef, useState } from 'react'
import { imageUrl, thumbUrl } from '../api'
import type { LightboxPhoto } from './PhotoLightbox'

/** What a visit is everywhere in the app ("photos of the same animal less than an hour
 *  apart count once"): the server's VISIT_GAP. */
const VISIT_GAP_MS = 60 * 60_000
/** A long visit plays the photos around the one on show, not a whole night of them. */
const MAX_FRAMES = 24
/** What the photos themselves may take together, in pixels, before the small copies stay:
 *  room for a full film of 1920 x 1080 ones, 200 MB unpacked. More is a lot to ask of a phone. */
const MAX_PIXELS = 50_000_000
/** Photos this close together are one movement; further apart, each is looked at. */
const MOVING_MS = 2 * 60_000
const FRAME_MS = 400
const LOOK_MS = 900
const AGAIN_MS = 1100
/** How long Play waits for its photos before it goes with the ones that came. */
const WAIT_MS = 12_000

/**
 * The photos of the visit `id` belongs to, oldest first: the same animal at the same
 * camera, each less than an hour after the one before. Only photos of the list the
 * viewer was opened with, so what a hunter filtered out stays out. `animal` is null for
 * a photo with nothing in it: that is no visit.
 */
export function visitOf(photos: LightboxPhoto[], id: string | undefined, animal: (p: LightboxPhoto) => string | null): LightboxPhoto[] {
  const me = photos.find((p) => p.id === id)
  if (!me?.camera || animal(me) === null) return []
  const same = photos
    .map((p, i) => ({ p, i, at: Date.parse(p.captured_at) }))
    .filter((x) => x.p.camera === me.camera && animal(x.p) === animal(me) && Number.isFinite(x.at))
    // Lists run newest first, so of two taken the same minute the later in the list goes first.
    .sort((a, b) => a.at - b.at || b.i - a.i)
  const here = same.findIndex((x) => x.p === me)
  if (here < 0) return []
  let first = here
  let last = here
  while (first > 0 && same[first].at - same[first - 1].at < VISIT_GAP_MS) first--
  while (last < same.length - 1 && same[last + 1].at - same[last].at < VISIT_GAP_MS) last++
  const from = Math.max(first, Math.min(here - MAX_FRAMES / 2, last + 1 - MAX_FRAMES))
  return same.slice(from, Math.min(last + 1, from + MAX_FRAMES)).map((x) => x.p)
}

/** A list of one animal at one camera, newest first, cut into its visits. */
export function visitsIn<T extends { captured_at: string }>(photos: T[]): T[][] {
  const visits: T[][] = []
  let after = Infinity
  for (const p of photos) {
    const at = Date.parse(p.captured_at)
    if (after - at < VISIT_GAP_MS) visits[visits.length - 1].push(p)
    else visits.push([p])
    after = at
  }
  return visits
}

/** One photo of a visit being played. `whole`: the photo itself has come, not only its small copy. */
export type Frame = { id: string; taken: string; small: string; full: string; whole: boolean }
type Film = { state: 'loading' | 'playing' | 'stopped'; frames: Frame[]; at: number }

/** A picture fetched and unpacked, ready to be shown without a blank in between. */
function fetched(src: string): Promise<HTMLImageElement> {
  return new Promise((ok, no) => {
    const im = new Image()
    im.decoding = 'async'
    im.onload = () => { im.decode().then(() => ok(im), () => ok(im)) }
    im.onerror = () => no(new Error('photo'))
    im.src = src
  })
}

/**
 * Playing a visit: its photos one after the other in the photo's place, round and
 * round until the next tap. Photos seconds apart follow quickly, so the animal walks;
 * ones minutes apart each get a look.
 *
 * On a phone it plays the small copies the lists already have, so it starts at once on
 * one bar of signal, and the photos themselves take over together once they have come.
 * `small` is false on a screen the small copies are too small for: there it waits for
 * the photos.
 */
export function useVisitFilm(small: boolean) {
  const [film, setFilm] = useState<Film | null>(null)
  const [failed, setFailed] = useState(false)
  const run = useRef(0)
  // Held so the browser keeps them unpacked while they go round.
  const held = useRef<HTMLImageElement[]>([])
  useEffect(() => () => { run.current++ }, [])

  /** Play `photos`, from the first or from `from` (where it was paused). */
  const play = useCallback(async (photos: LightboxPhoto[], from?: string) => {
    const mine = ++run.current
    const frames = photos.map((p): Frame => ({
      id: p.id, taken: p.captured_at, small: thumbUrl(p.id), full: imageUrl(p.file_url), whole: !small,
    }))
    held.current = []
    setFailed(false)
    setFilm({ state: 'loading', frames, at: 0 })
    const came = new Set<string>()
    await Promise.race([
      Promise.all(frames.map((f) => fetched(small ? f.small : f.full).then(
        (im) => { came.add(f.id); if (mine === run.current) held.current.push(im) }, () => {}))),
      new Promise((ok) => window.setTimeout(ok, WAIT_MS)),
    ])
    if (mine !== run.current) return
    const ready = frames.filter((f) => came.has(f.id))
    if (ready.length < 2) { setFilm(null); setFailed(true); return }
    setFilm({ state: 'playing', frames: ready, at: Math.max(0, ready.findIndex((f) => f.id === from)) })
    if (!small) return
    const whole = new Set<string>()
    const copies = held.current.length
    let pixels = 0
    for (const f of ready) {
      const im = await fetched(f.full).catch(() => null)
      if (mine !== run.current) return
      if (!im) continue
      pixels += im.naturalWidth * im.naturalHeight
      if (pixels > MAX_PIXELS) { held.current.length = copies; return }
      held.current.push(im)
      whole.add(f.id)
    }
    setFilm((cur) => cur && { ...cur, frames: cur.frames.map((x) => ({ ...x, whole: whole.has(x.id) })) })
  }, [small])

  useEffect(() => {
    if (film?.state !== 'playing') return
    const { frames, at } = film
    const next = (at + 1) % frames.length
    const apart = Date.parse(frames[next].taken) - Date.parse(frames[at].taken)
    const wait = next === 0 ? AGAIN_MS : apart > MOVING_MS ? LOOK_MS : FRAME_MS
    const timer = window.setTimeout(() => setFilm((cur) => cur && { ...cur, at: next }), wait)
    return () => window.clearTimeout(timer)
  }, [film?.state, film?.at, film?.frames.length]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Stop. The photo in the picture's place now, for the viewer to go on with; it stays
   *  there until `clear`, so nothing blinks while that photo takes over. */
  function stop(): string | null {
    run.current++
    if (film?.state !== 'playing') { setFilm(null); return null }
    setFilm({ ...film, state: 'stopped' })
    return film.frames[film.at].id
  }
  const clear = useCallback(() => {
    held.current = []
    setFilm((cur) => (cur?.state === 'stopped' ? null : cur))
  }, [])
  const forget = useCallback(() => setFailed(false), [])

  return { film, failed, busy: film?.state === 'loading' || film?.state === 'playing', play, stop, clear, forget }
}
