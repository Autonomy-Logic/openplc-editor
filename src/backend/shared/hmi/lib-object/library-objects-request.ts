/**
 * The compile request of a widget library's own objects, as its library build embeds them in its archive: its code
 * parts and factory table, generated from the archive and its declared dependencies exactly as every HMI build
 * generates them, so each object's key matches the one a project's build computes.
 */
import { libraryArchiveName } from '@root/middleware/shared/utils/hmi/widget-libraries'

import type { WasmCompileRequest } from '../../../../middleware/shared/ports/wasm-toolchain-types'
import { hmiPreviewFixedFiles, isHmiPreviewSource } from '../preview/build-hmi-preview'
import { HMI_LIBRARY_CXX_FLAGS, hmiLibraryUnits, sharedWidgetLibraries } from './library-unit'

/** The files HMI code compiles against: the HMI sources folder and the STruC++ runtime headers. */
export interface HmiLibraryObjectSources {
  hmiSources: Readonly<Record<string, string | Uint8Array>>
  runtimeHeaders: Readonly<Record<string, string>>
}

export type HmiLibraryObjectsRequest = { ok: true; request: WasmCompileRequest | null } | { ok: false; error: string }

/** Links the library's objects alone: what they reference comes from the HMI build that uses them. */
const LINK_FLAGS = ['-mexec-model=reactor', '-Wl,--allow-undefined']

/**
 * The request compiling the units of `archive` (parsed JSON, without embedded objects) against `dependencies` (the
 * archives its build resolved, verbatim); null when the library declares no widget or has no code.
 */
export async function hmiLibraryObjectsRequest(
  archive: object,
  dependencies: readonly unknown[],
  sources: HmiLibraryObjectSources,
): Promise<HmiLibraryObjectsRequest> {
  const name = libraryArchiveName(archive)
  const { shared, all } = sharedWidgetLibraries([archive, ...dependencies])
  const self = shared.filter((library) => library.name === name)
  if (self.length === 0) return { ok: true, request: null }
  const built = await hmiLibraryUnits(self, all)
  if (!built.ok) return built
  const own = built.units.find((unit) => unit.name === name)
  if (!own) return { ok: true, request: null }
  const decoder = new TextDecoder()
  const hmiSources: Record<string, string> = {}
  for (const [path, content] of Object.entries(sources.hmiSources))
    if (isHmiPreviewSource(path)) hmiSources[path] = typeof content === 'string' ? content : decoder.decode(content)
  const runtimeHeaders: Record<string, string> = {}
  for (const [path, text] of Object.entries(sources.runtimeHeaders))
    runtimeHeaders[path.slice(path.lastIndexOf('/') + 1)] = text
  const files: Record<string, string> = hmiPreviewFixedFiles({ hmiSources, runtimeHeaders })
  for (const unit of built.units) Object.assign(files, unit.files)
  return {
    ok: true,
    request: {
      files,
      units: [...own.units, ...(own.factory ? [own.factory.unit] : [])],
      cxxFlags: [...HMI_LIBRARY_CXX_FLAGS],
      linkFlags: LINK_FLAGS,
      output: 'library.wasm',
    },
  }
}
