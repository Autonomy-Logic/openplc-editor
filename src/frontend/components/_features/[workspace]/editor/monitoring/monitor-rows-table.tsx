import { useCallback, useState } from 'react'

import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { CloseIcon } from '../../../../../assets/icons/interface/Close'
import { cn } from '../../../../../utils/cn'
import {
  type MonitorRow,
  monitorTableColumns,
  type MonitorTableDensity,
  splitMonitorRowLabel,
} from '../../../../../utils/monitor-rows'
import { ForceMenu } from './force-menu'

export type MonitorValues = {
  boolValues: ReadonlyMap<string, string>
  nonBoolValues: ReadonlyMap<string, string>
  forcedVariables: ReadonlyMap<string, boolean>
}

export type MonitorRowsTableProps = {
  tableId: string
  rows: MonitorRow[]
  expandedKeys: ReadonlySet<string>
  density: MonitorTableDensity
  isSessionOpen: boolean
  values: MonitorValues
  canForce: (row: MonitorRow) => boolean
  onToggleExpanded: (id: string, compositeKey: string) => void
  onRemoveEntry: (id: string, entry: string) => void
  onForceBool: (row: MonitorRow, value: boolean) => void
  onForceValue: (row: MonitorRow, draft: string) => void
  onRelease: (row: MonitorRow) => void
}

const headerCellClass = 'px-2 py-1 text-left font-medium text-neutral-500 dark:text-neutral-400'

function valueToneClass(value: string | undefined, isForced: boolean): string {
  if (isForced) return 'text-amber-600 dark:text-amber-400'
  if (value === 'TRUE') return 'text-green-600 dark:text-green-400'
  if (value === 'FALSE') return 'text-red-600 dark:text-red-400'
  return 'text-neutral-1000 dark:text-neutral-50'
}

function rowTitle(row: MonitorRow): string {
  if (row.isUnresolved) return 'This tag is not in the project the debugger knows'
  return row.type.length > 0 ? `${row.label} : ${row.type.toUpperCase()}` : row.label
}

const MonitorRowsTable = ({
  tableId,
  rows,
  expandedKeys,
  density,
  isSessionOpen,
  values,
  canForce,
  onToggleExpanded,
  onRemoveEntry,
  onForceBool,
  onForceValue,
  onRelease,
}: MonitorRowsTableProps) => {
  const [openForce, setOpenForce] = useState<{ key: string; anchor: HTMLElement } | null>(null)
  const { boolValues, nonBoolValues, forcedVariables } = values
  const columns = monitorTableColumns(density)

  const toggleExpanded = useCallback(
    (compositeKey: string) => onToggleExpanded(tableId, compositeKey),
    [onToggleExpanded, tableId],
  )

  const hasTree = rows.some((row) => row.hasChildren || row.depth > 0)

  const renderValue = (row: MonitorRow) => {
    if (row.isUnresolved) return <span className='text-neutral-400 dark:text-neutral-600'>-</span>

    if (row.hasChildren) {
      return (
        <span className='text-neutral-400 dark:text-neutral-600'>
          {expandedKeys.has(row.compositeKey) ? '' : '...'}
        </span>
      )
    }

    const value = boolValues.get(row.compositeKey) ?? nonBoolValues.get(row.compositeKey)

    return (
      <span
        title={value}
        className={cn('block truncate font-medium', valueToneClass(value, forcedVariables.has(row.compositeKey)))}
      >
        {value ?? (isSessionOpen ? '...' : '-')}
      </span>
    )
  }

  const forceControl = (row: MonitorRow, isForced: boolean) => (
    <>
      <button
        type='button'
        aria-label={`Force ${row.name}`}
        title={isForced ? 'Forced: change or release' : 'Force'}
        className={cn(
          'shrink-0 rounded-full border px-2 text-[10px] leading-4',
          isForced
            ? 'border-amber-400 bg-amber-100 text-amber-700 dark:border-amber-600 dark:bg-amber-900/40 dark:text-amber-300'
            : 'border-neutral-300 text-neutral-500 hover:border-brand hover:text-brand dark:border-neutral-700 dark:text-neutral-400',
        )}
        onClick={(event) =>
          setOpenForce(
            openForce?.key === row.compositeKey ? null : { key: row.compositeKey, anchor: event.currentTarget },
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
  )

  const removeControl = (row: MonitorRow) => (
    <button
      type='button'
      aria-label={`Remove ${row.label}`}
      className='flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-0 outline-none focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-brand group-focus-within:opacity-100 group-hover:opacity-100'
      onClick={() => onRemoveEntry(tableId, row.rootKey)}
    >
      <CloseIcon className='h-2.5 w-2.5 stroke-neutral-400 hover:stroke-neutral-1000 dark:hover:stroke-neutral-50' />
    </button>
  )

  return (
    <table className='w-full table-fixed border-collapse text-cp-sm'>
      <thead className='sticky top-0 z-[1] bg-white dark:bg-neutral-950'>
        <tr className='border-b border-neutral-200 dark:border-neutral-800'>
          <th className={headerCellClass}>Variable</th>
          {columns.value && (
            <th className={cn(headerCellClass, 'text-right', columns.type ? 'w-24' : 'w-[72px]')}>Value</th>
          )}
          {columns.type && <th className={cn(headerCellClass, 'w-16')}>Type</th>}
          {columns.force && <th className={cn(headerCellClass, 'w-16 px-1 text-center')}>Force</th>}
          <th className='w-6' />
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const isForced = forcedVariables.has(row.compositeKey)
          const open = expandedKeys.has(row.compositeKey)
          const forceable = canForce(row)
          const { prefix, name } = splitMonitorRowLabel(row)
          return (
            <tr
              key={`${row.rootKey}:${row.compositeKey}`}
              data-monitor-row={row.label}
              className={cn(
                'group border-b border-neutral-100 dark:border-neutral-900',
                isForced && 'bg-amber-50 dark:bg-amber-950/30',
              )}
            >
              <td className='px-2 py-1' style={{ paddingLeft: `${8 + row.depth * (columns.type ? 14 : 10)}px` }}>
                <div className='flex min-w-0 items-center gap-1'>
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
                        className={cn('h-4 w-4 stroke-brand-light transition-all', open && 'rotate-270 stroke-brand')}
                      />
                    </button>
                  ) : (
                    hasTree && <span className='h-4 w-4 shrink-0' />
                  )}
                  <span
                    title={rowTitle(row)}
                    className={cn(
                      'flex min-w-0 text-neutral-1000 dark:text-neutral-50',
                      row.isRoot && 'font-medium',
                      row.hasChildren && 'cursor-pointer',
                      row.isUnresolved && 'italic text-neutral-400 dark:text-neutral-600',
                    )}
                    onClick={row.hasChildren ? () => toggleExpanded(row.compositeKey) : undefined}
                  >
                    {prefix.length > 0 && (
                      <span className='min-w-0 shrink-[1000] truncate font-normal text-neutral-500 dark:text-neutral-400'>
                        {prefix}
                      </span>
                    )}
                    <span className='truncate'>{name}</span>
                  </span>
                </div>
              </td>
              {columns.value && <td className='px-2 py-1 text-right'>{renderValue(row)}</td>}
              {columns.type && (
                <td className='truncate px-2 py-1 uppercase text-neutral-500 dark:text-neutral-400'>{row.type}</td>
              )}
              {columns.force && <td className='px-1 py-1 text-center'>{forceable && forceControl(row, isForced)}</td>}
              <td className='px-1 py-1 text-center'>{row.isRoot && removeControl(row)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export { MonitorRowsTable }
