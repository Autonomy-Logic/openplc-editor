import type { SfcBlock } from '../../../../middleware/shared/utils/sfc-layout/blocks'

export type { SfcBlock, SfcBlockKind, SfcBlockLanguage } from '../../../../middleware/shared/utils/sfc-layout/blocks'

export type SfcBlocksState = {
  sfcBlocks: SfcBlock[]
}

export type SfcBlocksActions = {
  create: (block: SfcBlock) => { ok: boolean; message?: string }
  remove: (pou: string, name: string) => void
  /** Replaces all blocks (project open; empty on close). */
  set: (blocks: SfcBlock[]) => void
  /** Follows a POU rename: the owning SFC POU or the block itself. */
  renamePou: (pou: string, newPou: string) => void
}

export type SfcBlocksSlice = SfcBlocksState & {
  sfcBlockActions: SfcBlocksActions
}
