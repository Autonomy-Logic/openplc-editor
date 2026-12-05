/**
 * Library object files carried inside a library's archive, so a project gets the objects its author's build compiled
 * without compiling them itself: the archive's `wasmObjects` field holds each file (`encodeLibraryObject`) by store
 * kind (`libraryObjectStoreKind`), gzip-compressed and base64-encoded. The field is not part of the archive's key.
 */

/** The archive field holding the embedded library object files. */
export const EMBEDDED_OBJECTS_FIELD = 'wasmObjects'

/** Embedded library object files by store kind, each gzip-compressed and base64-encoded. */
export type EmbeddedLibraryObjects = Record<string, string>

const KIND = /^[a-z][a-z0-9-]*$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const CHUNK = 0x8000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += CHUNK) text += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(text)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const writer = stream.writable.getWriter()
  const written = writer.write(bytes).then(() => writer.close())
  written.catch(() => undefined)
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value)
    length += next.value.length
  }
  await written
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/** The field's value for `files`, library object files by store kind. */
export async function encodeEmbeddedObjects(
  files: Readonly<Record<string, Uint8Array>>,
): Promise<EmbeddedLibraryObjects> {
  const encoded: EmbeddedLibraryObjects = {}
  for (const [kind, bytes] of Object.entries(files))
    encoded[kind] = toBase64(await through(bytes, new CompressionStream('gzip')))
  return encoded
}

/** The library object file of one embedded entry; null when it is not gzip data in base64. */
export async function decodeEmbeddedObject(text: string): Promise<Uint8Array | null> {
  if (!BASE64.test(text)) return null
  try {
    return await through(fromBase64(text), new DecompressionStream('gzip'))
  } catch {
    return null
  }
}

/**
 * An archive as loaded (`raw`, parsed JSON) split into the archive without the field, which every key and loader sees,
 * and its embedded entries with a well-formed kind and text; null entries when it has none.
 */
export function splitEmbeddedObjects(raw: object): { archive: object; embedded: EmbeddedLibraryObjects | null } {
  if (!(EMBEDDED_OBJECTS_FIELD in raw)) return { archive: raw, embedded: null }
  const { [EMBEDDED_OBJECTS_FIELD]: field, ...archive } = raw as Record<string, unknown>
  if (!isRecord(field)) return { archive, embedded: null }
  const embedded: EmbeddedLibraryObjects = {}
  for (const [kind, text] of Object.entries(field))
    if (KIND.test(kind) && typeof text === 'string') embedded[kind] = text
  return { archive, embedded: Object.keys(embedded).length > 0 ? embedded : null }
}

/**
 * `raw` (parsed JSON) with its embedded objects replaced by `objects`, everything else kept; null when `objects` is
 * empty or holds an entry whose kind or text is not well formed.
 */
export function withEmbeddedObjects(raw: object, objects: unknown): object | null {
  if (!isRecord(objects)) return null
  const entries = Object.entries(objects)
  if (entries.length === 0) return null
  for (const [kind, text] of entries)
    if (!KIND.test(kind) || typeof text !== 'string' || !BASE64.test(text)) return null
  return { ...splitEmbeddedObjects(raw).archive, [EMBEDDED_OBJECTS_FIELD]: { ...objects } }
}
