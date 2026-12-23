// @vitest-environment node
import { layoutChart } from '@root/middleware/shared/utils/sfc-layout/layout'
import { type SfcChart, type SfcSequence } from '@root/middleware/shared/utils/sfc-layout/model'
import { parseSfcChart } from '@root/middleware/shared/utils/sfc-layout/text'

import { type SfcDiff, sfcActionText, sfcChartDiff, sfcElementText } from '../sfc-diff'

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

/** The merged chart as text, one element or action per line, each with its mark: what the review draws. */
function drawn(diff: SfcDiff): string[] {
  const lines: string[] = []
  const tag = (id: string) => {
    const mark = diff.marks.get(id)
    return mark ? `  [${mark}]` : ''
  }
  const walk = (sequence: SfcSequence, indent: string) => {
    for (const element of sequence) {
      if (element.kind === 'branch') {
        lines.push(`${indent}${element.mode.toUpperCase()}${tag(element.id)}`)
        for (const line of element.lines) {
          lines.push(`${indent}  BRANCH`)
          walk(line, `${indent}    `)
        }
        continue
      }
      lines.push(`${indent}${sfcElementText(element)}${tag(element.id)}`)
      if (element.kind === 'step') {
        for (const action of element.actions) lines.push(`${indent}  ${sfcActionText(action)}${tag(action.id)}`)
      }
    }
  }
  walk(diff.chart.sequence, '')
  return lines
}

const diffOf = (agent: string, live = LIVE): SfcDiff => sfcChartDiff(parseSfcChart(live), parseSfcChart(agent))

/** Every id of the merged chart, actions included. */
function ids(chart: SfcChart): string[] {
  const out: string[] = []
  const walk = (sequence: SfcSequence) => {
    for (const element of sequence) {
      out.push(element.id)
      if (element.kind === 'step') out.push(...element.actions.map((action) => action.id))
      if (element.kind === 'branch') element.lines.forEach(walk)
    }
  }
  walk(chart.sequence)
  return out
}

describe('sfcChartDiff', () => {
  it('marks nothing and draws the agent chart when the chart is read again with new ids', () => {
    const diff = diffOf(LIVE)
    expect([...diff.marks]).toEqual([])
    expect(drawn(diff).join('\n')).toBe(LIVE)
  })

  it('marks a step and its transition added in the middle, and leaves the transition before them alone', () => {
    const agent = LIVE.replace(
      'TRANSITION := Full;',
      'TRANSITION := Full;\nSTEP Mixing\n  N Mixer\nTRANSITION := Done;',
    )
    expect(drawn(diffOf(agent))).toEqual([
      'INITIAL_STEP Idle',
      'TRANSITION := Start;',
      'STEP Filling',
      '  N Inlet',
      '  D T#2s Horn',
      'TRANSITION := Full;',
      'STEP Mixing  [added]',
      '  N Mixer  [added]',
      'TRANSITION := Done;  [added]',
      'STEP Draining',
      '  N Outlet',
      'TRANSITION := Empty;',
      'JUMP Idle',
    ])
  })

  it('draws a removed step, its actions and its transition where they were', () => {
    const agent = LIVE.replace('STEP Draining\n  N Outlet\nTRANSITION := Empty;\n', '')
    expect(drawn(diffOf(agent))).toEqual([
      'INITIAL_STEP Idle',
      'TRANSITION := Start;',
      'STEP Filling',
      '  N Inlet',
      '  D T#2s Horn',
      'TRANSITION := Full;',
      'STEP Draining  [removed]',
      '  N Outlet  [removed]',
      'TRANSITION := Empty;  [removed]',
      'JUMP Idle',
    ])
  })

  it('draws removed elements at the start and at the end', () => {
    const live = 'INITIAL_STEP A\nTRANSITION := X;\nSTEP B\nTRANSITION := Y;\nJUMP A'
    const agent = 'INITIAL_STEP B\nTRANSITION := Y;\nSTEP C\nTRANSITION := Z;\nJUMP C'
    expect(drawn(diffOf(agent, live))).toEqual([
      'INITIAL_STEP A  [removed]',
      'TRANSITION := X;  [removed]',
      'INITIAL_STEP B  [modified]',
      'TRANSITION := Y;',
      'JUMP A  [removed]',
      'STEP C  [added]',
      'TRANSITION := Z;  [added]',
      'JUMP C  [added]',
    ])
  })

  it('keeps the old row order of removed actions, between the ones that stay', () => {
    const live = 'INITIAL_STEP A\n  N One\n  N Two\n  N Three\n  N Four\nTRANSITION := X;\nJUMP A'
    const agent = 'INITIAL_STEP A\n  N One\n  N Four\n  N Five\nTRANSITION := X;\nJUMP A'
    expect(drawn(diffOf(agent, live))).toEqual([
      'INITIAL_STEP A',
      '  N One',
      '  N Two  [removed]',
      '  N Three  [removed]',
      '  N Four',
      '  N Five  [added]',
      'TRANSITION := X;',
      'JUMP A',
    ])
  })

  it('draws a changed condition and qualifier as changed, with what they were, and nothing removed', () => {
    const agent = LIVE.replace('TRANSITION := Full;', 'TRANSITION := Full AND NOT Fault;').replace(
      'D T#2s Horn',
      'L T#3s Horn',
    )
    const diff = diffOf(agent)
    expect(drawn(diff).filter((line) => line.includes('['))).toEqual([
      '  L T#3s Horn  [modified]',
      'TRANSITION := Full AND NOT Fault;  [modified]',
    ])
    expect([...diff.before.values()]).toEqual(['D T#2s Horn', 'TRANSITION := Full;'])
  })

  const MOVE_LIVE = 'INITIAL_STEP A\nTRANSITION := X;\nSTEP B\nTRANSITION := Y;\nSTEP C\nTRANSITION := Z;\nJUMP A'
  const MOVE_AGENT = 'INITIAL_STEP A\nTRANSITION := Y;\nSTEP C\nTRANSITION := Z;\nJUMP A'

  it('draws a transition moved to another place as removed where it was and added where it is', () => {
    const diff = diffOf(MOVE_AGENT, MOVE_LIVE)
    expect(drawn(diff)).toEqual([
      'INITIAL_STEP A',
      'TRANSITION := X;  [removed]',
      'STEP B  [removed]',
      'TRANSITION := Y;  [removed]',
      'TRANSITION := Y;  [added]',
      'STEP C',
      'TRANSITION := Z;',
      'JUMP A',
    ])
    expect([...diff.before.values()]).toEqual(['TRANSITION := Y; (moved here)'])
  })

  it('marks an added alternative branch, and not the elements it now wraps', () => {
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
    expect(drawn(diffOf(agent)).filter((line) => line.includes('['))).toEqual([
      'ALTERNATIVE  [added]',
      '    TRANSITION := Fault;  [added]',
      '    STEP Alarm  [added]',
      '    TRANSITION := Ack;  [added]',
      '    JUMP Idle  [added]',
    ])
  })

  const branched = (lines: string[][]) =>
    [
      'INITIAL_STEP A',
      'ALTERNATIVE',
      ...lines.flatMap((line) => ['  BRANCH', ...line.map((element) => `    ${element}`)]),
      'END_ALTERNATIVE',
      'STEP B',
      'TRANSITION := Done;',
      'JUMP A',
    ].join('\n')

  it('draws a removed branch line inside its branch, where it was', () => {
    const live = branched([
      ['TRANSITION := X;'],
      ['TRANSITION := Y;', 'STEP Y1', 'TRANSITION := Y2;'],
      ['TRANSITION := Z;'],
    ])
    const agent = branched([['TRANSITION := X;'], ['TRANSITION := Z;']])
    expect(drawn(diffOf(agent, live))).toEqual([
      'INITIAL_STEP A',
      'ALTERNATIVE  [modified]',
      '  BRANCH',
      '    TRANSITION := X;',
      '  BRANCH',
      '    TRANSITION := Y;  [removed]',
      '    STEP Y1  [removed]',
      '    TRANSITION := Y2;  [removed]',
      '  BRANCH',
      '    TRANSITION := Z;',
      'STEP B',
      'TRANSITION := Done;',
      'JUMP A',
    ])
  })

  it('draws a whole removed branch where it was, with a branch inside it, and the line kept drawn in it', () => {
    const live = [
      'INITIAL_STEP A',
      'TRANSITION := Go;',
      'STEP B',
      'ALTERNATIVE',
      '  BRANCH',
      '    TRANSITION := X;',
      '    STEP C',
      '    ALTERNATIVE',
      '      BRANCH',
      '        TRANSITION := P;',
      '      BRANCH',
      '        TRANSITION := Q;',
      '    END_ALTERNATIVE',
      '    STEP D',
      '    TRANSITION := R;',
      '  BRANCH',
      '    TRANSITION := Y;',
      'END_ALTERNATIVE',
      'JUMP A',
    ].join('\n')
    const agent = 'INITIAL_STEP A\nTRANSITION := Go;\nSTEP B\nTRANSITION := Y;\nJUMP A'
    expect(drawn(diffOf(agent, live))).toEqual([
      'INITIAL_STEP A',
      'TRANSITION := Go;',
      'STEP B',
      'ALTERNATIVE  [removed]',
      '  BRANCH',
      '    TRANSITION := X;  [removed]',
      '    STEP C  [removed]',
      '    ALTERNATIVE  [removed]',
      '      BRANCH',
      '        TRANSITION := P;  [removed]',
      '      BRANCH',
      '        TRANSITION := Q;  [removed]',
      '    STEP D  [removed]',
      '    TRANSITION := R;  [removed]',
      '  BRANCH',
      '    TRANSITION := Y;',
      'JUMP A',
    ])
  })

  it('gives every drawn element its own id, and lays out a chart that no longer alternates', () => {
    const { chart } = diffOf(MOVE_AGENT, MOVE_LIVE)
    expect(new Set(ids(chart)).size).toBe(ids(chart).length)
    const layout = layoutChart(chart)
    expect(layout.nodes).toHaveLength(8)
    expect(layout.height).toBeGreaterThan(0)
  })

  it('leaves the agent chart it was given as it was', () => {
    const agent = parseSfcChart(LIVE.replace('STEP Draining\n  N Outlet\nTRANSITION := Empty;\n', ''))
    const before = JSON.stringify(agent)
    sfcChartDiff(parseSfcChart(LIVE), agent)
    expect(JSON.stringify(agent)).toBe(before)
  })

  it('marks every element of a chart that did not exist', () => {
    const chart: SfcChart = parseSfcChart('INITIAL_STEP A\nTRANSITION := Go;\nJUMP A')
    const diff = sfcChartDiff(undefined, chart)
    expect([...diff.marks.values()]).toEqual(['added', 'added', 'added'])
    expect(diff.chart).toBe(chart)
  })
})
