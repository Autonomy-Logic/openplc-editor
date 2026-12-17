import { produce } from 'immer'
import { StateCreator } from 'zustand'

import type { AIShellSlice } from './types'

const initialState = (): AIShellSlice['aiShell'] => ({
  running: false,
  textChanges: [],
  changeItems: [],
  failures: [],
  error: null,
  revision: 0,
  selectedPath: null,
})

const createAIShellSlice: StateCreator<AIShellSlice, [], [], AIShellSlice> = (setState) => ({
  aiShell: initialState(),
  aiShellActions: {
    setRunning: (running) =>
      setState(
        produce((draft: AIShellSlice) => {
          draft.aiShell.running = running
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
  },
})

export { createAIShellSlice }
