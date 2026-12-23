import { useCallback } from 'react'

import { useOpenPLCStore, useOpenPLCStoreApi } from '../store'
import { flushFlowWriteBacks } from '../store/slices/shared/flow-writeback'
import { linkedPous, type LinkedRevert } from '../store/slices/shared/linked-pous'

/**
 * Convenience hook wrapping snapshotActions.pushToHistory(). `linked` names other POUs the same edit changes; their
 * bodies and LD/FBD flows go into the snapshot, so one undo restores them all; `linkedRevert` is the rename that
 * reverts one of them edited since.
 * Captures the current POU state (variables, body, globalVariables, and
 * graphical flow state for LD/FBD) and pushes it to the undo history.
 * Names that resolve to a data type instead of a POU capture the data
 * type entry (`dataTypes`) so datatype editors share the same history.
 *
 * State is read via getState() at capture time (not subscribed): the hook
 * never re-renders its consumers and `captureAndPush` keeps a stable identity.
 *
 * Snapshots hold plain references into the store state — no deep clone. The
 * store is immer-managed (frozen, copy-on-write), so later edits produce new
 * objects and can never reach a captured snapshot. The previous JSON
 * round-trips cloned the full body, both flows and all globals on every
 * capture (~150-200 MB of transient garbage per edit burst on large
 * projects).
 */
export function usePouSnapshot() {
  const store = useOpenPLCStoreApi()
  const { pushToHistory, undo, redo } = useOpenPLCStore((state) => state.snapshotActions)

  const captureAndPush = useCallback(
    (pouName: string, linked: readonly string[] = [], linkedRevert?: LinkedRevert) => {
      // A debounced graphical write-back may still be pending — flush it so
      // the snapshot can't pair a stale body with a fresh flow. A failed flush
      // leaves the body stale, so there is nothing coherent to capture.
      if (flushFlowWriteBacks(store.getState, pouName).length > 0) return
      if (linked.some((name) => flushFlowWriteBacks(store.getState, name).length > 0)) return
      const state = store.getState()
      const { project, ladderFlows, fbdFlows } = state
      const pou = project.data.pous.find((p) => p.name === pouName)
      if (!pou) {
        const dataType = project.data.dataTypes.find((d) => d.name === pouName)
        if (!dataType) return
        pushToHistory(pouName, { variables: [], body: null, dataTypes: [dataType] })
        return
      }

      pushToHistory(pouName, {
        variables: pou.interface?.variables ?? [],
        body: pou.body.value,
        ladderFlow: ladderFlows.find((f) => f.name === pouName),
        fbdFlow: fbdFlows.find((f) => f.name === pouName),
        globalVariables: project.data.configurations.resource.globalVariables,
        ...(linked.length > 0 && { linkedPous: linkedPous(state, linked) }),
        ...(linked.length > 0 && linkedRevert && { linkedRevert }),
      })
    },
    [store, pushToHistory],
  )

  return { captureAndPush, undo, redo }
}
