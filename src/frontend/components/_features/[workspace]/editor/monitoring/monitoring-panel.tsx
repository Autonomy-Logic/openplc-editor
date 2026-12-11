import { PanelRight, Plus } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { CloseIcon } from '../../../../../assets/icons/interface/Close'
import { cn } from '../../../../../utils/cn'
import { monitorTableDensity } from '../../../../../utils/monitor-rows'
import { CloseTableDialog } from './close-table-dialog'
import { MONITOR_TAG_MIME } from './drag-payload'
import { MonitorSection } from './monitor-section'
import { TagTree } from './tag-tree'
import { type ForceVariable, useMonitoring } from './use-monitoring'
import { useMonitoringPlacement } from './use-monitoring-placement'

export type MonitoringPanelProps = {
  onForceVariable: ForceVariable
}

const iconButtonClass =
  'group flex h-6 w-6 shrink-0 items-center justify-center rounded outline-none hover:bg-neutral-100 focus-visible:ring-1 focus-visible:ring-brand dark:hover:bg-neutral-900'

const iconClass =
  'stroke-neutral-500 group-hover:stroke-neutral-1000 dark:stroke-neutral-400 dark:group-hover:stroke-neutral-50'

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => setWidth(element.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return { ref, width }
}

const MonitoringPanel = ({ onForceVariable }: MonitoringPanelProps) => {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const monitoring = useMonitoring(onForceVariable, { foldedTables: collapsed })
  const { layout, isSessionOpen, monitoredCount, createTable, selectTable } = monitoring
  const { openAsTab, hide } = useMonitoringPlacement()
  const { ref: list, width } = useElementWidth<HTMLDivElement>()

  const [isTagListOpen, setIsTagListOpen] = useState(monitoredCount === 0)

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleListDrop = useCallback(
    (event: React.DragEvent) => {
      const payload = event.dataTransfer.getData(MONITOR_TAG_MIME)
      if (payload.length === 0) return
      event.preventDefault()
      createTable(undefined, payload.split('\n'))
    },
    [createTable],
  )

  return (
    <aside
      aria-label='Monitoring panel'
      className='flex h-full w-full min-w-0 flex-col overflow-hidden rounded-lg border-2 border-neutral-200 bg-white text-neutral-1000 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-50'
    >
      <div className='flex items-center gap-1 border-b border-neutral-200 px-2 py-1.5 dark:border-neutral-800'>
        <span className='truncate font-caption text-xs font-medium'>Monitoring</span>
        <span className='truncate font-caption text-[10px] font-normal text-neutral-400 dark:text-neutral-600'>
          {monitoredCount} {monitoredCount === 1 ? 'tag' : 'tags'}
        </span>
        <span className='flex-1' />
        <button
          type='button'
          aria-label='New table'
          title='New table'
          className={iconButtonClass}
          onClick={() => createTable()}
        >
          <Plus aria-hidden className={cn('h-3.5 w-3.5', iconClass)} />
        </button>
        <button
          type='button'
          aria-label='Side panel view'
          aria-pressed
          title='Side panel view is on. Click to go back to the Monitoring tab'
          className={cn(iconButtonClass, 'bg-neutral-100 dark:bg-neutral-900')}
          onClick={openAsTab}
        >
          <PanelRight aria-hidden className='h-3.5 w-3.5 stroke-brand dark:stroke-brand-light' />
        </button>
        <button
          type='button'
          aria-label='Hide monitoring panel'
          title='Hide panel'
          className={iconButtonClass}
          onClick={hide}
        >
          <CloseIcon className={cn('h-2.5 w-2.5', iconClass)} />
        </button>
      </div>

      <div className='border-b border-neutral-200 dark:border-neutral-800'>
        <button
          type='button'
          aria-label='Tags'
          aria-expanded={isTagListOpen}
          className='flex w-full items-center gap-1 px-1 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900'
          onClick={() => setIsTagListOpen((open) => !open)}
        >
          <ArrowIcon
            direction='right'
            className={cn(
              'h-4 w-4 shrink-0 stroke-brand-light transition-all',
              isTagListOpen && 'rotate-270 stroke-brand',
            )}
          />
          <span className='text-cp-sm font-medium'>Tags</span>
          <span className='truncate text-[10px] text-neutral-400 dark:text-neutral-600'>
            drag or double-click to monitor
          </span>
        </button>
        {isTagListOpen && (
          <div className='px-2 pb-2'>
            <TagTree tree={monitoring.tree} onSendTag={monitoring.sendTag} className='h-56' />
          </div>
        )}
      </div>

      <div
        ref={list}
        aria-label='Monitoring tables'
        className='flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden bg-neutral-50 p-2 dark:bg-neutral-900'
        onDragOver={(event) => event.preventDefault()}
        onDrop={handleListDrop}
        onMouseDown={(event) => {
          if (event.target === list.current) selectTable(null)
        }}
      >
        {layout.tables.map((table) => (
          <MonitorSection
            key={table.id}
            table={table}
            rows={monitoring.rowsOf(table.id)}
            expandedKeys={monitoring.expandedOf(table.id)}
            density={monitorTableDensity(width)}
            isSelected={monitoring.selectedTableId === table.id}
            isCollapsed={collapsed.has(table.id)}
            isSessionOpen={isSessionOpen}
            values={monitoring.values}
            canForce={monitoring.canForce}
            onSelect={selectTable}
            onToggleCollapsed={toggleCollapsed}
            onToggleExpanded={monitoring.toggleExpanded}
            onRename={monitoring.renameTable}
            onRemove={monitoring.removeTable}
            onDropTags={monitoring.addTags}
            onRemoveEntry={monitoring.removeEntry}
            onForceBool={monitoring.forceBool}
            onForceValue={monitoring.forceValue}
            onRelease={monitoring.release}
          />
        ))}
        {layout.tables.length === 0 && (
          <p className='pointer-events-none m-auto px-3 text-center text-cp-sm text-neutral-400 dark:text-neutral-600'>
            Drag a tag here to open a table.
          </p>
        )}
        {!isSessionOpen && layout.tables.length > 0 && (
          <p className='pointer-events-none px-1 text-center font-caption text-[10px] text-neutral-400 dark:text-neutral-600'>
            Values appear once the PLC is running.
          </p>
        )}
      </div>
      <CloseTableDialog
        table={monitoring.closingTable}
        onConfirm={monitoring.confirmCloseTable}
        onCancel={monitoring.cancelCloseTable}
      />
    </aside>
  )
}

export { MonitoringPanel }
