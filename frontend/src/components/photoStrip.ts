import { useLayoutEffect, useRef } from 'react'

/** A place for the strip: px from home, and how large the photo is drawn there. */
export type Spot = { x: number; y: number; k: number }
export const HOME: Spot = { x: 0, y: 0, k: 1 }

/** The room between a photo and the next while they slide: `--lb-gap` in viewer.css. */
const GAP = 16
/** How fast a finger goes when it means it, px a millisecond: a flick counts even when
 *  it barely moves, and one going back the other way has changed its mind. */
export const FLICK = 0.11
/** The end of a movement that says how fast it was let go of, in ms. */
const TAIL_MS = 100

export type Trail = { t: number; x: number; y: number }[]

/** How fast the finger was going when it left, px a millisecond each way. */
export function letGoSpeed(trail: Trail): { x: number; y: number } {
  const last = trail[trail.length - 1]
  const from = trail.find((p) => last.t - p.t <= TAIL_MS)
  if (!from || from === last) return { x: 0, y: 0 }
  const dt = Math.max(1, last.t - from.t)
  return { x: (last.x - from.x) / dt, y: (last.y - from.y) / dt }
}

/**
 * The photos on the viewer's stage as one strip a finger moves: the one on show at
 * home, a neighbour either side of it. The strip is moved by hand rather than by
 * React, so it stays under the finger however busy the page is.
 *
 * Turning the page changes the photo on show at once and lets the picture catch up:
 * the new photo starts from where it already was on the stage (`carry`) and glides
 * home. So the words under it are right straight away, and a second swipe doesn't
 * have to wait for the first to finish.
 */
export function usePhotoStrip(shownId: string | undefined) {
  const ref = useRef<HTMLDivElement>(null)
  const start = useRef<number | null>(null)

  /** Put the strip somewhere: `glide` lets it get there by itself, under a finger it
   *  must not lag. (No glide with reduced motion: viewer.css.) */
  function put(to: Spot, glide: boolean) {
    const el = ref.current
    if (!el) return
    el.style.transition = glide ? '' : 'none'
    el.style.transform = to.x || to.y || to.k !== 1 ? `translate3d(${to.x}px, ${to.y}px, 0) scale(${to.k})` : ''
  }

  /** Stop where it is now: a finger came down while it was still gliding. */
  function hold(): Spot {
    const el = ref.current
    if (!el) return HOME
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform)
    const now = { x: m.m41, y: m.m42, k: m.a }
    put(now, false)
    return now
  }

  /** The photo `d` places on becomes the one on show with the strip at `x`: it starts
   *  from there. Null takes that back (there was no such photo). */
  function carry(x: number, d: 1 | -1 | null) {
    start.current = d === null ? null : x + d * ((ref.current?.clientWidth ?? 0) + GAP)
  }

  useLayoutEffect(() => {
    const x = start.current
    start.current = null
    if (x === null) { put(HOME, false); return } // an arrow, a key: there at once
    put({ x, y: 0, k: 1 }, false)
    void ref.current?.offsetWidth // where it starts, before it is told where to go
    put(HOME, true)
  }, [shownId])

  return { ref, put, hold, carry }
}
