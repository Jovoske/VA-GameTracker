/**
 * The app's mark: a cloven track, two toes and the dew claws behind them. The same
 * drawing as the home-screen icon (public/icon.svg), in the colour of the text
 * around it.
 */
export default function BrandMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 512 512" fill="currentColor" aria-hidden="true" focusable="false">
      <g transform="rotate(-7 256 330)">
        <path d="M240 118c-10 4-22 16-34 34-30 44-52 104-52 152 0 46 22 74 50 74 24 0 38-18 38-52z" />
      </g>
      <g transform="rotate(7 256 330)">
        <path d="M272 118c10 4 22 16 34 34 30 44 52 104 52 152 0 46-22 74-50 74-24 0-38-18-38-52z" />
      </g>
      <ellipse cx="170" cy="414" rx="17" ry="23" transform="rotate(-24 170 414)" />
      <ellipse cx="342" cy="414" rx="17" ry="23" transform="rotate(24 342 414)" />
    </svg>
  )
}
