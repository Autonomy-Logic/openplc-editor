/**
 * Compiles the embedded objects of a widget library's archive, as a library build embeds them and as an installed
 * library's are rebuilt when they were made by another toolchain.
 */
import type { PlatformLog } from '../../../../middleware/shared/ports/compiler-platform-port'
import type { HmiLibraryObjectsPort } from '../../../../middleware/shared/ports/library-build-port'
import { type EmbeddedLibraryObjects, encodeEmbeddedObjects } from '../../wasm-toolchain/embedded-library-objects'
import { libraryObjectStoreKind } from '../../wasm-toolchain/library-objects'
import { hmiLibraryObjectsRequest } from './library-objects-request'

export type CompiledEmbeddedObjects =
  | { ok: true; embedded: EmbeddedLibraryObjects | null }
  | { ok: false; error: string }

/**
 * The embedded objects field of `archive` (parsed JSON, without embedded objects) built against `dependencies` by
 * `compiler`; null embedded objects when the library declares no widget. Fails when a unit gives no object.
 */
export async function compileEmbeddedHmiObjects(
  archive: object,
  dependencies: readonly unknown[],
  compiler: HmiLibraryObjectsPort,
  log: PlatformLog,
): Promise<CompiledEmbeddedObjects> {
  const [hmiSources, runtimeHeaders] = await Promise.all([compiler.readHmiSources(), compiler.readRuntimeHeaders()])
  const planned = await hmiLibraryObjectsRequest(archive, dependencies, { hmiSources, runtimeHeaders })
  if (!planned.ok) return planned
  if (!planned.request) return { ok: true, embedded: null }
  log('Precompiling the HMI widgets for the screen preview...', 'info')
  const { result, objects } = await compiler.compileLibraryObjects(planned.request, log)
  const missing = planned.request.units.some(
    (unit) => unit.library && objects[libraryObjectStoreKind(unit.library)] === undefined,
  )
  if (missing) return { ok: false, error: result.ok ? 'some units gave no object' : result.error }
  return { ok: true, embedded: await encodeEmbeddedObjects(objects) }
}
