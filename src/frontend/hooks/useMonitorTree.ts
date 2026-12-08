import { useCallback, useMemo } from 'react'

import type { DebugTreeNode } from '../../middleware/shared/ports/types'
import { useOpenPLCStore } from '../store'
import { buildDebugVariableTreeMap } from '../utils/debugger-session'

/**
 * Tags the monitoring screen offers. A running session already holds the tree the
 * debugger built; with no session the same walk runs over the project alone, so the
 * keys a table saves are the ones the next session resolves.
 */
export function useMonitorTree(): ReadonlyMap<string, DebugTreeNode> {
  const debugVariableTree = useOpenPLCStore(useCallback((s) => s.workspace.debugVariableTree, []))
  const pous = useOpenPLCStore(useCallback((s) => s.project.data.pous, []))
  const dataTypes = useOpenPLCStore(useCallback((s) => s.project.data.dataTypes, []))
  const instances = useOpenPLCStore(useCallback((s) => s.project.data.configurations.resource.instances, []))
  const systemLibraries = useOpenPLCStore(useCallback((s) => s.libraries.system, []))

  return useMemo(() => {
    if (debugVariableTree.size > 0) return debugVariableTree

    try {
      return buildDebugVariableTreeMap(pous, instances, [], { dataTypes, pous }, systemLibraries).treeMap
    } catch {
      return new Map<string, DebugTreeNode>()
    }
  }, [debugVariableTree, pous, dataTypes, instances, systemLibraries])
}
