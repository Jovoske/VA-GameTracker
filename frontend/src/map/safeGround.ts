/**
 * Scent-safe ground as a field instead of a grid of dots.
 *
 * The server judges squares of ground (forecasting/bedding.py safe_ground): from here
 * scent reaches the bedding, or it doesn't. Drawn as dots that is a sieve over the map.
 * Here each square's answer is spread softly into its neighbours, so the ground reads as
 * two areas, and the border between them stays as soft as the forecast behind it: never a
 * crisp line, which would promise more than one weather point and a hand-drawn outline know.
 */
export type Cell = { lat: number; lon: number; safe: boolean }
export type SafeField = {
  width: number; height: number
  /** How much ground was judged here, 0 to 1, and how much of it scent reaches bedding from. Row 0 is the north. */
  cover: Float32Array; reach: Float32Array
  west: number; south: number; east: number; north: number
}

const SPREAD = .6 // squares
const REACH = 2

/** The step between neighbours in a sorted list of rounded positions. */
function spacing(values: number[]): number {
  let step = Infinity
  for (let i = 1; i < values.length; i++) { const d = values[i] - values[i - 1]; if (d > 1e-5 && d < step) step = d }
  return step
}
const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b)

/** `detail`: pixels to a square. Null when there are too few squares to make an area. */
export function safeField(cells: Cell[], detail = 10): SafeField | null {
  const ok = cells.filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lon))
  const lats = sorted(ok.map(c => c.lat)), lons = sorted(ok.map(c => c.lon)), dLat = spacing(lats), dLon = spacing(lons)
  if (!Number.isFinite(dLat) || !Number.isFinite(dLon)) return null
  const south = lats[0], west = lons[0]
  const rows = Math.round((lats[lats.length - 1] - south) / dLat) + 1, cols = Math.round((lons[lons.length - 1] - west) / dLon) + 1
  if (rows * cols > 40_000) return null
  // Row 0 at the north, as a picture has it.
  const known = new Float32Array(rows * cols), hit = new Float32Array(rows * cols)
  for (const c of ok) {
    const i = (rows - 1 - Math.round((c.lat - south) / dLat)) * cols + Math.round((c.lon - west) / dLon)
    known[i] = 1; hit[i] = c.safe ? 0 : 1
  }
  // A square of margin all round, for the soft edge to fade in.
  const width = (cols + 1) * detail, height = (rows + 1) * detail
  /** For each pixel along one side: the squares it draws on, and how much of each. */
  const taps = (pixels: number, squares: number) => Array.from({ length: pixels }, (_, p) => {
    const at = (p + .5) / detail - 1, near: [number, number][] = []
    let all = 0
    for (let s = Math.round(at) - REACH; s <= Math.round(at) + REACH; s++) {
      const g = Math.exp(-((s - at) ** 2) / (2 * SPREAD * SPREAD)); all += g
      if (s >= 0 && s < squares) near.push([s, g])
    }
    return near.map(([s, g]) => [s, g / all] as [number, number])
  })
  const spread = (from: Float32Array) => {
    const across = new Float32Array(rows * width), out = new Float32Array(width * height), tx = taps(width, cols), ty = taps(height, rows)
    for (let y = 0; y < rows; y++) for (let x = 0; x < width; x++) { let v = 0; for (const [s, g] of tx[x]) v += from[y * cols + s] * g; across[y * width + x] = v }
    for (let y = 0; y < height; y++) for (const [s, g] of ty[y]) for (let x = 0; x < width; x++) out[y * width + x] += across[s * width + x] * g
    return out
  }
  const cover = spread(known), reach = spread(hit)
  for (let i = 0; i < reach.length; i++) reach[i] = cover[i] > .001 ? reach[i] / cover[i] : 0
  return { width, height, cover, reach, west: west - dLon, east: west + cols * dLon, south: south - dLat, north: south + rows * dLat }
}

/** Where scent reaches the bedding, as strips to hatch: the second way to tell the two
 *  areas apart, for eyes that see green and amber alike. */
export function reachStrips(f: SafeField, step = 3): GeoJSON.Feature[] {
  const strips: GeoJSON.Feature[] = [], lon = (x: number) => f.west + (f.east - f.west) * x / f.width, lat = (y: number) => f.north - (f.north - f.south) * y / f.height
  for (let y = 0; y < f.height; y += step) {
    const row = Math.min(f.height - 1, y + (step >> 1)) * f.width
    let start = -1
    for (let x = 0; x <= f.width; x++) {
      const on = x < f.width && f.reach[row + x] > .5 && f.cover[row + x] > .45
      if (on && start < 0) start = x
      if (!on && start >= 0) {
        const [w, e, n, s] = [lon(start), lon(x), lat(y), lat(Math.min(f.height, y + step))]
        strips.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } })
        start = -1
      }
    }
  }
  return strips
}
