// What Tonight gives to look at, against fixtures. On the card: a photo of each of the
// last three visits of the plan's animal at the best spot, the one that shows the animals
// best and close enough to see them, room held while they come, none
// when there is nothing to show, the phone's own copy with no signal; a tap opens the
// viewer over the plan and leaves the plan as it was. Under Sunset, how far off it is.
// Places in the lists open their photos and leave Photos' own filter alone. "Play last
// night" by day only, with the night's visits. The replay it opens is in map-activity.cjs.
// Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const assert = require('node:assert/strict')

const channel = process.env.PW_CHANNEL ?? 'msedge', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
// Wednesday 30 December 2026 on the estate's clock, sunset at 17:51.
const day = (hhmm, date = 30) => new Date(`2026-12-${String(date).padStart(2, '0')}T${hhmm}+01:00`).toISOString()
const NOON = day('13:39:00'), SUNSET = day('17:51:00')
const shot = (id, when, species_id = 'wild_boar', camera = 'c1', notes_count = 0) => ({ image_id: id, file_url: `/api/images/${id}/file`, captured_at: when, camera: camera === 'c1' ? 'Charca' : 'Encinar', camera_id: camera, label: species_id === 'wild_boar' ? 'Wild boar' : 'Stag', species_id, group_size: 1, notes_count, fixed_by: null })
// Newest first. Last night at 21:14 three photos and at 19:30 one; Monday night four
// photos within the hour; a visit of the 12th, one too many for the row.
const boar = [
  shot('a3', day('21:14:10', 29)), shot('a2', day('21:14:05', 29)), shot('a1', day('21:14:00', 29), 'wild_boar', 'c1', 1),
  shot('b1', day('19:30:00', 29)),
  shot('m4', day('02:51:00', 29)), shot('m3', day('02:20:00', 29)), shot('m2', day('01:45:00', 29)), shot('m1', day('01:10:00', 29)),
  shot('o1', day('23:05:00', 12)),
]
const stags = [shot('s1', day('06:40:00', 27), 'red_deer', 'c2'), shot('s0', day('22:10:00', 11), 'red_deer', 'c2')]
const win = { start_hour: 21, end_hour: 0, start: '21:15', end: '00:15' }
const spot = (id, name, species_id) => ({ camera_id: id, camera: name, species_id, species: species_id === 'wild_boar' ? 'Wild boar' : 'Red deer' })
const C1 = spot('c1', 'Charca', 'wild_boar'), C2 = spot('c2', 'Encinar', 'red_deer')
const plan = (best = C1, more = {}) => {
  const other = best === C1 ? C2 : C1, seen = { nights_present: 9, active_nights: 14 }
  return {
    verdict: 'BEST_ODDS', recommended: { ...best, ...seen, runner_up: null, probability: 0.7, best_window: win, classes: [], reason: `${best.species} seen on 9 of the last 14 nights.`, caveat: '' },
    conditions: { moon_phase: 'Full Moon', moon_illum: 71, darkness_minutes: 840, wind_dir_deg: 315, wind_speed_kmh: 12, sunset: SUNSET, sunset_local: '17:51' },
    where: [best, other].map((x) => ({ ...x, ...seen, verdict: 'WORTH_A_LOOK', probability: 0.5, best_window: win, classes: [{ label: x.species, visits: 4 }] })),
    // The next best spots come without the animal's id.
    alternates: [{ camera_id: other.camera_id, camera: other.camera, species: other.species, verdict: 'WORTH_A_LOOK', ...seen }],
    overall: [{ ...C2, nights_present: 75, active_nights: 133 }], alerts: [], lately_nights: 14, nights_of_data: 90, ...more,
  }
}
const SPECIES = [{ id: 'wild_boar', common_name: 'Wild boar', huntable: true, detections: 9 }, { id: 'red_deer', common_name: 'Red deer', huntable: true, detections: 4 }]
const photo = (width, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#6b4"/></svg>`

;(async () => {
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) })
  const errors = []
  /** A phone at `at` on the estate's clock. `net` answers: what the server says to each address, and `down` for no signal. */
  async function phone({ at = NOON, answers = {}, saved = {}, role = 'member' } = {}) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', hasTouch: true, timezoneId: 'Europe/Madrid', locale: 'en-GB' })
    const page = await context.newPage()
    const net = page.net = { asked: [], down: false, hold: {}, shape: () => [320, 240], answers: { '/forecast/tonight': () => plan(), '/photos': (q) => (q.get('cameras') === 'c2' ? stags : boar), '/map/replay/nights': () => [{ night: '2026-12-29', visits: 11, so_far: false }], ...answers } }
    await page.clock.install({ time: new Date(at) })
    await page.addInitScript((kept) => {
      localStorage.setItem('gs_token', 'tonight-visits-fixture')
      for (const [k, v] of Object.entries(kept)) if (localStorage.getItem(k) === null && !sessionStorage.getItem('seeded')) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v))
      sessionStorage.setItem('seeded', '1')
    }, saved)
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/api/**', async (route) => {
      const u = new URL(route.request().url()), path = u.pathname.slice(4)
      net.asked.push(path + u.search)
      if (net.down) return route.abort('internetdisconnected')
      const picture = /^\/images\/([^/]+)\/(thumb|file)$/.exec(path)
      if (picture) return route.fulfill({ contentType: 'image/svg+xml', body: photo(...net.shape(picture[1])) })
      if (path.endsWith('/notes')) return route.fulfill({ json: { image_id: 'x', can_add: true, notes: [] } })
      if (net.hold[path]) await net.hold[path]
      const said = net.answers[path] ? net.answers[path](u.searchParams)
        : path === '/auth/me' ? { id: 'me', email: 'me@x.es', role } : path === '/species' ? SPECIES
          : path === '/photos/filters' ? { species: SPECIES.map((s) => ({ ...s, count: s.detections })), cameras: [{ id: 'c1', name: 'Charca', count: 9 }, { id: 'c2', name: 'Encinar', count: 4 }] }
            : path === '/photos/highlights' ? { items: [] } : ['/alerts', '/stands', '/sits', '/harvests/asks'].includes(path) ? [] : path === '/sits/mine' ? { live: [], to_report: [] } : undefined
      if (said === undefined || said === 500) return route.fulfill({ status: said ?? 404, json: { detail: 'Not Found' } })
      return route.fulfill({ json: path === '/photos' ? { items: said, next_before: null, next_before_id: null } : said })
    })
    page.open = async () => { await page.goto(base + '/'); await page.locator('.tn-place').waitFor() }
    return page
  }
  const held = () => { let go; const wait = new Promise((r) => { go = r }); return { wait, go } }
  const tiles = (page) => page.locator('.tn-last li .tn-last-tile')
  const idIn = async (img) => /images\/([^/]+)\//.exec(await img.getAttribute('src'))[1]
  const ids = async (page) => Promise.all((await tiles(page).locator('img').all()).map(idIn))
  const seenAt = async (page) => (await tiles(page).allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim())
  const height = async (page) => Math.round((await page.locator('.tn-hero').boundingBox()).height)
  const sunset = (page) => page.locator('.tn-figures .stat', { hasText: 'Sunset' }).innerText()
  const gone = (page, sel, why) => page.waitForFunction((s) => !document.querySelector(s), sel, { timeout: 8000 }).catch(() => assert.fail(why))

  async function theRow() {
    const page = await phone(), list = held()
    page.net.hold['/photos'] = list.wait
    await page.open()
    await page.locator('.tn-last .skeleton').first().waitFor()
    const before = await height(page)
    list.go()
    await tiles(page).nth(2).waitFor()
    assert.equal(await height(page), before, 'the card keeps its height as the photos come')
    assert.ok(page.net.asked.includes('/photos?cameras=c1&species=wild_boar&limit=60&checked=true'), 'the plan’s animal at the plan’s camera')
    // Three visits, not three photos, each by a photo from the middle of it.
    assert.deepEqual(await ids(page), ['a2', 'b1', 'm2'])
    assert.deepEqual(await seenAt(page), ['1 team note Last night 21:14', 'Last night 19:30', 'Mon night 01:45'], 'the hours after midnight are the night before’s')
    assert.equal(await tiles(page).first().getAttribute('aria-label'), 'Wild boar, last night 21:14. Open photo.')

    // A tap: the viewer over the plan, on the whole list, where the visit plays.
    // Where the page is at the tap itself: on a slow machine Playwright's click scrolls the tile about before it presses.
    await page.evaluate(() => { window.scrollTo(0, 120); addEventListener('pointerdown', () => { window.tappedAt = Math.round(scrollY) }, { capture: true, once: true }) })
    await tiles(page).first().click()
    await page.locator('.ov.lb[data-open="true"]').waitFor()
    assert.equal(new URL(page.url()).pathname, '/')
    assert.equal(await page.locator('.lb-count > :not([data-off])').innerText(), '2 of 9')
    assert.equal(await page.getByRole('button', { name: 'Play the 3 photos of this visit' }).count(), 1)
    // A new plan names another spot meanwhile: the photo being looked at stays.
    page.net.answers['/forecast/tonight'] = () => plan(C2)
    await page.clock.fastForward('16:00')
    await page.locator('.tn-place', { hasText: 'Encinar' }).waitFor({ state: 'attached' })
    assert.equal(await page.locator('.lb-count > :not([data-off])').innerText(), '2 of 9')
    await page.getByRole('button', { name: 'Back to tonight’s plan' }).click()
    await page.locator('.ov.lb').waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => [Math.round(scrollY), typeof window.tappedAt]), [await page.evaluate(() => window.tappedAt), 'number'], 'the plan is where it was')
    await page.waitForFunction(() => document.querySelectorAll('.tn-last li').length === 2)
    assert.deepEqual(await seenAt(page), ['Sunday 06:40', '11 Dec 22:10'], 'and shows the new spot’s visits')
  }

  // Which photo stands for a visit, and how close: the most animals, then the biggest, and
  // the part of the photo they are in, also in a squarer photo than the tile. A photo whose
  // animals have no known place is whole.
  async function closeUp() {
    const at = (id, animal_box, group_size = 1) => ({ ...boar.find((p) => p.image_id === id), animal_box, group_size })
    const [edge, wide, two] = [[0, 0.444, 0.15, 0.2], [0.1, 0.2, 0.7, 0.6], [0.5, 0.75, 0.3, 0.2]]
    const page = await phone({ answers: { '/photos': () => [
      at('a3', wide), at('a2', edge), at('a1', two, 2), at('b1', null),
      at('m4', edge), at('m3', edge), at('m2', [0.4, 0.4, 0.05, 0.1]), at('m1', edge),
    ] } })
    page.net.shape = (id) => (id === 'm3' ? [320, 180] : [320, 240])
    await page.open(); await tiles(page).nth(2).waitFor()
    assert.deepEqual(await ids(page), ['a1', 'b1', 'm3'])
    await page.waitForFunction(() => [...document.querySelectorAll('.tn-last img')].every((i) => i.naturalWidth))
    // Where the photo itself is drawn, in parts of its tile.
    const [pair, whole, deer] = await tiles(page).evaluateAll((els) => els.map((el) => {
      const tile = el.querySelector('.tn-last-photo').getBoundingClientRect(), img = el.querySelector('img'), r = img.getBoundingClientRect(), css = getComputedStyle(img)
      const k = Math[css.objectFit === 'cover' ? 'max' : 'min'](r.width / img.naturalWidth, r.height / img.naturalHeight), [px, py] = css.objectPosition.split(' ').map((x) => parseFloat(x) / 100)
      const w = img.naturalWidth * k, h = img.naturalHeight * k
      return { left: (r.left + (r.width - w) * px - tile.left) / tile.width, top: (r.top + (r.height - h) * py - tile.top) / tile.height, width: w / tile.width, height: h / tile.height }
    }))
    const near = (a, b) => Math.abs(a - b) < 0.02
    assert.ok(near(whole.left, 0.125) && near(whole.top, 0) && near(whole.width, 0.75) && near(whole.height, 1), `whole: ${JSON.stringify(whole)}`)
    for (const [what, p, [x, y, w, h], times] of [['at the edge', deer, edge, 2.5], ['low in a squarer photo', pair, two, 1 / 0.45]]) {
      assert.ok(near(p.width, times), `${what}: ${JSON.stringify(p)}`)
      assert.ok(p.left < 0.01 && p.top < 0.01 && p.left + p.width > 0.99 && p.top + p.height > 0.99, `${what}: the photo fills the tile`)
      const [l, t] = [p.left + x * p.width, p.top + y * p.height]
      assert.ok(l > -0.01 && t > -0.01 && l + w * p.width < 1.01 && t + h * p.height < 1.01, `${what}: all of the animal is in it`)
    }
    // Two and a half times at most, however small; not at all where it already fills the photo.
    for (const [what, box, times] of [['a speck', [0.5, 0.5, 0.01, 0.01], 2.5], ['close by', wide, 1]]) {
      page.net.answers['/photos'] = () => [at('b1', box)]
      await page.reload() // the phone's copy first, then what the server says now
      await page.waitForFunction((n) => { const all = document.querySelectorAll('.tn-last li img'); return all.length === 1 && new DOMMatrix(getComputedStyle(all[0]).transform).a === n }, times, { timeout: 8000 }).catch(() => assert.fail(`${what}: not ${times} times closer`))
    }
  }

  async function nothingToShow() {
    // No visit, a server that says no, no signal and nothing kept: no row, and nothing about it either.
    await Promise.all([[() => [], 'no photos'], [() => 500, 'a failing list']].map(async ([say, what]) => {
      const page = await phone({ answers: { '/photos': say } })
      await page.open(); await gone(page, '.tn-last', `${what} leaves no row`)
      assert.equal(await page.locator('.tn-verdict [role=alert]').count(), 0, what)
      await page.context().close()
    }))
    // A plan kept from before places had an id: nothing to ask for, and rows that go nowhere are no links.
    const old = await phone({ answers: { '/forecast/tonight': () => JSON.parse(JSON.stringify(plan(), (k, v) => (k === 'camera_id' || k === 'species_id' ? undefined : v))) } })
    await old.open()
    assert.equal(await old.locator('.tn-last').count(), 0)
    assert.equal(await old.locator('.tn-places a').count(), 0)
    assert.match(await old.locator('.tn-places').first().innerText(), /Encinar/)
  }

  async function noSignal() {
    // Kept on the phone: this spot's list, one asked for three weeks ago, one of last week, and another page's.
    const kept = (cameras, date) => [`gs_cache:/photos?cameras=${cameras}&species=wild_boar&limit=60&checked=true`, { data: { items: boar }, at: day('12:00:00', date) }]
    const page = await phone({ saved: Object.fromEntries([['gs_cache:/forecast/tonight', { data: plan(), at: day('12:00:00') }], kept('c1', 30), kept('c8', 9), kept('c9', 23), ['gs_cache:/stands', { data: [], at: day('12:00:00', 1) }]]) })
    const have = () => page.evaluate(() => Object.keys(localStorage).filter((k) => /^gs_cache:\/(photos|stands)/.test(k)).map((k) => /cameras=(\w+)|stands/.exec(k)[1] ?? 'stands').sort())
    page.net.down = true
    await page.open()
    assert.deepEqual(await ids(page), ['a2', 'b1', 'm2'], 'the phone’s copy, with the plan')
    await gone(page, '.tn-play', 'no signal: no night to play')
    assert.deepEqual(await have(), ['c1', 'c8', 'c9', 'stands'])
    // Back in reach: the plan has the line to itself, then the photos are asked for, once.
    page.net.down = false; page.net.asked.length = 0
    const slow = held(); page.net.hold['/forecast/tonight'] = slow.wait
    await page.reload(); await tiles(page).nth(2).waitFor(); await page.waitForTimeout(400)
    const lists = () => page.net.asked.filter((x) => x.startsWith('/photos?')).length
    assert.equal(lists(), 0, 'the plan first')
    await Promise.all([page.waitForResponse((r) => r.url().includes('/photos?cameras=c1')), slow.go()]); await page.waitForTimeout(400)
    assert.equal(lists(), 1)
    await page.waitForFunction(() => !Object.keys(localStorage).some((k) => k.includes('cameras=c8')))
    assert.deepEqual(await have(), ['c1', 'c9', 'stands'], 'a spot nobody asked about for two weeks is let go of, and nothing else')
  }

  async function untilSunset() {
    const page = await phone()
    await page.open()
    assert.match(await sunset(page), /17:51\s+in 4 h 12 min$/)
    await page.clock.fastForward('01:00'); await page.waitForFunction(() => /in 4 h 1[01] min/.test(document.querySelector('.tn-figures').textContent))
    for (const [at, words] of [['16:51:00', /in 1 h$/], ['17:20:00', /in 31 min$/], ['18:33:00', /42 min ago$/], ['20:30:00', /17:51$/]]) {
      const later = await phone({ at: day(at) })
      await later.open(); assert.match((await sunset(later)).trim(), words, at); await later.context().close()
    }
    // A plan from the night before is not about this sunset.
    const old = await phone({ saved: { 'gs_cache:/forecast/tonight': { data: plan(), at: day('20:00:00', 29) } } })
    old.net.down = true; await old.open()
    assert.match((await sunset(old)).trim(), /17:51$/)
  }

  async function places() {
    const page = await phone({ saved: { 'gs.photos.pick': { species: ['wild_boar'], cameras: [] } } })
    await page.open()
    await page.getByText('All cameras tonight').click()
    const to = (await page.locator('.tn-places a').evaluateAll((as) => as.map((a) => a.getAttribute('href'))))
    assert.deepEqual(to, ['/photos?camera=c2&species=red_deer', '/photos?camera=c2&species=red_deer', '/photos?camera=c1&species=wild_boar', '/photos?camera=c2&species=red_deer'], 'next best, over the year, every camera')
    await page.locator('.tn-places a').first().click()
    await page.locator('.photos-tile').nth(1).waitFor()
    assert.ok(page.net.asked.some((x) => /^\/photos\?.*species=red_deer.*cameras=c2/.test(x)), 'that animal at that camera')
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('gs.photos.pick'))), { species: ['wild_boar'], cameras: [] }, 'Photos keeps the filter it had')
    await page.goBack(); await page.locator('.tn-place').waitFor()
  }

  async function playLastNight() {
    const page = await phone(), list = held()
    page.net.hold['/map/replay/nights'] = list.wait
    await page.open()
    const below = async () => Math.round((await page.locator('.tn-sect').first().boundingBox()).y)
    await page.locator('.tn-play-wait').waitFor(); const was = await below()
    list.go(); await page.locator('.tn-play a').waitFor()
    assert.equal(await below(), was, 'nothing moves as the row comes')
    assert.equal(await page.locator('.tn-play a').innerText().then((x) => x.replace(/\s+/g, ' ')), 'Play last night 11 visits, hour by hour on the map')
    assert.equal(await page.locator('.tn-play a').getAttribute('href'), '/map?view=replay&play=1')
    await Promise.all([
      ['nothing came', { answers: { '/map/replay/nights': () => [{ night: '2026-12-29', visits: 0 }] } }],
      ['the newest night is an older one', { answers: { '/map/replay/nights': () => [{ night: '2026-12-28', visits: 4 }] } }],
      ['the list failed', { answers: { '/map/replay/nights': () => 500 } }],
      ['evening', { at: day('18:05:00') }], ['small hours', { at: day('02:00:00', 31) }],
    ].map(async ([what, how]) => {
      const p = await phone(how)
      await p.open(); await gone(p, '.tn-play', `${what}: no row`)
      if (how.at) assert.ok(!p.net.asked.some((x) => x.startsWith('/map/replay')), `${what}: not asked for either`)
      await p.context().close()
    }))
    const one = await phone({ at: day('06:30:00'), answers: { '/map/replay/nights': () => [{ night: '2026-12-29', visits: 1, so_far: true }] } })
    await one.open(); assert.match(await one.locator('.tn-play a').innerText(), /1 visit, hour by hour/)
  }

  try {
    await Promise.all([theRow(), nothingToShow(), noSignal()])
    await Promise.all([closeUp(), untilSunset(), places(), playLastNight()])
    assert.deepEqual(errors, [])
    console.log('PASS: Tonight shows the last three visits at the best spot, a photo of each, close enough to see the animal, opens them over the plan, holds their room, leaves out what isn’t there, keeps a copy for no signal and lets old ones go; counts down to sunset; places open their photos; last night plays by day only.')
  } finally {
    await browser.close()
  }
})().catch((e) => { console.error(e); process.exit(1) })
