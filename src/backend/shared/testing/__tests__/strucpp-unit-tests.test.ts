// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { WasmCompileRequest, WasmCompileResult } from '../../wasm-toolchain/compile-to-wasm'
import {
  buildUnitTests,
  prepareUnitTests,
  runWasiCommand,
  UNIT_TEST_DIR,
  unitTestPous,
  unitTestUnsupportedReason,
  unitTestWasmRequest,
  withoutExceptions,
} from '../strucpp-unit-tests'

const PROGRAM = `FUNCTION Gain : INT
  VAR_INPUT
    X : INT;
  END_VAR
  Gain := X * 2;
END_FUNCTION

PROGRAM Conveyor
  VAR
    Start : BOOL;
    Motor : BOOL;
  END_VAR
  Motor := Start OR Motor;
END_PROGRAM
`
const POUS = unitTestPous([
  { name: 'Gain', pouType: 'function' },
  { name: 'Conveyor', pouType: 'program' },
])
const TESTS = [{ fileName: 'gain.st', source: `TEST 'gain doubles'\n  ASSERT_EQ(Gain(21), 42);\nEND_TEST\n` }]

const TEST_HEADER = readFileSync(
  join(__dirname, '../../../../../node_modules/strucpp/src/runtime/test/iec_test.hpp'),
  'utf8',
)

describe('prepareUnitTests', () => {
  it('compiles the program as a test build and generates the runner', () => {
    const prepared = prepareUnitTests(PROGRAM, POUS, TESTS, [])

    if (!prepared.ok) throw new Error(prepared.output)
    expect(Object.keys(prepared.files)).toEqual(expect.arrayContaining(['generated.hpp', 'test_main.cpp']))
    expect(prepared.files['test_main.cpp']).toContain('#include "iec_test.hpp"')
    expect(prepared.files['test_main.cpp']).toContain('gain doubles')
    expect(Object.keys(prepared.files).some((name) => name.endsWith('.cpp') && name !== 'test_main.cpp')).toBe(true)
  })

  it('names the POU of a program error and runs no test', () => {
    const prepared = prepareUnitTests(PROGRAM.replace('Start OR Motor', 'Start OR X9'), POUS, TESTS, [])

    expect(prepared).toMatchObject({ ok: false, stage: 'program' })
    if (prepared.ok) return
    expect(prepared.output).toMatch(/conveyor/i)
    expect(prepared.output).toContain('X9')
  })

  it('reports test files that do not parse or do not match the program', () => {
    const broken = prepareUnitTests(
      PROGRAM,
      POUS,
      [{ fileName: 'bad.st', source: "TEST 'x'\n  ASSERT_EQ(\nEND_TEST\n" }],
      [],
    )
    const unknown = prepareUnitTests(
      PROGRAM,
      POUS,
      [{ fileName: 'unknown.st', source: "TEST 'x'\n  ASSERT_EQ(Nope, 2);\nEND_TEST\n" }],
      [],
    )
    const empty = prepareUnitTests(PROGRAM, POUS, [{ fileName: 'empty.st', source: '' }], [])

    expect(broken).toMatchObject({ ok: false, stage: 'tests' })
    expect(unknown).toMatchObject({ ok: false, stage: 'tests' })
    expect(empty).toEqual({ ok: false, stage: 'tests', output: 'no TEST cases found in the test files' })
  })
})

describe('withoutExceptions', () => {
  it('drops try and catch blocks and keeps the rest', () => {
    const source =
      'int f() {\n  try {\n    return g();\n  } catch (const std::exception& e) {\n    return 1;\n  } catch (...) { return 2; }\n}\nint retry = 0;'

    expect(withoutExceptions(source)).toBe('int f() {\n   {\n    return g();\n  }  \n}\nint retry = 0;')
  })

  it('leaves no try or catch in the STruC++ test header', () => {
    const header = withoutExceptions(TEST_HEADER)

    expect(header).not.toMatch(/\btry\b|\bcatch\b/)
    expect(header).toContain('[PASS]')
  })
})

describe('unitTestWasmRequest', () => {
  it('lays out the runtime headers, the generated files and the runner', () => {
    const request = unitTestWasmRequest(
      { 'generated.hpp': 'h', 'generated.cpp': 'c', 'test_main.cpp': 'm' },
      { 'strucpp_runtime/include/iec_types.hpp': 't' },
      'try { x(); } catch (...) {}',
    )

    expect(Object.keys(request.files).sort()).toEqual([
      'strucpp/generated.cpp',
      'strucpp/generated.hpp',
      'strucpp_runtime/include/iec_types.hpp',
      `${UNIT_TEST_DIR}/iec_test.hpp`,
      `${UNIT_TEST_DIR}/test_main.cpp`,
    ])
    expect(request.files[`${UNIT_TEST_DIR}/iec_test.hpp`]).toBe(' { x(); } ')
    expect(request.units.map((unit) => unit.source)).toEqual([
      'strucpp/generated.cpp',
      `${UNIT_TEST_DIR}/test_main.cpp`,
    ])
    expect(request.cxxFlags).toEqual(expect.arrayContaining(['-fno-exceptions', `-I${UNIT_TEST_DIR}`]))
    expect(request.linkFlags).not.toContain('-mexec-model=reactor')
  })
})

describe('buildUnitTests', () => {
  const stats = { units: 2, cached: 0 }

  it('returns the linked module', async () => {
    const wasm = new Uint8Array([0, 97, 115, 109])
    const requests: WasmCompileRequest[] = []
    const built = await buildUnitTests({
      programSt: PROGRAM,
      pous: POUS,
      tests: TESTS,
      libraries: [],
      runtimeHeaders: {},
      testHeader: TEST_HEADER,
      compileToWasm: (request) => {
        requests.push(request)
        return Promise.resolve({ ok: true, wasm, stats, diagnostics: [] })
      },
    })

    expect(built).toEqual({ ok: true, wasm })
    expect(requests).toHaveLength(1)
  })

  it('returns toolchain errors once each', async () => {
    const failure: WasmCompileResult = {
      ok: false,
      error: 'Compilation failed in 1 of 2 file(s)',
      stats,
      diagnostics: [
        { level: 'error', message: "fatal error: 'x.h' file not found" },
        { level: 'warning', message: 'unused' },
        { level: 'error', message: 'Compilation failed in 1 of 2 file(s)' },
      ],
    }
    const built = await buildUnitTests({
      programSt: PROGRAM,
      pous: POUS,
      tests: TESTS,
      libraries: [],
      runtimeHeaders: {},
      testHeader: TEST_HEADER,
      compileToWasm: () => Promise.resolve(failure),
    })

    expect(built).toEqual({
      ok: false,
      stage: 'toolchain',
      output: "fatal error: 'x.h' file not found\nCompilation failed in 1 of 2 file(s)",
    })
  })

  it('does not reach the toolchain when the program does not compile', async () => {
    const requests: WasmCompileRequest[] = []
    const built = await buildUnitTests({
      programSt: 'PROGRAM broken\n  x := ;\nEND_PROGRAM\n',
      pous: [],
      tests: TESTS,
      libraries: [],
      runtimeHeaders: {},
      testHeader: TEST_HEADER,
      compileToWasm: (request) => {
        requests.push(request)
        return Promise.reject(new Error('not reached'))
      },
    })

    expect(built).toMatchObject({ ok: false, stage: 'program' })
    expect(requests).toHaveLength(0)
  })
})

describe('unitTestPous', () => {
  it('maps each POU type to the splitter kind', () => {
    expect(
      unitTestPous([
        { name: 'Main', pouType: 'program' },
        { name: 'Gain', pouType: 'function' },
        { name: 'Seal', pouType: 'function-block' },
      ]),
    ).toEqual([
      { name: 'Main', kind: 'PROGRAM' },
      { name: 'Gain', kind: 'FUNCTION' },
      { name: 'Seal', kind: 'FUNCTION_BLOCK' },
    ])
  })
})

describe('unitTestUnsupportedReason', () => {
  it('names C/C++ and Python POUs and accepts the IEC languages', () => {
    const pous = [
      { name: 'Main', body: { language: 'st' } },
      { name: 'Ladder', body: { language: 'ld' } },
      { name: 'Driver', body: { language: 'cpp' } },
      { name: 'Script', body: { language: 'python' } },
    ]

    expect(unitTestUnsupportedReason(pous.slice(0, 2))).toBeNull()
    expect(unitTestUnsupportedReason(pous)).toBe('unit tests cannot build C/C++ or Python POUs yet (Driver, Script)')
  })
})

/** A WASI command module whose `_start` runs `body`, with "hi\n" at address 16 and room for an iovec at 0. */
function wasiModule(body: number[]): Uint8Array {
  const text = (value: string) => [value.length, ...Array.from(value, (c) => c.charCodeAt(0))]
  const section = (id: number, payload: number[]) => [id, payload.length, ...payload]
  const wasi = text('wasi_snapshot_preview1')
  const code = [0, ...body, 0x0b]
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, [3, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 0, 0]),
    ...section(2, [2, ...wasi, ...text('fd_write'), 0, 0, ...wasi, ...text('proc_exit'), 0, 1]),
    ...section(3, [1, 2]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...text('memory'), 2, 0, ...text('_start'), 0, 2]),
    ...section(10, [1, code.length, ...code]),
    ...section(11, [1, 0, 0x41, 16, 0x0b, 3, 0x68, 0x69, 0x0a]),
  ])
}

// iovec {base 16, length 3} at 0, then fd_write(1, iovs 0, count 1, written at 8).
const WRITE_HI = [
  0x41, 0, 0x41, 16, 0x36, 2, 0, 0x41, 4, 0x41, 3, 0x36, 2, 0, 0x41, 1, 0x41, 0, 0x41, 1, 0x41, 8, 0x10, 0, 0x1a,
]

describe('runWasiCommand', () => {
  it('collects stdout and the exit code passed to proc_exit', () => {
    expect(runWasiCommand(wasiModule([...WRITE_HI, 0x41, 3, 0x10, 1]))).toEqual({
      stdout: 'hi\n',
      stderr: '',
      exitCode: 3,
    })
  })

  it('exits 0 when the entry point returns', () => {
    expect(runWasiCommand(wasiModule(WRITE_HI))).toEqual({ stdout: 'hi\n', stderr: '', exitCode: 0 })
  })

  it('reports a trap as a stopped run and keeps the output so far', () => {
    const run = runWasiCommand(wasiModule([...WRITE_HI, 0x00]))

    expect(run.stdout).toBe('hi\n')
    expect(run.exitCode).toBe(134)
    expect(run.stderr).toContain('the test runner stopped')
  })
})
