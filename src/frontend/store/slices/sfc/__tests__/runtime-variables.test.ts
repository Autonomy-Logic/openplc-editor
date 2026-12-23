import { layoutChart } from '../../../../../middleware/shared/utils/sfc-layout/layout'
import { parseSfcChart } from '../../../../../middleware/shared/utils/sfc-layout/text'
import { findStructureVariables } from '../../../../utils/pou-helpers'
import {
  sfcActionDebugName,
  sfcDeclaredName,
  sfcBadgeLabel,
  sfcBadgesWidth,
  sfcConditionParts,
  sfcConditionOperands,
  sfcDebugTargets,
} from '../../../../utils/sfc-debug'
import { createTestStore } from '../../../testing'

const CHART = `INITIAL_STEP Start
  N Lamp
TRANSITION := Start.T > T#3s AND NOT Hold;
STEP Run
  N Count()
TRANSITION := Level > Limit(Hold);
JUMP Start
`

describe('the variables an SFC chart runs on', () => {
  it('cannot be deleted, renamed or retyped, while other variables of the POU can', () => {
    const store = createTestStore()
    const { createPou, createVariable, deleteVariable, updateVariable } = store.getState().projectActions
    createPou({
      type: 'program',
      data: {
        name: 'Seq',
        language: 'sfc',
        body: { language: 'sfc', value: parseSfcChart(CHART) },
        variables: [],
        documentation: '',
      },
    })
    createVariable({
      scope: 'local',
      associatedPou: 'Seq',
      data: {
        name: 'Lamp',
        class: 'local',
        type: { definition: 'base-type', value: 'BOOL' },
        location: '',
        documentation: '',
      },
    })
    const names = () => (store.getState().project.data.pous[0].interface?.variables ?? []).map((v) => v.name)
    expect(names()).toEqual(['Start', 'Run', '_Count', 'Lamp'])

    const refused = deleteVariable({ scope: 'local', associatedPou: 'Seq', variableName: 'Run' })
    expect(refused.ok).toBe(false)
    expect(refused.message).toContain('"Run" is the variable of a step of the chart')
    expect(updateVariable({ scope: 'local', associatedPou: 'Seq', rowId: 0, data: { name: 'Begin' } }).ok).toBe(false)
    expect(
      updateVariable({
        scope: 'local',
        associatedPou: 'Seq',
        rowId: 0,
        data: { type: { definition: 'base-type', value: 'BOOL' } },
      }).ok,
    ).toBe(false)
    expect(
      updateVariable({ scope: 'local', associatedPou: 'Seq', rowId: 0, data: { documentation: 'first' } }).ok,
    ).toBe(true)
    expect(names()).toEqual(['Start', 'Run', '_Count', 'Lamp'])

    expect(deleteVariable({ scope: 'local', associatedPou: 'Seq', variableName: 'Lamp' }).ok).toBe(true)
    expect(names()).toEqual(['Start', 'Run', '_Count'])
  })

  it('are read by the debugger: members of the built-in types, and only the elements on screen', () => {
    expect(findStructureVariables('sfc_step', [], [])?.map((field) => field.name)).toEqual([
      'X',
      'T',
      '_X',
      '_T',
      '_FIRST',
      '_TQ',
    ])

    const chart = parseSfcChart(CHART)
    const variables = [
      { name: 'Start', type: { definition: 'derived', value: 'SFC_STEP' } },
      { name: 'Hold', type: { definition: 'base-type', value: 'BOOL' } },
      { name: 'Level', type: { definition: 'base-type', value: 'INT' } },
    ]
    const all = sfcDebugTargets(chart, null, variables)
    expect([...all.names]).toEqual(['Start.X', 'Lamp', 'Start', 'Hold', 'Run.X', '_Count.X', 'Level'])
    expect([...all.expand]).toEqual(['Start'])

    const [start] = chart.sequence
    expect([...sfcDebugTargets(chart, new Set([start.id]), variables).names]).toEqual(['Start.X', 'Lamp'])

    expect(sfcConditionOperands('Start.T > T#3s AND NOT Hold', variables)).toEqual(['Start.T', 'Hold'])
    expect(sfcConditionOperands('Level > Limit(Hold)', variables)).toEqual(['Level', 'Hold'])
  })

  it('keeps room in the layout for the value badges of a condition, so they never reach the next line', () => {
    const variables = [
      { name: 'Start', type: { definition: 'derived', value: 'SFC_STEP' } },
      { name: 'Hold', type: { definition: 'base-type', value: 'BOOL' } },
    ]
    const parts = sfcConditionParts('Start.T > T#3s AND NOT Hold OR Hold', variables)
    expect(parts).toEqual([
      { text: 'Start.T', badge: { operand: 'Start.T', chars: 16 } },
      { text: ' > T#3s AND NOT Hold', badge: { operand: 'Hold', chars: 7 } },
      { text: ' OR Hold', badge: { operand: 'Hold', chars: 7 } },
    ])
    expect(sfcConditionParts('Hold AND TRUE', variables)[1]).toEqual({ text: ' AND TRUE' })
    expect(sfcBadgeLabel(7, 'FALSE')).toBe('= FALSE')
    expect(sfcBadgeLabel(7, 'a long string')).toBe('= a lo…')

    const chart = parseSfcChart(CHART)
    const room = sfcBadgesWidth(parts)
    const plain = layoutChart(chart)
    const debug = layoutChart(chart, {
      transitionExtra: (transition) => (transition.condition.includes('Start.T') ? room : 0),
    })
    expect(debug.nodes[1].right - plain.nodes[1].right).toBeCloseTo(room)
    expect(debug.nodes[3].right).toBe(plain.nodes[3].right)
  })

  it('shows condition values under the declared spelling, skips literals, and follows the phase of step actions', () => {
    const variables = [
      { name: 'Start', type: { definition: 'derived', value: 'SFC_STEP' } },
      { name: 'Hold', type: { definition: 'base-type', value: 'BOOL' } },
      { name: 'Text', type: { definition: 'base-type', value: 'STRING' } },
    ]
    expect(sfcConditionOperands("start.t > T#1s AND Text = 'Hold' (* Hold *)", variables)).toEqual(['Start.T', 'Text'])

    const [step] = parseSfcChart(
      'INITIAL_STEP A\n  ENTRY Count()\n  ACTIVE { x := 1; }\n  EXIT Count()\n  N Count()\n  N { y := 1; }\nTRANSITION := TRUE;\nJUMP A',
    ).sequence
    const names = step.kind === 'step' ? step.actions.map((action) => sfcActionDebugName(action, 'A', [])) : []
    expect(names).toEqual(['A._FIRST', 'A.X', null, '_Count.X', 'A.X'])

    const declared = [
      { name: 'Fill', type: { definition: 'derived', value: 'SFC_STEP' } },
      { name: '_Count', type: { definition: 'derived', value: 'SFC_ACTION' } },
    ]
    const [renamed] = parseSfcChart('INITIAL_STEP FILL\n  N count()\nTRANSITION := TRUE;\nJUMP FILL').sequence
    expect([
      ...sfcDebugTargets(
        parseSfcChart('INITIAL_STEP FILL\n  N count()\nTRANSITION := TRUE;\nJUMP FILL'),
        null,
        declared,
      ).names,
    ]).toEqual(['Fill.X', '_Count.X'])
    expect(renamed.kind === 'step' && sfcActionDebugName(renamed.actions[0], renamed.name, declared)).toBe('_Count.X')
  })

  it('spells the base of an indexed variable as declared and keeps its subscript', () => {
    const flags = [{ name: 'Flags', type: { definition: 'array', value: 'BOOL' } }]
    expect(sfcDeclaredName('flags[0]', flags)).toBe('Flags[0]')
    expect(sfcDeclaredName('flagsX[0]', flags)).toBe('flagsX[0]')
  })
})
