import { layoutChart, placementBox } from '../layout'
import { planSfc } from '../plan'
import { parseSfcChart, printSfcChart } from '../text'
import {
  applyPlacement,
  convertBranch,
  countVariableReferences,
  createInitialChart,
  findElement,
  renameBlockReferences,
  renameVariableReferences,
  sfcQualifiersFor,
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

describe('editing SFC charts after review', () => {
  const branchOf = (chart: SfcChart) => chart.sequence.find((element) => element.kind === 'branch')

  it('converts a parallel branch keeping the conditions around it, with a step after it when it ends the chart', () => {
    const chart = parseSfcChart(
      'INITIAL_STEP Init\nTRANSITION := go;\nPARALLEL\n  BRANCH\n    STEP A\n  BRANCH\n    STEP B\nEND_PARALLEL',
    )
    const branch = branchOf(chart)
    const converted = branch ? convertBranch(chart, branch.id) : null
    if (!converted?.ok) throw new Error('not converted')
    expect(printSfcChart(converted.chart)).toContain('BRANCH\n    TRANSITION := go;\n    STEP A')
    expect(planSfc(converted.chart).errors).toEqual([])
  })

  it('refuses to turn a branch holding the initial step into a parallel branch', () => {
    const chart = parseSfcChart(
      'STEP S\nALTERNATIVE\n  BRANCH\n    TRANSITION := a;\n    INITIAL_STEP Init\n    TRANSITION := b;\n  BRANCH\n    TRANSITION := c;\nEND_ALTERNATIVE\nJUMP S',
    )
    const branch = branchOf(chart)
    expect(branch && convertBranch(chart, branch.id)).toEqual({
      ok: false,
      message: 'The initial step must not be placed inside a parallel branch.',
    })
  })

  it('renames variables in code and durations, not in strings and comments', () => {
    const chart = parseSfcChart(
      "INITIAL_STEP A\n  D Delay Valve\n  N { Msg := 'Level'; (* Level *) Level := 1; }\nTRANSITION := Level > 2;\nJUMP A",
    )
    expect(countVariableReferences(chart, 'Level')).toBe(2)
    expect(countVariableReferences(chart, 'Delay')).toBe(1)
    const text = printSfcChart(
      renameVariableReferences(renameVariableReferences(chart, 'Level', 'Depth'), 'Delay', 'Wait'),
    )
    expect(text).toContain("N { Msg := 'Level'; (* Level *) Depth := 1; }")
    expect(text).toContain('D Wait Valve')
    expect(text).toContain('TRANSITION := Depth > 2;')
  })

  it('renames a block reference written with a trailing space', () => {
    const chart = parseSfcChart('INITIAL_STEP A\n  N `Fill `()\nTRANSITION := TRUE;\nJUMP A')
    const [step] = renameBlockReferences(chart, 'action', 'Fill', 'Pour').sequence
    expect(step.kind === 'step' && step.actions[0].text).toBe('Pour ')
  })

  it('offers a variable only the IEC qualifiers, since entry, active and exit actions run code (CODESYS)', () => {
    expect(sfcQualifiersFor('variable')).toEqual(['N', 'R', 'S', 'L', 'D', 'P', 'SD', 'DS', 'SL'])
    expect(sfcQualifiersFor('inline')).toEqual(['N', 'P', 'L', 'D', 'entry', 'active', 'exit'])
  })
})
