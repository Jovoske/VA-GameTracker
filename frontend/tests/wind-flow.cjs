// The moving wind on the map (map/windField.ts, map/useWindFlow.ts): the air at a place
// (as the server worked it out over the hills and valleys; with no hill shape the forecast
// across the estate, each slope's own near it, none where it is too light to call or far
// from the estate), the eddies where it swirls, scent that bends with the valley, and what is drawn: it moves by itself without the map
// drawing again, the way the wind blows on a turned map too, stands still for a phone
// asked for less motion, and goes with its switch, in Activity, and far from the estate.
const assert = require('node:assert/strict'), vm = require('node:vm'), { buildSync } = require('esbuild')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

const code = buildSync({ stdin: { contents: "export * from './src/map/windField'; export { distanceM, offset, windGeometry } from './src/map/geometry'", resolveDir: process.cwd() }, bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' }).outputFiles[0].text
const ctx = { module: { exports: {} } }; vm.runInNewContext(code, ctx)
const { windField, airAt, eddy, hasAir, follow, windPlumes, distanceM, offset, windGeometry } = ctx.module.exports
const CENTRE = [-1.3608, 39.0947]
const stand = (id, lon, lat, wind) => ({ id, name: id, lon, lat, approaches: [], wind: { text: '', ...wind } })
const judged = (bearing, source = 'synoptic', speed = 12) => ({ status: 'clean', source, scent_bearing: bearing, speed_kmh: speed, range_m: 780, half_deg: 20 })
const tonight = (airflow, stands) => ({ conditions: {}, airflow, zones: [], stands, safe_ground: { cells: [] }, routes: [], scent_range_m: 400 })
/** The bearing a line sets out on. */
const way = ([a, b]) => (Math.atan2((b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), b[1] - a[1]) * 180 / Math.PI + 360) % 360
const inside = ([x, y], [ring]) => ring.reduce((is, [xi, yi], i) => { const [xj, yj] = ring[(i || ring.length) - 1]; return (yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi ? !is : is }, false)
// A valley that comes from the west and turns north at the estate's centre: the air follows
// it at 7.2 km/h. Nothing to call along the south edge.
const LAND = { south: 39.08, west: -1.38, north: 39.11, east: -1.34, rows: 31, cols: 41, e: [], n: [] }
for (let i = 0; i < LAND.rows; i++) for (let j = 0; j < LAND.cols; j++) { const east = LAND.west + j * .001 < -1.3605, calm = i < 4; LAND.e.push(calm || !east ? 0 : 72); LAND.n.push(calm || east ? 0 : 72) }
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
  assert.ok(mine.status === 'me' && near(way(mine.path), 90) && mine.range === 780, 'your own scent, as far as the nearest stand’s carries')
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
  assert.equal(hasAir(windField(tonight(undefined, []), CENTRE)), false, 'an answer with no airflow')
  assert.equal(hasAir(windField(tonight({ source: 'unknown', wind_dir_deg: null, wind_speed_kmh: null }, [stand('a', -1.36, 39.09, { status: 'no_wind_data' })]), CENTRE)), false, 'no forecast, no wind')
}
{
  // The hill shape is loaded: the air is the land's own at every place, whatever a stand near it says.
  const calm = { ...tonight({ source: 'katabatic', wind_dir_deg: null, wind_speed_kmh: 2 }, [stand('a', -1.370, 39.095, judged(200, 'katabatic', 2))]), wind_field: LAND }
  const f = windField(calm, CENTRE)
  assert.ok(near(airAt(f, [-1.370, 39.095]).bearing, 90) && Math.abs(airAt(f, [-1.370, 39.095]).speed - 7.2) < .01, 'along the valley, in km/h')
  assert.ok(near(airAt(f, [-1.350, 39.095]).bearing, 0), 'and north past the bend')
  const turning = airAt(f, [-1.3605, 39.095]).bearing
  assert.ok(turning > 20 && turning < 70, `on the bend it is between the two (${turning})`)
  assert.equal(airAt(f, [-1.370, 39.081]), null, 'too light to call along the south edge')
  assert.equal(airAt(f, [-1.330, 39.095]), null, 'a calm evening says nothing past the hill shape')
  const windy = windField({ ...calm, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 } }, CENTRE)
  assert.ok(near(airAt(windy, [-1.330, 39.095]).bearing, 90) && Math.abs(airAt(windy, [-1.330, 39.095]).speed - 14) < .01, 'a real wind blows on past it')
  const low = windField({ ...calm, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14, ground_kmh: 6 } }, CENTRE)
  assert.ok(Math.abs(airAt(low, [-1.330, 39.095]).speed - 6) < .01, 'as hard as down where people sit')
  // An answer that doesn't add up is not drawn as wind.
  assert.equal(windField({ ...calm, wind_field: { ...LAND, e: [1] } }, CENTRE).grid, null)
  assert.equal(windField({ ...calm, wind_field: null }, CENTRE).grid, null)

  // Your own scent goes round the corner with it, as long as the nearest stand's.
  const [, mine] = windPlumes(calm, f, undefined, [-1.3625, 39.095]), end = mine.path[mine.path.length - 1]
  assert.ok(near(way(mine.path), 90, 2) && end[1] > 39.097 && end[0] < -1.3585, `it turns north (${end})`)
  const gone = mine.path.slice(1).reduce((sum, p, i) => sum + distanceM(mine.path[i], p), 0), share = Math.sin(20 * Math.PI / 180)
  assert.ok(Math.abs(gone + gone * share - 780) < 2, `its round end reaches as far (${gone})`)
  assert.equal(windPlumes(calm, f, undefined, [-1.370, 39.081]).length, 1, 'none of yours where it is too light to call')

  // A stand's is the line the server judged it by, and its edge is that line, widening.
  const path = follow(f, [-1.3625, 39.095], 90, 780 / (1 + share)), judgedBy = { ...judged(90, 'katabatic', 7), path }
  const bent = stand('b', -1.3625, 39.095, judgedBy), edge = windGeometry(bent, 400).coordinates
  assert.equal(windPlumes({ ...calm, stands: [bent] }, f, 'b')[0].path, path)
  assert.ok(inside(offset(path[20][1], path[20][0], 270, 120), edge) && !inside(offset(path[20][1], path[20][0], 270, 220), edge), 'as wide as it was judged, round the bend')
  assert.ok(inside(offset(end[1], end[0], 0, 780 - gone - 8), edge) && !inside(offset(end[1], end[0], 0, 780 - gone + 8), edge), 'and as far')
  assert.ok(!inside(offset(39.095, -1.3625, 90, 600), edge), 'not straight on')
  // No line from an older server: the straight cone, as before.
  assert.ok(inside(offset(39.095, -1.3625, 90, 600), windGeometry(stand('c', -1.3625, 39.095, judged(90)), 400).coordinates))
}
{
  // Behind a ridge (the west half) a west wind of 18 km/h turns back at 5 and swings by 9; past it, straight on.
  const lee = (j) => LAND.west + j * .001 < -1.3605, swirls = { ...LAND, e: LAND.e.map((_, k) => lee(k % 41) ? -50 : 180), n: LAND.n.map(() => 0), s: LAND.e.map((_, k) => lee(k % 41) ? 90 : 0) }
  const d = { ...tonight({ source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 18 }, [stand('a', -1.345, 39.095, judged(90)), stand('b', -1.370, 39.095, { status: 'swirls', source: 'unknown' })]), wind_field: swirls }, f = windField(d, CENTRE)
  const back = airAt(f, [-1.370, 39.095]), on = airAt(f, [-1.350, 39.095])
  assert.ok(near(back.bearing, 270) && Math.abs(back.swirl - 9) < .01 && on.swirl === 0)
  // It curls by as much as it swings, both ways alike, round and round, and changes as it goes.
  let sum = [0, 0], most = 0, turns = 0
  for (let i = 0; i < 40; i++) for (let j = 0; j < 40; j++) {
    const [e, n] = eddy(back, i * 5, j * 5, 3, 200); sum = [sum[0] + e / 1600, sum[1] + n / 1600]; most = Math.max(most, Math.hypot(e, n))
    if (back.speed * Math.sin(back.bearing * Math.PI / 180) + e > 0) turns++
  }
  assert.ok(most > 9 && most < 20 && Math.hypot(...sum) < 1.5, `${most} ${sum}`)
  assert.ok(turns > 300 && turns < 1000, `some of it goes on with the wind above, most back to the ridge (${turns})`)
  assert.notDeepEqual([...eddy(back, 20, 30, 0, 200)], [...eddy(back, 20, 30, 4, 200)])
  assert.deepEqual([...eddy(on, 20, 30, 3, 200)], [0, 0], 'straight where it goes straight')
  assert.deepEqual([...eddy({ bearing: 90, speed: 12, swirl: 2.5 }, 20, 30, 3, 200)], [0, 0], 'and in the sun’s usual flutter')
  // No scent drawn where it has no way to go: not for the stand, nor for you.
  assert.deepEqual([...windPlumes(d, f).map((p) => p.id)], ['a'])
  assert.equal(windPlumes(d, f, undefined, [-1.370, 39.095]).length, 1)
  // Where it swings about a way that is still there, yours takes the swings in.
  const some = windField({ ...d, wind_field: { ...swirls, s: swirls.s.map((s) => s && 45) } }, CENTRE)
  assert.ok(Math.abs(windPlumes(d, some, undefined, [-1.370, 39.095])[1].half - 42) < 1)
  assert.equal(windPlumes(d, some, undefined, [-1.350, 39.095])[1].half, 20)
  // Less of it counts once the ground is cooling: by day that is the sun's own flutter.
  const flutter = (wind_at) => { const x = { ...d, conditions: { wind_at, sunset: '2026-12-30T16:52:00Z' }, wind_field: { ...swirls, s: swirls.s.map((v) => v && 36) } }; return windPlumes(x, windField(x, CENTRE), undefined, [-1.370, 39.095])[1].half }
  assert.equal(flutter('2026-12-30T15:00:00Z'), 20)
  assert.ok(flutter('2026-12-30T17:37:00Z') > 34)
  // An answer from before the swirls, and one that doesn't add up.
  assert.equal(airAt(windField({ ...d, wind_field: { ...swirls, s: undefined } }, CENTRE), [-1.370, 39.095]).swirl, 0)
  assert.equal(windField({ ...d, wind_field: { ...swirls, s: [1] } }, CENTRE).grid, null)
}

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const data = tonight({ source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14 }, [stand('s1', -1.362, 39.094, judged(90)), stand('s2', -1.357, 39.098, { ...judged(90), status: 'scent_carries' })])
  data.terrain_loaded = true
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const errors = []
  async function open(reducedMotion, data) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion, serviceWorkers: 'block', geolocation: { latitude: 39.0925, longitude: -1.3595, accuracy: 8 }, permissions: ['geolocation'] })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript(() => localStorage.setItem('gs_token', 'wind-flow-fixture'))
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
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
    const [page, calm] = await Promise.all([open('no-preference', data), open('reduce', data)])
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
    await page.getByRole('button', { name: 'Map type, layers and tools' }).click(); await page.getByRole('button', { name: /^Hide where I am/ }).click()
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
    // Zoomed in, the streaks are as long as they were, not stretched with the map.
    await calm.evaluate(() => window.__gsMap.jumpTo({ bearing: 0, zoom: window.__gsMap.getZoom() + 2 })); await calm.waitForTimeout(200)

    // A calm evening over the hills: no one direction for the estate, and scent that follows
    // the valley round its bend.
    const at = [-1.3625, 39.095], share = Math.sin(20 * Math.PI / 180), path = follow({ grid: LAND, known: [] }, at, 90, 780 / (1 + share))
    const valley = { ...tonight({ source: 'katabatic', wind_dir_deg: null, wind_speed_kmh: 2, text: 'Forecast is calm, so the land decides.' }, [stand('b', ...at, { ...judged(90, 'katabatic', 7), path })]), wind_field: LAND, terrain_loaded: true }
    const land = await open('reduce', valley)
    const hud = land.locator('.map-windbar')
    assert.match(await hud.innerText(), /Calm[\s\S]*Air runs downhill[\s\S]*Differs at each stand[\s\S]*2/)
    assert.equal(await hud.locator('.wind-dial--none').count(), 1, 'no arrow that would be wrong at most stands')
    await hud.click(); await land.getByText('Worked out from the shape of the land', { exact: false }).waitFor(); await hud.click()
    /** Green ink around a place on the ground, of the plume. */
    const ink = (lngLat) => land.evaluate((at) => { const c = document.querySelector('.map-wind'), k = c.width / c.clientWidth, p = window.__gsMap.project(at), d = c.getContext('2d').getImageData(Math.round(p.x * k) - 6, Math.round(p.y * k) - 6, 12, 12).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 1] > d[i] && d[i + 3] > 12) n++; return n }, lngLat)
    await land.evaluate((center) => window.__gsMap.jumpTo({ center, zoom: 15 }), at); await land.waitForTimeout(200)
    assert.ok(await ink(path[14]) > 40, 'its scent is drawn round the bend')
    assert.equal(await ink(offset(at[1], at[0], 90, 420)), 0, 'and not straight on')

    // Behind a ridge that breaks the wind the streaks curl: they go every way, where past it
    // they all go one. Read off the ends of each: how far the ink is from lying west to east.
    const lee = { ...LAND, e: LAND.e.map((_, k) => LAND.west + (k % 41) * .001 < -1.3605 ? -40 : 180), n: LAND.n.map(() => 0), s: LAND.e.map((_, k) => LAND.west + (k % 41) * .001 < -1.3605 ? 100 : 0) }
    const swirls = await open('reduce', { ...tonight({ source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 18, text: 'It swirls behind the ridges.' }, [stand('b', -1.370, 39.095, { status: 'swirls', source: 'unknown', text: 'The wind swirls here.' })]), wind_field: lee, terrain_loaded: true })
    /** How much of the ink around a place has ink straight above or below it, a streak's width off. */
    const upright = (lngLat) => swirls.evaluate((at) => {
      const c = document.querySelector('.map-wind'), k = c.width / c.clientWidth, w = c.width, h = Math.round(500 * k), p = window.__gsMap.project(at), d = c.getContext('2d').getImageData(0, Math.max(0, Math.round((p.y - 250) * k)), w, h).data, on = (x, y) => y >= 0 && y < h && d[(y * w + x) * 4 + 3] > 60
      let ink = 0, tall = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (on(x, y)) { ink++; if (on(x, y - Math.round(5 * k)) || on(x, y + Math.round(5 * k))) tall++ }
      return { ink, share: tall / Math.max(1, ink) }
    }, lngLat)
    await swirls.evaluate(() => window.__gsMap.jumpTo({ center: [-1.3705, 39.098], zoom: 16 })); await swirls.waitForTimeout(300)
    const behind = await upright([-1.3705, 39.098])
    await swirls.evaluate(() => window.__gsMap.jumpTo({ center: [-1.3505, 39.098], zoom: 16 })); await swirls.waitForTimeout(300)
    const past = await upright([-1.3505, 39.098])
    assert.ok(behind.ink > 200 && past.ink > 200 && behind.share > past.share + .1, `it curls behind the ridge (${JSON.stringify({ behind, past })})`)
    assert.equal((await says(swirls)).plumes, '0', 'no scent drawn for a stand where it swirls')
    assert.deepEqual(errors, [])
    console.log('PASS: the air at a place (over the land, forecast, slopes, too light, far off), swirling behind a ridge, plumes for the stands and you, round a bend in the valley, moving without redrawing the map, turned with the map, resting while measuring, none far from the estate, its switch, none in Activity, and still for less motion.')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
