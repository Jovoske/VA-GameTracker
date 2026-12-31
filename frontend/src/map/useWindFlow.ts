import { MercatorCoordinate, type Map } from 'maplibre-gl'
import { useEffect, useRef } from 'react'
import { useReducedMotion } from '../hooks'
import { windToken } from './geometry'
import { token } from './layers'
import { airAt, between, eddy, hasAir, type Air, type Field, type Plume } from './windField'

/**
 * The wind, moving: streaks drift over the ground the way the air goes, round the hills
 * and down the valleys, and curl where it swirls; the scent of each stand (and yours)
 * billows out along it.
 *
 * Drawn on a canvas of its own between the map and the pins, not as a map layer: a
 * moving layer would have MapLibre draw the whole map again thirty times a second,
 * which costs battery, and would never let it go 'idle', which the page waits for to
 * tell a failed picture from a slow one. While the map itself moves, this draws in the
 * same frame, so nothing slides against the ground.
 *
 * A phone asked for less motion gets the same picture standing still.
 */
type Streak = {
  x: number; y: number; bearing: number; v: number; age: number; life: number; zoom: number
  /** How far it strays from the air's own way, and how much faster than the rest it goes. */
  stray: number; pace: number
  /** Where it has been, the latest first, a TRAIL_S apart: x, y, x, y… */
  trail: number[]; since: number
  /** Behind a hill of a leaning map, 0 to 1, and until when that is known. */
  hid: number; looked: number
}
/** Mercator to the screen as it is from straight above, where three points say it all; and
 *  `lean`, how a leaning map with hills on it bends that (put). */
type View = { ox: number; oy: number; ax: number; ay: number; bx: number; by: number; world: number; zoom: number; turn: number; lean: Lean | null }
/** The eye over a leaning map: the middle of the screen, how far off it is (px), the lean's
 *  sine and cosine, the ground's height in the middle, and at a place seen from above. */
type Lean = { cx: number; cy: number; far: number; sin: number; cos: number; mid: number; up: (x: number, y: number) => number }

const FRAME_MS = 1000 / 30
const AREA_PER_STREAK = 5200 // px² of map
const MAX_STREAKS = 170
const TAIL_S = 1.5
const TRAIL_S = .3 // a tail that bends is drawn in pieces this long
const TRAIL = Math.round(TAIL_S / TRAIL_S)
const HEAD_PX = 2.6
// Below this the estate is a thumbnail, and its wind would be a blot on it.
const MIN_ZOOM = 10.5
/** An eddy is this wide on the ground, and never too small on the screen to be seen as one. */
const EDDY_M = 130
const EDDY_PX = 74
/** Another time chosen: the plumes swing round to it, and the streaks lean into it. */
const TURN_S = .55
const rad = (d: number) => d * Math.PI / 180
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
/** Streak speed on the screen: a breath of slope air crawls, a gale runs. This is the air
 *  where people sit, seldom over 20 km/h. */
const pxPerSecond = (kmh: number) => clamp(12 + kmh * 2.6, 12, 85)
/** Slow smooth noise, 0 to 1. */
const billow = (u: number) => .5 + .27 * Math.sin(u) + .15 * Math.sin(2.17 * u + 1.3) + .08 * Math.sin(4.3 * u + 4.1)

/** "#RRGGBB" as "r,g,b", whatever way the theme writes the colour. */
function channels(ctx: CanvasRenderingContext2D, color: string): string {
  ctx.fillStyle = '#ffffff'; ctx.fillStyle = color
  const hex = String(ctx.fillStyle)
  return hex[0] === '#' ? [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',') : '255,255,255'
}
const ink = (rgb: string, alpha: number) => `rgba(${rgb},${alpha})`

export function viewOf(map: Map): View {
  const c = map.getCenter(), m = MercatorCoordinate.fromLngLat(c), world = 512 * 2 ** map.getZoom(), d = 256 / world
  if (map.getPitch() > 0) return leaning(map, m, world)
  const at = (x: number, y: number) => map.project(new MercatorCoordinate(x, y).toLngLat())
  const o = at(m.x, m.y), a = at(m.x + d, m.y), b = at(m.x, m.y + d)
  const ax = (a.x - o.x) / d, ay = (a.y - o.y) / d, bx = (b.x - o.x) / d, by = (b.y - o.y) / d
  return { ox: o.x - ax * m.x - bx * m.y, oy: o.y - ay * m.x - by * m.y, ax, ay, bx, by, world, zoom: map.getZoom(), turn: map.getBearing(), lean: null }
}
/** The ground's height by place, kept for a moment: the same places are asked for again and
 *  again, and working one out is a walk through the map's own pictures of the heights. */
type Heights = { map: Map; world: number; raise: number; until: number; at: globalThis.Map<number, number> }
let heights: Heights | null = null
const FINE_PX = 2
function heightsOf(map: Map, world: number): globalThis.Map<number, number> {
  const raise = map.terrain?.exaggeration ?? 0, now = performance.now()
  // Not for long: finer heights may have come meanwhile.
  if (!heights || heights.map !== map || heights.world !== world || heights.raise !== raise || now > heights.until) heights = { map, world, raise, until: now + 500, at: new globalThis.Map() }
  return heights.at
}
function leaning(map: Map, m: MercatorCoordinate, world: number): View {
  const { transform: tr, terrain } = map, b = rad(map.getBearing()), p = rad(map.getPitch()), { x: cx, y: cy } = tr.centerPoint
  const ax = world * Math.cos(b), ay = -world * Math.sin(b), bx = -ay, by = ax, px = tr.pixelsPerMeter
  const v: View = { ox: cx - ax * m.x - bx * m.y, oy: cy - ay * m.x - by * m.y, ax, ay, bx, by, world, zoom: map.getZoom(), turn: map.getBearing(), lean: null }
  const known = heightsOf(map, world), cell = FINE_PX / world
  const up = (x: number, y: number) => {
    if (!terrain) return 0
    const [wx, wy] = toWorld(v, x, y), i = Math.round(wx / cell), j = Math.round(wy / cell), key = (i & 0xffff) * 65536 + (j & 0xffff)
    let h = known.get(key)
    if (h === undefined) known.set(key, h = terrain.getElevationForLngLatZoom(new MercatorCoordinate(i * cell, j * cell).toLngLat(), tr.tileZoom))
    return h * px
  }
  v.lean = { cx, cy, far: tr.cameraToCenterDistance, sin: Math.sin(p), cos: Math.cos(p), mid: tr.elevation * px, up }
  return v
}
/** A place seen from above, where it is on the screen, and how much nearer than the middle
 *  it is. Not a number behind the eye: a canvas leaves those out. */
export function put({ lean: l }: View, x: number, y: number): [number, number, number] {
  if (!l) return [x, y, 1]
  const u = x - l.cx, w = y - l.cy, h = l.up(x, y) - l.mid, deep = l.far - w * l.sin - h * l.cos
  if (deep < l.far * .1) return [NaN, NaN, 0]
  const near = l.far / deep
  return [l.cx + u * near, l.cy + (w * l.cos - h * l.sin) * near, near]
}
/** Whether a hill stands between the eye and a place seen from above. */
function behind({ lean: l }: View, x: number, y: number): boolean {
  if (!l) return false
  // The eye is behind the bottom of the screen and up: walk to it, ever longer steps.
  const u = l.cx - x, w = l.cy + l.far * l.sin - y, from = l.up(x, y), rise = l.mid + l.far * l.cos - from, long = Math.hypot(u, w)
  for (let d = 24; d < Math.min(long, 1600); d *= 1.5) {
    const k = d / long
    if (l.up(x + u * k, y + w * k) > from + rise * k + 3) return true
  }
  return false
}
export const toScreen = (v: View, x: number, y: number): [number, number] => [v.ox + v.ax * x + v.bx * y, v.oy + v.ay * x + v.by * y]
function toWorld(v: View, px: number, py: number): [number, number] {
  const det = v.ax * v.by - v.bx * v.ay, dx = px - v.ox, dy = py - v.oy
  return [(dx * v.by - dy * v.bx) / det, (dy * v.ax - dx * v.ay) / det]
}

class WindFlow {
  field: Field = { grid: null, known: [] }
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
  /** When the wind last changed, and what the plumes were then. */
  private turned = -Infinity
  private before: Plume[] = []
  /** How far each plume's edge has rolled, and how many times its puffs have run out:
   *  added up as they go, so that a change of speed or of zoom is no jump. */
  private rolled: Record<string, { at: number; edge: number; trips: number }> = {}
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
    map.on('move', this.moved); map.on('render', this.rendered); map.on('moveend', this.settled); map.on('resize', this.resized)
    this.resized()
    if (!still) this.frame = requestAnimationFrame(this.tick)
  }
  destroy() {
    cancelAnimationFrame(this.frame)
    this.map.off('move', this.moved); this.map.off('render', this.rendered); this.map.off('moveend', this.settled); this.map.off('resize', this.resized)
    this.canvas.remove()
  }
  /** New wind, another stand chosen, or you moved. */
  set(field: Field, plumes: Plume[], reached: GeoJSON.Polygon[], streaming: boolean) {
    if (!streaming || (this.still && field !== this.field)) this.streaks = []
    if (field !== this.field && !this.still) {
      this.before = this.now(); this.turned = this.clock
      // The streaks stay and turn with it. The grid is read as they go; without one, now.
      if (!field.grid) for (const s of this.streaks) {
        const at = new MercatorCoordinate(s.x, s.y).toLngLat(), air = airAt(field, [at.lng, at.lat])
        if (air) { s.bearing = air.bearing + s.stray; s.v = pxPerSecond(air.speed) * s.pace } else s.life = Math.min(s.life, s.age + .5)
      }
    }
    this.field = field; this.plumes = plumes; this.reached = reached; this.streaming = streaming
    // What is drawn, for the browser checks.
    this.canvas.dataset.plumes = String(plumes.length)
    if (this.still) this.settled()
  }

  /** The plumes as they stand this moment: swinging round for a while after a change. */
  private now(): Plume[] {
    const u = (this.clock - this.turned) / TURN_S
    if (u >= 1) return this.plumes
    const k = 1 - (1 - clamp(u, 0, 1)) ** 3
    return this.plumes.map(p => { const was = this.before.find(b => b.id === p.id); return was ? between(was, p, k) : p })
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
  private moved = () => { if (!this.map.getPitch()) { this.drawn = performance.now(); this.draw() } }
  // Leaning, the ground under the middle is only known once the map has drawn it.
  private rendered = () => { if (this.map.getPitch()) { this.drawn = performance.now(); this.draw() } }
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
    if (!this.streaming || !hasAir(this.field) || this.map.getZoom() < MIN_ZOOM || !this.w || !this.h) { this.streaks = []; this.count(); return }
    const v = viewOf(this.map), want = Math.min(MAX_STREAKS, Math.round(this.w * this.h / AREA_PER_STREAK)), edge = 40
    this.streaks = this.streaks.filter(s => {
      // Standing still they can't fade: at another zoom others take their place.
      if (this.still && Math.abs(v.zoom - s.zoom) > .1) return false
      s.age += dt; s.since += dt
      if (s.since >= TRAIL_S) { s.since = 0; s.trail.unshift(s.x, s.y); s.trail.length = Math.min(s.trail.length, TRAIL * 2) }
      this.drift(s, dt, v.world)
      // Zoomed well in or out since: they would bunch up or thin out, so they fade.
      if (Math.abs(v.zoom - s.zoom) > .8) s.life = Math.min(s.life, s.age + .4)
      const [px, py] = put(v, ...toScreen(v, s.x, s.y))
      return s.age < s.life && px > -edge && py > -edge && px < this.w + edge && py < this.h + edge
    })
    // Tried a few times a frame, not until full: past the estate there is no air to draw.
    const opening = this.still || this.clock < .2
    for (let tries = Math.min(want - this.streaks.length, opening ? want : 12); tries > 0; tries--) {
      const spot = this.somewhere(v)
      if (!spot) continue
      const [x, y] = toWorld(v, ...spot), at = new MercatorCoordinate(x, y).toLngLat()
      const air = airAt(this.field, [at.lng, at.lat])
      if (!air) continue
      const life = 2.6 + Math.random() * 2.6, stray = (Math.random() - .5) * 8, pace = .8 + Math.random() * .4
      const s: Streak = {
        x, y, life, zoom: v.zoom, stray, pace, trail: [], since: 0, hid: 0, looked: 0,
        // The first ones are already under way, so the map doesn't open on a pulse.
        age: this.still ? life / 2 : opening ? Math.random() * life : 0,
        bearing: air.bearing + stray, v: pxPerSecond(air.speed) * pace,
      }
      this.swing(s, air, v.world, at.lat)
      // Those have a tail already: back up the wind, the way they came.
      if (s.age) {
        const back = { ...s }
        for (let k = 0; k < TRAIL && (this.still || (k + 1) * TRAIL_S <= s.age); k++) { this.drift(back, -TRAIL_S, v.world); s.trail.push(back.x, back.y) }
      }
      this.streaks.push(s)
    }
    this.count()
  }
  /** Anywhere on the screen, as seen from above. None in the haze of a leaning map, where
   *  they would crowd. */
  private somewhere({ lean: l }: View): [number, number] | null {
    const x = Math.random() * this.w, y = Math.random() * this.h
    if (!l) return [x, y]
    const down = (y - l.cy) / l.far, w = l.far * down / (l.cos + l.sin * down), near = l.far / (l.far - w * l.sin)
    return l.cos + l.sin * down > .02 && near > .28 ? [l.cx + (x - l.cx) / near, l.cy + w] : null
  }
  /** The way a streak goes in air that swirls: the air's own, and the eddy's where it is. */
  private swing(s: Streak, air: Air, world: number, lat: number) {
    if (!air.swirl) return
    const metres = 40_075_017 * Math.cos(rad(lat)), size = Math.max(EDDY_M / metres, EDDY_PX / world)
    const [e, n] = eddy(air, s.x, -s.y, this.clock, size), r = rad(s.bearing), east = Math.sin(r) * air.speed + e, north = Math.cos(r) * air.speed + n
    if (!e && !n) return
    s.bearing = Math.atan2(east, north) * 180 / Math.PI; s.v = pxPerSecond(Math.hypot(east, north)) * s.pace
  }
  /** A streak carried on (or back) by the air where it is for so many seconds, on a world
   *  this many pixels wide. */
  private drift(s: Streak, seconds: number, world: number) {
    if (this.field.grid) {
      const at = new MercatorCoordinate(s.x, s.y).toLngLat(), air = airAt(this.field, [at.lng, at.lat])
      if (air) {
        const was = s.bearing, fast = s.v
        s.bearing = air.bearing + s.stray; s.v = pxPerSecond(air.speed) * s.pace
        this.swing(s, air, world, at.lat)
        // Just after a change it comes round over a few frames, rather than snap to it.
        if (this.clock - this.turned < TURN_S) {
          const turn = ((s.bearing - was) % 360 + 540) % 360 - 180
          s.bearing = was + turn * .22; s.v = fast + (s.v - fast) * .22
        }
      }
      // It has run into air too light to call: it goes no further than it must.
      else s.life = Math.min(s.life, Math.max(s.age, 0) + .5)
    }
    const r = rad(s.bearing), far = s.v * seconds / world
    s.x += Math.sin(r) * far; s.y -= Math.cos(r) * far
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
    const plumes = this.now()
    // The chosen one last, over its neighbours.
    for (const chosen of [false, true]) for (const [i, p] of plumes.entries()) if (p.chosen === chosen) this.drawPlume(ctx, v, p, i, dpr)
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
        ring.forEach(([lng, lat], i) => { const m = MercatorCoordinate.fromLngLat([lng, lat]), [x, y] = put(v, ...toScreen(v, m.x, m.y)); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y) })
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
      const above = toScreen(v, s.x, s.y), head = put(v, ...above), size = HEAD_PX * clamp(head[2], .5, 1.6)
      if (v.lean) {
        // Looked at a few times a second each, by turns: it takes a walk over the ground.
        if (this.clock >= s.looked) { const was = s.looked; s.looked = this.clock + .2 + Math.random() * .1; const on = behind(v, ...above) ? 1 : 0; s.hid = was ? s.hid + (on - s.hid) * .6 : on }
      } else s.hid = 0
      ctx.globalAlpha = .9 * clamp(s.age / .5, 0, 1) * clamp((s.life - s.age) / .8, 0, 1) * (1 - .92 * s.hid)
      this.drawTail(ctx, tail, [head, ...s.trail.flatMap((x, i) => i % 2 ? [] : [put(v, ...toScreen(v, x, s.trail[i + 1]))])], TRAIL + (s.since > 0 ? 1 : 0), size, dpr)
      ctx.beginPath(); ctx.arc(0, 0, size, 0, Math.PI * 2); ctx.fill()
    }
  }
  /** A tail along the points it came by, the latest first; `full` pieces are a whole one.
   *  Leaves the canvas at the head, turned the way it goes. */
  private drawTail(ctx: CanvasRenderingContext2D, tail: HTMLCanvasElement, at: [number, number, number][], full: number, wide: number, dpr: number) {
    const piece = tail.width / Math.max(full, at.length - 1)
    for (let k = at.length - 1; k > 0; k--) {
      const [x, y] = at[k - 1], dx = x - at[k][0], dy = y - at[k][1], long = Math.hypot(dx, dy)
      const cos = long ? dx / long * dpr : dpr, sin = long ? dy / long * dpr : 0
      ctx.setTransform(cos, sin, -sin, cos, x * dpr, y * dpr)
      // The least bit over the last piece, so that no seam shows.
      if (long > .1) ctx.drawImage(tail, tail.width - k * piece, 0, piece, tail.height, -long - .3, -wide, long + .3, wide * 2)
    }
    if (at.length < 2) ctx.setTransform(dpr, 0, 0, dpr, at[0][0] * dpr, at[0][1] * dpr)
  }

  /** Scent leaving a stand, along the line it follows over the ground. The one chosen
   *  fills the shape the server judged it by; the others are a slim wisp the same way, so
   *  a map of stands stays readable. */
  private drawPlume(ctx: CanvasRenderingContext2D, v: View, p: Plume, seed: number, dpr: number) {
    const m = MercatorCoordinate.fromLngLat(p.path[0]), above = toScreen(v, m.x, m.y), [px, py, near] = put(v, ...above)
    const length = p.range * m.meterInMercatorCoordinateUnits() * v.world * (p.chosen ? 1 : .9)
    if (!near || length < 14 || px < -length || py < -length || px > this.w + length || py > this.h + length) return
    const rgb = this.colors[p.status] ?? this.colors.me, half = rad(p.chosen ? p.half : Math.min(p.half * .6, 15))
    const place = along(p.path.map(at => { const w = MercatorCoordinate.fromLngLat(at); return toScreen(v, w.x, w.y) }))
    /** A puff `d` along the plume, `angle` off its middle. */
    const at = (d: number, angle: number, out = 0) => put(v, ...place(d * Math.cos(angle), d * Math.sin(angle) + out))
    // From behind a hill it only shines through, as its pin does.
    const seen = v.lean && behind(v, ...above) ? .3 : 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = seen
    const roll = this.rolled[p.id] ??= { at: 0, edge: 0, trips: 0 }, gone = (this.clock - roll.at) * pxPerSecond(p.speed)
    roll.at = this.clock; roll.edge += gone; roll.trips += gone * 1.25 / length
    const drift = roll.edge, wave = clamp(length / 5, 14, 46)
    // It fades with the distance from the stand: a line that turns back on itself is shorter.
    let far = 0
    for (let d = length / 8; d <= length + 1; d += length / 8) { const [x, y] = at(d, 0); far = Math.max(far, Math.hypot(x - px, y - py) || 0) }
    if (!far) return
    // Two bodies of air, the inner one brighter, their edges rolling outwards out of step.
    for (const [k, [reach, wide, alpha]] of ([[1, 1, .38], [.84, .66, .34]] as const).entries()) {
      const R = length * reach
      const fading = (c: string, a: number) => {
        const g = ctx.createRadialGradient(px, py, 0, px, py, far * reach)
        g.addColorStop(0, ink(c, a)); g.addColorStop(.55, ink(c, a * .8)); g.addColorStop(1, ink(c, 0))
        return g
      }
      const steps = clamp(Math.round(R / 7), 10, 110), phase = seed * 2.4 + k * 1.7
      const edge = (side: 1 | -1, i: number): [number, number] => {
        const d = R * i / steps, n = billow((d - drift * (1 - k * .2)) / wave * 2 + phase + side * 1.9)
        const [x, y] = at(d, side * half * wide * (.42 + .58 * n), side * Math.min(4, d * .3))
        return [x, y]
      }
      ctx.beginPath(); ctx.moveTo(px, py)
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
      const trip = roll.trips + k / puffs + seed * .37, u = trip % 1, d = u * length
      // The same puff takes another line each time it sets out again.
      const lane = half * ((Math.sin((Math.floor(trip) * 7.1 + k * 12.9 + seed * 3.3) * 43.7) * 1e4) % 1) * .72
      const long = Math.min(d, speed * .8, length * .3)
      ctx.globalAlpha = .95 * clamp(u / .12, 0, 1) * clamp((1 - u) / .45, 0, 1) * seen
      this.drawTail(ctx, tail, [0, 1, 2, 3].map(i => at(d - long * i / 3, lane)), 3, head, dpr)
      ctx.beginPath(); ctx.arc(0, 0, head, 0, Math.PI * 2); ctx.fill()
    }
  }
}
/** Places by how far along a line they are and how far to the right of it, in pixels. Past
 *  its end the line goes on as it was going. */
function along(line: [number, number][]) {
  const gone = [0], ways = line.slice(1).map(([x, y], i) => {
    const dx = x - line[i][0], dy = y - line[i][1], d = Math.hypot(dx, dy) || 1e-6
    gone.push(gone[i] + d)
    return [dx / d, dy / d]
  })
  // At a bend, the way between the two: a plume has no corners.
  const at = line.map((_, i) => { const a = ways[Math.max(0, i - 1)], b = ways[Math.min(ways.length - 1, i)], x = a[0] + b[0], y = a[1] + b[1], d = Math.hypot(x, y) || 1; return [x / d, y / d] })
  return (s: number, right: number): [number, number] => {
    let i = clamp(Math.floor(s / gone[gone.length - 1] * ways.length), 0, ways.length - 1)
    while (i > 0 && gone[i] > s) i--
    while (i < ways.length - 1 && gone[i + 1] < s) i++
    const u = clamp((s - gone[i]) / (gone[i + 1] - gone[i]), 0, 1), past = s - gone[i]
    const wx = at[i][0] * (1 - u) + at[i + 1][0] * u, wy = at[i][1] * (1 - u) + at[i + 1][1] * u
    return [line[i][0] + ways[i][0] * past - wy * right, line[i][1] + ways[i][1] * past + wx * right]
  }
}

/** `on`: whether the wind shows at all. `streaming`: whether the air over the whole map
 *  does too (not while something is being placed or drawn: it would pull the eye off the cross). */
export function useWindFlow(map: Map | null, ready: boolean, { on, streaming, field, plumes, reached }: { on: boolean; streaming: boolean; field: Field; plumes: Plume[]; reached: GeoJSON.Polygon[] }) {
  const still = useReducedMotion()
  const flow = useRef<WindFlow | null>(null)
  const live = on && (plumes.length > 0 || hasAir(field))
  useEffect(() => {
    if (!map || !ready || !live) return
    const f = flow.current = new WindFlow(map, still)
    return () => { f.destroy(); flow.current = null }
  }, [map, ready, live, still])
  useEffect(() => { flow.current?.set(field, plumes, reached, streaming) }, [map, ready, live, still, field, plumes, reached, streaming])
}
