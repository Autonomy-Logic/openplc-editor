import { produce } from 'immer'
import { StateCreator } from 'zustand'

import type { ProjectSlice } from '../project/types'
import type { SfcBlocksSlice } from './types'

/** The part of the store the block registry reaches into: a change of blocks changes the variables of their POU. */
type SfcBlocksRootState = SfcBlocksSlice & Partial<Pick<ProjectSlice, 'project' | 'projectActions'>>

const sameName = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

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
      getState().projectActions?.syncSfcVariables(block.pou)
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
        if (block.pou === newPou || block.name === newPou) getState().projectActions?.syncSfcVariables(block.pou)
      }
    },

    remove: (pou, name) => {
      setState(
        produce((state: SfcBlocksSlice) => {
          state.sfcBlocks = state.sfcBlocks.filter((block) => block.pou !== pou || block.name !== name)
        }),
      )
      getState().projectActions?.syncSfcVariables(pou)
    },
  },
})

export { createSfcBlocksSlice }
