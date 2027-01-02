/**
 * Library Project build pipeline — pure orchestration.
 *
 * Sequence of transforms the editor backend runs to produce a
 * `.stlib` archive from a library project on disk:
 *
 *   1. `prepareXmlForLibraryBuild(project, manifest)` — synthesizes
 *      a stub main program / task / instance into a transient
 *      PLCProject (the on-disk project remains untouched) for the ST
 *      transpiler.  A library project declares no program of its own,
 *      and strucpp's verification path assumes one, so the stub is
 *      mandatory.  Its body is non-empty for
 *      readability only — the transpiler stopped refusing empty POUs
 *      in DOPE-650.
 *
 *   2. *(the in-process ST transpiler runs on the project and
 *      produces `program.st`.)*
 *
 *   3. `libraryBuildFromTranspiledSt(programSt, knownPous, manifest)`
 *      — splits `program.st` per-POU via the shared splitter, drops
 *      the synthetic main, runs strucpp's `compileStlib` against
 *      the remaining sources + the parsed manifest, and returns
 *      the archive blob + serialized bytes ready for `.stlib`
 *      write-out.
 *
 * Everything here is pure: no fs, no spawn, no electron.  The
 * Electron compiler module and the web backend service both
 * consume this same orchestration.
 */

import type { PLCProject, PLCProjectData } from '@root/backend/shared/types/PLC/open-plc'
import { checkPathId } from '@root/backend/shared/utils/path-safety'
import { type KnownPou, splitProgramSt } from '@root/backend/shared/utils/PLC/split-program-st'
import { hmiFixedDrawCalls } from '@root/middleware/shared/utils/hmi/widget-draw-checks'

import { loadHmiWidgetLibraries } from '../hmi/lib/widget-libraries'
import { completeCompositeWidgets } from '../hmi/unit/generate-hmi-unit'
import { compileStlib, type CompileStlibError, type CompileStlibSource } from './compile-stlib'
import { buildKnownPous } from './program-build-helpers'

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

/**
 * Result of parsing a `library.json` blob.  Either a structured
 * manifest the build can consume, or a list of validation errors
 * suitable for surfacing in the editor console.
 */
export type ManifestParseResult = { ok: true; manifest: LibraryBuildManifest } | { ok: false; errors: string[] }

/**
 * Narrow surface of the strucpp library manifest that the build
 * pipeline reads.  Mirrors the schema-required fields; optional
 * authoring fields (description, displayName, headers, sourceFiles,
 * etc.) pass through opaquely in `extra`.
 */
export interface LibraryBuildManifest {
  name: string
  version: string
  namespace: string
  /** Whatever else was in the JSON.  Forwarded to strucpp's
   *  compileStlib via the spread in `composeStlibInputs`, so
   *  upstream additions don't require an editor change. */
  extra: Record<string, unknown>
}

/**
 * Parse + validate a `library.json` blob.  Returns either the
 * structured manifest or a list of human-readable errors the editor
 * console can render through the existing diagnostic pipeline.
 *
 * Strucpp itself validates manifests during compile, but doing it
 * here lets the build fail early when the manifest
 * is obviously broken — saves wasted transpile work on every
 * mis-edited save.
 */
function parseLibraryManifest(json: string): ManifestParseResult {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (err) {
    return {
      ok: false,
      errors: [`library.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ['library.json must be a JSON object'] }
  }
  const obj = raw as Record<string, unknown>
  const errors: string[] = []

  // `manifest.name` doubles as the on-disk archive filename and the
  // identifier the library manager validates with `validatePathId`
  // at install time.  Run the SAME check here so an invalid name
  // (e.g. one with spaces) fails the build instead of producing a
  // `.stlib` that the library manager would later refuse to install.
  const nameError = checkPathId(obj.name, 'manifest.name')
  if (nameError) {
    errors.push(nameError)
  }
  if (typeof obj.version !== 'string' || obj.version.length === 0) {
    errors.push('manifest.version must be a non-empty string')
  }
  if (typeof obj.namespace !== 'string' || obj.namespace.length === 0) {
    errors.push('manifest.namespace must be a non-empty string')
  } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(obj.namespace)) {
    errors.push(
      `manifest.namespace must be a valid C++ identifier (letters, digits, underscore; cannot start with a digit). Got: ${JSON.stringify(obj.namespace)}`,
    )
  }

  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    manifest: {
      name: obj.name as string,
      version: obj.version as string,
      namespace: obj.namespace as string,
      extra: obj,
    },
  }
}

// ---------------------------------------------------------------------------
// Stub program — makes the ST transpiler accept a programless library project
// ---------------------------------------------------------------------------

/**
 * Names of the synthetic program / task / instance the library
 * pipeline injects.  The program is literally named `main` because
 * the transpiler's "requires a main POU" guard looks for a
 * `type === 'program'` POU of that name.  Library projects forbid the user from
 * creating program POUs (see `projectCapabilities.hasPrograms`), so
 * the stub can never collide with a real `main` program.  Task and
 * instance names are unambiguous strings — they never leave memory.
 */
const STUB_PROGRAM_NAME = 'main'
const STUB_TASK_NAME = '__openplc_library_stub_task__'
const STUB_INSTANCE_NAME = '__openplc_library_stub_instance__'

/**
 * Build a transient PLCProject with a stub main program added on
 * top of the library's POUs / data types.  The stub satisfies
 * strucpp's main-program assumption in the verification path.  Caller
 * drops the stub's per-POU output before handing the remaining
 * sources to compileStlib.
 *
 * The body (`LocalVar := 3;`) is a deliberate no-op rather than an
 * empty one: an empty POU compiles fine since DOPE-650, but a stub
 * that reads as a stub is easier to recognise if it ever leaks into
 * output the user sees.
 */
function stubProgramFor(project: PLCProject): PLCProject {
  return {
    meta: project.meta,
    data: {
      ...project.data,
      pous: [
        ...project.data.pous,
        {
          type: 'program',
          data: {
            name: STUB_PROGRAM_NAME,
            language: 'st',
            variables: [
              {
                name: 'LocalVar',
                class: 'local',
                type: { definition: 'base-type', value: 'INT' },
                location: '',
                documentation: '',
                debug: false,
              },
            ],
            documentation: '',
            body: { language: 'st', value: 'LocalVar := 3;' },
          },
        },
      ],
      configuration: {
        resource: {
          ...project.data.configuration.resource,
          tasks: [
            ...project.data.configuration.resource.tasks,
            { name: STUB_TASK_NAME, triggering: 'Cyclic', interval: 'T#100ms', priority: 1 },
          ],
          instances: [
            ...project.data.configuration.resource.instances,
            { name: STUB_INSTANCE_NAME, program: STUB_PROGRAM_NAME, task: STUB_TASK_NAME },
          ],
        },
      },
    } as PLCProjectData,
  }
}

/**
 * Synthetic filename the splitter emits for the stub program.  The
 * splitter writes its file keys using the caller-side POU name
 * verbatim (case preserved), so this matches what `splitProgramSt`
 * returns regardless of how the transpiler upper-cases identifiers in the
 * monolithic ST output.  Caller drops this entry before feeding the
 * rest to compileStlib.
 */
const STUB_SPLIT_FILENAME = `${STUB_PROGRAM_NAME}.st`
const CONFIG_SPLIT_FILENAME = '_config.st'
const GLOBALS_SPLIT_FILENAME = '_globals.st'
const RESOURCE_HEADER = /^RESOURCE\s+\S+\s+ON\b/i
const END_CONFIGURATION_LINE = /^END_CONFIGURATION\b/i

// ---------------------------------------------------------------------------
// Stage 1: pre-transpile (pure)
// ---------------------------------------------------------------------------

export interface PrepareXmlResult {
  /** Stubbed project data — passes directly into the JSON-fed
   *  transpiler via `port.transpileToSt({ projectData })`.  The
   *  stub adds a synthesised `main` program so the transpiler's
   *  "requires a main POU" check passes. */
  projectData: PLCProject['data']
  /** POU list the splitter needs to slice the transpiler output.
   *  Includes the stub so the splitter recognises and emits a slice
   *  for it — caller then drops that slice. */
  knownPous: KnownPou[]
  /** Manifest the second stage reads, parsed here so a malformed
   *  manifest bails BEFORE the transpile step. */
  manifest: LibraryBuildManifest
  declaredGlobals: string[]
}

export type PrepareXmlOutcome = PrepareXmlResult | { error: string }

/**
 * Stage 1.  Validates the manifest and returns the stubbed project
 * data the JSON transpiler consumes (plus the POU list the splitter
 * needs).  The "stub" adds a synthesised `main` program so the
 * transpiler's "requires a main POU" guard passes — the caller drops
 * the stub's slice from the splitter output downstream.  Returns
 * `{error}` when the manifest fails validation.
 */
export function prepareXmlForLibraryBuild(project: PLCProject, manifestJson: string): PrepareXmlOutcome {
  const parsed = parseLibraryManifest(manifestJson)
  if (!parsed.ok) {
    return { error: `library.json is invalid:\n${parsed.errors.map((e) => `  • ${e}`).join('\n')}` }
  }

  const stubbed = stubProgramFor(project)

  const knownPous: KnownPou[] = buildKnownPous(stubbed.data.pous, stubbed.data.sfcBlocks)

  const declaredGlobals = [
    ...project.data.configuration.resource.globalVariables.map((variable) => variable.name),
    ...(project.data.globalVariableLists ?? []).filter((list) => list.variables.length > 0).map((list) => list.name),
  ]

  return { projectData: stubbed.data, knownPous, manifest: parsed.manifest, declaredGlobals }
}

// ---------------------------------------------------------------------------
// Stage 2: post-transpile (pure)
// ---------------------------------------------------------------------------

export interface LibraryBuildResult {
  /** True only when strucpp succeeded.  When false `errors` carries
   *  the diagnostics — same shape strucpp emits, so the editor's
   *  existing console-rendering pipeline displays them. */
  success: boolean
  /** Strucpp archive object.  Opaque here; the Electron writer
   *  (Phase 7) JSON-serialises it to the `.stlib` file. */
  archive?: unknown
  /** Compile errors (manifest validation errors are surfaced in
   *  Stage 1, not here). */
  errors: CompileStlibError[]
}

/**
 * Auxiliary inputs the Electron caller supplies alongside the
 * transpiled ST.  All optional — the build still produces a valid
 * `.stlib` without them, just without the bells:
 *
 *   - `pouDocs` — POU name (case-insensitive) → user-authored
 *     documentation text.  Pulled from each POU's editor
 *     "Description" field and stamped onto the corresponding
 *     `manifest.functions[]` / `functionBlocks[]` / `types[]` entry
 *     so authors don't have to duplicate help text in `library.json`.
 *
 *   - `dependencyArchives` — full strucpp archives of the libraries
 *     the project uses (bundled and listed), loaded by the platform.
 *     Passed to `compileStlib` so cross-library symbol resolution
 *     works (a library that uses an OSCAT FB needs OSCAT's archive
 *     visible during compile).  Opaque shape — strucpp owns it, and
 *     records in the archive's `dependencies` those the code uses.
 */
/**
 * One native (C/C++, Python) library source, exactly as the author wrote it.
 *
 * Handed straight to `compileStlib` alongside the ST sources. Strucpp routes
 * by extension: it recovers the interface from the file's ST header, emits no
 * chunk, and carries the file verbatim in the archive. The consumer re-derives
 * the native bridge at its own build time, which is what keeps a published
 * library working across bridge revisions — see
 * `backend/shared/library/inject-library-blocks.ts`.
 *
 * The editor's own lowering of these POUs (the `generateCppSTCode` /
 * Python-bridge ST that `preprocessPous` produces) is deliberately kept OUT of
 * the archive: shipping it would freeze the building editor's bridge ABI into
 * every library built with it.
 */
export interface LibraryNativeSource {
  /** File name as authored, e.g. `TCP_CLIENT.cpp`. The extension is how
   *  strucpp decides the block's language, so it must be preserved. */
  fileName: string
  /** The whole authored file: ST header (`FUNCTION_BLOCK` + `VAR_*` blocks)
   *  followed by the native body. */
  source: string
}

export interface LibraryBuildAux {
  pouDocs?: Record<string, string>
  /** HMI widget blocks of the library project, each a whole `FUNCTION_BLOCK` source named after its block. */
  widgetSources?: ReadonlyArray<{ name: string; source: string }>
  dependencyArchives?: unknown[]
  /** Verbatim C/C++ and Python sources from the library's project,
   *  passed through to `compileStlib` next to the ST. Their lowered
   *  bridge ST is filtered out of the strucpp input in exchange —
   *  see `LibraryNativeSource`. */
  nativeSources?: LibraryNativeSource[]
  declaredGlobals?: string[]
}

/** A header `library.json` declares: a bare name, or a name with the API version the library's code calls. */
type DeclaredHeader = string | { name: string; version?: string }

const isDeclaredHeader = (value: unknown): value is DeclaredHeader =>
  typeof value === 'string' ||
  (typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    (!('version' in value) || typeof value.version === 'string'))

/**
 * The headers the library's own `{external}` code includes, as `library.json` declares them (`headers`), in
 * `compileStlib`'s form; undefined when it declares none.
 */
function declaredHeaders(manifest: LibraryBuildManifest): Array<{ name: string; version?: string }> | undefined {
  const { headers } = manifest.extra
  if (!Array.isArray(headers) || headers.length === 0) return undefined
  return headers.filter(isDeclaredHeader).map((h) => (typeof h === 'string' ? { name: h } : h))
}

/**
 * Stage 2.  Given the transpiler's monolithic `program.st`, the POU
 * inventory from Stage 1, and the parsed manifest: split program.st
 * per-POU, drop the stub, hand the remaining sources to strucpp's
 * compileStlib.
 *
 * Failure modes return `{success: false, errors}` rather than
 * throwing — same convention compileStlib uses, so editor consumers
 * funnel through one diagnostic pipeline.
 *
 * `aux` carries opt-in metadata the resulting archive's manifest is
 * post-processed with — description, displayName, per-POU docs,
 * dependency list.  Omitted entirely for unit tests that don't care
 * about manifest decoration.
 */
export function libraryBuildFromTranspiledSt(
  programSt: string,
  knownPous: KnownPou[],
  manifest: LibraryBuildManifest,
  aux?: LibraryBuildAux,
): LibraryBuildResult {
  const split = splitProgramSt(programSt, knownPous)
  if (!split) {
    return {
      success: false,
      errors: [{ message: 'Could not split program.st into per-POU files (no POUs detected).' }],
    }
  }

  // Build the strucpp input list.  Drops:
  //
  //   - The stub program's `.st` file (the library doesn't ship
  //     the stub).
  //   - `_config.st` (the transpiler's CONFIGURATION block references the
  //     stub program, which we've just removed — leaving it in
  //     causes strucpp to emit "Unknown program type 'MAIN'"
  //     diagnostics).
  //   - Every per-POU file whose source POU was originally a C/C++ or
  //     Python function block.  See `LibraryNativeSource`.
  //
  // Drop the per-POU file for every native block; the authored source goes
  // to strucpp instead, below. See `LibraryNativeSource`.
  const nativeStFilenames = new Set((aux?.nativeSources ?? []).map((n) => `${nativeStem(n.fileName)}.st`))
  const configSt = split.files.get(CONFIG_SPLIT_FILENAME)
  const configGlobals = configSt === undefined ? null : configurationGlobalsSection(configSt)
  const topLevelGlobals = split.files.get(GLOBALS_SPLIT_FILENAME)
  const sources: CompileStlibSource[] = []
  for (const [fileName, source] of split.files.entries()) {
    if (fileName === STUB_SPLIT_FILENAME) continue
    if (nativeStFilenames.has(fileName)) continue
    if (fileName === CONFIG_SPLIT_FILENAME) {
      if (configGlobals !== null && topLevelGlobals === undefined) {
        sources.push({ fileName: GLOBALS_SPLIT_FILENAME, source: configGlobals, category: 'globals' })
      }
      continue
    }
    if (fileName === GLOBALS_SPLIT_FILENAME && configGlobals !== null) {
      sources.push({ fileName, source: `${source}\n${configGlobals}`, category: 'globals' })
      continue
    }
    sources.push({
      fileName,
      source,
      category: inferCategory(fileName),
    })
  }

  // Nothing to ship at all?  A library project may legitimately be opened
  // fresh, before the user has added any symbols.  Refuse with a clear
  // message rather than producing an empty `.stlib`.
  //
  // Native blocks count as real content: a library of nothing but C/C++ or
  // Python FBs is useful, and strucpp handles an ST-empty input set — it
  // recovers each block's interface from its ST header and emits no chunk.
  const hasRealSources = sources.some((s) => s.fileName !== GLOBALS_SPLIT_FILENAME)
  const nativeSources = aux?.nativeSources ?? []
  // Widget blocks made of parts get their generated methods, as in a project's HMI build.
  const writtenWidgets = aux?.widgetSources ?? []
  const widgetLibraries = writtenWidgets.length > 0 ? loadHmiWidgetLibraries(aux?.dependencyArchives ?? []) : null
  const completedWidgets = widgetLibraries
    ? completeCompositeWidgets(
        writtenWidgets,
        widgetLibraries.catalog,
        widgetLibraries.libraries.map((l) => l.archive),
        split.files.get('_types.st') ?? '',
      )
    : { sources: [], errors: [] }
  const widgetSources = completedWidgets.sources.map((w) => ({ fileName: `${w.name}.st`, source: w.source }))
  if (!hasRealSources && nativeSources.length === 0 && widgetSources.length === 0) {
    return {
      success: false,
      errors: [
        {
          message:
            'Library has no functions, function blocks, or data types to compile.  Add at least one before building.',
        },
      ],
    }
  }

  const drawErrors = [
    ...completedWidgets.errors.map((e) => ({ message: e.message, file: `${e.file}.st` })),
    ...(aux?.widgetSources ?? []).flatMap((w) =>
      hmiFixedDrawCalls(w.source).map((f) => ({ message: f.message, line: f.line, file: `${w.name}.st` })),
    ),
  ]
  if (drawErrors.length > 0) return { success: false, errors: drawErrors }

  const headers = declaredHeaders(manifest)
  // Native sources ride in the same input array; strucpp routes on the file
  // extension.  Appended after the ST so `sourceFiles` ordering stays stable.
  const compileRes = compileStlib([...sources, ...widgetSources, ...nativeSources.map((n) => ({ ...n }))], {
    name: manifest.name,
    version: manifest.version,
    namespace: manifest.namespace,
    ...(headers ? { headers } : {}),
    ...(aux?.dependencyArchives && aux.dependencyArchives.length > 0 ? { dependencies: aux.dependencyArchives } : {}),
  })

  // Post-process the resulting archive with metadata strucpp's
  // `compileStlib` doesn't accept as an option — description,
  // displayName, per-POU documentation, and the dependency list.
  // The archive is JSON-serialised verbatim to disk, so mutating
  // it here is the cleanest place to inject editor-side metadata
  // without introducing a second strucpp pass.
  if (compileRes.success && compileRes.archive) {
    const undeclared = undeclaredExports(compileRes.archive, knownPous, aux)
    if (undeclared.length > 0) {
      return { success: false, archive: undefined, errors: undeclared }
    }
    decorateArchive(compileRes.archive, manifest, aux)
  }

  return {
    success: compileRes.success,
    archive: compileRes.archive,
    errors: compileRes.errors ?? [],
  }
}

function nativeStem(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '')
}

function configurationGlobalsSection(configSt: string): string | null {
  const lines = configSt.split('\n')
  const trimmed = lines.map((line) => line.trim())
  const resourceIdx = trimmed.findIndex((line) => RESOURCE_HEADER.test(line))
  const limit = resourceIdx !== -1 ? resourceIdx : trimmed.findIndex((line) => END_CONFIGURATION_LINE.test(line))
  const head = trimmed.slice(0, limit === -1 ? trimmed.length : limit)
  const first = head.findIndex((line) => line.startsWith('VAR_GLOBAL'))
  const last = head.lastIndexOf('END_VAR')
  if (first === -1 || last < first) return null
  return lines.slice(first, last + 1).join('\n') + '\n'
}

type ExportListKey = 'functions' | 'functionBlocks' | 'globals'

type ArchivePart = 'archive' | 'manifest' | `manifest.${ExportListKey}`

interface ExportedSymbol {
  name: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isExportedSymbol(value: unknown): value is ExportedSymbol {
  return isRecord(value) && typeof value.name === 'string'
}

function readExportList(value: unknown): ExportedSymbol[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isExportedSymbol)) return null
  return value
}

function malformedArchivePart(part: ArchivePart): CompileStlibError {
  return {
    message: `Library build refused: the built library has a malformed "${part}", so its exports cannot be checked.`,
  }
}

function undeclaredExports(
  archive: unknown,
  knownPous: KnownPou[],
  aux: LibraryBuildAux | undefined,
): CompileStlibError[] {
  if (!isRecord(archive)) return [malformedArchivePart('archive')]
  const exported = archive.manifest
  if (!isRecord(exported)) return [malformedArchivePart('manifest')]

  const declaredFunctions = new Set(
    knownPous.filter((pou) => pou.kind === 'FUNCTION').map((pou) => pou.name.toLowerCase()),
  )
  const declaredFunctionBlocks = new Set([
    ...knownPous.filter((pou) => pou.kind === 'FUNCTION_BLOCK').map((pou) => pou.name.toLowerCase()),
    ...(aux?.nativeSources ?? []).map((n) => nativeStem(n.fileName).toLowerCase()),
    ...(aux?.widgetSources ?? []).map((w) => w.name.toLowerCase()),
  ])
  const declaredGlobals = new Set((aux?.declaredGlobals ?? []).map((name) => name.toLowerCase()))

  const checks: Array<[ExportListKey, string, Set<string>]> = [
    ['functions', 'function', declaredFunctions],
    ['functionBlocks', 'function block', declaredFunctionBlocks],
    ['globals', 'global', declaredGlobals],
  ]
  const malformed: CompileStlibError[] = []
  const refused: CompileStlibError[] = []
  for (const [key, kind, declared] of checks) {
    const entries = readExportList(exported[key])
    if (entries === null) {
      malformed.push(malformedArchivePart(`manifest.${key}`))
      continue
    }
    refused.push(
      ...entries
        .filter((entry) => !declared.has(entry.name.toLowerCase()))
        .map((entry) => ({
          message: `Library build refused: the built library would export the ${kind} "${entry.name}", which the library project does not declare.`,
        })),
    )
  }
  return malformed.length > 0 ? malformed : refused
}

/**
 * Stamp editor-side metadata onto a strucpp-produced `.stlib`
 * archive in place.  Same shape strucpp's archive writer expects,
 * just with the optional fields filled in:
 *
 *   - `manifest.description` / `manifest.displayName` from the
 *     user's `library.json` (`extra`).
 *   - `manifest.functions[i].documentation` / functionBlocks /
 *     types from the editor's POU "Description" fields, matched
 *     case-insensitively by name.
 */
function decorateArchive(archive: unknown, manifest: LibraryBuildManifest, aux: LibraryBuildAux | undefined): void {
  const arch = archive as {
    manifest?: {
      description?: string
      displayName?: string
      functions?: Array<{ name: string; documentation?: string }>
      functionBlocks?: Array<{ name: string; documentation?: string }>
      types?: Array<{ name: string; documentation?: string }>
    }
  }
  if (!arch.manifest) return

  const extra = manifest.extra
  if (typeof extra.description === 'string' && extra.description.length > 0) {
    arch.manifest.description = extra.description
  }
  if (typeof extra.displayName === 'string' && extra.displayName.length > 0) {
    arch.manifest.displayName = extra.displayName
  }

  if (aux?.pouDocs) {
    // Strucpp upper-cases POU names in the emitted manifest;
    // editor-side names preserve the user's casing.  Normalise both
    // sides to lowercase for the join.
    const docsByLower = new Map<string, string>()
    for (const [name, doc] of Object.entries(aux.pouDocs)) {
      if (doc && doc.length > 0) docsByLower.set(name.toLowerCase(), doc)
    }
    const lookup = (name: string): string | undefined => docsByLower.get(name.toLowerCase())
    for (const entry of arch.manifest.functions ?? []) {
      const doc = lookup(entry.name)
      if (doc) entry.documentation = doc
    }
    for (const entry of arch.manifest.functionBlocks ?? []) {
      const doc = lookup(entry.name)
      if (doc) entry.documentation = doc
    }
    for (const entry of arch.manifest.types ?? []) {
      const doc = lookup(entry.name)
      if (doc) entry.documentation = doc
    }
  }
}

/**
 * Tag each split filename with the category strucpp uses for
 * grouping.  Inferred from the splitter's naming convention — see
 * `_types.st` / `_globals.st` in `split-program-st.ts`.  `_config.st`
 * is filtered out upstream, so it never reaches this helper and
 * intentionally has no case.
 */
function inferCategory(fileName: string): string | undefined {
  if (fileName === '_types.st') return 'data-type'
  if (fileName === '_globals.st') return 'globals'
  // POU files are tagged by their suffix-less name; strucpp uses
  // this to group functions vs function-blocks in the manifest, but
  // accepts `undefined` and falls back to detecting from the body.
  return undefined
}

// Exposed for test ergonomics only — keeps the stub-name constants
// and pipeline helpers that aren't part of the public API reachable
// from test code without leaking them as importable symbols for
// production callers.
export const __TESTING__ = {
  STUB_PROGRAM_NAME,
  STUB_TASK_NAME,
  STUB_INSTANCE_NAME,
  STUB_SPLIT_FILENAME,
  parseLibraryManifest,
  stubProgramFor,
}
