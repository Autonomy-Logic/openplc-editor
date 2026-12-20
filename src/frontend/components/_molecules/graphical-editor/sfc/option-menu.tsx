import * as Portal from '@radix-ui/react-portal'
import { useCallback, useEffect, useRef, useState } from 'react'

import { cn } from '../../../../utils/cn'

/** One choice of the menu; `null` draws a separator. */
export type SfcOption = {
  label: string
  description?: string
  selected: boolean
  onSelect: () => void
} | null

type SfcOptionMenuProps = {
  /** Viewport box of the element the menu belongs to: the menu opens below it, or above when there is no room. */
  anchor: { left: number; top: number; bottom: number }
  label: string
  options: readonly SfcOption[]
  onClose: () => void
}

const MENU_MARGIN = 8
const ANCHOR_GAP = 6

/** A list of choices in the style of the create-element menu, kept inside the window; closes on a choice, Escape or a click outside. */
export const SfcOptionMenu = ({ anchor, label, options, onClose }: SfcOptionMenuProps) => {
  const ref = useRef<HTMLDivElement | null>(null)
  const [place, setPlace] = useState({ x: anchor.left, y: anchor.bottom + ANCHOR_GAP })

  const placeInside = useCallback(
    (element: HTMLDivElement | null) => {
      ref.current = element
      if (element === null) return
      const box = element.getBoundingClientRect()
      const x = Math.max(MENU_MARGIN, Math.min(anchor.left, window.innerWidth - box.width - MENU_MARGIN))
      const below = anchor.bottom + ANCHOR_GAP
      const fitsBelow = below + box.height + MENU_MARGIN <= window.innerHeight
      const y = fitsBelow ? below : Math.max(MENU_MARGIN, anchor.top - ANCHOR_GAP - box.height)
      setPlace((current) => (current.x === x && current.y === y ? current : { x, y }))
    },
    [anchor],
  )

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  return (
    <Portal.Root>
      <div
        ref={placeInside}
        role='menu'
        aria-label={label}
        data-testid='sfc-option-menu'
        className='box fixed z-50 flex h-fit w-[222px] flex-col gap-1 rounded-lg bg-white p-2 dark:bg-neutral-950'
        style={{ left: place.x, top: place.y }}
      >
        {options.map((option, index) =>
          option === null ? (
            <div key={index} className='my-0.5 h-px bg-neutral-200 dark:bg-neutral-850' />
          ) : (
            <button
              key={index}
              type='button'
              role='menuitemradio'
              aria-checked={option.selected}
              className={cn(
                'flex h-7 w-full cursor-pointer items-center gap-[6px] rounded-md px-[6px] py-[2px] outline-none hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900',
                option.selected && 'bg-neutral-100 dark:bg-neutral-900',
              )}
              onClick={() => {
                option.onSelect()
                onClose()
              }}
            >
              <span
                className={cn(
                  'whitespace-nowrap text-start font-caption text-xs font-medium',
                  option.selected ? 'text-brand' : 'text-neutral-1000 dark:text-neutral-300',
                  option.description !== undefined && 'w-11',
                )}
              >
                {option.label}
              </span>
              {option.description !== undefined && (
                <span className='flex-1 whitespace-nowrap text-start font-caption text-xs font-normal text-neutral-600 dark:text-neutral-400'>
                  {option.description}
                </span>
              )}
            </button>
          ),
        )}
      </div>
    </Portal.Root>
  )
}
