import type { PlatformLog } from '@root/middleware/shared/ports/compiler-platform-port'
import type {
  WasmClangRunner,
  WasmLibraryObjectStore,
  WasmObjectStore,
  WasmShippedObjectSource,
} from '@root/middleware/shared/ports/wasm-toolchain-mechanisms'
import type {
  WasmCompileRequest,
  WasmCompileResult,
  WasmLibraryObjectsResult,
} from '@root/middleware/shared/ports/wasm-toolchain-types'

import { compileToWasm, type WasmCompileOptions, type WasmObjectCache } from './compile-to-wasm'
import {
  encodeLibraryObject,
  keepLibraryObjects,
  libraryObjectStoreKind,
  offerLibraryObjects,
  staleEmbeddedLibraries,
} from './library-objects'
import { parseWasmCompileRequest } from './parse-wasm-compile-request'
import { PersistentWasmObjectCache, type StoredWasmObject } from './persistent-object-cache'
import { prepareWasmToolchain, type WasmToolchainReadiness } from './prepare-toolchain'
import { readShippedObjects } from './shipped-objects'
import { WASM_TOOLCHAIN_IDENTITY } from './toolchain-identity'
import { BoundedWasmObjectCache } from './wasm-object-cache'

/** Compiled objects kept for the session, across every caller of the service. */
export const WASM_OBJECT_CACHE_BYTES = 256 * 1024 * 1024
/** Compiled objects kept across sessions in the platform's store. */
export const WASM_STORED_OBJECT_BYTES = 192 * 1024 * 1024

export interface WasmCompileService {
  /**
   * Gets the toolchain's files ready, starting no worker. A success is kept and later calls return it; a failure is
   * not, so the next call tries again.
   */
  prepare(): Promise<WasmToolchainReadiness>
  /** Compiles a request; once no other build is running, it resolves only after the clang worker has ended. */
  compile(request: WasmCompileRequest, log?: PlatformLog): Promise<WasmCompileResult>
  /** Checks a request that crossed a process or worker boundary, then compiles it as `compile` does. */
  compileRequest(value: unknown, log?: PlatformLog): Promise<WasmCompileResult>
  /**
   * Holds the toolchain for `holder` (an open HMI editor) on behalf of `owner` (a page), or lets it go. While anyone
   * holds it the workers stay loaded between builds and may grow past one; once nobody does and no build runs, they end.
   */
  setHeld(holder: string, held: boolean, owner?: string): Promise<void>
  /** Lets go every hold `owner` took, as when its page reloads or closes without letting go. */
  releaseOwner(owner: string): Promise<void>
  /**
   * Compiles a request as `compile` does and gives the library object file (`encodeLibraryObject`) of each tagged
   * unit's object by store kind, for a library build to embed in its archive; given even when the link fails.
   */
  compileLibraryObjects(request: WasmCompileRequest, log?: PlatformLog): Promise<WasmLibraryObjectsResult>
  /** Checks a request that crossed a process boundary, then compiles it as `compileLibraryObjects` does. */
  compileLibraryObjectsRequest(value: unknown, log?: PlatformLog): Promise<WasmLibraryObjectsResult>
}

/** A library object store that keeps nothing. */
const NO_LIBRARY_OBJECTS: WasmLibraryObjectStore = {
  read: () => Promise.resolve(null),
  write: () => Promise.resolve(),
}

const rejected = (error: string): WasmCompileResult => ({
  ok: false,
  error,
  stats: { units: 0, cached: 0 },
  diagnostics: [{ message: error, level: 'error' }],
})

export interface WasmCompileServiceOptions {
  /** Where compiled objects outlive the session. */
  store?: WasmObjectStore
  /** Compiled objects shipped with the application. */
  shipped?: WasmShippedObjectSource
  /** Where each library's compiled objects are kept next to it. */
  libraryObjects?: WasmLibraryObjectStore
  log?: PlatformLog
  /** Identity of the toolchain the runner loads; the pinned one unless a test says otherwise. */
  identity?: string
}

/**
 * The toolchain a platform exposes: one runner, one session cache that outlives its workers, one readiness. Builds in
 * flight share the runner's workers; when the last one ends, whatever its outcome, and nobody holds the toolchain, the
 * runner is released. The cache is filled with the shipped objects and, with a store, the objects of earlier sessions
 * when the toolchain is prepared or a build starts, whichever comes first, and builds wait for it.
 */
export function createWasmCompileService(
  runner: WasmClangRunner,
  options: WasmCompileServiceOptions = {},
): WasmCompileService {
  const { store, shipped, libraryObjects, log, identity = WASM_TOOLCHAIN_IDENTITY } = options
  const memory = new BoundedWasmObjectCache(WASM_OBJECT_CACHE_BYTES)
  const persistent = store
    ? new PersistentWasmObjectCache(memory, store, WASM_STORED_OBJECT_BYTES, (message) =>
        log?.(`Compiled objects could not be stored: ${message}`, 'warning'),
      )
    : null
  const cache: WasmObjectCache = persistent ?? memory
  let readiness: Promise<WasmToolchainReadiness> | null = null
  let restored: Promise<void> | null = null
  let inFlight = 0
  const holders = new Set<string>()
  const holderKey = (holder: string, owner: string | undefined): string =>
    owner === undefined ? `\u0001${holder}` : `${owner}\u0000${holder}`

  const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const seed = async (): Promise<void> => {
    if (!shipped) return
    try {
      for (const { key, entry } of await readShippedObjects(shipped, identity)) memory.set(key, entry)
    } catch (error) {
      log?.(`Compiled objects shipped with the application could not be read: ${reason(error)}`, 'warning')
    }
  }
  const load = async (): Promise<void> => {
    if (!persistent) return
    try {
      await persistent.load(identity)
    } catch (error) {
      log?.(`Compiled objects of earlier sessions could not be read: ${reason(error)}`, 'warning')
    }
  }
  const restore = (): Promise<void> => {
    restored ??= seed().then(load)
    return restored
  }

  const build = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight++
    try {
      await restore()
      return await work()
    } finally {
      inFlight--
      if (inFlight === 0) {
        if (holders.size === 0) await runner.release()
        else runner.retry?.()
      }
    }
  }

  /**
   * Compiles with the objects kept next to the request's libraries and those their archives embed offered to the session
   * cache, then keeps next to each library the object its unit was built with when that is not the one already there.
   * Libraries whose embedded objects went unused are named in the result.
   */
  const compileTracked = async (
    request: WasmCompileRequest,
    compileLog?: PlatformLog,
    reuseLinked = true,
  ): Promise<{ result: WasmCompileResult; used: Map<string, StoredWasmObject> }> => {
    const used = new Map<string, StoredWasmObject>()
    const onObject: NonNullable<WasmCompileOptions['onObject']> = (unit, key, entry) => {
      if (unit.library) used.set(unit.source, { key, entry })
    }
    if (!request.units.some((unit) => unit.library !== undefined))
      return { result: await compileToWasm(request, { runner, cache, log: compileLog, onObject, reuseLinked }), used }
    const objects = libraryObjects ?? NO_LIBRARY_OBJECTS
    const offered = await offerLibraryObjects(
      request.units,
      objects,
      identity,
      ({ key, entry }) => memory.set(key, entry),
      request.libraryObjects,
    )
    const result = await compileToWasm(request, { runner, cache, log: compileLog, onObject, reuseLinked })
    if (!result.ok) return { result, used }
    await keepLibraryObjects(offered, used, objects, identity, (message) => log?.(message, 'warning'))
    const stale = staleEmbeddedLibraries(offered, used)
    return { result: stale.length > 0 ? { ...result, staleLibraryObjects: stale } : result, used }
  }

  const compileWith = async (request: WasmCompileRequest, compileLog?: PlatformLog): Promise<WasmCompileResult> =>
    (await compileTracked(request, compileLog)).result

  /**
   * Compiles and gives, for each tagged unit, the library object file of its object by store kind. Never takes a kept
   * linked module, so a request built before still reports the object of every unit.
   */
  const compileLibraryObjects = async (
    request: WasmCompileRequest,
    compileLog?: PlatformLog,
  ): Promise<WasmLibraryObjectsResult> => {
    const { result, used } = await compileTracked(request, compileLog, false)
    const objects: Record<string, Uint8Array> = {}
    for (const unit of request.units) {
      const object = unit.library ? used.get(unit.source) : undefined
      if (!unit.library || !object) continue
      objects[libraryObjectStoreKind(unit.library)] = await encodeLibraryObject(
        identity,
        unit.library.key,
        object.key,
        object.entry,
      )
    }
    return { result, objects }
  }

  const prepare = (): Promise<WasmToolchainReadiness> => {
    void restore()
    readiness ??= prepareWasmToolchain(runner).then((result) => {
      if (!result.ok) readiness = null
      return result
    })
    return readiness
  }

  const holdersChanged = async (): Promise<void> => {
    runner.setHeld?.(holders.size > 0)
    if (holders.size === 0 && inFlight === 0) await runner.release()
  }

  const setHeld = (holder: string, held: boolean, owner?: string): Promise<void> => {
    const key = holderKey(holder, owner)
    if (held) holders.add(key)
    else holders.delete(key)
    return holdersChanged()
  }

  const releaseOwner = (owner: string): Promise<void> => {
    const prefix = `${owner}\u0000`
    for (const key of [...holders]) if (key.startsWith(prefix)) holders.delete(key)
    return holdersChanged()
  }

  return {
    prepare,
    setHeld,
    releaseOwner,
    compile: (request, compileLog) => build(() => compileWith(request, compileLog)),
    compileLibraryObjects: (request, compileLog) => build(() => compileLibraryObjects(request, compileLog)),
    compileLibraryObjectsRequest: (value, compileLog) =>
      build(() => {
        const parsed = parseWasmCompileRequest(value)
        return parsed.ok
          ? compileLibraryObjects(parsed.request, compileLog)
          : Promise.resolve({ result: rejected(parsed.error), objects: {} })
      }),
    compileRequest: (value, compileLog) =>
      build(() => {
        const parsed = parseWasmCompileRequest(value)
        return parsed.ok ? compileWith(parsed.request, compileLog) : Promise.resolve(rejected(parsed.error))
      }),
  }
}
