/**
 * `openplc-cli compile` and `openplc-cli upload` — the Build and Build & Upload clicks.
 *
 * Both call `compileProgramFlow`, the orchestration behind the editor's
 * `CompilerPort.compileProgram`, through a CLI transport. Everything the flow
 * does — resolving the board from the catalogue, grafting library C++ blocks,
 * preprocessing POUs, shaping the pipeline arguments, interpreting the message
 * stream — is therefore the same code the button runs. The only difference
 * between the two commands is `compileOnly` and whether a runtime address and
 * token are supplied, exactly as it is between the two menu items.
 *
 * What stays here is the CLI's own part: reading the target and credentials off
 * argv, loading the project from disk, and rendering the result.
 */

import { join } from 'node:path'

import { HardwareModule } from '@root/backend/editor/hardware'
import { RuntimeApiClient } from '@root/backend/editor/runtime/runtime-api-client'
import type { OpenPLCStore } from '@root/frontend/store'
import { buildTypeContext } from '@root/frontend/utils/generate-iec-string-to-variables'
import { compileProgramFlow } from '@root/middleware/adapters/editor/compile-program-flow'
import type { CompileProgressEvent } from '@root/middleware/shared/ports/types'
import { evaluatePreBuildPlcGate } from '@root/middleware/shared/utils/build-gate/pre-build-plc-gate'
import {
  evaluateVariablesTextGate,
  variablesTextGateStateFor,
} from '@root/middleware/shared/utils/build-gate/variables-text-gate'
import { resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'

import { boolFlag, type ParsedArgs, stringFlag } from '../args'
import { createCliCompileTransport } from '../compile/cli-transport'
import { connectToRuntime } from '../connect-runtime'
import { resolveRuntimeCredentials } from '../credentials'
import { ErrorCode, ExitCode, type ExitCodeValue } from '../exit-codes'
import type { CliFailure, CliResult, Reporter } from '../output'
import { applyConnectionOverrides, type LoadedProject, loadProject } from '../project/load'

export interface BuildOptions {
  /** True for `upload`: connect to a runtime and let the pipeline flash it. */
  withUpload: boolean
  /**
   * Credentials supplied by an in-process caller, bypassing the flag/env lookup.
   * Used by `debug open --upload-if-needed`, which already holds them.
   */
  credentials?: { username: string; password: string }
}

/**
 * Everything a build needs, independent of where it was asked for.
 *
 * The seam between "what the caller wants" and "how it was typed". `debug open
 * --upload-if-needed` used to reach the upload by hand-building a `ParsedArgs`
 * literal, which meant a new required input on `upload` was an invisible runtime
 * failure on that path instead of a compile error. Adding a field here breaks
 * every caller that has not supplied it, which is the point.
 */
export interface BuildRequest {
  projectPath: string
  /** Overrides the board the project remembers. */
  target?: string
  host?: string
  port?: string
  credentials?: { username: string; password: string }
  /** Why credentials are absent, when the caller tried and could not give them. */
  credentialsProblem?: string
  /** `--create-user`: may bootstrap the first user on a fresh runtime. */
  mayCreateUser: boolean
  withUpload: boolean
  /** Defaults to `!withUpload`. False without an upload is Play on the simulator, which returns the module path. */
  compileOnly?: boolean
  cleanBuild: boolean
  autoApprove: boolean
  /** `--hmi-test-readout`: board firmware with HMI screens answers the test-only display-list readout. */
  hmiTestReadout?: boolean
  /** `--loop-test-readout`: bare-metal firmware answers the test-only loop readout (scan timing, TLS handshakes). */
  loopTestReadout?: boolean
}

/** The command line's entry: parse argv into a `BuildRequest`, then run it. */
export async function runBuild(
  store: OpenPLCStore,
  args: ParsedArgs,
  reporter: Reporter,
  options: BuildOptions,
): Promise<CliResult> {
  const projectPath = args.positionals[0] ?? stringFlag(args, 'project')
  if (!projectPath) {
    return reporter.failure(
      {
        code: ErrorCode.MissingArgument,
        message: 'Give the project directory, e.g. `openplc-cli compile ./my-project`',
      },
      ExitCode.Usage,
    )
  }

  // Resolved here, reported later: credentials are only REQUIRED for a target
  // reached through a runtime API, and which target that is is not known until
  // the board has been looked up.
  const resolved = options.credentials ?? resolveRuntimeCredentials(args)
  const failedToResolve = 'error' in resolved

  return executeBuild(
    store,
    {
      projectPath,
      target: stringFlag(args, 'target'),
      host: stringFlag(args, 'host') ?? stringFlag(args, 'address'),
      port: stringFlag(args, 'port'),
      credentials: failedToResolve ? undefined : resolved,
      credentialsProblem: failedToResolve ? resolved.error : undefined,
      mayCreateUser: boolFlag(args, 'create-user'),
      withUpload: options.withUpload,
      cleanBuild: boolFlag(args, 'clean'),
      autoApprove: boolFlag(args, 'yes'),
      hmiTestReadout: boolFlag(args, 'hmi-test-readout'),
      loopTestReadout: boolFlag(args, 'loop-test-readout'),
    },
    reporter,
  )
}

/** A build that succeeded, with what a caller needs to report or run it. */
export interface CompiledProject {
  ok: true
  project: LoadedProject
  target: string
  /** Where the upload went, for an upload to a network target. */
  host: string | null
  firmwarePath: string | undefined
  warnings: string[]
}

/** A build that failed; the failure has already been reported. */
export interface FailedBuild {
  ok: false
  result: CliResult
}

async function executeBuild(store: OpenPLCStore, request: BuildRequest, reporter: Reporter): Promise<CliResult> {
  const built = await compileProject(store, request, reporter)
  if (!built.ok) return built.result
  const { project, target, host } = built
  return reporter.success(
    {
      project: project.name,
      projectPath: project.projectPath,
      target,
      uploaded: request.withUpload,
      buildDirectory: join(project.projectPath, 'build', target),
      firmwarePath: built.firmwarePath,
      warnings: built.warnings,
    },
    () =>
      request.withUpload
        ? `Uploaded "${project.name}" to ${host ?? currentCommunicationPort(store) ?? 'the target'} (${target}).`
        : `Built "${project.name}" for ${target}.\nArtifacts: ${join(project.projectPath, 'build', target)}`,
  )
}

/**
 * Loads, gates and builds (and uploads, for `upload`) a project, reporting progress and any failure, but not the
 * result: the caller decides what success looks like.
 */
export async function compileProject(
  store: OpenPLCStore,
  request: BuildRequest,
  reporter: Reporter,
): Promise<CompiledProject | FailedBuild> {
  const fail = (failure: CliFailure, exitCode: ExitCodeValue): FailedBuild => ({
    ok: false,
    result: reporter.failure(failure, exitCode),
  })
  const projectPath = request.projectPath

  const loaded = await loadProject(store, projectPath)
  if (!loaded.success) {
    return fail({ code: ErrorCode.ProjectNotFound, message: loaded.error }, ExitCode.NotFound)
  }
  const project = loaded.project
  for (const warning of project.warnings) reporter.progress(`warning: ${warning}`)

  {
    const state = store.getState()
    const verdict = evaluateVariablesTextGate(
      variablesTextGateStateFor({
        pous: state.project.data.pous,
        editorFor: () => undefined,
        context: buildTypeContext(state.project.data.pous, state.project.data.dataTypes, state.libraries),
      }),
    )
    if (verdict.kind === 'refuse') {
      return fail({ code: ErrorCode.ProjectInvalid, message: verdict.reason }, ExitCode.CompileFailed)
    }
  }

  // The port dropdown and the address field, from argv.
  applyConnectionOverrides(store, { port: request.port, host: request.host })

  // The project remembers the board its dropdown was left on; `--target`
  // overrides it so one fixture can be built for several targets in a matrix.
  const target = request.target ?? project.board
  if (!target) {
    return fail(
      {
        code: ErrorCode.MissingArgument,
        message: 'This project names no board — pass --target, e.g. --target "OpenPLC Runtime v4"',
      },
      ExitCode.Usage,
    )
  }

  // Which arguments an upload needs is a property of the TARGET, and the editor
  // already answers it: `directUsbUpload` is the difference between a board it
  // flashes over USB (arduino-cli, needs a serial port) and one it reaches
  // through a runtime API (needs an address and credentials). Asking for a host
  // unconditionally made `upload` impossible for every Arduino-class board.
  const boards = await new HardwareModule().getAvailableBoards()
  const boardInfo = boards.get(target)
  if (!boardInfo) {
    return fail(
      {
        code: ErrorCode.TargetUnknown,
        message:
          `Board "${target}" is not available — it is neither in hals.json nor declared by an installed VPP ` +
          'package. Install its package in the editor, or check the name.',
      },
      ExitCode.NotFound,
    )
  }
  const capabilities = resolveTargetCapabilities(boardInfo)

  let runtime: RuntimeApiClient | null = null
  let host: string | null = null

  // Arduino-cli target uploaded over Ethernet (e.g. Siemens LOGO! 8.2): reached
  // by IP, but with no runtime-v4 API and no login — the board's own core does
  // the network flash. So it takes --host like a network target, but needs no
  // credentials and opens no runtime client.
  const isEthernetArduino = boardInfo.uploadMethod === 'ethernet'

  if (request.withUpload && isEthernetArduino) {
    host = request.host ?? null
    if (!host) {
      return fail(
        {
          code: ErrorCode.MissingArgument,
          message: `"${target}" is flashed over Ethernet — pass --host <address> (the device IP)`,
        },
        ExitCode.Usage,
      )
    }
  } else if (request.withUpload && capabilities.directUsbUpload) {
    // arduino-cli needs the port; the project may already remember it.
    if (!currentCommunicationPort(store)) {
      return fail(
        {
          code: ErrorCode.MissingArgument,
          message: `"${target}" is flashed over USB — pass --port <serial> (see \`openplc-cli devices\`)`,
        },
        ExitCode.Usage,
      )
    }
  } else if (request.withUpload) {
    host = request.host ?? null
    if (!host) {
      return fail(
        {
          code: ErrorCode.MissingArgument,
          message: `"${target}" is reached through its runtime API — pass --host <address> (see \`openplc-cli devices\`)`,
        },
        ExitCode.Usage,
      )
    }
    // Shared with `debug open`, including the first-user bootstrap a fresh
    // runtime needs (`--create-user`).
    // Required only on this branch — a USB target needs no login at all, which
    // is why the resolution upstream is allowed to have failed.
    if (!request.credentials) {
      return fail(
        {
          code: ErrorCode.MissingArgument,
          message:
            request.credentialsProblem ??
            'Runtime credentials are required: pass --credentials user:pass (or --user/--password)',
        },
        ExitCode.Usage,
      )
    }
    const connected = await connectToRuntime({
      host,
      credentials: request.credentials,
      mayCreateUser: request.mayCreateUser,
      onProgress: (m) => reporter.progress(m),
    })
    if (!connected.ok) {
      return fail({ code: connected.failure.code, message: connected.failure.message }, connected.failure.exitCode)
    }
    runtime = connected.value.runtime
  }

  // The same gate the GUI's build puts up. Targets that are not flashed over USB
  // run the FINAL build step ON the device, and doing that while the PLC is
  // scanning can stall the build or make the running program miss deadlines. The
  // GUI asks "Stop PLC and Continue?"; a CLI cannot ask, so it refuses and names
  // the flag — silently stopping someone's running PLC is not a default.
  if (runtime && host) {
    const gate = await ensurePlcStoppedForBuild({
      runtime,
      host,
      target,
      buildsOnDevice: !capabilities.directUsbUpload,
      autoApprove: request.autoApprove,
      reporter,
    })
    if ('error' in gate) {
      return fail(gate.error, gate.exitCode)
    }
  }

  reporter.progress(`${request.withUpload ? 'Building and uploading' : 'Building'} "${project.name}" for ${target}…`)

  // Did the build get as far as talking to the device? This is what separates
  // "the device refused it" from "it never compiled", and it replaces a check
  // on whether any line was logged at error level — which classified an ST
  // syntax error on an `upload` run as `upload_rejected` / exit 7, blaming a
  // device the build never reached. Every upload path emits `stage: 'upload'`
  // before it attempts anything (pipeline.ts: runtime v4, v3, arduino).
  let reachedUpload = false
  const warnings: string[] = []

  const result = await compileProgramFlow(
    {
      projectPath: project.projectPath,
      boardTarget: target,
      // The alias-resolved snapshot, from the same store action the button uses.
      projectData: project.compileReady,
      compileOnly: request.compileOnly ?? !request.withUpload,
      cleanBuild: request.cleanBuild,
      runtimeIpAddress: host,
      runtimeJwtToken: runtime?.tokens.getToken() ?? null,
      communicationPort: currentCommunicationPort(store) || undefined,
      vendorScreenData: project.vendorScreenData,
    },
    createCliCompileTransport(runtime, {
      hmiTestReadout: request.hmiTestReadout ?? false,
      loopTestReadout: request.loopTestReadout ?? false,
    }),
    (event: CompileProgressEvent) => {
      if (event.stage === 'upload') reachedUpload = true
      if (event.level === 'warning' && event.message) warnings.push(event.message)
      if (event.message) reporter.progress(event.level === 'error' ? `error: ${event.message}` : event.message)
    },
  )

  if (!result.success) {
    return fail(
      {
        code: request.withUpload && reachedUpload ? ErrorCode.UploadRejected : ErrorCode.CompileFailed,
        message: result.error ?? 'Compilation failed',
      },
      request.withUpload && reachedUpload ? ExitCode.TargetError : ExitCode.CompileFailed,
    )
  }

  return { ok: true, project, target, host, firmwarePath: result.hexPath, warnings }
}

/**
 * Apply the shared pre-build gate, obtaining consent the way a CLI can.
 *
 * The DECISION is `evaluatePreBuildPlcGate`, the same function the editor's
 * build button uses — so the two cannot disagree about when a build may start.
 * What differs is only the consent: the GUI shows "Stop PLC and Continue"; here
 * `--yes` is that click, the way `apt -y` is. Without it the command refuses,
 * because silently halting a running PLC from a script is not a default.
 */
async function ensurePlcStoppedForBuild(input: {
  runtime: RuntimeApiClient
  host: string
  target: string
  buildsOnDevice: boolean
  autoApprove: boolean
  reporter: Reporter
}): Promise<{ ok: true } | { error: CliFailure; exitCode: ExitCodeValue }> {
  const status = await input.runtime.getStatus(input.host)

  const verdict = evaluatePreBuildPlcGate({
    buildsOnDevice: input.buildsOnDevice,
    // A status call that failed means we could not establish a connection, which
    // the gate treats as "proceed" — the upload step reports it far better.
    connected: status.success,
    running: (status.status ?? '').toUpperCase().includes('RUNNING'),
  })
  if (verdict.kind === 'proceed') return { ok: true }

  if (!input.autoApprove) {
    return {
      error: {
        code: ErrorCode.TargetError,
        message: `${verdict.reason} Stop it first, or pass --yes to have this command stop it for you.`,
      },
      exitCode: ExitCode.TargetError,
    }
  }

  input.reporter.progress('--yes given: stopping the PLC before the build…')
  const stopped = await input.runtime.setPlcState(input.host, 'stop')
  if (!stopped.success) {
    return {
      error: {
        code: ErrorCode.TargetError,
        message: stopped.refusedBySwitch
          ? 'The PLC refused to stop: its physical mode switch is in RUN. Move it to STOP and retry.'
          : `Could not stop the PLC before building: ${stopped.error ?? 'unknown error'}`,
      },
      exitCode: ExitCode.TargetError,
    }
  }
  input.reporter.progress('PLC stopped before build.')
  return { ok: true }
}

/** The port the store now holds — after `--port` has been applied. */
function currentCommunicationPort(store: OpenPLCStore): string | undefined {
  return store.getState().deviceDefinitions.configuration.communicationPort || undefined
}

/**
 * Build (and optionally upload) a project from structured options.
 *
 * The seam `runBuild` sits on. `debug open --upload-if-needed` used to reach the
 * upload by hand-building a `ParsedArgs` literal and serialising credentials
 * into a `user:pass` string purely so `resolveRuntimeCredentials` could split
 * them again — which truncated a username containing a colon on that path and
 * only that path, and made any future required flag on `upload` an invisible
 * runtime failure instead of a compile error.
 */
export async function buildProject(
  store: OpenPLCStore,
  options: {
    projectPath: string
    target?: string
    host?: string
    port?: string
    credentials?: { username: string; password: string }
    withUpload: boolean
    cleanBuild?: boolean
    autoApprove?: boolean
    reporter: Reporter
  },
): Promise<CliResult> {
  return executeBuild(
    store,
    {
      projectPath: options.projectPath,
      target: options.target,
      host: options.host,
      port: options.port,
      credentials: options.credentials,
      // An in-process caller holds real credentials, so there is nothing to
      // bootstrap and nothing to explain.
      mayCreateUser: false,
      withUpload: options.withUpload,
      cleanBuild: options.cleanBuild ?? false,
      autoApprove: options.autoApprove ?? false,
    },
    options.reporter,
  )
}
