import React from 'react'
import ReactDOM from 'react-dom/client'
import { RouterProvider, createBrowserRouter } from 'react-router-dom'
// The typeface, actually shipped. theme.css used to name Inter and then never
// load it, so every phone quietly rendered its own system sans and the app had
// no lettering of its own at all. Weight axis only, and unicode-range keeps a
// Spanish estate from ever downloading the Cyrillic subset.
import '@fontsource-variable/ibm-plex-sans/wght.css'
import App from './App'
import { installPhotoRetry } from './api'
import { RouteCrash } from './components/ErrorBoundary'
import { installCrashReporting } from './crash'
import { startLanguage } from './i18n'
import { watchInstall } from './install'
import { registerServiceWorker } from './serviceWorker'
import './theme.css'
import './ui.css'

// First, so a crash while the app starts is reported too.
installCrashReporting()
// A photo whose pass ran out loads again with a new one instead of showing broken.
installPhotoRetry()
// The browser's offer to install the app comes once, early: kept for the welcome.
watchInstall()

// A data router, so a page can hold back a navigation it would lose work to: the
// map asks before Back or a tab throws away an unsaved outline (useBlocker needs
// this kind of router). Every route still lives in App's <Routes>. A crash outside
// a page (the frame, sign-in, Sit mode) lands on RouteCrash, never a blank screen.
const router = createBrowserRouter([{ path: '*', element: <App />, errorElement: <RouteCrash /> }])

// In the phone's language from the first paint: its words are fetched first (from the
// phone itself once the app is installed), for a couple of seconds at most.
// And in the app's own lettering: the typeface is only asked for once text using it
// is on screen, so the first page painted in the phone's sans and then jumped to
// Plex as it landed (font-display: swap). Asked for now, beside the words, it is
// there for the first paint; from the installed app's store that is a few
// milliseconds. A quarter of a second at most, then the page paints regardless.
const typeface = Promise.race([
  document.fonts?.load('1em "IBM Plex Sans Variable"').catch(() => {}),
  new Promise((r) => setTimeout(r, 250)),
])
void Promise.all([startLanguage(), typeface]).then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <RouterProvider router={router} />
    </React.StrictMode>,
  )
})

registerServiceWorker()
