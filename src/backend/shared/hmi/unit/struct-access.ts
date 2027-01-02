/**
 * Structures and in-outs in screens and widget blocks, as source rewrites made before STruC++ compiles them.
 *
 * A PLC variable is reached one elementary value at a time, so an assignment of a whole structure, array or block
 * to or from a PLC variable is written out as one assignment per value below it: every value, or the build refuses
 * the statement. A widget's VAR_IN_OUT is compiled
 * as an input marked `hmi_inout`; a screen that binds a PLC variable to it reads the variable every frame and writes
 * back only the values the widget changed.
 */
import type { ASTNode, Statement, VariableExpression } from 'strucpp'

import type { HmiPlcCut, HmiPlcVariable } from '../../../../middleware/shared/ports/hmi-preview-types'
import { HMI_ARRAY_ELEMENTS_MAX, HMI_NESTING_MAX } from '../../../../middleware/shared/utils/hmi/plc-variables'
import { maskStComments } from '../../../../middleware/shared/utils/hmi/references'
import { SourceText } from '../../../../middleware/shared/utils/hmi/st-source-text'
import { loadStrucpp } from '../../library/strucpp-runtime'
import type { HmiWidgetCatalog } from '../lib/widget-catalog'

/** The pragma that marks an input compiled from a VAR_IN_OUT. */
export const HMI_INOUT_ATTRIBUTE = 'hmi_inout'
/** Most elementary values one whole assignment or one in-out binding may take. */
export const HMI_TRANSFER_VALUES_MAX = 1024
/** Name of the file the project's data types compile from, in the project's widget library. */
export const HMI_TYPES_FILE = 'hmi_types'

const CONFIG_PREFIXES = ['CONFIG0.RES0.', 'CONFIG0.']
const TYPE_BLOCK = /^[ \t]*TYPE\b[\s\S]*?^[ \t]*END_TYPE\b[^\n]*\n?/gim
const BOUND_FLAG = 'HMI__Bound'

type AssignmentNode = Extract<Statement, { kind: 'AssignmentStatement' }>
const isAssignment = (node: ASTNode): node is AssignmentNode => node.kind === 'AssignmentStatement'
const isVariable = (node: ASTNode): node is VariableExpression => node.kind === 'VariableExpression'

/** A PLC path as the variable list names it, upper case, without spaces, configuration and resource. */
function pathKey(path: string): string {
  const upper = path.replace(/\s+/g, '').toUpperCase()
  const prefix = CONFIG_PREFIXES.find((p) => upper.startsWith(p))
  return prefix ? upper.slice(prefix.length) : upper
}

/** The TYPE blocks of the PLC declarations and what is left without them. */
export function splitPlcTypes(declarations: string): { types: string; rest: string } {
  const masked = maskStComments(declarations)
  const types: string[] = []
  let rest = ''
  let at = 0
  for (const match of masked.matchAll(TYPE_BLOCK)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    types.push(declarations.slice(start, end))
    rest += declarations.slice(at, start)
    at = end
  }
  return { types: types.join('\n'), rest: rest + declarations.slice(at) }
}

/**
 * `types`, a text of TYPE blocks, without the type declarations that hold one of `lines` (1-based): what stays, what
 * was taken out, each in a TYPE block of its own, and their names. A line of a block outside its declarations takes
 * the whole block out.
 */
export function dropTypeBlocks(
  types: string,
  lines: readonly number[],
): { kept: string; dropped: string; names: string[] } {
  const masked = maskStComments(types)
  const lineAt = (offset: number): number => types.slice(0, offset).split('\n').length
  const text = new SourceText(types)
  const declared = (loadStrucpp().parse(types).ast?.types ?? []).map((type) => ({
    start: text.start(type.sourceSpan),
    end: text.end(type.sourceSpan),
    first: type.sourceSpan.startLine,
    last: type.sourceSpan.endLine,
  }))
  const nameOf = (declaration: string): string => /^\s*([A-Za-z_]\w*)/.exec(declaration)?.[1] ?? '?'
  let kept = ''
  let dropped = ''
  let at = 0
  const names: string[] = []
  for (const match of masked.matchAll(TYPE_BLOCK)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    const first = lineAt(start)
    const last = lineAt(Math.max(start, end - 1))
    kept += types.slice(at, start)
    at = end
    const hit = lines.filter((line) => line >= first && line <= last)
    if (hit.length === 0) {
      kept += types.slice(start, end)
      continue
    }
    const inside = declared.filter((d) => d.start >= start && d.end <= end)
    const failing = inside.filter((d) => hit.some((line) => line >= d.first && line <= d.last))
    const stray = hit.some((line) => !inside.some((d) => line >= d.first && line <= d.last))
    if (stray || failing.length === inside.length) {
      dropped += types.slice(start, end)
      names.push(...(inside.length > 0 ? inside.map((d) => nameOf(types.slice(d.start, d.end))) : ['?']))
      continue
    }
    let from = start
    for (const d of failing) {
      kept += types.slice(from, d.start)
      from = d.end
      dropped += `TYPE\n  ${types.slice(d.start, d.end)}\nEND_TYPE\n`
      names.push(nameOf(types.slice(d.start, d.end)))
    }
    kept += types.slice(from, end)
  }
  return { kept: kept + types.slice(at), dropped, names }
}

/** `source` with every VAR_IN_OUT block written as inputs marked `hmi_inout`, on the same lines. */
export function inOutAsInputs(source: string): string {
  const parsed = loadStrucpp().parse(source)
  const blocks = (parsed.ast?.functionBlocks ?? []).flatMap((fb) =>
    fb.varBlocks.filter((b) => b.blockType === 'VAR_IN_OUT'),
  )
  if (blocks.length === 0) return source
  const text = new SourceText(source)
  const patches = blocks.flatMap((block) => {
    const start = text.start(block.sourceSpan)
    const keyword = /^VAR_IN_OUT/i.exec(source.slice(start))
    if (!keyword) return []
    return [
      { start, end: start + keyword[0].length, text: 'VAR_INPUT' },
      ...block.declarations.map((d) => {
        const at = text.start(d.sourceSpan)
        return { start: at, end: at, text: `{attribute '${HMI_INOUT_ATTRIBUTE}'} ` }
      }),
    ]
  })
  return applyPatches(source, patches)
}

interface Patch {
  start: number
  end: number
  text: string
}

function applyPatches(source: string, patches: readonly Patch[]): string {
  let out = source
  for (const p of [...patches].sort((a, b) => b.start - a.start))
    out = out.slice(0, p.start) + p.text + out.slice(p.end)
  return out
}

interface Leaf {
  /** What follows the structure's path: `.Field`, `[3].Field`; empty for the variable itself. */
  suffix: string
  variable: HmiPlcVariable
}

/** The elementary values below every path prefix of the variable list, and the elementary variables themselves. */
function leafIndex(variables: readonly HmiPlcVariable[]): {
  below: Map<string, Leaf[]>
  exact: Map<string, HmiPlcVariable>
} {
  const below = new Map<string, Leaf[]>()
  const exact = new Map<string, HmiPlcVariable>()
  for (const variable of variables) {
    if (variable.source || variable.struct) continue
    const path = variable.path.replace(/\s+/g, '')
    exact.set(pathKey(path), variable)
    for (const match of path.matchAll(/[.[]/g)) {
      const at = match.index ?? 0
      const key = pathKey(path.slice(0, at))
      const leaves = below.get(key) ?? []
      leaves.push({ suffix: path.slice(at), variable })
      below.set(key, leaves)
    }
  }
  return { below, exact }
}

/** What follows the first `length` characters of `path`'s key, as `path` writes it. */
function suffixAfter(path: string, length: number): string {
  const clean = path.replace(/\s+/g, '')
  return clean.slice(clean.length - pathKey(clean).length + length)
}

/** Every index of an array with these bounds, in row-major order, the first `max` of them. */
function indexesOf(ranges: ReadonlyArray<readonly [number, number]>, max: number): number[][] {
  let indexes: number[][] = [[]]
  for (const [low, high] of ranges) {
    const next: number[][] = []
    for (const prefix of indexes) for (let i = low; i <= high && next.length < max; i++) next.push([...prefix, i])
    indexes = next
  }
  return indexes
}

/**
 * The values a whole copy of the path with key `key` takes: the listed ones, with the elements a cut array leaves
 * out written after the first one's shape. A message instead when a part has no listing or the values are too many.
 */
function wholeLeaves(key: string, listed: readonly Leaf[], cuts: readonly HmiPlcCut[]): Leaf[] | string {
  const inside = cuts
    .map((cut) => ({ cut, cutKey: pathKey(cut.path) }))
    .filter(({ cutKey }) => cutKey === key || cutKey.startsWith(`${key}.`) || cutKey.startsWith(`${key}[`))
    .sort((a, b) => b.cutKey.length - a.cutKey.length)
  const leaves = [...listed]
  for (const { cut } of inside) {
    if (!cut.ranges)
      return `the HMI cannot reach all of ${cut.path} (an enumeration, an array whose bounds are not literals, or nesting past ${HMI_NESTING_MAX} levels)`
    const at = suffixAfter(cut.path, key.length)
    const count = cut.ranges.reduce((n, [low, high]) => n * (high - low + 1), 1)
    const indexes = indexesOf(cut.ranges, Math.min(count, HMI_TRANSFER_VALUES_MAX + 1))
    const head = `${at}[${indexes[0].join(',')}]`.toUpperCase()
    const shape = leaves.filter((leaf) => leaf.suffix.toUpperCase().startsWith(head))
    if (leaves.length + (count - HMI_ARRAY_ELEMENTS_MAX) * shape.length > HMI_TRANSFER_VALUES_MAX)
      return `it holds more than ${HMI_TRANSFER_VALUES_MAX} values`
    for (const index of indexes.slice(HMI_ARRAY_ELEMENTS_MAX))
      for (const leaf of shape)
        leaves.push({ suffix: `${at}[${index.join(',')}]${leaf.suffix.slice(head.length)}`, variable: leaf.variable })
  }
  return leaves.length > HMI_TRANSFER_VALUES_MAX ? `it holds more than ${HMI_TRANSFER_VALUES_MAX} values` : leaves
}

/**
 * `key` with every index past the listed elements of a cut array replaced by the array's first one: the listed path
 * of the same shape. Itself when no cut array holds it, or an index is outside the array's bounds.
 */
function listedKey(key: string, cuts: readonly HmiPlcCut[]): string {
  let out = key
  for (const cut of [...cuts].sort((a, b) => a.path.length - b.path.length)) {
    const cutKey = pathKey(cut.path)
    if (!cut.ranges || !out.startsWith(`${cutKey}[`)) continue
    const index = /^\[(-?\d+(?:,-?\d+)*)\]/.exec(out.slice(cutKey.length))
    const tuple = index?.[1].split(',').map(Number) ?? []
    if (!index || tuple.length !== cut.ranges.length) continue
    if (!cut.ranges.every(([low, high], i) => tuple[i] >= low && tuple[i] <= high)) continue
    out = `${cutKey}[${cut.ranges.map(([low]) => low).join(',')}]${out.slice(cutKey.length + index[0].length)}`
  }
  return out
}

/** Takes the reason a statement cannot be compiled as written. */
export type HmiAccessReport = (message: string) => void

const writable = (v: HmiPlcVariable): boolean => !v.constant && !v.blockOutput

/** The type a shadow of `variable` is declared with. */
const shadowType = (v: HmiPlcVariable): string => (/^W?STRING$/i.test(v.type.trim()) ? `${v.type.trim()}(254)` : v.type)

/**
 * `source`, a screen's block, with whole-structure assignments to and from PLC variables written per value, and PLC
 * variables bound to in-outs of its elements read every frame and written when the element changed them.
 */
export function expandStructAccess(
  source: string,
  variables: readonly HmiPlcVariable[],
  catalog: HmiWidgetCatalog,
  cuts: readonly HmiPlcCut[] = [],
  report: HmiAccessReport = () => undefined,
): string {
  const isInOut = (type: string, property: string): boolean =>
    catalog.widgets.get(type.toUpperCase())?.properties.some((p) => p.inOut && p.name.toUpperCase() === property) ??
    false
  return rewriteAccess(source, variables, isInOut, false, cuts, report)
}

/** The names of the in-outs the widget block `source` declares itself, upper case. */
export function inOutNames(source: string): Set<string> {
  const fb = loadStrucpp().parse(source).ast?.functionBlocks[0]
  const blocks = fb?.varBlocks.filter((block) => block.blockType === 'VAR_IN_OUT') ?? []
  return new Set(blocks.flatMap((block) => block.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase()))))
}

/**
 * The in-outs of the widget block `source`, as written, each with the elementary values below it; `cuts` takes those
 * whose values cannot all be told.
 */
export function ownInOutVariables(source: string, structs: HmiStructFields, cuts: HmiPlcCut[] = []): HmiPlcVariable[] {
  const fb = loadStrucpp().parse(source).ast?.functionBlocks[0]
  if (!fb) return []
  return fb.varBlocks
    .filter((block) => block.blockType === 'VAR_IN_OUT')
    .flatMap((block) => block.declarations)
    .flatMap((d) => d.names.flatMap((name) => leavesOf(name, d.type, structs, 0, cuts)))
}

/** The fields of the structures the TYPE blocks `types` declare, by type name in upper case. */
export function structFieldsOf(types: string): Map<string, StructField[]> {
  const fields = new Map<string, StructField[]>()
  if (types.trim() === '') return fields
  for (const type of loadStrucpp().parse(types).ast?.types ?? []) {
    if (type.definition.kind !== 'StructDefinition') continue
    fields.set(
      type.name.toUpperCase(),
      type.definition.fields.flatMap((f) => f.names.map((name) => ({ name, type: f.type }))),
    )
  }
  return fields
}

/** A field of a structure: its name and its declared type. */
export interface StructField {
  name: string
  type: TypeShape
}
/** What a declared type says of itself: its name, and its bounds and element type when an array. */
export interface TypeShape {
  name: string
  arrayDimensions?: ReadonlyArray<{ start: unknown; end: unknown }>
  elementTypeName?: string
}
export type HmiStructFields = ReadonlyMap<string, readonly StructField[]>

/** `path`, of type `type`, as the elementary values below it; itself when the type is no structure and no array. */
function leavesOf(
  path: string,
  type: TypeShape,
  structs: HmiStructFields,
  depth: number,
  cuts: HmiPlcCut[],
): HmiPlcVariable[] {
  if (depth > HMI_NESTING_MAX) {
    cuts.push({ path })
    return []
  }
  if (type.arrayDimensions && type.arrayDimensions.length > 0) {
    const element = { name: type.elementTypeName ?? '' }
    const ranges = type.arrayDimensions.map((d) => [d.start, d.end])
    if (element.name === '' || !ranges.every((r): r is [number, number] => r.every((n) => typeof n === 'number'))) {
      cuts.push({ path })
      return []
    }
    // Listed as the PLC's arrays are: the first elements, and the bounds for a whole copy to take the others.
    if (ranges.reduce((n, [low, high]) => n * (high - low + 1), 1) > HMI_ARRAY_ELEMENTS_MAX) cuts.push({ path, ranges })
    const leaves: HmiPlcVariable[] = []
    for (const index of indexesOf(ranges, HMI_ARRAY_ELEMENTS_MAX)) {
      leaves.push(...leavesOf(`${path}[${index.join(',')}]`, element, structs, depth + 1, cuts))
      // An element with no value: the others have none either, and one report covers the array.
      if (leaves.length === 0) {
        cuts.push({ path })
        return []
      }
    }
    return leaves
  }
  const fields = structs.get(type.name.toUpperCase())
  if (!fields) return [{ path, type: type.name }]
  return fields.flatMap((f) => leavesOf(`${path}.${f.name}`, f.type, structs, depth + 1, cuts))
}

/**
 * `source`, a widget block made of parts, with its own in-outs (`own`, from `ownInOutVariables`) bound to the in-outs
 * of its parts: read every frame and written back when the part changed them. `isInOut` tells an in-out of a type.
 */
export function bindOwnInOuts(
  source: string,
  own: readonly HmiPlcVariable[],
  isInOut: (type: string, property: string) => boolean,
  cuts: readonly HmiPlcCut[] = [],
  report: HmiAccessReport = () => undefined,
): string {
  return own.length === 0 && cuts.length === 0 ? source : rewriteAccess(source, own, isInOut, true, cuts, report)
}

function rewriteAccess(
  source: string,
  variables: readonly HmiPlcVariable[],
  isInOut: (type: string, property: string) => boolean,
  own: boolean,
  cuts: readonly HmiPlcCut[],
  report: HmiAccessReport,
): string {
  const strucpp = loadStrucpp()
  const fb = strucpp.parse(source).ast?.functionBlocks[0]
  if (!fb) return source
  const text = new SourceText(source)
  const { below, exact } = leafIndex(variables)
  const elementTypes = new Map<string, string>()
  for (const block of fb.varBlocks)
    for (const d of block.declarations) for (const n of d.names) elementTypes.set(n.toUpperCase(), d.type.name)
  const inOutOf = (target: string): boolean => {
    const parts = target.replace(/\s+/g, '').split('.')
    if (parts.length !== 2) return false
    return isInOut(elementTypes.get(parts[0].toUpperCase()) ?? '', parts[1].toUpperCase())
  }
  // A name the block declares is the block's own variable, whatever the PLC names: its key matches no PLC path.
  const plcKey = (path: string): string =>
    !own && elementTypes.has(path.replace(/\s+/g, '').split(/[.[]/)[0].toUpperCase()) ? '' : pathKey(path)
  const wholes = new Map<string, Leaf[] | undefined>()
  /** The values a whole copy of `path` takes; none when it is one value, no known path, or refused with a report. */
  const wholeOf = (key: string, path: string): Leaf[] | undefined => {
    if (key === '') return undefined
    if (wholes.has(key)) return wholes.get(key)
    const listed = listedKey(key, cuts)
    const leaves = wholeLeaves(listed, below.get(listed) ?? [], cuts)
    if (typeof leaves === 'string') report(`${path.replace(/\s+/g, '')} cannot be copied whole: ${leaves}`)
    const whole = typeof leaves === 'string' || leaves.length === 0 ? undefined : leaves
    wholes.set(key, whole)
    return whole
  }
  // What runs every frame: the block's code, and in a widget block the statements of a Run it writes itself.
  const frames: ASTNode[][] = [
    fb.body,
    ...(own ? fb.methods.filter((m) => m.name.toUpperCase() === 'RUN') : []).map((m) => m.body),
  ]
  const topLevel = new Set<ASTNode>(frames.flat())
  const bound = new Set<ASTNode>()
  const patches: Patch[] = []
  const shadows: string[] = []
  let bindings = 0
  const visit = (node: ASTNode): void => {
    if (!isAssignment(node) || !isVariable(node.target) || !isVariable(node.value)) return
    const target = text.slice(node.target.sourceSpan)
    const value = text.slice(node.value.sourceSpan)
    const targetKey = plcKey(target)
    const valueKey = plcKey(value)
    const start = text.start(node.sourceSpan)
    let end = text.end(node.sourceSpan)
    const rest = /^\s*;/.exec(source.slice(end))
    if (rest) end += rest[0].length
    const lines = '\n'.repeat(source.slice(start, end).split('\n').length - 1)
    const whole = exact.get(listedKey(valueKey, cuts))
    const read = wholeOf(valueKey, value)
    const leaves: Leaf[] | undefined = read ?? (whole ? [{ suffix: '', variable: whole }] : undefined)
    if (leaves && topLevel.has(node) && inOutOf(target)) {
      const id = bindings++
      bound.add(node)
      const statements = leaves.map((leaf, i) => {
        const t = `${target}${leaf.suffix}`
        const v = `${value}${leaf.suffix}`
        if (!writable(leaf.variable)) return `${t} := ${v};`
        const shadow = `HMI__io${id}_${i}`
        shadows.push(`${shadow} : ${shadowType(leaf.variable)};`)
        return `IF ${BOUND_FLAG} AND (${t} <> ${shadow}) THEN ${v} := ${t}; ELSE ${t} := ${v}; END_IF; ${shadow} := ${t};`
      })
      patches.push({ start, end, text: `${statements.join(' ')}${lines}` })
      return
    }
    const written = wholeOf(targetKey, target)
    if (!read && !written) return
    const statements = (written ?? read ?? [])
      .filter((leaf) => !written || writable(leaf.variable))
      .map((leaf) => `${target}${leaf.suffix} := ${value}${leaf.suffix};`)
    patches.push({ start, end, text: `${statements.join(' ')}${lines}` })
  }
  for (const root of [...fb.body, ...fb.methods]) {
    strucpp.walkAST(root, (node) => {
      visit(node)
    })
  }
  if (patches.length === 0) return source
  if (bindings > 0) {
    const lastVar = fb.varBlocks[fb.varBlocks.length - 1]
    if (!lastVar) return source
    const declareAt = text.end(lastVar.sourceSpan)
    patches.push({ start: declareAt, end: declareAt, text: ` VAR ${BOUND_FLAG} : BOOL; ${shadows.join(' ')} END_VAR` })
    // The flag is set after the last statement of each code that holds a binding.
    for (const frame of frames) {
      const lastStatement = frame[frame.length - 1]
      if (!lastStatement || !frame.some((statement) => bound.has(statement))) continue
      let flagAt = text.end(lastStatement.sourceSpan)
      const semicolon = /^\s*;/.exec(source.slice(flagAt))
      if (semicolon) flagAt += semicolon[0].length
      const lastPatch = patches.find((p) => p.start <= flagAt && p.end >= flagAt && p.start !== p.end)
      if (lastPatch) lastPatch.text += ` ${BOUND_FLAG} := TRUE;`
      else patches.push({ start: flagAt, end: flagAt, text: ` ${BOUND_FLAG} := TRUE;` })
    }
  }
  return applyPatches(source, patches)
}
