import type { HmiPlcCut, HmiPlcVariable } from '../../../../../middleware/shared/ports/hmi-preview-types'
import { generateHmiUnit } from '../generate-hmi-unit'
import { dropTypeBlocks, inOutAsInputs, ownInOutVariables, splitPlcTypes, structFieldsOf } from '../struct-access'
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

  it('leaves out only the failing type of a block, and lists what follows a long array of a widget in-out', () => {
    const shared =
      'TYPE\n  Good : STRUCT\n    A : REAL;\n  END_STRUCT;\n  Bad : STRUCT\n    M : Main;\n  END_STRUCT;\nEND_TYPE\n'
    const cut = dropTypeBlocks(shared, [6])
    expect(cut.names).toEqual(['Bad'])
    expect(cut.kept).toBe('TYPE\n  Good : STRUCT\n    A : REAL;\n  END_STRUCT;\n  \nEND_TYPE\n')
    expect(cut.dropped).toBe('TYPE\n  Bad : STRUCT\n    M : Main;\n  END_STRUCT;\nEND_TYPE\n')
    const long =
      'TYPE\n  Long : STRUCT\n    Samples : ARRAY[0..1024] OF REAL;\n    Speed : REAL;\n  END_STRUCT;\nEND_TYPE\n'
    const cuts: HmiPlcCut[] = []
    const own = ownInOutVariables(FACE.replace('M : Motor;', 'M : Long;'), structFieldsOf(long), cuts)
    expect(own).toHaveLength(33)
    expect(own[32].path).toBe('M.SPEED')
    expect(cuts).toEqual([{ path: 'M.SAMPLES', ranges: [[0, 1024]] }])
  })

  it('copies every element of an array listed in part, and refuses a whole copy it cannot complete', () => {
    const samples = 'instance0.Main.Samples'
    const copy = (cut: HmiPlcCut) => {
      const project = sampleProject()
      return generateHmiUnit({
        ...project,
        resolve: undefined,
        plcDeclarations:
          TYPES + PLC_DECLARATIONS.replace('Unused : DINT;', 'Unused : DINT;\n    Samples : ARRAY[0..99] OF REAL;'),
        plcVariables: Array.from({ length: 32 }, (_, i) => ({ path: `${samples}[${i}]`, type: 'REAL' })),
        plcCuts: [cut],
        screens: [
          {
            name: 'Plant',
            source: screen('Local := instance0.Main.Samples;').replace(
              'Copy : Motor;',
              'Local : ARRAY[0..99] OF REAL;',
            ),
          },
        ],
        widgets: [...project.widgets, { name: 'Face', source: FACE }],
        settings: { ...project.settings, startScreen: 'Plant' },
      })
    }
    const whole = copy({ path: samples, ranges: [[0, 99]] })
    expect(whole.errors).toEqual([])
    expect(whole.pages[0].reads).toHaveLength(100)
    expect(copy({ path: samples }).errors.map((e) => e.message)).toEqual([
      expect.stringContaining('instance0.Main.Samples cannot be copied whole'),
    ])
    expect(copy({ path: samples, ranges: [[0, 4999]] }).errors.map((e) => e.message)).toEqual([
      expect.stringContaining('more than 1024 values'),
    ])
  })
})
