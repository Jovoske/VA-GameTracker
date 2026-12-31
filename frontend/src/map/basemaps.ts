import type { Map, RequestParameters, StyleSpecification } from 'maplibre-gl'
import { getToken } from '../api'
import { type Key, t } from '../i18n'
import type { Layers } from './layers'

/**
 * The pictures under the map, and the choices a hunter makes about them.
 *
 * Spain publishes better ground than any world imagery: IGN's PNOA orthophotos are
 * sharper over the estate than Esri's, the MTN topo shows tracks, streams and contour
 * lines, and Catastro draws every property line. All three are free public tile
 * services. The LiDAR map is the bare ground as a laser measured it, without the trees:
 * the estate's is drawn by our own server from the IGN's 2 m heights (backend
 * app/relief.py), and past that lies the IGN's own grey picture of the whole country. Esri
 * stays as "Aerial (world)" because it is also what the map falls back to when the Spanish
 * servers don't answer.
 *
 * Every base lives in the one style from the start and a choice only flips layer
 * visibility. Nothing here ever calls setStyle: that is what used to wipe the bedding
 * and wind layers (B-01). A hidden raster layer requests no tiles.
 */
export type BaseId = 'aerial' | 'topo' | 'lidar' | 'world'
export const BASES: { id: BaseId; label: Key; source: string }[] = [
  { id: 'aerial', label: 'base.aerial', source: 'base-aerial' },
  { id: 'topo', label: 'base.topo', source: 'base-topo' },
  { id: 'lidar', label: 'base.lidar', source: 'base-lidar' },
  { id: 'world', label: 'base.world', source: 'base-world' },
]
export const baseSource = (id: BaseId) => BASES.find(b => b.id === id)!.source
export const baseLabel = (id: BaseId) => t(BASES.find(b => b.id === id)!.label)
export const BASE_SOURCES = BASES.map(b => b.source)
export const CATASTRO = 'catastro'
// Catastro only draws parcels from about this zoom; further out it sends blank tiles.
export const CATASTRO_MINZOOM = 15
// Camera photos show from this zoom in; further out each camera is its plain mark.
export const CALLOUT_ZOOM = 13

const WMTS = (service: string, layer: string, format: string, host = 'https://www.ign.es/wmts/') =>
  `${host}${service}?service=WMTS&request=GetTile&version=1.0.0&layer=${layer}&style=default&tilematrixset=GoogleMapsCompatible&tilematrix={z}&tilerow={y}&tilecol={x}&format=${format}`

// The picture each base asks for, {z}/{x}/{y} filled in by MapLibre, or by
// offline.ts for the copy a phone keeps (the saved key must be the same URL).
export const TILES: Record<BaseId, string> = {
  aerial: WMTS('pnoa-ma', 'OI.OrthoimageCoverage', 'image/jpeg'),
  topo: WMTS('mapa-raster', 'MTN', 'image/jpeg'),
  lidar: WMTS('lidar', 'EL.GridCoverageDSM', 'image/png', 'https://wmts-mapa-lidar.idee.es/'),
  world: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
}
// maxzoom is the deepest level each service really has. Past it MapLibre stretches
// the last tiles instead of asking for ones that don't exist (B-24).
export const MAX_ZOOM: Record<BaseId, number> = { aerial: 19, topo: 17, lidar: 17, world: 19 }

export function mapStyle(prefs: Pick<MapPrefs, 'base' | 'catastro'>): StyleSpecification {
  const visible = (on: boolean) => ({ visibility: on ? 'visible' as const : 'none' as const })
  return {
    version: 8,
    sources: {
      'base-aerial': { type: 'raster', tiles: [TILES.aerial], tileSize: 256, maxzoom: MAX_ZOOM.aerial, attribution: '© IGN-PNOA' },
      'base-topo': { type: 'raster', tiles: [TILES.topo], tileSize: 256, maxzoom: MAX_ZOOM.topo, attribution: '© IGN' },
      'base-lidar': { type: 'raster', tiles: [TILES.lidar], tileSize: 256, maxzoom: MAX_ZOOM.lidar, attribution: '© IGN PNOA-LiDAR' },
      'base-world': { type: 'raster', tiles: [TILES.world], tileSize: 256, maxzoom: MAX_ZOOM.world, attribution: 'Imagery © Esri' },
      [CATASTRO]: { type: 'raster', tiles: ['https://ovc.catastro.meh.es/Cartografia/WMS/ServidorWMS.aspx?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=Catastro&STYLES=&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE'], tileSize: 256, minzoom: CATASTRO_MINZOOM, maxzoom: 20, attribution: '© Dirección General del Catastro' },
    },
    layers: [
      // Dimmed and desaturated: this is read at dusk, next to a dark UI.
      { id: 'base-aerial', type: 'raster', source: 'base-aerial', layout: visible(prefs.base === 'aerial'), paint: { 'raster-saturation': -.3, 'raster-brightness-max': .85 } },
      { id: 'base-topo', type: 'raster', source: 'base-topo', layout: visible(prefs.base === 'topo'), paint: { 'raster-saturation': -.15, 'raster-brightness-max': .78 } },
      // Paler and flatter than the estate's own, which lies on it.
      { id: 'base-lidar', type: 'raster', source: 'base-lidar', layout: visible(prefs.base === 'lidar'), paint: { 'raster-contrast': -.25, 'raster-brightness-max': .4 } },
      { id: 'base-world', type: 'raster', source: 'base-world', layout: visible(prefs.base === 'world'), paint: { 'raster-saturation': -.35, 'raster-brightness-max': .85 } },
      { id: CATASTRO, type: 'raster', source: CATASTRO, layout: visible(prefs.catastro), paint: { 'raster-opacity': .7 } },
    ],
  }
}

export function showBase(map: Map, id: BaseId) {
  for (const b of BASES) if (map.getLayer(b.source)) map.setLayoutProperty(b.source, 'visibility', b.id === id ? 'visible' : 'none')
  for (const l of RELIEFS) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', id === 'lidar' ? 'visible' : 'none')
}

// ── the estate's LiDAR map ──

type Drawn = { box: { south: number; west: number; north: number; east: number }; min_zoom: number; max_zoom: number }
/** The one our server has drawn (GET /map/tonight), or null until it has. `far` is the land
 *  for some 20 km round it (the estate in it), drawn for these zooms only: closer in it is
 *  stretched, and goes soft, under the estate's own. */
export type Relief = Drawn & { version: string; far?: Drawn
  /** The land's heights, for the map in 3D (useTilt). */
  ground?: Drawn }
export const RELIEF = 'relief', RELIEF_FAR = 'relief-far'
/** The layers the LiDAR map is made of, the lower first. */
export const RELIEFS = [RELIEF_FAR, RELIEF]
const RELIEF_PATH = '/api/map/relief/'
export const reliefUrl = (r: Relief) => `${RELIEF_PATH}{z}/{x}/{y}?v=${r.version}`
export const groundUrl = (r: Relief) => `${RELIEF_PATH}ground/{z}/{x}/{y}?v=${r.version}`

/** Our server's pictures come with the sign-in; everybody else's without. */
export const tileRequest = (url: string): RequestParameters => {
  const token = getToken()
  return token && url.startsWith(location.origin + RELIEF_PATH) ? { url, headers: { Authorization: `Bearer ${token}` } } : { url }
}

/** Put the estate's LiDAR map on the map, over the country's: the newest drawing, once. */
export function addRelief(map: Map, relief: Relief | null | undefined, shown: boolean) {
  const tiles = relief && location.origin + reliefUrl(relief)
  const had = map.getSource(RELIEF) as { tiles?: string[] } | undefined
  if (!relief || !tiles || had?.tiles?.[0] === tiles) return
  for (const l of RELIEFS) if (map.getLayer(l)) { map.removeLayer(l); map.removeSource(l) }
  const put = (id: string, { box: { south, west, north, east }, min_zoom, max_zoom }: Drawn) => {
    // 512 pixels to a square of 256: as sharp as the phone's screen.
    map.addSource(id, { type: 'raster', tiles: [tiles], tileSize: 256, minzoom: min_zoom, maxzoom: max_zoom, bounds: [west, south, east, north] })
    map.addLayer({ id, type: 'raster', source: id, layout: { visibility: shown ? 'visible' : 'none' }, paint: { 'raster-brightness-max': .9 } }, 'base-world')
  }
  const { far } = relief
  if (far) put(RELIEF_FAR, far)
  // Further out than this the land round it has the estate in it already.
  put(RELIEF, far ? { ...relief, min_zoom: far.max_zoom + 1 } : relief)
}

/** Whether our own LiDAR map is on this map, in the middle of what it shows. */
export function onRelief(map: Map): boolean {
  const b = (map.getSource(RELIEFS.find(l => map.getSource(l)) ?? RELIEF) as { bounds?: [number, number, number, number] } | undefined)?.bounds
  const { lng, lat } = map.getCenter()
  return !!b && lng > b[0] && lng < b[2] && lat > b[1] && lat < b[3]
}

/**
 * Ask again for the base tiles that failed, keeping the ones that loaded.
 *
 * map.refreshTiles() is the obvious call, but in MapLibre 5.24 it marks a failed
 * raster tile "expired", which counts as having data, so the next frame tries to draw
 * a texture that was never made and throws. Hiding the layer for one frame drops the
 * failed tiles instead; showing it again asks for fresh ones and takes the loaded ones
 * straight back from the tile cache. Nothing else on the map is touched.
 */
export function retryBase(map: Map, id: BaseId, stillShown: () => boolean) {
  const layer = baseSource(id)
  if (!map.getLayer(layer)) return
  const layers = [layer, ...(id === 'lidar' ? RELIEFS.filter(l => map.getLayer(l)) : [])]
  for (const l of layers) map.setLayoutProperty(l, 'visibility', 'none')
  map.once('render', () => { if (stillShown()) for (const l of layers) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', 'visible') })
}
export function showCatastro(map: Map, on: boolean) {
  if (map.getLayer(CATASTRO)) map.setLayoutProperty(CATASTRO, 'visibility', on ? 'visible' : 'none')
}

// ── remembered on this phone ──
// Per-viewer conveniences only. Storage can be missing or throw (private mode,
// blocked site data), and the map must still open with sensible defaults.
export type MapPrefs = { base: BaseId; catastro: boolean; bigPins: boolean; layers: Layers }
const DEFAULT_LAYERS: Layers = { bedding: true, wind: true, exposure: false, routes: false, photos: true }
const KEY = { base: 'gs_map_base', catastro: 'gs_map_catastro', bigPins: 'gs_map_big_pins', layers: 'gs_map_layers' }

function read(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function write(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* a convenience, never a requirement */ }
}
export function readPrefs(): MapPrefs {
  const base = read(KEY.base)
  let layers = DEFAULT_LAYERS
  try {
    const saved = JSON.parse(read(KEY.layers) ?? 'null')
    if (saved && typeof saved === 'object') layers = { ...DEFAULT_LAYERS, ...Object.fromEntries(Object.entries(saved).filter(([k, v]) => k in DEFAULT_LAYERS && typeof v === 'boolean')) }
  } catch { /* keep the defaults */ }
  return {
    base: BASES.some(b => b.id === base) ? base as BaseId : 'aerial',
    catastro: read(KEY.catastro) === '1',
    bigPins: read(KEY.bigPins) === '1',
    layers,
  }
}
export function writePrefs(prefs: MapPrefs) {
  write(KEY.base, prefs.base)
  write(KEY.catastro, prefs.catastro ? '1' : '0')
  write(KEY.bigPins, prefs.bigPins ? '1' : '0')
  write(KEY.layers, JSON.stringify(prefs.layers))
}
