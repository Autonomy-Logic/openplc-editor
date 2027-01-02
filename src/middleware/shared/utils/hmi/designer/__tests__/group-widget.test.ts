import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HmiWidgetCatalog, HmiWidgetInfo } from '../../../../ports/hmi-preview-types'
import { parseDesignerBlock } from '../designer-model'
import { groupIntoWidget } from '../group-widget'

const fixture: { widgets: HmiWidgetInfo[]; colors: string[] } = JSON.parse(
  readFileSync(
    join(__dirname, '../../../../../../backend/shared/hmi/lib/__tests__/fixtures/standard-widgets.catalog.json'),
    'utf8',
  ),
)
const catalog: HmiWidgetCatalog = {
  widgets: new Map(fixture.widgets.map((w) => [w.name.toUpperCase(), w])),
  colors: fixture.colors,
}
const isWidget = (type: string) => catalog.widgets.has(type.toUpperCase())

const PLANT = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Tank : HmiTank := (Parent := 'Area', X := 100, Y := 40);
    Feed : HmiPump := (Parent := 'Area', X := 260, Y := 120);
    Line : HmiPipe := (Parent := 'Area', Source := 'Feed', Target := 'Tank', Path := '260,140;200,140');
    Speed : HmiSlider := (Parent := 'Area', X := 100, Y := 200);
    Go : HmiButton := (Parent := 'Area', X := 400, Y := 40, Text := 'Start');
  END_VAR
  Tank.Value := instance0.Main.Level;
  Speed.Value := instance0.Main.Speed;
  IF Go.Clicked THEN HMI_Show(HMI_SCREEN#Details); END_IF;
END_FUNCTION_BLOCK
`

function group(names: string[], source = PLANT) {
  const parsed = parseDesignerBlock(source, isWidget)
  if (!parsed.ok) throw new Error('the screen does not parse')
  return groupIntoWidget(source, parsed.model, catalog, names, 'Dosing', [
    { path: 'instance0.Main.Level', type: 'REAL' },
    { path: 'instance0.Main.Speed', type: 'INT' },
  ])
}

describe('grouping elements into a widget', () => {
  it('moves the elements and the pipe between them, and turns what the code uses into inputs and in-outs', () => {
    const result = group(['Tank', 'Feed', 'Speed'])
    expect(result).toEqual(expect.objectContaining({ ok: true, instance: 'Dosing1' }))
    if (!result.ok) return
    expect(result.widget).toBe(`FUNCTION_BLOCK Dosing EXTENDS HmiComposite
  VAR_INPUT
    Tank_Value : REAL;
  END_VAR
  VAR_IN_OUT
    Speed_Value : INT;
  END_VAR
  VAR
    Tank : HmiTank := (X := 0, Y := 0);
    Feed : HmiPump := (X := 160, Y := 80);
    Line : HmiPipe := (Source := 'Feed', Target := 'Tank', Path := '160,100;100,100');
    Speed : HmiSlider := (X := 0, Y := 160);
  END_VAR
  Tank.Value := Tank_Value;
  Speed.Value := Speed_Value; IF Speed.Changed THEN Speed_Value := REAL_TO_INT(Speed.NewValue); END_IF;
END_FUNCTION_BLOCK
`)
    expect(result.screen).toBe(`FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Dosing1 : Dosing := (Parent := 'Area', X := 100, Y := 40);
    Go : HmiButton := (Parent := 'Area', X := 400, Y := 40, Text := 'Start');
  END_VAR
  Dosing1.Tank_Value := instance0.Main.Level;
  Dosing1.Speed_Value := instance0.Main.Speed;
  IF Go.Clicked THEN HMI_Show(HMI_SCREEN#Details); END_IF;
END_FUNCTION_BLOCK
`)
  })

  it('gives the widget an output for an event the screen handles, and refuses half a pipe', () => {
    const result = group(['Go'])
    expect(result.ok && result.widget).toContain('  VAR_OUTPUT\n    Go_Clicked : BOOL;\n  END_VAR')
    expect(result.ok && result.widget).toContain('  Go_Clicked := Go.Clicked;')
    expect(result.ok && result.screen).toContain('IF Dosing1.Go_Clicked THEN HMI_Show(HMI_SCREEN#Details); END_IF;')
    expect(group(['Feed'])).toEqual({ ok: false, message: 'Line names Feed: add it to the group, or take Feed out.' })
  })

  it('refuses a data widget, which only a screen can feed', () => {
    const fed = PLANT.replace('    Go :', "    Log : HmiEventLog := (Parent := 'Area', X := 0, Y := 300);\n    Go :")
    expect(group(['Tank', 'Log'], fed)).toEqual({
      ok: false,
      message: 'Log takes its data from the screen it is on: it cannot be a part of a widget.',
    })
  })

  it('refuses a group that is empty, holds a container, spans containers or is not placed on a diagram', () => {
    const mixed = `FUNCTION_BLOCK Mixed EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Row : HmiHorizontalStack;
    Tank : HmiTank := (Parent := 'Area', X := 100, Y := 40);
    Lamp : HmiLamp := (Parent := 'Row');
    Dot : HmiLamp := (Parent := 'Row');
  END_VAR
END_FUNCTION_BLOCK
`
    expect(group([])).toEqual({ ok: false, message: 'Select the elements to group.' })
    expect(group(['Line'])).toEqual({ ok: false, message: 'Select the elements to group.' })
    expect(group(['Area', 'Tank'])).toEqual({
      ok: false,
      message: "Area is a container: a widget's parts are placed freely.",
    })
    expect(group(['Tank', 'Lamp'], mixed)).toEqual({
      ok: false,
      message: 'The elements to group must be in the same container.',
    })
    expect(group(['Lamp', 'Dot'], mixed)).toEqual({
      ok: false,
      message: 'Only elements placed on a diagram can be grouped.',
    })
  })
})
