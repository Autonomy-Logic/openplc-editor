import { useState } from 'react'

import type { PLCMonitorTable } from '../../../../../../middleware/shared/ports/types'
import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { CloseIcon } from '../../../../../assets/icons/interface/Close'
import { cn } from '../../../../../utils/cn'
import type { MonitorRow, MonitorTableDensity } from '../../../../../utils/monitor-rows'
import { MONITOR_TAG_MIME } from './drag-payload'
import { MonitorRowsTable, type MonitorValues } from './monitor-rows-table'
import { TableName } from './table-name'
import { useTableRename } from './use-table-rename'

export type MonitorSectionProps = {
  table: PLCMonitorTable
  rows: MonitorRow[]
  expandedKeys: ReadonlySet<string>
  density: MonitorTableDensity
  isSelected: boolean
  isCollapsed: boolean
  isSessionOpen: boolean
  values: MonitorValues
  canForce: (row: MonitorRow) => boolean
  onSelect: (id: string) => void
  onToggleCollapsed: (id: string) => void
  onToggleExpanded: (id: string, compositeKey: string) => void
  onRename: (id: string, name: string) => void
  onRemove: (id: string) => void
  onDropTags: (id: string, keys: string[]) => void
  onRemoveEntry: (id: string, entry: string) => void
  onForceBool: (row: MonitorRow, value: boolean) => void
  onForceValue: (row: MonitorRow, draft: string) => void
  onRelease: (row: MonitorRow) => void
}

const MonitorSection = ({
  table,
  rows,
  expandedKeys,
  density,
  isSelected,
  isCollapsed,
  isSessionOpen,
  values,
  canForce,
  onSelect,
  onToggleCollapsed,
  onToggleExpanded,
  onRename,
  onRemove,
  onDropTags,
  onRemoveEntry,
  onForceBool,
  onForceValue,
  onRelease,
}: MonitorSectionProps) => {
  const [isDropTarget, setIsDropTarget] = useState(false)
  const rename = useTableRename(table.name, (name) => onRename(table.id, name))

  return (
    <section
      aria-label={`Monitor table ${table.name}`}
      className={cn(
        'shrink-0 rounded-md border bg-white dark:bg-neutral-950',
        isSelected ? 'border-brand dark:border-brand' : 'border-neutral-200 dark:border-neutral-800',
        isDropTarget && 'ring-2 ring-brand',
      )}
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
        className={cn(
          'flex items-center gap-1 rounded-t-md bg-neutral-50 px-1 py-1 dark:bg-neutral-900',
          isCollapsed ? 'rounded-b-md' : 'border-b border-neutral-200 dark:border-neutral-800',
        )}
        onDoubleClick={rename.begin}
      >
        <button
          type='button'
          aria-label={`Collapse ${table.name}`}
          aria-expanded={!isCollapsed}
          className='flex h-4 w-4 shrink-0 items-center justify-center'
          onClick={() => onToggleCollapsed(table.id)}
        >
          <ArrowIcon
            direction='right'
            className={cn('h-4 w-4 stroke-brand-light transition-all', !isCollapsed && 'rotate-270 stroke-brand')}
          />
        </button>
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

      {!isCollapsed &&
        (rows.length === 0 ? (
          <p className='p-3 text-center text-cp-sm text-neutral-400 dark:text-neutral-600'>
            Drag tags from the list into this table.
          </p>
        ) : (
          <MonitorRowsTable
            tableId={table.id}
            rows={rows}
            expandedKeys={expandedKeys}
            density={density}
            isSessionOpen={isSessionOpen}
            values={values}
            canForce={canForce}
            onToggleExpanded={onToggleExpanded}
            onRemoveEntry={onRemoveEntry}
            onForceBool={onForceBool}
            onForceValue={onForceValue}
            onRelease={onRelease}
          />
        ))}
    </section>
  )
}

export { MonitorSection }
