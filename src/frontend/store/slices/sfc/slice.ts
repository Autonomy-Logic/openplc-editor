import { produce } from 'immer'
import { StateCreator } from 'zustand'

import type { ProjectSlice } from '../project/types'
import type { SharedSlice } from '../shared/types'
import type { SfcBlocksSlice } from './types'

/** Store parts the block registry uses: block changes resync their POU's variables. */
type SfcBlocksRootState = SfcBlocksSlice &
  Partial<Pick<ProjectSlice, 'project' | 'projectActions'>> &
  Partial<Pick<SharedSlice, 'sharedWorkspaceActions'>>

const sameName = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/** Resyncs a chart's variables after a block edit; a chart whose declarations changed is marked unsaved. */
const resyncChart = (state: SfcBlocksRootState, pou: string): void => {
  if (state.projectActions?.syncSfcVariables(pou)) state.sharedWorkspaceActions?.handleFileAndWorkspaceSavedState(pou)
}

const createSfcBlocksSlice: StateCreator<SfcBlocksRootState, [], [], SfcBlocksSlice> = (setState, getState) => ({
  sfcBlocks: [],

  sfcBlockActions: {
    create: (block) => {
      if (sameName(block.name, block.pou)) return { ok: false, message: 'A block cannot have the name of its POU.' }
      const taken = getState().sfcBlocks.some(
        (candidate) => candidate.pou === block.pou && sameName(candidate.name, block.name),
      )
      if (taken) return { ok: false, message: `'${block.name}' already exists in ${block.pou}.` }
      setState(
        produce((state: SfcBlocksSlice) => {
          state.sfcBlocks.push(block)
        }),
      )
      resyncChart(getState(), block.pou)
      return { ok: true }
    },

    set: (blocks) => {
      setState({ sfcBlocks: blocks })
      for (const pou of getState().project?.data.pous ?? []) {
        if (pou.body.language === 'sfc') getState().projectActions?.syncSfcVariables(pou.name)
      }
    },

    renamePou: (pou, newPou) => {
      setState(
        produce((state: SfcBlocksSlice) => {
          for (const block of state.sfcBlocks) {
            if (block.pou === pou) block.pou = newPou
            if (block.name === pou) block.name = newPou
          }
        }),
      )
      for (const block of getState().sfcBlocks) {
        if (block.pou === newPou || block.name === newPou) resyncChart(getState(), block.pou)
      }
    },

    remove: (pou, name) => {
      setState(
        produce((state: SfcBlocksSlice) => {
          state.sfcBlocks = state.sfcBlocks.filter((block) => block.pou !== pou || block.name !== name)
        }),
      )
      resyncChart(getState(), pou)
    },
  },
})

export { createSfcBlocksSlice }
