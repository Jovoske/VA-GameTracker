/** You on the map: the button shows where you are at the zoom you had, a second one goes in
 *  close and back out, the map walks along until it is moved, and nothing leaves the phone. */
const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const stand = (id, name, lat, lon) => ({ id, name, lat, lon, approaches: [], claimed_tonight: false, wind: { status: 'clean', source: 'synoptic', scent_bearing: 90, speed_kmh: 6, range_m: 600, half_deg: 20, text: 'Wind W.' } })
  const data = {
    conditions: { wind_dir_deg: 270, wind_speed_kmh: 14, wind_at_local: '18:35' }, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 },
    zones: [], stands: [stand('s1', 'Charca', 39.0880, -1.3680), stand('s2', 'Encinar', 39.1010, -1.3540)],
    safe_ground: { status: 'ok', cells: [] }, routes: [], scent_range_m: 400, terrain_loaded: true,
  }
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const HERE = { latitude: 39.0925, longitude: -1.3650, accuracy: 8 }
  const errors = [], sent = []
  async function open({ viewport = { width: 390, height: 844 }, at = HERE, allowed = true } = {}) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, reducedMotion: 'reduce', serviceWorkers: 'block', ...(allowed && { geolocation: at, permissions: ['geolocation'] }) })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript(() => localStorage.setItem('gs_token', 'map-me-fixture'))
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
    await page.route('**/api/**', (r) => {
      sent.push(`${r.request().url()} ${r.request().postData() ?? ''}`)
      const path = new URL(r.request().url()).pathname
      const json = path === '/api/map/tonight' ? data : path === '/api/map/cameras' ? [] : path === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json === undefined ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await load(page)
    return page
  }
  async function load(page) {
    await page.goto(base + '/map')
    await page.waitForFunction(() => window.__gsMap?.loaded() && document.querySelectorAll('.map-pin').length === 2, null, { timeout: 20000 })
    await page.waitForTimeout(500)
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const view = (page) => page.evaluate(() => { const m = window.__gsMap, c = m.getCenter(); return { zoom: m.getZoom(), lng: c.lng, lat: c.lat } })
  const same = (a, b) => Math.abs(a.lng - b.lng) < 1e-5 && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.zoom - b.zoom) < .01
  const box = (page, selector) => page.locator(selector).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } })
  /** How far your dot is from the middle of the map under the wind bar, px. */
  const off = async (page) => {
    const [dot, map, hud] = await Promise.all(['.me-dot', '.map-canvas', '.map-windbar'].map((s) => box(page, s)))
    return Math.hypot((dot.l + dot.r) / 2 - (map.l + map.r) / 2, (dot.t + dot.b) / 2 - (hud.b + map.b) / 2)
  }
  const lit = (page) => button(page, 'Centre the map on me').getAttribute('aria-pressed')
  const settle = (page) => page.waitForTimeout(350)
  try {
    const page = await open(), start = await view(page)
    assert.equal(await page.locator('.me-dot').count(), 0, 'nobody is asked where they are before they tap')

    // Where you are, in the middle, as close as you were.
    await button(page, 'Show where I am').click(); await page.locator('.me-dot').waitFor(); await settle(page)
    assert.ok(await off(page) < 3, `you are in the middle (${await off(page)} px off)`)
    assert.ok(Math.abs((await view(page)).zoom - start.zoom) < .01, 'and the map no closer than it was')
    assert.equal(await lit(page), 'true')

    // In on you, and back out to what you had.
    await button(page, 'Zoom in on me').click(); await settle(page)
    assert.ok(Math.abs((await view(page)).zoom - 17) < .01 && await off(page) < 3)
    await button(page, 'Zoom back out').click(); await settle(page)
    assert.ok(Math.abs((await view(page)).zoom - start.zoom) < .01 && await off(page) < 3)
    // Out by the map's own button: the next tap goes in again.
    await button(page, 'Zoom in on me').click(); await settle(page)
    for (let i = 0; i < 2; i++) { await button(page, 'Zoom out').click(); await settle(page) }
    assert.equal(await button(page, 'Zoom in on me').count(), 1)
    assert.equal(await lit(page), 'true', 'zooming keeps you in the middle')

    // The map walks along with you, but only from a real step.
    const walk = (metres) => page.context().setGeolocation({ ...HERE, latitude: HERE.latitude + metres / 111320 })
    let was = await view(page)
    await walk(4); await settle(page)
    assert.ok(same(await view(page), was), 'a jittery fix moves nothing')
    await walk(160); await page.waitForTimeout(700)
    assert.ok(await off(page) < 12 && !same(await view(page), was), `it came along (${await off(page)} px off)`)

    // Moved away by hand it stays away, until you ask.
    const map = await box(page, '.map-canvas'), touch = await page.context().newCDPSession(page), x = map.l + 200
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: 600 }] })
    for (const y of [560, 500, 440, 400, 400]) { await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] }); await page.waitForTimeout(60) }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await page.waitForTimeout(600)
    assert.equal(await lit(page), 'false')
    was = await view(page)
    await walk(320); await page.waitForTimeout(600)
    assert.ok(same(await view(page), was), 'looking elsewhere, the map stays put')
    await button(page, 'Centre the map on me').click(); await settle(page)
    assert.ok(await off(page) < 3 && Math.abs((await view(page)).zoom - was.zoom) < .01 && await lit(page) === 'true')
    await button(page, 'Fit the estate').click(); await page.waitForTimeout(500)
    assert.ok(same(await view(page), start) && await lit(page) === 'false', 'Fit goes back to the estate')

    // Measuring, the map holds still.
    await button(page, 'Centre the map on me').click(); await settle(page)
    await button(page, 'Measure a distance').click(); was = await view(page)
    await walk(500); await page.waitForTimeout(600)
    assert.ok(same(await view(page), was)); await page.locator('.map-fabs--left button').first().click()

    // There the next time by itself, with the map on the estate as ever.
    await load(page); await page.locator('.me-dot').waitFor()
    assert.ok(same(await view(page), start) && await lit(page) === 'false' && await page.locator('.map-pill--side').count() === 0)
    // Until you hide it.
    await button(page, 'Map type, layers and tools').click(); await page.getByRole('button', { name: /^Hide where I am/ }).click()
    await page.locator('.me-dot').waitFor({ state: 'detached' })
    await load(page); await settle(page)
    assert.equal(await page.locator('.me-dot').count(), 0); await button(page, 'Show where I am').waitFor()

    // At home, far from the estate: the map says so and stays, and goes there when asked.
    const [home, no, small, side] = await Promise.all([open({ at: { latitude: 52.09, longitude: 5.12, accuracy: 20 } }), open({ allowed: false }), open({ viewport: { width: 320, height: 568 } }), open({ viewport: { width: 740, height: 360 } })])
    await button(home, 'Show where I am').click(); await home.getByText(/^You are 1[,.\s]?5\d\d km from the estate/).waitFor()
    assert.ok(same(await view(home), start))
    await home.waitForTimeout(500); assert.ok(await home.getByText(/km from the estate/).isVisible(), 'long enough to read')
    await button(home, 'Centre the map on me').click(); await settle(home)
    assert.ok(Math.abs((await view(home)).lng - 5.12) < .05 && await off(home) < 3)

    // Not allowed: said, and the button is there to try again.
    await button(no, 'Show where I am').click(); await no.getByText(/^Location is off for GameSense/).waitFor()
    await button(no, 'Show where I am').waitFor()

    // Both buttons fit a glove and lie on nothing else, on a small phone and on one on its side.
    for (const p of [small, side, page]) {
      await button(p, 'Show where I am').click(); await p.locator('.me-dot').waitFor(); await settle(p)
      const parts = await Promise.all(['.wind-hud', '.map-fabs--right', '.map-fabs--left', '.map-scale', '.maplibregl-ctrl-attrib'].map((s) => box(p, s)))
      parts.forEach((a, i) => parts.slice(i + 1).forEach((b, j) => assert.ok(a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t, `parts ${i} and ${i + 1 + j} at ${p.viewportSize().width}: ${JSON.stringify([a, b])}`)))
      for (const s of ['.map-fab-stack--me .map-fab:first-child', '.map-fab-stack--me .map-fab:last-child']) { const b = await box(p, s); assert.ok(b.w >= 43.9 && b.h >= 43.9) }
    }
    assert.ok(!sent.some((s) => /39\.09[2-9]|52\.09/.test(s)), 'where you are stays on the phone')
    assert.deepEqual(errors, [])
    console.log('PASS: you on the map, in the middle at the zoom you had, in close and back out, walking along until moved, there the next time; at home, not allowed, small and sideways')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
