import type { SfcBlock } from '../../../../middleware/shared/utils/sfc-layout/blocks'

export type { SfcBlock, SfcBlockKind, SfcBlockLanguage } from '../../../../middleware/shared/utils/sfc-layout/blocks'

export type SfcBlocksState = {
  sfcBlocks: SfcBlock[]
}

export type SfcBlocksActions = {
  create: (block: SfcBlock) => { ok: boolean; message?: string }
  remove: (pou: string, name: string) => void
  /** Replaces every block: the ones a project was opened with, or none when it closes. */
  set: (blocks: SfcBlock[]) => void
  /** Follows the rename of a POU: the SFC POU its blocks belong to, or a block itself. */
  renamePou: (pou: string, newPou: string) => void
}

export type SfcBlocksSlice = SfcBlocksState & {
  sfcBlockActions: SfcBlocksActions
}
