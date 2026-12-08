import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { PLCMonitorLayout } from '../../../../../../middleware/shared/ports/types'
import {
  addEntriesToMonitorTable,
  createMonitorTable,
  emptyMonitorLayout,
  moveMonitorTable,
  nextMonitorTablePosition,
  pruneMonitorLayout,
  removeEntryFromMonitorTable,
  removeMonitorTable,
  renameMonitorTable,
  resizeMonitorTable,
} from '../../../../../../middleware/shared/utils/monitor-layout'
import {
  useDebugBoolValuesMap,
  useDebugForcedVariablesMap,
  useDebugNonBoolValuesMap,
} from '../../../../../hooks/use-debug-value'
import { useMonitorTree } from '../../../../../hooks/useMonitorTree'
import { useOpenPLCStore } from '../../../../../store'
import { cn } from '../../../../../utils/cn'
import { buildMonitorRows, type MonitorRow } from '../../../../../utils/monitor-rows'
import { newUuid } from '../../../../../utils/new-uuid'
import { encodeForceValue, isForcedValueHigh } from '../../../../../utils/variable-sizes'
import { toast } from '../../../[app]/toast/use-toast'
import { MONITOR_TAG_MIME } from './drag-payload'
import { MonitorTable } from './monitor-table'
import { TagTree } from './tag-tree'

/** The layout lives in project.json, whose dirty state the editor tracks under the resource file. */
const PROJECT_FILE = 'Resource'

export type MonitoringEditorProps = {
  onForceVariable: (
    compositeKey: string,
    variableType: string,
    value?: boolean,
    valueBuffer?: Uint8Array,
    lookupKey?: string,
  ) => Promise<void>
}

const toolbarButtonClass =
  'flex h-[30px] items-center rounded-md bg-brand px-3 font-caption text-xs font-medium text-white outline-none hover:bg-brand-medium-dark focus:bg-brand-medium disabled:opacity-50'

const MonitoringEditor = ({ onForceVariable }: MonitoringEditorProps) => {
  const monitor = useOpenPLCStore(useCallback((s) => s.project.data.monitor, []))
  const setMonitorLayout = useOpenPLCStore(useCallback((s) => s.projectActions.setMonitorLayout, []))
  const debugVariableIndexes = useOpenPLCStore(useCallback((s) => s.workspace.debugVariableIndexes, []))
  const isDebuggerVisible = useOpenPLCStore(useCallback((s) => s.workspace.isDebuggerVisible, []))
  const setDebugMonitorKeys = useOpenPLCStore(useCallback((s) => s.workspaceActions.setDebugMonitorKeys, []))
  const handleFileAndWorkspaceSavedState = useOpenPLCStore(
    useCallback((s) => s.sharedWorkspaceActions.handleFileAndWorkspaceSavedState, []),
  )

  const boolValues = useDebugBoolValuesMap()
  const nonBoolValues = useDebugNonBoolValuesMap()
  const forcedVariables = useDebugForcedVariablesMap()
  const tree = useMonitorTree()

  const [selectedTableId, setSelectedTableId] = useState<string | null>(null)
  const [expandedByTable, setExpandedByTable] = useState<Record<string, Set<string>>>({})
  const canvas = useRef<HTMLDivElement>(null)

  const layout: PLCMonitorLayout = useMemo(() => monitor ?? emptyMonitorLayout(), [monitor])

  const commit = useCallback(
    (next: PLCMonitorLayout) => {
      setMonitorLayout(next)
      handleFileAndWorkspaceSavedState(PROJECT_FILE)
    },
    [setMonitorLayout, handleFileAndWorkspaceSavedState],
  )

  const rowsByTable = useMemo(() => {
    const result: Record<string, MonitorRow[]> = {}
    for (const table of layout.tables) {
      result[table.id] = buildMonitorRows({
        tree,
        entries: table.entries,
        expandedKeys: expandedByTable[table.id],
      })
    }
    return result
  }, [layout.tables, tree, expandedByTable])

  // Only the rows a table actually shows are polled, so a collapsed struct costs nothing.
  const publishedKeys = useRef('')
  useEffect(() => {
    const keys = Object.values(rowsByTable).flatMap((rows) => rows.map((row) => row.compositeKey))
    const unique = Array.from(new Set(keys))
    const fingerprint = unique.join('\u0000')
    if (fingerprint === publishedKeys.current) return
    publishedKeys.current = fingerprint
    setDebugMonitorKeys(unique)
  }, [rowsByTable, setDebugMonitorKeys])

  useEffect(() => {
    return () => {
      publishedKeys.current = ''
      setDebugMonitorKeys([])
    }
  }, [setDebugMonitorKeys])

  // A tag the project no longer declares leaves no dead row behind. Only a running
  // session is authoritative: the tree built from the project alone may resolve less.
  useEffect(() => {
    if (!isDebuggerVisible || tree.size === 0 || layout.tables.length === 0) return
    const pruned = pruneMonitorLayout(layout, new Set(tree.keys()))
    const changed = pruned.tables.some((table, index) => table.entries.length !== layout.tables[index].entries.length)
    if (changed) setMonitorLayout(pruned)
  }, [isDebuggerVisible, tree, layout, setMonitorLayout])

  const toggleExpanded = useCallback((tableId: string, compositeKey: string) => {
    setExpandedByTable((previous) => {
      const current = new Set(previous[tableId] ?? [])
      if (current.has(compositeKey)) current.delete(compositeKey)
      else current.add(compositeKey)
      return { ...previous, [tableId]: current }
    })
  }, [])

  const createTable = useCallback(
    (position?: { x: number; y: number }, entries: string[] = []) => {
      const id = newUuid()
      const spot = position ?? nextMonitorTablePosition(layout.tables, canvas.current?.clientWidth ?? 0)
      commit(createMonitorTable(layout, { id, x: spot.x, y: spot.y, entries }))
      setSelectedTableId(id)
      return id
    },
    [commit, layout],
  )

  const handleDropTags = useCallback(
    (tableId: string, keys: string[]) => {
      commit(addEntriesToMonitorTable(layout, tableId, keys))
      setSelectedTableId(tableId)
    },
    [commit, layout],
  )

  const handleCanvasDrop = useCallback(
    (event: React.DragEvent) => {
      const payload = event.dataTransfer.getData(MONITOR_TAG_MIME)
      if (payload.length === 0) return
      event.preventDefault()
      createTable(dropPosition(event, canvas.current), payload.split('\n'))
    },
    [createTable],
  )

  /** Double-clicking a tag sends it to the table in focus, and opens one when there is none. */
  const handleSendTag = useCallback(
    (compositeKey: string) => {
      const target = layout.tables.find((table) => table.id === selectedTableId) ?? layout.tables[0]
      if (!target) {
        createTable(undefined, [compositeKey])
        return
      }
      handleDropTags(target.id, [compositeKey])
    },
    [createTable, handleDropTags, layout.tables, selectedTableId],
  )

  const lookupKeyOf = useCallback(
    (row: MonitorRow) => (row.debugIndex !== undefined ? row.fullPath : row.compositeKey),
    [],
  )

  const canForce = useCallback(
    (row: MonitorRow) =>
      isDebuggerVisible &&
      !row.hasChildren &&
      (row.debugIndex !== undefined ||
        debugVariableIndexes.has(row.fullPath) ||
        debugVariableIndexes.has(row.compositeKey)),
    [debugVariableIndexes, isDebuggerVisible],
  )

  /** Reports a rejected write instead of dropping it. */
  const runForce = useCallback(async (title: string, write: () => Promise<unknown>): Promise<void> => {
    try {
      await write()
    } catch (error) {
      toast({ title, description: error instanceof Error ? error.message : String(error), variant: 'fail' })
    }
  }, [])

  const handleForceBool = useCallback(
    (row: MonitorRow, value: boolean) => {
      void runForce('Cannot force value', () =>
        onForceVariable(row.compositeKey, 'BOOL', value, undefined, lookupKeyOf(row)),
      )
    },
    [lookupKeyOf, onForceVariable, runForce],
  )

  const handleRelease = useCallback(
    (row: MonitorRow) => {
      void runForce('Cannot release the variable', () =>
        onForceVariable(row.compositeKey, row.type, undefined, undefined, lookupKeyOf(row)),
      )
    },
    [lookupKeyOf, onForceVariable, runForce],
  )

  const handleForceValue = useCallback(
    (row: MonitorRow, draft: string) => {
      const candidate = draft.trim()
      if (candidate.length === 0) return

      let valueBuffer: Uint8Array
      try {
        valueBuffer = encodeForceValue(candidate, row.type, row.enumValues)
      } catch (error) {
        toast({
          title: 'Cannot force value',
          description: error instanceof Error ? error.message : String(error),
          variant: 'fail',
        })
        return
      }

      void runForce('Cannot force value', () =>
        onForceVariable(row.compositeKey, row.type, isForcedValueHigh(candidate), valueBuffer, lookupKeyOf(row)),
      )
    },
    [lookupKeyOf, onForceVariable, runForce],
  )

  const monitoredCount = useMemo(() => new Set(layout.tables.flatMap((table) => table.entries)).size, [layout.tables])

  return (
    <div
      aria-label='Monitoring editor'
      className='flex h-full w-full flex-col gap-2 overflow-hidden text-neutral-1000 dark:text-neutral-50'
    >
      <div className='flex flex-wrap items-center gap-2'>
        <button type='button' className={toolbarButtonClass} onClick={() => createTable()}>
          New table
        </button>
        {!isDebuggerVisible && (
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
        <TagTree tree={tree} onSendTag={handleSendTag} />
        <div
          ref={canvas}
          aria-label='Monitoring canvas'
          className={cn(
            'relative min-h-0 flex-1 overflow-auto rounded-lg border border-dashed border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900',
          )}
          onDragOver={(event) => event.preventDefault()}
          onDrop={handleCanvasDrop}
          onMouseDown={(event) => {
            if (event.target === canvas.current) setSelectedTableId(null)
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
              rows={rowsByTable[table.id] ?? []}
              expandedKeys={expandedByTable[table.id] ?? EMPTY_KEYS}
              isSelected={selectedTableId === table.id}
              isSessionOpen={isDebuggerVisible}
              boolValues={boolValues}
              nonBoolValues={nonBoolValues}
              forcedVariables={forcedVariables}
              canForce={canForce}
              onSelect={setSelectedTableId}
              onToggleExpanded={toggleExpanded}
              onMove={(id, x, y) => commit(moveMonitorTable(layout, id, x, y))}
              onResize={(id, rect) => commit(resizeMonitorTable(layout, id, rect))}
              onRename={(id, name) => commit(renameMonitorTable(layout, id, name))}
              onRemove={(id) => commit(removeMonitorTable(layout, id))}
              onDropTags={handleDropTags}
              onRemoveEntry={(id, entry) => commit(removeEntryFromMonitorTable(layout, id, entry))}
              onForceBool={handleForceBool}
              onForceValue={handleForceValue}
              onRelease={handleRelease}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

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
