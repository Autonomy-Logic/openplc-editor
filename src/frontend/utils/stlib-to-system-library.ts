/**
 * Map a strucpp `.stlib` archive into the editor's `SystemLibrary` shape.
 *
 * `.stlib` archives carry IEC 61131-3 library metadata in a compact,
 * compiler-oriented form (manifest + sources + codegen). The editor's
 * library tree, by contrast, expects each library as a flat list of
 * `SystemLibraryPou` entries with input/output/local variables and a
 * single concrete or generic type per pin. This module is the boundary:
 * it walks one manifest and produces one `SystemLibrary` ready for
 * dispatch into the Zustand library slice.
 *
 * Type encoding:
 *   - Concrete IEC types (`INT`, `BOOL`, `REAL`, …) become
 *     `{ definition: 'base-type', value }`.
 *   - Generic markers (`ANY`, `ANY_NUM`, `ANY_INT`, `ANY_REAL`, `ANY_BIT`,
 *     `ANY_STRING`, `ANY_ELEMENTARY`, `ANY_DATE`, `ANY_CHAR`, `ANY_CHARS`,
 *     `ANY_INTEGRAL`, `ANY_SIGNED`, `ANY_UNSIGNED`, `ANY_MAGNITUDE`)
 *     become `{ definition: 'generic-type', value }`. Tooling unifies
 *     identical generic names across params and the return type at
 *     instantiation — see strucpp's library-manifest docstring.
 *   - Anything else falls through as `'derived-type'`. In practice the
 *     bundled libs only mix concrete + generic, but the fallback keeps
 *     user-installed .stlibs (future library manager) working when they
 *     reference local STRUCT/ENUM names.
 *
 * Function shape:
 *   `.stlib` functions carry `parameters[]` + `returnType`. We synthesize
 *   a synthetic `OUT` output variable from `returnType` so consumers
 *   can render functions like ADD with two input pins and one output
 *   pin without special-casing function vs. function-block. The
 *   `variadic` flag flows through as `extensible: true` for the same
 *   reason — block-rendering code already understands extensible.
 *
 * Function-block shape:
 *   inputs/outputs/inouts arrays in `.stlib` map directly. `inout`
 *   parameters become class `'inOut'` (camel-case the editor uses).
 */

import { isValidIecIdentifier } from '@root/middleware/shared/utils/ethercat/softmotion-axis-naming'
import { PLC_PROVIDED_HEADERS, type ProvidedHeader } from '@root/middleware/shared/utils/hmi/widget-libraries'
import {
  isUnusablePou,
  type LibraryPouRequirements,
  libraryPouRequirements,
  plcUnusablePous,
} from '@root/middleware/shared/utils/library/pou-requirements'
import { anyPlcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'

import type { StlibArchiveDTO } from '../../middleware/shared/ports/library-port'
import type {
  SystemLibrary,
  SystemLibraryEnum,
  SystemLibraryEnumMember,
  SystemLibraryPou,
  SystemLibraryStruct,
  SystemLibraryStructField,
  SystemLibraryVariable,
} from '../../middleware/shared/ports/library-types'

const GENERIC_TYPE_NAMES = new Set([
  'ANY',
  'ANY_NUM',
  'ANY_INT',
  'ANY_REAL',
  'ANY_BIT',
  'ANY_STRING',
  'ANY_ELEMENTARY',
  'ANY_DATE',
  'ANY_CHAR',
  'ANY_CHARS',
  'ANY_INTEGRAL',
  'ANY_SIGNED',
  'ANY_UNSIGNED',
  'ANY_MAGNITUDE',
])

const BASE_TYPE_NAMES = new Set([
  'BOOL',
  'BYTE',
  'WORD',
  'DWORD',
  'LWORD',
  '__XWORD',
  'SINT',
  'INT',
  'DINT',
  'LINT',
  'USINT',
  'UINT',
  'UDINT',
  'ULINT',
  'REAL',
  'LREAL',
  'TIME',
  'DATE',
  'TOD',
  'DT',
  'STRING',
  'WSTRING',
])

function typeRef(typeName: string): SystemLibraryVariable['type'] {
  if (GENERIC_TYPE_NAMES.has(typeName)) {
    return { definition: 'generic-type', value: typeName }
  }
  if (BASE_TYPE_NAMES.has(typeName)) {
    return { definition: 'base-type', value: typeName }
  }
  return { definition: 'derived-type', value: typeName }
}

type StructElementType = { definition: 'base-type' | 'user-data-type'; value: string }

/** A struct field or array element type: an IEC base type, else a user data type. */
function structElementType(typeName: string): StructElementType {
  return BASE_TYPE_NAMES.has(typeName.toUpperCase())
    ? { definition: 'base-type', value: typeName }
    : { definition: 'user-data-type', value: typeName }
}

/** The `start..end` text of each manifest array dimension, or null when any bound is not an integer. */
function arrayDimensionRanges(dimensions: unknown): string[] | null {
  if (!Array.isArray(dimensions) || dimensions.length === 0) return null
  const entries: readonly unknown[] = dimensions
  const ranges: string[] = []
  for (const dimension of entries) {
    if (typeof dimension !== 'object' || dimension === null) return null
    const start: unknown = 'start' in dimension ? dimension.start : undefined
    const end: unknown = 'end' in dimension ? dimension.end : undefined
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null
    ranges.push(`${String(start)}..${String(end)}`)
  }
  return ranges
}

/** True when a manifest field holds a pointer or a reference, itself or as its array elements. */
function isReferenceField(field: object): boolean {
  const kind: unknown = 'referenceKind' in field ? field.referenceKind : undefined
  const chain: unknown = 'referenceChain' in field ? field.referenceChain : undefined
  const elementChain: unknown = 'elementReferenceChain' in field ? field.elementReferenceChain : undefined
  return (
    kind !== undefined ||
    (Array.isArray(chain) && chain.length > 0) ||
    (Array.isArray(elementChain) && elementChain.length > 0)
  )
}

/**
 * A manifest struct field as a `SystemLibraryStructField`, or null when it is not an object, holds a pointer or a
 * reference, its name is not an IEC identifier, its type is not a non-empty string, or its array shape is incomplete.
 */
function structField(field: unknown): SystemLibraryStructField | null {
  if (typeof field !== 'object' || field === null || isReferenceField(field)) return null
  const name: unknown = 'name' in field ? field.name : undefined
  const type: unknown = 'type' in field ? field.type : undefined
  if (typeof name !== 'string' || !isValidIecIdentifier(name)) return null
  if (typeof type !== 'string' || type === '') return null
  const dimensions: unknown = 'arrayDimensions' in field ? field.arrayDimensions : undefined
  if (dimensions === undefined) return { name, type: structElementType(type) }

  const elementTypeName: unknown = 'elementTypeName' in field ? field.elementTypeName : undefined
  const ranges = arrayDimensionRanges(dimensions)
  if (typeof elementTypeName !== 'string' || elementTypeName === '' || ranges === null) return null
  return {
    name,
    type: {
      definition: 'array',
      value: `ARRAY[${ranges.join(', ')}] OF ${elementTypeName}`,
      data: {
        baseType: structElementType(elementTypeName),
        dimensions: ranges.map((dimension) => ({ dimension })),
      },
    },
  }
}

/** `value` when it is an array, else an empty list: a manifest container read from disk may hold anything. */
function arrayOrEmpty(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/** The manifest's STRUCT types, each with only the fields `structField` accepts. */
function libraryStructs(types: StlibArchiveDTO['manifest']['types']): SystemLibraryStruct[] {
  return types
    .filter((type) => type.kind === 'struct')
    .map((type) => ({
      name: type.name,
      fields: arrayOrEmpty(type.fields)
        .map(structField)
        .filter((field): field is SystemLibraryStructField => field !== null),
    }))
}

/** The digits pattern and the `BigInt` prefix of each IEC integer literal base, keyed by the base as written. */
const IEC_INTEGER_BASES = new Map<string, { digits: RegExp; prefix: string }>([
  ['2', { digits: /^[01](?:_?[01])*$/, prefix: '0b' }],
  ['8', { digits: /^[0-7](?:_?[0-7])*$/, prefix: '0o' }],
  ['10', { digits: /^[0-9](?:_?[0-9])*$/, prefix: '' }],
  ['16', { digits: /^[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/, prefix: '0x' }],
])

/**
 * An IEC integer literal (optional sign, decimal or `2#`, `8#`, `16#` digits, single underscores between digits) as a
 * safe integer, or null when the text is not one.
 */
function iecIntegerValue(text: string): number | null {
  const match = /^([+-]?)(?:(2|8|16)#)?(.+)$/.exec(text)
  if (match === null) return null
  const [, sign, radix = '10', digits] = match
  const base = IEC_INTEGER_BASES.get(radix)
  if (base === undefined || !base.digits.test(digits)) return null
  const magnitude = BigInt(`${base.prefix}${digits.replace(/_/g, '')}`)
  const value = sign === '-' ? -magnitude : magnitude
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) return null
  return Number(value)
}

/**
 * A manifest enumeration's members, each valued as declared or as the previous value plus one (0 first); empty when an
 * entry or a value cannot be read. Members not named by an IEC identifier are dropped after valuing.
 */
function enumMembers(members: readonly unknown[]): SystemLibraryEnumMember[] {
  const valued: Array<{ name: unknown; value: number }> = []
  let previous = -1
  for (const member of members) {
    if (typeof member !== 'object' || member === null) return []
    const declared: unknown = 'value' in member ? member.value : undefined
    let value = previous + 1
    if (declared !== undefined) {
      const read = typeof declared === 'string' ? iecIntegerValue(declared) : null
      if (read === null) return []
      value = read
    }
    if (!Number.isSafeInteger(value)) return []
    valued.push({ name: 'name' in member ? member.name : undefined, value })
    previous = value
  }
  return valued.filter(
    (member): member is SystemLibraryEnumMember => typeof member.name === 'string' && isValidIecIdentifier(member.name),
  )
}

/** The manifest's enumerated types, each with the members `enumMembers` gives. */
function libraryEnums(types: StlibArchiveDTO['manifest']['types']): SystemLibraryEnum[] {
  return types
    .filter((type) => type.kind === 'enum')
    .map((type) => ({ name: type.name, members: enumMembers(arrayOrEmpty(type.members)) }))
}

function classFromDirection(d: 'input' | 'output' | 'inout'): SystemLibraryVariable['class'] {
  if (d === 'inout') return 'inOut'
  return d
}

export function stlibToSystemLibrary(archive: StlibArchiveDTO): SystemLibrary {
  const m = archive.manifest
  const pous: SystemLibraryPou[] = []

  for (const fn of m.functions) {
    const variables: SystemLibraryVariable[] = [
      ...fn.parameters.map((p) => ({
        name: p.name,
        class: classFromDirection(p.direction),
        type: typeRef(p.type),
      })),
      // Functions return a single value; surface it as a synthetic OUT
      // pin so block-rendering treats functions and FBs uniformly.
      { name: 'OUT', class: 'output' as const, type: typeRef(fn.returnType) },
    ]
    pous.push({
      name: fn.name,
      type: 'function',
      language: 'st',
      variables,
      body: '',
      documentation: fn.documentation ?? '',
      extensible: fn.variadic !== undefined,
      category: fn.category,
    })
  }

  // Native blocks carry their authored file in `archive.sources`, located via
  // the manifest entry's `sourceFile`.
  const sourceByFile = new Map((archive.sources ?? []).map((src) => [src.fileName, src.source]))

  for (const fb of m.functionBlocks) {
    const variables: SystemLibraryVariable[] = [
      ...fb.inputs.map((v) => ({
        name: v.name,
        class: 'input' as const,
        type: typeRef(v.type),
      })),
      ...fb.outputs.map((v) => ({
        name: v.name,
        class: 'output' as const,
        type: typeRef(v.type),
      })),
      ...fb.inouts.map((v) => ({
        name: v.name,
        class: 'inOut' as const,
        type: typeRef(v.type),
      })),
    ]
    // A native (C/C++, Python) block is surfaced under its own name, exactly
    // like every other library block. It briefly carried a `<library>__<name>`
    // prefix to keep two libraries' same-named blocks apart, but nothing else
    // in the system speaks that name: `resolveFunctionBlockPins` looks blocks
    // up by the manifest name, so a prefixed entry resolved to no pins and the
    // graphical editors could not build an instance for it. Name collisions
    // are settled the way they are everywhere else — the project's own POU
    // wins — rather than by giving native blocks a private namespace.
    const nativeLanguage = fb.implementation
    pous.push({
      name: fb.name,
      type: 'function-block',
      language: nativeLanguage ?? 'st',
      variables,
      body: nativeLanguage ? (sourceByFile.get(fb.sourceFile ?? '') ?? '') : '',
      documentation: fb.documentation ?? '',
      category: fb.category,
    })
  }

  const result: SystemLibrary = {
    name: m.name,
    author: '',
    version: m.version,
    stPath: '',
    cPath: '',
    pous,
  }
  if (m.displayName) result.displayName = m.displayName
  const structs = libraryStructs(m.types)
  if (structs.length > 0) result.structs = structs
  const enums = libraryEnums(m.types)
  if (enums.length > 0) result.enums = enums
  return result
}

/**
 * `archives` as library-tree entries without the POUs no PLC build can use, even with every installed library and
 * every header some target provides: a POU that needs the HMI core (a widget, say) is left out, and a library may be
 * left with none. `requirements` are the archives' `libraryPouRequirements`.
 */
export function stlibsToSystemLibraries(
  archives: StlibArchiveDTO[],
  requirements: readonly LibraryPouRequirements[] = libraryPouRequirements(archives),
): SystemLibrary[] {
  const unusable = plcUnusablePous(
    requirements,
    requirements.map((library) => library.name),
    anyPlcProvidedHeaders(),
  )
  return archives.map((archive) => {
    const library = stlibToSystemLibrary(archive)
    const pous = library.pous.filter((pou) => !isUnusablePou(unusable, library.name, pou.name))
    return pous.length === library.pous.length ? library : { ...library, pous }
  })
}

/**
 * The system libraries a project uses (`libraryNames`, from `projectLibraryNames`) as its PLC library tree shows them:
 * without the POUs a PLC build of the project cannot use, such as a POU of a library the project does not list.
 */
/** The libraries among `system` named in `libraryNames` (the project's libraries), in `system` order. */
export function projectSystemLibraries(
  system: readonly SystemLibrary[],
  libraryNames: readonly string[],
): SystemLibrary[] {
  const names = new Set(libraryNames)
  return system.filter((library) => names.has(library.name))
}

export function projectPlcLibraries(
  system: readonly SystemLibrary[],
  requirements: readonly LibraryPouRequirements[],
  libraryNames: readonly string[],
  providedHeaders: readonly ProvidedHeader[] = PLC_PROVIDED_HEADERS,
): SystemLibrary[] {
  const unusable = plcUnusablePous(requirements, libraryNames, providedHeaders)
  return projectSystemLibraries(system, libraryNames).map((library) => {
    const pous = library.pous.filter((pou) => !isUnusablePou(unusable, library.name, pou.name))
    return pous.length === library.pous.length ? library : { ...library, pous }
  })
}
