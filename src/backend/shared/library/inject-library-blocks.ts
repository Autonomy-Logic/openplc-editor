// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Graft library-supplied C/C++ and Python function blocks into a consumer
 * project's POU list, immediately before `preprocessPous` runs.
 *
 * This module lives in `backend/shared/` and is therefore byte-identical
 * between openplc-editor and openplc-web.  The graft used to exist only as a
 * private helper inside the editor's compiler adapter, which meant web never
 * performed it and library C/C++ blocks silently failed to compile there.
 * Nothing about it is platform-specific — only *reading* the archives is (IPC
 * on desktop, HTTP on web) — so the archives arrive as an argument and the
 * decision-making lives here, once.
 *
 * ## Why a graft rather than linking a compiled chunk
 *
 * Strucpp compiles ST/IL into the archive's `chunks`, and a consumer links
 * those directly — that is how ordinary IEC library blocks work, and they need
 * none of this.  C/C++ and Python blocks are different: strucpp deliberately
 * does not compile them.  It recovers their interface from the ST header every
 * such file carries, marks the manifest entry `implementation: 'cpp' |
 * 'python'`, emits no chunk, and ships the authored file verbatim in
 * `archive.sources`.
 *
 * The consumer therefore re-derives the native bridge at *its* build time,
 * with whatever transformation that editor version implements.  A library
 * published today keeps working when the C++/Python bridge changes, because
 * the transformation is applied live rather than frozen into the archive.
 * Were the lowered ST stored instead, every previously published library would
 * break on the next bridge change until rebuilt.
 *
 * ## Naming
 *
 * The synthesized POU takes the block's own name, unprefixed — the same name
 * the library tree offers and the same name `resolveFunctionBlockPins` looks
 * up.  There is exactly one name for a library block across the whole system;
 * an earlier `<library>__<block>` qualification here was a namespace nothing
 * else spoke, which left the graphical editors unable to resolve the block
 * they had just inserted.
 *
 * A block whose name collides with one of the project's own POUs is skipped,
 * matching the precedence the variables parser and the pin resolver already
 * apply: the project's definition wins.  Builds go through
 * {@link graftLibraryBlocks}, which reports such a POU as an error first
 * ({@link findLibraryBlockNameClashes}), so the skip only keeps this function
 * total for direct callers.
 *
 * Symbol-level names inside the synthesized POU (the `<NAME>_VARS` struct, the
 * `<name>_setup` / `<name>_loop` functions) follow automatically, because
 * `generateCppSTCode`, `generateCBlocksHeader` and `generateCBlocksCode` all
 * derive their names from `pou.name`.
 */

import { parseHybridPouFromString } from '../../../frontend/utils/PLC/pou-text-parser'
import type { StlibArchiveDTO } from '../../../middleware/shared/ports/library-port'
import type { PLCPou, PLCProjectData } from '../../../middleware/shared/ports/types'

/** One native block an archive ships, resolved to its authored source. */
type ResolvedNativeBlock = {
  libraryName: string
  blockName: string
  language: 'cpp' | 'python'
  /** The authored file, verbatim — ST header plus native body. */
  source: string
}

/** The POUs {@link injectLibraryBlocks} synthesized, so a clash check run on grafted data never reports them. */
const injectedStubs = new WeakSet<PLCPou>()

/**
 * Every native block an *enabled* library ships, paired with its source.
 *
 * A manifest entry whose `sourceFile` is missing from `archive.sources` is
 * skipped here and reported by `findLibrariesMissingNativeSources`, so the
 * caller can fail the build naming the library rather than letting the compile
 * die later on an undefined type.
 */
function resolveNativeBlocks(
  projectData: PLCProjectData,
  archives: StlibArchiveDTO[],
): { blocks: ResolvedNativeBlock[]; librariesMissingSource: string[] } {
  const blocks: ResolvedNativeBlock[] = []
  const librariesMissingSource = new Set<string>()

  if (!projectData.libraries || projectData.libraries.length === 0) {
    return { blocks, librariesMissingSource: [] }
  }
  const enabledNames = new Set(projectData.libraries.map((ref) => ref.name))

  for (const archive of archives) {
    const libraryName = archive.manifest?.name
    if (!libraryName || !enabledNames.has(libraryName)) continue

    const sourceByFile = new Map((archive.sources ?? []).map((s) => [s.fileName, s.source]))

    for (const entry of archive.manifest.functionBlocks ?? []) {
      if (!entry.implementation) continue
      const source = entry.sourceFile === undefined ? undefined : sourceByFile.get(entry.sourceFile)
      if (source === undefined || source.trim() === '') {
        librariesMissingSource.add(libraryName)
        continue
      }
      blocks.push({
        libraryName,
        blockName: entry.name,
        language: entry.implementation,
        source,
      })
    }
  }

  return { blocks, librariesMissingSource: [...librariesMissingSource] }
}

/**
 * Graft the native blocks of every *enabled* library into
 * `projectData.pous`.
 *
 * Returns the input unchanged (same reference) when the project enables no
 * libraries or none of them ship native blocks, so callers can apply this
 * unconditionally on every compile path without paying a clone.
 *
 * Only archives whose manifest name appears in `projectData.libraries`
 * contribute — an installed-but-not-enabled library must not leak its blocks
 * into the build.
 *
 * The authored file is parsed by `parseHybridPouFromString`, the same function
 * that reads a native POU off disk.  Interface, body and documentation are
 * therefore derived exactly as they are for a user-authored block: one parser,
 * one representation, nothing for the archive to hold stale.
 */
export function injectLibraryBlocks(projectData: PLCProjectData, archives: StlibArchiveDTO[]): PLCProjectData {
  const { blocks } = resolveNativeBlocks(projectData, archives)
  if (blocks.length === 0) return projectData

  // The project's own POUs win a name clash, so a library block that collides
  // with one is left out rather than shadowing it.
  const takenNames = new Set(projectData.pous.map((pou) => pou.name.toUpperCase()))

  const synthesized: PLCPou[] = []
  for (const block of blocks) {
    if (takenNames.has(block.blockName.toUpperCase())) continue
    let parsed: PLCPou
    try {
      parsed = parseHybridPouFromString(block.source, block.language, 'function-block')
    } catch {
      // A block whose header the parser rejects is skipped rather than
      // aborting the build: the consumer's compile then fails on the
      // undefined type, which names the block the user actually referenced.
      continue
    }
    takenNames.add(block.blockName.toUpperCase())
    const stub: PLCPou = { ...parsed, name: block.blockName, pouType: 'function-block' }
    injectedStubs.add(stub)
    synthesized.push(stub)
  }

  if (synthesized.length === 0) return projectData
  return { ...projectData, pous: [...projectData.pous, ...synthesized] }
}

/**
 * Names of enabled libraries that declare native blocks whose source is
 * missing from the archive.
 *
 * A `.stlib` may legitimately omit ST sources (published closed-source)
 * because strucpp already compiled those into `chunks`.  Native blocks have no
 * chunk — their source *is* the deliverable — so strucpp keeps them even under
 * `--no-source`.  An archive that lacks them is malformed or was truncated in
 * transit; callers surface this naming the library, rather than letting the
 * compile fail later with an undefined-type diagnostic that points nowhere
 * useful.
 */
export function findLibrariesMissingNativeSources(projectData: PLCProjectData, archives: StlibArchiveDTO[]): string[] {
  return resolveNativeBlocks(projectData, archives).librariesMissingSource
}

const POU_KEYWORD: Record<PLCPou['pouType'], string> = {
  program: 'PROGRAM',
  function: 'FUNCTION',
  'function-block': 'FUNCTION_BLOCK',
}

/**
 * One error line per project POU that has the name of a C/C++ or Python block of an enabled library, e.g.
 * `FUNCTION_BLOCK 'X' has the name of a function block of library 'Y'; rename it.`
 *
 * STruC++ accepts a project FUNCTION_BLOCK named like such a block, because that is how the stub
 * {@link injectLibraryBlocks} adds reaches it; a user's own POU of that name would otherwise build silently in
 * place of the library block. The stubs `injectLibraryBlocks` synthesized are never reported. Names compare
 * case-insensitively; a POU is reported once, against the first enabled library that ships the name.
 */
export function findLibraryBlockNameClashes(projectData: PLCProjectData, archives: StlibArchiveDTO[]): string[] {
  const { blocks } = resolveNativeBlocks(projectData, archives)
  if (blocks.length === 0) return []
  const libraryByName = new Map<string, string>()
  for (const block of blocks) {
    const key = block.blockName.toUpperCase()
    if (!libraryByName.has(key)) libraryByName.set(key, block.libraryName)
  }
  const errors: string[] = []
  for (const pou of projectData.pous) {
    if (injectedStubs.has(pou)) continue
    const libraryName = libraryByName.get(pou.name.toUpperCase())
    if (libraryName === undefined) continue
    errors.push(
      `${POU_KEYWORD[pou.pouType]} '${pou.name}' has the name of a function block of library '${libraryName}'; rename it.`,
    )
  }
  return errors
}

/**
 * The library graft every build path runs before `preprocessPous`: fails when an enabled library ships native
 * blocks without their source ({@link findLibrariesMissingNativeSources}) or when a project POU has the name of one
 * of its native blocks ({@link findLibraryBlockNameClashes}), otherwise returns {@link injectLibraryBlocks}'s result.
 */
export function graftLibraryBlocks(
  projectData: PLCProjectData,
  archives: StlibArchiveDTO[],
): { projectData: PLCProjectData } | { error: string } {
  const missing = findLibrariesMissingNativeSources(projectData, archives)
  if (missing.length > 0) {
    return {
      error:
        `These libraries ship C/C++ or Python blocks without their source, so they cannot be built: ${missing.join(', ')}. ` +
        'Reinstall them from a build that includes sources.',
    }
  }
  const clashes = findLibraryBlockNameClashes(projectData, archives)
  if (clashes.length > 0) return { error: clashes.join('\n') }
  return { projectData: injectLibraryBlocks(projectData, archives) }
}
