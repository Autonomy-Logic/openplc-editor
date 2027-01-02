/**
 * Grouping elements of a screen into a new widget made of parts. The elements' declarations move to the widget, placed
 * from its top-left corner; pipes between them go along. Whatever the screen's code reads or writes on an element
 * (`Pump.Running := ...`, `IF Go.Clicked`) becomes an input, an in-out or an output of the widget, forwarded to the
 * part, and the code names the widget instead, so bindings and event handlers stay in the screen as they were.
 */
import type { HmiPlcVariable, HmiWidgetCatalog, HmiWidgetInfo } from '../../../ports/hmi-preview-types'
import { hmiTextLiteral } from '../block-checks'
import { isContainerType, widgetIsA } from './designer-canvas'
import { parsePath } from './designer-diagram'
import { nextElementName, removeProperty, setProperty } from './designer-edits'
import { type DesignerElement, type DesignerModel, parseDesignerBlock } from './designer-model'
import { COMPOSITE_BASE } from './widget-design'

export type GroupResult =
  | { ok: true; screen: string; widget: string; instance: string; parts: string[] }
  | { ok: false; message: string }

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()
const NUMERIC = new Set(['SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT', 'REAL', 'LREAL'])
const PIPE = 'HmiPipe'

interface Member {
  part: DesignerElement
  /** The part's input or output, as the widget declares it. */
  name: string
  kind: 'input' | 'inout' | 'output'
  type: string
  initial?: string
  /** For an in-out: the statement that writes the operator's change back. */
  writeBack?: string
}

const propText = (element: DesignerElement, name: string): string | undefined =>
  element.props.find((p) => same(p.name, name))?.value

const numberOf = (text: string | undefined): number | null => {
  const value = text === undefined || text.trim() === '' ? Number.NaN : Number(text)
  return Number.isFinite(value) ? value : null
}

/** The elements another one names: the values of its element-reference inputs, its container left out. */
function referencesOf(element: DesignerElement, info: HmiWidgetInfo | undefined): string[] {
  return (info?.properties ?? [])
    .filter((p) => p.kind === 'elementRef' && !same(p.name, 'Parent'))
    .flatMap((p) => hmiTextLiteral(propText(element, p.name)) ?? [])
    .filter((name) => name !== '')
}

/** The member of `info` the screen's code names, as the widget will declare it. */
function memberOf(
  part: DesignerElement,
  info: HmiWidgetInfo,
  written: string,
  model: DesignerModel,
  variables: readonly HmiPlcVariable[],
): Member | string {
  const name = `${part.name}_${written}`
  const output = info.outputs.find((o) => same(o.name, written))
  if (output) return { part, name: `${part.name}_${output.name}`, kind: 'output', type: output.type }
  const input = info.properties.find((p) => same(p.name, written))
  if (!input) return `${part.name}.${written} is not an input or output of ${info.name}`
  const type = input.kind === 'string' && input.maxLength ? `STRING(${input.maxLength})` : input.type
  // The widget's build binds a part's in-out to the widget's own: read every frame, written back when changed.
  if (input.inOut) return { part, name, kind: 'inout', type: input.type }
  const twoWay = info.twoWay
  const bound = model.bindings.find((b) => same(b.element, part.name) && same(b.property, written))?.variable
  const variable = bound ? variables.find((v) => same(v.path, bound.replace(/\s+/g, ''))) : undefined
  if (twoWay && same(twoWay.value, written) && variable && !variable.constant && !variable.blockOutput) {
    const from = (info.outputs.find((o) => same(o.name, twoWay.newValue))?.type ?? '').toUpperCase()
    const to = variable.type.trim().toUpperCase()
    const value = `${part.name}.${twoWay.newValue}`
    const converted = from !== to && NUMERIC.has(from) && NUMERIC.has(to) ? `${from}_TO_${to}(${value})` : value
    return {
      part,
      name,
      kind: 'inout',
      type: variable.type,
      writeBack: `IF ${part.name}.${twoWay.changed} THEN ${name} := ${converted}; END_IF;`,
    }
  }
  const initial = propText(part, input.name) ?? input.defaultValue
  return { part, name: `${part.name}_${input.name}`, kind: 'input', type, ...(initial ? { initial } : {}) }
}

/**
 * Moves the elements `names` of a screen into a new widget block `widgetName` and puts one instance of it where they
 * were. `variables` are the PLC variables, which tell the type of an input the operator changes.
 */
export function groupIntoWidget(
  source: string,
  model: DesignerModel,
  catalog: HmiWidgetCatalog,
  names: readonly string[],
  widgetName: string,
  variables: readonly HmiPlcVariable[],
): GroupResult {
  const refuse = (message: string): GroupResult => ({ ok: false, message })
  const infoOf = (e: DesignerElement) => catalog.widgets.get(e.type.toUpperCase())
  const isPipe = (e: DesignerElement) => widgetIsA(catalog, e.type, PIPE)
  const chosen = new Set(names.map((n) => n.toUpperCase()))
  const picked = (name: string) => chosen.has(name.toUpperCase())
  for (const e of model.elements) {
    if (picked(e.name) || !isPipe(e)) continue
    const ends = referencesOf(e, infoOf(e))
    if (ends.length > 0 && ends.every(picked)) chosen.add(e.name.toUpperCase())
  }
  const parts = model.elements.filter((e) => picked(e.name))
  const placed = parts.filter((e) => !isPipe(e))
  if (placed.length === 0) return refuse('Select the elements to group.')
  for (const e of parts) {
    if (e.locked) return refuse(`${e.name} is edited in the code view: ${e.locked}`)
    if (isContainerType(catalog, e.type)) return refuse(`${e.name} is a container: a widget's parts are placed freely.`)
    if ((infoOf(e)?.sources?.length ?? 0) > 0)
      return refuse(`${e.name} takes its data from the screen it is on: it cannot be a part of a widget.`)
    if (!same(e.parent ?? '', parts[0].parent ?? ''))
      return refuse('The elements to group must be in the same container.')
    const outside = referencesOf(e, infoOf(e)).find((name) => !picked(name))
    if (outside) return refuse(`${e.name} names ${outside}, which is not in the group.`)
  }
  for (const e of model.elements) {
    if (picked(e.name)) continue
    const inside = referencesOf(e, infoOf(e)).find(picked)
    if (inside) return refuse(`${e.name} names ${inside}: add it to the group, or take ${inside} out.`)
  }
  const spots = placed.map((e) => ({ e, x: numberOf(propText(e, 'X')), y: numberOf(propText(e, 'Y')) }))
  if (spots.some((s) => s.x === null || s.y === null))
    return refuse('Only elements placed on a diagram can be grouped.')
  const left = Math.min(...spots.map((s) => s.x ?? 0))
  const top = Math.min(...spots.map((s) => s.y ?? 0))

  const instance = nextElementName(model, widgetName)
  const members = new Map<string, Member>()
  const patches: Array<{ start: number; end: number; text: string }> = []
  for (const use of model.uses) {
    const part = parts.find((e) => e.name.toUpperCase() === use.name)
    if (!part) continue
    const info = infoOf(part)
    const after = /^\s*\.\s*([A-Za-z_]\w*)/.exec(source.slice(use.span.end))
    if (!after || !info) return refuse(`${part.name} is used as a whole by the screen's code.`)
    const member = memberOf(part, info, after[1], model, variables)
    if (typeof member === 'string') return refuse(member)
    const known = members.get(member.name.toUpperCase()) ?? member
    members.set(member.name.toUpperCase(), known)
    patches.push({ start: use.span.start, end: use.span.end + after[0].length, text: `${instance}.${known.name}` })
  }

  const all = [...members.values()]
  const block = (keyword: string, kind: Member['kind']): string[] => {
    const lines = all
      .filter((m) => m.kind === kind)
      .map((m) => `    ${m.name} : ${m.type}${m.initial && kind === 'input' ? ` := ${m.initial}` : ''};`)
    return lines.length > 0 ? [`  ${keyword}`, ...lines, '  END_VAR'] : []
  }
  const forward = (m: Member): string => {
    const partMember = `${m.part.name}.${m.name.slice(m.part.name.length + 1)}`
    if (m.kind === 'output') return `  ${m.name} := ${partMember};`
    return `  ${partMember} := ${m.name};${m.writeBack ? ` ${m.writeBack}` : ''}`
  }
  let widget = [
    `FUNCTION_BLOCK ${widgetName} EXTENDS ${COMPOSITE_BASE}`,
    ...block('VAR_INPUT', 'input'),
    ...block('VAR_IN_OUT', 'inout'),
    ...block('VAR_OUTPUT', 'output'),
    '  VAR',
    ...parts.map((e) => source.slice(e.lines.start, e.lines.end).replace(/\r?\n$/, '')),
    '  END_VAR',
    ...all.filter((m) => m.kind !== 'output').map(forward),
    ...all.filter((m) => m.kind === 'output').map(forward),
    'END_FUNCTION_BLOCK',
    '',
  ].join('\n')
  const isWidget = (type: string) => catalog.widgets.has(type.toUpperCase())
  const edit = (change: (text: string, parsed: DesignerModel) => { ok: boolean; source?: string }): boolean => {
    const parsed = parseDesignerBlock(widget, isWidget)
    if (!parsed.ok) return false
    const result = change(widget, parsed.model)
    if (!result.ok || result.source === undefined) return false
    widget = result.source
    return true
  }
  for (const e of parts) {
    if (!edit((text, parsed) => removeProperty(text, parsed, e.name, 'Parent')))
      return refuse('The group could not be written.')
    if (isPipe(e)) {
      const path = hmiTextLiteral(propText(e, 'Path'))
      if (path === undefined) continue
      const moved = parsePath(path)
        .map((p) => `${p.x - left},${p.y - top}`)
        .join(';')
      if (!edit((text, parsed) => setProperty(text, parsed, e.name, 'Path', `'${moved}'`)))
        return refuse('The group could not be written.')
      continue
    }
    const spot = spots.find((s) => s.e === e)
    for (const [axis, value] of [
      ['X', (spot?.x ?? 0) - left],
      ['Y', (spot?.y ?? 0) - top],
    ] as const)
      if (!edit((text, parsed) => setProperty(text, parsed, e.name, axis, String(value))))
        return refuse('The group could not be written.')
  }

  const first = parts[0]
  const parent = first.parent ? `Parent := '${first.parent}', ` : ''
  const declaration = `${first.indent}${instance} : ${widgetName} := (${parent}X := ${left}, Y := ${top});\n`
  patches.push({ start: first.lines.start, end: first.lines.start, text: declaration })
  for (const e of parts) patches.push({ start: e.lines.start, end: e.lines.end, text: '' })
  let screen = source
  for (const p of [...patches].sort((a, b) => b.start - a.start || b.end - a.end))
    screen = screen.slice(0, p.start) + p.text + screen.slice(p.end)
  return { ok: true, screen, widget, instance, parts: parts.map((e) => e.name) }
}
