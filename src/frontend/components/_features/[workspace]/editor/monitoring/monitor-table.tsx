import { useCallback, useRef, useState } from 'react'

import type { MonitorTableRect, PLCMonitorTable } from '../../../../../../middleware/shared/ports/types'
import { MONITOR_TABLE_MIN_SIZE } from '../../../../../../middleware/shared/utils/monitor-layout'
import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { CloseIcon } from '../../../../../assets/icons/interface/Close'
import { cn } from '../../../../../utils/cn'
import type { MonitorRow } from '../../../../../utils/monitor-rows'
import { MONITOR_TAG_MIME } from './drag-payload'
import { ForceMenu } from './force-menu'

export type MonitorTableProps = {
  table: PLCMonitorTable
  rows: MonitorRow[]
  expandedKeys: ReadonlySet<string>
  isSelected: boolean
  isSessionOpen: boolean
  boolValues: ReadonlyMap<string, string>
  nonBoolValues: ReadonlyMap<string, string>
  forcedVariables: ReadonlyMap<string, boolean>
  canForce: (row: MonitorRow) => boolean
  onSelect: (id: string) => void
  onToggleExpanded: (id: string, compositeKey: string) => void
  onMove: (id: string, x: number, y: number) => void
  onResize: (id: string, rect: MonitorTableRect) => void
  onRename: (id: string, name: string) => void
  onRemove: (id: string) => void
  onDropTags: (id: string, keys: string[]) => void
  onRemoveEntry: (id: string, entry: string) => void
  onForceBool: (row: MonitorRow, value: boolean) => void
  onForceValue: (row: MonitorRow, draft: string) => void
  onRelease: (row: MonitorRow) => void
}

const headerCellClass = 'px-2 py-1 text-left font-medium text-neutral-500 dark:text-neutral-400'

type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const RESIZE_HANDLES: { edge: ResizeEdge; name: string; className: string }[] = [
  { edge: 'n', name: ' from the top', className: 'left-2 right-2 top-0 h-1.5 cursor-ns-resize' },
  { edge: 's', name: ' from the bottom', className: 'bottom-0 left-2 right-2 h-1.5 cursor-ns-resize' },
  { edge: 'w', name: ' from the left', className: 'bottom-2 left-0 top-2 w-1.5 cursor-ew-resize' },
  { edge: 'e', name: ' from the right', className: 'bottom-2 right-0 top-2 w-1.5 cursor-ew-resize' },
  { edge: 'nw', name: ' from the top left', className: 'left-0 top-0 h-2.5 w-2.5 cursor-nwse-resize' },
  { edge: 'ne', name: ' from the top right', className: 'right-0 top-0 h-2.5 w-2.5 cursor-nesw-resize' },
  { edge: 'sw', name: ' from the bottom left', className: 'bottom-0 left-0 h-2.5 w-2.5 cursor-nesw-resize' },
  {
    edge: 'se',
    name: '',
    className:
      'bottom-0 right-0 h-3 w-3 cursor-se-resize border-b-2 border-r-2 border-neutral-300 dark:border-neutral-700',
  },
]

/** An edge that pulls left or up moves the table too, so the opposite edge stays where the user left it. */
function resizedRect(origin: MonitorTableRect, edge: ResizeEdge, dx: number, dy: number): MonitorTableRect {
  const rect = { ...origin }
  if (edge.includes('e')) rect.width = Math.max(MONITOR_TABLE_MIN_SIZE.width, origin.width + dx)
  if (edge.includes('s')) rect.height = Math.max(MONITOR_TABLE_MIN_SIZE.height, origin.height + dy)
  if (edge.includes('w')) {
    rect.x = Math.max(0, Math.min(origin.x + origin.width - MONITOR_TABLE_MIN_SIZE.width, origin.x + dx))
    rect.width = origin.x + origin.width - rect.x
  }
  if (edge.includes('n')) {
    rect.y = Math.max(0, Math.min(origin.y + origin.height - MONITOR_TABLE_MIN_SIZE.height, origin.y + dy))
    rect.height = origin.y + origin.height - rect.y
  }
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

function valueToneClass(value: string | undefined, isForced: boolean): string {
  if (isForced) return 'text-amber-600 dark:text-amber-400'
  if (value === 'TRUE') return 'text-green-600 dark:text-green-400'
  if (value === 'FALSE') return 'text-red-600 dark:text-red-400'
  return 'text-neutral-1000 dark:text-neutral-50'
}

const MonitorTable = ({
  table,
  rows,
  expandedKeys,
  isSelected,
  isSessionOpen,
  boolValues,
  nonBoolValues,
  forcedVariables,
  canForce,
  onSelect,
  onToggleExpanded,
  onMove,
  onResize,
  onRename,
  onRemove,
  onDropTags,
  onRemoveEntry,
  onForceBool,
  onForceValue,
  onRelease,
}: MonitorTableProps) => {
  const [openForce, setOpenForce] = useState<{ key: string; anchor: HTMLElement } | null>(null)
  const [isRenaming, setIsRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState(table.name)
  const [isDropTarget, setIsDropTarget] = useState(false)
  const [preview, setPreview] = useState<MonitorTableRect | null>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)

  const { x, y, width, height } = preview ?? table

  const toggleExpanded = useCallback(
    (compositeKey: string) => onToggleExpanded(table.id, compositeKey),
    [onToggleExpanded, table.id],
  )

  const startDrag = useCallback(
    (event: React.MouseEvent) => {
      if (isRenaming) return
      event.preventDefault()
      onSelect(table.id)
      pointer.current = { x: event.clientX - table.x, y: event.clientY - table.y }

      const onMouseMove = (move: MouseEvent) => {
        if (!pointer.current) return
        setPreview({
          x: Math.max(0, move.clientX - pointer.current.x),
          y: Math.max(0, move.clientY - pointer.current.y),
          width: table.width,
          height: table.height,
        })
      }
      const onMouseUp = (up: MouseEvent) => {
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('mouseup', onMouseUp)
        if (!pointer.current) return
        const next = {
          x: Math.round(Math.max(0, up.clientX - pointer.current.x)),
          y: Math.round(Math.max(0, up.clientY - pointer.current.y)),
        }
        pointer.current = null
        setPreview(null)
        if (next.x !== table.x || next.y !== table.y) onMove(table.id, next.x, next.y)
      }

      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
    },
    [isRenaming, onMove, onSelect, table.height, table.id, table.width, table.x, table.y],
  )

  const startResize = useCallback(
    (edge: ResizeEdge) => (event: React.MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      onSelect(table.id)
      const origin = { x: table.x, y: table.y, width: table.width, height: table.height }
      const from = { x: event.clientX, y: event.clientY }
      const rectAt = (at: { clientX: number; clientY: number }) =>
        resizedRect(origin, edge, at.clientX - from.x, at.clientY - from.y)

      const onMouseMove = (move: MouseEvent) => setPreview(rectAt(move))
      const onMouseUp = (up: MouseEvent) => {
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('mouseup', onMouseUp)
        setPreview(null)
        const next = rectAt(up)
        const moved = next.x !== origin.x || next.y !== origin.y
        const sized = next.width !== origin.width || next.height !== origin.height
        if (moved || sized) onResize(table.id, next)
      }

      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
    },
    [onResize, onSelect, table.height, table.id, table.width, table.x, table.y],
  )

  const commitRename = useCallback(() => {
    setIsRenaming(false)
    if (nameDraft.trim().length > 0 && nameDraft !== table.name) onRename(table.id, nameDraft)
    else setNameDraft(table.name)
  }, [nameDraft, onRename, table.id, table.name])

  const renderValue = (row: MonitorRow) => {
    const isForced = forcedVariables.has(row.compositeKey)
    const open = expandedKeys.has(row.compositeKey)

    if (row.isUnresolved) return <span className='text-neutral-400 dark:text-neutral-600'>-</span>

    if (row.hasChildren) {
      return <span className='text-neutral-400 dark:text-neutral-600'>{open ? '' : '...'}</span>
    }

    const value = boolValues.get(row.compositeKey) ?? nonBoolValues.get(row.compositeKey)

    return (
      <span className={cn('flex items-center justify-end font-medium', valueToneClass(value, isForced))}>
        {value ?? (isSessionOpen ? '...' : '-')}
      </span>
    )
  }

  return (
    <div
      aria-label={`Monitor table ${table.name}`}
      className={cn(
        'absolute flex flex-col overflow-hidden rounded-lg border bg-white shadow-sm dark:bg-neutral-950',
        isSelected ? 'border-brand dark:border-brand' : 'border-neutral-200 dark:border-neutral-800',
        isDropTarget && 'ring-2 ring-brand',
      )}
      style={{ left: x, top: y, width, height }}
      onMouseDown={() => onSelect(table.id)}
      onDragOver={(event) => {
        event.preventDefault()
        event.stopPropagation()
        setIsDropTarget(true)
      }}
      onDragLeave={() => setIsDropTarget(false)}
      onDrop={(event) => {
        event.preventDefault()
        event.stopPropagation()
        setIsDropTarget(false)
        const payload = event.dataTransfer.getData(MONITOR_TAG_MIME)
        if (payload.length > 0) onDropTags(table.id, payload.split('\n'))
      }}
    >
      <div
        className='flex cursor-move items-center gap-2 border-b border-neutral-200 bg-neutral-50 px-2 py-1 dark:border-neutral-800 dark:bg-neutral-900'
        onMouseDown={startDrag}
        onDoubleClick={() => {
          setNameDraft(table.name)
          setIsRenaming(true)
        }}
      >
        {isRenaming ? (
          <input
            autoFocus
            aria-label={`Rename ${table.name}`}
            className='h-5 flex-1 rounded border border-neutral-300 bg-white px-1 text-cp-sm text-neutral-1000 outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-50'
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitRename()
              if (event.key === 'Escape') {
                setNameDraft(table.name)
                setIsRenaming(false)
              }
            }}
          />
        ) : (
          <span className='flex-1 truncate text-cp-sm font-medium text-neutral-1000 dark:text-neutral-50'>
            {table.name}
          </span>
        )}
        <button
          type='button'
          aria-label={`Close ${table.name}`}
          className='group flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-neutral-200 dark:hover:bg-neutral-800'
          onClick={() => onRemove(table.id)}
        >
          <CloseIcon className='h-2.5 w-2.5 stroke-neutral-400 group-hover:stroke-neutral-1000 dark:group-hover:stroke-neutral-50' />
        </button>
      </div>

      <div className='min-h-0 flex-1 overflow-auto'>
        <table className='w-full table-fixed border-collapse text-cp-sm'>
          <thead className='sticky top-0 bg-white dark:bg-neutral-950'>
            <tr className='border-b border-neutral-200 dark:border-neutral-800'>
              <th className={headerCellClass}>Variable</th>
              <th className={cn(headerCellClass, 'w-24 text-right')}>Value</th>
              <th className={cn(headerCellClass, 'w-24')}>Type</th>
              <th className={cn(headerCellClass, 'w-16 text-center')}>Force</th>
              <th className='w-6' />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isForced = forcedVariables.has(row.compositeKey)
              const open = expandedKeys.has(row.compositeKey)
              const forceable = canForce(row)
              return (
                <tr
                  key={`${row.rootKey}:${row.compositeKey}`}
                  className={cn(
                    'group border-b border-neutral-100 dark:border-neutral-900',
                    isForced && 'bg-amber-50 dark:bg-amber-950/30',
                  )}
                >
                  <td className='truncate px-2 py-1' style={{ paddingLeft: `${8 + row.depth * 14}px` }}>
                    <div className='flex items-center gap-1'>
                      {row.hasChildren ? (
                        <button
                          type='button'
                          aria-label={`Expand ${row.name}`}
                          aria-expanded={open}
                          className='flex h-4 w-4 shrink-0 items-center justify-center'
                          onClick={() => toggleExpanded(row.compositeKey)}
                        >
                          <ArrowIcon
                            direction='right'
                            className={cn(
                              'h-4 w-4 stroke-brand-light transition-all',
                              open && 'rotate-270 stroke-brand',
                            )}
                          />
                        </button>
                      ) : (
                        <span className='h-4 w-4 shrink-0' />
                      )}
                      <span
                        title={row.isUnresolved ? 'This tag is not in the project the debugger knows' : undefined}
                        className={cn(
                          'truncate text-neutral-1000 dark:text-neutral-50',
                          row.isRoot && 'font-medium',
                          row.hasChildren && 'cursor-pointer',
                          row.isUnresolved && 'italic text-neutral-400 dark:text-neutral-600',
                        )}
                        onClick={row.hasChildren ? () => toggleExpanded(row.compositeKey) : undefined}
                      >
                        {row.label}
                      </span>
                    </div>
                  </td>
                  <td className='px-2 py-1 text-right'>{renderValue(row)}</td>
                  <td className='truncate px-2 py-1 uppercase text-neutral-500 dark:text-neutral-400'>{row.type}</td>
                  <td className='relative px-2 py-1 text-center'>
                    {forceable && (
                      <>
                        <button
                          type='button'
                          aria-label={`Force ${row.name}`}
                          className={cn(
                            'rounded-full border px-2 text-[10px] leading-4',
                            isForced
                              ? 'border-amber-400 bg-amber-100 text-amber-700 dark:border-amber-600 dark:bg-amber-900/40 dark:text-amber-300'
                              : 'invisible border-neutral-300 text-neutral-500 group-hover:visible dark:border-neutral-700 dark:text-neutral-400',
                          )}
                          onClick={(event) =>
                            setOpenForce(
                              openForce?.key === row.compositeKey
                                ? null
                                : { key: row.compositeKey, anchor: event.currentTarget },
                            )
                          }
                        >
                          {isForced ? 'Forced' : 'Force'}
                        </button>
                        {openForce?.key === row.compositeKey && (
                          <ForceMenu
                            isBool={row.type.toUpperCase() === 'BOOL'}
                            isForced={isForced}
                            variableName={row.name}
                            anchor={openForce.anchor}
                            onClose={() => setOpenForce(null)}
                            onForceBool={(value) => {
                              setOpenForce(null)
                              onForceBool(row, value)
                            }}
                            onForceValue={(draft) => {
                              setOpenForce(null)
                              onForceValue(row, draft)
                            }}
                            onRelease={() => {
                              setOpenForce(null)
                              onRelease(row)
                            }}
                          />
                        )}
                      </>
                    )}
                  </td>
                  <td className='px-1 py-1 text-center'>
                    {row.isRoot && (
                      <button
                        type='button'
                        aria-label={`Remove ${row.label}`}
                        className='invisible flex h-4 w-4 items-center justify-center group-hover:visible'
                        onClick={() => onRemoveEntry(table.id, row.rootKey)}
                      >
                        <CloseIcon className='h-2.5 w-2.5 stroke-neutral-400 hover:stroke-neutral-1000 dark:hover:stroke-neutral-50' />
                      </button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {rows.length === 0 && (
          <p className='p-3 text-center text-cp-sm text-neutral-400 dark:text-neutral-600'>
            Drag tags from the tree into this table.
          </p>
        )}
      </div>

      {RESIZE_HANDLES.map(({ edge, name, className }) => (
        <div
          key={edge}
          aria-label={`Resize ${table.name}${name}`}
          role='presentation'
          className={cn('absolute', className)}
          onMouseDown={startResize(edge)}
        />
      ))}
    </div>
  )
}

export { MonitorTable }
