import { useCallback, useMemo } from 'react'

import type { PLCGlobalVariableList, PLCVariable } from '../../middleware/shared/ports/types'
import { useOpenPLCStore } from '../store'
import { resolveReferenceCompositeKey } from '../utils/debug-variable-finder'

const NO_VARIABLES: PLCVariable[] = []
const NO_GLOBAL_VARIABLE_LISTS: PLCGlobalVariableList[] = []

/**
 * Hook that returns a memoized function to build composite keys for debug variable lookups.
 * Handles both program POUs (simple `pouName:variableName` format) and function block POUs
 * (resolved to `programName:fbVariableName.variableName` using the selected FB instance context).
 * A reference to a global (a VAR_EXTERNAL of the POU, or a global variable list member such as
 * `Equipment.Motor2.Running`) resolves to the canonical `Config0:<reference>` key the debug tree uses.
 *
 * Uses targeted Zustand selectors so it only re-renders when the active editor,
 * the current POU's type, or the selected FB instance changes — not on every
 * unrelated project or workspace mutation.
 */
export const useDebugCompositeKey = () => {
  const editorName = useOpenPLCStore(useCallback((s) => s.editor.meta.name, []))
  const pouType = useOpenPLCStore(
    useCallback((s) => s.project.data.pous.find((p) => p.name === s.editor.meta.name)?.pouType, []),
  )
  const pouVariables = useOpenPLCStore(
    useCallback(
      (s) => s.project.data.pous.find((p) => p.name === s.editor.meta.name)?.interface?.variables ?? NO_VARIABLES,
      [],
    ),
  )
  const globalVariableLists = useOpenPLCStore(
    useCallback((s) => s.project.data.globalVariableLists ?? NO_GLOBAL_VARIABLE_LISTS, []),
  )
  const globalVariableListNames = useMemo(() => globalVariableLists.map((gvl) => gvl.name), [globalVariableLists])
  const fbSelectedInstance = useOpenPLCStore(useCallback((s) => s.workspace.fbSelectedInstance, []))
  const fbDebugInstances = useOpenPLCStore(useCallback((s) => s.workspace.fbDebugInstances, []))

  const fbInstanceContext = useMemo(() => {
    if (pouType !== 'function-block') return null
    const fbTypeKey = editorName.toUpperCase()
    const selectedKey = fbSelectedInstance.get(fbTypeKey)
    if (!selectedKey) return null
    const instances = fbDebugInstances.get(fbTypeKey) || []
    return instances.find((inst) => inst.key === selectedKey) || null
  }, [pouType, editorName, fbSelectedInstance, fbDebugInstances])

  const getCompositeKey = useCallback(
    (variableName: string): string =>
      resolveReferenceCompositeKey(variableName, pouVariables, globalVariableListNames, (name) =>
        fbInstanceContext
          ? `${fbInstanceContext.programName}:${fbInstanceContext.fbVariableName}.${name}`
          : `${editorName}:${name}`,
      ),
    [fbInstanceContext, editorName, pouVariables, globalVariableListNames],
  )

  return getCompositeKey
}
