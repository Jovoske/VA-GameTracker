import maplibregl, { type Map } from 'maplibre-gl'
import { useEffect, useRef } from 'react'
import type { Zone } from './geometry'
import { heartOf } from './ground'
import { BEDDING_MARK } from './pins'

type Tag = { zone: Zone; marker: maplibregl.Marker; west: number; east: number; south: number; north: number }

/**
 * Each bedding area's name, lying in it. It shows once the area is big enough on the
 * screen to hold it, and always for the area that is open or that the chosen stand's
 * scent reaches. Taps go through it to the area itself.
 */
export function useBedding(map: Map | null, ready: boolean, zones: Zone[], chosen: string | undefined, reached: Set<string>) {
  const tags = useRef<Tag[]>([])
  useEffect(() => {
    if (!map || !ready) return
    tags.current = zones.flatMap(zone => {
      const at = heartOf(zone.polygon)
      if (!at || !at.every(Number.isFinite)) return []
      const el = document.createElement('div'), body = document.createElement('span'), name = document.createElement('b')
      el.className = 'zone-tag'; el.dataset.id = zone.id; el.setAttribute('aria-hidden', 'true')
      body.innerHTML = BEDDING_MARK; name.textContent = zone.name; body.append(name); el.append(body)
      const ring = zone.polygon.coordinates[0], xs = ring.map(p => p[0]), ys = ring.map(p => p[1])
      return [{ zone, marker: new maplibregl.Marker({ element: el }).setLngLat(at).addTo(map), west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) }]
    })
    const fit = () => {
      for (const t of tags.current) {
        const el = t.marker.getElement(), a = map.project([t.west, t.south]), b = map.project([t.east, t.north])
        el.classList.toggle('has-room', Math.hypot(a.x - b.x, a.y - b.y) > el.offsetWidth * 1.15 && Math.min(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) > 30)
      }
    }
    fit()
    map.on('zoom', fit)
    return () => { map.off('zoom', fit); tags.current.forEach(t => t.marker.remove()); tags.current = [] }
  }, [map, ready, zones])
  useEffect(() => {
    for (const { zone, marker } of tags.current) {
      marker.getElement().classList.toggle('is-chosen', zone.id === chosen)
      marker.getElement().classList.toggle('is-reached', reached.has(zone.id))
    }
  }, [map, ready, zones, chosen, reached])
}
