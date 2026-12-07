type Props = {
  on: boolean
  onChange: () => void
  label: string
  disabled?: boolean
}

/**
 * The app's one switch on its own, for a row that carries its own name and a
 * second control beside it (an animal's name that opens to rename it). Where the
 * whole row can be the switch, SwitchRow is the one to use.
 *
 * A real switch role rather than a pressed button: a screen reader says "on" or
 * "off", which is what the row means. The button is a glove's size (56 × 44) around
 * the pill that is drawn: the pill alone was the whole target, and a gloved thumb
 * missed it (audit D-15, I-16).
 */
export default function Toggle({ on, onChange, label, disabled }: Props) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} className="toggle"
      onClick={onChange} disabled={disabled}>
      <span className="switch" aria-hidden="true" />
    </button>
  )
}
