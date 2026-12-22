/** Tile size, in chart px, of the drawn area: the area changes only when the view crosses a tile edge. */
const TILE = 512

/** Part of the chart that is drawn, in chart px. */
export type SfcDrawnArea = { x0: number; y0: number; x1: number; y1: number }

/**
 * Key of the drawn area for a view: the visible part of the chart and one screen around it, in whole tiles.
 * `transform` is the viewport's `[x, y, zoom]`; '' while the pane has no size, meaning "draw everything".
 */
export const sfcDrawnTiles = (transform: readonly [number, number, number], width: number, height: number): string => {
  const [tx, ty, zoom] = transform
  if (width <= 0 || height <= 0 || zoom <= 0) return ''
  const w = width / zoom
  const h = height / zoom
  const left = -tx / zoom - w
  const top = -ty / zoom - h
  return [
    Math.floor(left / TILE),
    Math.floor(top / TILE),
    Math.ceil((left + 3 * w) / TILE),
    Math.ceil((top + 3 * h) / TILE),
  ].join(',')
}

/** The area a key from `sfcDrawnTiles` stands for; null for ''. */
export const sfcDrawnArea = (tiles: string): SfcDrawnArea | null => {
  if (tiles === '') return null
  const [x0, y0, x1, y1] = tiles.split(',').map((value) => Number(value) * TILE)
  return { x0, y0, x1, y1 }
}

/** Whether a box touches the drawn area; every box does when the area is null. */
export const overlapsDrawnArea = (area: SfcDrawnArea | null, x0: number, y0: number, x1: number, y1: number): boolean =>
  area === null || (x1 >= area.x0 && x0 <= area.x1 && y1 >= area.y0 && y0 <= area.y1)
