/**
 * A library's own translation unit, generated from its archive and the archives it depends on, never from a project:
 * every chunk of the library, whatever a project reaches, so the same library gives the same C++, and so the same
 * compiled object, in every project. A build takes the library's code out of its generated files and compiles this
 * unit in its place.
 */
import type { ProvidedHeader } from '@root/middleware/shared/utils/hmi/widget-libraries'
import { findUnmetRequirements, resolvePouRequirements, type StlibArchive } from 'strucpp'

import { loadStrucpp } from './strucpp-runtime'

const LIBRARY_LINE = /^\/\/ Library: (.+)$/m

/** The library a STruC++ `lib_*.cpp` file holds, from its `// Library:` line; null for any other file. */
export function libraryOfFile(name: string, content: string): string | null {
  if (!/^lib_\w+\.cpp$/.test(name)) return null
  return LIBRARY_LINE.exec(content.slice(0, 512))?.[1] ?? null
}

/** A file and folder name for a library: its name with anything but letters, digits and `_` replaced. */
export const libraryFileName = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, '_')

export interface LibraryUnitOptions {
  /** Folder of library units in the build's request; each library gets its own subfolder. */
  dir: string
  /** C++ namespace the build's own code declares the libraries in; STruC++'s default when absent. */
  namespace?: string
  /** Headers the build provides to library code. */
  providedHeaders: readonly ProvidedHeader[]
}

export interface LibraryUnit {
  /** The library's name, as its manifest gives it. */
  name: string
  /** Request path of the unit's source. */
  source: string
  /** Request path of the header declaring the library and its dependencies. */
  header: string
  /** The source and the header by request path. */
  files: Record<string, string>
}

/** A library's unit; `unit` is null when the library gives the build no code. */
export type LibraryUnitResult = { ok: true; unit: LibraryUnit | null } | { ok: false; error: string }

const kept = new WeakMap<
  StlibArchive,
  Array<{ dependencies: readonly StlibArchive[]; key: string; result: LibraryUnitResult }>
>()

const optionsKey = (options: LibraryUnitOptions): string =>
  JSON.stringify([options.dir, options.namespace ?? null, options.providedHeaders])

const sameArchives = (a: readonly StlibArchive[], b: readonly StlibArchive[]): boolean =>
  a.length === b.length && a.every((archive, i) => archive === b[i])

/**
 * The unit of `archive`, whole; only declarations of `dependencies` are emitted. Each file is named after the library,
 * so no two libraries' files share a name in a request. No unit when the archive has no chunks or the compile emits no
 * code of the library. Kept per archive, dependencies and options for the session.
 */
export function libraryUnit(
  archive: StlibArchive,
  dependencies: readonly StlibArchive[],
  options: LibraryUnitOptions,
): LibraryUnitResult {
  if ((archive.chunks ?? []).length === 0) return { ok: true, unit: null }
  const key = optionsKey(options)
  const known = kept.get(archive) ?? []
  const hit = known.find((k) => k.key === key && sameArchives(k.dependencies, dependencies))
  if (hit) return hit.result
  const name = archive.manifest.name
  const file = libraryFileName(name)
  const compiled = loadStrucpp().compile('', {
    fileName: `${file}.st`,
    libraries: [...dependencies, archive],
    ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
    headerFileName: `${file}.hpp`,
    separateLibraryFiles: true,
    providedHeaders: [...options.providedHeaders],
    wholeLibraries: [name],
  })
  const code = compiled.cppFiles.find((f) => libraryOfFile(f.name, f.content) === name)
  const folder = `${options.dir}/${file}`
  const result: LibraryUnitResult =
    compiled.errors.length > 0
      ? { ok: false, error: `${name}: ${compiled.errors.map((e) => e.message).join('; ')}` }
      : !code
        ? { ok: true, unit: null }
        : !compiled.libraryHeader
          ? { ok: false, error: `${name}: STruC++ emitted the library's code without its libraries header` }
          : {
              ok: true,
              unit: {
                name,
                source: `${folder}/${file}.cpp`,
                header: `${folder}/${compiled.libraryHeader.name}`,
                files: {
                  [`${folder}/${compiled.libraryHeader.name}`]: compiled.libraryHeader.content,
                  [`${folder}/${file}.cpp`]: code.content,
                },
              },
            }
  kept.set(archive, [...known, { dependencies: [...dependencies], key, result }])
  return result
}

/** A library and its archive, by the name its manifest gives. */
export interface NamedArchive {
  name: string
  archive: StlibArchive
}

/** A library a build compiles as its own whole unit, and the archives that unit compiles against. */
export interface PlannedLibraryUnit<T extends NamedArchive> {
  library: T
  /** Its declared dependencies, transitively, among `available`, in `available` order, itself excluded. */
  context: T[]
}

/** The archives `library` declares, directly or through another, among `available`, each once, in `available` order. */
function declaredContext<T extends NamedArchive>(library: T, available: readonly T[]): T[] {
  const byName = new Map(available.map((l) => [l.name, l]))
  const needed = new Set<string>()
  const visit = (archive: StlibArchive): void => {
    for (const dependency of archive.dependencies ?? []) {
      const found = byName.get(dependency.name)
      if (!found || found === library || needed.has(found.name)) continue
      needed.add(found.name)
      visit(found.archive)
    }
  }
  visit(library.archive)
  return available.filter((l) => needed.has(l.name))
}

/** A library's context and the other libraries its usable chunks reference, by name. */
interface LibraryReach {
  context: string[]
  references: string[]
}

const reaches = new WeakMap<
  StlibArchive,
  Array<{ available: readonly StlibArchive[]; key: string; reach: LibraryReach }>
>()

/**
 * The context of `library` among `available` and the libraries its chunks usable under `providedHeaders` reference,
 * other than itself. Kept per archive, available archives and headers for the session.
 */
function libraryReach<T extends NamedArchive>(
  library: T,
  available: readonly T[],
  providedHeaders: readonly ProvidedHeader[],
): LibraryReach {
  const archives = available.map((l) => l.archive)
  const key = JSON.stringify(providedHeaders)
  const known = reaches.get(library.archive) ?? []
  const hit = known.find((k) => k.key === key && sameArchives(k.available, archives))
  if (hit) return hit.reach
  const declared = declaredContext(library, available)
  const context = declared.map((l) => l.archive)
  const environment = { libraries: [library.archive, ...context], providedHeaders: [...providedHeaders] }
  const usable = new Set(
    resolvePouRequirements(library.archive, context)
      .filter((pou) => findUnmetRequirements(pou.requirements, environment).length === 0)
      .map((pou) => pou.name),
  )
  const references = new Set<string>()
  for (const chunk of library.archive.chunks ?? [])
    if (usable.has(chunk.name))
      for (const dep of chunk.deps) if (dep.library !== library.name) references.add(dep.library)
  const reach = { context: declared.map((l) => l.name), references: [...references] }
  reaches.set(library.archive, [...known, { available: archives, key, reach }])
  return reach
}

/**
 * The libraries a build compiles as their own units: those of `roots` found in `available`, then every library a
 * chunk of a planned library usable under `providedHeaders` references, transitively; each once, in `available` order,
 * with its declared dependencies as context. A reference to a library not in `available` plans nothing.
 */
export function libraryUnitPlan<T extends NamedArchive>(
  roots: ReadonlySet<string>,
  available: readonly T[],
  providedHeaders: readonly ProvidedHeader[],
): PlannedLibraryUnit<T>[] {
  const byName = new Map<string, T>()
  for (const library of available) if (!byName.has(library.name)) byName.set(library.name, library)
  const contexts = new Map<string, string[]>()
  const pending = [...roots]
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const library = byName.get(name)
    if (!library || contexts.has(name)) continue
    const reach = libraryReach(library, available, providedHeaders)
    contexts.set(name, reach.context)
    pending.push(...reach.references)
  }
  return [...byName.values()].flatMap((library) => {
    const context = contexts.get(library.name)
    if (context === undefined) return []
    const names = new Set(context)
    return [{ library, context: available.filter((l) => names.has(l.name)) }]
  })
}

/** Names of the libraries whose code `files` (STruC++ output by file name) hold. */
export function librariesInFiles(files: Readonly<Record<string, string>>): Set<string> {
  const found = new Set<string>()
  for (const [name, content] of Object.entries(files)) {
    const library = libraryOfFile(name, content)
    if (library !== null) found.add(library)
  }
  return found
}

/** `files` without the `lib_*.cpp` files of `libraries`. */
export function withoutLibraryFiles(
  files: Readonly<Record<string, string>>,
  libraries: ReadonlySet<string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).filter(([name, content]) => {
      const library = libraryOfFile(name, content)
      return library === null || !libraries.has(library)
    }),
  )
}
