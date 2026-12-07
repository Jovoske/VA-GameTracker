/**
 * The map page's code, fetched once.
 *
 * It is split out of the first load (App.tsx says why), so opening the map used to
 * start the download only once the tap had landed and the page was already on its
 * way. Asked for as soon as a finger touches the Map tab, the download gets the
 * whole tap as a head start. Not fetched on idle: the chunk is a megabyte of map
 * engine that runs as it arrives, a stall in the middle of whatever the hunter is
 * scrolling, for a page they may not open tonight.
 */
let chunk: Promise<typeof import('./pages/Map')> | null = null

export function loadMap(): Promise<typeof import('./pages/Map')> {
  if (!chunk) {
    chunk = import('./pages/Map')
    // A failed fetch (no signal) is tried again on the next ask, not remembered.
    chunk.catch(() => { chunk = null })
  }
  return chunk
}
