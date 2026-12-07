/** @jest-environment node */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { WasmCompileRequest, WasmCompileResult } from '../../../../../middleware/shared/ports/wasm-toolchain-types'
import { buildHmiPreview, type HmiPreviewResources } from '../../preview/build-hmi-preview'
import { sampleProject } from '../../unit/__tests__/fixtures/sample-project'
import { installedWidgetArchives } from '../../unit/__tests__/fixtures/widget-libraries'
import { hmiLibraryObjectsRequest } from '../library-objects-request'

/* The bundled HMI sources: resources/sources/hmi in the editor, src/assets/firmware/hmi on the web. */
const HMI_DIR =
  ['resources/sources/hmi', 'src/assets/firmware/hmi']
    .map((dir) => join(process.cwd(), dir))
    .find((dir) => existsSync(dir)) ?? 'missing-hmi-sources'

const libraryName = (raw: unknown): string => (raw as { manifest: { name: string } }).manifest.name

const sources = {
  hmiSources: { 'core/hmi_core.h': new TextEncoder().encode('// core'), 'fonts/a.bin': new Uint8Array([1]) },
  runtimeHeaders: { 'strucpp_runtime/include/iec_types.hpp': '// types' },
}

describe('hmiLibraryObjectsRequest', () => {
  it("plans a widget library's units with the keys a project's preview gives them", async () => {
    const archives = installedWidgetArchives()
    const standard = archives.find((raw) => libraryName(raw) === 'standard-widgets')
    if (!standard) throw new Error('standard-widgets is not installed')
    const planned = await hmiLibraryObjectsRequest(
      standard as object,
      archives.filter((raw) => raw !== standard),
      sources,
    )
    if (!planned.ok || !planned.request) throw new Error('no request')
    const own = planned.request.units.map((u) => u.library)
    expect(own.every((tag) => tag?.name === 'standard-widgets')).toBe(true)
    expect(own.map((tag) => tag?.kind)).toContain('hmi-factory')
    expect(planned.request.files['hmi/core/hmi_core.h']).toBe('// core')
    expect(planned.request.files).not.toHaveProperty(['hmi/fonts/a.bin'])
    expect(planned.request.files['strucpp_runtime/include/iec_types.hpp']).toBe('// types')

    const requests: WasmCompileRequest[] = []
    const done: WasmCompileResult = {
      ok: true,
      wasm: new Uint8Array(),
      stats: { units: 0, cached: 0 },
      diagnostics: [],
    }
    const resources: HmiPreviewResources = {
      runtimeHeaders: {},
      hmiSources: {},
      readFont: (file) => Promise.resolve(new Uint8Array(readFileSync(join(HMI_DIR, 'fonts', file)))),
      projectLibraries: archives,
    }
    const build = await buildHmiPreview(sampleProject(), resources, (request) => {
      requests.push(request)
      return Promise.resolve(done)
    })
    expect(build.ok).toBe(true)
    const inPreview = requests[0].units.filter((u) => u.library?.name === 'standard-widgets').map((u) => u.library)
    expect(own).toEqual(inPreview)
  })

  it('plans nothing for a library that declares no widget', async () => {
    const archives = installedWidgetArchives()
    const planned = await hmiLibraryObjectsRequest(
      { formatVersion: 1, manifest: { name: 'plain', version: '1.0.0', functions: [], functionBlocks: [], types: [] } },
      archives,
      sources,
    )
    expect(planned).toEqual({ ok: true, request: null })
  })
})
