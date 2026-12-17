/**
 * STruC++ unit tests on the in-editor WebAssembly toolchain.
 *
 * `buildUnitTests` compiles the program ST as a test build, turns the test files into the STruC++ test runner and
 * links both into one WASI command module; `runWasiCommand` runs that module and collects what it prints. The
 * toolchain builds without C++ exceptions, so the runner's try/catch blocks are taken out of its header first
 * (`withoutExceptions`): a test that would throw ends the run instead of failing one case.
 */
import type { PouType } from '@root/middleware/shared/ports/types'
import { PLC_PROVIDED_HEADERS } from '@root/middleware/shared/utils/hmi/widget-libraries'
import {
  analyzeTestFile,
  buildPOUInfoFromAST,
  buildSourceMap,
  compile,
  type CompileError,
  formatDiagnostic,
  generateTestMain,
  parseTestFile,
} from 'strucpp'

import { enrichErrorWithPouContext, formatErrorWithPouContext } from '../library/program-build-helpers'
import { isStrucppArchive } from '../library/stlib-archive-json'
import { type KnownPou, splitProgramSt } from '../utils/PLC/split-program-st'
import { buildStrucppWasmRequest } from '../wasm-toolchain/compile-strucpp-to-wasm'
import type { WasmCompileRequest, WasmCompileResult } from '../wasm-toolchain/compile-to-wasm'

export interface UnitTestSource {
  fileName: string
  source: string
}

export type UnitTestPreparation =
  | { ok: true; files: Record<string, string> }
  | { ok: false; stage: 'program' | 'tests'; output: string }

export type UnitTestModule =
  | { ok: true; wasm: Uint8Array }
  | { ok: false; stage: 'program' | 'tests' | 'toolchain'; output: string }

/** Where the test runner header and the generated runner are placed in the toolchain's working directory. */
export const UNIT_TEST_DIR = 'strucpp_test'
const HEADER = 'generated.hpp'
const RUNNER = 'test_main.cpp'

/** How long a test run may take before it is stopped. */
export const UNIT_TEST_TIMEOUT_MS = 30_000

function describe(errors: readonly CompileError[], sources: readonly UnitTestSource[]): string {
  const sourceMap = buildSourceMap(sources.map(({ fileName, source }) => ({ fileName, source })))
  return errors.map((error) => formatDiagnostic(error, sourceMap)).join('\n')
}

/**
 * Compiles `programSt` as a test build against `libraries` and generates the C++ runner for `tests`. `pous` names the
 * project's POUs, so program errors say which POU they are in. Errors come back as text, with the stage they belong to.
 */
export function prepareUnitTests(
  programSt: string,
  pous: KnownPou[],
  tests: readonly UnitTestSource[],
  libraries: readonly unknown[],
): UnitTestPreparation {
  const split = pous.length > 0 ? splitProgramSt(programSt, pous) : null
  const sources = split
    ? [...split.files.entries()].map(([fileName, source]) => ({ fileName, source }))
    : [{ fileName: 'program.st', source: programSt }]
  const [primary, ...additional] = sources
  const program = compile(primary.source, {
    headerFileName: HEADER,
    fileName: primary.fileName,
    isTestBuild: true,
    libraries: libraries.filter(isStrucppArchive),
    providedHeaders: [...PLC_PROVIDED_HEADERS],
    ...(additional.length > 0 ? { additionalSources: additional } : {}),
  })
  if (!program.success) {
    const sourceMap = buildSourceMap(sources)
    const output = program.errors
      .map((error) =>
        formatErrorWithPouContext(enrichErrorWithPouContext(error, pous, split?.files), formatDiagnostic, sourceMap),
      )
      .join('\n')
    return { ok: false, stage: 'program', output }
  }
  const parsed = []
  for (const test of tests) {
    const result = parseTestFile(test.source, test.fileName)
    if (result.errors.length > 0) return { ok: false, stage: 'tests', output: describe(result.errors, tests) }
    if (result.testFile) parsed.push(result.testFile)
  }
  if (parsed.every((file) => file.testCases.length === 0)) {
    return { ok: false, stage: 'tests', output: 'no TEST cases found in the test files' }
  }
  const symbols = program.symbolTables
  if (symbols) {
    for (const file of parsed) {
      const analysis = analyzeTestFile(file, symbols)
      if (analysis.errors.length > 0) return { ok: false, stage: 'tests', output: describe(analysis.errors, tests) }
    }
  }
  const { pous: pouInfo } = program.ast ? buildPOUInfoFromAST(program.ast) : { pous: [] }
  const runner = generateTestMain(parsed, {
    headerFileName: HEADER,
    pous: pouInfo,
    isTestBuild: true,
    ...(program.ast ? { ast: program.ast } : {}),
  })
  const files: Record<string, string> = { [HEADER]: program.headerCode, [RUNNER]: runner }
  if (program.libraryHeader) files[program.libraryHeader.name] = program.libraryHeader.content
  if (program.cppFiles.length > 0) for (const file of program.cppFiles) files[file.name] = file.content
  else files['generated.cpp'] = program.cppCode
  return { ok: true, files }
}

/** The text of `header` with every `try` keyword dropped and every `catch (...) { ... }` block removed. */
export function withoutExceptions(header: string): string {
  const isWord = (at: number, word: string) =>
    header.startsWith(word, at) && !/\w/.test(header[at - 1] ?? '') && !/\w/.test(header[at + word.length] ?? '')
  const skipBalanced = (at: number, open: string, close: string): number => {
    let depth = 0
    for (let i = at; i < header.length; i++) {
      if (header[i] === open) depth++
      else if (header[i] === close && --depth === 0) return i + 1
    }
    return header.length
  }
  let out = ''
  let index = 0
  while (index < header.length) {
    if (isWord(index, 'try')) {
      index += 3
    } else if (isWord(index, 'catch')) {
      const afterParen = skipBalanced(header.indexOf('(', index), '(', ')')
      index = skipBalanced(header.indexOf('{', afterParen), '{', '}')
    } else {
      out += header[index]
      index++
    }
  }
  return out
}

/** Flags for the test build; the STruC++ dialect and include paths come from `buildStrucppWasmRequest`. */
export const UNIT_TEST_CXX_FLAGS = ['-O1', '-fno-exceptions', '-fno-rtti', '-w', `-I${UNIT_TEST_DIR}`]
/** A command module with 16 MiB of memory to start and room to grow to 256 MiB. */
export const UNIT_TEST_LINK_FLAGS = [
  '-O1',
  '-fno-exceptions',
  '-Wl,--initial-memory=16777216',
  '-Wl,--max-memory=268435456',
]

/**
 * The compile request for prepared test build `files`. `runtimeHeaders` are the STruC++ runtime headers, by path or
 * file name; `testHeader` is the runtime's `iec_test.hpp`.
 */
export function unitTestWasmRequest(
  files: Record<string, string>,
  runtimeHeaders: Record<string, string>,
  testHeader: string,
): WasmCompileRequest {
  const runtime: Record<string, string> = {}
  for (const [path, text] of Object.entries(runtimeHeaders)) runtime[path.slice(path.lastIndexOf('/') + 1)] = text
  const strucppFiles: Record<string, string> = {}
  for (const [name, text] of Object.entries(files)) if (name !== RUNNER) strucppFiles[name] = text
  return buildStrucppWasmRequest({
    strucppFiles,
    runtimeHeaders: runtime,
    extraFiles: {
      [`${UNIT_TEST_DIR}/iec_test.hpp`]: withoutExceptions(testHeader),
      [`${UNIT_TEST_DIR}/${RUNNER}`]: files[RUNNER] ?? '',
    },
    extraUnits: [{ source: `${UNIT_TEST_DIR}/${RUNNER}`, language: 'c++' }],
    cxxFlags: UNIT_TEST_CXX_FLAGS,
    linkFlags: UNIT_TEST_LINK_FLAGS,
    output: 'unit_tests.wasm',
  })
}

export interface BuildUnitTestsInput {
  /** The project's Structured Text, as the build generates it. */
  programSt: string
  pous: KnownPou[]
  tests: readonly UnitTestSource[]
  /** The `.stlib` archives the build compiles against. */
  libraries: readonly unknown[]
  runtimeHeaders: Record<string, string>
  testHeader: string
  compileToWasm: (request: WasmCompileRequest) => Promise<WasmCompileResult>
}

/** Builds the project and its tests into one WASI command module. */
export async function buildUnitTests(input: BuildUnitTestsInput): Promise<UnitTestModule> {
  const prepared = prepareUnitTests(input.programSt, input.pous, input.tests, input.libraries)
  if (!prepared.ok) return prepared
  const result = await input.compileToWasm(unitTestWasmRequest(prepared.files, input.runtimeHeaders, input.testHeader))
  if (result.ok) return { ok: true, wasm: result.wasm }
  const diagnostics = result.diagnostics.filter((d) => d.level === 'error').map((d) => d.message)
  const output = diagnostics.includes(result.error) ? diagnostics : [...diagnostics, result.error]
  return { ok: false, stage: 'toolchain', output: output.join('\n') }
}

export interface WasiRun {
  stdout: string
  stderr: string
  exitCode: number
}

class WasiExit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`)
  }
}

const ENOSYS = 52
const EBADF = 8

/**
 * Runs a WASI command module to its end and returns what it wrote to stdout and stderr and its exit code. The module
 * gets no files, arguments or environment; output goes to memory. Every call the runner does not need answers ENOSYS.
 */
export function runWasiCommand(wasm: Uint8Array): WasiRun {
  const state: { memory?: WebAssembly.Memory } = {}
  const out: number[][] = [[], [], []]
  const buffer = (): ArrayBuffer => {
    if (!state.memory) throw new Error('the module exports no memory')
    return state.memory.buffer
  }
  const view = () => new DataView(buffer())
  const bytes = () => new Uint8Array(buffer())
  const zeroPair = (a: number, b: number) => {
    view().setUint32(a, 0, true)
    view().setUint32(b, 0, true)
    return 0
  }
  const host: Record<string, (...args: number[]) => number> = {
    fd_write: (fd, iovs, count, written) => {
      if (fd !== 1 && fd !== 2) return EBADF
      let total = 0
      for (let i = 0; i < count; i++) {
        const base = view().getUint32(iovs + i * 8, true)
        const length = view().getUint32(iovs + i * 8 + 4, true)
        for (const byte of bytes().subarray(base, base + length)) out[fd].push(byte)
        total += length
      }
      view().setUint32(written, total, true)
      return 0
    },
    proc_exit: (code) => {
      throw new WasiExit(code)
    },
    args_sizes_get: zeroPair,
    args_get: () => 0,
    environ_sizes_get: zeroPair,
    environ_get: () => 0,
    clock_time_get: (_id, _precision, time) => {
      view().setBigUint64(time, BigInt(Date.now()) * 1_000_000n, true)
      return 0
    },
    random_get: (at, length) => {
      for (let i = 0; i < length; i++) bytes()[at + i] = Math.floor(Math.random() * 256)
      return 0
    },
    fd_fdstat_get: (fd, stat) => {
      if (fd > 2) return EBADF
      for (let i = 0; i < 24; i++) view().setUint8(stat + i, 0)
      view().setUint8(stat, 2)
      return 0
    },
    fd_close: () => 0,
    fd_prestat_get: () => EBADF,
  }
  const module = new WebAssembly.Module(wasm)
  const imports: Record<string, Record<string, (...args: number[]) => number>> = {}
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.kind !== 'function') continue
    imports[entry.module] ??= {}
    imports[entry.module][entry.name] =
      entry.module === 'wasi_snapshot_preview1' ? (host[entry.name] ?? (() => ENOSYS)) : () => ENOSYS
  }
  const instance = new WebAssembly.Instance(module, imports)
  const exported = instance.exports.memory
  if (exported instanceof WebAssembly.Memory) state.memory = exported
  const decode = (fd: number) => new TextDecoder().decode(new Uint8Array(out[fd]))
  const start = instance.exports._start
  if (typeof start !== 'function') return { stdout: '', stderr: 'the test module has no entry point\n', exitCode: 1 }
  try {
    start()
    return { stdout: decode(1), stderr: decode(2), exitCode: 0 }
  } catch (error) {
    if (error instanceof WasiExit) return { stdout: decode(1), stderr: decode(2), exitCode: error.code }
    const reason = error instanceof Error ? error.message : String(error)
    return { stdout: decode(1), stderr: `${decode(2)}the test runner stopped: ${reason}\n`, exitCode: 134 }
  }
}

/**
 * Why a project cannot be unit tested, or null when it can: C/C++ and Python POUs, the project's own or grafted from
 * its libraries, have no test build.
 */
export function unitTestUnsupportedReason(
  pous: readonly { name: string; body: { language: string } }[],
): string | null {
  const native = pous.filter((pou) => pou.body.language === 'cpp' || pou.body.language === 'python')
  if (native.length === 0) return null
  const names = native.map((pou) => pou.name).join(', ')
  return `unit tests cannot build C/C++ or Python POUs yet (${names})`
}

/** The project's POUs as the ST splitter knows them, so program errors name their POU. */
export function unitTestPous(pous: readonly { name: string; pouType: PouType }[]): KnownPou[] {
  const kind = { program: 'PROGRAM', function: 'FUNCTION', 'function-block': 'FUNCTION_BLOCK' } as const
  return pous.map((pou) => ({ name: pou.name, kind: kind[pou.pouType] }))
}
