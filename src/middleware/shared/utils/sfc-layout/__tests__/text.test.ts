import {
  allElements,
  applyPlacement,
  convertBranch,
  createInitialChart,
  deleteElement,
  placementsFor,
  SFC_MAX_BRANCH_DEPTH,
  setBranchLineCount,
  type SfcChart,
  type SfcTool,
  structureProblems,
} from '../model'
import { parseSfcChart, printSfcChart, SfcTextError } from '../text'

const BATCH_MIXER = [
  'INITIAL_STEP Idle',
  'TRANSITION := StartButton;',
  'STEP Filling',
  '  N InletValve',
  '  ENTRY { FillCount := FillCount + 1; }',
  'TRANSITION := LevelHigh AND NOT Fault;',
  'PARALLEL',
  '  BRANCH',
  '    STEP Mixing',
  '      N MixerMotor',
  '      D T#5s StartAgitator()',
  '  BRANCH',
  '    STEP Heating',
  '      N Heater',
  '    TRANSITION := Warm;',
  '    STEP Soak',
  'END_PARALLEL',
  'ALTERNATIVE',
  '  BRANCH',
  '    TRANSITION TempReached()',
  '  BRANCH',
  '    TRANSITION := FaultDetected;',
  '    STEP Alarm',
  '      S AlarmHorn',
  '      P {',
  '        FaultCount := FaultCount + 1;',
  '',
  "        Message := 'tank } fault;';",
  '      }',
  '    TRANSITION := AlarmReset;',
  '    JUMP Idle',
  'END_ALTERNATIVE',
  'STEP Draining',
  '  N OutletValve',
  'TRANSITION := TankEmpty;',
  'JUMP Idle',
].join('\n')

/** The chart without its ids, which a file does not carry. */
const withoutIds = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, entry: unknown) => (key === 'id' ? undefined : entry)))

const TOOLS: SfcTool[] = ['step', 'transition', 'action', 'alternative', 'parallel', 'jump']

/** A chart reached by `edits` editor actions picked by a seeded generator. */
function randomChart(seed: number, edits: number): SfcChart {
  let state = seed
  const next = (below: number): number => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return Math.floor((state / 4294967296) * below)
  }
  let chart = createInitialChart()
  for (let edit = 0; edit < edits; edit++) {
    const elements = allElements(chart)
    const element = elements[next(elements.length)]
    const roll = next(10)
    const placements = placementsFor(chart, TOOLS[next(TOOLS.length)])
    const result =
      roll === 0
        ? deleteElement(chart, element.id)
        : roll === 1 && element.kind === 'branch'
          ? convertBranch(chart, element.id)
          : roll === 2 && element.kind === 'branch'
            ? setBranchLineCount(chart, element.id, 2 + next(3))
            : placements.length > 0
              ? applyPlacement(chart, placements[next(placements.length)])
              : undefined
    if (result?.ok) chart = result.chart
  }
  return chart
}

describe('SFC chart text', () => {
  it('reads a chart and writes the same text back', () => {
    const chart = parseSfcChart(BATCH_MIXER)

    expect(printSfcChart(chart)).toBe(BATCH_MIXER)
    expect(allElements(chart).filter((element) => element.kind === 'step')).toHaveLength(7)
    expect(withoutIds(chart.sequence[2])).toEqual({
      kind: 'step',
      name: 'Filling',
      initial: false,
      actions: [
        { qualifier: 'N', time: '', type: 'variable', text: 'InletValve' },
        { qualifier: 'entry', time: '', type: 'inline', text: 'FillCount := FillCount + 1;' },
      ],
    })
  })

  it('carries text that cannot be written bare', () => {
    const awkward = [
      '',
      ' padded ',
      'two words',
      'tick ` and \\ slash',
      'a;\nb',
      'line one\r\nline two',
      "'open string",
      '{ unbalanced',
      'x // comment',
      '`quoted`',
      'Fine_Name[1].member',
    ]
    for (const text of awkward) {
      const chart: SfcChart = {
        sequence: [
          {
            kind: 'step',
            id: 's',
            name: text,
            initial: true,
            actions: [
              { id: 'a1', qualifier: 'N', time: text, type: 'variable', text },
              { id: 'a2', qualifier: 'L', time: '', type: 'block', text },
              { id: 'a3', qualifier: 'exit', time: 'T#1s', type: 'inline', text },
            ],
          },
          { kind: 'transition', id: 't1', type: 'inline', condition: text },
          { kind: 'step', id: 'm', name: text, initial: false, actions: [] },
          { kind: 'transition', id: 't2', type: 'block', condition: text },
          { kind: 'jump', id: 'j', target: text },
        ],
      }
      const printed = printSfcChart(chart)

      expect(withoutIds(parseSfcChart(printed))).toEqual(withoutIds(chart))
      expect(printSfcChart(parseSfcChart(printed))).toBe(printed)
    }
  })

  it('reads back every chart the editor can build', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const chart = randomChart(seed, 40)
      const printed = printSfcChart(chart)
      expect(structureProblems(chart)).toEqual([])

      expect(withoutIds(parseSfcChart(printed))).toEqual(withoutIds(chart))
      expect(printSfcChart(parseSfcChart(printed))).toBe(printed)
    }
  })

  it('limits branch nesting in files and in drops, so every chart drawn can be read back', () => {
    const nested = (depth: number): string => {
      let text = 'INITIAL_STEP S0\nTRANSITION := a;\n'
      for (let i = 0; i < depth; i++) text += `PARALLEL\nBRANCH\nSTEP P${i}\nTRANSITION := a;\n`
      text += 'STEP Z\n'
      for (let i = 0; i < depth; i++) text += `TRANSITION := a;\nSTEP E${i}\nBRANCH\nSTEP Q${i}\nEND_PARALLEL\n`
      return text + 'TRANSITION := a;\nJUMP S0\n'
    }
    const deepest = parseSfcChart(nested(SFC_MAX_BRANCH_DEPTH))
    const z = allElements(deepest).find((element) => element.kind === 'step' && element.name === 'Z')
    const branchesZ = (chart: SfcChart, id: string | undefined) =>
      placementsFor(chart, 'parallel').some((p) => p.type === 'branch-element' && p.elementId === id)
    expect(branchesZ(deepest, z?.id)).toBe(false)
    expect(applyPlacement(deepest, { type: 'branch-element', mode: 'parallel', elementId: z?.id ?? '' }).ok).toBe(false)
    const below = parseSfcChart(nested(SFC_MAX_BRANCH_DEPTH - 1))
    expect(branchesZ(below, allElements(below).find((e) => e.kind === 'step' && e.name === 'Z')?.id)).toBe(true)

    expect(() => parseSfcChart(nested(SFC_MAX_BRANCH_DEPTH + 1))).toThrow(
      `branches are nested more than ${SFC_MAX_BRANCH_DEPTH} levels deep`,
    )
    expect(() => parseSfcChart(nested(5000))).toThrow(SfcTextError)
  })

  it('keeps hand-written code that ends on the closing brace line', () => {
    const [step] = parseSfcChart(
      'INITIAL_STEP A\n  N {\n    Valve := TRUE;\n    Motor := TRUE; }\nTRANSITION := X;\nJUMP A',
    ).sequence
    expect(step.kind === 'step' && step.actions[0].text).toBe('Valve := TRUE;\nMotor := TRUE;')
  })

  it('refuses a malformed file with the line and column', () => {
    const refusal = (text: string): unknown => {
      try {
        parseSfcChart(text)
      } catch (error) {
        return error instanceof SfcTextError ? [error.line, error.column, error.reason] : error
      }
      return 'accepted'
    }

    expect(refusal('STEP A\nTRANSITION Done')).toEqual([2, 12, 'expected ":= condition;" or "Name()"'])
    expect(refusal('STEP A\nTRANSITION := X;\nPARALLEL\n  BRANCH\n    STEP B')).toEqual([
      5,
      11,
      'expected BRANCH or END_PARALLEL',
    ])
    expect(refusal('N Valve')).toEqual([1, 1, 'an action belongs right under its step'])
    expect(refusal('STEP A\n  P { x := 1;')).toEqual([2, 5, 'this code block is never closed with }'])
    expect(refusal('STEP A\nSTEP B')).toEqual([2, 1, 'expected a transition here'])
    expect(refusal('STEP A\nTRANSITION := X;\nJUMP A\nSTEP C')).toEqual([
      4,
      1,
      'nothing can follow a JUMP in its sequence',
    ])
    expect(refusal('STEP A\nJUMP A')).toEqual([2, 1, 'a JUMP comes after a transition'])
    expect(
      refusal('STEP A\nTRANSITION := X;\nPARALLEL\n  BRANCH\n    STEP B\n    TRANSITION := Y;\nEND_PARALLEL'),
    ).toEqual([7, 1, 'a parallel branch ends with a step'])
    expect(refusal('STEP A\nTRANSITION := X;\nPARALLEL\nEND_PARALLEL')).toEqual([
      4,
      1,
      'a branch has between 2 and 16 lines',
    ])
  })
})
