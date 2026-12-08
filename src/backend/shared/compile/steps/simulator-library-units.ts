/**
 * The OpenPLC Simulator build's library units: each library the program's code reaches, and each library their code
 * references, is compiled from its own whole unit, generated from its archive and its declared dependencies alone,
 * instead of from the program's `lib_*.cpp` files, so its object is the same in every project and survives every
 * program edit. Each unit is tagged so its object is also kept next to the library.
 */
import { providedHeaderNames } from '@root/middleware/shared/utils/hmi/widget-libraries'
import { plcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'
import { SIMULATOR_CAPABILITIES } from '@root/middleware/shared/utils/target-capabilities'
import type { StlibArchive } from 'strucpp'

import type { WasmCompileUnit } from '../../../../middleware/shared/ports/wasm-toolchain-types'
import {
  librariesInFiles,
  libraryUnit,
  libraryUnitPlan,
  type NamedArchive,
  withoutLibraryFiles,
} from '../../library/library-unit'
import { isStrucppArchive } from '../../library/stlib-archive-json'
import { libraryObjectKey } from '../../wasm-toolchain/library-objects'

/** Folder of the library units in the simulator's request; each library gets its own subfolder. */
export const SIMULATOR_LIBRARY_DIR = 'simlib'
/** Headers the simulator build provides to library code: those of the simulator's capabilities. */
const SIMULATOR_PROVIDED_HEADERS = plcProvidedHeaders(SIMULATOR_CAPABILITIES)
/** Where the program's STruC++ output sits in the firmware files. */
const PROGRAM_DIR = 'src/'

export interface SimulatorLibraryUnits {
  /** The firmware files without the program's library code, with the library units' files. */
  files: Record<string, string>
  /** The library units, tagged. */
  units: WasmCompileUnit[]
}

export type SimulatorLibraryUnitsResult = { ok: true; value: SimulatorLibraryUnits } | { ok: false; error: string }

const archiveTexts = new WeakMap<StlibArchive, string>()

/** The archive as text, kept per archive object. */
function archiveText(archive: StlibArchive): string {
  let text = archiveTexts.get(archive)
  if (text === undefined) {
    text = JSON.stringify(archive)
    archiveTexts.set(archive, text)
  }
  return text
}

/**
 * The units `libraryUnitPlan` gives for `roots` among `available`, in `available` order, each generated whole from its
 * archive against its context, tagged with its library object key for `flags`. A library with no code adds nothing.
 */
export async function simulatorLibraryUnitsOf(
  roots: ReadonlySet<string>,
  available: readonly NamedArchive[],
  flags: readonly string[],
): Promise<{ ok: true; files: Record<string, string>; units: WasmCompileUnit[] } | { ok: false; error: string }> {
  const files: Record<string, string> = {}
  const units: WasmCompileUnit[] = []
  for (const { library, context } of libraryUnitPlan(roots, available, SIMULATOR_PROVIDED_HEADERS)) {
    const built = libraryUnit(
      library.archive,
      context.map((d) => d.archive),
      { dir: SIMULATOR_LIBRARY_DIR, providedHeaders: SIMULATOR_PROVIDED_HEADERS },
    )
    if (!built.ok) return built
    if (built.unit === null) continue
    Object.assign(files, built.unit.files)
    const key = await libraryObjectKey({
      kind: 'simulator',
      archive: archiveText(library.archive),
      dependencies: context.map((d) => archiveText(d.archive)),
      flags,
      providedHeaders: providedHeaderNames(SIMULATOR_PROVIDED_HEADERS),
    })
    units.push({ source: built.unit.source, language: 'c++', library: { name: library.name, kind: 'simulator', key } })
  }
  return { ok: true, files, units }
}

/** The build's library archives, verbatim, by the names their manifests give. */
export const namedArchives = (archives: readonly unknown[]): NamedArchive[] =>
  archives.filter(isStrucppArchive).map((archive) => ({ name: archive.manifest.name, archive }))

/**
 * Gives each library with a `lib_*.cpp` file in the program's output, and every library their code references, its own
 * whole unit, and takes the program's files of the libraries that got one out of `firmwareFiles`. `archives` are the
 * build's library archives, verbatim; `flags` the units' compile flags, part of each library object's key. A library
 * with no archive among them, or no unit, keeps its program file.
 */
export async function simulatorLibraryUnits(
  firmwareFiles: Readonly<Record<string, string>>,
  archives: readonly unknown[],
  flags: readonly string[],
): Promise<SimulatorLibraryUnitsResult> {
  const programFiles: Record<string, string> = {}
  for (const [path, content] of Object.entries(firmwareFiles))
    if (path.startsWith(PROGRAM_DIR) && !path.slice(PROGRAM_DIR.length).includes('/'))
      programFiles[path.slice(PROGRAM_DIR.length)] = content
  const built = await simulatorLibraryUnitsOf(librariesInFiles(programFiles), namedArchives(archives), flags)
  if (!built.ok) return built
  const shared = new Set(built.units.flatMap((u) => (u.library ? [u.library.name] : [])))
  const kept = withoutLibraryFiles(programFiles, shared)
  const rest = Object.fromEntries(
    Object.entries(firmwareFiles).filter(
      ([path]) => !path.startsWith(PROGRAM_DIR) || path.slice(PROGRAM_DIR.length).includes('/'),
    ),
  )
  for (const [name, content] of Object.entries(kept)) rest[`${PROGRAM_DIR}${name}`] = content
  return { ok: true, value: { files: { ...rest, ...built.files }, units: built.units } }
}
