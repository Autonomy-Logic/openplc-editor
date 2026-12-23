// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { StlibArchiveDTO } from '../../../../middleware/shared/ports/library-port'
import type { PLCPou, PLCProjectData } from '../../../../middleware/shared/ports/types'
import type { WasmCompileRequest, WasmCompileResult } from '../../wasm-toolchain/compile-to-wasm'
import type { WasiRun } from '../strucpp-unit-tests'
import { createUnitTestProgram, type PreprocessedProject, type UnitTestPlatform } from '../unit-test-program'

const PROGRAM_ST = `PROGRAM Conveyor
  VAR
    Start : BOOL;
    Motor : BOOL;
  END_VAR
  Motor := Start OR Motor;
END_PROGRAM
`
const TESTS = [{ fileName: 'conveyor.st', source: `TEST 'runs'\n  ASSERT_TRUE(TRUE);\nEND_TEST\n` }]
const TEST_HEADER = readFileSync(
  join(__dirname, '../../../../../node_modules/strucpp/src/runtime/test/iec_test.hpp'),
  'utf8',
)

const pou = (name: string, language: 'st' | 'cpp', value: string): PLCPou => ({
  name,
  pouType: 'program',
  interface: { variables: [] },
  body: { language, value },
  documentation: '',
})

const project = (pous: PLCPou[], libraries: string[] = []): PLCProjectData => ({
  dataTypes: [],
  pous,
  configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
  libraries: libraries.map((name) => ({ name, version: '1.0.0' })),
})

/** An archive whose one C++ block ships no source. */
const archiveWithoutSource = (name: string): StlibArchiveDTO => ({
  manifest: {
    name,
    version: '1.0.0',
    namespace: name,
    isBuiltin: false,
    functions: [],
    functionBlocks: [
      { name: 'Native', inputs: [], outputs: [], inouts: [], implementation: 'cpp', sourceFile: 'n.cpp' },
    ],
    types: [],
  },
  sources: [],
})

interface Recorded {
  transpiled: PreprocessedProject[]
  compiled: WasmCompileRequest[]
  ran: Uint8Array[]
}

const WASM = new Uint8Array([0, 97, 115, 109])
const RUN: WasiRun = { stdout: '1 passed\n', stderr: '', exitCode: 0 }

function platform(overrides: Partial<UnitTestPlatform> = {}): { platform: UnitTestPlatform; recorded: Recorded } {
  const recorded: Recorded = { transpiled: [], compiled: [], ran: [] }
  const compiled: WasmCompileResult = { ok: true, wasm: WASM, stats: { units: 1, cached: 0 }, diagnostics: [] }
  return {
    recorded,
    platform: {
      loadLibraries: () => Promise.resolve({ archives: [], missing: [] }),
      transpile: (projectData) => {
        recorded.transpiled.push(projectData)
        return Promise.resolve({ programSt: PROGRAM_ST, errors: [] })
      },
      readHeaders: () => Promise.resolve({ runtimeHeaders: {}, testHeader: TEST_HEADER }),
      compileToWasm: (request) => {
        recorded.compiled.push(request)
        return Promise.resolve(compiled)
      },
      run: (wasm) => {
        recorded.ran.push(wasm)
        return Promise.resolve(RUN)
      },
      ...overrides,
    },
  }
}

const CONVEYOR = project([pou('Conveyor', 'st', 'Motor := Start OR Motor;')])

describe('createUnitTestProgram', () => {
  describe.each(['runUnitTests', 'checkProgram'] as const)('%s', (method) => {
    const call = (unitTests: ReturnType<typeof createUnitTestProgram>, data: PLCProjectData) =>
      method === 'runUnitTests'
        ? unitTests.runUnitTests({ projectData: data, tests: TESTS })
        : unitTests.checkProgram({ projectData: data })

    it('asks the platform for the libraries the project lists', async () => {
      const names: string[][] = []
      const { platform: p } = platform({
        loadLibraries: (listed) => {
          names.push(listed)
          return Promise.resolve({ archives: [], missing: [] })
        },
      })
      await call(createUnitTestProgram(p), project(CONVEYOR.pous, ['one', 'two']))
      expect(names).toEqual([['one', 'two']])
    })

    it('refuses a project whose libraries are not installed, before transpiling', async () => {
      const { platform: p, recorded } = platform({
        loadLibraries: () => Promise.resolve({ archives: [], missing: ['gone'] }),
      })
      const result = await call(createUnitTestProgram(p), project(CONVEYOR.pous, ['gone']))
      expect(result).toEqual({
        ok: false,
        stage: 'program',
        output: 'the project enables libraries that are not installed: gone',
      })
      expect(recorded.transpiled).toEqual([])
    })

    it('reports a missing library first when another library also lacks its native sources', async () => {
      const { platform: p } = platform({
        loadLibraries: () => Promise.resolve({ archives: [archiveWithoutSource('bare')], missing: ['gone'] }),
      })
      const result = await call(createUnitTestProgram(p), project(CONVEYOR.pous, ['bare', 'gone']))
      expect(result).toMatchObject({ ok: false, stage: 'program' })
    })

    it('refuses a library that ships native blocks without their source as unsupported', async () => {
      const { platform: p, recorded } = platform({
        loadLibraries: () => Promise.resolve({ archives: [archiveWithoutSource('bare')], missing: [] }),
      })
      const result = await call(createUnitTestProgram(p), project(CONVEYOR.pous, ['bare']))
      expect(result).toEqual({
        ok: false,
        stage: 'unsupported',
        output: 'these libraries ship C/C++ or Python blocks without their source: bare',
      })
      expect(recorded.transpiled).toEqual([])
    })

    it('reports the transpiler errors as a program failure', async () => {
      const { platform: p } = platform({
        transpile: () => Promise.resolve({ programSt: 'PROGRAM x END_PROGRAM', errors: ['bad one', 'bad two'] }),
      })
      expect(await call(createUnitTestProgram(p), CONVEYOR)).toEqual({
        ok: false,
        stage: 'program',
        output: 'bad one\nbad two',
      })
    })

    it('says so when the transpiler generated no Structured Text', async () => {
      const { platform: p } = platform({ transpile: () => Promise.resolve({ programSt: null, errors: [] }) })
      expect(await call(createUnitTestProgram(p), CONVEYOR)).toEqual({
        ok: false,
        stage: 'program',
        output: 'no Structured Text was generated',
      })
    })
  })

  describe('checkProgram', () => {
    it('accepts a program that compiles and names no stand-ins', async () => {
      const { platform: p } = platform()
      expect(await createUnitTestProgram(p).checkProgram({ projectData: CONVEYOR })).toEqual({
        ok: true,
        standIns: [],
      })
    })

    it('reports a program that does not compile, with the POU it is in', async () => {
      const { platform: p } = platform({
        transpile: () =>
          Promise.resolve({ programSt: PROGRAM_ST.replace('Start OR Motor', 'Start OR X9'), errors: [] }),
      })
      const result = await createUnitTestProgram(p).checkProgram({ projectData: CONVEYOR })
      expect(result).toMatchObject({ ok: false, stage: 'program' })
      if (!result.ok) expect(result.output).toContain('Conveyor')
    })

    it('transpiles C/C++ POUs as empty stand-ins and names them', async () => {
      const { platform: p, recorded } = platform()
      const data = project([...CONVEYOR.pous, pou('Scaler', 'cpp', 'void setup() {}\nvoid loop() {}')])
      const result = await createUnitTestProgram(p).checkProgram({ projectData: data })
      expect(result).toEqual({ ok: true, standIns: ['Scaler'] })
      const scaler = recorded.transpiled[0]?.pous.find((item) => item.name === 'Scaler')
      expect(scaler?.body).toEqual({ language: 'st', value: '' })
    })
  })

  describe('runUnitTests', () => {
    it('builds with the platform headers and toolchain and returns what the run printed', async () => {
      const { platform: p, recorded } = platform()
      const result = await createUnitTestProgram(p).runUnitTests({ projectData: CONVEYOR, tests: TESTS })
      expect(result).toEqual({ ok: true, ...RUN })
      expect(recorded.compiled).toHaveLength(1)
      expect(recorded.ran).toEqual([WASM])
    })

    it('names the stand-ins of a run', async () => {
      const { platform: p } = platform()
      const data = project([...CONVEYOR.pous, pou('Scaler', 'cpp', 'void setup() {}\nvoid loop() {}')])
      const result = await createUnitTestProgram(p).runUnitTests({ projectData: data, tests: TESTS })
      expect(result).toEqual({ ok: true, ...RUN, standIns: ['Scaler'] })
    })

    it('returns a toolchain failure and runs nothing', async () => {
      const failure: WasmCompileResult = {
        ok: false,
        error: 'link failed',
        stats: { units: 1, cached: 0 },
        diagnostics: [],
      }
      const { platform: p, recorded } = platform({ compileToWasm: () => Promise.resolve(failure) })
      const result = await createUnitTestProgram(p).runUnitTests({ projectData: CONVEYOR, tests: TESTS })
      expect(result).toEqual({ ok: false, stage: 'toolchain', output: 'link failed' })
      expect(recorded.ran).toEqual([])
    })
  })
})
