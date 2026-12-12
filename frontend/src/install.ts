import { useSyncExternalStore } from 'react'

/**
 * GameSense as an app on the phone's home screen.
 *
 * A web app is installed by the browser, not by the page, and each phone has its own
 * way: on an iPhone or iPad it is Share, then "Add to Home Screen", which only the
 * person can do; Chrome on Android has the same in its menu and also lets the page
 * ask for it (`beforeinstallprompt`), which this keeps for the welcome's Install
 * button. The browser's own offer is left alone: nothing here holds it back.
 *
 * Installed, the app opens with no browser bar, and on an iPhone it is the only way
 * alerts arrive at all (push.ts).
 */
export type Device = 'ios' | 'android' | 'other'

export function iosDevice(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

/** The kind of phone the steps are written for; a laptop is shown both. */
export function device(): Device {
  if (iosDevice()) return 'ios'
  return /Android/i.test(navigator.userAgent) ? 'android' : 'other'
}

/** On an iPhone, a browser other than Safari: Chrome, Firefox, Edge and the rest say so in their name. */
export function iosNotSafari(): boolean {
  return iosDevice() && /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|DuckDuckGo|GSA\//.test(navigator.userAgent)
}

/** Opened from the home screen, not in a browser tab. */
export function installed(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

type InstallOffer = Event & { prompt: () => Promise<unknown>; userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }> }

let offer: InstallOffer | null = null
let justInstalled = false
const hearers = new Set<() => void>()
const tell = () => hearers.forEach((f) => f())

/** Keep the browser's offer to install, from the moment the app starts (main.tsx):
 *  it comes once, soon after the page loads, long before anyone is asked. */
export function watchInstall(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    offer = e as InstallOffer
    tell()
  })
  window.addEventListener('appinstalled', () => {
    offer = null
    justInstalled = true
    tell()
  })
}

/**
 * Ask the browser to install the app, from a tap. 'accepted' when the person said
 * yes, 'dismissed' when they closed it, 'unavailable' when this browser won't be
 * asked that way after all: the steps by hand are still on screen.
 */
export async function askToInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const mine = offer
  if (!mine) return 'unavailable'
  try {
    await mine.prompt()
    const choice = await mine.userChoice
    // An offer is good for one asking.
    if (offer === mine) offer = null
    if (choice?.outcome === 'accepted') justInstalled = true
    tell()
    return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed'
  } catch {
    if (offer === mine) offer = null
    tell()
    return 'unavailable'
  }
}

const listen = (f: () => void) => { hearers.add(f); return () => { hearers.delete(f) } }
type State = 'offered' | 'installed' | 'none'
const state = (): State => (justInstalled ? 'installed' : offer ? 'offered' : 'none')

/** Whether the browser offers to install right now, or just did it. */
export function useInstall(): State {
  return useSyncExternalStore(listen, state, state)
}
