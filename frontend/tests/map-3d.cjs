/** The map in 3D: two fingers up the screen (or held still, or the button) lean it and its
 *  hills stand up; flat again there is nothing of it left. The wind lies on the ground, the
 *  buttons keep clear of each other, and things are placed from straight above. */
const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

// ── a ridge from west to east, as our server sends it: a height as a colour ──
const RIDGE = { lat: 39.1, high: 320 }
const height = (lat) => RIDGE.high * Math.exp(-(((lat - RIDGE.lat) / 0.0045) ** 2))
const crcs = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcs[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out
}
function ground(z, y) {
  const rows = []
  for (let r = 0; r < 256; r++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + (r + .5) / 256) / 2 ** z))) * 180 / Math.PI
    const n = Math.round((Math.round(height(lat) * 4) / 4 + 32768) * 256), row = Buffer.alloc(1 + 256 * 3)
    for (let c = 0; c < 256; c++) { row[1 + c * 3] = n >> 16; row[2 + c * 3] = (n >> 8) & 255; row[3 + c * 3] = n & 255 }
    rows.push(row)
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(256, 0); head.writeUInt32BE(256, 4); head[8] = 8; head[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const near = { south: 39.07, west: -1.39, north: 39.12, east: -1.33 }, wide = { south: 38.89, west: -1.62, north: 39.3, east: -1.1 }
  const relief = { version: 'a83ab8b125d9', box: near, min_zoom: 11, max_zoom: 16, far: { box: wide, min_zoom: 8, max_zoom: 12 } }
  const stand = (id, name, lat, lon) => ({ id, name, lat, lon, approaches: [], claimed_tonight: false, wind: { status: 'clean', source: 'synoptic', scent_bearing: 90, speed_kmh: 6, range_m: 600, half_deg: 20, text: 'Wind W.' } })
  const tonight = (relief) => ({
    conditions: { wind_dir_deg: 270, wind_speed_kmh: 14, wind_at_local: '18:35' }, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 },
    zones: [], routes: [], scent_range_m: 400, terrain_loaded: true, safe_ground: { status: 'ok', cells: [] }, relief,
    stands: [stand('s1', 'Charca', 39.093, -1.3625), stand('s2', 'Encinar', 39.0995, -1.357)],
  })
  const errors = []
  async function open(relief, { viewport = { width: 320, height: 568 }, still = true } = {}) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, reducedMotion: still ? 'reduce' : 'no-preference', serviceWorkers: 'block' })
    const page = await context.newPage(), asked = []
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript(() => localStorage.setItem('gs_token', 'map-3d-fixture'))
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
    await page.route('**/api/**', (r) => {
      const { pathname, searchParams } = new URL(r.request().url()), m = pathname.match(/^\/api\/map\/relief\/ground\/(\d+)\/(\d+)\/(\d+)$/)
      if (m) { asked.push({ z: +m[1], v: searchParams.get('v'), auth: r.request().headers().authorization }); return r.fulfill({ contentType: 'image/png', body: ground(+m[1], +m[3]) }) }
      if (pathname.startsWith('/api/map/relief/')) return r.fulfill({ contentType: 'image/png', body: tile })
      const json = pathname === '/api/map/tonight' ? tonight(relief) : pathname === '/api/map/cameras' ? [] : pathname === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json === undefined ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await page.goto(base + '/map')
    await page.waitForFunction(() => window.__gsMap?.loaded() && document.querySelectorAll('.map-pin').length === 2, null, { timeout: 20000 })
    const touch = await page.context().newCDPSession(page), box = await page.locator('.maplibregl-canvas').boundingBox()
    const send = (type, touchPoints = []) => touch.send('Input.dispatchTouchEvent', { type, touchPoints })
    const x = box.x + box.width / 2, y = box.y + box.height * .62
    /** Two fingers side by side, moved by this much, together. */
    const slide = async (dy) => {
      const at = (d) => [-60, 60].map((dx, id) => ({ id, x: x + dx, y: y + d }))
      await send('touchStart', at(0))
      for (let k = 1; k <= 10; k++) { await send('touchMove', at(dy * k / 10)); await page.waitForTimeout(20) }
      await send('touchEnd')
    }
    return { page, asked, slide, send, x, y }
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const is = (page) => page.evaluate(() => { const m = window.__gsMap; return { pitch: m.getPitch(), raised: m.getTerrain() ? m.terrain.exaggeration : null, ground: m.transform.elevation } })
  const upright = (page) => page.waitForFunction(() => { const m = window.__gsMap; return m.getTerrain() && m.terrain.exaggeration > 1.3 && !m.isMoving() && m.transform.elevation > 1 }, null, { timeout: 15000 })
  const flat = (page) => page.waitForFunction(() => { const m = window.__gsMap; return !m.getPitch() && !m.getTerrain() && !m.isMoving() }, null, { timeout: 15000 })
  const pressed = (page) => page.locator('.map-fab--3d').getAttribute('aria-pressed')
  try {
    // Before the server has the land's heights there is no 3D, however the fingers go.
    const plain = await open(relief)
    assert.equal(await plain.page.locator('.map-fab--3d').count(), 0)
    await plain.slide(-120); await plain.page.waitForTimeout(300)
    assert.deepEqual(await is(plain.page), { pitch: 0, raised: null, ground: 0 }); await plain.page.context().close()

    const map = await open({ ...relief, ground: { box: wide, min_zoom: 8, max_zoom: 13 } }), { page } = map
    await page.evaluate(() => window.__gsMap.jumpTo({ center: [-1.36, 39.096], zoom: 14 })); await page.waitForTimeout(400)
    assert.equal(map.asked.length, 0, 'flat, nobody asks for heights')

    // Two fingers up: it leans, and the hills are up.
    await map.slide(-110); await upright(page)
    assert.ok((await is(page)).pitch > 35, JSON.stringify(await is(page)))
    assert.equal(await pressed(page), 'true')
    assert.ok(map.asked.length > 0 && map.asked.every((q) => q.v === 'a83ab8b125d9' && q.auth === 'Bearer map-3d-fixture' && q.z >= 8 && q.z <= 13))
    const top = await page.evaluate(() => { const m = window.__gsMap; return m.queryTerrainElevation([-1.36, 39.1]) - m.queryTerrainElevation([-1.36, 39.085]) })
    assert.ok(Math.abs(top - 320 * 1.35) < 25, `the ridge stands over the plain (${top})`)
    assert.equal(await page.locator('.map-scale').evaluate((e) => getComputedStyle(e).visibility), 'hidden', 'no one scale is right for it')

    // The wind and the scent lie on that ground, wherever the map puts it.
    const off = await page.evaluate(async () => {
      const w = await import('/src/map/useWindFlow.ts'), m = window.__gsMap, v = w.viewOf(m)
      const place = (lng, lat) => [(lng + 180) / 360, (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2]
      return Math.max(...Array.from({ length: 81 }, (_, i) => { const lng = -1.366 + (i % 9) * .0015, lat = 39.09 + Math.floor(i / 9) * .0015, p = m.project([lng, lat]), q = w.put(v, ...w.toScreen(v, ...place(lng, lat))); return Math.hypot(p.x - q[0], p.y - q[1]) }))
    })
    assert.ok(off < 3, `within ${off} px`)
    assert.equal(await page.locator('.map-wind').getAttribute('data-streaks'), 'on'); assert.equal(await page.locator('.map-wind').getAttribute('data-plumes'), '2')

    // Zoomed in on the ridge the eye stays over it, by button and by hand.
    await page.evaluate(() => window.__gsMap.jumpTo({ center: [-1.36, 39.1] })); await button(page, 'Zoom in').click(); await page.waitForTimeout(400); await button(page, 'Zoom in').click(); await page.waitForTimeout(600)
    const over = await page.evaluate(() => { const m = window.__gsMap, eye = m.transform.getCameraLngLat(); return m.transform.getCameraAltitude() - m.terrain.getElevationForLngLatZoom(eye, 13) })
    assert.ok(over > 60, `the eye is ${over} m over the ground`)

    // Nearly flat is flat, and then nothing of it is left.
    await map.slide(150); await flat(page)
    assert.deepEqual(await is(page), { pitch: 0, raised: null, ground: 0 }); assert.equal(await pressed(page), 'false')

    // Held still, two fingers do it as well; one finger, or two that pinch, never.
    const two = [[-60, 0], [60, 10]].map(([dx, dy], id) => ({ id, x: map.x + dx, y: map.y + dy }))
    await map.send('touchStart', two.slice(0, 1)); await page.waitForTimeout(600); await map.send('touchEnd')
    await map.send('touchStart', two); for (let k = 1; k <= 6; k++) { await map.send('touchMove', [{ ...two[0], x: two[0].x - k * 6 }, { ...two[1], x: two[1].x + k * 6 }]); await page.waitForTimeout(90) } await map.send('touchEnd')
    await page.waitForTimeout(500); assert.equal((await is(page)).pitch, 0)
    await map.send('touchStart', two); await page.waitForTimeout(600); await map.send('touchEnd'); await upright(page)
    // North up lays it flat too.
    await button(page, 'Point the map north').click(); await flat(page)

    // The button, and once a word on how the fingers do it.
    const hint = page.getByText(/^Two fingers up or down lean the map/)
    await button(page, 'See the hills in 3D').click(); await upright(page); await hint.waitFor()
    await page.locator('.map-pill--side button').click(); assert.equal(await hint.count(), 0)
    await button(page, 'Back to the flat map').click(); await flat(page)
    await button(page, 'See the hills in 3D').click(); await upright(page); assert.equal(await hint.count(), 0, 'said once')

    // A stand is put down from straight above, and the map stays so until it is.
    await button(page, 'Map type, layers and tools').click(); await page.getByRole('button', { name: /^Add a stand/ }).click()
    await flat(page); await map.slide(-120); await page.waitForTimeout(700)
    assert.equal((await is(page)).pitch, 0)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click(); await page.waitForTimeout(300)
    await map.slide(-110); await upright(page)
    await page.context().close()

    // One button more still finds room, on a phone held any way; and with motion on, the
    // hills come up on their own.
    await Promise.all([{ width: 390, height: 844 }, { width: 320, height: 568 }, { width: 740, height: 360 }].map(async (viewport) => {
      const { page: p } = await open({ ...relief, ground: { box: wide, min_zoom: 8, max_zoom: 13 } }, { viewport, still: false })
      const parts = await Promise.all(['.wind-hud', '.map-fabs--right', '.map-fabs--left', '.map-scale', '.maplibregl-ctrl-attrib', '.tabbar'].map((s) => p.locator(s).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom } }).catch(() => null)))
      parts.forEach((a, i) => parts.slice(i + 1).forEach((b, j) => a && b && assert.ok(a.r <= b.l + .5 || b.r <= a.l + .5 || a.b <= b.t + .5 || b.b <= a.t + .5, `parts ${i} and ${i + 1 + j} at ${viewport.width}: ${JSON.stringify([a, b])}`)))
      const b = await p.locator('.map-fab--3d').boundingBox(); assert.ok(b.width >= 43.9 && b.height >= 43.9)
      if (viewport.width === 320) { await button(p, 'See the hills in 3D').click(); await upright(p); await button(p, 'Back to the flat map').click(); await flat(p) }
      await p.context().close()
    }))
    assert.deepEqual(errors, [])
    console.log('PASS: leaning with two fingers, held still or by the button, hills up and down again, the wind on the ground, the eye over it, flat for placing a stand, the buttons clear of each other, and none of it before the server has the heights')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
