export type SfcBlockKind = 'action' | 'transition'
export type SfcBlockLanguage = 'st' | 'il' | 'ld' | 'fbd'

/** Action or transition block of one SFC POU, saved in that POU's folder. */
export type SfcBlock = {
  kind: SfcBlockKind
  name: string
  language: SfcBlockLanguage
  /** Name of the SFC POU the block belongs to. */
  pou: string
}

/** The POU type that carries a block of each kind in the project. */
export const SFC_BLOCK_POU_TYPE = { action: 'function-block', transition: 'function' } as const

export const isSfcBlockLanguage = (language: string): language is SfcBlockLanguage =>
  language === 'st' || language === 'il' || language === 'ld' || language === 'fbd'
