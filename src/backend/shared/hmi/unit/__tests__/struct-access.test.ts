import type { HmiPlcVariable } from '../../../../../middleware/shared/ports/hmi-preview-types'
import { generateHmiUnit } from '../generate-hmi-unit'
import { inOutAsInputs, splitPlcTypes } from '../struct-access'
import { PLC_DECLARATIONS, sampleProject } from './fixtures/sample-project'

const TYPES = `TYPE
  Motor : STRUCT
    Running : BOOL;
    Speed : REAL;
    Cmd : BOOL;
  END_STRUCT;
END_TYPE
`
const FACE = `FUNCTION_BLOCK Face EXTENDS HmiComposite
  VAR_INPUT
    Title : STRING(20);
  END_VAR
  VAR_IN_OUT
    M : Motor;
  END_VAR
  VAR
    Lamp : HmiLamp := (X := 0, Y := 0);
    Go : HmiButton := (Text := 'Start', X := 0, Y := 60);
  END_VAR
  Lamp.Value := M.Running;
  IF Go.Clicked THEN M.Cmd := TRUE; END_IF;
END_FUNCTION_BLOCK
`
const screen = (body: string) => `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Unit1 : Face := (Parent := 'Area', X := 10, Y := 10);
    Copy : Motor;
  END_VAR
  ${body}
END_FUNCTION_BLOCK
`
const motor = (field: string, type: string): HmiPlcVariable => ({ path: `instance0.Main.Pump.${field}`, type })

function build(body: string) {
  const project = sampleProject()
  return generateHmiUnit({
    ...project,
    resolve: undefined,
    plcDeclarations: TYPES + PLC_DECLARATIONS.replace('Unused : DINT;', 'Unused : DINT;\n    Pump : Motor;'),
    plcVariables: [...project.plcVariables, motor('Running', 'BOOL'), motor('Speed', 'REAL'), motor('Cmd', 'BOOL')],
    widgets: [...project.widgets, { name: 'Face', source: FACE }],
    screens: [{ name: 'Plant', source: screen(body) }],
    settings: { ...project.settings, startScreen: 'Plant' },
  })
}

describe('structures on screens', () => {
  it('takes the data types out of the PLC declarations and writes in-outs as marked inputs', () => {
    expect(splitPlcTypes(TYPES + PLC_DECLARATIONS)).toEqual({ types: TYPES, rest: PLC_DECLARATIONS })
    expect(inOutAsInputs(FACE)).toContain("  VAR_INPUT\n    {attribute 'hmi_inout'} M : Motor;\n  END_VAR")
  })

  it('binds a PLC structure to a widget in-out: every field is read, and written when the widget changed it', () => {
    const result = build('Unit1.M := instance0.Main.Pump;')
    expect(result.errors).toEqual([])
    const tags = result.tags.map((t) => t.path.replace(/^.*PUMP\./, ''))
    expect(tags).toEqual(['RUNNING', 'SPEED', 'CMD'])
    expect(result.pages[0].reads).toEqual([0, 1, 2])
    expect(result.pages[0].writes.map((w) => w.tag)).toEqual([0, 1, 2])
    expect(result.sources['Plant.st']).toContain(
      'IF HMI__Bound AND (Unit1.M.Cmd <> HMI__io0_2) THEN instance0.Main.Pump.Cmd := Unit1.M.Cmd; ' +
        'ELSE Unit1.M.Cmd := instance0.Main.Pump.Cmd; END_IF; HMI__io0_2 := Unit1.M.Cmd; HMI__Bound := TRUE;',
    )
  })

  it("takes a name the screen declares as its own variable, and leaves a failing data type to the PLC's side", () => {
    const own = screen('Copy := Pump;').replace('Copy : Motor;', 'Copy : Motor;\n    Pump : Motor;')
    const project = sampleProject()
    const result = generateHmiUnit({
      ...project,
      resolve: undefined,
      plcDeclarations: TYPES + 'TYPE\n  Odd : STRUCT\n    Body : Main;\n  END_STRUCT;\nEND_TYPE\n' + PLC_DECLARATIONS,
      plcVariables: [...project.plcVariables, { path: 'Pump.Running', type: 'BOOL' }],
      widgets: [...project.widgets, { name: 'Face', source: FACE }],
      screens: [{ name: 'Plant', source: own }],
      settings: { ...project.settings, startScreen: 'Plant' },
    })
    expect(result.errors).toEqual([])
    expect(result.sources['Plant.st']).toContain('Copy := Pump;')
    expect(result.warnings.map((w) => w.message)).toEqual([
      'Widget blocks cannot use Odd: it does not compile for the HMI',
    ])
  })

  it('copies a whole structure from and to a PLC variable one value at a time', () => {
    const result = build('Copy := instance0.Main.Pump;\n  IF Copy.Cmd THEN instance0.Main.Pump := Copy; END_IF;')
    expect(result.errors).toEqual([])
    expect(result.pages[0].reads).toEqual([0, 1, 2])
    expect(result.pages[0].writes.map((w) => w.tag)).toEqual([0, 1, 2])
  })
})
