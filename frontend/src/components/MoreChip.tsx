import { CaretDownIcon } from '@phosphor-icons/react/dist/csr/CaretDown'
import { useMedia } from '../hooks'
import { t } from '../i18n'

/**
 * A long list of animals, folded: the ones that matter in view and the rest behind
 * "4 more", so that nothing has to be scrolled sideways on a phone and the chips
 * don't push the answer off its first screen (Tonight, the map's Activity).
 */

/** The animals in view while the list is folded: the picked ones, then the first
 *  (most seen), `top` in all, in the list's order. Never all but one: "1 more" takes
 *  the room of the animal it hides. */
export function inFront<T extends { id: string }>(all: T[], picked: string[], top: number): T[] {
  const front = new Set(all.filter((x) => picked.includes(x.id)))
  for (const x of all) if (front.size < Math.min(top, all.length - 2)) front.add(x)
  return all.length <= Math.max(top, 2) || front.size > all.length - 2 ? all : all.filter((x) => front.has(x))
}

/** A tablet or a computer: room for every animal, so nothing is folded. */
export const useRoomy = () => useMedia('(min-width: 641px) and (min-height: 501px)')

/** "4 more" at the end of the chips, "Fewer" once they are all shown. */
export function MoreChip({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="chip-quiet" aria-expanded={open} onClick={onToggle}>
      {open ? t('photos.fewerAnimals') : t('photos.moreAnimals', { count })}
      <CaretDownIcon size={16} aria-hidden="true" />
    </button>
  )
}
