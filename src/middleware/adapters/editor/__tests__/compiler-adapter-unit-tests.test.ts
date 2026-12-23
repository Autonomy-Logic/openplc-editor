import type { WasmCompileRequest } from '../../../../backend/shared/wasm-toolchain/compile-to-wasm'
import type { PLCProjectData } from '../../../shared/ports/types'
import { createEditorCompilerAdapter } from '../compiler-adapter'
import { catalogBaseUrl } from '../package-adapter'

const project = (libraries: string[] = []): PLCProjectData => ({
  dataTypes: [],
  pous: [
    {
      name: 'main',
      pouType: 'program',
      interface: {
        variables: [
          {
            name: 'x',
            class: 'local',
            type: { definition: 'base-type', value: 'BOOL' },
            location: '',
            documentation: '',
          },
        ],
      },
      body: { language: 'st', value: 'x := TRUE;' },
      documentation: '',
    },
  ],
  configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
  libraries: libraries.map((name) => ({ name, version: '1.0.0' })),
})

const WASM = new Uint8Array([0, 97, 115, 109])
const RUN = { stdout: 'all passed\n', stderr: '', exitCode: 0 }

/** The main process channels the unit test build reaches, with a record of what each was given. */
function unitTestBridge(missing: string[] = []) {
  const seen = { libraries: [] as string[][], compiled: [] as WasmCompileRequest[], ran: [] as Uint8Array[] }
  const bridge = {
    loadBuildLibraries: (names: string[]) => {
      seen.libraries.push(names)
      return Promise.resolve({ archives: [], missing })
    },
    hmiPreviewReadRuntimeHeaders: () => Promise.resolve({ 'iec_types.hpp': '// types' }),
    unitTestsReadTestHeader: () => Promise.resolve('// test header'),
    wasmToolchainCompile: (request: WasmCompileRequest) => {
      seen.compiled.push(request)
      return Promise.resolve({ ok: true, wasm: WASM, stats: { units: 1, cached: 0 }, diagnostics: [] })
    },
    unitTestsRun: (wasm: Uint8Array) => {
      seen.ran.push(wasm)
      return Promise.resolve(RUN)
    },
  }
  Object.defineProperty(window, 'bridge', { value: bridge, configurable: true, writable: true })
  return seen
}

const TESTS = [{ fileName: 'main.st', source: `TEST 'x is set'\n  ASSERT_TRUE(TRUE);\nEND_TEST\n` }]

describe('the desktop unit test build', () => {
  it('loads the listed libraries from the main process and refuses one that is not installed', async () => {
    const seen = unitTestBridge(['motor_lib'])
    const result = await createEditorCompilerAdapter().checkProgram?.({ projectData: project(['motor_lib']) })
    expect(seen.libraries).toEqual([['motor_lib']])
    expect(result).toEqual({
      ok: false,
      stage: 'program',
      output: 'the project enables libraries that are not installed: motor_lib',
    })
  })

  it('checks a project that compiles', async () => {
    unitTestBridge()
    expect(await createEditorCompilerAdapter().checkProgram?.({ projectData: project() })).toEqual({
      ok: true,
      standIns: [],
    })
  })

  it('builds the tests with the runtime headers on the wasm toolchain and runs them in the main process', async () => {
    const seen = unitTestBridge()
    const result = await createEditorCompilerAdapter().runUnitTests?.({ projectData: project(), tests: TESTS })
    expect(result).toEqual({ ok: true, ...RUN })
    expect(seen.compiled).toHaveLength(1)
    expect(Object.values(seen.compiled[0]?.files ?? {})).toEqual(expect.arrayContaining(['// types', '// test header']))
    expect(seen.ran).toEqual([WASM])
  })
})

describe('catalogBaseUrl', () => {
  it('names an http server', () => {
    expect(catalogBaseUrl()).toMatch(/^https?:\/\/[^/]+/)
  })
})
