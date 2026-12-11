import { useCallback, useMemo, useRef } from 'react'

import type { DebugTreeNode, PLCPou } from '../../middleware/shared/ports/types'
import { useOpenPLCStore } from '../store'
import { buildDebugVariableTreeMap } from '../utils/debugger-session'

const hasSameInterfaces = (left: PLCPou[], right: PLCPou[]): boolean =>
  left.length === right.length &&
  left.every(
    (pou, index) =>
      pou.name === right[index].name &&
      pou.pouType === right[index].pouType &&
      pou.interface === right[index].interface,
  )

/**
 * Tags the monitoring screen offers. A running session already holds the tree the
 * debugger built; with no session the same walk runs over the project alone, so the
 * keys a table saves are the ones the next session resolves.
 */
export function useMonitorTree(): ReadonlyMap<string, DebugTreeNode> {
  const debugVariableTree = useOpenPLCStore(useCallback((s) => s.workspace.debugVariableTree, []))
  const storePous = useOpenPLCStore(useCallback((s) => s.project.data.pous, []))
  const heldPous = useRef(storePous)
  if (!hasSameInterfaces(heldPous.current, storePous)) heldPous.current = storePous
  const pous = heldPous.current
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
