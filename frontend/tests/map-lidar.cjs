// The LiDAR map (map/basemaps.ts): the estate's own drawing from our server on the
// country's grey one, chosen in the Map sheet and remembered; asked for with the sign-in,
// which goes to nobody else; a new drawing taken up at once; the land round the estate drawn
// with it further out and stretched under it closer in; its trouble told only where it
// shows; and before the server has drawn it, the country's alone.
const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const relief = (version) => ({ version, box: { south: 39.07, west: -1.39, north: 39.12, east: -1.33 }, min_zoom: 11, max_zoom: 16 })
  const tonight = (relief) => ({
    conditions: { wind_dir_deg: 270, wind_speed_kmh: 14, wind_at_local: '18:35' }, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 },
    zones: [], routes: [], scent_range_m: 400, terrain_loaded: true, safe_ground: { status: 'no_bedding', cells: [] }, relief,
    stands: [['s1', 'Charca', 39.093, -1.3615], ['s2', 'Encinar', 39.098, -1.357]].map(([id, name, lat, lon]) => ({ id, name, lat, lon, approaches: [], claimed_tonight: false, wind: { status: 'no_bedding', text: '' } })),
  })
  const errors = []
  async function open(data, { chosen = null, down = {} } = {}) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce', serviceWorkers: 'block' })
    const page = await context.newPage(), net = { data, ours: [], country: [], others: [], down }
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript((chosen) => { localStorage.setItem('gs_token', 'map-lidar-fixture'); if (chosen && !localStorage.getItem('gs_map_base')) localStorage.setItem('gs_map_base', chosen) }, chosen)
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => {
      const url = r.request().url(), lidar = url.includes('idee.es')
      ;(lidar ? net.country : net.others).push({ url, auth: r.request().headers().authorization })
      return lidar && net.down.country ? r.fulfill({ status: 500 }) : r.fulfill({ contentType: 'image/png', body: tile })
    })
    await page.route('**/api/**', (r) => {
      const { pathname, searchParams } = new URL(r.request().url())
      if (pathname.startsWith('/api/map/relief/')) {
        net.ours.push({ at: pathname.slice('/api/map/relief/'.length), v: searchParams.get('v'), auth: r.request().headers().authorization })
        return net.down.ours ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ contentType: 'image/png', body: tile })
      }
      const json = pathname === '/api/map/tonight' ? net.data : pathname === '/api/map/cameras' ? [] : pathname === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json === undefined ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await page.goto(base + '/map')
    await page.waitForFunction(() => window.__gsMap?.loaded() && document.querySelectorAll('.map-pin').length === 2, null, { timeout: 20000 })
    return { page, net }
  }
  const seen = (page) => page.evaluate(() => Object.fromEntries(['base-aerial', 'base-lidar', 'relief'].map((l) => [l, window.__gsMap.getLayer(l) ? window.__gsMap.getLayoutProperty(l, 'visibility') : null])))
  // Two frames first: a layer just shown has asked for nothing yet, and so has "all it asked for".
  const settled = async (page) => {
    await page.evaluate(() => new Promise((done) => { window.__gsMap.triggerRepaint(); requestAnimationFrame(() => requestAnimationFrame(done)) }))
    await page.waitForFunction(() => window.__gsMap.areTilesLoaded(), null, { timeout: 20000 })
  }
  const notices = (page) => page.locator('.map-notices').innerText().catch(() => '')
  try {
    // On the aerial nothing of it is asked for. Chosen, it is the map, under the sign-in.
    const { page, net } = await open(tonight(relief('a83ab8b125d9')))
    assert.deepEqual(await seen(page), { 'base-aerial': 'visible', 'base-lidar': 'none', relief: 'none' })
    assert.equal(net.ours.length + net.country.length, 0, 'only the map that is shown is fetched')
    await page.getByRole('button', { name: 'Map type, layers and tools' }).click()
    const types = page.getByRole('radiogroup', { name: 'Map type', exact: true }).getByRole('radio')
    assert.deepEqual(await types.allInnerTexts(), ['Aerial', 'Topo', 'LiDAR', 'Aerial (world)'])
    for (const b of await types.all()) { const r = await b.boundingBox(); assert.ok(r.height >= 43.9 && r.width >= 120, 'each has room for its name') }
    assert.equal(await page.getByText('The bare ground', { exact: false }).count(), 0)
    await types.nth(2).click()
    await page.waitForFunction(() => window.__gsMap.getLayoutProperty('relief', 'visibility') === 'visible'); await settled(page)
    assert.deepEqual(await seen(page), { 'base-aerial': 'none', 'base-lidar': 'visible', relief: 'visible' })
    assert.ok(await page.getByText('The bare ground', { exact: false }).isVisible(), 'what it is, in a line')
    assert.ok(net.ours.length > 3 && net.ours.every((q) => q.v === 'a83ab8b125d9' && q.auth === 'Bearer map-lidar-fixture'))
    assert.ok([...net.country, ...net.others].every((q) => !q.auth), 'the sign-in goes to our own server only')
    assert.ok(net.ours.every((q) => +q.at.split('/')[0] >= 11 && +q.at.split('/')[0] <= 16))
    // The estate's own lies on the country's, and the parcels and pins on both.
    const order = await page.evaluate(() => window.__gsMap.getStyle().layers.map((l) => l.id))
    assert.ok(order.indexOf('base-lidar') < order.indexOf('relief') && order.indexOf('relief') < order.indexOf('catastro'))

    // Remembered, and a new drawing is taken up when tonight's answer names one.
    net.data = tonight(relief('b00000000001')); net.ours.length = 0
    await page.reload(); await page.waitForFunction(() => window.__gsMap?.getSource('relief')?.tiles?.[0].endsWith('v=b00000000001'), null, { timeout: 20000 }); await page.waitForTimeout(300); await settled(page)
    assert.equal((await seen(page)).relief, 'visible')
    assert.ok(net.ours.filter((q) => q.v === 'b00000000001').length > 3)
    await page.context().close()

    // With the land round it drawn too: one picture of both further out, the estate's own
    // on that one closer in, and past the estate the land round it still, never the edge
    // of a square.
    const far = { box: { south: 38.89, west: -1.62, north: 39.3, east: -1.1 }, min_zoom: 8, max_zoom: 12 }
    const wide = await open(tonight({ ...relief('c00000000001'), far }), { chosen: 'lidar' })
    const look = async (zoom, lng = -1.36, lat = 39.095) => {
      wide.net.ours.length = 0
      await wide.page.evaluate((v) => window.__gsMap.jumpTo(v), { zoom, center: [lng, lat] }); await wide.page.waitForTimeout(400); await settled(wide.page)
      return [...new Set(wide.net.ours.map((q) => +q.at.split('/')[0]))].sort((a, b) => a - b)
    }
    const layers = await wide.page.evaluate(() => window.__gsMap.getStyle().layers.map((l) => l.id))
    assert.ok(layers.indexOf('base-lidar') < layers.indexOf('relief-far') && layers.indexOf('relief-far') < layers.indexOf('relief') && layers.indexOf('relief') < layers.indexOf('catastro'))
    assert.deepEqual(await look(9), [10], 'further out, one picture')
    assert.ok((await look(14.6)).includes(16), 'close in, the estate’s own')
    assert.ok((await look(15, -1.2)).every((z) => z <= 12), 'past it, the land round it, stretched')
    assert.ok(wide.net.ours.every((q) => q.auth === 'Bearer map-lidar-fixture'))
    // Another map type puts both away, and both come back.
    const both = () => wide.page.evaluate(() => ['relief-far', 'relief'].map((l) => window.__gsMap.getLayoutProperty(l, 'visibility')))
    await wide.page.getByRole('button', { name: 'Map type, layers and tools' }).click()
    const kinds = wide.page.getByRole('radiogroup', { name: 'Map type', exact: true }).getByRole('radio')
    await kinds.nth(0).click(); await wide.page.waitForFunction(() => window.__gsMap.getLayoutProperty('relief', 'visibility') === 'none'); assert.deepEqual(await both(), ['none', 'none'])
    await kinds.nth(2).click(); await wide.page.waitForFunction(() => window.__gsMap.getLayoutProperty('relief', 'visibility') === 'visible'); assert.deepEqual(await both(), ['visible', 'visible'])
    await wide.page.context().close()

    // The country's picture away: no word of it on the estate, which has its own.
    const near = await open(tonight(relief('a83ab8b125d9')), { chosen: 'lidar', down: { country: true } })
    await near.page.waitForTimeout(2500)
    assert.equal(await notices(near.page), '')
    assert.equal((await seen(near.page)).relief, 'visible')
    await near.page.context().close()

    // Not drawn yet (or abroad): the country's own, and nothing asked of our server.
    const plain = await open(tonight(null), { chosen: 'lidar' })
    await settled(plain.page)
    assert.deepEqual(await seen(plain.page), { 'base-aerial': 'none', 'base-lidar': 'visible', relief: null })
    assert.ok(plain.net.country.length > 3 && plain.net.ours.length === 0)
    assert.deepEqual(errors, [])
    console.log('PASS: the LiDAR map chosen and remembered, the estate’s own on the country’s, asked for with the sign-in and no other server given it, a new drawing taken up, no word of the country’s picture where the estate’s covers the view, and the country’s alone until ours is drawn.')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
