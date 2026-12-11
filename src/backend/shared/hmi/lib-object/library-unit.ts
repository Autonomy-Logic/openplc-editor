/**
 * The widget libraries' own translation units in HMI builds, with those of every library their code references: each
 * library's code and, for the preview, the factory table of a library that declares widgets, generated from its
 * archive and its declared dependencies alone, so a library gives the same objects in every project, preview and
 * Runtime v4 build. Each unit is tagged so its object is also kept next to the library.
 */
import { HMI_PROVIDED_HEADERS, type ProvidedHeader } from '@root/middleware/shared/utils/hmi/widget-libraries'

import type { WasmCompileUnit } from '../../../../middleware/shared/ports/wasm-toolchain-types'
import { libraryCodeParts, libraryPartIndex } from '../../library/library-code-parts'
import {
  librariesInFiles,
  libraryUnit,
  libraryUnitPlan,
  type PlannedLibraryUnit,
  withoutLibraryFiles,
} from '../../library/library-unit'
import { libraryObjectKey, libraryObjectStoreKind } from '../../wasm-toolchain/library-objects'
import { buildWidgetCatalog } from '../lib/widget-catalog'
import { type HmiWidgetLibraryArchive, loadHmiWidgetLibraries, widgetLibraryNames } from '../lib/widget-libraries'
import { factorySymbol, type PreviewFactoryPart, previewFactoryTable } from '../unit/preview-factory'

export { libraryOfFile } from '../../library/library-unit'

/** C++ namespace of the HMI unit; a library unit declares its classes there, as the unit's own header does. */
export const HMI_UNIT_NAMESPACE = 'hmi'
/** Folder of the library units in a compile request; each library gets its own subfolder. */
export const HMI_LIBRARY_DIR = 'hmilib'
const INCLUDES = ['-Istrucpp_runtime/include', '-Ihmi/core']

/**
 * C++ flags of a library unit in every HMI WebAssembly build (preview and Runtime v4), whatever the build's own
 * flags; part of the key of each stored library object.
 */
export const HMI_LIBRARY_CXX_FLAGS: readonly string[] = [
  '-std=gnu++17',
  '-O2',
  '-fno-exceptions',
  '-fno-rtti',
  '-ffp-contract=off',
  '-DSTRUCPP_NO_FORCING',
  ...INCLUDES,
]

/** `name@version` of each header, as library object keys record what a build provides. */
export const providedHeaderNames = (headers: readonly ProvidedHeader[]): string[] =>
  headers.map((h) => `${h.name}@${h.version ?? ''}`)

export interface HmiLibraryUnit {
  /** The library's name, as its manifest gives it. */
  name: string
  /** Its files by request path: the source, the header of its declarations and, with widgets, the factory table. */
  files: Record<string, string>
  /** The library's code, with the library flags only: one unit, or one per part (`libraryCodeParts`). */
  units: WasmCompileUnit[]
  /** The preview's factory table of the library's widgets, and its unit; null when the library declares none. */
  factory: { unit: WasmCompileUnit; table: PreviewFactoryPart & { library: string } } | null
  /** The library object files its archive embeds for these units, by unit source (`WasmCompileRequest.libraryObjects`). */
  embedded: Record<string, string>
  /**
   * When the library declares the screen base, the folder holding `hmi_preview_widgets.hpp`, its declarations, which
   * the preview's live elements compile against; null otherwise.
   */
  screenBase: { dir: string } | null
}

/** The function block every screen extends, upper case. */
const SCREEN_BASE = 'HMISCREEN'
/** The header the preview's live elements include for the widget declarations they use. */
const LIVE_WIDGETS = 'hmi_preview_widgets.hpp'

export type HmiLibraryUnitsResult = { ok: true; units: HmiLibraryUnit[] } | { ok: false; error: string }

const fileOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** The units of a planned library, compiled against its context; null when the library has no code. */
async function hmiLibraryUnit({
  library,
  context,
}: PlannedLibraryUnit<HmiWidgetLibraryArchive>): Promise<
  { ok: true; unit: HmiLibraryUnit | null } | { ok: false; error: string }
> {
  const built = libraryUnit(
    library.archive,
    context.map((d) => d.archive),
    { dir: HMI_LIBRARY_DIR, namespace: HMI_UNIT_NAMESPACE, providedHeaders: HMI_PROVIDED_HEADERS },
  )
  if (!built.ok) return built
  const { unit } = built
  if (unit === null) return { ok: true, unit: null }
  const widgets = [...buildWidgetCatalog([library.archive, ...context.map((d) => d.archive)]).widgets.values()].filter(
    (w) => w.library === library.name,
  )
  const keyInput = {
    archive: library.archiveJson,
    dependencies: context.map((d) => d.archiveJson),
    flags: HMI_LIBRARY_CXX_FLAGS,
    providedHeaders: providedHeaderNames(HMI_PROVIDED_HEADERS),
  }
  const ownFlags = (source: string, kind: 'hmi' | 'hmi-factory', key: string, part?: number): WasmCompileUnit => ({
    source,
    language: 'c++',
    flags: [...HMI_LIBRARY_CXX_FLAGS],
    ownFlags: true,
    library: { name: library.name, kind, key, ...(part === undefined ? {} : { part }) },
  })
  const dir = unit.header.slice(0, unit.header.lastIndexOf('/'))
  const declaresScreenBase = library.archive.manifest.functionBlocks.some((fb) => fb.name.toUpperCase() === SCREEN_BASE)
  const parts = libraryCodeParts(fileOf(unit.source), unit.files[unit.source], library.archive)
  const files: Record<string, string> = {
    ...unit.files,
    ...(declaresScreenBase ? { [`${dir}/${LIVE_WIDGETS}`]: `#include "${fileOf(unit.header)}"\n` } : {}),
  }
  const codeKey = await libraryObjectKey({ ...keyInput, kind: 'hmi' })
  let codeUnits = [ownFlags(unit.source, 'hmi', codeKey)]
  if (parts) {
    delete files[unit.source]
    codeUnits = Object.entries(parts).map(([name, text]) => {
      files[`${dir}/${name}`] = text
      return ownFlags(`${dir}/${name}`, 'hmi', codeKey, libraryPartIndex(name))
    })
  }
  const screenBase = declaresScreenBase ? { dir } : null
  const embeddedFor = (units: readonly WasmCompileUnit[]): Record<string, string> => {
    const embedded: Record<string, string> = {}
    for (const u of units) {
      const text = u.library ? library.embeddedObjects?.[libraryObjectStoreKind(u.library)] : undefined
      if (text !== undefined) embedded[u.source] = text
    }
    return embedded
  }
  if (widgets.length === 0)
    return {
      ok: true,
      unit: {
        name: library.name,
        files,
        screenBase,
        units: codeUnits,
        factory: null,
        embedded: embeddedFor(codeUnits),
      },
    }
  const table = previewFactoryTable(widgets, factorySymbol(library.name), fileOf(unit.header), HMI_UNIT_NAMESPACE)
  const factorySource = unit.source.replace(/\.cpp$/, '_factory.cpp')
  const factoryKey = await libraryObjectKey({ ...keyInput, kind: 'hmi-factory' })
  const factoryUnit = ownFlags(factorySource, 'hmi-factory', factoryKey)
  return {
    ok: true,
    unit: {
      name: library.name,
      files: { ...files, [factorySource]: table.source },
      screenBase,
      units: codeUnits,
      factory: {
        unit: factoryUnit,
        table: { symbol: table.symbol, types: table.types, library: library.name },
      },
      embedded: embeddedFor([...codeUnits, factoryUnit]),
    },
  }
}

/**
 * The units of `roots` and of every library their code references, planned among `available` under the HMI's
 * provided headers, in `available` order; a library with no code is left out.
 */
export async function hmiLibraryUnits(
  roots: readonly HmiWidgetLibraryArchive[],
  available: readonly HmiWidgetLibraryArchive[] = roots,
): Promise<HmiLibraryUnitsResult> {
  const units: HmiLibraryUnit[] = []
  for (const planned of libraryUnitPlan(new Set(roots.map((l) => l.name)), available, HMI_PROVIDED_HEADERS)) {
    const built = await hmiLibraryUnit(planned)
    if (!built.ok) return built
    if (built.unit !== null) units.push(built.unit)
  }
  return { ok: true, units }
}

/** The project's libraries (bundled and listed, verbatim) that declare widgets, each compiled as its own unit. */
export function sharedWidgetLibraries(projectLibraries: readonly unknown[]): {
  shared: HmiWidgetLibraryArchive[]
  all: HmiWidgetLibraryArchive[]
} {
  const { libraries, catalog } = loadHmiWidgetLibraries(projectLibraries)
  const widgets = widgetLibraryNames(catalog)
  return { shared: libraries.filter((l) => widgets.has(l.name)), all: libraries }
}

export type SharedLibraryUnits =
  | { ok: true; units: HmiLibraryUnit[]; unitFiles: Record<string, string> }
  | { ok: false; error: string }

/**
 * Takes the code of each of `libraries`, and of every library their code references, out of a generated HMI unit and
 * gives the library's own units in its place; a library of `libraries` the unit has no code of is left out. `available`
 * are the archives the plan and the dependencies are found among. The unit keeps its header, whose declarations of the
 * libraries are the ones the library units define.
 */
export async function shareLibraryUnits(
  unitFiles: Readonly<Record<string, string>>,
  libraries: readonly HmiWidgetLibraryArchive[],
  available: readonly HmiWidgetLibraryArchive[] = libraries,
): Promise<SharedLibraryUnits> {
  const present = librariesInFiles(unitFiles)
  const built = await hmiLibraryUnits(
    libraries.filter((l) => present.has(l.name)),
    available,
  )
  if (!built.ok) return built
  return {
    ok: true,
    units: built.units,
    unitFiles: withoutLibraryFiles(unitFiles, new Set(built.units.map((u) => u.name))),
  }
}
