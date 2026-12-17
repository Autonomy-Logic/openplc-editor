/**
 * CompilerPort — Abstracts the PLC compilation pipeline.
 *
 * Editor adapter: Delegates to main process via IPC (local tools: STruC++, arduino-cli, the WebAssembly toolchain).
 * Web adapter:    Runs the shared pipeline in the browser (the WebAssembly toolchain for the simulator, WebRTC
 *                 for Runtime v4 uploads).
 *
 * The UI only knows "compile this project" and receives progress events.
 *
 * ## Editor IPC methods replaced:
 *   - window.bridge.runCompileProgram()
 *   - window.bridge.runDebugCompilation()
 *
 * ## Web service methods replaced:
 *   - callGenerateSt()
 *   - callCompileSt()
 *   - callGenerateDebug()
 *   - callGenerateGlueVars()
 *   - callCompileArduino()
 */

import type {
  CompileLibraryResult,
  CompileProgressEvent,
  CompileResult,
  DebugCompileResult,
  PLCProjectData,
  Unsubscribe,
} from './types'
import type { WasmCompileRequest, WasmCompileResult } from './wasm-toolchain-types'

/** A STruC++ test file (`TEST ... END_TEST` cases), by name. */
export interface UnitTestFile {
  fileName: string
  source: string
}

export interface RunUnitTestsArgs {
  projectData: PLCProjectData
  tests: UnitTestFile[]
}

/**
 * A unit test run: what the test runner printed and its exit code, or why it did not run. `stage` says what failed:
 * the project is not supported, its ST or the tests do not compile, or the toolchain failed. `standIns` names the
 * C/C++ and Python POUs that ran with an empty body.
 */
export type UnitTestRun =
  | { ok: true; stdout: string; stderr: string; exitCode: number; standIns?: string[] }
  | { ok: false; stage: 'unsupported' | 'program' | 'tests' | 'toolchain'; output: string }

export interface CheckProgramArgs {
  projectData: PLCProjectData
}

/**
 * Whether the project compiles, without building for a device. `standIns` names the C/C++ and Python POUs, which
 * are checked by their interface only: this build has no native toolchain, so their bodies are left out.
 */
export type ProgramCheck =
  | { ok: true; standIns: string[] }
  | { ok: false; stage: 'unsupported' | 'program'; output: string }

export interface CompileProgramArgs {
  projectData: PLCProjectData
  boardTarget: string
  projectPath: string
  communicationPort?: string
  compileOnly?: boolean
  cleanBuild?: boolean
  isSimulator?: boolean
  runtimeIpAddress?: string | null
  runtimeJwtToken?: string | null
  /** User-authored configuration-screen data
   *  (`DeviceConfiguration.vendorScreenData`).  Threaded through the
   *  port so the shared `runCompilePipeline` can emit `vpp_config.h`
   *  for arduino-cli VPP boards (Arduino Opta, P1AM).  The pipeline
   *  gates emission on the board's resolved `vppIo` capability;
   *  non-VPP boards ignore this. */
  vendorScreenData?: Record<string, unknown>
}

export interface DebugCompileArgs {
  projectData: PLCProjectData
  boardTarget: string
  projectPath: string
}

/**
 * Inputs for a library build.  The backend reads `library.json` from
 * the project root fresh on each invocation (the manifest tab's
 * surgical-save flow writes it ahead of the build click), so this
 * struct only needs the in-memory project data and the path; the
 * adapter doesn't have to round-trip the manifest contents through
 * the bridge.
 */
export interface CompileLibraryArgs {
  projectData: PLCProjectData
  projectPath: string
}

export interface CompilerPort {
  /**
   * Run the full compilation pipeline (project IR -> ST -> strucpp -> binary).
   * Emits progress events for UI feedback.
   */
  compileProgram(args: CompileProgramArgs, onProgress: (event: CompileProgressEvent) => void): Promise<CompileResult>

  /**
   * Run a debug-mode compilation that produces debug symbols.
   * Used before connecting the debugger to verify program integrity.
   */
  compileForDebug(
    args: DebugCompileArgs,
    onProgress: (event: CompileProgressEvent) => void,
  ): Promise<DebugCompileResult>

  /**
   * Build a `.stlib` archive from a Library Project on disk.
   * Editor: validates the manifest, runs the in-process ST transpiler,
   *   pipes the result through strucpp's library compiler, and
   *   writes the archive to `<projectPath>/build/<name>.stlib`.
   * Web (future): posts the project + manifest to a remote service
   *   that performs the same flow on the server side.
   *
   * Library builds are only valid for projects with `meta.type ===
   * 'plc-library'`.  Caller is expected to gate the invocation via
   * `projectCapabilities(meta).hasLibraryBuild`.
   *
   * Returns the artefact path on success, or an error string the
   * console renders directly.  The build is target-neutral: it runs
   * strucpp and nothing else, so a library that could never link on
   * one particular board still produces a valid archive.  Executing
   * the library is a separate action — see `composeLibraryDebugHarness`.
   */
  compileLibrary?(
    args: CompileLibraryArgs,
    onProgress: (event: CompileProgressEvent) => void,
  ): Promise<CompileLibraryResult>

  /**
   * Compile C and C++ sources to one WebAssembly module with the toolchain loaded at editor start. Objects of
   * unchanged sources are reused within the session. Compiler output comes back in `diagnostics`.
   */
  compileToWasm(request: WasmCompileRequest): Promise<WasmCompileResult>

  /**
   * Builds the project and STruC++ test files into one test runner with the same toolchain and runs it in a
   * WebAssembly sandbox. Absent where the toolchain cannot build tests.
   */
  runUnitTests?(args: RunUnitTestsArgs): Promise<UnitTestRun>

  /** Compiles the project as the unit test build does, with no tests and no device. */
  checkProgram?(args: CheckProgramArgs): Promise<ProgramCheck>

  /**
   * Subscribe to compilation output logs (stdout/stderr streaming).
   * Returns unsubscribe function.
   */
  onCompileOutput?(callback: (line: string) => void): Unsubscribe
}
