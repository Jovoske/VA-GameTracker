// The time slider under the map (map/evening.ts, useEvening.ts, WindTime.tsx): the moments
// it stops at, the map of each (the wind, the stands, the scent-safe ground), how a plume
// swings from one to the next, and the slider itself: under a finger, by the keys, played,
// back to the sit, a stand's evening along it, riding on that stand's sheet, clear of the
// buttons on every phone, there with no signal, and not there when there is no evening.
const assert = require('node:assert/strict'), vm = require('node:vm'), { buildSync } = require('esbuild')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

const code = buildSync({ stdin: { contents: "export * from './src/map/evening'; export { between } from './src/map/windField'; export { offset, distanceM } from './src/map/geometry'", resolveDir: process.cwd() }, bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' }).outputFiles[0].text
const ctx = { module: { exports: {} }, atob }; vm.runInNewContext(code, ctx)
const { momentsOf, mapAt, nearest, between, offset, distanceM } = ctx.module.exports
const plain = (v) => JSON.parse(JSON.stringify(v))

// ── an evening: from the west until 19:00, dying, then the slopes the other way ──
const SUNSET = '2026-12-30T16:51:00+00:00', SIT = '2026-12-30T17:36:00+00:00', SPOT = [-1.362, 39.094]
const clean = { status: 'clean', source: 'synoptic', text: 'Wind W 14 km/h.', scent_bearing: 90, speed_kmh: 14, range_m: 780, half_deg: 20 }
const carries = { status: 'scent_carries', source: 'katabatic', text: 'Cold air drains W.', scent_bearing: 270, speed_kmh: 3, range_m: 420, half_deg: 28, hit_zones: [{ zone_id: 'z1' }] }
const light = { status: 'too_light', source: 'unknown', text: 'Too light to call.' }
const windAt = (hour) => hour <= 19 ? clean : hour < 20 ? light : carries
const SQUARES = []; for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) SQUARES.push([39.088 + i * .002, -1.37 + j * .003])
const steps = Array.from({ length: 19 }, (_, k) => {
  const hour = 15 + k / 2, at_local = `${String(Math.floor(hour) % 24).padStart(2, '0')}:${k % 2 ? '30' : '00'}`, at = new Date(Date.parse('2026-12-30T14:00:00Z') + k * 1800e3).toISOString(), v = windAt(hour)
  return {
    at, at_local, wind_dir_deg: 270, wind_speed_kmh: hour <= 19 ? 14 : 2, wind_field: null,
    airflow: v === clean ? { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 } : v === light ? { source: 'unknown', wind_dir_deg: 270, wind_speed_kmh: 2 } : { source: 'katabatic', wind_dir_deg: null, wind_speed_kmh: 2, text: 'Forecast is calm.' },
    stands: { s1: { ...v, at_local, now: false } }, safe: SQUARES.map((_, i) => v === light ? '-' : (i % 6 < 3) === (v === clean) ? 's' : 'r').join(''), safe_status: v === light ? 'too_light' : 'ok',
  }
})
const evening = { night: '2026-12-30', sunset: SUNSET, sunrise: '2026-12-31T07:20:00+00:00', squares: SQUARES, steps, forecast_fetched_at: '2026-12-30T12:00:00+00:00', forecast_stale: false }
const tonight = {
  conditions: { wind_dir_deg: 270, wind_speed_kmh: 14, wind_at: SIT, wind_at_local: '18:36', wind_now: false, sunset: SUNSET, sunset_local: '17:51' },
  airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 }, wind_field: null,
  zones: [{ id: 'z1', name: 'Umbria', kind: 'bedding', polygon: { type: 'Polygon', coordinates: [[[-1.368, 39.0935], [-1.3655, 39.0935], [-1.3655, 39.0955], [-1.368, 39.0955], [-1.368, 39.0935]]] } }],
  stands: [{ id: 's1', name: 'Charca', lon: SPOT[0], lat: SPOT[1], approaches: [], wind: { ...clean, at_local: '18:36', now: false } }],
  safe_ground: { status: 'ok', cells: SQUARES.map(([lat, lon], i) => ({ lat, lon, safe: i % 6 < 3 })) }, routes: [], scent_range_m: 800, terrain_loaded: true,
}

// ── its moments ──
{
  const m = momentsOf(tonight, evening), times = m.map((x) => x.time)
  assert.equal(m.length, 19, 'the sit stands in for the half hour next to it')
  assert.deepEqual(plain(times.slice(0, 2)), ['15:00', '15:30']); assert.equal(times[18], '00:00')
  assert.ok(times.includes('18:36') && !times.includes('18:30') && times.includes('19:00'))
  assert.equal(m.filter((x) => !x.step).length, 1)
  assert.equal(times[nearest(m, Date.parse('2026-12-30T18:14:00Z'))], '19:00')
  assert.equal(times[nearest(m, Date.parse('2026-12-30T18:16:00Z'))], '19:30')
  // Never an evening that isn't tonight's, and none without tonight's wind.
  assert.equal(momentsOf({ ...tonight, conditions: { ...tonight.conditions, sunset: '2026-12-31T16:52:00+00:00' } }, evening).length, 0)
  assert.equal(momentsOf({ ...tonight, conditions: { wind_dir_deg: null, wind_speed_kmh: null } }, evening).length, 0)
  assert.equal(momentsOf(tonight, { ...evening, steps: [] }).length, 0)
  assert.equal(momentsOf(tonight, null).length, 0); assert.equal(momentsOf(null, evening).length, 0)
}
// ── the map at one of them ──
{
  const bytes = Buffer.from(Int8Array.from([0, -127, 5, 40, 0, 1, -2, 127]).buffer).toString('base64')
  const step = { ...steps[12], wind_field: { south: 1, west: 2, north: 3, east: 4, rows: 2, cols: 2, scale: 3, bytes } }, at = mapAt(tonight, evening, step)
  assert.deepEqual(plain(at.wind_field), { south: 1, west: 2, north: 3, east: 4, rows: 2, cols: 2, e: [0, -381, 15, 120], n: [0, 3, -6, 381] })
  // How much it swings comes the same way, from a server that knows it.
  const swings = Buffer.from(Int8Array.from([0, 30, 0, 3]).buffer).toString('base64')
  assert.deepEqual(plain(mapAt(tonight, evening, { ...step, wind_field: { ...step.wind_field, swings } }).wind_field.s), [0, 90, 0, 9])
  assert.equal(at.conditions.wind_at_local, '21:00'); assert.equal(at.conditions.wind_now, false)
  assert.equal(at.stands[0].wind.status, 'scent_carries'); assert.equal(at.zones, tonight.zones)
  assert.deepEqual(plain(at.safe_ground.cells.slice(0, 4).map((c) => c.safe)), [false, false, false, true])
  assert.equal(mapAt(tonight, evening, steps[9]).safe_ground.cells.length, 0, 'too light to call: no ground is')
  // A stand put on the map since: no verdict, and never the sit's under another hour.
  const more = mapAt({ ...tonight, stands: [...tonight.stands, { ...tonight.stands[0], id: 'new' }] }, evening, steps[12])
  assert.equal(more.stands[1].wind.status, 'no_wind_data')
}
// ── a plume on its way ──
{
  const line = (bearing, long) => Array.from({ length: 5 }, (_, i) => offset(39.094, -1.362, bearing, long * i / 4))
  const a = { id: 's1', path: line(350, 400), status: 'clean', speed: 10, range: 400, half: 20, chosen: true }, b = { ...a, path: line(30, 200), status: 'scent_carries', speed: 2, range: 200, half: 30 }
  const m = between(a, b, .5), end = m.path[4], way = (Math.atan2((end[0] + 1.362) * Math.cos(39.094 * Math.PI / 180), end[1] - 39.094) * 180 / Math.PI + 360) % 360
  assert.ok(Math.abs(way - 10) < .5, `round by the north, the short way (${way})`)
  assert.ok(Math.abs(distanceM(m.path[0], end) - 300) < 2 && m.range === 300 && m.half === 25 && m.speed === 6)
  assert.equal(m.status, 'scent_carries')
  // Dead round, it swings; it never shrinks to nothing on the way.
  const round = between(a, { ...a, path: line(170, 400) }, .5)
  assert.ok(Math.abs(distanceM(round.path[0], round.path[4]) - 400) < 2)
}

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const camera = { id: 'c1', name: 'Rambla', lat: 39.0975, lon: -1.3585, battery_pct: 80, signal_pct: 70, last_report_at: SUNSET, health: { status: 'ok', detail: '', producing: true, hours_since_report: 1 }, can_rename: true, latest: null, new_count: 0, last_night: [], last_night_status: 'watched', alerts: true, alerts_enabled: true }
  const errors = []
  async function open({ width = 390, height = 844, reducedMotion = 'no-preference', answer = evening, data = tonight, q = '', layers } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, reducedMotion, serviceWorkers: 'block' })
    const page = await context.newPage(), net = { down: false, evenings: 0 }
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript((layers) => { localStorage.setItem('gs_token', 'wind-time-fixture'); if (layers) localStorage.setItem('gs_map_layers', JSON.stringify(layers)) }, layers)
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
    await page.route('**/api/**', (r) => {
      if (net.down) return r.abort()
      const path = new URL(r.request().url()).pathname
      if (path === '/api/map/evening') net.evenings++
      const json = path === '/api/map/tonight' ? data : path === '/api/map/evening' ? answer : path === '/api/map/cameras' ? [camera] : path === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json == null ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await page.goto(base + '/map' + q)
    await page.waitForFunction(() => window.__gsMap?.loaded(), null, { timeout: 20000 })
    return { page, net, slider: page.getByRole('slider', { name: 'Time of the evening' }), hud: page.locator('.map-windbar') }
  }
  /** Where the stand's plume lies from it on the screen: 90 right, 270 left. */
  const plumeWay = (page, status = 'clean') => page.evaluate(([at, amber]) => {
    const c = document.querySelector('.map-wind'), k = c.width / c.clientWidth, o = window.__gsMap.project(at), g = c.getContext('2d')
    let x = 0, y = 0
    for (let a = 0; a < 360; a += 3) { const r = a * Math.PI / 180, p = g.getImageData(Math.round((o.x + 26 * Math.sin(r)) * k), Math.round((o.y - 26 * Math.cos(r)) * k), 1, 1).data; if (amber ? p[0] > p[2] + 20 && p[1] > p[2] : p[1] > p[0]) { x += Math.sin(r) * p[3]; y += Math.cos(r) * p[3] } }
    return (Math.atan2(x, y) * 180 / Math.PI + 360) % 360
  }, [SPOT, status !== 'clean'])
  const near = (a, b, by) => Math.abs(((a - b + 540) % 360) - 180) <= by
  const reached = (page) => page.evaluate(() => window.__gsMap.getSource('exposure').serialize().data.features.map((f) => f.geometry.coordinates[0][0][0]))
  /** Every tool on the map keeps clear of the slider, and it of the map's edges. */
  const clear = (page) => page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect(), bar = box(document.querySelector('.wind-time')), map = box(document.querySelector('.map-canvas-wrap')), bad = []
    if (bar.left < map.left || bar.right > map.right || bar.bottom > map.bottom) bad.push('the map')
    for (const el of document.querySelectorAll('.map-fab, .map-windbar, .bsheet, .map-scale, .maplibregl-ctrl-attrib')) {
      const b = box(el)
      if (!b.width || getComputedStyle(el).visibility === 'hidden') continue
      if (b.left < bar.right - 1 && b.right > bar.left + 1 && b.top < bar.bottom - 1 && b.bottom > bar.top + 1) bad.push(el.getAttribute('aria-label') || el.className)
    }
    for (const el of document.querySelectorAll('.wind-time button, .wind-time [role=slider]')) { const b = box(el); if (b.width < 44 || b.height < 44) bad.push(`small: ${el.getAttribute('aria-label')}`) }
    return bad
  })
  try {
    const [main, still, old, other, off] = await Promise.all([
      open({ layers: { exposure: true } }), open({ reducedMotion: 'reduce' }), open({ answer: null }),
      open({ answer: { ...evening, sunset: '2026-12-29T16:50:00+00:00' } }), open({ layers: { wind: false, exposure: false } })])

    // ── at rest it is the sit, as everywhere else in the app ──
    const { page, slider, hud, net } = main, back = page.getByRole('button', { name: 'Back to 18:36' })
    await slider.waitFor()
    assert.equal(await slider.getAttribute('aria-valuetext'), '18:36. From the west')
    assert.ok(await back.isDisabled()); assert.match(await hud.innerText(), /Wind at 18:36/)
    await page.waitForFunction(() => document.querySelector('.map-wind')?.dataset.streaks === 'on'); await page.waitForTimeout(500)
    assert.ok(near(await plumeWay(page), 90, 20)); assert.deepEqual(await clear(page), [])
    const west = await reached(page); assert.ok(west.length > 10)

    // ── by the keys: the whole map goes to that time ──
    await slider.press('End')
    assert.match(await hud.innerText(), /Calm at 00:00[\s\S]*Air runs downhill/)
    await slider.press('PageDown'); await slider.press('ArrowLeft'); await slider.press('ArrowRight')
    assert.equal(await slider.getAttribute('aria-valuetext'), '22:00. Air runs downhill')
    await page.waitForTimeout(800)
    assert.ok(near(await plumeWay(page, 'scent_carries'), 270, 20), 'the scent has swung round')
    assert.equal(await page.evaluate(() => document.querySelector('.map-wind').dataset.streaks), 'on')
    const after = await reached(page), middle = (v) => v.reduce((a, b) => a + b, 0) / v.length
    assert.ok(middle(after) < middle(west) - .005, 'and the ground it reaches bedding from is on the other side')
    await hud.click(); await page.getByText('Showing 22:00: the wind, every stand and the scent-safe ground. The other pages judge for 18:36.').waitFor(); await hud.click()
    await back.click()
    assert.match(await hud.innerText(), /Wind at 18:36/); assert.ok(await back.isDisabled())

    // ── under a finger: the thumb goes with it, the map with the nearest half hour ──
    const track = await page.locator('.wind-time-track').boundingBox(), x = (share) => track.x + track.width * share, y = track.y + 27
    const thumb = async () => { const b = await page.locator('.wind-time-thumb').boundingBox(); return b.x + b.width / 2 }
    /** The thumb comes to rest there (waited for: a busy machine draws late). */
    const rests = (at, why) => page.waitForFunction((at) => { const b = document.querySelector('.wind-time-thumb').getBoundingClientRect(); return Math.abs(b.x + b.width / 2 - at) < 2 }, at, { timeout: 4000 }).catch(async () => assert.fail(`${why}: at ${await thumb()}, not ${at}`))
    await rests(x(216 / 540), 'back at the sit')
    await page.mouse.move(x(216 / 540) + 12, y); await page.mouse.down()
    assert.equal(await slider.getAttribute('aria-valuetext'), '18:36. From the west', 'taking hold of it moves nothing')
    await page.mouse.move(x(.68), y, { steps: 6 })
    await rests(x(.68) - 12, 'held where it was taken')
    await page.mouse.up()
    const text = await slider.getAttribute('aria-valuetext'), index = +(await slider.getAttribute('aria-valuenow'))
    assert.match(text, /^2[01]:[03]0\. Air runs downhill/)
    await rests(x(index / 18), 'let go, it settles on the time it shows')
    await page.touchscreen.tap(x(0) + 3, y)
    assert.match(await slider.getAttribute('aria-valuetext'), /^15:00/, 'a tap brings it over')

    // ── played: from the start when at rest, pausing where it is, stopping at the end ──
    await back.click()
    await page.getByRole('button', { name: 'Play the evening' }).click()
    assert.match(await slider.getAttribute('aria-valuetext'), /^15:00/)
    await page.waitForFunction(() => document.querySelector('.wind-time-slide').getAttribute('aria-valuetext').startsWith('16:00'), null, { timeout: 6000 })
    await page.getByRole('button', { name: 'Pause' }).click()
    const paused = await slider.getAttribute('aria-valuenow'); await page.waitForTimeout(1500)
    assert.equal(await slider.getAttribute('aria-valuenow'), paused)
    await slider.press('End'); await slider.press('ArrowLeft')
    await page.getByRole('button', { name: 'Play the evening' }).click()
    await page.waitForFunction(() => document.querySelector('.wind-time-slide').getAttribute('aria-valuetext').startsWith('00:00'), null, { timeout: 4000 })
    await page.getByRole('button', { name: 'Play the evening' }).waitFor()
    await back.click()

    // ── with a stand open: its evening along the slider, and its verdict turning with it ──
    await page.locator('.map-pin[data-kind=stand]').click()
    const sheet = page.locator('.bsheet'); await sheet.getByText('For 18:36').waitFor(); await page.waitForTimeout(500)
    assert.match(await sheet.innerText(), /Wind is right/)
    const line = await page.evaluate(() => { const v = getComputedStyle(document.documentElement), p = document.createElement('i'); document.body.append(p); const rgb = (n) => { p.style.background = `var(${n})`; return getComputedStyle(p).backgroundColor }, good = rgb('--accent'), bad = rgb('--warn'); const out = [...document.querySelectorAll('.wind-time-verdict')].map((el) => { const c = getComputedStyle(el).backgroundColor; return c === good ? 'right' : c === bad ? 'wrong' : '-' }); p.remove(); return out })
    assert.deepEqual(line, ['right', '-', 'wrong'])
    assert.deepEqual(await clear(page), [])
    await slider.press('PageUp'); await slider.press('PageUp')
    await sheet.getByText('For 22:30').waitFor(); assert.match(await sheet.innerText(), /Wind is wrong[\s\S]*Cold air drains W/)
    assert.match(await slider.getAttribute('aria-valuetext'), /Cold air drains W/)
    const pin = await page.evaluate(() => { const p = document.querySelector('.map-pin[data-kind=stand] .map-pin-icon').getBoundingClientRect(); return document.elementFromPoint(p.x + p.width / 2, p.y + p.height / 2)?.closest('.map-pin')?.dataset.id })
    assert.equal(pin, 's1', 'the stand itself is in sight between the wind and the slider')
    await page.getByRole('button', { name: 'Close', exact: true }).last().click(); await sheet.waitFor({ state: 'detached' })
    assert.match(await hud.innerText(), /Calm at 22:30/, 'the map stays at the time chosen')

    // ── out of the way when the map is for something else ──
    await page.locator('.map-fabs--left button').first().click(); await slider.waitFor({ state: 'detached' })
    await page.locator('.map-fabs--left button').first().click(); await slider.waitFor()
    await page.getByRole('button', { name: 'Map type, layers and tools' }).click(); await slider.waitFor({ state: 'detached' })
    await page.getByRole('radio', { name: 'Activity' }).click(); await page.locator('.mode-bar').waitFor()
    assert.equal(await slider.count(), 0)

    // ── no signal: the evening the phone has ──
    assert.equal(net.evenings, 1, 'asked for once')
    net.down = true
    await page.goto(base + '/map'); await slider.waitFor({ timeout: 20000 })
    await slider.press('Home'); assert.match(await hud.innerText(), /Wind at 15:00/)

    // ── less motion: the same, without the slide ──
    await still.slider.waitFor(); await still.slider.press('End')
    assert.equal(await still.page.evaluate(() => getComputedStyle(document.querySelector('.wind-time-thumb')).transitionDuration), '0s')
    await still.page.waitForTimeout(100); assert.ok(near(await plumeWay(still.page, 'scent_carries'), 270, 20))

    // ── no evening to slide through (an older server, another night's copy), or nothing of
    //    the wind on the map: no slider, and tonight's map as it always was ──
    for (const o of [old, other, off]) { await o.hud.getByText('Wind at 18:36').waitFor(); await o.page.waitForTimeout(300); assert.equal(await o.slider.count(), 0) }

    // ── clear of everything on small phones, and on their side ──
    for (const [width, height, q] of [[320, 568, ''], [320, 568, '?stand=s1'], [844, 390, ''], [667, 375, '?stand=s1'], [1280, 800, '?stand=s1']]) {
      const o = await open({ width, height, q }); await o.slider.waitFor(); await o.page.waitForTimeout(700)
      assert.deepEqual(await clear(o.page), [], `${width}×${height}${q}`); await o.page.context().close()
    }
    assert.deepEqual(errors, [])
    console.log('PASS: the evening’s moments round the sit, the map of each, a plume swinging the short way, and the slider: at rest at the sit, by the keys, under a finger, played and paused, back again, a stand’s evening along it and its verdict turning with it, out of the way of the other tools, from the phone’s own copy with no signal, still for less motion, absent with no evening, and clear of every button on five screens.')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
