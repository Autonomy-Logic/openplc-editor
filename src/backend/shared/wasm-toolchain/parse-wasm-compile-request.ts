import {
  WASM_LIBRARY_OBJECT_KINDS,
  type WasmCompileRequest,
  type WasmCompileUnit,
  type WasmLibraryObjectTag,
  type WasmToolchainFiles,
} from '@root/middleware/shared/ports/wasm-toolchain-types'

import { toolchainPathProblem } from './file-tree'

export type ParsedWasmCompileRequest = { ok: true; request: WasmCompileRequest } | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const optionalFlags = (value: unknown, field: string): string[] | undefined | string => {
  if (value === undefined) return undefined
  return isStringArray(value) ? value : `'${field}' must be a list of strings.`
}

/** Copies the files into an object with no prototype, so a key such as `__proto__` stays a key and is refused. */
function parseFiles(value: unknown): WasmToolchainFiles | string {
  if (!isRecord(value)) return "'files' must be an object of path to content."
  const files: WasmToolchainFiles = {}
  Object.setPrototypeOf(files, null)
  for (const [path, content] of Object.entries(value)) {
    const problem = toolchainPathProblem(path)
    if (problem !== null) return problem
    if (typeof content === 'string') files[path] = content
    else if (ArrayBuffer.isView(content))
      files[path] = new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
    else return `File '${path}' must be text or bytes.`
  }
  return files
}

/** Highest part index a library tag may carry. */
const MAX_PART = 4095

const isKind = (value: unknown): value is WasmLibraryObjectTag['kind'] =>
  WASM_LIBRARY_OBJECT_KINDS.some((kind) => kind === value)

/** A unit's library tag, undefined when it has none, or the problem with it. */
function parseLibraryTag(value: unknown, source: string): WasmLibraryObjectTag | undefined | string {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.key !== 'string' || !isKind(value.kind))
    return `Unit '${source}' has an invalid 'library'.`
  if (value.part === undefined) return { name: value.name, kind: value.kind, key: value.key }
  if (typeof value.part !== 'number' || !Number.isInteger(value.part) || value.part < 0 || value.part > MAX_PART)
    return `Unit '${source}' has an invalid 'library'.`
  return { name: value.name, kind: value.kind, key: value.key, part: value.part }
}

function parseUnits(value: unknown): WasmCompileUnit[] | string {
  if (!Array.isArray(value)) return "'units' must be a list."
  const units: WasmCompileUnit[] = []
  for (const unit of value) {
    if (!isRecord(unit) || typeof unit.source !== 'string') return 'Every unit needs a source path.'
    if (unit.language !== 'c' && unit.language !== 'c++') return `Unit '${unit.source}' has no valid language.`
    const flags = optionalFlags(unit.flags, `${unit.source}.flags`)
    if (typeof flags === 'string') return flags
    if (unit.ownFlags !== undefined && typeof unit.ownFlags !== 'boolean')
      return `Unit '${unit.source}' has an invalid 'ownFlags'.`
    const library = parseLibraryTag(unit.library, unit.source)
    if (typeof library === 'string') return library
    units.push({
      source: unit.source,
      language: unit.language,
      ...(flags ? { flags } : {}),
      ...(unit.ownFlags === true ? { ownFlags: true } : {}),
      ...(library ? { library } : {}),
    })
  }
  return units
}

/** Checks a compile request that crossed a process or worker boundary. */
export function parseWasmCompileRequest(value: unknown): ParsedWasmCompileRequest {
  if (!isRecord(value)) return { ok: false, error: 'The compile request must be an object.' }
  const files = parseFiles(value.files)
  if (typeof files === 'string') return { ok: false, error: files }
  const units = parseUnits(value.units)
  if (typeof units === 'string') return { ok: false, error: units }
  const request: WasmCompileRequest = { files, units }
  for (const field of ['cFlags', 'cxxFlags', 'linkFlags'] as const) {
    const flags = optionalFlags(value[field], field)
    if (typeof flags === 'string') return { ok: false, error: flags }
    if (flags) request[field] = flags
  }
  if (value.output !== undefined) {
    if (typeof value.output !== 'string') return { ok: false, error: "'output' must be a path." }
    request.output = value.output
  }
  if (value.libraryObjects !== undefined) {
    const objects = parseLibraryObjects(value.libraryObjects, units)
    if (typeof objects === 'string') return { ok: false, error: objects }
    request.libraryObjects = objects
  }
  return { ok: true, request }
}

/** Embedded library object texts, each for a tagged unit of the request. */
function parseLibraryObjects(value: unknown, units: readonly WasmCompileUnit[]): Record<string, string> | string {
  if (!isRecord(value)) return "'libraryObjects' must be an object."
  const tagged = new Set(units.filter((unit) => unit.library !== undefined).map((unit) => unit.source))
  const objects: Record<string, string> = {}
  for (const [source, text] of Object.entries(value)) {
    if (!tagged.has(source)) return `'libraryObjects' names '${source}', which is not a library unit.`
    if (typeof text !== 'string') return `'libraryObjects' of '${source}' must be text.`
    objects[source] = text
  }
  return objects
}
