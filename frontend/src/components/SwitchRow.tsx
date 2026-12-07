import type { ReactNode } from 'react'

/**
 * A whole row that is the switch, so the target is the row and not a 30px pill:
 * glove-sized, its name on the left and the app's one switch at its right edge. A
 * real switch role, so a screen reader says "on" or "off"; the knob's side says it
 * to the eye, so the row only spells it out when `words` gives it better ones than
 * on and off ("Retired", "In use").
 */
export default function SwitchRow({ label, note, on, onChange, disabled, words, icon }: {
  label: ReactNode
  note?: ReactNode
  on: boolean
  onChange: (on: boolean) => void
  disabled?: boolean
  /** What the row says for on and off, when the knob alone would not say enough. */
  words?: [string, string]
  /** A leading icon, for a switch that is a row of a grouped list. */
  icon?: ReactNode
}) {
  return (
    <button type="button" role="switch" aria-checked={on} className="switch-row" disabled={disabled} onClick={() => onChange(!on)}>
      {icon && <span className="row-icon" aria-hidden="true">{icon}</span>}
      <span className="switch-row-text"><span>{label}</span>{note && <small>{note}</small>}</span>
      {words && <span className="switch-row-word" aria-hidden="true">{on ? words[0] : words[1]}</span>}
      <span className="switch" aria-hidden="true" />
    </button>
  )
}
