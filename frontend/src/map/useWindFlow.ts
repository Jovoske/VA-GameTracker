import { MercatorCoordinate, type Map } from 'maplibre-gl'
import { useEffect, useRef } from 'react'
import { useReducedMotion } from '../hooks'
import { windToken } from './geometry'
import { token } from './layers'
import { airAt, type Field, type Plume } from './windField'

/**
 * The wind, moving: streaks drift over the ground the way the air goes, and the scent
 * of each stand (and yours) billows out from it.
 *
 * Drawn on a canvas of its own between the map and the pins, not as a map layer: a
 * moving layer would have MapLibre draw the whole map again thirty times a second,
 * which costs battery, and would never let it go 'idle', which the page waits for to
 * tell a failed picture from a slow one. While the map itself moves, this draws in the
 * same frame, so nothing slides against the ground.
 *
 * A phone asked for less motion gets the same picture standing still.
 */
type Streak = { x: number; y: number; bearing: number; v: number; age: number; life: number; zoom: number }
/** Mercator to screen: maxPitch is 0, so three points say it all. */
type View = { ox: number; oy: number; ax: number; ay: number; bx: number; by: number; world: number; zoom: number; turn: number }

const FRAME_MS = 1000 / 30
const AREA_PER_STREAK = 5200 // px² of map
const MAX_STREAKS = 170
const TAIL_S = 1.5
const HEAD_PX = 2.6
// Below this the estate is a thumbnail, and its wind would be a blot on it.
const MIN_ZOOM = 10.5
const rad = (d: number) => d * Math.PI / 180
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
/** Streak speed on the screen: a breath of slope air crawls, a gale runs. */
const pxPerSecond = (kmh: number) => clamp(12 + kmh * 1.7, 12, 85)
/** Slow smooth noise, 0 to 1. */
const billow = (u: number) => .5 + .27 * Math.sin(u) + .15 * Math.sin(2.17 * u + 1.3) + .08 * Math.sin(4.3 * u + 4.1)

/** "#RRGGBB" as "r,g,b", whatever way the theme writes the colour. */
function channels(ctx: CanvasRenderingContext2D, color: string): string {
  ctx.fillStyle = '#ffffff'; ctx.fillStyle = color
  const hex = String(ctx.fillStyle)
  return hex[0] === '#' ? [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',') : '255,255,255'
}
const ink = (rgb: string, alpha: number) => `rgba(${rgb},${alpha})`

function viewOf(map: Map): View {
  const c = map.getCenter(), m = MercatorCoordinate.fromLngLat(c), world = 512 * 2 ** map.getZoom(), d = 256 / world
  const at = (x: number, y: number) => map.project(new MercatorCoordinate(x, y).toLngLat())
  const o = at(m.x, m.y), a = at(m.x + d, m.y), b = at(m.x, m.y + d)
  const ax = (a.x - o.x) / d, ay = (a.y - o.y) / d, bx = (b.x - o.x) / d, by = (b.y - o.y) / d
  return { ox: o.x - ax * m.x - bx * m.y, oy: o.y - ay * m.x - by * m.y, ax, ay, bx, by, world, zoom: map.getZoom(), turn: map.getBearing() }
}
const toScreen = (v: View, x: number, y: number): [number, number] => [v.ox + v.ax * x + v.bx * y, v.oy + v.ay * x + v.by * y]
function toWorld(v: View, px: number, py: number): [number, number] {
  const det = v.ax * v.by - v.bx * v.ay, dx = px - v.ox, dy = py - v.oy
  return [(dx * v.by - dy * v.bx) / det, (dy * v.ax - dx * v.ay) / det]
}

class WindFlow {
  field: Field = []
  plumes: Plume[] = []
  reached: GeoJSON.Polygon[] = []
  streaming = true
  private canvas = document.createElement('canvas')
  private ctx = this.canvas.getContext('2d')
  private streaks: Streak[] = []
  private w = 0
  private h = 0
  private clock = 0
  private last = 0
  private drawn = 0
  private frame = 0
  private tails: Record<string, HTMLCanvasElement | null> = {}
  private colors: Record<string, string> = {}

  constructor(private map: Map, private still: boolean) {
    this.canvas.className = 'map-wind'
    this.canvas.setAttribute('aria-hidden', 'true')
    map.getCanvas().after(this.canvas)
    if (this.ctx) {
      this.colors = {
        air: channels(this.ctx, token('--wind', '#F25CA2')), me: channels(this.ctx, token('--text', '#ECEEE8')), dark: channels(this.ctx, token('--bg', '#0F110F')),
        clean: channels(this.ctx, token(windToken('clean'), '#A5C882')), scent_carries: channels(this.ctx, token(windToken('scent_carries'), '#E2B45C')),
      }
    }
    map.on('move', this.moved); map.on('moveend', this.settled); map.on('resize', this.resized)
    this.resized()
    if (!still) this.frame = requestAnimationFrame(this.tick)
  }
  destroy() {
    cancelAnimationFrame(this.frame)
    this.map.off('move', this.moved); this.map.off('moveend', this.settled); this.map.off('resize', this.resized)
    this.canvas.remove()
  }
  /** New wind, another stand chosen, or you moved. */
  set(field: Field, plumes: Plume[], reached: GeoJSON.Polygon[], streaming: boolean) {
    // Another wind: the streaks of the old one go, rather than blow across the new.
    if (field !== this.field || !streaming) this.streaks = []
    this.field = field; this.plumes = plumes; this.reached = reached; this.streaming = streaming
    // What is drawn, for the browser checks.
    this.canvas.dataset.plumes = String(plumes.length)
    if (this.still) this.settled()
  }

  private tick = (now: number) => {
    this.frame = requestAnimationFrame(this.tick)
    if (now - this.last < FRAME_MS - 4) return
    // Back from another app: carry on from here, don't leap.
    this.step(this.last ? Math.min(.1, (now - this.last) / 1000) : 0)
    this.last = now
    // While the map moves, `moved` has just drawn, in the map's own frame.
    if (now - this.drawn > FRAME_MS / 2) this.draw()
  }
  private moved = () => { this.drawn = performance.now(); this.draw() }
  private settled = () => { if (this.still) { this.step(0); this.draw() } }
  private resized = () => {
    const box = this.map.getContainer(), dpr = Math.min(2, window.devicePixelRatio || 1)
    this.w = box.clientWidth; this.h = box.clientHeight
    this.canvas.width = Math.round(this.w * dpr); this.canvas.height = Math.round(this.h * dpr)
    if (this.still) this.step(0)
    this.draw()
  }

  private step(dt: number) {
    this.clock += dt
    if (!this.streaming || !this.field.length || this.map.getZoom() < MIN_ZOOM || !this.w || !this.h) { this.streaks = []; this.count(); return }
    const v = viewOf(this.map), want = Math.min(MAX_STREAKS, Math.round(this.w * this.h / AREA_PER_STREAK)), edge = 40
    this.streaks = this.streaks.filter(s => {
      s.age += dt
      const go = s.v * dt / v.world, r = rad(s.bearing)
      s.x += Math.sin(r) * go; s.y -= Math.cos(r) * go
      // Zoomed well in or out since: they would bunch up or thin out, so they fade.
      if (Math.abs(v.zoom - s.zoom) > .8) s.life = Math.min(s.life, s.age + .4)
      const [px, py] = toScreen(v, s.x, s.y)
      return s.age < s.life && px > -edge && py > -edge && px < this.w + edge && py < this.h + edge
    })
    // Tried a few times a frame, not until full: past the estate there is no air to draw.
    const opening = this.still || this.clock < .2
    for (let tries = Math.min(want - this.streaks.length, opening ? want : 12); tries > 0; tries--) {
      const [x, y] = toWorld(v, Math.random() * this.w, Math.random() * this.h), at = new MercatorCoordinate(x, y).toLngLat()
      const air = airAt(this.field, [at.lng, at.lat])
      if (!air) continue
      const life = 2.6 + Math.random() * 2.6
      this.streaks.push({
        x, y, life, zoom: v.zoom,
        // The first ones are already under way, so the map doesn't open on a pulse.
        age: this.still ? life / 2 : opening ? Math.random() * life : 0,
        bearing: air.bearing + (Math.random() - .5) * 8, v: pxPerSecond(air.speed) * (.8 + Math.random() * .4),
      })
    }
    this.count()
  }
  private count() { this.canvas.dataset.streaks = this.streaks.length ? 'on' : 'off' }

  private draw() {
    const ctx = this.ctx
    if (!ctx || !this.w || !this.h) return
    const dpr = this.canvas.width / this.w
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    const v = viewOf(this.map)
    this.drawReached(ctx, v, dpr)
    // The chosen one last, over its neighbours.
    for (const chosen of [false, true]) for (const [i, p] of this.plumes.entries()) if (p.chosen === chosen) this.drawPlume(ctx, v, p, i, dpr)
    this.drawStreaks(ctx, v, dpr)
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1
  }

  /** Bedding the chosen stand's scent reaches: rings of it spreading off the outline. */
  private drawReached(ctx: CanvasRenderingContext2D, v: View, dpr: number) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.lineJoin = 'round'; ctx.strokeStyle = ink(this.colors.scent_carries, 1)
    for (const p of this.reached) {
      ctx.beginPath()
      for (const ring of p.coordinates) {
        ring.forEach(([lng, lat], i) => { const m = MercatorCoordinate.fromLngLat([lng, lat]), at = toScreen(v, m.x, m.y); if (i) ctx.lineTo(...at); else ctx.moveTo(...at) })
        ctx.closePath()
      }
      for (const lag of [0, .5]) {
        const u = this.still ? .25 + lag * .5 : (this.clock / 2.4 + lag) % 1
        ctx.globalAlpha = .5 * (1 - u) ** 1.6 * clamp(u / .08, 0, 1); ctx.lineWidth = 2 + 26 * u
        ctx.stroke()
      }
    }
    ctx.globalAlpha = 1
  }

  /** A streak's tail: thin and clear at the far end, full at the head. Stretched to length. */
  private tail(color: string) {
    return this.tails[color] ??= this.tailSprite(this.colors[color] ?? this.colors.me)
  }
  private tailSprite(rgb: string) {
    const c = document.createElement('canvas'), ctx = c.getContext('2d')
    c.width = 64; c.height = 16
    if (!ctx) return null
    const g = ctx.createLinearGradient(0, 0, 64, 0)
    g.addColorStop(0, ink(rgb, 0)); g.addColorStop(.5, ink(rgb, .3)); g.addColorStop(1, ink(rgb, 1))
    ctx.fillStyle = g
    ctx.beginPath(); ctx.moveTo(0, 7); ctx.lineTo(64, 0); ctx.lineTo(64, 16); ctx.lineTo(0, 9); ctx.fill()
    return c
  }
  private drawStreaks(ctx: CanvasRenderingContext2D, v: View, dpr: number) {
    const tail = this.tail('air')
    if (!tail) return
    ctx.fillStyle = ink(this.colors.air, 1)
    for (const s of this.streaks) {
      const [px, py] = toScreen(v, s.x, s.y), r = rad(s.bearing - v.turn - 90), cos = Math.cos(r) * dpr, sin = Math.sin(r) * dpr
      const length = Math.max(6, s.v * (this.still ? TAIL_S : Math.min(TAIL_S, s.age)))
      ctx.globalAlpha = .9 * clamp(s.age / .5, 0, 1) * clamp((s.life - s.age) / .8, 0, 1)
      ctx.setTransform(cos, sin, -sin, cos, px * dpr, py * dpr)
      ctx.drawImage(tail, -length, -HEAD_PX, length, HEAD_PX * 2)
      ctx.beginPath(); ctx.arc(0, 0, HEAD_PX, 0, Math.PI * 2); ctx.fill()
    }
  }

  /** Scent leaving a stand. The one chosen fills the cone the server judged it by; the
   *  others are a slim wisp the same way, so a map of stands stays readable. */
  private drawPlume(ctx: CanvasRenderingContext2D, v: View, p: Plume, seed: number, dpr: number) {
    const m = MercatorCoordinate.fromLngLat(p.at), [px, py] = toScreen(v, m.x, m.y)
    const length = p.range * m.meterInMercatorCoordinateUnits() * v.world * (p.chosen ? 1 : .9)
    if (length < 14 || px < -length || py < -length || px > this.w + length || py > this.h + length) return
    const rgb = this.colors[p.status] ?? this.colors.me, half = rad(p.chosen ? p.half : Math.min(p.half * .6, 15))
    const r = rad(p.bearing - v.turn - 90), cos = Math.cos(r) * dpr, sin = Math.sin(r) * dpr
    ctx.setTransform(cos, sin, -sin, cos, px * dpr, py * dpr)
    ctx.globalAlpha = 1
    const drift = this.clock * pxPerSecond(p.speed), wave = clamp(length / 5, 14, 46)
    // Two bodies of air, the inner one brighter, their edges rolling outwards out of step.
    for (const [k, [reach, wide, alpha]] of ([[1, 1, .38], [.84, .66, .34]] as const).entries()) {
      const R = length * reach
      const fading = (c: string, a: number) => {
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, R)
        g.addColorStop(0, ink(c, a)); g.addColorStop(.55, ink(c, a * .8)); g.addColorStop(1, ink(c, 0))
        return g
      }
      const steps = clamp(Math.round(R / 7), 10, 110), phase = seed * 2.4 + k * 1.7
      const edge = (side: 1 | -1, i: number): [number, number] => {
        const d = R * i / steps, n = billow((d - drift * (1 - k * .2)) / wave * 2 + phase + side * 1.9)
        const angle = side * half * wide * (.42 + .58 * n)
        return [d * Math.cos(angle), d * Math.sin(angle) + side * Math.min(4, d * .3)]
      }
      ctx.beginPath(); ctx.moveTo(0, 0)
      for (let i = 1; i <= steps; i++) ctx.lineTo(...edge(1, i))
      for (let i = steps; i > 0; i--) ctx.lineTo(...edge(-1, i))
      // Something dark under it first: sage and amber are lost on a pale field or a topo map.
      if (k === 0) { ctx.fillStyle = fading(this.colors.dark, .42); ctx.fill() }
      ctx.fillStyle = fading(rgb, alpha * (p.chosen ? 1.15 : 1)); ctx.fill()
    }
    // Puffs running out along it, each its own way: what makes it read as moving, and where to.
    const tail = this.tail(p.status), speed = pxPerSecond(p.speed) * 1.25
    if (!tail) return
    const puffs = clamp(Math.round(length / (p.chosen ? 24 : 34)), 3, 22), head = p.chosen ? 2.4 : 2
    ctx.fillStyle = ink(rgb, 1)
    for (let k = 0; k < puffs; k++) {
      const trip = this.clock * speed / length + k / puffs + seed * .37, u = trip % 1, d = u * length
      // The same puff takes another line each time it sets out again.
      const lane = ((Math.sin((Math.floor(trip) * 7.1 + k * 12.9 + seed * 3.3) * 43.7) * 1e4) % 1) * .72
      const angle = half * lane + r, c = Math.cos(angle) * dpr, q = Math.sin(angle) * dpr, long = Math.min(d, speed * .8, length * .3)
      ctx.globalAlpha = .95 * clamp(u / .12, 0, 1) * clamp((1 - u) / .45, 0, 1)
      ctx.setTransform(c, q, -q, c, px * dpr, py * dpr)
      ctx.drawImage(tail, d - long, -head, long, head * 2)
      ctx.beginPath(); ctx.arc(d, 0, head, 0, Math.PI * 2); ctx.fill()
    }
  }
}

/** `on`: whether the wind shows at all. `streaming`: whether the air over the whole map
 *  does too (not while something is being placed or drawn: it would pull the eye off the cross). */
export function useWindFlow(map: Map | null, ready: boolean, { on, streaming, field, plumes, reached }: { on: boolean; streaming: boolean; field: Field; plumes: Plume[]; reached: GeoJSON.Polygon[] }) {
  const still = useReducedMotion()
  const flow = useRef<WindFlow | null>(null)
  const live = on && (plumes.length > 0 || field.length > 0)
  useEffect(() => {
    if (!map || !ready || !live) return
    const f = flow.current = new WindFlow(map, still)
    return () => { f.destroy(); flow.current = null }
  }, [map, ready, live, still])
  useEffect(() => { flow.current?.set(field, plumes, reached, streaming) }, [map, ready, live, still, field, plumes, reached, streaming])
}
