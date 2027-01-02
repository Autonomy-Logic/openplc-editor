/**
 * Wiring a PLC variable to a widget's main input or output: which variables fit, and how a momentary output (a push
 * button's Pressed) is written as ST, `IF B.Changed THEN V := B.Pressed; END_IF;` or with NOT for FALSE while pressed.
 */
import type {
  HmiPlcVariable,
  HmiWidgetBinding,
  HmiWidgetInfo,
  HmiWidgetProperty,
} from '../../../ports/hmi-preview-types'

const NUMERIC: ReadonlySet<string> = new Set([
  'SINT',
  'INT',
  'DINT',
  'LINT',
  'USINT',
  'UINT',
  'UDINT',
  'ULINT',
  'BYTE',
  'WORD',
  'DWORD',
  'LWORD',
  'REAL',
  'LREAL',
])

/** Long names of time types, by the short name widgets declare. */
const TIME_ALIASES: Readonly<Record<string, string>> = { TIME_OF_DAY: 'TOD', DATE_AND_TIME: 'DT' }

/** Upper-case elementary type, with STRING(n) as STRING and long time type names shortened. */
const baseType = (type: string): string => {
  const t = type.trim().toUpperCase()
  return /^STRING\s*([([]\s*\d+\s*[)\]])?$/.test(t) ? 'STRING' : (TIME_ALIASES[t] ?? t)
}

/** Whether a variable of `type` can be wired to `main`: the same type, or any number to a numeric input. */
export function canBind(main: HmiWidgetBinding, type: string): boolean {
  const want = baseType(main.type)
  const have = baseType(type)
  if (want === have) return true
  return main.direction === 'input' && NUMERIC.has(want) && NUMERIC.has(have)
}

const OTHER_ELEMENTARY: ReadonlySet<string> = new Set(['BOOL', 'STRING', 'TIME', 'LTIME', 'DATE', 'TOD', 'DT', 'CHAR'])

/** Whether `type` names a structure or block: anything that is not an elementary type, a string or an array. */
export function isStructuredType(type: string): boolean {
  const t = baseType(type)
  return !NUMERIC.has(t) && !OTHER_ELEMENTARY.has(t) && !/^W(STRING|CHAR)\b/.test(t) && !/^ARRAY\b/.test(t)
}

/**
 * The inputs of a widget, besides its main one, a variable can be bound to: its in-outs, its inputs of a structure
 * type and every input a widget made of parts declares. `madeOfParts` tells whether a block is one.
 */
export function bindableInputs(
  info: Pick<HmiWidgetInfo, 'main' | 'properties'>,
  madeOfParts: (block: string) => boolean,
): HmiWidgetProperty[] {
  const main = info.main?.name.toUpperCase()
  return info.properties.filter(
    (p) =>
      p.name.toUpperCase() !== main &&
      p.kind !== 'color' &&
      p.kind !== 'elementRef' &&
      p.kind !== 'enum' &&
      (p.inOut === true || (p.kind === 'other' && isStructuredType(p.type)) || madeOfParts(p.declaredBy)),
  )
}

/** Whether `variable` can be bound to the input `property`: the same structure, or a value the input's type takes. */
export function inputAccepts(property: HmiWidgetProperty, variable: HmiPlcVariable): boolean {
  if (variable.source) return false
  if (property.inOut && readOnlyReason(variable) !== null) return false
  if (property.inOut || variable.struct || isStructuredType(property.type))
    return baseType(property.type) === baseType(variable.type)
  return canBind({ name: property.name, direction: 'input', type: property.type }, variable.type)
}

/** Whether a widget's main binding writes the variable: an output, an input the operator changes, or a momentary output. */
export function writesMain(info: Pick<HmiWidgetInfo, 'main' | 'twoWay' | 'momentary'>): boolean {
  return info.main?.direction === 'output' || info.twoWay !== undefined || info.momentary !== undefined
}

/** Why a binding that writes may not write `variable`, or null when it may: constants and block outputs are read-only. */
export function readOnlyReason(variable: HmiPlcVariable): string | null {
  if (variable.constant) return `${variable.path} is a CONSTANT`
  if (variable.blockOutput) return `${variable.path} is an output of a function block`
  return null
}

/** The variables that can be wired to `main`; read-only ones only when the binding never writes. */
export function bindableVariables(
  main: HmiWidgetBinding,
  variables: readonly HmiPlcVariable[],
  writes: boolean,
): HmiPlcVariable[] {
  return variables.filter((v) => canBind(main, v.type) && !(writes && readOnlyReason(v) !== null))
}

/**
 * Why `variable` cannot be wired to the main binding of `element`, a widget of `info`, or null when it can: a read-only
 * variable on a binding that writes, or a type the binding does not take. An unknown variable is left to the build.
 */
export function bindRefusal(
  element: string,
  info: Pick<HmiWidgetInfo, 'main' | 'twoWay' | 'momentary'>,
  path: string,
  variable: HmiPlcVariable | undefined,
): string | null {
  const main = info.main
  if (!main) return `${element} has no input a variable can show`
  if (!variable) return null
  const readOnly = writesMain(info) ? readOnlyReason(variable) : null
  if (readOnly !== null) return `${readOnly}; ${element} would write it`
  if (!canBind(main, variable.type)) return `${element}.${main.name} takes ${main.type}; ${path} is ${variable.type}`
  return null
}

/** A variable wired to a momentary output, and the value it takes while the output is on. */
export interface HmiMomentaryBinding {
  variable: string
  whilePressed: boolean
}

type Momentary = NonNullable<HmiWidgetInfo['momentary']>

/** A global, `List.Member` or `Instance.Program.Var`: identifiers joined by dots, with integer subscripts. */
const VARIABLE = '[A-Za-z_]\\w*(?:\\s*\\.\\s*[A-Za-z_]\\w*|\\s*\\[\\s*-?\\d+(?:\\s*,\\s*-?\\d+)*\\s*\\])*'

/** The binding an element's `Changed` code is, or null when the code is anything else. */
export function momentaryOf(code: string, element: string, momentary: Momentary): HmiMomentaryBinding | null {
  const pattern = new RegExp(`^(${VARIABLE})\\s*:=\\s*(NOT\\s+)?([A-Za-z_]\\w*)\\s*\\.\\s*([A-Za-z_]\\w*)\\s*;?$`, 'i')
  const m = pattern.exec(code.trim())
  if (!m) return null
  if (m[3].toUpperCase() !== element.toUpperCase() || m[4].toUpperCase() !== momentary.value.toUpperCase()) return null
  return { variable: m[1].replace(/\s+/g, ''), whilePressed: m[2] === undefined }
}

/** The statement run on the frames the output flips. */
export function momentaryCode(element: string, momentary: Momentary, binding: HmiMomentaryBinding): string {
  return `${binding.variable} := ${binding.whilePressed ? '' : 'NOT '}${element}.${momentary.value};`
}
