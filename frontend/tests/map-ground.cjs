// The ground on the map (map/safeGround.ts, map/ground.ts, map/useBedding.ts) and the wind
// bar over it (map/WindHud.tsx): the judged squares as two soft areas with no gap and no
// hard edge, hatched only where scent reaches bedding; an area's name lying inside it; and
// in the browser the bar folding its reasons out, the bedding that opens moving clear of
// its sheet, and the bedding a chosen stand's scent reaches lighting up.
const assert = require('node:assert/strict'), vm = require('node:vm'), { buildSync } = require('esbuild')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')

const load = (file) => { const ctx = { module: { exports: {} } }; vm.runInNewContext(buildSync({ entryPoints: [file], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' }).outputFiles[0].text, ctx); return ctx.module.exports }
const { safeField, reachStrips } = load('src/map/safeGround.ts'), { clockwise, heartOf } = load('src/map/ground.ts')

// ── safe ground: 12 by 10 squares, scent reaching bedding from the west half ──
const cells = []
for (let row = 0; row < 10; row++) for (let col = 0; col < 12; col++) cells.push({ lat: +(39.09 + row * .0009).toFixed(5), lon: +(-1.37 + col * .0012).toFixed(5), safe: col >= 6 })
{
  const f = safeField(cells), at = (lon, lat) => { const x = Math.floor((lon - f.west) / (f.east - f.west) * f.width), y = Math.floor((f.north - lat) / (f.north - f.south) * f.height); return { cover: f.cover[y * f.width + x], reach: f.reach[y * f.width + x] } }
  assert.ok(at(-1.3688, 39.0945).reach > .95 && at(-1.3580, 39.0945).reach < .05, 'each side keeps its answer')
  const border = at(-1.3634, 39.0945).reach
  assert.ok(border > .3 && border < .7, `between them it changes over (${border})`)
  // No sieve: between four squares the ground is as covered as on one.
  assert.ok(at(-1.3694, 39.09045).cover > .8 && at(-1.3640, 39.09495).cover > .97)
  assert.ok(at(f.west + 1e-5, 39.0945).cover < .2, 'it fades out at the edge')
  const strips = reachStrips(f)
  assert.ok(strips.length > 5)
  for (const s of strips) for (const [lon] of s.geometry.coordinates[0]) assert.ok(lon < -1.3630, 'no hatch on the safe side')
  assert.equal(reachStrips(safeField(cells.map(c => ({ ...c, safe: true })))).length, 0)
  // A square the server left out (no answer) stays bare ground.
  const hole = safeField(cells.filter(c => !(Math.abs(c.lon + 1.3592) < .0019 && Math.abs(c.lat - 39.0945) < .0014)))
  const y = Math.floor((hole.north - 39.0945) / (hole.north - hole.south) * hole.height), x = Math.floor((-1.3592 - hole.west) / (hole.east - hole.west) * hole.width)
  assert.ok(hole.cover[y * hole.width + x] < .2, 'nothing judged, nothing said')
  assert.equal(safeField([]), null); assert.equal(safeField(cells.slice(0, 1)), null); assert.equal(safeField([{ lat: NaN, lon: NaN, safe: true }]), null)
}
// ── an area's shape ──
{
  const ring = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4], [0, 0]], poly = (r) => ({ type: 'Polygon', coordinates: [r] })
  const plain = (v) => JSON.parse(JSON.stringify(v))
  assert.deepEqual(plain(clockwise(poly(ring))), plain(clockwise(poly([...ring].reverse()))), 'drawn either way round, lit on the same side')
  const [x, y] = heartOf(poly(ring))
  assert.ok(x > 0 && y > 0 && (x < 1 && y < 4 || y < 1 && x < 4), `the name of an L lies in the L (${x}, ${y})`)
  assert.equal(heartOf(poly([])), null)
}

;(async () => {
  const channel = process.env.PW_CHANNEL || '', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}), args: ['--enable-unsafe-swiftshader'] })
  const wind = (status, extra) => ({ status, source: 'synoptic', scent_bearing: 90, speed_kmh: 14, range_m: 780, half_deg: 20, text: '', ...extra })
  const zone = (id, name, lon, lat, r) => ({ id, name, kind: 'bedding', polygon: { type: 'Polygon', coordinates: [[[lon - r, lat - r], [lon + r, lat - r], [lon + r, lat + r], [lon - r, lat + r], [lon - r, lat - r]]] } })
  const data = {
    conditions: { wind_dir_deg: 270, wind_speed_kmh: 14, wind_at_local: '18:35' }, airflow: { source: 'synoptic', wind_dir_deg: 270, wind_speed_kmh: 14, text: 'Steady over the ridge.' }, cover_known: true,
    zones: [zone('z1', 'Pine cover', -1.3550, 39.0980, .0016), zone('z2', 'Low scrub', -1.3600, 39.0850, .0016)],
    stands: [['s1', 'Charca', 39.0930, wind('clean')], ['s2', 'Encinar', 39.0980, wind('scent_carries', { hit_zones: [{ zone_id: 'z1' }] })]].map(([id, name, lat, w]) => ({ id, name, lat, lon: -1.3615, approaches: [], claimed_tonight: false, wind: w })),
    safe_ground: { status: 'ok', cells }, routes: [], scent_range_m: 400, terrain_loaded: true,
  }
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const errors = []
  async function open(viewport, reducedMotion = 'no-preference', answer = data) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, reducedMotion, serviceWorkers: 'block' })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.stack || e.message))
    await page.addInitScript(() => { localStorage.setItem('gs_token', 'map-ground-fixture'); localStorage.setItem('gs_map_layers', JSON.stringify({ exposure: true })) })
    await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/, (r) => r.fulfill({ contentType: 'image/png', body: tile }))
    await page.route('**/api/**', (r) => {
      const path = new URL(r.request().url()).pathname
      const json = path === '/api/map/tonight' ? answer : path === '/api/map/cameras' ? [] : path === '/api/auth/me' ? { id: 'me', role: 'admin' } : undefined
      return json === undefined ? r.fulfill({ status: 404, json: { detail: 'Not Found' } }) : r.fulfill({ json })
    })
    await page.goto(base + '/map')
    await page.waitForFunction(() => window.__gsMap?.loaded() && document.querySelectorAll('.map-pin').length === 2, null, { timeout: 20000 })
    await page.waitForTimeout(700)
    return page
  }
  const box = (page, selector) => page.locator(selector).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } })
  const apart = (a, b) => a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t
  const shown = (page, id) => page.evaluate((i) => +getComputedStyle(document.querySelector(`.zone-tag[data-id="${i}"] > span`)).opacity, id)
  try {
    const [page, small, side, calm] = await Promise.all([open({ width: 390, height: 844 }), open({ width: 320, height: 568 }), open({ width: 740, height: 360 }), open({ width: 390, height: 844 }, 'reduce')])

    // The wind bar says it all closed, and folds the reasons out of itself.
    const bar = page.locator('.map-windbar')
    assert.match((await bar.innerText()).replace(/\s+/g, ' '), /18:35 From the west Scent goes east 14 ?km\/h/)
    assert.equal(await page.locator('.map-wind-strength .is-on').count(), 3)
    assert.equal(await page.getByText('Steady over the ridge.').isVisible(), false)
    await bar.click(); await page.waitForTimeout(400)
    assert.equal(await bar.getAttribute('aria-expanded'), 'true')
    assert.ok(await page.getByText('Steady over the ridge.').isVisible() && (await box(page, '#map-wind-more')).h > 80)
    await bar.click(); await page.waitForTimeout(400)
    assert.ok((await box(page, '#map-wind-more')).h < 1 && !await page.getByText('Steady over the ridge.').isVisible())

    // With the land known it has both speeds: down where you sit, and the forecast's.
    const field = { south: 39.08, west: -1.38, north: 39.11, east: -1.34, rows: 2, cols: 2, e: [60, 60, 60, 60], n: [0, 0, 0, 0], s: [0, 0, 0, 0] }
    const both = { ...data, wind_field: field, airflow: { ...data.airflow, ground_kmh: 6.4 } }, mixed = { ...both, cover_known: false, airflow: { ...both.airflow, split: true } }
    const [low, tiny, flat] = await Promise.all([open({ width: 390, height: 844 }, 'reduce', both), open({ width: 320, height: 568 }, 'reduce', mixed), open({ width: 740, height: 360 }, 'reduce', both)])
    const reads = async (p) => (await p.locator('.map-windbar').innerText()).replace(/\s+/g, ' ')
    assert.match(await reads(low), /18:35 From the west Scent goes east 6 ?km\/h Ground Forecast 14/)
    assert.match(await reads(tiny), /From the west Not everywhere 6 ?km\/h Ground Forecast 14/)
    assert.ok((await box(low, '.map-windbar')).h < 90 && (await box(tiny, '.map-windbar')).h < 90 && (await box(flat, '.map-windbar')).h < 64, 'both speeds, and no taller for it')
    for (const p of [low, tiny, flat]) {
      const [reading, speeds] = await Promise.all(['.map-wind-reading', '.map-wind-both'].map((s) => box(p, s)))
      assert.ok(apart(reading, speeds) && await p.evaluate(() => { const b = document.querySelector('.map-windbar'); return b.scrollWidth <= b.clientWidth }), `the words and the speeds side by side at ${p.viewportSize().width}`)
    }
    await low.locator('.map-windbar').click(); await low.getByText('The forecast’s 14 km/h is 10 m up.', { exact: false }).waitFor()
    assert.ok(await low.getByText('as a laser measured them', { exact: false }).isVisible())
    await tiny.locator('.map-windbar').click(); await tiny.getByText('all of it counts as brush', { exact: false }).waitFor()
    for (const p of [low, tiny, flat]) await p.context().close()

    // Nothing over the map lies on anything else, on a small phone and on one on its side.
    for (const p of [page, small, side]) {
      const parts = await Promise.all(['.wind-hud', '.map-fabs--right', '.map-fabs--left', '.map-scale', '.maplibregl-ctrl-attrib'].map((s) => box(p, s)))
      parts.forEach((a, i) => parts.slice(i + 1).forEach((b, j) => assert.ok(apart(a, b), `parts ${i} and ${i + 1 + j} at ${p.viewportSize().width}: ${JSON.stringify([a, b])}`)))
      for (const s of ['.map-windbar', '.map-fab-stack .map-fab', '.map-fabs--left .map-fab', '.maplibregl-ctrl-attrib-button']) { const b = await box(p, s); assert.ok(b.w >= 43.9 && b.h >= 43.9, `${s} is big enough for a glove`) }
    }
    assert.ok((await box(small, '.map-windbar')).h < 90, 'the words keep a line each')

    // The needle turns the short way with the map, and the compass lights up while it is turned.
    await page.evaluate(() => window.__gsMap.jumpTo({ bearing: 90 }))
    await page.waitForFunction(() => document.querySelector('.map-fab.is-turned') && document.querySelector('.wind-ring').style.transform === 'rotate(-90deg)' && document.querySelector('.wind-air').style.transform === 'rotate(0deg)')
    await page.evaluate(() => window.__gsMap.jumpTo({ bearing: 0 })); await page.waitForFunction(() => !document.querySelector('.map-fab.is-turned'))

    // Safe ground is one tint and one hatch, gone with its switch.
    assert.ok(await page.evaluate(() => !!window.__gsMap.getLayer('exposure-tint') && window.__gsMap.queryRenderedFeatures({ layers: ['exposure'] }).length > 0))

    // A bedding area has its name on it only where there is room.
    await page.evaluate(() => window.__gsMap.jumpTo({ center: [-1.355, 39.096], zoom: 15.5 })); await page.waitForTimeout(400)
    assert.equal(await shown(page, 'z1'), 1)
    await page.evaluate(() => window.__gsMap.jumpTo({ center: [-1.358, 39.0905], zoom: 13 })); await page.waitForTimeout(400)
    assert.equal(await shown(page, 'z1'), 0)

    // Opened, it is named, and it moves clear of its own sheet.
    const at = await page.evaluate(() => { const m = window.__gsMap, p = m.project([-1.36, 39.085]), r = m.getCanvas().getBoundingClientRect(); return [p.x + r.left, p.y + r.top] })
    await page.touchscreen.tap(...at)
    await page.locator('.bsheet[aria-label="Bedding: Low scrub"]').waitFor(); await page.waitForTimeout(700)
    assert.equal(await shown(page, 'z2'), 1); assert.equal(await shown(page, 'z1'), 0)
    const tag = await box(page, '.zone-tag[data-id="z2"]'), sheet = await box(page, '.bsheet'), hud = await box(page, '.wind-hud')
    assert.ok(tag.b < sheet.t && tag.t > hud.b, `between the wind and the sheet: ${JSON.stringify([hud, tag, sheet])}`)
    await page.getByRole('button', { name: 'Close', exact: true }).click()

    // A stand whose scent reaches bedding: that bedding, and no other, lights up.
    for (const p of [page, calm]) {
      await p.locator('.map-pin[aria-label*="Encinar"]').click(); await p.waitForTimeout(600)
      assert.deepEqual(await p.locator('.zone-tag.is-reached').evaluateAll((l) => l.map((e) => e.dataset.id)), ['z1'])
      assert.equal(await shown(p, 'z1'), 1)
      await p.locator('.map-pin[aria-label*="Charca"]').click(); await p.waitForTimeout(400)
      assert.equal(await p.locator('.zone-tag.is-reached').count(), 0, 'none for a stand whose scent goes clear')
    }
    // Less motion asked for: nothing on the map moves by itself.
    assert.deepEqual(await calm.evaluate(() => document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations === Infinity).map((a) => a.animationName)), [])
    assert.deepEqual(errors, [])
    console.log('PASS: safe ground as two soft areas (its border, no gaps, no answer left bare, hatch on one side), an area’s name inside it, the wind bar folding, nothing overlapping at 390, 320 and on its side, bedding named and clear of its sheet, lit when a stand’s scent reaches it, still for less motion.')
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
