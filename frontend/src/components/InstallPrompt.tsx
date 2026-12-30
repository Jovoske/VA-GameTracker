import { useState } from 'react'
import { t, useLang } from '../i18n'
import { askToInstall, device, installLater, installed, mayOfferInstall, useInstall } from '../install'
import BrandMark from './BrandMark'

/**
 * "Install GameSense as an app", for somebody using it in Chrome on Android: the
 * welcome shows a new person how, but whoever was here before it never heard of it.
 *
 * Only while the browser offers to install, so the button always does what it says:
 * no offer means it is installed already, or this browser or address can't. A card
 * over the foot of the page and not a line at the top of it: the offer comes seconds
 * after the page does, and nothing may move under a thumb.
 */
export default function InstallPrompt() {
  useLang()
  const offer = useInstall()
  const [asking, setAsking] = useState(false)
  const [done, setDone] = useState(false)
  const [gone, setGone] = useState(() => device() !== 'android' || installed() || !mayOfferInstall())
  if (gone || (offer !== 'offered' && !asking && !done)) return null

  async function install() {
    setAsking(true)
    const said = await askToInstall()
    setAsking(false)
    if (said === 'accepted') return setDone(true)
    if (said === 'dismissed') installLater()
    setGone(true)
  }
  function later() {
    installLater()
    setGone(true)
  }

  return (
    <section className="install-ask" aria-labelledby="install-ask-h">
      <BrandMark className="install-ask-mark" />
      <div className="install-ask-words">
        <h2 id="install-ask-h">{t('install.title')}</h2>
        <p role="status">{done ? t('welcome.installDone') : t('install.text')}</p>
      </div>
      <div className="install-ask-actions">
        {done
          ? <button type="button" className="btn btn--small" onClick={() => setGone(true)}>{t('common.ok')}</button>
          : <>
            <button type="button" className="btn btn--secondary btn--small" onClick={later} disabled={asking}>{t('install.later')}</button>
            <button type="button" className="btn btn--small" onClick={() => void install()} disabled={asking}>{t('install.yes')}</button>
          </>}
      </div>
    </section>
  )
}
