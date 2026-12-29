/**
 * The unit test build of a project on either platform: the platform gives the mechanisms (libraries, transpiler,
 * headers, toolchain, runner) and {@link createUnitTestProgram} does the rest the same way on both.
 */
import type {
  CheckProgramArgs,
  ProgramCheck,
  RunUnitTestsArgs,
  UnitTestRun,
} from '../../../middleware/shared/ports/compiler-port'
import type { StlibArchiveDTO } from '../../../middleware/shared/ports/library-port'
import type { PLCProjectData } from '../../../middleware/shared/ports/types'
import { findLibrariesMissingNativeSources, graftLibraryBlocks } from '../library/inject-library-blocks'
import { listedLibraryNames } from '../library/select-library-archives'
import type { TranspileResult } from '../transpilers/st-transpiler'
import { preprocessPous } from '../utils/PLC/preprocess-pous'
import type { KnownPou } from '../utils/PLC/split-program-st'
import type { WasmCompileRequest, WasmCompileResult } from '../wasm-toolchain/compile-to-wasm'
import { buildUnitTests, checkProgramSt, unitTestPous, type WasiRun, withNativeStandIns } from './strucpp-unit-tests'

/** The project as {@link preprocessPous} leaves it, ready for the transpiler. */
export type PreprocessedProject = ReturnType<typeof preprocessPous>['projectData']

/** What each platform does its own way. */
export interface UnitTestPlatform {
  /** The archives of the libraries named in `listedNames`, and the names of those that are not installed. */
  loadLibraries: (listedNames: string[]) => Promise<{ archives: StlibArchiveDTO[]; missing: string[] }>
  /** The project's Structured Text. */
  transpile: (projectData: PreprocessedProject) => Promise<Pick<TranspileResult, 'programSt' | 'errors'>>
  /** The runtime's include files and the STruC++ test runner header. */
  readHeaders: () => Promise<{ runtimeHeaders: Record<string, string>; testHeader: string }>
  compileToWasm: (request: WasmCompileRequest) => Promise<WasmCompileResult>
  /** Runs a test module in a WebAssembly sandbox. */
  run: (wasm: Uint8Array) => Promise<WasiRun>
}

export interface UnitTestProgram {
  runUnitTests: (args: RunUnitTestsArgs) => Promise<UnitTestRun>
  checkProgram: (args: CheckProgramArgs) => Promise<ProgramCheck>
}

type TestProgram =
  | { ok: true; programSt: string; pous: KnownPou[]; archives: StlibArchiveDTO[]; standIns: string[] }
  | { ok: false; stage: 'unsupported' | 'program'; output: string }

/**
 * The project's Structured Text as the unit test build compiles it: library blocks grafted in, C/C++ and Python
 * POUs replaced by empty stand-ins, preprocessed as the simulator build is. A library that is not installed is a
 * `program` failure and is reported first; a library shipping native blocks without their source is `unsupported`;
 * a project POU named like a library's native block is a `program` failure.
 */
async function prepareTestProgram(platform: UnitTestPlatform, projectData: PLCProjectData): Promise<TestProgram> {
  const loaded = await platform.loadLibraries(listedLibraryNames(projectData.libraries))
  if (loaded.missing.length > 0) {
    const output = `the project enables libraries that are not installed: ${loaded.missing.join(', ')}`
    return { ok: false, stage: 'program', output }
  }
  const archives = loaded.archives
  const missingSources = findLibrariesMissingNativeSources(projectData, archives)
  if (missingSources.length > 0) {
    const output = `these libraries ship C/C++ or Python blocks without their source: ${missingSources.join(', ')}`
    return { ok: false, stage: 'unsupported', output }
  }
  const grafted = graftLibraryBlocks(projectData, archives)
  if ('error' in grafted) return { ok: false, stage: 'program', output: grafted.error }
  const { projectData: testable, standIns } = withNativeStandIns(grafted.projectData)
  const messages: string[] = []
  const preprocessed = preprocessPous(
    testable,
    true,
    (level, message) => {
      if (level === 'error') messages.push(message)
    },
    undefined,
    archives.map((archive) => ({ functionBlocks: archive.manifest.functionBlocks })),
  )
  if (preprocessed.validationFailed) {
    const output = preprocessed.validationError ?? messages.join('\n')
    return { ok: false, stage: 'program', output: output || 'the project failed validation' }
  }
  const transpiled = await platform.transpile(preprocessed.projectData)
  if (transpiled.programSt === null || transpiled.errors.length > 0) {
    return { ok: false, stage: 'program', output: transpiled.errors.join('\n') || 'no Structured Text was generated' }
  }
  const pous = unitTestPous(preprocessed.projectData.pous)
  return { ok: true, programSt: transpiled.programSt, pous, archives, standIns }
}

/** The compiler port's `runUnitTests` and `checkProgram`, built on `platform`. */
export function createUnitTestProgram(platform: UnitTestPlatform): UnitTestProgram {
  return {
    async runUnitTests({ projectData, tests }) {
      const prepared = await prepareTestProgram(platform, projectData)
      if (!prepared.ok) return prepared
      const { programSt, pous, archives, standIns } = prepared
      const { runtimeHeaders, testHeader } = await platform.readHeaders()
      const built = await buildUnitTests({
        programSt,
        pous,
        tests,
        libraries: archives,
        runtimeHeaders,
        testHeader,
        compileToWasm: platform.compileToWasm,
      })
      if (!built.ok) return built
      const run = await platform.run(built.wasm)
      return standIns.length > 0 ? { ok: true, ...run, standIns } : { ok: true, ...run }
    },

    async checkProgram({ projectData }) {
      const prepared = await prepareTestProgram(platform, projectData)
      if (!prepared.ok) return prepared
      const checked = checkProgramSt(prepared.programSt, prepared.pous, prepared.archives)
      if (!checked.ok) return { ok: false, stage: 'program', output: checked.output }
      return { ok: true, standIns: prepared.standIns }
    },
  }
}
