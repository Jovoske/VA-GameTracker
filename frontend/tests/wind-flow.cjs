// The moving wind on the map (map/windField.ts, map/useWindFlow.ts): the air at a place
// (the forecast across the estate, each slope's own near it, none where it is too light
// to call or far from the estate), and what is drawn: it moves by itself without the map
// drawing again, the way the wind blows on a turned map too, stands still for a phone
// asked for less motion, and goes with its switch, in Activity, and far from the estate.
const assert = require('node:assert/strict'), vm = require('node:vm'), { buildSync } = require('esbuild')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

const code = buildSync({ entryPoints: ['src/map/windField.ts'], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' }).outputFiles[0].text
const ctx = { module: { exports: {} } }; vm.runInNewContext(code, ctx)
const { windField, airAt, windPlumes } = ctx.module.exports
const CENTRE = [-1.3608, 39.0947]
const stand = (id, lon, lat, wind) => ({ id, name: id, lon, lat, approaches: [], wind: { text: '', ...wind } })
const judged = (bearing, source = 'synoptic', speed = 12) => ({ status: 'clean', source, scent_bearing: bearing, speed_kmh: speed, range_m: 780, half_deg: 20 })
const tonight = (airflow, stands) => ({ conditions: {}, airflow, zones: [], stands, safe_ground: { cells: [] }, routes: [], scent_range_m: 400 })
const near = (a, b, by = 1) => Math.abs(((a - b + 540) % 360) - 180) <= by

// ── the air at a place ──
{
  // From the west, 12 km/h: it goes east, here and across the estate, and nowhere near Den Bosch.
  const d = tonight({ source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 12 }, [stand('a', -1.362, 39.094, judged(90))]), f = windField(d, CENTRE)
  assert.ok(near(airAt(f, CENTRE).bearing, 90) && Math.abs(airAt(f, CENTRE).speed - 12) < .01)
  assert.ok(near(airAt(f, [-1.40, 39.12]).bearing, 90), 'the forecast holds a few kilometres off')
  assert.equal(airAt(f, [5.36, 51.69]), null, 'the estate’s wind says nothing about home')
  assert.equal(windPlumes(d, f).length, 1)
  assert.equal(windPlumes(d, f, 'a')[0].chosen, true)
  const mine = windPlumes(d, f, undefined, CENTRE)[1]
  assert.ok(mine.status === 'me' && near(mine.bearing, 90) && mine.range === 780, 'your own scent, as far as the nearest stand’s carries')
  assert.equal(windPlumes(d, f, undefined, [5.36, 51.69]).length, 1, 'no scent of yours drawn at home')
}
{
  // A calm evening: each slope drains its own way, and a stand too light to call has no air drawn on it.
  const d = tonight({ source: 'unknown', wind_dir_deg: 270, wind_speed_kmh: 1 }, [
    stand('n', -1.36, 39.10, judged(0, 'katabatic', 1.5)), stand('e', -1.35, 39.09, judged(90, 'katabatic', 2)),
    stand('calm', -1.375, 39.095, { status: 'too_light', source: 'unknown', scent_bearing: 90 }), stand('off', null, null, { status: 'no_position' })])
  const f = windField(d, CENTRE)
  assert.ok(near(airAt(f, [-1.36, 39.10]).bearing, 0, 5) && near(airAt(f, [-1.35, 39.09]).bearing, 90, 5), 'by a stand, its own air')
  const between = airAt(f, [-1.355, 39.095]).bearing
  assert.ok(between > 20 && between < 70, `between two slopes it changes over (${between})`)
  assert.equal(airAt(f, [-1.375, 39.095]), null)
  assert.equal(airAt(f, [-1.40, 39.12]), null, 'slope air is not carried kilometres off')
  assert.equal(windPlumes(d, f).length, 2)
  assert.equal(windField(tonight(undefined, []), CENTRE).length, 0, 'an answer with no airflow')
  assert.equal(windField(tonight({ source: 'unknown', wind_dir_deg: null, wind_speed_kmh: null }, [stand('a', -1.36, 39.09, { status: 'no_wind_data' })]), CENTRE).length, 0, 'no forecast, no wind')
}

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const data = tonight({ source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 }, [stand('s1', -1.362, 39.094, judged(90)), stand('s2', -1.357, 39.098, { ...judged(90), status: 'scent_carries' })])
  data.terrain_loaded = true
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const errors = []
  async function open(reducedMotion) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion, serviceWorkers: 'block', geolocation: { latitude: 39.0925, longitude: -1.3595, accuracy: 8 }, permissions: ['geolocation'] })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript(() => localStorage.setItem('gs_token', 'wind-flow-fixture'))
    await page.route(/ign\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
    await page.route('**/api/**', (r) => {
      const path = new URL(r.request().url()).pathname
      const json = path === '/api/map/tonight' ? data : path === '/api/map/cameras' ? [] : path === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json === undefined ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await page.goto(base + '/map')
    await page.waitForFunction(() => window.__gsMap?.loaded() && document.querySelector('.map-wind')?.dataset.streaks === 'on', null, { timeout: 20000 })
    await page.waitForTimeout(400)
    return page
  }
  const says = (page) => page.evaluate(() => { const c = document.querySelector('.map-wind'); return c ? { ...c.dataset } : null })
  /** The canvas's pixels, as one number: another picture, another number. */
  const picture = (page) => page.evaluate(() => { const c = document.querySelector('.map-wind'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) h = (h * 31 + i * d[i]) | 0; return h })
  /** Which way the ink of stand s1's plume lies from it, on the screen (0 up, 90 right). */
  const plumeWay = (page) => page.evaluate(() => {
    const c = document.querySelector('.map-wind'), k = c.width / c.clientWidth, at = window.__gsMap.project([-1.362, 39.094]), g = c.getContext('2d')
    let x = 0, y = 0
    for (let a = 0; a < 360; a += 3) { const r = a * Math.PI / 180, p = g.getImageData(Math.round((at.x + 30 * Math.sin(r)) * k), Math.round((at.y - 30 * Math.cos(r)) * k), 1, 1).data; if (p[1] > p[0]) { x += Math.sin(r) * p[3]; y += Math.cos(r) * p[3] } }
    return (Math.atan2(x, y) * 180 / Math.PI + 360) % 360
  })
  try {
    const [page, calm] = await Promise.all([open('no-preference'), open('reduce')])
    assert.deepEqual(await says(page), { plumes: '2', streaks: 'on' })
    // Over the picture, under every pin.
    assert.ok(await page.evaluate(() => { const c = document.querySelector('.map-wind'); return c.previousElementSibling === window.__gsMap.getCanvas() && c.nextElementSibling?.classList.contains('map-pin') && getComputedStyle(c).pointerEvents === 'none' }))

    // It moves, and the map isn't drawn again for it.
    await page.evaluate(() => { window.drawn = 0; window.__gsMap.on('render', () => window.drawn++) })
    const before = await picture(page); await page.waitForTimeout(500)
    assert.notEqual(await picture(page), before, 'the wind moves')
    assert.ok(await page.evaluate(() => window.drawn) <= 2, 'the map itself rests')

    // The wind goes east; on a map turned to have east up, it goes up.
    assert.ok(near(await plumeWay(page), 90, 15), `east is right (${await plumeWay(page)})`)
    await page.evaluate(() => window.__gsMap.jumpTo({ bearing: 90 })); await page.waitForTimeout(200)
    assert.ok(near(await plumeWay(page), 0, 15), `east is up (${await plumeWay(page)})`)
    await page.evaluate(() => window.__gsMap.jumpTo({ bearing: 0 }))

    // Your own scent, with your position on.
    await page.locator('.map-fabs--left button').last().click()
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.plumes === '3')
    await page.locator('.map-fabs--left button').last().click()
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.plumes === '2')

    // While measuring the air over the map rests; the stands keep their scent.
    await page.locator('.map-fabs--left button').first().click()
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.streaks === 'off')
    assert.equal((await says(page)).plumes, '2')
    await page.locator('.map-fabs--left button').first().click()
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.streaks === 'on')

    // Far from the estate there is no wind to show.
    const home = await page.evaluate(() => { const m = window.__gsMap, c = m.getCenter(); m.jumpTo({ center: [5.36, 51.69] }); return { center: [c.lng, c.lat], zoom: m.getZoom() } })
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.streaks === 'off')
    await page.evaluate((v) => window.__gsMap.jumpTo(v), home)
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.streaks === 'on')

    // Its switch takes it away and brings it back; Activity has none.
    await page.getByRole('button', { name: 'Map type, layers and tools' }).click()
    const row = page.getByRole('switch', { name: 'Moving wind' })
    await row.click(); await page.waitForFunction(() => !document.querySelector('.map-wind'))
    await row.click(); await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.plumes === '2')
    await page.getByRole('radio', { name: 'Activity' }).click(); await page.waitForFunction(() => !document.querySelector('.map-wind'))

    // Less motion asked for: the same wind, standing still, and right again after a move.
    assert.deepEqual(await says(calm), { plumes: '2', streaks: 'on' })
    const still = await picture(calm); await calm.waitForTimeout(500)
    assert.ok(still !== 0 && await picture(calm) === still, 'it stands still')
    await calm.evaluate(() => window.__gsMap.jumpTo({ bearing: 90 })); await calm.waitForTimeout(200)
    assert.ok(near(await plumeWay(calm), 0, 15))
    assert.deepEqual(errors, [])
    console.log('PASS: the air at a place (forecast, slopes, too light, far off), plumes for the stands and you, moving without redrawing the map, turned with the map, resting while measuring, none far from the estate, its switch, none in Activity, and still for less motion.')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
