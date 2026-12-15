import { PanelRight } from 'lucide-react'
import { useCallback, useRef } from 'react'

import type { PLCMonitorLayout } from '../../../../../../middleware/shared/ports/types'
import { cn } from '../../../../../utils/cn'
import { CloseTableDialog } from './close-table-dialog'
import { MONITOR_TAG_MIME } from './drag-payload'
import { MonitorTable } from './monitor-table'
import { TagTree } from './tag-tree'
import { type ForceVariable, useMonitoring } from './use-monitoring'
import { useMonitoringPlacement } from './use-monitoring-placement'

export type MonitoringEditorProps = {
  onForceVariable: ForceVariable
}

const toolbarButtonClass =
  'flex h-[30px] items-center rounded-md bg-brand px-3 font-caption text-xs font-medium text-white outline-none hover:bg-brand-medium-dark focus:bg-brand-medium disabled:opacity-50'

const secondaryButtonClass =
  'flex h-[30px] items-center rounded-md border border-neutral-200 px-3 font-caption text-xs font-medium text-neutral-1000 outline-none hover:bg-neutral-100 focus:border-brand dark:border-neutral-800 dark:text-neutral-50 dark:hover:bg-neutral-900'

const MonitoringEditor = ({ onForceVariable }: MonitoringEditorProps) => {
  const canvas = useRef<HTMLDivElement>(null)
  const canvasWidth = useCallback(() => canvas.current?.clientWidth ?? 0, [])
  const monitoring = useMonitoring(onForceVariable, { canvasWidth })
  const { layout, isSessionOpen, monitoredCount, createTable, selectTable } = monitoring

  const { dock } = useMonitoringPlacement()

  const handleCanvasDrop = useCallback(
    (event: React.DragEvent) => {
      const payload = event.dataTransfer.getData(MONITOR_TAG_MIME)
      if (payload.length === 0) return
      event.preventDefault()
      createTable(dropPosition(event, canvas.current), payload.split('\n'))
    },
    [createTable],
  )

  return (
    <div
      aria-label='Monitoring editor'
      className='flex h-full w-full flex-col gap-2 overflow-hidden text-neutral-1000 dark:text-neutral-50'
    >
      <div className='flex flex-wrap items-center gap-2'>
        <button type='button' className={toolbarButtonClass} onClick={() => createTable()}>
          New table
        </button>
        <button
          type='button'
          aria-pressed={false}
          className={cn(secondaryButtonClass, 'gap-1.5')}
          title='Show the tables in a panel on the right, beside the program'
          onClick={dock}
        >
          <PanelRight aria-hidden className='h-3.5 w-3.5' />
          Side panel view
        </button>
        {!isSessionOpen && (
          <span className='font-caption text-xs font-normal text-neutral-400 dark:text-neutral-600'>
            Values appear once the PLC is running.
          </span>
        )}
        <span className='ml-auto font-caption text-xs font-normal text-neutral-500 dark:text-neutral-400'>
          {layout.tables.length} {layout.tables.length === 1 ? 'table' : 'tables'}, {monitoredCount}{' '}
          {monitoredCount === 1 ? 'tag' : 'tags'}
        </span>
      </div>

      <div className='flex min-h-0 flex-1 gap-2'>
        <TagTree tree={monitoring.tree} onSendTag={monitoring.sendTag} className='h-full w-60 shrink-0' />
        <div
          ref={canvas}
          aria-label='Monitoring canvas'
          className={cn(
            'relative min-h-0 flex-1 overflow-auto rounded-lg border border-dashed border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900',
          )}
          onDragOver={(event) => event.preventDefault()}
          onDrop={handleCanvasDrop}
          onMouseDown={(event) => {
            if (event.target === canvas.current) selectTable(null)
          }}
        >
          {layout.tables.length === 0 && (
            <p className='pointer-events-none absolute inset-0 flex items-center justify-center text-cp-sm text-neutral-400 dark:text-neutral-600'>
              Drag a tag here to open a table.
            </p>
          )}
          <div aria-hidden className='pointer-events-none absolute left-0 top-0' style={canvasExtent(layout.tables)} />
          {layout.tables.map((table) => (
            <MonitorTable
              key={table.id}
              table={table}
              rows={monitoring.rowsOf(table.id)}
              expandedKeys={monitoring.expandedOf(table.id)}
              isSelected={monitoring.selectedTableId === table.id}
              isSessionOpen={isSessionOpen}
              values={monitoring.values}
              canForce={monitoring.canForce}
              onSelect={selectTable}
              onToggleExpanded={monitoring.toggleExpanded}
              onMove={monitoring.moveTable}
              onResize={monitoring.resizeTable}
              onRename={monitoring.renameTable}
              onRemove={monitoring.removeTable}
              onDropTags={monitoring.addTags}
              onRemoveEntry={monitoring.removeEntry}
              onForceBool={monitoring.forceBool}
              onForceValue={monitoring.forceValue}
              onRelease={monitoring.release}
            />
          ))}
        </div>
      </div>
      <CloseTableDialog
        table={monitoring.closingTable}
        onConfirm={monitoring.confirmCloseTable}
        onCancel={monitoring.cancelCloseTable}
      />
    </div>
  )
}

/** Keeps the canvas scrollable down to the farthest table: absolutely placed tables add no flow of their own. */
function canvasExtent(tables: PLCMonitorLayout['tables']): { width: number; height: number } {
  return {
    width: tables.reduce((widest, table) => Math.max(widest, table.x + table.width + 16), 0),
    height: tables.reduce((tallest, table) => Math.max(tallest, table.y + table.height + 16), 0),
  }
}

/** Where the pointer let the tag go, in canvas coordinates; undefined when the event carries no usable point. */
function dropPosition(event: React.DragEvent, element: HTMLDivElement | null): { x: number; y: number } | undefined {
  if (!element || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return undefined
  const bounds = element.getBoundingClientRect()
  return {
    x: Math.max(0, event.clientX - bounds.left + element.scrollLeft),
    y: Math.max(0, event.clientY - bounds.top + element.scrollTop),
  }
}

export { MonitoringEditor }
export { MonitoringPanel } from './monitoring-panel'
