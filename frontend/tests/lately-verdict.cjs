// "Last 7 nights" on Insights (src/lately.ts): when the page may name a cause for a
// quiet or a busy week, and when it must not. One week is little to go on, so:
// - under a fifth of a change is "as usual", and nothing is looked for;
// - a change that shows on too few of the seven nights is an ordinary swing: no cause;
// - on six nights a named cause is "possible", on all seven "likely"; a shorter week
//   names nothing;
// - a condition is a suspect only when it changed by its threshold, and it is ruled
//   out when the earlier nights like this week had the usual visits, or a pattern
//   that beat chance over all the nights points the other way;
// - with the weather history missing, the moon alone is never the cause;
// - an older server, which does not count the nights, gets no verdict at all.
// No browser: node tests/lately-verdict.cjs (esbuild, which Vite brings, bundles the .ts).
const assert = require('node:assert/strict'), path = require('node:path')
const { buildSync } = require('esbuild')

const built = buildSync({ entryPoints: [path.join(__dirname, '..', 'src', 'lately.ts')], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent' })
const mod = { exports: {} }
new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require)
const { readLately, CONDITIONS } = mod.exports

// A week like the one that started this: two thirds fewer boar, nights 4.6 °C colder,
// a new moon, and the rest of the weather much as before.
const calm = { wind: { now: 9.0, before: 10.2, alike: null }, rain: { now: 0.4, before: 0.6, alike: null }, pressure: { now: 1012, before: 1015, alike: null }, cloud: { now: 62, before: 55, alike: null } }
const cold = { now: 4.5, before: 9.1, alike: null }
const darkAsUsual = { now: 5, before: 50, alike: { nights: 9, rate: 0.5, fits: false } }
const week = (over = {}, weather = {}) => ({ nights: 7, nights_before: 28, rate: 0.2, rate_before: 0.5, change_pct: -66, beyond: 7, weather: { temp: cold, ...calm, moon_illum: darkAsUsual, ...weather }, ...over })
const verdicts = (r) => Object.fromEntries(r.rows.map((row) => [row.key, row.verdict]))
const named = (r) => r.causes.map((c) => c.key)

// Every night quieter, the cold the only change left standing: likely the cold. The
// dark moon changed too, but the dark nights four weeks ago had the usual visits.
let r = readLately(week())
assert.deepEqual([r.tone, r.steady, r.judged, r.sure], ['down', 'all', true, true])
assert.deepEqual(named(r), ['temp'])
assert.deepEqual(verdicts(r), { temp: 'cause', wind: 'same', rain: 'same', pressure: 'same', cloud: 'same', moon_illum: 'out' })
assert.equal(r.rows.find((row) => row.key === 'temp').basis, 'unchecked')
assert.equal(r.rows.find((row) => row.key === 'moon_illum').basis, 'unlike')

// Six of the seven nights: the same suspect, but only "possible".
r = readLately(week({ beyond: 6 }))
assert.deepEqual([r.steady, r.judged, r.sure, named(r)], ['most', true, false, ['temp']])

// Five of seven: an ordinary swing. Nothing is named, whatever the weather did; what
// changed is only marked as changed.
r = readLately(week({ beyond: 5 }))
assert.deepEqual([r.steady, r.judged, r.sure, named(r)], ['few', false, false, []])
assert.deepEqual(verdicts(r), { temp: 'changed', wind: 'same', rain: 'same', pressure: 'same', cloud: 'same', moon_illum: 'changed' })

// A short week (cameras newly up): four nights of four is not seven of seven.
r = readLately(week({ nights: 4, beyond: 4 }))
assert.deepEqual([r.steady, r.judged, named(r)], ['few', false, []])

// An animal a usual night never showed: a week without it cannot be told from any other.
r = readLately(week({ beyond: null, rate: 0, change_pct: -100 }))
assert.deepEqual([r.tone, r.steady, r.judged, named(r)], ['down', 'rare', false, []])

// An older server does not count the nights: no verdict, and no ordinary-swing note either.
r = readLately(week({ beyond: undefined }))
assert.deepEqual([r.tone, r.steady, r.judged, named(r)], ['down', null, false, []])

// Under a fifth of a change is "as usual": nothing is looked for, even with every
// night a shade quieter.
r = readLately(week({ rate: 0.42, change_pct: -16 }))
assert.deepEqual([r.tone, r.steady, r.judged, named(r)], ['same', null, false, []])
assert.equal(verdicts(r).temp, 'changed')
r = readLately(week({ change_pct: null }))
assert.equal(r.tone, 'same', 'no percentage to give (nothing before): not called a change')

// The earlier cold nights were as busy as any: the cold is ruled out, and with nothing
// else changed the weather does not explain the week.
r = readLately(week({}, { temp: { ...cold, alike: { nights: 6, rate: 0.5, fits: false } }, moon_illum: { now: 45, before: 50, alike: null } }))
assert.deepEqual([r.judged, r.sure, named(r)], [true, false, []])
assert.equal(verdicts(r).temp, 'out')
// Nothing changed at all: judged, and no cause.
r = readLately(week({}, { temp: { now: 8.5, before: 9.1, alike: null }, moon_illum: { now: 45, before: 50, alike: null } }))
assert.deepEqual([r.judged, named(r), r.rows.every((row) => row.verdict === 'same')], [true, [], true])

// Two suspects: the one the earlier nights back up comes first.
r = readLately(week({}, { moon_illum: { now: 5, before: 50, alike: { nights: 9, rate: 0.2, fits: true } } }))
assert.deepEqual(named(r), ['moon_illum', 'temp'])
assert.equal(r.sure, true)

// A pattern that beat chance over all the nights decides it, either way. More boar
// on warm nights, and the week was colder and quieter: it agrees, and that is enough
// for "likely" on six nights. More boar on cold nights: the cold is ruled out, even
// though the earlier cold nights happened to be quiet.
r = readLately(week({ beyond: 6 }), { temp: 'high' })
assert.deepEqual([named(r), r.sure, r.rows[0].basis], [['temp'], true, 'proven'])
r = readLately(week({}, { temp: { ...cold, alike: { nights: 6, rate: 0.2, fits: true } } }), { temp: 'low' })
assert.deepEqual([named(r), verdicts(r).temp, r.rows[0].basis], [[], 'out', 'against'])
// The same in a busier week: warmer, more boar, and more boar on warm nights is proven.
r = readLately(week({ rate: 0.9, change_pct: 80 }, { temp: { now: 13.0, before: 9.1, alike: null }, moon_illum: { now: 45, before: 50, alike: null } }), { temp: 'high' })
assert.deepEqual([r.tone, named(r), r.rows[0].basis, r.rows[0].up], ['up', ['temp'], 'proven', true])
r = readLately(week({ rate: 0.9, change_pct: 80 }, { temp: { now: 13.0, before: 9.1, alike: null }, moon_illum: { now: 45, before: 50, alike: null } }), { temp: 'low' })
assert.deepEqual([named(r), r.rows[0].basis], [[], 'against'])

// With the weather history missing only the moon is compared: it is not named.
r = readLately({ ...week(), weather: { moon_illum: { now: 5, before: 50, alike: { nights: 9, rate: 0.2, fits: true } } } })
assert.deepEqual([r.steady, r.judged, named(r), verdicts(r)], ['all', false, [], { moon_illum: 'changed' }])
r = readLately({ ...week(), weather: undefined })
assert.deepEqual([r.judged, r.rows], [false, []])

// Each condition counts as changed from its threshold on, not a hair before.
const just = { temp: 3, wind: 5, rain: 2, pressure: 8, cloud: 25, moon_illum: 30 }
assert.deepEqual(Object.fromEntries(CONDITIONS.map((c) => [c.key, c.min])), just)
for (const [key, min] of Object.entries(just)) {
  const flat = Object.fromEntries(Object.keys(just).map((k) => [k, { now: 50, before: 50, alike: null }]))
  r = readLately(week({}, { ...flat, [key]: { now: 50 + min, before: 50, alike: null } }))
  assert.deepEqual(named(r), [key], `${key} at its threshold`)
  r = readLately(week({}, { ...flat, [key]: { now: 50 - min + 0.1, before: 50, alike: null } }))
  assert.deepEqual(named(r), [], `${key} just under its threshold`)
}

console.log('PASS: the last 7 nights name a cause only for a steady change, a changed condition, and nothing that rules it out')
