import { ArrowsOutCardinalIcon } from '@phosphor-icons/react/dist/csr/ArrowsOutCardinal'
import { GpsFixIcon } from '@phosphor-icons/react/dist/csr/GpsFix'
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple'
import { PolygonIcon } from '@phosphor-icons/react/dist/csr/Polygon'
import { TrashIcon } from '@phosphor-icons/react/dist/csr/Trash'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { cap, t, tOr } from '../i18n'
import { validLngLat, windFor, windGeometry, type MapStand, type Zone } from './geometry'
import { BEDDING_MARK, PIN_ICONS } from './pins'

// One short verdict per stand (the same lines as Stands). The forecast's own sentence follows it.
const windHead = (status: string) => tOr(`standWind.${status}`, t('place.windUnknown'))
// The verdict's badge: sage when the wind is right, amber when it carries the scent, plain otherwise.
const windBadge = (status: string) => status === 'clean' ? 'badge--ok' : status === 'scent_carries' ? 'badge--warn' : 'badge--plain'

/** An error that appears inside the sheet scrolls itself into view, so it is never below the fold. */
export function InlineError({ text, children }: { text: string; children?: ReactNode }) {
  const el = useRef<HTMLParagraphElement>(null)
  useEffect(() => { el.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [text])
  return <p ref={el} className="map-inline-error" role="alert">{text}{children && <> {children}</>}</p>
}

/**
 * A sheet's title: the thing's own mark (the pin's square or circle, or the grass
 * on the bedding's name), what kind of thing it is, and its name. The lines under it are the
 * caller's.
 */
export function Heading({ kind, word, name, children }: { kind: 'stand' | 'camera' | 'zone'; word: string; name: string; children?: ReactNode }) {
  return <>
    <div className="bsheet-titlerow">
      {kind === 'zone'
        ? <span className="bsheet-mark bsheet-mark--zone" aria-hidden="true" dangerouslySetInnerHTML={{ __html: BEDDING_MARK }} />
        : <span className={`bsheet-mark map-pin--${kind}`} aria-hidden="true"><span className="map-pin-icon" dangerouslySetInnerHTML={{ __html: PIN_ICONS[kind] }} /></span>}
      <div className="bsheet-titletext">
        <p className="bsheet-kind">{word}</p>
        <h2 className="bsheet-name">{name}</h2>
      </div>
    </div>
    {children}
  </>
}

export function StandHeader({ stand }: { stand: MapStand }) {
  const status = validLngLat(stand.lon, stand.lat) ? stand.wind.status : 'no_position'
  // The time the call is for, as on Stands and in Sit mode: "For 20:39", "Now".
  const at = windFor(stand.wind, status)
  return <Heading kind="stand" word={t('map.stand')} name={stand.name}>
    <div className="bsheet-status">
      <span className={`badge ${windBadge(status)} bsheet-verdict`}>{windHead(status).replace(/\.$/, '')}</span>
      {at && <span className="bsheet-meta">{cap(at)}</span>}
    </div>
  </Heading>
}
export function ZoneHeader({ zone }: { zone: Zone }) {
  return <Heading kind="zone" word={t('msheet.bedding')} name={zone.name}><p className="bsheet-meta">{t('msheet.beddingNote')}</p></Heading>
}

/** One thing an admin can do to what the sheet shows: a row with its icon. */
export function ActionRow({ icon, label, note, onClick, danger, disabled }: { icon: ReactNode; label: string; note?: string; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return <button type="button" className={`row${danger ? ' row--danger' : ''}`} disabled={disabled} onClick={onClick}>
    <span className="row-icon" aria-hidden="true">{icon}</span>
    <span className="row-main"><span className="row-label">{label}</span>{note && <span className="row-sub">{note}</span>}</span>
  </button>
}

/** The changes an admin can make, as one grouped list at the foot of the sheet, the destructive one last. */
export function SheetActions({ children }: { children: ReactNode }) {
  return <div className="group bsheet-actions">{children}</div>
}

/**
 * Remove, asked for twice, with any error shown right here next to the button that
 * failed and a Try again that repeats that same remove (B-11).
 */
function RemoveControl({ name, onRemove }: { name: string; onRemove: () => Promise<void> }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  // A refusal (sit history) won't change on a retry, so it gets no Try again.
  const [final, setFinal] = useState(false)
  async function run() {
    setBusy(true); setErr(''); setFinal(false)
    try { await onRemove() } catch (e) { setErr((e as Error).message); setFinal(!!(e as Error & { final?: boolean }).final) } finally { setBusy(false) }
  }
  if (!asking) return <ActionRow danger icon={<TrashIcon size={20} />} label={t('place.removeDots')} onClick={() => setAsking(true)} />
  return <div className="row-rule group-pad map-confirm" role="group" aria-label={t('admin.removeNamed', { name })}>
    <p className="map-confirm-text">{t('place.removeFromMap', { name })}</p>
    <div className="btn-row">
      <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { setAsking(false); setErr(''); setFinal(false) }}>{final ? t('common.ok') : t('common.keep')}</button>
      {!final && <button type="button" className="btn btn--danger-solid" disabled={busy} onClick={run}>{busy ? t('common.removing') : err ? t('common.tryAgain') : t('common.remove')}</button>}
    </div>
    {err && <InlineError text={err} />}
  </div>
}

export function RenameControl({ name, onRename, maxLength = 80 }: { name: string; onRename: (name: string) => Promise<void>; maxLength?: number }) {
  const [value, setValue] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const id = useId()
  if (value == null) return <ActionRow icon={<PencilSimpleIcon size={20} />} label={t('cameras.rename')} onClick={() => setValue(name)} />
  async function save() {
    if (!value?.trim() || busy) return
    setBusy(true); setErr('')
    try { await onRename(value.trim()); setValue(null) } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  return <form className="row-rule group-pad map-rename" onSubmit={e => { e.preventDefault(); save() }}>
    <div className="field">
      <label className="field-label" htmlFor={id}>{t('place.newName')}</label>
      <input id={id} className="input" maxLength={maxLength} value={value} disabled={busy} autoComplete="off" enterKeyHint="done" onChange={e => setValue(e.target.value)} />
    </div>
    <div className="btn-row">
      <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { setValue(null); setErr('') }}>{t('common.cancel')}</button>
      <button className="btn" disabled={busy || !value.trim()}>{busy ? t('common.saving') : err ? t('common.tryAgain') : t('place.saveName')}</button>
    </div>
    {err && <InlineError text={err} />}
  </form>
}

export function StandBody({ stand, scentRange, admin, viewer = false, me = null, onMove, onRemove, onRename }: {
  stand: MapStand
  scentRange: number
  admin: boolean
  /** A viewer can't reserve: no button that promises it. */
  viewer?: boolean
  /** Who is signed in (their id), to tell their own reservation from another's. */
  me?: string | null
  onMove: () => void
  onRemove: () => Promise<void>
  onRename: (name: string) => Promise<void>
}) {
  const placed = validLngLat(stand.lon, stand.lat)
  const drawn = !!windGeometry(stand, scentRange)
  return <>
    {/* An unplaced stand has no wind to give: the header already says it isn't on the map. */}
    {placed && <p className="map-detail-copy">{stand.wind.text}</p>}
    {placed && stand.wind.source && stand.wind.source !== 'synoptic' && stand.wind.source !== 'unknown' && <p className="map-detail-copy">{t('place.slopeAir')}</p>}
    {drawn && <p className="map-caveat">{t('place.cone')}</p>}
    {!placed && !admin && <p className="map-detail-copy">{t('place.adminCan')}</p>}
    {/* Reserve only where it can happen: never for a viewer, and never on a stand
        somebody holds tonight. Your own goes to Stands, where Start sit is. */}
    {!viewer && (stand.claimed_tonight && stand.claimed_by && stand.claimed_by === me
      ? <><p className="bsheet-taken"><span className="badge badge--ok">{t('stands.yours')}</span></p>
        <Link className="btn btn--main bsheet-main" to={`/stands?stand=${stand.id}`}>{t('stands.startSit')}</Link></>
      : stand.claimed_tonight
        ? <p className="bsheet-taken"><span className="badge badge--plain">{stand.claimed_by && me == null ? t('stands.reserved') : t('stands.taken')}</span></p>
        : <Link className="btn btn--main bsheet-main" to={`/stands?stand=${stand.id}`}>{t('place.reserve')}</Link>)}
    {admin && <SheetActions>
      <ActionRow icon={<ArrowsOutCardinalIcon size={20} />} label={placed ? t('place.move') : t('place.placeIt')} onClick={onMove} />
      <RenameControl name={stand.name} onRename={onRename} />
      <RemoveControl name={stand.name} onRemove={onRemove} />
    </SheetActions>}
  </>
}

export function ZoneBody({ zone, admin, onRemove, onRename, onRedraw }: {
  zone: Zone
  admin: boolean
  onRemove: () => Promise<void>
  onRename: (name: string) => Promise<void>
  /** Draw the outline again, keeping its name and its place in the wind calls (B-22). */
  onRedraw: () => void
}) {
  return <>
    <p className="map-detail-copy">{t('place.everyCall')}</p>
    {admin && <SheetActions>
      <ActionRow icon={<PolygonIcon size={20} />} label={t('place.redraw')} onClick={onRedraw} />
      <RenameControl name={zone.name} onRename={onRename} />
      <RemoveControl name={zone.name} onRemove={onRemove} />
    </SheetActions>}
  </>
}

/**
 * For a camera placed by hand that also reports a position of its own: say that the
 * hand placement holds, and offer the camera's own back (B-09, E-16). A row in the
 * sheet's list of changes.
 */
export function OwnGpsControl({ onUse }: { onUse: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  async function run() {
    setBusy(true); setErr('');
    try { await onUse() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  return <>
    <ActionRow icon={<GpsFixIcon size={20} />} disabled={busy} label={busy ? t('common.saving') : err ? t('common.tryAgain') : t('place.useGps')} note={t('place.byHand')} onClick={run} />
    {err && <div className="row-rule group-pad"><InlineError text={err} /></div>}
  </>
}
