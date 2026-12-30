import type { Icon } from '@phosphor-icons/react'
import { CalendarDotsIcon } from '@phosphor-icons/react/dist/csr/CalendarDots'
import { CameraIcon } from '@phosphor-icons/react/dist/csr/Camera'
import { ChartLineUpIcon } from '@phosphor-icons/react/dist/csr/ChartLineUp'
import { DotsThreeIcon } from '@phosphor-icons/react/dist/csr/DotsThree'
import { GearIcon } from '@phosphor-icons/react/dist/csr/Gear'
import { ImagesIcon } from '@phosphor-icons/react/dist/csr/Images'
import { MapTrifoldIcon } from '@phosphor-icons/react/dist/csr/MapTrifold'
import { MoonStarsIcon } from '@phosphor-icons/react/dist/csr/MoonStars'
import { PawPrintIcon } from '@phosphor-icons/react/dist/csr/PawPrint'
import { SignOutIcon } from '@phosphor-icons/react/dist/csr/SignOut'
import { useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { needsWelcome, signOut, whoAmI } from '../api'
import { useRefetchOnReturn } from '../hooks'
import { type Key, t } from '../i18n'
import { confirmLeave } from '../map/draftGuard'
import { checkThisDevice, listenForNewSubscriptions } from '../push'
import { loadMap } from '../mapChunk'
import { useNewerBuild } from '../serviceWorker'
import { confirmSignOut } from '../sits'
import BrandMark from './BrandMark'
import InstallPrompt from './InstallPrompt'
import { PageBoundary } from './ErrorBoundary'
import Welcome, { hideWelcome, showWelcome, useWelcomeOpen } from './Welcome'

/**
 * Every page of the app, in the order a desktop's sidebar lists them.
 *
 * A phone's bar holds the three a hunter opens every evening (`bar`), and "More"
 * for the rest. It is the same four in every language and at every width, so
 * nothing moves when the phone's language or text size does. Stands has no place
 * in either: the owner doesn't use it, and the page is still there for a sit's
 * links to it.
 *
 * Icons are one family at one weight: regular when idle, filled when current, the
 * weight change a native tab bar uses to say "you are here". Deep imports rather
 * than the barrel: the package carries about nine thousand icons.
 */
type Page = { to: string; label: Key; Ico: Icon; end?: boolean; bar?: boolean; wide?: boolean }
const PAGES: Page[] = [
  { to: '/', label: 'nav.tonight', Ico: MoonStarsIcon, end: true, bar: true },
  { to: '/photos', label: 'nav.photos', Ico: ImagesIcon, bar: true, wide: true },
  { to: '/map', label: 'nav.map', Ico: MapTrifoldIcon, bar: true, wide: true },
  { to: '/cameras', label: 'nav.cameras', Ico: CameraIcon, wide: true },
  { to: '/animals', label: 'nav.animals', Ico: PawPrintIcon, wide: true },
  { to: '/calendar', label: 'nav.calendar', Ico: CalendarDotsIcon },
  { to: '/insights', label: 'nav.insights', Ico: ChartLineUpIcon },
  { to: '/settings', label: 'nav.settings', Ico: GearIcon },
]
// The map's code starts coming on touch, not on the click a moment later (mapChunk.ts).
const warmMap = () => { loadMap().catch(() => {}) }
const onPage = (path: string, p: { to: string; end?: boolean }) => (p.end ? path === p.to : path.startsWith(p.to))

// How long the app can sit in the background before coming back to it checks this
// phone's alerts again.
const RECHECK_MS = 6 * 3600_000

export default function Layout() {
  const nav = useNavigate()
  const loc = useLocation()
  const here = PAGES.find((p) => onPage(loc.pathname, p))

  // Browser-tab / app-switcher title follows the page.
  useEffect(() => {
    document.title = here ? `${t(here.label)} · GameSense` : 'GameSense'
  })

  // The "More" tab's list: shut by a choice, a tap elsewhere or Escape.
  const [more, setMore] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setMore(false) }, [loc.pathname])
  // A page opened from the More list: the link that had focus went with the list,
  // which left focus nowhere (on the page body) and a keyboard or screen reader back
  // at the top of the document. The new page's content takes it instead. A tab in
  // the bar keeps it: that link is still there, as in a native tab bar.
  // Shut without a choice (Escape, a tap elsewhere), focus goes back to "More".
  const openedOn = useRef('')
  useEffect(() => {
    if (more) { openedOn.current ||= loc.pathname; return }
    if (!openedOn.current) return
    const moved = openedOn.current !== loc.pathname
    openedOn.current = ''
    const el = document.activeElement
    if (el && el !== document.body) return
    if (moved) document.getElementById('main-content')?.focus({ preventScroll: true })
    else moreRef.current?.querySelector<HTMLElement>('.tab-more-btn')?.focus({ preventScroll: true })
  }, [more, loc.pathname])
  useEffect(() => {
    if (!more) return
    const away = (e: PointerEvent) => { if (!moreRef.current?.contains(e.target as Node)) setMore(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMore(false) }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', esc)
    }
  }, [more])
  const inMore = !!here && !here.bar

  // Alerts keep coming: this phone's subscription is sent again every time the app
  // opens, which puts back a server copy lost to anything (audit D-04), and again
  // whenever the browser replaces it. An installed app is rarely opened afresh: the
  // phone keeps it in memory for days and brings it back, so coming back to it after
  // a few hours counts as opening it.
  useEffect(() => {
    void checkThisDevice()
    // Who is signed in, which also brings the language they chose on another phone,
    // and whether they are new here: a first sign-in is given the welcome.
    whoAmI().then((me) => { if (needsWelcome(me)) showWelcome() }).catch(() => {})
    const stop = listenForNewSubscriptions()
    return () => { stop(); hideWelcome() }
  }, [])
  useRefetchOnReturn(() => void checkThisDevice(), RECHECK_MS)

  // While the welcome is up, the app behind it is there to be looked at, not used:
  // no tap, no Tab and no screen reader reaches it.
  const welcome = useWelcomeOpen()
  const frame = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (frame.current) frame.current.inert = welcome
  }, [welcome])

  // The map fills the screen down to the tab bar, so it needs the bar's real height:
  // it changes with the home-indicator inset and with the text size.
  const tabbar = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = tabbar.current
    if (!el) return
    const measure = () => document.documentElement.style.setProperty('--tabbar-h', `${el.offsetHeight}px`)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  function logout() {
    if (!confirmLeave() || !confirmSignOut()) return
    signOut()
    nav('/login')
  }
  const onMap = loc.pathname === '/map'
  const newerBuild = useNewerBuild()

  return (
    <>
    <div ref={frame} className={['layout', onMap ? 'layout--map' : '', here?.wide ? 'layout--wide' : ''].filter(Boolean).join(' ')}>
      <a className="skip-link" href="#main-content">{t('nav.skip')}</a>
      <header className="appbar">
        <div className="brand"><BrandMark className="brand-mark" /><span className="brand-name">GameSense</span></div>

        {/* Tablet: links across the bar. Desktop: the sidebar. On phones the bottom tab bar takes over. */}
        <nav className="topnav" aria-label={t('nav.main')}>
          {PAGES.map(({ to, label, Ico, end }) => (
            <NavLink key={to} to={to} end={end} className={({ isActive }) => (isActive ? 'active' : '')}>
              {({ isActive }) => (
                <><Ico size={20} weight={isActive ? 'fill' : 'regular'} aria-hidden="true" />{t(label)}</>
              )}
            </NavLink>
          ))}
        </nav>
        <span className="topnav-gap" aria-hidden="true" />

        <button type="button" onClick={logout} className="btn btn--secondary btn--small btn--inline signout">
          <SignOutIcon size={18} aria-hidden="true" />{t('nav.signOut')}
        </button>
      </header>

      {/* Padding lives in theme.css: an inline padding here overrides the
          media-query rule that clears the bottom tab bar, hiding content under it. */}
      <main className="page" id="main-content" tabIndex={-1}>
        {newerBuild && (
          <div className="update-ready" role="status">
            <span>{t('nav.newVersion')}</span>
            <button type="button" onClick={() => location.reload()}>{t('common.reload')}</button>
          </div>
        )}
        {/* A page that breaks is replaced by a message; the tab bar stays, and
            moving to another tab clears it. */}
        <PageBoundary resetKey={loc.pathname}>
          <Outlet />
        </PageBoundary>
      </main>

      {/* On the front page only: elsewhere it would sit on a photo or the map. */}
      {loc.pathname === '/' && !welcome && <InstallPrompt />}

      {/* Phone: thumb-reachable bottom tabs. */}
      <nav className="tabbar" aria-label={t('nav.main')} ref={tabbar}>
        {PAGES.filter((p) => p.bar).map(({ to, label, Ico, end }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => (isActive ? 'active' : '')}
            onPointerDown={to === '/map' ? warmMap : undefined}>
            {({ isActive }) => (
              <>
                <span className="ico">
                  <Ico size={24} weight={isActive ? 'fill' : 'regular'} />
                </span>
                <span className="tab-label">{t(label)}</span>
              </>
            )}
          </NavLink>
        ))}
        <div className="tab-more-wrap" ref={moreRef}>
          <button type="button" className={`tab-more-btn${inMore ? ' active' : ''}`} aria-expanded={more}
            aria-controls="more-menu" onClick={() => setMore((v) => !v)}>
            <span className="ico"><DotsThreeIcon size={24} weight={inMore ? 'bold' : 'regular'} /></span>
            <span className="tab-label">{t('nav.more')}</span>
          </button>
          {more && (
            <div className="more-menu" id="more-menu">
              {PAGES.filter((p) => !p.bar).map(({ to, label, Ico }) => (
                // The page already open is no navigation, so nothing else would shut the list.
                <NavLink key={to} to={to} className={({ isActive }) => (isActive ? 'active' : '')} onClick={() => setMore(false)}>
                  {({ isActive }) => (
                    <><Ico size={22} weight={isActive ? 'fill' : 'regular'} aria-hidden="true" />{t(label)}</>
                  )}
                </NavLink>
              ))}
            </div>
          )}
        </div>
      </nav>
    </div>
    {welcome && <Welcome />}
    </>
  )
}
