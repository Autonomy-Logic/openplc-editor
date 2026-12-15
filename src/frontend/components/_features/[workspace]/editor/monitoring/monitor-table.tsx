import { useCallback, useRef, useState } from 'react'

import type { MonitorTableRect, PLCMonitorTable } from '../../../../../../middleware/shared/ports/types'
import { MONITOR_TABLE_MIN_SIZE } from '../../../../../../middleware/shared/utils/monitor-layout'
import { CloseIcon } from '../../../../../assets/icons/interface/Close'
import { cn } from '../../../../../utils/cn'
import { type MonitorRow, monitorTableDensity } from '../../../../../utils/monitor-rows'
import { MONITOR_TAG_MIME } from './drag-payload'
import { MonitorRowsTable, type MonitorValues } from './monitor-rows-table'
import { TableName } from './table-name'
import { useTableRename } from './use-table-rename'

export type MonitorTableProps = {
  table: PLCMonitorTable
  rows: MonitorRow[]
  expandedKeys: ReadonlySet<string>
  isSelected: boolean
  isSessionOpen: boolean
  values: MonitorValues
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

const MonitorTable = ({
  table,
  rows,
  expandedKeys,
  isSelected,
  isSessionOpen,
  values,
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
  const rename = useTableRename(table.name, (name) => onRename(table.id, name))
  const { isRenaming } = rename
  const [isDropTarget, setIsDropTarget] = useState(false)
  const [preview, setPreview] = useState<MonitorTableRect | null>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)

  const { x, y, width, height } = preview ?? table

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
        onDoubleClick={rename.begin}
      >
        <TableName name={table.name} rename={rename} />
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
        <MonitorRowsTable
          tableId={table.id}
          rows={rows}
          expandedKeys={expandedKeys}
          density={monitorTableDensity(width)}
          isSessionOpen={isSessionOpen}
          values={values}
          canForce={canForce}
          onToggleExpanded={onToggleExpanded}
          onRemoveEntry={onRemoveEntry}
          onForceBool={onForceBool}
          onForceValue={onForceValue}
          onRelease={onRelease}
        />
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
