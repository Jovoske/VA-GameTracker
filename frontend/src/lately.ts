// "Is it slow lately?": the last week against the four before it, and what the page
// may say about it. The rules only, no words and no React, so node can run them
// (tests/lately-verdict.cjs).
//
// One week is little to go on, so a cause is named only when three things hold:
// 1. The week's average is at least CHANGE_MIN percent from the weeks before.
// 2. Nearly every night was on that side of a usual earlier night (`beyond`, the
//    server counts it). An average moves a fifth by chance about every other week;
//    six or seven nights out of seven on one side does not. Seven makes a named
//    cause "likely", six "possible".
// 3. A condition changed by at least its `min`, and its own check does not rule it
//    out: a pattern that beat chance over all the nights decides it either way; else
//    the earlier nights like this week do (`alike`: were they quiet too?).
// The thresholds were set against simulated weeks in which the weather and the
// visits had nothing to do with each other. Asking only for a fifth of a change
// named a cause in about one such week in four; these rules name one "likely" in
// roughly one in a hundred and "possible" in one in twenty-five, and still name a
// real cold-snap effect about half the time. What they cannot do is tell the
// weather from what the cameras do not see (food, disturbance, hunting), which is
// why the page says so under every cause it names.

/** The earlier nights that were like this week in one condition: how many, their
 *  visits a camera a night, and whether those were nearer this week's than the other
 *  earlier nights'. */
export type Alike = { nights: number; rate: number; fits: boolean }

export type Lately = {
  nights: number; nights_before: number; rate: number; rate_before: number; change_pct: number | null
  // How many of the last nights were on the week's own side of a usual earlier night.
  // null: it cannot be told (a quiet week for an animal a usual night never showed).
  // Missing: an older server, which did not count it.
  beyond?: number | null
  weather?: Record<string, { now: number | null; before: number | null; alike?: Alike | null } | undefined>
}

/** A week this far (percent) from the four before it is a change; less is "as usual". */
export const CHANGE_MIN = 20
/** A cause is looked for only in a week of at least this many nights: every night of
 *  four on one side of a usual night happens by chance one week in sixteen. */
export const NIGHTS_MIN = 7
/** A cause is looked for only when at least this many conditions could be compared:
 *  with the weather history missing, the moon alone is not a suspect. */
export const COMPARED_MIN = 4
/** What the two periods are compared on, in the order the table lists them. `min`:
 *  how far apart their averages must be to count as changed (°C, km/h, mm a night,
 *  hPa, points of cloud, points of moonlight). */
export const CONDITIONS = [
  { key: 'temp', min: 3 },
  { key: 'wind', min: 5 },
  { key: 'rain', min: 2 },
  { key: 'pressure', min: 8 },
  { key: 'cloud', min: 25 },
  { key: 'moon_illum', min: 30 },
] as const
export type ConditionKey = typeof CONDITIONS[number]['key']

/** Why a changed condition is, or is not, named. `proven`/`against`: a pattern that
 *  beat chance over all the nights points the same way, or the other. `fits`/`unlike`:
 *  the earlier nights like this week had this week's visits, or the usual ones.
 *  `unchecked`: there were no such nights to go by, so it stays a suspect. */
export type Basis = 'proven' | 'against' | 'fits' | 'unlike' | 'unchecked'
const RANK: Record<Basis, number> = { proven: 0, fits: 1, unchecked: 2, against: 3, unlike: 3 }

export type Row = {
  key: ConditionKey; now: number; before: number
  /** Higher this week than before. */
  up: boolean
  changed: boolean
  alike: Alike | null
  /** null when no cause is being looked for. */
  basis: Basis | null
  /** What the table says of it: about the same, changed (no cause looked for), named
   *  as the cause, or changed and ruled out. */
  verdict: 'same' | 'changed' | 'cause' | 'out'
}

export type Reading = {
  tone: 'same' | 'down' | 'up'
  /** Whether the change shows night after night: on all of them, on all but one, on
   *  too few to tell it from an ordinary swing, or it cannot be told (`rare`). null:
   *  no change to speak of, or a server that did not count the nights. */
  steady: 'all' | 'most' | 'few' | 'rare' | null
  /** A cause was looked for: the change is steady and enough conditions were compared. */
  judged: boolean
  rows: Row[]
  /** The rows named as the cause, the best supported first. */
  causes: Row[]
  /** "Likely" rather than "possible": every night shows the change, or a pattern that
   *  beat chance agrees. */
  sure: boolean
}

/** `proven`: for each condition that beat chance over all the nights, the end of it
 *  that had more visits. */
export function readLately(lately: Lately, proven: Record<string, 'high' | 'low'> = {}): Reading {
  const pct = lately.change_pct
  const tone = pct == null || Math.abs(pct) < CHANGE_MIN ? 'same' : pct < 0 ? 'down' : 'up'
  const steady = tone === 'same' || lately.beyond === undefined ? null
    : lately.beyond === null ? 'rare'
    : lately.nights < NIGHTS_MIN ? 'few'
    : lately.beyond >= lately.nights ? 'all'
    : lately.beyond >= lately.nights - 1 ? 'most'
    : 'few'
  const compared = CONDITIONS.flatMap((c) => {
    const w = lately.weather?.[c.key]
    if (w?.now == null || w.before == null) return []
    return [{ key: c.key, now: w.now, before: w.before, up: w.now > w.before, changed: Math.abs(w.now - w.before) >= c.min, alike: w.alike ?? null }]
  })
  const judged = (steady === 'all' || steady === 'most') && compared.length >= COMPARED_MIN
  const rows: Row[] = compared.map((r) => {
    if (!r.changed) return { ...r, basis: null, verdict: 'same' }
    if (!judged) return { ...r, basis: null, verdict: 'changed' }
    // A proven pattern agrees when the condition moved towards its busy end in a
    // busier week, or away from it in a quieter one.
    const busyEnd = proven[r.key]
    const basis: Basis = busyEnd ? ((busyEnd === 'high') === (r.up === (tone === 'up')) ? 'proven' : 'against')
      : r.alike ? (r.alike.fits ? 'fits' : 'unlike')
      : 'unchecked'
    return { ...r, basis, verdict: RANK[basis] < RANK.against ? 'cause' : 'out' }
  })
  const causes = rows.filter(r => r.verdict === 'cause').sort((a, b) => RANK[a.basis!] - RANK[b.basis!])
  const sure = causes.length > 0 && (steady === 'all' || causes.some(c => c.basis === 'proven'))
  return { tone, steady, judged, rows, causes, sure }
}
