import { produce } from 'immer'
import { StateCreator } from 'zustand'

import type { AIShellSlice } from './types'

const initialState = (): AIShellSlice['aiShell'] => ({
  running: false,
  reviewing: null,
  textChanges: [],
  changeItems: [],
  failures: [],
  error: null,
  revision: 0,
  selectedPath: null,
})

const sessionEnders = new WeakMap<object, () => void>()
const sessionEndListeners = new WeakMap<object, Set<() => void>>()

/** Sets what `aiShellActions.endSession` of `store` runs; undefined clears it. */
export function setAgentSessionEnder(store: object, end: (() => void) | undefined): void {
  if (end) sessionEnders.set(store, end)
  else sessionEnders.delete(store)
}

/**
 * Calls `listener` each time `aiShellActions.endSession` of `store` runs, whether or not a session was started, before
 * the session ends. Returns how to stop.
 */
export function onAgentSessionEnd(store: object, listener: () => void): () => void {
  let listeners = sessionEndListeners.get(store)
  if (!listeners) {
    listeners = new Set()
    sessionEndListeners.set(store, listeners)
  }
  listeners.add(listener)
  return () => {
    sessionEndListeners.get(store)?.delete(listener)
  }
}

function endAgentSession(store: object): void {
  for (const listener of [...(sessionEndListeners.get(store) ?? [])]) listener()
  sessionEnders.get(store)?.()
}

const createAIShellSlice: StateCreator<AIShellSlice, [], [], AIShellSlice> = (setState, _getState, store) => ({
  aiShell: initialState(),
  aiShellActions: {
    setRunning: (running) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.running = running
        }),
      ),
    setReviewing: (reviewing) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.reviewing = reviewing
        }),
      ),
    setReview: ({ textChanges, changeItems, failures }) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.textChanges = textChanges
          draft.aiShell.changeItems = changeItems
          draft.aiShell.failures = failures
          draft.aiShell.revision += 1
        }),
      ),
    setError: (error) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.error = error
        }),
      ),
    selectPath: (path) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.selectedPath = path
        }),
      ),
    reset: () => setState({ aiShell: initialState() }),
    endSession: () => endAgentSession(store),
  },
})

export { createAIShellSlice }
