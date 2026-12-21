import { overlapsDrawnArea, sfcDrawnArea, sfcDrawnTiles } from '../drawn-area'

describe('SFC drawn area', () => {
  it('covers the view and one screen around it, and keeps its key while the view moves inside a tile', () => {
    // 1000x500 pane at zoom 0.5 showing chart x 4000..6000, y 20000..21000.
    const key = sfcDrawnTiles([-2000, -10000, 0.5], 1000, 500)
    const area = sfcDrawnArea(key)
    expect(area).not.toBeNull()
    if (!area) return
    expect(area.x0).toBeLessThanOrEqual(2000)
    expect(area.x1).toBeGreaterThanOrEqual(8000)
    expect(area.y0).toBeLessThanOrEqual(19000)
    expect(area.y1).toBeGreaterThanOrEqual(22000)
    expect(overlapsDrawnArea(area, 5000, 20500, 5100, 20600)).toBe(true)
    expect(overlapsDrawnArea(area, 5000, 100, 5100, 200)).toBe(false)
    expect(sfcDrawnTiles([-1990, -9990, 0.5], 1000, 500)).toBe(key)
  })

  it('draws everything before the pane has a size', () => {
    expect(sfcDrawnTiles([0, 0, 1], 0, 0)).toBe('')
    expect(overlapsDrawnArea(sfcDrawnArea(''), 1e6, 1e6, 1e6 + 1, 1e6 + 1)).toBe(true)
  })
})
