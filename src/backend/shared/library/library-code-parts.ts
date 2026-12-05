/**
 * Splits a library's STruC++ `lib_*.cpp` file into several translation units of the same shape, so a large library
 * compiles as parallel, separately cached jobs. Each chunk of the archive goes to the part its name hashes to, so an
 * edit of one chunk changes only its part, and the part count grows in powers of two with the library's size.
 */
import type { StlibArchive } from 'strucpp'

/** C++ bytes of library code a part aims at: a few seconds of compile time on a fast machine. */
export const LIBRARY_PART_BYTES = 96 * 1024

/** The file name of part `index` of a library file `lib_<name>.cpp`: it stays a `lib_*.cpp` file of that library. */
export const libraryPartFileName = (fileName: string, index: number): string =>
  fileName.replace(/\.cpp$/, `__part${index}.cpp`)

/** The part index a part file's name carries; undefined for a whole library file. */
export function libraryPartIndex(fileName: string): number | undefined {
  const found = /__part(\d+)\.cpp$/.exec(fileName)
  return found ? Number(found[1]) : undefined
}

/** FNV-1a 32-bit hash of a chunk's name: stable across builds, sessions and platforms. */
function nameHash(name: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/** Smallest power of two holding `bytes` in parts of `partBytes`, at least 1. */
function partCount(bytes: number, partBytes: number): number {
  let count = 1
  while (count * partBytes < bytes) count *= 2
  return count
}

/**
 * The archive's code chunks `content` holds, in order, and where its opening ends and its closing starts; null when the
 * file is not an opening, chunks of the archive joined by newlines and the namespace's close.
 */
function emittedChunks(
  content: string,
  archive: StlibArchive,
): { chunks: Array<{ name: string; cpp: string }>; opening: string; closing: string } | null {
  const code = (archive.chunks ?? []).filter((chunk) => chunk.cpp.length > 0)
  const first = code.findIndex((chunk) => content.includes(`\n${chunk.cpp}`))
  if (first < 0) return null
  const start = content.indexOf(`\n${code[first].cpp}`) + 1
  const chunks: Array<{ name: string; cpp: string }> = []
  let at = start
  for (const chunk of code.slice(first)) {
    if (!content.startsWith(chunk.cpp, at)) continue
    chunks.push(chunk)
    at += chunk.cpp.length
    if (content[at] !== '\n') return null
    at += 1
  }
  const closing = content.slice(at - 1)
  if (!/^\n+\}\s+\/\/ namespace \w+\s*$/.test(closing)) return null
  return { chunks, opening: content.slice(0, start), closing }
}

/**
 * The parts of `content`, a `lib_*.cpp` file STruC++ emitted for `archive`, by file name; null when its code fits one
 * part or the file is not the archive's code chunks between its opening and the namespace's close, in which case the
 * caller keeps the file as it is.
 */
export function libraryCodeParts(
  fileName: string,
  content: string,
  archive: StlibArchive,
  partBytes: number = LIBRARY_PART_BYTES,
): Record<string, string> | null {
  const emitted = emittedChunks(content, archive)
  if (!emitted) return null
  const bytes = emitted.chunks.reduce((sum, chunk) => sum + chunk.cpp.length, 0)
  const count = partCount(bytes, partBytes)
  if (count < 2) return null
  const buckets: string[][] = Array.from({ length: count }, () => [])
  for (const chunk of emitted.chunks) buckets[nameHash(chunk.name) % count].push(chunk.cpp)
  const parts: Record<string, string> = {}
  buckets.forEach((texts, index) => {
    if (texts.length > 0)
      parts[libraryPartFileName(fileName, index)] = `${emitted.opening}${texts.join('\n')}${emitted.closing}`
  })
  return parts
}
