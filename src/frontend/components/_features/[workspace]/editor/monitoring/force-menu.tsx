import { type CSSProperties, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

type ForceMenuProps = {
  isBool: boolean
  isForced: boolean
  variableName: string
  anchor: HTMLElement
  onForceBool: (value: boolean) => void
  onForceValue: (draft: string) => void
  onRelease: () => void
  onClose: () => void
}

const itemClass =
  'w-full cursor-pointer rounded px-2 py-1 text-left text-cp-sm text-neutral-1000 hover:bg-neutral-100 dark:text-neutral-50 dark:hover:bg-neutral-850'

const MARGIN = 8

const ForceMenu = ({
  isBool,
  isForced,
  variableName,
  anchor,
  onForceBool,
  onForceValue,
  onRelease,
  onClose,
}: ForceMenuProps) => {
  const container = useRef<HTMLDivElement>(null)
  const inputId = useId()
  const [draft, setDraft] = useState('')
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: 0, visibility: 'hidden' })

  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    const menu = element.getBoundingClientRect()
    const target = anchor.getBoundingClientRect()
    const below = target.bottom + 4
    const fitsBelow = below + menu.height <= window.innerHeight - MARGIN
    setStyle({
      position: 'fixed',
      top: fitsBelow ? below : Math.max(MARGIN, target.top - menu.height - 4),
      left: Math.max(MARGIN, Math.min(target.right - menu.width, window.innerWidth - menu.width - MARGIN)),
      visibility: 'visible',
    })
  }, [anchor])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!container.current?.contains(target) && !anchor.contains(target)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onClose, true)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onClose, true)
      window.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose])

  // Rendered outside the table: its body scrolls, and a menu inside it is clipped on the last rows.
  return createPortal(
    <div
      ref={container}
      role='menu'
      aria-label={`Force options for ${variableName}`}
      style={style}
      className='z-[200] w-40 rounded-md border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-800 dark:bg-neutral-900'
    >
      {isBool ? (
        <>
          <button type='button' role='menuitem' className={itemClass} onClick={() => onForceBool(true)}>
            Force TRUE
          </button>
          <button type='button' role='menuitem' className={itemClass} onClick={() => onForceBool(false)}>
            Force FALSE
          </button>
        </>
      ) : (
        <div className='p-1'>
          <label className='block pb-1 text-cp-sm text-neutral-500 dark:text-neutral-400' htmlFor={inputId}>
            Force value
          </label>
          <input
            id={inputId}
            autoFocus
            aria-label={`Force value for ${variableName}`}
            className='h-6 w-full rounded border border-neutral-300 bg-white px-1 text-cp-sm text-neutral-1000 outline-none focus:border-brand dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-50'
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              onForceValue(draft)
            }}
          />
        </div>
      )}
      {isForced && (
        <button type='button' role='menuitem' className={itemClass} onClick={onRelease}>
          Release force
        </button>
      )}
    </div>,
    document.body,
  )
}

export { ForceMenu }
