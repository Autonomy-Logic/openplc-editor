import { useCallback, useEffect, useMemo, useState } from 'react'

import type { PLCMonitorLayout } from '../../../../../../middleware/shared/ports/types'
import type { MonitorTableRect } from '../../../../../../middleware/shared/ports/types'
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
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../../store'
import { buildMonitorRows, type MonitorRow } from '../../../../../utils/monitor-rows'
import { newUuid } from '../../../../../utils/new-uuid'
import { encodeForceValue, isForcedValueHigh } from '../../../../../utils/variable-sizes'
import { toast } from '../../../[app]/toast/use-toast'

/** The layout lives in project.json, whose dirty state the editor tracks under the resource file. */
const PROJECT_FILE = 'Resource'

export type ForceVariable = (
  compositeKey: string,
  variableType: string,
  value?: boolean,
  valueBuffer?: Uint8Array,
  lookupKey?: string,
) => Promise<boolean>

const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

const lookupKeyOf = (row: MonitorRow) => (row.debugIndex !== undefined ? row.fullPath : row.compositeKey)

const sameKeys = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((key, index) => key === right[index])

/** Reports a write the runtime refused or that failed, instead of dropping it. */
async function runForce(title: string, write: () => Promise<boolean>): Promise<void> {
  try {
    const accepted = await write()
    if (!accepted) toast({ title, description: 'The runtime did not accept the request.', variant: 'fail' })
  } catch (error) {
    toast({ title, description: error instanceof Error ? error.message : String(error), variant: 'fail' })
  }
}

export type MonitoringOptions = {
  canvasWidth?: () => number
  /** Tables on screen as a header only, whose rows are not read from the PLC. */
  foldedTables?: ReadonlySet<string>
}

const NO_WIDTH = () => 0

/** State and actions of the monitor tables, shared by the canvas tab and the side panel. */
export function useMonitoring(onForceVariable: ForceVariable, options: MonitoringOptions = {}) {
  const { canvasWidth = NO_WIDTH, foldedTables = EMPTY_KEYS } = options
  const storeApi = useOpenPLCStoreApi()
  const monitor = useOpenPLCStore(useCallback((s) => s.project.data.monitor, []))
  const setMonitorLayout = useOpenPLCStore(useCallback((s) => s.projectActions.setMonitorLayout, []))
  const debugVariableIndexes = useOpenPLCStore(useCallback((s) => s.workspace.debugVariableIndexes, []))
  const isSessionOpen = useOpenPLCStore(useCallback((s) => s.workspace.isDebuggerVisible, []))
  const debugMonitorKeys = useOpenPLCStore(useCallback((s) => s.workspace.debugMonitorKeys, []))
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
  const [closingTableId, setClosingTableId] = useState<string | null>(null)

  const layout: PLCMonitorLayout = useMemo(() => monitor ?? emptyMonitorLayout(), [monitor])

  const commit = useCallback(
    (next: PLCMonitorLayout) => {
      setMonitorLayout(next)
      handleFileAndWorkspaceSavedState(PROJECT_FILE)
    },
    [setMonitorLayout, handleFileAndWorkspaceSavedState],
  )

  /** A drag ends on the layout as it is then, which a session may have pruned since the gesture began. */
  const applyGesture = useCallback(
    (id: string, change: (current: PLCMonitorLayout) => PLCMonitorLayout) => {
      const current = storeApi.getState().project.data.monitor ?? emptyMonitorLayout()
      if (current.tables.some((table) => table.id === id)) commit(change(current))
    },
    [commit, storeApi],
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

  const shownKeys = useMemo(() => {
    const keys = Object.entries(rowsByTable).flatMap(([tableId, rows]) =>
      foldedTables.has(tableId) ? [] : rows.map((row) => row.compositeKey),
    )
    return Array.from(new Set(keys))
  }, [rowsByTable, foldedTables])

  useEffect(() => {
    if (!sameKeys(shownKeys, debugMonitorKeys)) setDebugMonitorKeys(shownKeys)
  }, [shownKeys, debugMonitorKeys, setDebugMonitorKeys])

  useEffect(() => {
    return () => setDebugMonitorKeys([])
  }, [setDebugMonitorKeys])

  useEffect(() => {
    if (!isSessionOpen || tree.size === 0 || layout.tables.length === 0) return
    const pruned = pruneMonitorLayout(layout, new Set(tree.keys()))
    const changed = pruned.tables.some((table, index) => table.entries.length !== layout.tables[index].entries.length)
    if (changed) setMonitorLayout(pruned)
  }, [isSessionOpen, tree, layout, setMonitorLayout])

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
      const spot = position ?? nextMonitorTablePosition(layout.tables, canvasWidth())
      commit(createMonitorTable(layout, { id, x: spot.x, y: spot.y, entries }))
      setSelectedTableId(id)
      return id
    },
    [canvasWidth, commit, layout],
  )

  const addTags = useCallback(
    (tableId: string, keys: string[]) => {
      commit(addEntriesToMonitorTable(layout, tableId, keys))
      setSelectedTableId(tableId)
    },
    [commit, layout],
  )

  /** Double-clicking a tag sends it to the table in focus, and opens one when there is none. */
  const sendTag = useCallback(
    (compositeKey: string) => {
      const target = layout.tables.find((table) => table.id === selectedTableId) ?? layout.tables[0]
      if (!target) {
        createTable(undefined, [compositeKey])
        return
      }
      addTags(target.id, [compositeKey])
    },
    [addTags, createTable, layout.tables, selectedTableId],
  )

  const canForce = useCallback(
    (row: MonitorRow) =>
      isSessionOpen &&
      !row.hasChildren &&
      (row.debugIndex !== undefined ||
        debugVariableIndexes.has(row.fullPath) ||
        debugVariableIndexes.has(row.compositeKey)),
    [debugVariableIndexes, isSessionOpen],
  )

  const forceBool = useCallback(
    (row: MonitorRow, value: boolean) => {
      void runForce('Cannot force value', () =>
        onForceVariable(row.compositeKey, 'BOOL', value, undefined, lookupKeyOf(row)),
      )
    },
    [onForceVariable],
  )

  const release = useCallback(
    (row: MonitorRow) => {
      void runForce('Cannot release the variable', () =>
        onForceVariable(row.compositeKey, row.type, undefined, undefined, lookupKeyOf(row)),
      )
    },
    [onForceVariable],
  )

  const forceValue = useCallback(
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
    [onForceVariable],
  )

  /** A table that holds tags asks before it closes; an empty one has nothing to lose. */
  const removeTable = useCallback(
    (id: string) => {
      const table = layout.tables.find((candidate) => candidate.id === id)
      if (!table) return
      if (table.entries.length > 0) setClosingTableId(id)
      else commit(removeMonitorTable(layout, id))
    },
    [layout, commit],
  )
  const closingTable = useMemo(
    () => layout.tables.find((table) => table.id === closingTableId) ?? null,
    [layout.tables, closingTableId],
  )
  const cancelCloseTable = useCallback(() => setClosingTableId(null), [])
  const confirmCloseTable = useCallback(() => {
    if (closingTableId !== null) applyGesture(closingTableId, (current) => removeMonitorTable(current, closingTableId))
    setClosingTableId(null)
  }, [closingTableId, applyGesture])

  const monitoredCount = useMemo(() => new Set(layout.tables.flatMap((table) => table.entries)).size, [layout.tables])

  return {
    layout,
    tree,
    isSessionOpen,
    monitoredCount,
    selectedTableId,
    selectTable: setSelectedTableId,
    rowsOf: (tableId: string): MonitorRow[] => rowsByTable[tableId] ?? [],
    expandedOf: (tableId: string): ReadonlySet<string> => expandedByTable[tableId] ?? EMPTY_KEYS,
    toggleExpanded,
    createTable,
    addTags,
    sendTag,
    moveTable: (id: string, x: number, y: number) => applyGesture(id, (current) => moveMonitorTable(current, id, x, y)),
    resizeTable: (id: string, rect: MonitorTableRect) =>
      applyGesture(id, (current) => resizeMonitorTable(current, id, rect)),
    renameTable: (id: string, name: string) => commit(renameMonitorTable(layout, id, name)),
    removeTable,
    closingTable,
    confirmCloseTable,
    cancelCloseTable,
    removeEntry: (id: string, entry: string) => commit(removeEntryFromMonitorTable(layout, id, entry)),
    values: { boolValues, nonBoolValues, forcedVariables },
    canForce,
    forceBool,
    forceValue,
    release,
  }
}

export type Monitoring = ReturnType<typeof useMonitoring>
