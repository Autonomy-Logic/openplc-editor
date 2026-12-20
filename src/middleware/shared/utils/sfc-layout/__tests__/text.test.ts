import {
  allElements,
  applyPlacement,
  convertBranch,
  createInitialChart,
  deleteElement,
  placementsFor,
  setBranchLineCount,
  type SfcChart,
  type SfcTool,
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
    for (let seed = 1; seed <= 150; seed++) {
      const chart = randomChart(seed, 40)
      const printed = printSfcChart(chart)

      expect(withoutIds(parseSfcChart(printed))).toEqual(withoutIds(chart))
      expect(printSfcChart(parseSfcChart(printed))).toBe(printed)
    }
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
    expect(refusal('STEP A\nPARALLEL\n  BRANCH\n    STEP B')).toEqual([4, 11, 'expected BRANCH or END_PARALLEL'])
    expect(refusal('N Valve')).toEqual([1, 1, 'an action belongs right under its step'])
    expect(refusal('STEP A\n  P { x := 1;')).toEqual([2, 5, 'this code block is never closed with }'])
  })
})
