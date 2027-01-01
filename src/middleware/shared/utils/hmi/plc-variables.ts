/**
 * The PLC variables screens may use, named as screens write them: `<Instance>.<Program>.<Name>`, configuration
 * globals by name and `<List>.<Name>`, then the inputs and outputs of function block instances, struct fields and
 * the elements of one-dimensional arrays below them (`T1.Q`, `P.X`, `Arr[3]`); elementary types only, constants
 * marked read-only.
 */
import type { HmiLibraryArchive, HmiPlcCut, HmiPlcVariable } from '../../ports/hmi-preview-types'
import type { PLCDataType, PLCPou, PLCProjectData, PLCVariable, PLCVariableType } from '../../ports/types'
import { type HmiPlcSource, hmiPlcSourceOf } from './data-sources'

const HIDDEN_CLASSES = new Set(['temp', 'external'])
/** Elements listed per array; larger arrays list their first ones only. */
export const HMI_ARRAY_ELEMENTS_MAX = 32
/** How deep function blocks and structs are followed. */
export const HMI_NESTING_MAX = 6
/** Elementary types, as library manifests spell them. */
const ELEMENTARY = new Set([
  'BOOL',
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
  'TIME',
  'LTIME',
  'DATE',
  'TOD',
  'TIME_OF_DAY',
  'DT',
  'DATE_AND_TIME',
  'STRING',
  'WSTRING',
])

const isElementary = (type: string): boolean => {
  const t = type.trim().toUpperCase()
  return ELEMENTARY.has(t) || /^W?STRING\s*[([]\s*\d+\s*[)\]]$/.test(t)
}

/** The elementary type a variable type names, upper case: a base type or a sized string such as `STRING(20)`. */
function elementaryOf(type: PLCVariableType): string | null {
  if (type.definition === 'base-type') return type.value.toUpperCase()
  if (type.definition !== 'array' && isElementary(type.value)) return type.value.trim().toUpperCase()
  return null
}

/** A function block's pins a screen may read: its inputs and outputs, by name and type. */
export interface HmiBlockPins {
  inputs: ReadonlyArray<{ name: string; type: string }>
  outputs: ReadonlyArray<{ name: string; type: string }>
  /** Set for a library structure instead of a block: its name as written and its fields. */
  struct?: { name: string; fields: readonly HmiStructPin[] }
}

/** A field of a library structure; an array field also has its bounds and the type of its elements. */
export interface HmiStructPin {
  name: string
  type: string
  array?: { dimensions: Array<{ dimension: string }>; element: string }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** The bounds and element type a manifest gives an array field; none for a field that is no array. */
function arrayOf(item: Record<string, unknown>): HmiStructPin['array'] {
  const dims: unknown = item.arrayDimensions
  if (!Array.isArray(dims) || dims.length === 0 || typeof item.elementTypeName !== 'string') return undefined
  const entries: unknown[] = dims
  // A bound that is no number is kept as written, so the array is told as one without literal bounds.
  const dimensions = entries.map((d) => ({
    dimension: isRecord(d) ? `${String(d.start)}..${String(d.end)}` : '',
  }))
  return { dimensions, element: item.elementTypeName }
}

function pinsOf(value: unknown): HmiStructPin[] {
  if (!Array.isArray(value)) return []
  const items: unknown[] = value
  return items.flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.type !== 'string') return []
    const array = arrayOf(item)
    const name = typeof item.displayName === 'string' ? item.displayName : item.name
    return [{ name, type: item.type, ...(array ? { array } : {}) }]
  })
}

/** The function blocks of the PLC's libraries with their pins, and their structures, by upper-case name; archives that do not read are skipped. */
export function hmiLibraryBlocks(archives: readonly HmiLibraryArchive[]): Map<string, HmiBlockPins> {
  const loaded: unknown[] = []
  for (const archive of archives) {
    try {
      loaded.push(JSON.parse(archive.archiveJson))
    } catch {
      continue
    }
  }
  return hmiLibraryBlocksOfArchives(loaded)
}

/** The function blocks of loaded `.stlib` archives (objects with a `manifest`) with their pins, and their structures, by upper-case name. */
export function hmiLibraryBlocksOfArchives(archives: readonly unknown[]): Map<string, HmiBlockPins> {
  const blocks = new Map<string, HmiBlockPins>()
  for (const archive of archives) {
    const manifest = isRecord(archive) && isRecord(archive.manifest) ? archive.manifest : undefined
    const fbs: unknown = manifest?.functionBlocks
    if (!Array.isArray(fbs)) continue
    const entries: unknown[] = fbs
    for (const fb of entries) {
      if (!isRecord(fb) || typeof fb.name !== 'string') continue
      blocks.set(fb.name.toUpperCase(), { inputs: pinsOf(fb.inputs), outputs: pinsOf(fb.outputs) })
    }
    const types: unknown = manifest?.types
    const typeEntries: unknown[] = Array.isArray(types) ? types : []
    for (const type of typeEntries) {
      if (!isRecord(type) || typeof type.name !== 'string' || type.kind !== 'struct') continue
      const name = typeof type.displayName === 'string' ? type.displayName : type.name
      blocks.set(type.name.toUpperCase(), { inputs: [], outputs: [], struct: { name, fields: pinsOf(type.fields) } })
    }
  }
  return blocks
}

/** Index bounds of each dimension of an array, or null when any bound is not an integer literal. */
function bounds(dimensions: ReadonlyArray<{ dimension: string }>): Array<[number, number]> | null {
  if (dimensions.length === 0) return null
  const ranges: Array<[number, number]> = []
  for (const { dimension } of dimensions) {
    const m = /^\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*$/.exec(dimension)
    if (!m) return null
    const lo = Number(m[1])
    const hi = Number(m[2])
    if (hi < lo) return null
    ranges.push([lo, hi])
  }
  return ranges
}

/** The index tuples of an array in row-major order, the first `max` of them. */
function indexTuples(ranges: ReadonlyArray<[number, number]>, max: number): number[][] {
  const tuples: number[][] = []
  const walk = (prefix: number[]): void => {
    if (tuples.length >= max) return
    if (prefix.length === ranges.length) {
      tuples.push(prefix)
      return
    }
    const [lo, hi] = ranges[prefix.length]
    for (let i = lo; i <= hi && tuples.length < max; i++) walk([...prefix, i])
  }
  walk([])
  return tuples
}

interface Lookup {
  dataTypes: ReadonlyMap<string, PLCDataType>
  dataTypeList: readonly PLCDataType[]
  blocks: ReadonlyMap<string, PLCPou>
  library: ReadonlyMap<string, HmiBlockPins>
  /** Told each path listed only in part or not at all: with `ranges`, an array listed up to its first elements. */
  cut?: (path: string, ranges?: ReadonlyArray<readonly [number, number]>) => void
}

/** Takes a leaf, or with `source` a whole table, summary or array: its path, type and whether it is a block output or below one. */
type Emit = (path: string, type: string, output: boolean, source?: HmiPlcSource, struct?: true) => void

/** The leaves under a value of a named type: struct fields, block pins or array elements; none for other types. */
function expandNamed(
  path: string,
  name: string,
  at: Lookup,
  emit: Emit,
  seen: readonly string[],
  output = false,
): void {
  const key = name.trim().toUpperCase()
  const dt = at.dataTypes.get(key)
  if (seen.length >= HMI_NESTING_MAX || seen.includes(key)) {
    at.cut?.(path)
    return
  }
  const inner = [...seen, key]
  if (dt?.derivation === 'structure') {
    emit(path, dt.name, output, undefined, true)
    for (const field of dt.variable) expandType(`${path}.${field.name}`, field.type, at, emit, inner, output)
    return
  }
  if (dt?.derivation === 'array') {
    expandArray(path, dt.baseType, dt.dimensions, at, emit, inner, output)
    return
  }
  const pou = at.blocks.get(key)
  if (pou) {
    for (const v of pou.interface?.variables ?? [])
      if (v.class === 'input' || v.class === 'output')
        expandType(`${path}.${v.name}`, v.type, at, emit, inner, output || v.class === 'output')
    return
  }
  const pins = at.library.get(key)
  if (pins?.struct) {
    emit(path, pins.struct.name, output, undefined, true)
    for (const field of pins.struct.fields) {
      if (field.array) {
        const of = field.array.element
        const element = isElementary(of)
          ? { definition: 'base-type' as const, value: of }
          : { definition: 'user-data-type' as const, value: of }
        expandArray(`${path}.${field.name}`, element, field.array.dimensions, at, emit, inner, output)
      } else if (isElementary(field.type)) emit(`${path}.${field.name}`, field.type.toUpperCase(), output)
      else expandNamed(`${path}.${field.name}`, field.type, at, emit, inner, output)
    }
    return
  }
  // An enumeration, or a type nothing here knows: the HMI has no value for it.
  if (!pins) at.cut?.(path)
  else
    for (const [list, isOutput] of [
      [pins.inputs, false],
      [pins.outputs, true],
    ] as const)
      for (const pin of list) {
        const source = hmiPlcSourceOf({ definition: 'user-data-type', value: pin.type }, at.dataTypeList)
        if (source) emit(`${path}.${pin.name}`, pin.type, output || isOutput, source)
        if (isElementary(pin.type)) emit(`${path}.${pin.name}`, pin.type.toUpperCase(), output || isOutput)
        else expandNamed(`${path}.${pin.name}`, pin.type, at, emit, inner, output || isOutput)
      }
}

function expandArray(
  path: string,
  element: PLCVariableType | { definition: 'base-type' | 'user-data-type'; value: string },
  dimensions: ReadonlyArray<{ dimension: string }>,
  at: Lookup,
  emit: Emit,
  seen: readonly string[],
  output = false,
): void {
  const ranges = bounds(dimensions)
  if (!ranges) {
    at.cut?.(path)
    return
  }
  if (ranges.reduce((n, [lo, hi]) => n * (hi - lo + 1), 1) > HMI_ARRAY_ELEMENTS_MAX) at.cut?.(path, ranges)
  let listed = 0
  const count: Emit = (...leaf) => {
    listed++
    emit(...leaf)
  }
  for (const tuple of indexTuples(ranges, HMI_ARRAY_ELEMENTS_MAX)) {
    const item = `${path}[${tuple.join(',')}]`
    if (element.definition === 'base-type') count(item, element.value.toUpperCase(), output)
    else expandNamed(item, element.value, at, count, seen, output)
    // An element with nothing to list: the others have nothing either, and one report covers the array.
    if (listed === 0) {
      at.cut?.(path)
      return
    }
  }
}

function expandType(
  path: string,
  type: PLCVariableType,
  at: Lookup,
  emit: Emit,
  seen: readonly string[],
  output = false,
): void {
  const source = hmiPlcSourceOf(type, at.dataTypeList)
  if (source) emit(path, declaredType(type), output, source)
  const elementary = elementaryOf(type)
  if (elementary !== null) emit(path, elementary, output)
  else if (type.definition === 'array') {
    if (type.data) expandArray(path, type.data.baseType, type.data.dimensions, at, emit, seen, output)
  } else expandNamed(path, type.value, at, emit, seen, output)
}

/** A variable type as declared: `ARRAY[1..20] OF HMI_ALARM_ROW` for arrays, else its name. */
function declaredType(type: PLCVariableType): string {
  if (type.definition !== 'array' || !type.data) return type.value
  return `ARRAY[${type.data.dimensions.map((d) => d.dimension).join(', ')}] OF ${type.data.baseType.value}`
}

/**
 * The variables screens may use. Alarm tables, event logs, alarm summaries and one-dimensional arrays of numbers are also
 * listed whole, marked `source`, for data widgets, wherever the leaves are listed: in programs, lists, structs and blocks. `libraryBlocks` gives the pins of library function blocks (`hmiLibraryBlocks`);
 * without it, instances of library blocks list nothing below them.
 */
export function hmiPlcVariables(
  project: Pick<PLCProjectData, 'pous' | 'configurations'> &
    Partial<Pick<PLCProjectData, 'globalVariableLists' | 'dataTypes'>>,
  libraryBlocks: ReadonlyMap<string, HmiBlockPins> = new Map(),
): HmiPlcVariable[] {
  return hmiPlcListing(project, libraryBlocks).variables
}

/** `hmiPlcVariables`, with the arrays and structures it lists only in part (`cuts`), which a build needs. */
export function hmiPlcListing(
  project: Pick<PLCProjectData, 'pous' | 'configurations'> &
    Partial<Pick<PLCProjectData, 'globalVariableLists' | 'dataTypes'>>,
  libraryBlocks: ReadonlyMap<string, HmiBlockPins> = new Map(),
): { variables: HmiPlcVariable[]; cuts: HmiPlcCut[] } {
  const cuts: HmiPlcCut[] = []
  const at: Lookup = {
    dataTypes: new Map((project.dataTypes ?? []).map((d) => [d.name.toUpperCase(), d])),
    dataTypeList: project.dataTypes ?? [],
    blocks: new Map(project.pous.filter((p) => p.pouType === 'function-block').map((p) => [p.name.toUpperCase(), p])),
    library: libraryBlocks,
    cut: (path, ranges) => cuts.push({ path, ...(ranges ? { ranges } : {}) }),
  }
  const variables: HmiPlcVariable[] = []
  const add = (path: string, v: PLCVariable, global = false) => {
    if (v.class !== undefined && HIDDEN_CLASSES.has(v.class)) return
    const marks = {
      ...(v.flag === 'constant' ? { constant: true as const } : {}),
      ...(global ? { scope: 'global' as const } : {}),
    }
    const elementary = elementaryOf(v.type)
    if (elementary !== null) {
      const initial = v.initialValue?.trim()
      variables.push({
        path,
        type: elementary,
        ...(initial ? { initialValue: initial } : {}),
        ...marks,
      })
      return
    }
    expandType(
      path,
      v.type,
      at,
      (leaf, type, output, source, struct) =>
        variables.push({
          path: leaf,
          type,
          ...marks,
          ...(output ? { blockOutput: true as const } : {}),
          ...(source ? { source } : {}),
          ...(struct ? { struct } : {}),
        }),
      [],
    )
  }
  const { resource } = project.configurations
  for (const instance of resource.instances) {
    const pou = project.pous.find(
      (p) => p.pouType === 'program' && p.name.toUpperCase() === instance.program.toUpperCase(),
    )
    if (!pou) continue
    for (const v of pou.interface?.variables ?? []) add(`${instance.name}.${pou.name}.${v.name}`, v)
  }
  for (const v of resource.globalVariables) add(v.name, v, true)
  for (const list of project.globalVariableLists ?? []) for (const v of list.variables) add(`${list.name}.${v.name}`, v)
  return { variables, cuts }
}

/**
 * The variables below typed names that are not PLC variables (a widget block's inputs and outputs): each name when
 * its type is elementary or no known structure, else the structure whole and what `hmiPlcVariables` lists below it.
 */
export function hmiVariablesBelow(
  roots: ReadonlyArray<{ path: string; type: string }>,
  project: Partial<Pick<PLCProjectData, 'pous' | 'dataTypes'>>,
  libraryBlocks: ReadonlyMap<string, HmiBlockPins> = new Map(),
): HmiPlcVariable[] {
  const at: Lookup = {
    dataTypes: new Map((project.dataTypes ?? []).map((d) => [d.name.toUpperCase(), d])),
    dataTypeList: project.dataTypes ?? [],
    blocks: new Map(
      (project.pous ?? []).filter((p) => p.pouType === 'function-block').map((p) => [p.name.toUpperCase(), p]),
    ),
    library: libraryBlocks,
  }
  const variables: HmiPlcVariable[] = []
  for (const root of roots) {
    if (isElementary(root.type)) {
      variables.push({ path: root.path, type: root.type.trim().toUpperCase() })
      continue
    }
    const before = variables.length
    expandNamed(
      root.path,
      root.type,
      at,
      (path, type, output, source, struct) =>
        variables.push({
          path,
          type,
          ...(output ? { blockOutput: true as const } : {}),
          ...(source ? { source } : {}),
          ...(struct ? { struct } : {}),
        }),
      [],
    )
    // A type that is no structure the lookup knows (an enumeration, an alias, an array) is a plain variable.
    if (variables.length === before) variables.push({ path: root.path, type: root.type.trim() })
  }
  return variables
}

/** A branch or leaf of the designer's variable tree. */
export interface HmiVariableNode {
  /** The path prefix a branch stands for, or the variable's path for a leaf; the globals branch is `#globals`. */
  key: string
  label: string
  children: HmiVariableNode[]
  variable?: HmiPlcVariable
  /** On a branch: the whole of it as a data widget's source. */
  source?: HmiPlcVariable
  /** On a branch: the whole structure it stands for. */
  struct?: HmiPlcVariable
}

/** Key of the branch that holds the configuration globals. */
export const HMI_GLOBALS_NODE = '#globals'

/**
 * The variables as a tree by their paths' parts: instances, programs, Global Variable Lists, block instances, structs
 * and arrays (`[i]` parts); configuration globals, with what is below them, under one Globals branch. First seen,
 * first. A source variable marks the branch of the same path, or is a leaf after the others when there is none.
 */
export function hmiVariableTree(variables: readonly HmiPlcVariable[]): HmiVariableNode[] {
  const roots: HmiVariableNode[] = []
  const globals: HmiVariableNode = { key: HMI_GLOBALS_NODE, label: 'Globals', children: [] }
  const whole = (v: HmiPlcVariable): boolean => v.source !== undefined || v.struct === true
  for (const variable of [...variables.filter((v) => !whole(v)), ...variables.filter(whole)]) {
    const parts = pathParts(variable.path)
    let level = roots
    if (variable.scope === 'global' || parts.length === 1) {
      if (!roots.includes(globals)) roots.push(globals)
      level = globals.children
    }
    for (const part of parts.slice(0, -1)) {
      let node = level.find((n) => n.variable === undefined && n.key.toUpperCase() === part.key.toUpperCase())
      if (!node) {
        node = { key: part.key, label: part.label, children: [] }
        level.push(node)
      }
      level = node.children
    }
    const leaf = parts[parts.length - 1]
    const branch = whole(variable)
      ? level.find((n) => n.variable === undefined && n.key.toUpperCase() === variable.path.toUpperCase())
      : undefined
    if (branch && variable.struct) branch.struct = variable
    else if (branch) branch.source = variable
    else if (variable.struct) continue
    else level.push({ key: variable.path, label: leaf.label, children: [], variable })
  }
  return roots
}

/** A path's parts: names between dots and `[i]` subscripts, each with the path up to it as its key. */
function pathParts(path: string): Array<{ key: string; label: string }> {
  const parts: Array<{ key: string; label: string }> = []
  for (const m of path.matchAll(/\[[^\]]*\]|[^.[\]]+/g)) {
    const end = (m.index ?? 0) + m[0].length
    parts.push({ key: path.slice(0, end), label: m[0] })
  }
  return parts
}

/** The tree with only the variables whose path holds `filter`, ignoring case, and the branches leading to them. */
export function filterHmiVariableTree(nodes: readonly HmiVariableNode[], filter: string): HmiVariableNode[] {
  const wanted = filter.toUpperCase()
  return nodes.flatMap((node) => {
    if (node.variable) return node.variable.path.toUpperCase().includes(wanted) ? [node] : []
    const children = filterHmiVariableTree(node.children, filter)
    return children.length > 0 ? [{ ...node, children }] : []
  })
}
