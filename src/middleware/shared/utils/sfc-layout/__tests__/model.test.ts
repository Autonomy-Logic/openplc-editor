import { layoutChart, placementBox } from '../layout'
import {
  applyPlacement,
  createInitialChart,
  findElement,
  placementsFor,
  setBranchLineCount,
  type SfcChart,
  type SfcTool,
  structureProblems,
} from '../model'

const TOOLS: SfcTool[] = ['step', 'transition', 'action', 'alternative', 'parallel', 'jump']

/** Applies every placement of every tool, a few rounds deep, and returns the charts reached. */
function explore(start: SfcChart, rounds: number): SfcChart[] {
  let frontier = [start]
  const reached = [start]
  for (let round = 0; round < rounds; round++) {
    const next: SfcChart[] = []
    for (const chart of frontier) {
      for (const tool of TOOLS) {
        const placements = placementsFor(chart, tool)
        const picked = [placements[0], placements[placements.length - 1]].filter((placement) => placement !== undefined)
        for (const placement of picked) {
          const result = applyPlacement(chart, placement)
          if (result.ok) next.push(result.chart)
        }
      }
    }
    reached.push(...next)
    frontier = next
  }
  return reached
}

describe('SFC chart model', () => {
  it('keeps the chart valid whatever is placed', () => {
    const charts = explore(createInitialChart(), 3)
    expect(charts.length).toBeGreaterThan(50)
    for (const chart of charts) expect(structureProblems(chart)).toEqual([])
  })

  it('offers no place for a parallel branch or a second jump on a new chart', () => {
    const chart = createInitialChart()
    expect(placementsFor(chart, 'parallel')).toEqual([])
    expect(placementsFor(chart, 'jump')).toEqual([])
    expect(placementsFor(chart, 'action')).toHaveLength(1)
  })

  it('sets the number of lines of a branch and keeps the wire in at the middle of its rails', () => {
    const start = applyPlacement(createInitialChart(), {
      type: 'insert-pair',
      tool: 'step',
      ref: { branchId: null, line: 0 },
      index: 2,
    })
    if (!start.ok || !start.focusId) throw new Error('no step')
    const wrapped = applyPlacement(start.chart, { type: 'branch-element', mode: 'parallel', elementId: start.focusId })
    if (!wrapped.ok) throw new Error('no branch')
    const branch = wrapped.chart.sequence.find((element) => element.kind === 'branch')
    if (!branch) throw new Error('no branch')

    const grown = setBranchLineCount(wrapped.chart, branch.id, 5)
    if (!grown.ok) throw new Error(grown.message)
    const found = findElement(grown.chart, branch.id)?.element
    expect(found?.kind === 'branch' ? found.lines.length : 0).toBe(5)
    expect(structureProblems(grown.chart)).toEqual([])
    expect(setBranchLineCount(grown.chart, branch.id, 1).ok).toBe(false)

    const layout = layoutChart(grown.chart)
    const mainAxis = layout.nodes[0].x
    for (const rail of layout.rails) expect((rail.x1 + rail.x2) / 2).toBeCloseTo(mainAxis)
  })

  it('gives every placement a drop target in the layout', () => {
    for (const chart of explore(createInitialChart(), 2)) {
      const layout = layoutChart(chart)
      for (const tool of TOOLS) {
        for (const placement of placementsFor(chart, tool)) expect(placementBox(layout, placement)).toBeDefined()
      }
    }
  })
})
