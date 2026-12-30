// The photo viewer under a finger, against fixtures: the photo goes along sideways
// with the next one beside it, a long drag or a flick turns the page, a short slow one
// or a finger that changes its mind doesn't; pulled down it closes, one step of Back
// from the page before; a second finger, or a zoomed-in photo, never turns or closes.
// "Play" shows a visit's photos oldest first (a burst stamped one minute too), leaves
// out another animal in front of the same camera, isn't there for a lone photo, and a
// press while it runs only stops it, on the photo that was up. On a weak signal the
// small copy stands in, and says so when the photo itself doesn't come.
// Mouse and, in Chromium, real touches. Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const assert = require('node:assert/strict')

const channel = process.env.PW_CHANNEL ?? 'msedge', base = process.env.BASE_URL || 'http://127.0.0.1:5173'
const T0 = Math.floor(Date.now() / 60e3) * 60e3 - 2 * 3600e3
const at = (min, s = 0) => new Date(T0 - min * 60e3 + s * 1e3).toISOString()
const HUES = ['#6b4', '#46b', '#b64', '#4b9', '#a4b', '#bb4', '#4bb', '#b46', '#8a6', '#68a', '#a86', '#6a8']
const shot = (id, when, camera, species_id, label) => ({ image_id: id, file_url: `/api/images/${id}/file`, captured_at: when, camera, camera_id: camera, label, species_id, group_size: 1, notes_count: 0, fixed_by: null })
// Newest first, as the server lists them. a1–a3 one boar walking by, a deer passing in
// between; t1–t3 a burst the camera stamped with one minute; s1 and s2 twenty minutes
// apart, an hour and a half before a1; o1 and o2 only on the next page.
const all = [
  shot('a3', at(0, 8), 'Charca', 'wild_boar', 'Wild boar'), shot('a2', at(0, 4), 'Charca', 'wild_boar', 'Wild boar'),
  shot('d1', at(0, 2), 'Charca', 'red_deer', 'Stag'), shot('a1', at(0), 'Charca', 'wild_boar', 'Wild boar'),
  shot('f1', at(10), 'Puente', 'fox', 'Fox'),
  shot('t3', at(20), 'Puente', 'wild_boar', 'Wild boar'), shot('t2', at(20), 'Puente', 'wild_boar', 'Wild boar'), shot('t1', at(20), 'Puente', 'wild_boar', 'Wild boar'),
  shot('s2', at(95), 'Charca', 'wild_boar', 'Wild boar'), shot('s1', at(115), 'Charca', 'wild_boar', 'Wild boar'),
  shot('o2', at(300), 'Vega', 'red_deer', 'Stag'), shot('o1', at(500), 'Vega', 'wild_boar', 'Wild boar'),
]
const PAGE = 10
const picture = (id, w, h) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="${w}" height="${h}"><rect width="400" height="300" fill="${HUES[all.findIndex((p) => p.image_id === id)] ?? '#333'}"/><text x="200" y="190" font-size="120" text-anchor="middle" fill="#fff">${id}</text></svg>`

;(async () => {
  const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) })
  const errors = []
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  async function newPage(size = { width: 390, height: 844 }, more = {}) {
    const context = await browser.newContext({ viewport: size, serviceWorkers: 'block', hasTouch: true, timezoneId: 'Europe/Madrid', locale: 'en-GB', ...more })
    const page = await context.newPage()
    const net = page.net = { slowFull: 0, failFull: false, slowOlder: 0 } // how this phone's signal is
    await page.addInitScript(() => localStorage.setItem('gs_token', 'photo-swipe-fixture'))
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/api/**', async (route) => {
      const u = new URL(route.request().url()), path = u.pathname
      const pic = path.match(/^\/api\/images\/([^/]+)\/(thumb|file)$/)
      if (pic && pic[2] === 'thumb') return route.fulfill({ contentType: 'image/svg+xml', body: picture(pic[1], 320, 240) })
      if (pic) {
        if (net.slowFull) await wait(net.slowFull)
        return net.failFull ? route.abort('internetdisconnected') : route.fulfill({ contentType: 'image/svg+xml', body: picture(pic[1], 1600, 1200) })
      }
      if (path === '/api/photos') {
        const before = u.searchParams.get('before_id'), from = before ? all.findIndex((p) => p.image_id === before) + 1 : 0
        if (before && net.slowOlder) await wait(net.slowOlder)
        const items = all.slice(from, from + PAGE), last = items.at(-1), left = from + PAGE < all.length
        return route.fulfill({ json: { items, next_before: left ? last.captured_at : null, next_before_id: left ? last.image_id : null } })
      }
      if (path.endsWith('/notes')) return route.fulfill({ json: { image_id: 'x', can_add: true, notes: [] } })
      const said = path === '/api/auth/me' ? { id: 'me', email: 'me@x.es', role: 'member' }
        : path === '/api/photos/filters' ? { species: [{ id: 'wild_boar', common_name: 'Wild boar', count: 9 }], cameras: [] }
          : path === '/api/photos/highlights' ? { items: [] }
            : path === '/api/species/choices' ? [{ id: 'wild_boar', name: 'Wild boar', hidden: false, big_game: true, likely: true, seen: 5 }, { id: 'fox', name: 'Fox', hidden: false, big_game: false, likely: true, seen: 5 }] : undefined
      return said === undefined ? route.fulfill({ status: 404, json: { detail: 'Not Found' } }) : route.fulfill({ json: said })
    })
    return page
  }
  const open = async (page, id) => {
    if (!page.url().endsWith('/photos')) await page.goto(base + '/photos')
    if (!page.net.slowOlder) await page.locator('.photos-tile').nth(all.length - 1).waitFor() // it asks for older ones by itself
    await page.locator(`.photos-tile img[src*="/images/${id}/"]`).click()
    await page.locator('.ov.lb[data-open="true"]').waitFor()
    await page.waitForTimeout(280) // the panel's own way in
  }
  const idIn = (src) => /images\/([^/]+)\//.exec(src ?? '')?.[1]
  const shown = async (page) => idIn(await page.locator('.lb-slide:not([data-side]) .lb-img').getAttribute('src'))
  const count = (page) => page.locator('.lb-count > :not([data-off])').innerText()
  const strip = (page) => page.evaluate(() => { const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.lb-strip')).transform); return { x: Math.round(m.m41), y: Math.round(m.m42), k: m.a } })
  const home = async (page) => { await page.waitForFunction(() => { const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.lb-strip')).transform); return Math.abs(m.m41) < 1 && Math.abs(m.m42) < 1 && m.a > 0.999 }, null, { timeout: 2000 }) }
  const middle = async (page) => { const b = await page.locator('.lb-stage').boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, b } }

  /** A finger (or the mouse) along `path`, a list of steps [dx, dy] from the stage's
   *  middle; `ms` a step; `mid` runs before it lets go. */
  async function drag(page, kind, path, { ms = 16, hold = 0, mid } = {}) {
    const c = await middle(page), p = path.map(([x, y]) => ({ x: c.x + x, y: c.y + y }))
    if (kind === 'mouse') { await page.mouse.move(p[0].x, p[0].y); await page.mouse.down() } else await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p[0]] })
    for (const q of p.slice(1)) {
      if (kind === 'mouse') await page.mouse.move(q.x, q.y); else await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [q] })
      await page.waitForTimeout(ms)
    }
    if (hold) await page.waitForTimeout(hold)
    const got = mid ? await mid() : undefined
    if (kind === 'mouse') await page.mouse.up(); else await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    return got
  }
  /** The same at an exact pace, from inside the page: for what hangs on how fast a finger
   *  goes, which a busy computer would otherwise decide. `rest`: ms still before letting go. */
  const paced = (page, kind, path, ms, rest = 0) => page.evaluate(([kind, path, ms, rest]) => {
    const st = document.querySelector('.lb-stage'), b = st.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2
    const say = (type, [dx, dy]) => st.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: kind, isPrimary: true, buttons: type === 'pointerup' ? 0 : 1, clientX: x + dx, clientY: y + dy }))
    const wait = (n) => { const t = performance.now(); while (performance.now() - t < n); }
    say('pointerdown', path[0])
    for (const q of path.slice(1)) { wait(ms); say('pointermove', q) }
    wait(rest); say('pointerup', path.at(-1))
  }, [kind, path, ms, rest])
  const line = (dx, dy, n = 10, from = [0, 0]) => Array.from({ length: n + 1 }, (_, i) => [from[0] + (dx * i) / n, from[1] + (dy * i) / n])

  const touches = (page) => page.context().newCDPSession?.(page).catch(() => null) // Chromium only
  let touched = false

  const parts = [
    ...['mouse', 'touch'].map((kind) => async () => {
      const page = await newPage()
      page.cdp = await touches(page)
      if (kind === 'touch' && !page.cdp) return page.context().close()
      // ── sideways ──
      await open(page, 'a2')
      assert.equal(await count(page), '2 of 12')
      const mid = await drag(page, kind, line(-160, 0, 10, [80, 0]), { hold: 120, mid: async () => ({ at: await strip(page), next: await page.locator('.lb-slide[data-side="1"]').boundingBox(), id: await shown(page) }) })
      assert.ok(Math.abs(mid.at.x + 160) <= 18 && mid.at.y === 0, `${kind}: the photo is where the finger took it (${JSON.stringify(mid.at)})`)
      assert.ok(mid.next.x < 390 - 100 && mid.next.x > 200, `${kind}: the next one has come in beside it (${mid.next.x})`)
      assert.equal(mid.id, 'a2', `${kind}: nothing turns before it is let go`)
      await home(page)
      assert.equal(await shown(page), 'd1', `${kind}: let go past the line, the next one stays`)
      assert.equal(await page.locator('.lb-label').innerText(), 'Stag')
      // A flick: short, but quick.
      await paced(page, kind, line(45, 0, 3), 8); await home(page)
      assert.equal(await shown(page), 'a2', `${kind}: a flick back`)
      // Short and slow, or far and back again: nothing turns.
      await drag(page, kind, line(-44, 0, 11), { ms: 55 }); await home(page)
      assert.equal(await shown(page), 'a2', `${kind}: a short slow drag goes back`)
      const turned = [...line(-200, 0, 10, [100, 0]), ...line(70, 0, 7, [-100, 0])]
      await paced(page, kind, turned, 12); await home(page)
      assert.equal(await shown(page), 'a2', `${kind}: a finger that turns round keeps the photo`)
      // Turned round, but then held still over there: that is where it wanted to be.
      await paced(page, kind, turned, 12, 160); await home(page)
      assert.equal(await shown(page), 'd1', `${kind}: held still past the line, the next one stays`)
      await page.keyboard.press('ArrowLeft'); assert.equal(await shown(page), 'a2')
      // Two quick swipes: the second doesn't wait for the first to land.
      await drag(page, kind, line(-120, 0, 5, [60, 0]), { ms: 8 }); await drag(page, kind, line(-120, 0, 5, [60, 0]), { ms: 8 }); await home(page)
      assert.equal(await shown(page), 'a1', `${kind}: two quick swipes, two photos on`)
      // The first photo: it gives a little and comes back.
      await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft')
      assert.equal(await shown(page), 'a3'); assert.deepEqual(await strip(page), { x: 0, y: 0, k: 1 }, 'a key is there at once')
      const end = await drag(page, kind, line(200, 0), { hold: 80, mid: () => strip(page) })
      assert.ok(end.x > 20 && end.x < 90, `${kind}: nothing before the first (${end.x})`); await home(page)
      assert.equal(await shown(page), 'a3')

      // ── down ──
      const seen = () => page.evaluate(() => { const o = (s) => +getComputedStyle(document.querySelector(s)).opacity; return { ground: o('.lb-ground'), bar: o('.lb .ov-toolbar'), side: o('.lb-side') } })
      const pulled = await drag(page, kind, line(6, 130), { hold: 80, mid: async () => ({ at: await strip(page), ...(await seen()) }) })
      assert.ok(pulled.at.y > 105 && pulled.at.k < 1 && pulled.ground < 0.8 && pulled.bar < 0.2 && pulled.side < 0.2, `${kind}: pulled down, the page shows (${JSON.stringify(pulled)})`)
      await page.locator('.lb').waitFor({ state: 'detached', timeout: 1500 })
      assert.equal(new URL(page.url()).pathname, '/photos')
      assert.equal(await page.evaluate(() => history.state?.ov ?? null), null, `${kind}: its step in the history went with it`)
      // Pulled and pushed back up: it stays, whole.
      await open(page, 'a3')
      await drag(page, kind, [...line(0, 150), ...line(0, -110, 8, [0, 150])]); await home(page); await page.waitForTimeout(400)
      assert.equal(await page.locator('.lb').count(), 1, `${kind}: pushed back up, it stays`)
      assert.deepEqual(await seen(), { ground: 1, bar: 1, side: 1 }); assert.equal(await page.locator('.lb[data-pull]').count(), 0)
      // Up does nothing.
      await drag(page, kind, line(0, -180)); assert.equal(await page.locator('.lb').count(), 1); assert.equal(await shown(page), 'a3')

      // ── zoomed in, a finger moves about the photo ──
      const c = await middle(page)
      if (kind === 'mouse') await page.mouse.dblclick(c.x, c.y)
      else for (let i = 0; i < 2; i++) { await page.touchscreen.tap(c.x, c.y); await page.waitForTimeout(60) }
      await page.locator('.lb-stage[data-zoomed]').waitFor(); await page.waitForTimeout(260)
      await drag(page, kind, line(-150, 0)); await drag(page, kind, line(0, 220)); await page.waitForTimeout(260)
      assert.equal(await page.locator('.lb-stage[data-zoomed]').count(), 1); assert.equal(await shown(page), 'a3', `${kind}: zoomed in, a drag is not a swipe`)
      assert.deepEqual(await strip(page), { x: 0, y: 0, k: 1 })
      await page.getByRole('button', { name: 'Fit photo to screen' }).click()
      await page.getByRole('button', { name: 'Back to photos' }).click(); await page.locator('.lb').waitFor({ state: 'detached' })
      await page.context().close()
    }),

    async () => {
      const page = await newPage()
      page.cdp = await touches(page)
      if (!page.cdp) return page.context().close()
      touched = true
      // A second finger: the drag is off, the photo is back in its place and zooms.
      await open(page, 'a2')
      const c = await middle(page), send = (type, touchPoints) => page.cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
      await send('touchStart', [{ x: c.x, y: c.y, id: 0 }])
      for (let i = 1; i <= 6; i++) await send('touchMove', [{ x: c.x - i * 15, y: c.y, id: 0 }])
      await send('touchStart', [{ x: c.x - 90, y: c.y, id: 0 }, { x: c.x + 20, y: c.y, id: 1 }])
      for (let i = 1; i <= 6; i++) await send('touchMove', [{ x: c.x - 90 - i * 8, y: c.y, id: 0 }, { x: c.x + 20 + i * 8, y: c.y, id: 1 }])
      await send('touchEnd', []); await home(page)
      assert.equal(await shown(page), 'a2', 'two fingers never turn the page'); assert.equal(await page.locator('.lb-stage[data-zoomed]').count(), 1)
      await page.keyboard.press('Escape'); await page.locator('.lb').waitFor({ state: 'detached' })
      // The phone takes the finger away (a call): the photo goes back.
      await open(page, 'a2')
      await send('touchStart', [{ x: c.x, y: c.y }]); for (let i = 1; i <= 6; i++) await send('touchMove', [{ x: c.x - i * 25, y: c.y }])
      await send('touchCancel', []); await home(page); assert.equal(await shown(page), 'a2')
      await page.context().close()
    },

    // ── Play ──
    async () => {
      const page = await newPage()
      const watch = () => page.evaluate(() => {
      cancelAnimationFrame(window.__look); window.__seen = []
      const look = () => {
        const id = /images\/([^/]+)\//.exec(document.querySelector('.lb-film .lb-frame[data-on] img')?.src ?? '')?.[1]
        if (id && window.__seen.at(-1) !== id) window.__seen.push(id)
        window.__look = requestAnimationFrame(look)
      }
      look()
      })
      const seenSoFar = (n) => page.waitForFunction((k) => window.__seen.length >= k && window.__seen, n, { timeout: 8000 }).then((h) => h.jsonValue())
      await open(page, 'a2')
      const play = page.locator('.lb-play'), box = async (s) => { const b = await page.locator(s).first().boundingBox(); return [b.x, b.y, b.width, b.height].map(Math.round) }
      assert.equal(await play.getAttribute('aria-label'), 'Play the 3 photos of this visit', 'the deer in between is not in it')
      const still = { button: await box('.lb-play'), stage: await box('.lb-stage'), next: await box('.lb-nav--next'), actions: await box('.lb-actions') }
      assert.ok(still.button[3] >= 44, 'glove-sized')
      await watch(); await play.click()
      assert.deepEqual((await seenSoFar(4)).slice(0, 4), ['a1', 'a2', 'a3', 'a1'], 'oldest first, and round again')
      assert.match(await count(page), /^[123] of 3$/); assert.equal(await play.getAttribute('aria-label'), 'Pause')
      assert.deepEqual({ button: await box('.lb-play'), stage: await box('.lb-stage'), next: await box('.lb-nav--next'), actions: await box('.lb-actions') }, still, 'nothing moves when it starts')
      // A press on Fix while it runs: it stops, on the photo that was up; no sheet.
      const fix = await page.locator('.lb-fix-open').boundingBox()
      await page.mouse.click(fix.x + fix.width / 2, fix.y + fix.height / 2)
      const up = (await page.evaluate(() => window.__seen)).at(-1)
      assert.equal(await page.locator('.lb-fix').count(), 0, 'the press only stopped it'); assert.equal(await shown(page), up)
      assert.equal(await count(page), `${all.findIndex((p) => p.image_id === up) + 1} of 12`)
      await page.locator('.lb-film').waitFor({ state: 'detached' }); await page.waitForTimeout(700); assert.equal(await shown(page), up, 'and it stays stopped')
      await page.locator('.lb-fix-open').click(); await page.locator('.lb-fix').waitFor(); await page.keyboard.press('Escape'); await page.locator('.lb-fix').waitFor({ state: 'detached' })
      // Paused with its own button, it goes on from there; arrows and keys only stop it too.
      await watch(); await play.click(); await seenSoFar(2); await play.click(); const pausedOn = await shown(page)
      await watch(); await play.click(); assert.equal((await seenSoFar(1))[0], pausedOn, 'on from where it was paused')
      await page.keyboard.press('ArrowRight'); assert.equal(await page.locator('.lb-body[data-playing]').count(), 0); const keyed = await shown(page)
      assert.ok(['a1', 'a2', 'a3'].includes(keyed), 'a key stops it, no more')
      // A tap on the photo stops it, and two taps are not a zoom.
      await play.click(); await page.locator('.lb-film').waitFor(); const c = await middle(page)
      await page.mouse.click(c.x, c.y); await page.mouse.click(c.x, c.y); await page.waitForTimeout(100)
      assert.equal(await page.locator('.lb-film').count(), 0); assert.equal(await page.locator('.lb-stage[data-zoomed]').count(), 0, 'the tap that stopped it is not half a double-tap')
      // Swiped away while it plays: it stops, and the photo that was up goes with the finger.
      await play.click(); await page.locator('.lb-film').waitFor(); await drag(page, 'mouse', line(0, 150)); await page.locator('.lb').waitFor({ state: 'detached', timeout: 1500 })
      // The phone goes in the pocket.
      await open(page, 'a2'); await play.click(); await page.locator('.lb-film').waitFor()
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); delete document.visibilityState })
      await page.locator('.lb-body[data-playing]').waitFor({ state: 'detached', timeout: 1000 }) // hidden, it stops
      await page.keyboard.press('Escape'); await page.locator('.lb').waitFor({ state: 'detached' })
      // A burst stamped one minute: the last in the list was taken first.
      await open(page, 't3'); await watch(); await play.click()
      assert.deepEqual((await seenSoFar(3)).slice(0, 3), ['t1', 't2', 't3']); await play.click()
      await page.keyboard.press('Escape'); await page.locator('.lb').waitFor({ state: 'detached' })
      // Twenty minutes apart is still one visit; a lone fox is nothing to play.
      await open(page, 's1'); assert.equal(await play.getAttribute('aria-label'), 'Play the 2 photos of this visit')
      await page.keyboard.press('Escape'); await page.locator('.lb').waitFor({ state: 'detached' })
      await open(page, 'f1'); assert.equal(await play.count(), 0)
      await page.keyboard.press('Escape'); await page.locator('.lb').waitFor({ state: 'detached' })
      await page.context().close()
    },

    // ── a weak signal ──
    async () => {
      const page = await newPage(); page.net.slowFull = 2000
      await open(page, 'f1')
      assert.equal(await page.locator('.lb-slide:not([data-side]) .lb-small').evaluate((el) => el.naturalWidth > 0 && getComputedStyle(el).visibility), 'visible', 'the small copy is up at once')
      assert.equal(await page.locator('.lb-status--corner').count(), 1); assert.equal(await page.locator('.lb-img[data-ready]').count(), 0)
      // It fills the stage as the photo will: nothing changes size when that comes.
      const small = await page.locator('.lb-slide:not([data-side]) .lb-small').evaluate((el) => { const k = Math.min(el.clientWidth / el.naturalWidth, el.clientHeight / el.naturalHeight); return [el.naturalWidth * k, el.naturalHeight * k].map(Math.round) })
      await page.locator('.lb-slide:not([data-side]) .lb-img[data-ready]').waitFor()
      assert.deepEqual(await page.locator('.lb-slide:not([data-side]) .lb-img').evaluate((el) => [el.offsetWidth, el.offsetHeight]), small)
      assert.equal(await page.locator('.lb-status').count(), 0)
      page.net.slowFull = 0; page.net.failFull = true
      await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight')
      const toast = page.locator('.lb-toast', { hasText: 'The full photo didn’t load. This is a small copy.' }); await toast.waitFor()
      assert.equal(await page.getByText('This photo did not load').count(), 0)
      page.net.failFull = false; await toast.getByRole('button', { name: 'Try again' }).click()
      await page.locator('.lb-slide:not([data-side]) .lb-img[data-ready]').waitFor(); assert.equal(await toast.count(), 0)
      await page.context().close()
    },

    // ── past the last loaded photo ──
    async () => {
      const page = await newPage(); page.net.slowOlder = 3000
      await open(page, 's1'); await drag(page, 'mouse', line(-150, 0, 6, [70, 0]))
      await page.getByText('Loading older photos…').waitFor(); assert.equal(await shown(page), 's1')
      await page.waitForFunction(() => /images\/o2\//.test(document.querySelector('.lb-slide:not([data-side]) .lb-img')?.src ?? '')); await home(page)
      await page.context().close()
    },

    // ── reduced motion: with the finger still, but no gliding ──
    async () => {
      const page = await newPage(undefined, { reducedMotion: 'reduce' })
      await open(page, 'a2')
      const calm = await drag(page, 'mouse', line(-160, 0, 10, [80, 0]), { hold: 60, mid: () => strip(page) }); assert.ok(calm.x < -130)
      assert.deepEqual(await strip(page), { x: 0, y: 0, k: 1 }); assert.equal(await shown(page), 'd1')
      await page.context().close()
    },

    // ── a computer: the photos themselves, no small copy blown up; mouse, keys and arrows ──
    async () => {
      const page = await newPage({ width: 1280, height: 800 }, { hasTouch: false })
      await open(page, 'a2'); assert.equal(await page.locator('.lb-small').count(), 0)
      await page.keyboard.press('ArrowRight'); assert.equal(await shown(page), 'd1'); await page.getByRole('button', { name: 'Previous photo' }).click(); assert.equal(await shown(page), 'a2')
      await page.locator('.lb-play').click(); await page.locator('.lb-film .lb-frame[data-on] .lb-img').waitFor(); await page.locator('.lb-play').click()
      await drag(page, 'mouse', line(-160, 0, 8, [80, 0])); await home(page)
      await page.context().close()
    },

    // ── on its side, and on the narrowest phone: Play is there, off the photo's panel ──
    ...[{ width: 844, height: 390 }, { width: 320, height: 568 }].map((size) => async () => {
      const page = await newPage(size); await open(page, 'a2')
      const [prev, n, b, next, side] = await Promise.all(['.lb-nav--prev', '.lb-count', '.lb-play', '.lb-nav--next', '.lb-side'].map((s) => page.locator(s).boundingBox()))
      assert.ok(b.height >= 44 && b.width >= 44 && prev.x + prev.width <= n.x && n.x + n.width <= b.x && b.x + b.width <= next.x, `${size.width}: arrows, count and Play side by side (${JSON.stringify([prev, n, b, next])})`)
      assert.ok(next.x + next.width <= size.width && (size.width < 500 ? b.y + b.height <= side.y : b.x + b.width <= side.x), `${size.width}: clear of the panel`)
      await page.locator('.lb-play').click(); await page.locator('.lb-film').waitFor(); await page.locator('.lb-play').click()
      await page.context().close()
    }),
  ]
  try {
    // Three phones at a time.
    await Promise.all([0, 1, 2].map(async () => { while (parts.length) await parts.shift()() }))
    assert.deepEqual(errors, [])
    console.log(`photo-swipe: ok${touched ? '' : ' (mouse only: touches are Chromium’s)'}`)
  } finally { await browser.close() }
})().catch((e) => { console.error(e); process.exit(1) })
