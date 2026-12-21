import { useCallback, useMemo } from 'react'

import { useOpenPLCStore } from '../store'
import { pouDebugKey, pouExternalNames } from '../utils/debug-pou-key'

/**
 * Hook that returns a memoized function to build composite keys for debug variable lookups.
 * Handles both program POUs (simple `pouName:variableName` format) and function block POUs
 * (an SFC action or transition block keys under the POU that owns its chart)
 * (resolved to `programName:fbVariableName.variableName` using the selected FB instance context).
 * A name on one of the POU's VAR_EXTERNAL globals resolves to the canonical global key.
 *
 * Uses targeted Zustand selectors so it only re-renders when the active editor,
 * the current POU's type, or the selected FB instance changes — not on every
 * unrelated project or workspace mutation.
 */
export const useDebugCompositeKey = () => {
  // An SFC action or transition block runs on the variables of the POU that owns its chart.
  const editorName = useOpenPLCStore(
    useCallback((s) => s.sfcBlocks?.find((block) => block.name === s.editor.meta.name)?.pou ?? s.editor.meta.name, []),
  )
  const pouType = useOpenPLCStore(
    useCallback((s) => s.project.data.pous.find((p) => p.name === editorName)?.pouType, [editorName]),
  )
  const pouVariables = useOpenPLCStore(
    useCallback((s) => s.project.data.pous.find((p) => p.name === editorName)?.interface?.variables, [editorName]),
  )
  const externals = useMemo(() => pouExternalNames(pouVariables ?? []), [pouVariables])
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
    (variableName: string): string => {
      const scope = fbInstanceContext
        ? `${fbInstanceContext.programName}:${fbInstanceContext.fbVariableName}.`
        : `${editorName}:`
      return pouDebugKey(variableName, scope, externals)
    },
    [fbInstanceContext, editorName, externals],
  )

  return getCompositeKey
}
