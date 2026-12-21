// @vitest-environment node
import { allElements, type SfcChart } from '@root/middleware/shared/utils/sfc-layout/model'
import { parseSfcChart } from '@root/middleware/shared/utils/sfc-layout/text'

import { sfcChartDiff } from '../sfc-diff'

const LIVE = [
  'INITIAL_STEP Idle',
  'TRANSITION := Start;',
  'STEP Filling',
  '  N Inlet',
  '  D T#2s Horn',
  'TRANSITION := Full;',
  'STEP Draining',
  '  N Outlet',
  'TRANSITION := Empty;',
  'JUMP Idle',
].join('\n')

/** Each mark of the agent chart, as `text of the element: mark`, in chart order. */
function marksOf(agentText: string, liveText = LIVE): { marks: string[]; removed: string[]; before: string[] } {
  const agent = parseSfcChart(agentText)
  const diff = sfcChartDiff(parseSfcChart(liveText), agent)
  const named = new Map<string, string>()
  for (const element of allElements(agent)) {
    if (element.kind === 'step') {
      named.set(element.id, `STEP ${element.name}`)
      for (const action of element.actions) named.set(action.id, `${element.name}/${action.qualifier} ${action.text}`)
    } else if (element.kind === 'transition') named.set(element.id, `TRANSITION ${element.condition}`)
    else if (element.kind === 'jump') named.set(element.id, `JUMP ${element.target}`)
    else named.set(element.id, element.mode.toUpperCase())
  }
  return {
    marks: [...diff.marks].map(([id, mark]) => `${named.get(id) ?? id}: ${mark}`),
    removed: diff.removed.map((removed) => (removed.step ? `${removed.step}/${removed.text}` : removed.text)),
    before: [...diff.before].map(([id, text]) => `${named.get(id) ?? id} <- ${text}`),
  }
}

describe('sfcChartDiff', () => {
  it('marks nothing when the chart is read again with new ids', () => {
    expect(marksOf(LIVE)).toEqual({ marks: [], removed: [], before: [] })
  })

  it('marks a step and its transition added in the middle, and leaves the transition before them alone', () => {
    const agent = LIVE.replace(
      'TRANSITION := Full;',
      'TRANSITION := Full;\nSTEP Mixing\n  N Mixer\nTRANSITION := Mixing.T > T#5s;',
    )
    expect(marksOf(agent)).toEqual({
      marks: ['STEP Mixing: added', 'Mixing/N Mixer: added', 'TRANSITION Mixing.T > T#5s: added'],
      removed: [],
      before: [],
    })
  })

  it('lists a removed step with its actions and its transition', () => {
    const agent = LIVE.replace('STEP Draining\n  N Outlet\nTRANSITION := Empty;\n', '')
    const { marks, removed } = marksOf(agent)
    expect(marks).toEqual([])
    expect(removed).toEqual(['STEP Draining', 'Draining/N Outlet', 'TRANSITION := Empty;'])
  })

  it('marks a changed condition and a changed qualifier and time, with what they were', () => {
    const agent = LIVE.replace('TRANSITION := Full;', 'TRANSITION := Full AND NOT Fault;').replace(
      'D T#2s Horn',
      'L T#3s Horn',
    )
    expect(marksOf(agent)).toEqual({
      marks: ['Filling/L Horn: modified', 'TRANSITION Full AND NOT Fault: modified'],
      removed: [],
      before: ['Filling/L Horn <- D T#2s Horn', 'TRANSITION Full AND NOT Fault <- TRANSITION := Full;'],
    })
  })

  it('marks an added action, and lists a removed one with its step', () => {
    const agent = LIVE.replace('  N Inlet\n', '  N Pump\n')
    const { marks, removed } = marksOf(agent)
    expect(marks).toEqual(['Filling/N Pump: added'])
    expect(removed).toEqual(['Filling/N Inlet'])
  })

  it('marks an added alternative branch and what is new inside it, and not the line that was there', () => {
    const agent = LIVE.replace(
      'TRANSITION := Full;\nSTEP Draining\n  N Outlet\nTRANSITION := Empty;\nJUMP Idle',
      [
        'ALTERNATIVE',
        '  BRANCH',
        '    TRANSITION := Full;',
        '    STEP Draining',
        '      N Outlet',
        '    TRANSITION := Empty;',
        '    JUMP Idle',
        '  BRANCH',
        '    TRANSITION := Fault;',
        '    STEP Alarm',
        '    TRANSITION := Ack;',
        '    JUMP Idle',
        'END_ALTERNATIVE',
      ].join('\n'),
    )
    expect(marksOf(agent).marks).toEqual([
      'STEP Alarm: added',
      'TRANSITION Fault: added',
      'TRANSITION Ack: added',
      'JUMP Idle: added',
      'ALTERNATIVE: added',
    ])
  })

  it('marks a branch that gained a line as changed', () => {
    const branch = (lines: string[]) =>
      ['INITIAL_STEP A', 'ALTERNATIVE', ...lines, 'END_ALTERNATIVE', 'STEP B', 'TRANSITION := Done;', 'JUMP A'].join(
        '\n',
      )
    const line = (condition: string) => ['  BRANCH', `    TRANSITION := ${condition};`]
    const live = branch([...line('X'), ...line('Y')])
    const agent = branch([...line('X'), ...line('Y'), ...line('Z')])
    const { marks, before } = marksOf(agent, live)
    expect(marks).toEqual(['TRANSITION Z: added', 'ALTERNATIVE: modified'])
    expect(before).toEqual(['ALTERNATIVE <- ALTERNATIVE (2 branches)'])
  })

  it('marks every element of a chart that did not exist', () => {
    const chart: SfcChart = parseSfcChart('INITIAL_STEP A\nTRANSITION := Go;\nJUMP A')
    const diff = sfcChartDiff(undefined, chart)
    expect([...diff.marks.values()]).toEqual(['added', 'added', 'added'])
  })
})
