import { parseDesignerBlock } from '../designer-model'
import {
  addWidgetVariable,
  fromWidgetDesign,
  removeWidgetVariable,
  widgetCodeOnlyReason,
  setWidgetDesignSize,
  toWidgetDesign,
  WIDGET_DESIGN_AREA,
  widgetDesignSize,
  widgetInterface,
} from '../widget-design'

const WIDGETS = new Set(['HMITANK', 'HMILABEL', 'HMIDIAGRAM'])
const isWidget = (type: string) => WIDGETS.has(type.toUpperCase())

const UNIT = `FUNCTION_BLOCK TankUnit EXTENDS HmiComposite
  VAR_INPUT
    Level : REAL;
  END_VAR
  VAR
    Tank : HmiTank := (X := 0, Y := 0);
    Name : HmiLabel;
  END_VAR
  Tank.Value := Level;
END_FUNCTION_BLOCK
`

describe('a widget made of parts in the designer', () => {
  it('is edited as code when it extends another widget made of parts or writes its own Build or Run', () => {
    expect(widgetCodeOnlyReason(UNIT)).toBeNull()
    expect(widgetCodeOnlyReason(UNIT.replace('EXTENDS HmiComposite', 'EXTENDS Dosing'))).toBe(
      'It extends Dosing, itself made of parts, which the build refuses: extend HmiComposite.',
    )
    expect(
      widgetCodeOnlyReason(
        UNIT.replace('  Tank.Value', '  METHOD PROTECTED OVERRIDE Run : BOOL\n  END_METHOD\n  Tank.Value'),
      ),
    ).toBe('It writes its own Run method, so it is edited as code.')
  })

  it('is shown as a screen whose diagram holds its parts, on the same lines, and written back unchanged', () => {
    const design = toWidgetDesign(UNIT, isWidget)
    expect(design.split('\n')).toHaveLength(UNIT.split('\n').length)
    const parsed = parseDesignerBlock(design, isWidget)
    expect(parsed.ok && parsed.model.extends.toUpperCase()).toBe('HMISCREEN')
    expect(parsed.ok && parsed.model.elements.map((e) => [e.name, e.parent])).toEqual([
      [WIDGET_DESIGN_AREA, null],
      ['Tank', WIDGET_DESIGN_AREA],
      ['Name', WIDGET_DESIGN_AREA],
    ])
    expect(fromWidgetDesign(design, 'TankUnit', 'HmiComposite', isWidget)).toBe(UNIT)
  })

  it('states the size of its drawing before its header, and keeps it through the designer', () => {
    expect(widgetDesignSize(UNIT)).toBeNull()
    const sized = setWidgetDesignSize(`{attribute 'hmi_palette' := 'Plant'}\n${UNIT}`, { width: 200, height: 2 })
    expect(sized).toBe(`{attribute 'hmi_palette' := 'Plant'}\n{attribute 'hmi_size' := '200x8'}\n${UNIT}`)
    expect(widgetDesignSize(sized)).toEqual({ width: 200, height: 8 })
    expect(widgetDesignSize(setWidgetDesignSize(sized, { width: 90, height: 60 }))).toEqual({ width: 90, height: 60 })
    expect(fromWidgetDesign(toWidgetDesign(sized, isWidget), 'TankUnit', 'HmiComposite', isWidget)).toBe(sized)
    expect(setWidgetDesignSize(sized, null)).toBe(`{attribute 'hmi_palette' := 'Plant'}\n${UNIT}`)
  })

  it('gives the first part of a widget without parts a VAR block of its own lines', () => {
    const empty = 'FUNCTION_BLOCK Bare EXTENDS HmiComposite\nEND_FUNCTION_BLOCK\n'
    const design = toWidgetDesign(empty, isWidget).replace(
      '; END_VAR',
      `;    Name : HmiLabel := (Parent := '${WIDGET_DESIGN_AREA}', X := 4);\n END_VAR`,
    )
    expect(fromWidgetDesign(design, 'Bare', 'HmiComposite', isWidget)).toBe(
      'FUNCTION_BLOCK Bare EXTENDS HmiComposite\n  VAR\n    Name : HmiLabel := (X := 4);\n  END_VAR\nEND_FUNCTION_BLOCK\n',
    )
  })

  it('drops the VAR block its last part leaves empty', () => {
    const emptied = 'FUNCTION_BLOCK Bare EXTENDS HmiScreen\n  VAR\n  END_VAR\n  ;\nEND_FUNCTION_BLOCK\n'
    expect(fromWidgetDesign(emptied, 'Bare', 'HmiComposite', isWidget)).toBe(
      'FUNCTION_BLOCK Bare EXTENDS HmiComposite\n  ;\nEND_FUNCTION_BLOCK\n',
    )
  })

  it('takes an element the designer put on the diagram as a part', () => {
    const design = toWidgetDesign(UNIT, isWidget).replace(
      '    Name : HmiLabel',
      `    Extra : HmiLabel := (Parent := '${WIDGET_DESIGN_AREA}', X := 40, Y := 8);\n    Name : HmiLabel`,
    )
    expect(fromWidgetDesign(design, 'TankUnit', 'HmiComposite', isWidget)).toBe(
      UNIT.replace('    Name : HmiLabel;', '    Extra : HmiLabel := (X := 40, Y := 8);\n    Name : HmiLabel;'),
    )
  })

  it('adds and removes its inputs and outputs, with the pragmas written above them', () => {
    const added = addWidgetVariable(UNIT, 'output', 'Start', 'BOOL')
    const more = added.ok ? addWidgetVariable(added.source, 'input', 'Recipe', 'BatchRecipe') : added
    expect(more.ok && widgetInterface(more.source)).toEqual([
      { path: 'Level', type: 'REAL', direction: 'input' },
      { path: 'Recipe', type: 'BatchRecipe', direction: 'input' },
      { path: 'Start', type: 'BOOL', direction: 'output' },
    ])
    expect(more.ok && more.source).toContain('  END_VAR\n  VAR_OUTPUT\n    Start : BOOL;\n  END_VAR\n  VAR\n')
    expect(addWidgetVariable(UNIT, 'input', 'Tank', 'BOOL')).toEqual({
      ok: false,
      message: 'Tank is already declared in this widget.',
    })
    const tagged = UNIT.replace('    Level : REAL;', "    {attribute 'hmi_main'}\n    Level : REAL;")
    const removed = removeWidgetVariable(tagged, 'level')
    expect(removed.ok && removed.source).toBe(UNIT.replace('    Level : REAL;\n', ''))
  })

  it('puts an in-out after the inputs, an input first in a block with none, and refuses what it cannot remove', () => {
    const inOut = addWidgetVariable(UNIT, 'inout', 'Setpoint', 'REAL')
    expect(inOut.ok && inOut.source).toContain('  END_VAR\n  VAR_IN_OUT\n    Setpoint : REAL;\n  END_VAR\n  VAR\n')
    const bare = 'FUNCTION_BLOCK Bare EXTENDS HmiComposite\nEND_FUNCTION_BLOCK\n'
    const first = addWidgetVariable(bare, 'input', 'Value', 'BOOL')
    expect(first.ok && first.source).toBe(
      'FUNCTION_BLOCK Bare EXTENDS HmiComposite\n  VAR_INPUT\n    Value : BOOL;\n  END_VAR\nEND_FUNCTION_BLOCK\n',
    )
    expect(removeWidgetVariable(UNIT.replace('Level : REAL;', 'Level, Limit : REAL;'), 'Level')).toEqual({
      ok: false,
      message: 'Level is declared with others: remove it in the code view.',
    })
    expect(removeWidgetVariable(UNIT.replace('Level : REAL;', 'Level : REAL; Limit : REAL;'), 'level')).toEqual({
      ok: true,
      source: UNIT.replace('Level : REAL;', 'Limit : REAL;'),
    })
    expect(removeWidgetVariable(UNIT, 'Tank')).toEqual({
      ok: false,
      message: 'Tank is not an input or output of this widget.',
    })
    expect(removeWidgetVariable('not a block', 'Level').ok).toBe(false)
  })
})
