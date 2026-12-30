import type { Map, GeoJSONSource, ExpressionSpecification, PaddingOptions } from 'maplibre-gl'
import { distanceM, validLngLat, windGeometry, windToken, type Camera, type LikelyPath, type LngLat, type MapData } from './geometry'
import { addTextures, clockwise, paintSafeGround } from './ground'
import type { Box } from './offline'
export type Layers = { bedding: boolean; wind: boolean; exposure: boolean; routes: boolean; photos: boolean }
export const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

/**
 * GL paint can't read CSS variables, so the map asks the theme for its colours once,
 * when the layers are added. One palette for the whole app: change theme.css and the
 * map follows. The fallbacks are the same tokens, for a page that loaded no theme.
 */
export function token(name: string, fallback: string): string {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback } catch { return fallback }
}

export function setSource(map: Map, id: string, features: GeoJSON.Feature[]) { (map.getSource(id) as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features }) }
export function addLayers(map: Map) {
  const c = {
    bg: token('--bg', '#0F110F'), text: token('--text', '#ECEEE8'), sand: token('--sand', '#D8B878'),
    teal: token('--accent', '#A5C882'), camera: token('--camera', '#A9C2C8'),
    clean: token(windToken('clean'), '#6FCB7F'), carries: token(windToken('scent_carries'), '#E3A008'), quiet: token(windToken(''), '#8A9A92'),
  }
  const wind: ExpressionSpecification = ['match', ['get', 'status'], 'clean', c.clean, 'scent_carries', c.carries, c.quiet]
  for (const id of ['bedding', 'cones', 'exposure', 'routes', 'activity', 'replay-links', 'me', 'measure', 'draft', 'estate-box']) map.addSource(id, { type: 'geojson', data: empty })
  // The estate's box, while the Map sheet (where it is set and saved) is open.
  map.addLayer({ id: 'estate-box', type: 'line', source: 'estate-box', paint: { 'line-color': c.text, 'line-width': 1.5, 'line-opacity': .55, 'line-dasharray': [4, 3] } })
  addTextures(map, c.sand, c.carries)
  // Scent-safe ground: a soft tint (paintSafeGround puts it under this), and a hatch where
  // scent reaches bedding.
  map.addLayer({ id: 'exposure', type: 'fill', source: 'exposure', paint: { 'fill-pattern': 'hatch', 'fill-opacity': .5, 'fill-antialias': false } })
  // Bedding: a lit edge fading inwards over a fine stipple, brighter while it is open.
  const open: ExpressionSpecification = ['boolean', ['get', 'open'], false]
  const inwards = (width: number, blur: number, opacity: number, lit: number) => ({ 'line-color': c.sand, 'line-width': width, 'line-offset': width / 2, 'line-blur': blur, 'line-opacity': ['case', open, lit, opacity] as ExpressionSpecification })
  map.addLayer({ id: 'bedding-fill', type: 'fill', source: 'bedding', paint: { 'fill-color': c.sand, 'fill-opacity': ['case', open, .2, .12] } })
  map.addLayer({ id: 'bedding-stipple', type: 'fill', source: 'bedding', paint: { 'fill-pattern': 'stipple', 'fill-opacity': .5, 'fill-antialias': false } })
  map.addLayer({ id: 'bedding-glow', type: 'line', source: 'bedding', layout: { 'line-join': 'round' }, paint: inwards(18, 16, .5, .75) })
  map.addLayer({ id: 'bedding-rim', type: 'line', source: 'bedding', layout: { 'line-join': 'round' }, paint: inwards(6, 5, .5, .8) })
  map.addLayer({ id: 'bedding-casing', type: 'line', source: 'bedding', layout: { 'line-join': 'round' }, paint: { 'line-color': c.bg, 'line-width': 4.5, 'line-blur': 1.5, 'line-opacity': .55 } })
  map.addLayer({ id: 'bedding-line', type: 'line', source: 'bedding', layout: { 'line-join': 'round' }, paint: { 'line-color': ['case', open, c.text, c.sand], 'line-width': ['case', open, 2.25, 1.75] } })
  // The chosen stand's cone, just its edge: the scent itself moves inside it (useWindFlow).
  map.addLayer({ id: 'cones-line', type: 'line', source: 'cones', paint: { 'line-color': wind, 'line-width': 1, 'line-opacity': .5 } })
  // Likely paths: dashed (a guess), a little wider for a path seen on more nights.
  map.addLayer({ id: 'routes-line', type: 'line', source: 'routes', layout: { 'line-cap': 'round' }, paint: {
    'line-color': c.camera, 'line-width': ['interpolate', ['linear'], ['get', 'nights'], 2, 1.5, 8, 4], 'line-dasharray': [2, 2], 'line-opacity': .8,
  } })
  // Activity: one colour, area for visits a night (activity.ts). A camera that was
  // watching and saw nothing is a small empty ring: a real zero, not a missing one.
  // One whose photos are still being checked is a fainter, wider ring: not yet known.
  map.addLayer({ id: 'activity-circles', type: 'circle', source: 'activity', filter: ['==', ['get', 'mark'], 'visits'], paint: {
    'circle-radius': ['get', 'r'], 'circle-color': c.teal, 'circle-opacity': .35,
    'circle-stroke-color': ['case', ['get', 'picked'], c.text, c.teal], 'circle-stroke-width': ['case', ['get', 'picked'], 3, 2],
  } })
  map.addLayer({ id: 'activity-quiet', type: 'circle', source: 'activity', filter: ['==', ['get', 'mark'], 'quiet'], paint: {
    'circle-radius': ['get', 'r'], 'circle-opacity': 0,
    'circle-stroke-color': ['case', ['get', 'picked'], c.text, c.quiet], 'circle-stroke-width': 2,
  } })
  map.addLayer({ id: 'activity-checking', type: 'circle', source: 'activity', filter: ['==', ['get', 'mark'], 'checking'], paint: {
    'circle-radius': ['get', 'r'], 'circle-opacity': 0,
    'circle-stroke-color': c.text, 'circle-stroke-opacity': ['case', ['get', 'picked'], .9, .4], 'circle-stroke-width': 1.5,
  } })
  // Replay: where the same species likely went next. Faint and dashed: a guess.
  map.addLayer({ id: 'replay-links-halo', type: 'line', source: 'replay-links', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': c.bg, 'line-width': 5, 'line-opacity': ['*', .45, ['get', 'o']] } })
  map.addLayer({ id: 'replay-links', type: 'line', source: 'replay-links', filter: ['==', ['get', 'part'], 'shaft'], layout: { 'line-cap': 'butt' }, paint: { 'line-color': c.text, 'line-width': 2, 'line-dasharray': [2, 2], 'line-opacity': ['get', 'o'] } })
  map.addLayer({ id: 'replay-heads', type: 'line', source: 'replay-links', filter: ['==', ['get', 'part'], 'head'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': c.text, 'line-width': 2, 'line-opacity': ['get', 'o'] } })
  // Your own position: how sure the phone is, as a faint teal disc. The dot itself is a marker.
  map.addLayer({ id: 'me-accuracy', type: 'fill', source: 'me', paint: { 'fill-color': c.teal, 'fill-opacity': .08 } })
  map.addLayer({ id: 'me-accuracy-line', type: 'line', source: 'me', paint: { 'line-color': c.teal, 'line-width': 1, 'line-opacity': .45 } })
  map.addLayer({ id: 'measure-halo', type: 'line', source: 'measure', filter: ['==', '$type', 'LineString'], layout: { 'line-cap': 'round' }, paint: { 'line-color': c.bg, 'line-width': 5, 'line-opacity': .7 } })
  map.addLayer({ id: 'measure-line', type: 'line', source: 'measure', filter: ['==', '$type', 'LineString'], layout: { 'line-cap': 'round' }, paint: { 'line-color': c.text, 'line-width': 2, 'line-dasharray': [2, 1.5] } })
  map.addLayer({ id: 'measure-points', type: 'circle', source: 'measure', filter: ['==', '$type', 'Point'], paint: { 'circle-color': c.text, 'circle-radius': 5, 'circle-stroke-color': c.bg, 'circle-stroke-width': 2 } })
  map.addLayer({ id: 'draft-fill', type: 'fill', source: 'draft', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': c.sand, 'fill-opacity': .14 } })
  map.addLayer({ id: 'draft-halo', type: 'line', source: 'draft', filter: ['==', '$type', 'LineString'], paint: { 'line-color': c.bg, 'line-width': 5, 'line-opacity': .6 } })
  map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['all', ['==', '$type', 'LineString'], ['!has', 'preview']], paint: { 'line-color': c.sand, 'line-width': 2.5 } })
  map.addLayer({ id: 'draft-preview', type: 'line', source: 'draft', filter: ['all', ['==', '$type', 'LineString'], ['has', 'preview']], paint: { 'line-color': c.text, 'line-width': 1.5, 'line-dasharray': [2, 2] } })
  map.addLayer({ id: 'draft-points', type: 'circle', source: 'draft', filter: ['==', '$type', 'Point'], paint: { 'circle-color': c.sand, 'circle-radius': 5, 'circle-stroke-color': c.bg, 'circle-stroke-width': 2 } })
}
const NO_CELLS: MapData['safe_ground']['cells'] = []
const painted = new WeakMap<Map, MapData['safe_ground']['cells']>()
export function renderLayers(map: Map, data: MapData, layers: Layers, selectedStand?: string, openZone?: string) {
  // Only bedding is drawn as bedding. Other zone kinds can come in through the API (B-22).
  setSource(map, 'bedding', layers.bedding ? data.zones.filter(z => z.kind === 'bedding').map(z => ({ type: 'Feature', properties: { id: z.id, open: z.id === openZone }, geometry: clockwise(z.polygon) })) : [])
  const stand = layers.wind && selectedStand ? data.stands.find(s => s.id === selectedStand && validLngLat(s.lon, s.lat)) : undefined
  const cone = stand && windGeometry(stand, data.scent_range_m)
  setSource(map, 'cones', stand && cone ? [{ type: 'Feature', properties: { status: stand.wind.status }, geometry: cone }] : [])
  // Painted only when it changes: tapping a pin comes through here too.
  const cells = layers.exposure ? data.safe_ground.cells : NO_CELLS
  if (painted.get(map) !== cells) {
    painted.set(map, cells)
    setSource(map, 'exposure', paintSafeGround(map, cells, token(windToken('clean'), '#A5C882'), token(windToken('scent_carries'), '#E2B45C'), 'exposure'))
  }
}
/** The likely paths (GET /map/paths), one line per pair of cameras. */
export function renderPaths(map: Map, paths: LikelyPath[]) {
  setSource(map, 'routes', paths.filter(p => validLngLat(p.from.lon, p.from.lat) && validLngLat(p.to.lon, p.to.lat))
    .map(p => ({ type: 'Feature', properties: { nights: p.nights }, geometry: { type: 'LineString', coordinates: [[p.from.lon, p.from.lat], [p.to.lon, p.to.lat]] } })))
}
export function renderBox(map: Map, box: Box | null) {
  setSource(map, 'estate-box', box ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [
    [box.west, box.south], [box.east, box.south], [box.east, box.north], [box.west, box.north], [box.west, box.south]] } }] : [])
}
export const ESTATE_CENTER: LngLat = [-1.3608, 39.0947]
/** A camera further than this from every stand, bedding corner and the estate's centre
 *  isn't on the estate, whatever its position says (backend estate_area.CAMERA_REACH_M). */
const CAMERA_REACH_M = 8_000
/** The stands and bedding corners: put on the map by hand. */
const handPlaced = (data: MapData): LngLat[] => [
  ...data.stands.flatMap(s => validLngLat(s.lon, s.lat) ? [[s.lon!, s.lat!] as LngLat] : []),
  ...data.zones.flatMap(z => z.polygon.coordinates[0].filter(p => validLngLat(p[0], p[1])).map(p => [p[0], p[1]] as LngLat)),
]
/** Cameras whose position can't be right (a cell tower's fix, or one that reported from
 *  somebody's home), with how far off they are. One of them used to open the map on half
 *  of Europe. */
export function farCameras(data: MapData, cameras: Camera[]): { camera: Camera; km: number }[] {
  const refs = [...handPlaced(data), ESTATE_CENTER]
  return cameras.flatMap(camera => {
    if (!validLngLat(camera.lon, camera.lat)) return []
    const near = Math.min(...refs.map(r => distanceM([camera.lon!, camera.lat!], r)))
    return near > CAMERA_REACH_M ? [{ camera, km: Math.round(near / 1000) }] : []
  })
}
/** The cameras that have a place on the estate; all the placed ones when none has. */
export function camerasInView(data: MapData, cameras: Camera[]): Camera[] {
  const placed = cameras.filter(c => validLngLat(c.lon, c.lat))
  const far = new Set(farCameras(data, placed).map(f => f.camera.id))
  const near = placed.filter(c => !far.has(c.id))
  return near.length || handPlaced(data).length ? near : placed
}
/** Round every camera on the estate, stand and bedding corner, or null with nothing placed. */
export function estateBounds(data: MapData, cameras: Camera[]): [[number, number], [number, number]] | null {
  // A bad coordinate from the API must not throw here: fitBounds on lat 1000 blanks the page (B-08).
  const points: LngLat[] = [...camerasInView(data, cameras).map(c => [c.lon!, c.lat!] as LngLat), ...handPlaced(data)]
  if (!points.length) return null
  return [[Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1]))], [Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))]]
}
/** `padding` keeps the estate out from under an open sheet (a number is the same on every side). */
export function fitEstate(map: Map, data: MapData, cameras: Camera[], duration = 0, padding: number | PaddingOptions = 72) {
  const bounds = estateBounds(data, cameras)
  if (bounds) map.fitBounds(bounds, { padding: roomFor(map, padding), maxZoom: 16, duration })
}
/**
 * Padding the map has room for. A map squeezed to a sliver (a phone on its side with
 * the replay bar open) can't take 72 px on every side: fitBounds would ask for a
 * camera at NaN and take the page down. Opposite sides shrink together, so what the
 * padding keeps clear (an open sheet) stays the larger share.
 */
export function roomFor(map: Map, padding: number | PaddingOptions): PaddingOptions {
  const p = typeof padding === 'number' ? { top: padding, bottom: padding, left: padding, right: padding } : { top: 0, bottom: 0, left: 0, right: 0, ...padding }
  const { clientWidth: w, clientHeight: h } = map.getCanvas()
  const fit = (a: number, b: number, span: number): [number, number] => { const k = Math.min(1, Math.max(0, span - 40) / Math.max(1, a + b)); return [a * k, b * k] }
  const [top, bottom] = fit(p.top, p.bottom, h), [left, right] = fit(p.left, p.right, w)
  return { top, bottom, left, right }
}
