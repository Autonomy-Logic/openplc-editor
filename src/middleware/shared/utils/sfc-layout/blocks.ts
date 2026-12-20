export type SfcBlockKind = 'action' | 'transition'
export type SfcBlockLanguage = 'st' | 'il' | 'ld' | 'fbd'

/** An action block or a transition block of one SFC POU. Its file is saved in the folder of that POU. */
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
