/**
 * The debug layout reserves a value line above every block pin variable.
 * @jest-environment node
 * @vitest-environment node
 */
import { seriesRung } from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/rung-builder'
import type { PLCVariable } from '@root/middleware/shared/ports/types'

import type { LadderLabelSource } from '../labels'
import { applyRungLayout, LADDER_DEBUG_VALUE_LINE, layoutRung, layoutRungOrStored, rungLayoutDiffers } from '../layout'
import { LADDER_STYLE, LADDER_TYPOGRAPHY } from '../style'
import type { LabelBox, RungLayout } from '../types'

const located = (name: string, location: string): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'base-type', value: 'INT' },
  location,
  documentation: '',
})

const SRC: LadderLabelSource = {
  pouVariables: [located('Reset', '%IX0.0'), located('Preset', '%MW1'), located('Count', '%QW2')],
  globalVariables: [],
}

const RUNG = seriesRung('rung_counter', [
  { kind: 'contact', id: 'cu', name: 'Count_Up' },
  { kind: 'block', id: 'c', template: 'CTU', instance: 'Counter1', pins: { R: 'Reset', PV: 'Preset', CV: 'Count' } },
])

const PIN_VARIABLES = ['c:R', 'c:PV', 'c:CV'] as const

const labelOf = (layout: RungLayout, nodeId: string, role: LabelBox['role']): LabelBox | undefined =>
  layout.labels.get(nodeId)?.find((label) => label.role === role)

const requiredLabel = (layout: RungLayout, nodeId: string, role: LabelBox['role']): LabelBox => {
  const label = labelOf(layout, nodeId, role)
  if (label === undefined) throw new Error(`no ${role} label on ${nodeId}`)
  return label
}

/** Height of the debug badge drawn above a value baseline, and its bottom edge below it. */
const BADGE_ABOVE_BASELINE = 11.5
const BADGE_BELOW_BASELINE = 3
/** Room a name of 12 px text takes above its baseline. */
const NAME_ASCENT = LADDER_TYPOGRAPHY.nameSizePx * 0.75

describe('layoutRung with debugValues', () => {
  const normal = layoutRung(RUNG, SRC)
  const debug = layoutRung(RUNG, SRC, LADDER_STYLE, { debugValues: true })

  it('adds no value label and keeps the geometry when the option is off', () => {
    expect(PIN_VARIABLES.map((id) => labelOf(normal, id, 'debugValue'))).toEqual([undefined, undefined, undefined])
    expect(layoutRungOrStored(RUNG, SRC, { debugValues: false })).toEqual(normal)
  })

  it('puts one value label above each pin variable name, on the same x and anchor', () => {
    for (const id of PIN_VARIABLES) {
      const name = requiredLabel(debug, id, 'pinVariable')
      const value = requiredLabel(debug, id, 'debugValue')
      expect({ id, x: value.x, anchor: value.anchor, text: value.text }).toEqual({
        id,
        x: name.x,
        anchor: name.anchor,
        text: '',
      })
      expect(value.y + BADGE_BELOW_BASELINE).toBeLessThan(name.y - NAME_ASCENT)
    }
  })

  it('anchors input values at the pin end (right) and output values at the pin start (left)', () => {
    expect(requiredLabel(debug, 'c:PV', 'debugValue').anchor).toBe('end')
    expect(requiredLabel(debug, 'c:CV', 'debugValue').anchor).toBe('start')
  })

  it('keeps a value clear of the location line of the pin above it', () => {
    const above = requiredLabel(debug, 'c:R', 'location')
    const value = requiredLabel(debug, 'c:PV', 'debugValue')
    expect(value.y - BADGE_ABOVE_BASELINE).toBeGreaterThan(above.y)
  })

  it('grows each pin variable box by the value line and keeps its handle on the pin wire', () => {
    for (const id of PIN_VARIABLES) {
      const before = normal.nodes.get(id)
      const after = debug.nodes.get(id)
      if (before === undefined || after === undefined) throw new Error(`no geometry for ${id}`)
      expect(after.height - before.height).toBe(LADDER_DEBUG_VALUE_LINE)
      const wireY = (node: typeof after): number => node.position.y + (node.handles[0]?.y ?? NaN)
      const nameY = (layout: RungLayout): number => requiredLabel(layout, id, 'pinVariable').y
      expect(wireY(after) - nameY(debug)).toBeCloseTo(wireY(before) - nameY(normal))
    }
  })

  it('makes the block and the rung taller, never shorter', () => {
    const blockHeight = (layout: RungLayout): number => layout.nodes.get('c')?.height ?? NaN
    expect(blockHeight(debug)).toBeGreaterThan(blockHeight(normal))
    expect(debug.size.height).toBeGreaterThan(normal.size.height)
  })

  it('is display only: a rung stored from the normal layout still matches it', () => {
    const stored = applyRungLayout(RUNG, normal)
    expect(rungLayoutDiffers(stored, layoutRung(stored, SRC))).toBe(false)
    expect(rungLayoutDiffers(stored, debug)).toBe(true)
  })
})
