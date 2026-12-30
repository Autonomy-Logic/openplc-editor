import { parseDesignerBlock } from '../designer-model'
import { fromWidgetDesign, toWidgetDesign, WIDGET_DESIGN_AREA } from '../widget-design'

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

  it('takes an element the designer put on the diagram as a part', () => {
    const design = toWidgetDesign(UNIT, isWidget).replace(
      '    Name : HmiLabel',
      `    Extra : HmiLabel := (Parent := '${WIDGET_DESIGN_AREA}', X := 40, Y := 8);\n    Name : HmiLabel`,
    )
    expect(fromWidgetDesign(design, 'TankUnit', 'HmiComposite', isWidget)).toBe(
      UNIT.replace('    Name : HmiLabel;', '    Extra : HmiLabel := (X := 40, Y := 8);\n    Name : HmiLabel;'),
    )
  })
})
