import { useCallback, useEffect, useRef, useState } from 'react'
import type { Map } from 'maplibre-gl'
import { useReducedMotion } from '../hooks'
import { groundUrl, type Relief } from './basemaps'
import { token } from './layers'

/**
 * The land in 3D. Two fingers up the screen lean the map back, and its hills stand up as it
 * leans: laid flat again they are gone, so nothing jumps on the way in or out. Two fingers
 * held still do it too, and so does the button, for a glove or one hand.
 *
 * The shape comes from our own server (`relief.ground`, backend app/relief.py), so it is
 * there on every map type and in the copy saved for no signal, and the picture, the bedding
 * and the paths are laid over it. While the map lies flat there is none of this: raised
 * ground costs battery.
 */
const GROUND = 'ground'
const STEEPEST = 68
/** How far the button leans it, and by when the hills are at their full height, degrees. */
const LEAN = 60, RISEN_AT = 26
/** A little steeper than they are: seen from this far up, hills at their own height look flat. */
const RAISE = 1.35
const RISE_MS = 500
/** Nearly flat was meant to be flat. */
const FLAT_UNDER = 8
const HOLD_MS = 380, HOLD_PX = 12
const KEY = 'gs_map_3d_told'
const smooth = (u: number) => { const k = Math.min(1, Math.max(0, u)); return k * k * (3 - 2 * k) }
const told = () => { try { return localStorage.getItem(KEY) === '1' } catch { return true } }

/** MapLibre holds the height the eye goes by while a move of its own runs, and after one
 *  asked for by a button never lets go: the ground would rise and the eye stay, until it was
 *  inside a hill. Let go, it rides the ground under the middle of the map. */
const ride = (map: Map) => { (map as unknown as { _elevationFreeze: boolean })._elevationFreeze = false }

/** `still`: something is being placed or drawn, on a map looked at from straight above. */
export function useTilt(map: Map | null, ready: boolean, relief: Relief | null, still: boolean) {
  const [tilted, setTilted] = useState(false)
  const [hint, setHint] = useState(false)
  const calm = useReducedMotion()
  const url = relief?.ground ? location.origin + groundUrl(relief) : null
  const area = useRef(relief?.ground); area.current = relief?.ground
  const calmRef = useRef(calm); calmRef.current = calm
  const stillRef = useRef(still); stillRef.current = still

  const lean = useCallback((pitch: number) => map?.easeTo({ pitch, duration: pitch ? 900 : 600 }), [map])

  useEffect(() => {
    if (!map || !ready || !url || !area.current) return
    const { box: { south, west, north, east }, min_zoom, max_zoom } = area.current
    map.addSource(GROUND, { type: 'raster-dem', tiles: [url], tileSize: 256, encoding: 'terrarium', minzoom: min_zoom, maxzoom: max_zoom, bounds: [west, south, east, north] })
    map.setMaxPitch(STEEPEST)
    // The hills come up once their shape is here, not one by one as each piece of it lands.
    let grown = 0, last = 0, asked = 0, frame = 0
    const height = () => { if (map.terrain) map.terrain.exaggeration = RAISE * smooth(map.getPitch() / RISEN_AT) * smooth(grown) }
    const grow = (now: number) => {
      if (!map.terrain || grown >= 1) { frame = 0; return }
      frame = requestAnimationFrame(grow)
      if (!asked) asked = now
      if (map.isSourceLoaded(GROUND) || now - asked > 2500) grown = calmRef.current ? 1 : Math.min(1, grown + Math.min(50, now - (last || now)) / RISE_MS)
      last = now
      height(); ride(map); map.triggerRepaint()
    }
    const pitch = () => {
      if (!map.terrain && map.getPitch() > 0) {
        map.setTerrain({ source: GROUND, exaggeration: 0 })
        // The far land goes into the haze, as it does out there.
        const haze = token('--bg', '#0F110F')
        map.setSky({ 'sky-color': haze, 'horizon-color': '#5b6660', 'fog-color': '#39423d', 'fog-ground-blend': .55, 'horizon-fog-blend': .6, 'sky-horizon-blend': .7 })
        grown = last = asked = 0
        frame ||= requestAnimationFrame(grow)
        setTilted(true)
      }
      height()
    }
    const down = () => { if (map.terrain) map.setTerrain(null); setTilted(false) }
    let snap = 0
    const moved = () => {
      const p = map.getPitch()
      if (!p) { down(); return }
      ride(map); map.triggerRepaint()
      // After the gesture's own swing has ended: a second one started inside it breaks both.
      window.clearTimeout(snap)
      if (p < FLAT_UNDER) snap = window.setTimeout(() => { if (!map.isMoving() && map.getPitch() < FLAT_UNDER) map.easeTo({ pitch: 0, duration: 250 }) }, 60)
    }
    map.on('pitch', pitch); map.on('moveend', moved)

    // Two fingers held still.
    const el = map.getCanvasContainer()
    let hold = 0, from: [number, number][] = []
    const drop = () => { window.clearTimeout(hold); hold = 0 }
    const touch = (e: TouchEvent) => {
      drop()
      if (e.touches.length !== 2 || stillRef.current) return
      from = [...e.touches].map(f => [f.clientX, f.clientY])
      hold = window.setTimeout(() => {
        // On a busy phone the fingers may have moved and nobody has said so yet: a frame for that.
        const mine = hold
        requestAnimationFrame(() => window.setTimeout(() => { if (hold === mine && map.getPitch() < 1 && !stillRef.current) lean(LEAN) }))
      }, HOLD_MS)
    }
    const slide = (e: TouchEvent) => { if (hold && [...e.touches].some((f, i) => !from[i] || Math.hypot(f.clientX - from[i][0], f.clientY - from[i][1]) > HOLD_PX)) drop() }
    el.addEventListener('touchstart', touch, { passive: true }); el.addEventListener('touchmove', slide, { passive: true })
    el.addEventListener('touchend', drop); el.addEventListener('touchcancel', drop)
    return () => {
      drop(); window.clearTimeout(snap); cancelAnimationFrame(frame)
      el.removeEventListener('touchstart', touch); el.removeEventListener('touchmove', slide); el.removeEventListener('touchend', drop); el.removeEventListener('touchcancel', drop)
      map.off('pitch', pitch); map.off('moveend', moved)
      // The page may have taken the whole map away already.
      try { down(); map.setMaxPitch(0); if (map.getSource(GROUND)) map.removeSource(GROUND) } catch { /* gone */ }
    }
  }, [map, ready, url, lean])

  // Placing a stand or drawing bedding is done from straight above.
  useEffect(() => {
    if (!map || !ready || !url) return
    if (still) { map.touchPitch.disable(); if (map.getPitch()) lean(0) } else map.touchPitch.enable()
  }, [map, ready, url, still, lean])

  function toggle() {
    if (map && map.getPitch() > 0) { setHint(false); lean(0); return }
    lean(LEAN)
    if (!told()) { setHint(true); try { localStorage.setItem(KEY, '1') } catch { /* private window */ } }
  }
  return { can: !!url, tilted, toggle, hint: hint && tilted, clearHint: () => setHint(false) }
}
