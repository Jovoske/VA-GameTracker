import maplibregl, { type Map } from 'maplibre-gl'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { circle, distanceM } from './geometry'
import { ESTATE_CENTER, setSource } from './layers'

type Fix = { lng: number; lat: number; accuracy: number; heading: number | null }
// Faster than a slow walk, the GPS course is the way you are going. Slower, it is noise.
const MOVING_MS = 1
/** Close in on you: the screen is some 180 m across. */
const CLOSE_ZOOM = 17
/** Further off than this you are not on the hunt: the map stays with the estate. */
const AWAY_M = 25_000
/** The map is on you while you are this near its middle, and is brought back past half of it. */
const ON_ME_PX = 48
const KEY = 'gs_map_me'
const remember = (on: boolean) => { try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY) } catch { /* private window */ } }
/** Shown last time, and the phone needn't ask again: a question out of nowhere gets a no. */
async function wasOn(): Promise<boolean> {
  try { return localStorage.getItem(KEY) === '1' && (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted' } catch { return false }
}
type OrientationEventWithCompass = DeviceOrientationEvent & { webkitCompassHeading?: number }
type OrientationPermission = { requestPermission?: () => Promise<'granted' | 'denied'> }

/** Which way the top of the phone points, clockwise from north, or null if the phone can't say. */
function compassHeading(e: OrientationEventWithCompass): number | null {
  const screen = (window.screen?.orientation?.angle ?? 0)
  // iPhone: already a compass heading. Android: alpha against true north when absolute.
  const raw = typeof e.webkitCompassHeading === 'number' ? e.webkitCompassHeading
    : e.absolute && e.alpha != null ? 360 - e.alpha : null
  return raw == null || !Number.isFinite(raw) ? null : (raw + screen + 360) % 360
}

/**
 * "Me": your own position on your own map, and nowhere else.
 *
 * It is read from the phone and drawn here. Nothing is sent to the server or shown
 * to anyone else; sharing positions with the group is a later, separate decision.
 * A white dot with a teal ring (not WeHunt's neon lime, which wrecks night vision),
 * a faint disc for how sure the phone is, and a heading triangle: the direction you
 * are walking while you move, and the phone's compass while you stand still.
 *
 * Showing it puts you in the middle and leaves the zoom alone. `centre` does that again
 * after a look elsewhere, and `zoom` goes in close and back out. The map walks along until
 * it is moved off you. Shown once, it is there the next time too, without moving the map.
 * `offset` is where the middle of the free map lies from the middle of the canvas; while
 * `still` (something is being placed or measured) the map doesn't walk along.
 */
export function useMyPosition(map: Map | null, ready: boolean, still: boolean, offset: () => [number, number]) {
  const [on, setOn] = useState(false)
  /** The map is on you and goes along. */
  const [following, setFollowing] = useState(false)
  /** The zoom to go back out to, while in close. */
  const [back, setBack] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const [fix, setFix] = useState<Fix | null>(null)
  const marker = useRef<maplibregl.Marker | null>(null)
  // The first fix after a tap moves the map; one brought back by itself doesn't.
  const fresh = useRef(false)
  const offsetRef = useRef(offset); offsetRef.current = offset
  const compass = useRef<number | null>(null)
  const fixRef = useRef(fix); fixRef.current = fix

  /** How far you are from the middle of the free map, px. */
  const offMiddle = useCallback((m: Map, at: Fix) => {
    const p = m.project([at.lng, at.lat]), box = m.getContainer(), [x, y] = offsetRef.current()
    return Math.hypot(p.x - box.clientWidth / 2 - x, p.y - box.clientHeight / 2 - y)
  }, [])
  const goTo = useCallback((at: Fix, zoom?: number) => {
    if (!map) return
    setFollowing(true)
    map.easeTo({ center: [at.lng, at.lat], ...(zoom != null && { zoom }), offset: offsetRef.current(), duration: zoom != null ? 700 : 450 }, { mine: true })
  }, [map])

  // Point the triangle. Called on every compass reading, so it touches the marker
  // directly rather than re-rendering the page sixty times a second.
  const aim = () => {
    const m = marker.current
    if (!m) return
    const heading = fixRef.current?.heading ?? compass.current
    if (heading != null) m.setRotation(heading)
    m.getElement().classList.toggle('has-heading', heading != null)
  }

  useEffect(() => {
    if (!on) { setFix(null); setFollowing(false); setBack(null); return }
    if (!('geolocation' in navigator)) { setMessage(t('me.noGeo')); setOn(false); return }
    const asked = fresh.current
    if (asked) setMessage(t('me.finding'))
    const watch = navigator.geolocation.watchPosition(p => {
      const { heading, speed } = p.coords
      const moving = heading != null && Number.isFinite(heading) && speed != null && speed >= MOVING_MS
      setFix({ lng: p.coords.longitude, lat: p.coords.latitude, accuracy: p.coords.accuracy, heading: moving ? heading : null })
      if (!fixRef.current) setMessage('')
    }, err => {
      if (err.code === err.PERMISSION_DENIED) {
        if (asked) setMessage(t('me.off'))
        remember(false); setOn(false)
      } else if (asked && !fixRef.current) setMessage(t('me.cantFind'))
    }, { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 })

    // Android sends true-north readings as their own event; iPhone adds a compass
    // heading to the ordinary one. A phone with no compass just sends neither.
    const kind = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation'
    let last = -1
    const onTurn = (e: Event) => {
      const h = compassHeading(e as OrientationEventWithCompass)
      if (h == null) return
      // A couple of degrees of hand shake is not a turn.
      if (last >= 0 && Math.abs(((h - last + 540) % 360) - 180) < 2) return
      last = h; compass.current = h; aim()
    }
    window.addEventListener(kind, onTurn)
    return () => {
      navigator.geolocation.clearWatch(watch)
      window.removeEventListener(kind, onTurn)
      compass.current = null
    }
    // aim reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on])

  useEffect(() => {
    if (!map || !ready) return
    if (!fix) {
      marker.current?.remove(); marker.current = null
      if (map.getSource('me')) setSource(map, 'me', [])
      return
    }
    if (!marker.current) {
      const el = document.createElement('div')
      el.className = 'me-dot'
      el.setAttribute('role', 'img'); el.setAttribute('aria-label', t('me.here'))
      el.innerHTML = '<span class="me-heading"></span><span class="me-core"></span>'
      marker.current = new maplibregl.Marker({ element: el, rotationAlignment: 'map' }).setLngLat([fix.lng, fix.lat]).addTo(map)
    }
    marker.current.setLngLat([fix.lng, fix.lat])
    aim()
    setSource(map, 'me', [{ type: 'Feature', properties: {}, geometry: circle([fix.lng, fix.lat], Math.max(5, fix.accuracy)) }])
    if (fresh.current) {
      fresh.current = false
      const away = distanceM([fix.lng, fix.lat], ESTATE_CENTER)
      if (away > AWAY_M) setMessage(t('me.away', { km: Math.round(away / 1000) }))
      else goTo(fix)
    } else if (following && !still && !map.isMoving() && offMiddle(map, fix) > ON_ME_PX / 2) goTo(fix)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, ready, fix])
  useEffect(() => () => { marker.current?.remove(); marker.current = null }, [])

  // Whatever moved the map off you (a finger, Fit, a stand opened), it stays there.
  useEffect(() => {
    if (!map || !on) return
    const settled = (e: { mine?: boolean }) => {
      const at = fixRef.current
      if (e.mine || !at) return
      const off = offMiddle(map, at) > ON_ME_PX
      if (off) setFollowing(false)
      if (off || map.getZoom() < CLOSE_ZOOM - 1) setBack(null)
    }
    map.on('moveend', settled)
    return () => { map.off('moveend', settled) }
  }, [map, on, offMiddle])
  useEffect(() => {
    let live = true
    wasOn().then(yes => { if (live && yes) setOn(true) })
    return () => { live = false }
  }, [])

  function centre() {
    setMessage('')
    if (fix) goTo(fix)
  }
  function zoom() {
    if (!fix || !map) return
    setMessage('')
    if (back != null) { goTo(fix, back); setBack(null); return }
    const now = map.getZoom()
    // In close already: back out is to where the lie of the land shows again.
    setBack(now > CLOSE_ZOOM - 1 ? CLOSE_ZOOM - 2 : now)
    goTo(fix, Math.max(now, CLOSE_ZOOM))
  }
  function toggle() {
    setMessage('')
    fresh.current = !on; remember(!on)
    // iPhone asks before it shares the compass, and only from inside the tap itself.
    const orientation = window.DeviceOrientationEvent as unknown as OrientationPermission | undefined
    if (!on && typeof orientation?.requestPermission === 'function') orientation.requestPermission().catch(() => 'denied')
    setOn(v => !v)
  }

  // The map's own + and − turn about you while it is on you.
  const around = following && fix ? { around: new maplibregl.LngLat(fix.lng, fix.lat) } : undefined
  return { on, toggle, centre, zoom, around, following, close: back != null, message, clearMessage: () => setMessage(''), fix }
}
