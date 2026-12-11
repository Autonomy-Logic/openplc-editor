/** Picture fields a board takes from a hals.json entry or a manifest device. */
export interface BoardPictures {
  preview: string
  previewDark?: string
}

const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** `preview` falls back to `generic.png`; `previewDark` is carried only when it is a non-empty string. */
export function boardPictures(source: { preview?: unknown; previewDark?: unknown }): BoardPictures {
  return {
    preview: isName(source.preview) ? source.preview : 'generic.png',
    ...(isName(source.previewDark) ? { previewDark: source.previewDark } : {}),
  }
}
