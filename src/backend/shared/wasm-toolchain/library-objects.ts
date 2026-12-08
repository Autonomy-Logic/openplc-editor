/**
 * Compiled objects kept next to a library archive, make-style: one file per library and kind of build, keyed by the
 * archive's digest, its dependencies' digests, the toolchain, the unit's flags and the provided header versions. A file
 * whose key matches offers its object to the build, which still uses it only while every file it was built from is
 * unchanged; one that does not match, or is missing, is replaced by the object the build used.
 */
import type { WasmLibraryObjectStore } from '@root/middleware/shared/ports/wasm-toolchain-mechanisms'
import type {
  WasmCompileUnit,
  WasmLibraryObjectKind,
  WasmLibraryObjectTag,
} from '@root/middleware/shared/ports/wasm-toolchain-types'

import type { CachedWasmObject } from './compile-to-wasm'
import { digestParts } from './content-digest'
import { decodeEmbeddedObject } from './embedded-library-objects'
import { decodeObjectRecord, encodeObjectRecord, type StoredWasmObject } from './persistent-object-cache'

const FORMAT = 1
const MAGIC = 'openplc-library-object'
const HEADER_BYTES = 4

/** What a library object is built from, besides its own sources. */
export interface LibraryObjectKeyInput {
  kind: WasmLibraryObjectKind
  /** The archive as text (JSON). */
  archive: string
  /** The archives it depends on, as text, in the order the unit is generated with them. */
  dependencies: readonly string[]
  /** The unit's compile flags. */
  flags: readonly string[]
  /** Headers the build provides, `name@version`; the HMI core API version for HMI builds. */
  providedHeaders: readonly string[]
}

/** The key of a library's object: digest of the archive, its dependencies, the kind, flags and provided headers. */
export async function libraryObjectKey(input: LibraryObjectKeyInput): Promise<string> {
  return digestParts([
    'library-object',
    String(FORMAT),
    input.kind,
    input.archive,
    String(input.dependencies.length),
    ...input.dependencies,
    String(input.flags.length),
    ...input.flags,
    String(input.providedHeaders.length),
    ...input.providedHeaders,
  ])
}

const ARCHIVE_EXTENSION = '.stlib'
const KIND = /^[a-z][a-z0-9-]*$/
const FILE_NAME_PART = /^[^/\\\0]+$/

/**
 * The file name of a library's compiled object of `kind`, kept next to its archive `<base>.stlib`:
 * `<base>.<kind>.wasm-object`. Null when `kind` is not lowercase letters, digits and dashes starting with a letter, or
 * the archive's file name is not a plain file name.
 */
export function libraryObjectFileName(archiveFileName: string, kind: string): string | null {
  if (!KIND.test(kind) || !FILE_NAME_PART.test(archiveFileName)) return null
  const base = archiveFileName.endsWith(ARCHIVE_EXTENSION)
    ? archiveFileName.slice(0, -ARCHIVE_EXTENSION.length)
    : archiveFileName
  if (base === '' || base === '.' || base === '..') return null
  return `${base}.${kind}.wasm-object`
}

interface LibraryObjectHeader {
  magic: string
  format: number
  key: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** A library object file: its header's length (4 bytes, little endian), the header as JSON, then an object record. */
export async function encodeLibraryObject(
  toolchain: string,
  libraryKey: string,
  unitKey: string,
  entry: CachedWasmObject,
): Promise<Uint8Array> {
  const header: LibraryObjectHeader = { magic: MAGIC, format: FORMAT, key: libraryKey }
  const json = new TextEncoder().encode(JSON.stringify(header))
  const record = await encodeObjectRecord(toolchain, unitKey, entry)
  const bytes = new Uint8Array(HEADER_BYTES + json.length + record.length)
  new DataView(bytes.buffer).setUint32(0, json.length, true)
  bytes.set(json, HEADER_BYTES)
  bytes.set(record, HEADER_BYTES + json.length)
  return bytes
}

/**
 * The object a library object file holds when it was built by `toolchain` under `libraryKey`; null for any other key,
 * toolchain or format, and for a damaged file.
 */
export async function decodeLibraryObject(
  toolchain: string,
  libraryKey: string,
  bytes: Uint8Array,
): Promise<StoredWasmObject | null> {
  if (bytes.length < HEADER_BYTES) return null
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
  if (HEADER_BYTES + length > bytes.length) return null
  let header: unknown
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_BYTES, HEADER_BYTES + length)))
  } catch {
    return null
  }
  if (!isRecord(header) || header.magic !== MAGIC || header.format !== FORMAT || header.key !== libraryKey) return null
  return decodeObjectRecord(toolchain, bytes.subarray(HEADER_BYTES + length))
}

/** The kind a tagged unit's object is stored under: its kind, with `-part<n>` for a part of the library's code. */
export const libraryObjectStoreKind = (tag: WasmLibraryObjectTag): string =>
  tag.part === undefined ? tag.kind : `${tag.kind}-part${tag.part}`

/** A unit with its library tag. */
type TaggedUnit = WasmCompileUnit & { library: WasmLibraryObjectTag }

const isTagged = (unit: WasmCompileUnit): unit is TaggedUnit => unit.library !== undefined

/** What `offerLibraryObjects` read, to tell `keepLibraryObjects` which files to replace. */
export interface OfferedLibraryObjects {
  /** Digest of the object read for each tagged unit's source; absent when none matched. */
  read: Map<string, string>
  tagged: TaggedUnit[]
  /** Digest of the embedded object of each tagged unit's source that has one; null when it does not match. */
  embedded: Map<string, string | null>
}

/**
 * Reads the object next to each tagged unit's library and the one its archive embeds (`embedded`, by unit source) and
 * hands each whose key matches to `offer` (the session cache). A store that fails to read counts as having no object.
 */
export async function offerLibraryObjects(
  units: readonly WasmCompileUnit[],
  store: WasmLibraryObjectStore,
  toolchain: string,
  offer: (stored: StoredWasmObject) => void,
  embedded: Readonly<Record<string, string>> = {},
): Promise<OfferedLibraryObjects> {
  const tagged = units.filter(isTagged)
  const read = new Map<string, string>()
  const embeddedDigests = new Map<string, string | null>()
  await Promise.all(
    tagged.map(async (unit) => {
      let bytes: Uint8Array | null
      try {
        bytes = await store.read(unit.library.name, libraryObjectStoreKind(unit.library))
      } catch {
        bytes = null
      }
      const stored = bytes === null ? null : await decodeLibraryObject(toolchain, unit.library.key, bytes)
      if (stored) {
        offer(stored)
        read.set(unit.source, stored.entry.digest)
      }
      const text = embedded[unit.source]
      if (text === undefined) return
      const file = await decodeEmbeddedObject(text)
      const carried = file === null ? null : await decodeLibraryObject(toolchain, unit.library.key, file)
      embeddedDigests.set(unit.source, carried ? carried.entry.digest : null)
      if (!carried) return
      offer(carried)
      if (!stored) read.set(unit.source, carried.entry.digest)
    }),
  )
  return { read, tagged, embedded: embeddedDigests }
}

/**
 * The names of the libraries with an embedded object the build could not use: built by another toolchain, under
 * another library key, or from files that differ from the build's. `used` gives each unit's object by source; a unit
 * absent from it (the module came from the cache) counts only when its embedded object could not be read.
 */
export function staleEmbeddedLibraries(
  offered: OfferedLibraryObjects,
  used: ReadonlyMap<string, StoredWasmObject>,
): string[] {
  const stale = new Set<string>()
  for (const unit of offered.tagged) {
    if (!offered.embedded.has(unit.source)) continue
    const digest = offered.embedded.get(unit.source)
    const object = used.get(unit.source)
    if (digest === null || (object !== undefined && object.entry.digest !== digest)) stale.add(unit.library.name)
  }
  return [...stale]
}

/**
 * Writes next to its library the object each tagged unit was built with, unless it is the one already there. `used`
 * gives a unit's cache key and object by source. Failures go to `warn`; the build never depends on them.
 */
export async function keepLibraryObjects(
  offered: OfferedLibraryObjects,
  used: ReadonlyMap<string, StoredWasmObject>,
  store: WasmLibraryObjectStore,
  toolchain: string,
  warn: (message: string) => void,
): Promise<void> {
  await Promise.all(
    offered.tagged.map(async (unit) => {
      const object = used.get(unit.source)
      if (!object || offered.read.get(unit.source) === object.entry.digest) return
      try {
        const bytes = await encodeLibraryObject(toolchain, unit.library.key, object.key, object.entry)
        await store.write(unit.library.name, libraryObjectStoreKind(unit.library), bytes)
      } catch (error) {
        warn(
          `The compiled object of the library "${unit.library.name}" could not be kept: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }),
  )
}
