import type { BoardPictures } from '../../middleware/shared/utils/board-hardware/board-pictures'

/** Pictures of a vPLC that runs no vendor package. */
export const PLAIN_VPLC_PICTURES: BoardPictures = { preview: 'vplc.png', previewDark: 'vplc-dark.png' }

/** `previewDark` in the dark theme when it is set, otherwise `preview`. */
export function targetPictureName(pictures: BoardPictures, isDark: boolean): string {
  return isDark && pictures.previewDark ? pictures.previewDark : pictures.preview
}
