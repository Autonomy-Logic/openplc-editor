import { newHmiWidgetSource } from '@root/middleware/shared/utils/hmi/project-files'

import {
  addWidgetVariableRow,
  readWidgetVariables,
  removeWidgetVariableRow,
  updateWidgetVariable,
  type WidgetVariablesEdit,
} from '../widget-variables-edit'

const isWidget = (type: string) => /^Hmi/i.test(type)
const sourceOf = (edit: WidgetVariablesEdit): string => {
  if (!edit.ok) throw new Error(edit.message)
  return edit.source
}
const rowOf = (source: string, name: string): number =>
  (readWidgetVariables(source, {}, isWidget)?.all ?? []).findIndex((v) => v.name === name)

describe('a widget block variables as the table edits them', () => {
  it('lists the variables that are not parts, and adds one more input', () => {
    const source = newHmiWidgetSource('W')
    const read = readWidgetVariables(source, {}, isWidget)
    expect(read?.shown.map((i) => read.all[i].name)).toEqual(['Value'])
    const added = sourceOf(addWidgetVariableRow(source, {}))
    expect(added).toContain('    Value : BOOL;\n    Value0 : BOOL;\n  END_VAR')
    expect(added.startsWith("{attribute 'hmi_size' := '320x320'}\nFUNCTION_BLOCK W ")).toBe(true)
  })

  it('moves a variable to another class, renames its uses in the code and refuses a name already declared', () => {
    let source = newHmiWidgetSource('W')
    source = sourceOf(updateWidgetVariable(source, {}, rowOf(source, 'Value'), { class: 'output' }))
    expect(source).toContain('  VAR_OUTPUT\n    Value : BOOL;\n  END_VAR\n  VAR\n')
    expect(source).not.toContain('VAR_INPUT')
    expect(source).not.toContain('hmi_main')
    source = sourceOf(updateWidgetVariable(source, {}, rowOf(source, 'Value'), { name: 'Level' }))
    expect(source).toContain('    Level : BOOL;')
    expect(source).toContain('Lamp1.Value := Level;')
    expect(updateWidgetVariable(source, {}, rowOf(source, 'Level'), { name: 'Lamp1' }).ok).toBe(false)
    expect(updateWidgetVariable(source, {}, rowOf(source, 'Level'), { class: 'external' }).ok).toBe(false)
  })

  it('removes a variable with its pragmas and the block it leaves empty', () => {
    const source = newHmiWidgetSource('W')
    const removed = sourceOf(removeWidgetVariableRow(source, {}, rowOf(source, 'Value')))
    expect(removed).toContain('FUNCTION_BLOCK W EXTENDS HmiComposite\n  VAR\n    Lamp1 : HmiLamp')
    expect(removed).not.toContain('hmi_main')
  })
})
