/** @jest-environment node */
import { describe, expect, it } from '@jest/globals'

import {
  decodeEmbeddedObject,
  EMBEDDED_OBJECT_MAX_BYTES,
  EMBEDDED_OBJECTS_FIELD,
  encodeEmbeddedObjects,
  splitEmbeddedObjects,
  withEmbeddedObjects,
} from '../embedded-library-objects'
import { createWasmCompileService } from '../wasm-compile-service'
import { FakeRunner } from './fixtures/fake-runner'

describe('embedded library objects', () => {
  it('gives back each file it encoded', async () => {
    const files = { hmi: new Uint8Array([1, 2, 3, 250]), 'hmi-part1': new Uint8Array(70_000).fill(7) }
    const encoded = await encodeEmbeddedObjects(files)
    expect(Object.keys(encoded)).toEqual(['hmi', 'hmi-part1'])
    expect(encoded['hmi-part1'].length).toBeLessThan(2000)
    expect(await decodeEmbeddedObject(encoded.hmi)).toEqual(files.hmi)
    expect(await decodeEmbeddedObject(encoded['hmi-part1'])).toEqual(files['hmi-part1'])
  })

  it('reads nothing from text that is not gzip data in base64', async () => {
    expect(await decodeEmbeddedObject('not base64!')).toBeNull()
    expect(await decodeEmbeddedObject('bm90IGd6aXA=')).toBeNull()
  })

  it('reads nothing from an entry that expands past the object size limit', async () => {
    const { hmi } = await encodeEmbeddedObjects({ hmi: new Uint8Array(EMBEDDED_OBJECT_MAX_BYTES + 1) })
    expect(hmi.length).toBeLessThan(100_000)
    expect(await decodeEmbeddedObject(hmi)).toBeNull()
    const { hmi: fits } = await encodeEmbeddedObjects({ hmi: new Uint8Array(EMBEDDED_OBJECT_MAX_BYTES) })
    expect((await decodeEmbeddedObject(fits))?.length).toBe(EMBEDDED_OBJECT_MAX_BYTES)
  })

  it('splits the field off an archive, keeping well-formed entries only', () => {
    const raw = {
      formatVersion: 1,
      manifest: { name: 'w' },
      [EMBEDDED_OBJECTS_FIELD]: { hmi: 'AAAA', 'Bad Kind': 'AAAA', x: 1 },
    }
    const { archive, embedded } = splitEmbeddedObjects(raw)
    expect(archive).toEqual({ formatVersion: 1, manifest: { name: 'w' } })
    expect(embedded).toEqual({ hmi: 'AAAA' })
    expect(splitEmbeddedObjects({ manifest: {} })).toEqual({ archive: { manifest: {} }, embedded: null })
    expect(splitEmbeddedObjects({ [EMBEDDED_OBJECTS_FIELD]: [] }).embedded).toBeNull()
  })

  it('replaces the field of an archive and keeps the rest, refusing objects that are not well formed', () => {
    const raw = { manifest: { name: 'w' }, chunks: [1], [EMBEDDED_OBJECTS_FIELD]: { old: 'AAAA' } }
    expect(withEmbeddedObjects(raw, { hmi: 'QUJD', 'hmi-part1': 'REVG' })).toEqual({
      manifest: { name: 'w' },
      chunks: [1],
      [EMBEDDED_OBJECTS_FIELD]: { hmi: 'QUJD', 'hmi-part1': 'REVG' },
    })
    expect(withEmbeddedObjects({ manifest: {} }, { hmi: 'QUJD' })).toEqual({
      manifest: {},
      [EMBEDDED_OBJECTS_FIELD]: { hmi: 'QUJD' },
    })
    for (const bad of [{}, null, [], 'x', { 'Bad Kind': 'QUJD' }, { hmi: 1 }, { hmi: 'not base64!' }])
      expect(withEmbeddedObjects(raw, bad)).toBeNull()
  })
})

describe('createWasmCompileService with embedded library objects', () => {
  const tag = { name: 'widgets', kind: 'hmi' as const, key: 'library-key' }
  const request = {
    files: { 'lib.cpp': 'int lib;', 'main.c': 'int main;' },
    units: [
      { source: 'lib.cpp', language: 'c++' as const, library: tag },
      { source: 'main.c', language: 'c' as const },
    ],
  }
  const embeddedOf = async (identity: string) => {
    const built = await createWasmCompileService(new FakeRunner(), { identity }).compileLibraryObjects(request)
    expect(Object.keys(built.objects)).toEqual(['hmi'])
    return { 'lib.cpp': (await encodeEmbeddedObjects(built.objects)).hmi }
  }

  it('builds from the objects a library embeds, compiling only the rest', async () => {
    const runner = new FakeRunner()
    const service = createWasmCompileService(runner, { identity: 'clang@1' })
    const result = await service.compile({ ...request, libraryObjects: await embeddedOf('clang@1') })
    expect(result.ok).toBe(true)
    expect(result.stats.cached).toBe(1)
    expect(result.ok && result.staleLibraryObjects).toBeUndefined()
  })

  it('compiles and names the library when its embedded objects come from another toolchain', async () => {
    const service = createWasmCompileService(new FakeRunner(), { identity: 'clang@2' })
    const result = await service.compile({ ...request, libraryObjects: await embeddedOf('clang@1') })
    expect(result.ok).toBe(true)
    expect(result.stats.cached).toBe(0)
    expect(result.ok && result.staleLibraryObjects).toEqual(['widgets'])
  })

  it('names no library when the whole module comes from the cache, and still names one it cannot read', async () => {
    const service = createWasmCompileService(new FakeRunner(), { identity: 'clang@1' })
    const embedded = await embeddedOf('clang@1')
    expect((await service.compile({ ...request, libraryObjects: embedded })).ok).toBe(true)
    const again = await service.compile({ ...request, libraryObjects: embedded })
    expect(again.ok && again.stats.cached).toBe(2)
    expect(again.ok && again.staleLibraryObjects).toBeUndefined()
    const unreadable = await service.compile({ ...request, libraryObjects: { 'lib.cpp': 'bm90IGd6aXA=' } })
    expect(unreadable.ok && unreadable.staleLibraryObjects).toEqual(['widgets'])
  })

  it('checks a library objects request that crossed a process boundary before compiling it', async () => {
    const service = createWasmCompileService(new FakeRunner(), { identity: 'clang@1' })
    expect(Object.keys((await service.compileLibraryObjectsRequest(request)).objects)).toEqual(['hmi'])
    const refused = await service.compileLibraryObjectsRequest({ files: 'nope', units: [] })
    expect(refused.result.ok).toBe(false)
    expect(refused.objects).toEqual({})
  })

  it('gives every library object again for a request whose module is already linked', async () => {
    const service = createWasmCompileService(new FakeRunner(), { identity: 'clang@1' })
    const first = await service.compileLibraryObjects(request)
    const second = await service.compileLibraryObjects(request)
    expect(second.result.ok).toBe(true)
    expect(second.result.stats.cached).toBe(2)
    expect(Object.keys(second.objects)).toEqual(['hmi'])
    expect(second.objects).toEqual(first.objects)
  })

  it('names the library when its embedded object is not gzip data', async () => {
    const service = createWasmCompileService(new FakeRunner(), { identity: 'clang@1' })
    const result = await service.compile({ ...request, libraryObjects: { 'lib.cpp': 'bm90IGd6aXA=' } })
    expect(result.ok && result.staleLibraryObjects).toEqual(['widgets'])
  })
})
