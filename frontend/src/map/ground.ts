import type { Map } from 'maplibre-gl'
import { reachStrips, safeField, type Cell } from './safeGround'

/**
 * How ground is drawn: bedding as cover with a lit edge and a fine stipple, and the
 * scent-safe ground as two soft areas. Both are ordinary map layers, so they stay sharp
 * at every zoom and move with the map.
 */
type RGB = [number, number, number]
const PX = 2 // the patterns are drawn for a sharp screen

function rgb(color: string): RGB {
  const n = parseInt(color.replace('#', ''), 16)
  return Number.isFinite(n) && color.length === 7 ? [n >> 16 & 255, n >> 8 & 255, n & 255] : [255, 255, 255]
}
function pattern(size: number, draw: (ctx: CanvasRenderingContext2D) => void): ImageData | null {
  const c = document.createElement('canvas'); c.width = c.height = size * PX
  const ctx = c.getContext('2d')
  if (!ctx) return null
  ctx.scale(PX, PX); draw(ctx)
  return ctx.getImageData(0, 0, c.width, c.height)
}
/** The two textures: a stipple for cover, a hatch for ground scent reaches bedding from. */
export function addTextures(map: Map, sand: string, warn: string) {
  const stipple = pattern(12, ctx => {
    ctx.fillStyle = sand
    for (const [x, y] of [[3, 3], [9, 9]]) { ctx.beginPath(); ctx.arc(x, y, .85, 0, Math.PI * 2); ctx.fill() }
  })
  const hatch = pattern(10, ctx => {
    ctx.strokeStyle = warn; ctx.lineWidth = 1.1
    // One line and its neighbours' corners, so the tile meets itself on every side.
    for (const d of [-10, 0, 10]) { ctx.beginPath(); ctx.moveTo(d - 2, 12); ctx.lineTo(d + 12, -2); ctx.stroke() }
  })
  if (stipple) map.addImage('stipple', stipple, { pixelRatio: PX })
  if (hatch) map.addImage('hatch', hatch, { pixelRatio: PX })
}

const area = (ring: GeoJSON.Position[]) => ring.reduce((sum, p, i) => { const q = ring[(i + 1) % ring.length]; return sum + p[0] * q[1] - q[0] * p[1] }, 0)
/** Drawn clockwise, whichever way round it was drawn by hand: the lit edge is a line
 *  shifted to its right, and the right must be the inside. */
export const clockwise = (p: GeoJSON.Polygon): GeoJSON.Polygon => ({ type: 'Polygon', coordinates: p.coordinates.map((r, i) => (area(r) > 0) === (i === 0) ? [...r].reverse() : r) })

const smooth = (lo: number, hi: number, v: number) => { const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo))); return t * t * (3 - 2 * t) }
const TINT = 'exposure-tint'
/** Paint the safe ground, or take it off with no squares. Returns the strips to hatch. */
export function paintSafeGround(map: Map, cells: Cell[], safe: string, reached: string, before: string): GeoJSON.Feature[] {
  if (map.getLayer(TINT)) map.removeLayer(TINT)
  if (map.getSource(TINT)) map.removeSource(TINT)
  const f = cells.length ? safeField(cells) : null, canvas = document.createElement('canvas')
  if (!f) return []
  canvas.width = f.width; canvas.height = f.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return []
  const img = ctx.createImageData(f.width, f.height), a = rgb(safe), b = rgb(reached)
  for (let i = 0; i < f.cover.length; i++) {
    const k = smooth(.35, .65, f.reach[i]), edge = Math.exp(-(((f.reach[i] - .5) / .16) ** 2))
    for (let c = 0; c < 3; c++) img.data[i * 4 + c] = a[c] + (b[c] - a[c]) * k
    // A little fuller where the two meet, so the border shows without a line being drawn.
    img.data[i * 4 + 3] = 255 * smooth(.2, .75, f.cover[i]) * (.27 + .05 * k + .12 * edge)
  }
  ctx.putImageData(img, 0, 0)
  map.addSource(TINT, { type: 'canvas', canvas, animate: false, coordinates: [[f.west, f.north], [f.east, f.north], [f.east, f.south], [f.west, f.south]] } as unknown as Parameters<Map['addSource']>[1])
  map.addLayer({ id: TINT, type: 'raster', source: TINT, paint: { 'raster-opacity': 1, 'raster-fade-duration': 0 } }, before)
  return reachStrips(f)
}

/** Where an area's name goes: the point inside it furthest from its edges. */
export function heartOf(p: GeoJSON.Polygon): [number, number] | null {
  const ring = p.coordinates[0]
  if (!ring || ring.length < 4) return null
  const xs = ring.map(q => q[0]), ys = ring.map(q => q[1]), k = Math.cos(ys[0] * Math.PI / 180)
  const [w, e, s, n] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], N = 24
  let best: [number, number] | null = null, far = 0
  for (let i = 1; i < N; i++) for (let j = 1; j < N; j++) {
    const x = w + (e - w) * i / N, y = s + (n - s) * j / N
    let inside = false, near = Infinity
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
      const [x1, y1] = ring[a], [x2, y2] = ring[b]
      if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside
      const dx = (x2 - x1) * k, dy = y2 - y1, t = Math.min(1, Math.max(0, (((x - x1) * k) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)))
      near = Math.min(near, Math.hypot((x - x1) * k - t * dx, y - y1 - t * dy))
    }
    if (inside && near > far) { far = near; best = [x, y] }
  }
  return best
}
