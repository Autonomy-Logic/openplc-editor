/**
 * Shared OpenPLC compile pipeline.
 *
 * Single source of truth for the full compile flow (Steps 0–13 in
 * the editor's canonical pipeline).  Editor and web both drive this
 * function through a `CompilerPlatformPort`; the platform port
 * abstracts the three places where platform truly differs (ST transpiler
 * transport, arduino-cli transport, runtime upload transport).
 * Everything else — preprocessing, ST transpile, strucpp compile,
 * conf authoring, defines authoring, bundle composition, ordering,
 * error formatting, log messages — is shared.
 *
 * Editor-canonical behaviour: every byte and every log line matches
 * what editor's `handleCompile` used to emit before this refactor.
 * The web pipeline will produce identical output once it lands on
 * this function in a follow-up PR.
 *
 * The function is pure with respect to side effects EXCEPT for the
 * platform port calls (subprocess spawns / HTTP requests) and the
 * `emit` callback (progress events).  No disk I/O, no globals.
 */

import {
  generateProjectCertTable,
  PROJECT_CERT_TABLE_FILE,
} from '../../../frontend/utils/certificates/generate-project-cert-table'
import {
  generateProjectCertsHeader,
  PROJECT_CERTS_HEADER_FILE,
} from '../../../frontend/utils/certificates/generate-project-certs-header'
import { generateModbusMasterHeader } from '../../../frontend/utils/modbus-master/generate-modbus-master-header'
import { generateMqttConfigHeader } from '../../../frontend/utils/mqtt/generate-mqtt-config-header'
import { buildOpcUaRuntimeConfig, generateOpcUaHeaderContent } from '../../../frontend/utils/opcua'
import type { S7CommSlaveConfigLike } from '../../../frontend/utils/s7comm'
import { generateS7CommHeaderContent } from '../../../frontend/utils/s7comm'
import { isVersionAtLeast } from '../../../frontend/utils/semver'
import type {
  CheckRuntimeVersionResult,
  CompilerPlatformPort,
  PlatformDeviceContext,
  PlatformLog,
  RuntimeV4Bundle,
} from '../../../middleware/shared/ports/compiler-platform-port'
import type { HmiBuildSources } from '../../../middleware/shared/ports/hmi-preview-types'
import type { StructuredCompileError } from '../../../middleware/shared/ports/types'
import { composeRuntimeV4Bundle } from '../../../middleware/shared/utils/library/compose-runtime-v4-bundle'
import {
  checkModbusMaster,
  isModbusRemoteDevice,
  type MasterIssue,
  type MasterTarget,
  resolveModbusMasterProfile,
  resolveRs485Pins,
  type Rs485Board,
  storedRs485Pins,
} from '../../../middleware/shared/utils/modbus-master-profile'
import { resolveModbusServerProfile } from '../../../middleware/shared/utils/modbus-server-profile'
import { checkNetworkBudget } from '../../../middleware/shared/utils/network-budget'
import {
  DEFAULT_S7_PROFILE,
  mqttBoardProfile,
  resolveAddressProducerCapabilities,
  resolveTargetCapabilities,
} from '../../../middleware/shared/utils/target-capabilities'
import { resolveHmiPanel } from '../../../middleware/shared/utils/target-capabilities/hmi-panel'
import type { BoardHalsCompileEntry } from '../firmware/build-arduino-cli-args'
import { buildArduinoCliCompileArgs } from '../firmware/build-arduino-cli-args'
import { isRetainConfigCapableRuntime, MIN_RETAIN_CONFIG_RUNTIME_VERSION } from '../firmware/runtime-version-gate'
import {
  describeEditorTooOldForRuntime,
  describeIncompatibleRuntime,
  describeMqttIncapableRuntime,
  describeVppRuntimeMismatch,
  isMqttCapableRuntime,
  isStrucppCompatibleRuntime,
} from '../firmware/runtime-version-gate'
import { composeHmiFirmware } from '../hmi/firmware/compose-hmi-firmware'
import { hmiRamOverflowMessage } from '../hmi/firmware/ram-overflow'
import { buildKnownPous, emitCompileErrorEvents } from '../library/program-build-helpers'
import { runProgramBuildPipeline } from '../library/program-build-pipeline'
import { mqttNetworkIssue } from '../mqtt/firmware/network-check'
import { mqttRamMarginMessage, mqttRamOverflowMessage } from '../mqtt/firmware/ram-fit'
import {
  describeUnavailableMqttBlocks,
  type PlcBuildLibraries,
  plcBuildLibraries,
  usesMqttClient,
} from '../mqtt/library'
import {
  type DependencyHintSurface,
  detectsMissingArduinoCore,
  missingArduinoCoreHint,
} from '../packages/arduino-dependencies'
import type { DevicePin } from '../types/PLC/devices'
// PLCProjectData is read from the schema-shape type (singular `configuration`)
// because that's the runtime shape the editor's pipeline operates on.
// The web adapter currently keeps the renderer store in the port-shape
// (plural `configurations`) and converts at the pipeline entry — see C1
// in the architectural plan.
import type { PLCProjectData } from '../types/PLC/open-plc'
import { materialiseOpcUaCredentials } from './opcua-credentials'
import { buildSimulatorWasmRequest, SIMULATOR_CXX_FLAGS } from './steps/build-simulator-wasm-request'
import { buildCBlocksFromPous, composeFirmwareBundle } from './steps/compose-firmware-bundle'
import {
  computeIoImage,
  describeDuplicateOutput,
  describeIoImageSizes,
  describeUnbackedBail,
  describeUnbackedLocations,
  describeUnsupportedArea,
  IMAGE_AREAS_BAREMETAL,
  IMAGE_AREAS_RUNTIME_V4,
} from './steps/compute-io-image'
import { generateRuntimeConfs } from './steps/generate-confs'
import { generateDefinesContent, generateProgramMd5Header } from './steps/generate-defines'
import { generateImageConf } from './steps/generate-image-conf'
import { generateRetainConf } from './steps/generate-retain-conf'
import { generateVppConfigContent } from './steps/generate-vpp-config'
import { buildHmiArtefactStep, HMI_UNSUPPORTED_RUNTIME, hmiNoPanelMessage } from './steps/hmi-artefact'
import {
  isBuildNetworkEnabled,
  narrowModbusTransports,
  resolveServedRtuUart,
  selectModbusServer,
  servesModbusTcp,
} from './steps/modbus-defines'
import { simulatorLibraryUnits } from './steps/simulator-library-units'
import { findEmptyFbdVariables } from './steps/validate-empty-variables'

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/**
 * Stages the pipeline emits during a single run.  Each stage carries
 * an info / warning / error message and (for compile errors) the
 * structured `compileError` payload the renderer's click-to-navigate
 * keys off.
 */
export interface PipelineProgressEvent {
  stage:
    | 'preprocess'
    | 'validate'
    | 'st'
    | 'strucpp'
    | 'confs'
    | 'firmware-bundle'
    | 'runtime-v4-bundle'
    | 'hmi'
    | 'embed-c-blocks'
    | 'arduino-compile'
    | 'simulator-compile'
    | 'runtime-version'
    | 'upload'
    | 'done'
    | 'error'
  message: string
  level: 'info' | 'warning' | 'error'
  compileError?: StructuredCompileError
}

/**
 * Slice of a `hals.json` board entry the pipeline reads.  Superset
 * of `BoardHalsCompileEntry` (used by `buildArduinoCliCompileArgs`)
 * plus the optional `define` field used by `generateDefinesContent`.
 * Caller passes the relevant entry from its platform's `hals.json`;
 * both platforms ship a byte-identical `hals.json` so the entry
 * shape is the same.
 */
export interface BoardHalsBuildEntry extends BoardHalsCompileEntry {
  /** Per-board #defines, fed through to `generateDefinesContent` as
   *  the `// Board defines` section. */
  define?: string | string[]
  /** Names of the device's configuration screens, and the physical transport it
   *  exposes. Forwarded from the VPP manifest so the pipeline can resolve the
   *  SAME Modbus profile the screen resolves — what the board can serve over is
   *  the board's to state, and the emitter had no access to it. */
  vppScreenNames?: string[]
  serialPorts?: string[]
  defaultSerial?: string
  networkInterfaces?: string[]
  /** RS-485 enable pin the package fixes per UART, from the manifest's `rs485FixedPins`. */
  rs485FixedPins?: Record<string, string>
  /** True when the board takes RS-485 pins per UART (`BoardBuildInfo.perUartAware`). Absent → legacy board. */
  perUartAware?: boolean
  /** The manifest's `defaults.pins.pull`, forwarded to `generateDefinesContent` for `PINPULL_DIN`. */
  pinPull?: import('../../../middleware/shared/ports/types').PinPullSpec
  /** Prebuilt arduino-hal (provisioning="prebuilt"): the precompiled Arduino
   *  library dir, linked via a 2nd `--library`. Present only for arduino
   *  prebuilt boards (the `source` HAL still compiles as the integration layer).
   *  Sourced from the VPP manifest `device.hal.precompiledLibrary`. */
  precompiledLibraryDir?: string
  /** Upload transport for arduino-cli targets. Absent/"serial" (default):
   *  serial-port upload. "ethernet": network upload, with the device IP passed
   *  as arduino-cli's `--port`. From `target.uploadMethod`. */
  uploadMethod?: 'serial' | 'ethernet'
  /** Compiler / runtime identifier (`'arduino-cli' | 'openplc-compiler'
   *  | 'simulator'`).  Used by `resolveTargetCapabilities`'s
   *  preset lookup — without this the resolver can't pick the right
   *  capability defaults for the board. */
  compiler?: string
  /** Truthy when the board came from a VPP package.  Lets the
   *  capability resolver flip `vppIo` on for v4-derived VPP boards
   *  that didn't ship an explicit capability block. */
  vpp?: unknown
  /** Per-board capability overrides — same source-of-truth contract
   *  as the other per-board fields above.  Merged by
   *  `resolveTargetCapabilities` on top of the compiler preset, so a
   *  manifest can opt into `vppIo: true` without declaring the full
   *  block.  Critical for the Opta + future arduino-cli VPP boards:
   *  without forwarding this through the pipeline, `vppIo` resolves
   *  to false and `vpp_config.h` never gets generated, leaving the
   *  HAL with an unresolved `#include "vpp_config.h"`. */
  capabilities?: Partial<import('../../../middleware/shared/utils/target-capabilities/types').TargetCapabilities>
}

export interface RunCompilePipelineArgs {
  /** Source project (renderer-side store flat shape).  Pipeline
   *  internally preprocesses to canonical schema shape before
   *  threading through downstream steps. */
  projectData: PLCProjectData
  /** Board target identifier from the user's selection (e.g. `'OpenPLC
   *  Simulator'`, `'OpenPLC Runtime v4 (RPi)'`, `'Arduino Mega 2560'`). */
  boardTarget: string
  /** Runtime identifier from the matching `hals.json` entry:
   *  `'simulator'` (OpenPLC Simulator), `'arduino-cli'` (direct Arduino board),
   *  `'openplc-compiler'` (runtime v4 vPLC). */
  boardRuntime: string
  /** Resolved `hals.json` entry for `boardTarget`.  Carries the
   *  per-board `define` field consumed by `generateDefinesContent`
   *  and the `platform` / c_flags / cxx_flags arduino-cli passes
   *  through. */
  boardEntry: BoardHalsBuildEntry
  /** Pin mappings parsed from `devices/pin-mapping.json`.  Threaded
   *  through to `generateDefinesContent` for the `PINMASK_*` and
   *  `NUM_*` defines. */
  devicePinMapping: DevicePin[]
  /** `true` when the user picked the simulator board.  Drives whether
   *  the pipeline returns after arduino-cli compile (simulator) or
   *  goes on to upload (physical Arduino). */
  isSimulator: boolean
  /** `true` when the runtime is the OpenPLC v4 vPLC (boardRuntime
   *  `'openplc-compiler'` + `boardTarget !== 'OpenPLC Runtime v3'`).
   *  Drives the v4 bundle path (composeRuntimeV4Bundle + uploadRuntimeV4). */
  isRuntimeV4: boolean
  /** `true` when the runtime is the legacy v3 (boardTarget ===
   *  `'OpenPLC Runtime v3'`).  Drives the v3 embed-c-blocks path. */
  isRuntimeV3: boolean
  /** `true` when the caller only wants a compile, no upload.  The
   *  pipeline still runs through every step but returns before the
   *  upload phase. */
  compileOnly: boolean
  /** Pre-loaded `.stlib` archives the strucpp compile needs.
   *  Resolved by the adapter (editor: from `node_modules/strucpp/lib`
   *  + user-installed pool; web: from bundled assets). */
  libraryArchives: unknown[]
  /** Library names the project enables but couldn't be resolved.
   *  Strucpp's pre-compile gate fails fast on these with a clear
   *  message. */
  missingLibraries: string[]
  /** Firmware skeleton — bundled `Baremetal.ino`, Arduino HAL,
   *  strucpp runtime headers, simulator HAL adapter.  Editor: from
   *  filesystem; web: from `import.meta.glob`.  Contents byte-
   *  identical between repos. */
  firmwareSkeleton: Record<string, string>
  /** Strucpp runtime headers keyed under `strucpp_runtime/include/<filename>`.
   *  Only used by `composeRuntimeV4Bundle`; pass empty for the
   *  simulator path. */
  strucppRuntimeHeaders: Record<string, string>
  /** Server-resolved path to the avr-libstdcpp include directory.
   *  Threaded through to `buildArduinoCliCompileArgs`.  Empty string
   *  when not applicable (e.g. non-AVR cores). */
  avrLibStdCppInclude: string
  /** When `false`, arduino-cli runs with `--jobs 1` (web sandbox
   *  default).  When `true`, defaults to `--jobs 0` (editor's
   *  use-every-core). */
  arduinoCliParallel: boolean
  /** Device context for upload steps.  `undefined` when the caller
   *  is compile-only or the runtime upload step won't run.  The
   *  pipeline never inspects this — it just forwards through. */
  deviceContext?: PlatformDeviceContext
  /** Serial port to hand to `arduino-cli upload --port` when the
   *  build targets a physical Arduino board.  Captured from the
   *  user's device-board UI picker — the renderer reads it from the
   *  store at compile time and passes it through unchanged.  When
   *  absent (older callers, runtime v4 / simulator paths), the
   *  pipeline still threads `''` through so the editor adapter can
   *  fall back to its legacy `devices/configuration.json` disk
   *  read.  Ignored entirely on simulator + runtime-v3/v4 branches. */
  communicationPort?: string
  /** Device IP for a board whose VPP declares `uploadMethod: "ethernet"` — the
   *  ethernet counterpart of `communicationPort`, and handled the same way: the
   *  caller's value (the CLI's `--host`, the store's in the GUI) is preferred
   *  by the adapter over the project file's persisted `runtimeIpAddress`, which
   *  lags whatever the user just asked for. Absent on every serial board. */
  runtimeIpAddress?: string
  /** Optional cache hook for the strucpp debug-map.json bytes — the
   *  debugger reads these out of memory to map debug variable
   *  addresses without re-reading the file.  Called once per
   *  successful strucpp compile. */
  cacheDebugData?: (md5: string, debugMapJson: string) => void
  /**
   * This editor's own version, compared against the `minEditorVersion`
   * a runtime publishes at `GET /api/capabilities` (DOPE-448).
   *
   * Injected rather than imported: `APP_VERSION` lives in
   * `frontend/data/`, and the layer rules forbid `backend/shared/`
   * from reaching into `data` — correctly, since which build is
   * running is a fact about the host app, not about the compile.
   *
   * Absent means the caller opts out of the check, so the gate is
   * inert for callers written before it existed.
   */
  editorVersion?: string
  /** Persisted VPP Modbus screen state for the target device,
   *  sourced from `DeviceConfiguration.vendorScreenData` under
   *  the `modbus_rtu` / `modbus_tcp` keys.  Threaded straight
   *  through to `generateDefinesContent`, which emits the
   *  matching `MBSERIAL_*` / `MBTCP_*` macros for non-simulator
   *  Arduino targets.  Web passes `undefined` until the VPP
   *  Modbus screen lands on the web build. */
  vppModbusState?: import('./steps/modbus-defines').VppModbusScreenState
  /** The project's persistent-storage (RETAIN) settings, from
   *  `DeviceConfiguration.persistentStorage`.  Emitted into the
   *  runtime-v4 bundle as `retain.conf`, which the upload installs
   *  on the device.  Absent for a project that never configured
   *  storage — see `generateRetainConf`, where absence is a
   *  meaningful answer rather than a missing input. */
  persistentStorage?: import('../../../middleware/shared/ports/types').PersistentStorageSettings
  /** True when the selected target's VPP declares that its own driver
   *  handles retention (`hidesNativeScreens` includes
   *  `'persistent-storage'`).  Suppresses `retain.conf` entirely, which
   *  is what makes the runtime remove any copy the device still has and
   *  leaves the vendor's driver as the only store. */
  targetHidesPersistentStorage?: boolean
  /** User-authored configuration-screen data from
   *  `DeviceConfiguration.vendorScreenData`.  The platform adapter
   *  reads `devices/configuration.json` (editor) or the store (web)
   *  and forwards the `vendorScreenData` field as-is.  Threaded into
   *  the shared `generateVppConfigContent` helper for arduino-cli
   *  boards whose VPP package declares `vppIo: true` (Arduino Opta,
   *  P1AM).  When `vppIo` resolves to `false` or this field is
   *  absent, the pipeline skips `vpp_config.h` emission and the
   *  firmware skeleton's placeholder stays.
   *
   *  Deliberately the only adapter-specific input the VPP-config
   *  flow needs — `vppIo` itself is derived inside the pipeline by
   *  `resolveTargetCapabilities(boardEntry)`, keeping capability
   *  semantics in one place. */
  vendorScreenData?: Record<string, unknown>
  /** Where to tell the user how to repair a missing core when arduino-cli fails on one.
   *  Absent means no hint, for hosts that do not install cores. */
  dependencyHintSurface?: DependencyHintSurface
  /** The project's HMI (`hmiBuildSources`), null when it has no screens. Runtime v4 builds ship it as `hmi/`; the
   *  simulator leaves it out; any other target without an `hmi` capability refuses it before compiling. */
  hmi: HmiBuildSources | null
  /** Compiles the HMI's test-only display-list readout (function codes 0x4F, 0x50) into a board firmware with a
   *  panel. Only `openplc-cli compile --hmi-test-readout` sets it. */
  hmiTestReadout?: boolean
  /** Compiles the loop test readout (function code 0x51: scan timing and TLS handshake counts) into a bare-metal
   *  firmware. Only `openplc-cli compile --loop-test-readout` sets it. */
  loopTestReadout?: boolean
}

export interface RunCompilePipelineResult {
  success: boolean
  /** Structured strucpp diagnostics from this run.  Carries
   *  the per-error events the renderer's navigation keys off. */
  errors?: StructuredCompileError[]
  /** Compiled firmware: the WebAssembly module for the simulator, the
   *  arduino-cli output for a board when it produced a `.hex`.
   *  `undefined` when the pipeline targeted runtime v4 or failed
   *  before compile. */
  binary?: Uint8Array
  /** MD5 of the strucpp-compiled `program.st`.  Echoed back so
   *  callers can use it as a cache key (program_md5.h PROGRAM_MD5
   *  refers to it). */
  md5?: string
  /** `true` when an upload step ran successfully (runtime v4 upload,
   *  arduino direct upload, or runtime v3 upload).  `false` when
   *  the pipeline returned via `compileOnly` or before reaching
   *  upload. */
  uploaded?: boolean
}

// ---------------------------------------------------------------------------
// Internal: emit helpers
// ---------------------------------------------------------------------------

function makePlatformLog(
  emit: (event: PipelineProgressEvent) => void,
  stage: PipelineProgressEvent['stage'],
): PlatformLog {
  return (message, level) => emit({ stage, message, level })
}

// ---------------------------------------------------------------------------
// Internal: bail helpers (single point for the "stop the pipeline" message)
// ---------------------------------------------------------------------------

function bailError(
  emit: (event: PipelineProgressEvent) => void,
  stage: PipelineProgressEvent['stage'],
  message: string,
  errors?: StructuredCompileError[],
): RunCompilePipelineResult {
  emit({ stage, message, level: 'error' })
  emit({ stage: 'error', message: 'Stopping compilation process.', level: 'error' })
  return { success: false, errors }
}

/** Emits every error of `issues` at `stage`, then stops the pipeline on the last one. */
function bailIssues(
  emit: (event: PipelineProgressEvent) => void,
  stage: PipelineProgressEvent['stage'],
  issues: MasterIssue[],
): RunCompilePipelineResult {
  const errors = issues.filter((issue) => issue.severity === 'error')
  for (const issue of errors.slice(0, -1)) {
    emit({ stage, message: issue.message, level: 'error' })
  }
  return bailError(emit, stage, errors[errors.length - 1]?.message ?? 'Stopping compilation process.')
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/**
 * Run the full compile pipeline for a single project.  Branches on
 * `isRuntimeV4` / `isRuntimeV3` / `isSimulator` to drive the four
 * editor-canonical paths:
 *
 *   - Runtime v4 (openplc-compiler runtime): preprocess → ST →
 *     strucpp → confs → composeRuntimeV4Bundle → version check →
 *     uploadRuntimeV4.
 *   - Simulator:                            preprocess → ST →
 *     strucpp → defines → composeFirmwareBundle → compileToWasm →
 *     return the module.
 *   - Arduino direct (physical board):     preprocess → ST → strucpp →
 *     defines → composeFirmwareBundle → compileArduino, then
 *     uploadArduinoBoard.
 *   - Runtime v3 (legacy):                  preprocess → ST →
 *     strucpp → embed c-blocks → uploadRuntimeV3.
 *
 * Each branch returns the canonical `RunCompilePipelineResult`
 * shape — `success`, `errors`, `binary`, `md5`, `uploaded` — that
 * adapters surface to their `CompilerPort` callers.
 */
export async function runCompilePipeline(
  args: RunCompilePipelineArgs,
  port: CompilerPlatformPort,
  emit: (event: PipelineProgressEvent) => void,
): Promise<RunCompilePipelineResult> {
  try {
    return await runCompilePipelineInner(args, port, emit)
  } catch (error) {
    // Any unhandled throw (data shape mismatch, port impl crash,
    // strucpp module load failure) surfaces here as a single error
    // event so the renderer's IPC channel doesn't hang waiting on a
    // success/failure that never arrives.
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
    emit({ stage: 'error', message: `Unhandled pipeline error: ${message}`, level: 'error' })
    emit({ stage: 'error', message: 'Stopping compilation process.', level: 'error' })
    return { success: false }
  }
}

async function runCompilePipelineInner(
  args: RunCompilePipelineArgs,
  port: CompilerPlatformPort,
  emit: (event: PipelineProgressEvent) => void,
): Promise<RunCompilePipelineResult> {
  const {
    projectData,
    boardTarget,
    boardRuntime,
    boardEntry,
    devicePinMapping,
    isSimulator,
    isRuntimeV4,
    isRuntimeV3,
    compileOnly,
    libraryArchives: givenLibraryArchives,
    missingLibraries,
    firmwareSkeleton,
    strucppRuntimeHeaders,
    avrLibStdCppInclude,
    arduinoCliParallel,
    deviceContext,
    communicationPort,
    runtimeIpAddress,
    cacheDebugData,
    vppModbusState,
    persistentStorage,
    targetHidesPersistentStorage,
    vendorScreenData,
    editorVersion,
    dependencyHintSurface,
    hmi,
    hmiTestReadout,
    loopTestReadout,
  } = args

  // Resolve the board's effective capabilities from `boardEntry`.
  // Single source of truth — the same helper that gates the
  // backplane UI in the renderer.  `boardEntry` may not be typed as
  // BoardInfoLike, but the runtime shape (capabilities + compiler +
  // optional vpp flag) is compatible — the resolver only reads
  // those fields and treats unknowns as missing.
  const targetCapabilities = resolveTargetCapabilities(boardEntry)

  let plcLibraries: PlcBuildLibraries
  try {
    plcLibraries = plcBuildLibraries(givenLibraryArchives, targetCapabilities)
  } catch (error) {
    return bailError(emit, 'strucpp', error instanceof Error ? error.message : String(error))
  }
  const libraryArchives = plcLibraries.archives

  if (hmi && !isRuntimeV4 && !isSimulator && !targetCapabilities.hmi) {
    return bailError(emit, 'validate', hmiNoPanelMessage(boardTarget))
  }

  // ---------------------------------------------------------------------
  // Step 0a: Size the I/O image from the project, and refuse a located
  // declaration the target cannot honour.
  //
  // Here rather than inside either branch: the figure feeds the runtime-v4
  // bundle AND the arduino-cli defines, and computing it once is what keeps
  // the two from disagreeing (FR05).
  //
  // TWO TARGETS ARE EXEMPT, and for the same reason: we do not size what we
  // cannot measure, and a target we do not size must not be gated either.
  //
  //   - Runtime v3 receives plain ST and sizes its own image. We emit nothing
  //     for it and know nothing about its buffers.
  //   - The SIMULATOR has no address producers by construction. Its
  //     capability block declares `pinMapping: false`, which hides the pin
  //     table, and nothing seeds pins for a new project — so `PINMASK_DIN`
  //     comes out empty, `NUM_DISCRETE_INPUT` comes out 0, and
  //     `simulator.cpp`'s I/O loops run zero times. Located I/O on the
  //     simulator is therefore already inert today. Gating it would refuse
  //     projects for a producer the user has no way to create, and sizing it
  //     would hand the firmware an all-zero image, which is worse than the
  //     header's own defaults. It keeps those defaults.
  // ---------------------------------------------------------------------
  const sizesTheImage = !isRuntimeV3 && !isSimulator

  const ioImage = computeIoImage({
    projectData,
    devicePinMapping,
    vendorScreenData,
    // NOT `targetCapabilities`: that answers `EMPTY_CAPABILITIES` for an entry
    // that declares nothing, which reads as "no producers at all" and would
    // size every area to zero and then refuse the build.
    capabilities: resolveAddressProducerCapabilities(boardEntry),
    // The STRICT resolver here, unlike the producer one above, and the
    // difference is deliberate. For producers, a board that does not resolve
    // has to read as permissive or the store and the compiler disagree about
    // which addresses are taken. For servers the safe direction is the other
    // way: a target we cannot place has not been shown to run any server, and
    // sizing the firmware from a config it may never receive is the failure
    // this scoping exists to prevent.
    serverCapabilities: resolveTargetCapabilities(boardEntry),
    areas: isRuntimeV4 ? IMAGE_AREAS_RUNTIME_V4 : IMAGE_AREAS_BAREMETAL,
  })

  if (sizesTheImage && (ioImage.unsupported.length > 0 || ioImage.unbacked.length > 0)) {
    // Both lists, not the first non-empty one: a project can carry each kind of
    // mistake, and reporting one round at a time turns a single fix into
    // several compile attempts.
    for (const issue of ioImage.unsupported) {
      emit({ stage: 'validate', message: describeUnsupportedArea(issue, boardTarget), level: 'error' })
    }
    for (const message of describeUnbackedLocations(ioImage.unbacked)) {
      emit({ stage: 'validate', message, level: 'error' })
    }
    return bailError(emit, 'validate', describeUnbackedBail(ioImage.unbacked))
  }

  // TWO WRITERS ON ONE OUTPUT IS A WARNING, NOT A REFUSAL.
  //
  // IEC 61131-3 does not forbid it: a located variable may be declared in more
  // than one POU, and which write survives is then the programmer's business,
  // not the editor's. Where the standard does not restrict, neither do we.
  //
  // It is still worth saying. The addresses are global, so the last write in
  // the scan wins and which one that is depends on POU order — a fact that is
  // invisible in either declaration on its own. So the compile reports it and
  // continues, and the amber glyph says the same thing at edit time.
  if (sizesTheImage) {
    for (const issue of ioImage.duplicateOutputs) {
      emit({ stage: 'validate', message: describeDuplicateOutput(issue), level: 'warning' })
    }
  }

  // WHERE EACH NUMBER CAME FROM, not just what it is.
  //
  // Both emitters are downstream of here — the `#define` block for bare metal
  // and `image.conf` for v4 — so this is the one place that serves both, the
  // same reason the sizer itself is called here rather than in each branch.
  //
  // The size alone is untraceable. Three contributors can size an area and the
  // image takes the largest, so `%QW = 1024` might be the program's producers
  // or might be a Modbus slave config nobody has opened in a year, and which
  // one it is decides what the user changes. That is sharpest for a project
  // that came from somewhere else: it arrives with a `bufferMapping` and an
  // `s7commSlaveConfig` already in it, and nothing in the editor says so.
  //
  // Info level and only for the targets that actually size: v3 and the
  // simulator keep their firmware defaults, so a line here would describe an
  // image neither of them receives.
  if (sizesTheImage) {
    for (const line of describeIoImageSizes(ioImage)) {
      emit({ stage: 'validate', message: line, level: 'info' })
    }
  }

  // ---------------------------------------------------------------------
  // Step 0: Use the already-preprocessed project data.
  //
  // Preprocessing (Python POU → ST stub conversion + C/C++ POU
  // sidecar extraction) runs on each platform's renderer side
  // BEFORE the pipeline is called — editor does it in the
  // compile-action that posts the IPC message, web does it in its
  // compile-adapter before invoking the pipeline.  Doing it again
  // here would double-process the data (and on editor the IPC
  // shape-conversion makes preprocessPous's port-shape assumptions
  // fail at runtime).  The pipeline trusts that `projectData.pous`
  // are already in ST form and that `originalCppPous` is attached
  // when the project has C/C++ POUs.
  // ---------------------------------------------------------------------
  const processedData = projectData as PLCProjectData & {
    originalCppPous?: Array<{ name: string; code: string; variables: unknown[] }>
  }
  const originalCppPous = processedData.originalCppPous ?? []

  // ---------------------------------------------------------------------
  // Step 0b: Reject blank FBD variable blocks before the ST transpile.
  //
  // An unnamed FBD in/out variable has no expression for the ST
  // transpiler to emit, producing invalid code downstream.  Catch it
  // here and tell the user exactly which POU to fix.
  // ---------------------------------------------------------------------
  const emptyVariables = findEmptyFbdVariables(processedData)
  if (emptyVariables.length > 0) {
    for (const variable of emptyVariables) {
      const where =
        variable.connectedTo !== null ? `connected to ${variable.connectedTo}` : `at x=${variable.x}, y=${variable.y}`
      emit({
        stage: 'validate',
        message: `POU "${variable.pouName}": an FBD ${variable.kind} variable block has no name (${where}). Name it before compiling.`,
        level: 'error',
      })
    }
    return bailError(emit, 'validate', 'Compilation aborted: name all variable blocks and try again.')
  }

  // ---------------------------------------------------------------------
  // A firmware build serves exactly one Modbus slave: `modbus.slaveid` is a
  // single global and `init_mbregs` is called once. The editor lets a project
  // carry several on purpose, because a project moves between targets, so the
  // refusal lands here rather than at creation — and it names them, because
  // "only one server is allowed" leaves the user to guess which to turn off.
  // ---------------------------------------------------------------------
  const modbusSelection = selectModbusServer(processedData.servers as never)
  // Whether this build COMPILES the server into firmware macros. The simulator
  // and the openplc-compiler runtimes do not, so narrowing their transports
  // would warn about a macro nothing reads.
  const targetServesOneSlave = !isRuntimeV4 && !isSimulator && boardRuntime !== 'openplc-compiler'
  // Whether exactly one slave configuration reaches the device, by whichever
  // route: Runtime v4 ships `conf/modbus_slave.json`, bare metal ships macros.
  // A target that serves no slave has nothing to be in conflict about, and the
  // simulator's flags are UX rather than a slave it runs.
  const oneSlaveConfigShips = !isSimulator && (targetCapabilities.modbusTcpServer || targetCapabilities.modbusRtuServer)
  if (oneSlaveConfigShips && modbusSelection.conflict) {
    return bailError(
      emit,
      'validate',
      `Compilation aborted: this target serves one Modbus server, and ${modbusSelection.conflict.join(', ')} are all enabled. Turn off all but one.`,
    )
  }

  // ---------------------------------------------------------------------
  // What the project asks to serve, narrowed to what the board can carry.
  //
  // The transports are the project's, the carriers are the board's, and until
  // now only the SCREEN intersected them: `resolveModbusServerProfile` gated the
  // UI while the emitter took `server.transports` at face value. So a server
  // seeded `['tcp']` on a board that ships no Network screen compiled `MBTCP`
  // and `MBTCP_ETHERNET` into a firmware with no stack -- `ETH.begin()` that
  // never links -- and no `MBSERIAL` either, leaving the board answering
  // nothing on either transport while the screen said it was not serving yet.
  //
  // Same resolver as the screen, on purpose. Two derivations of this answer is
  // exactly how the two came to disagree.
  // ---------------------------------------------------------------------
  const modbusProfile = resolveModbusServerProfile({
    compiler: boardEntry.compiler,
    ...(boardEntry.platform ? { platform: boardEntry.platform } : {}),
    ...(boardEntry.capabilities ? { capabilities: boardEntry.capabilities } : {}),
    ...(boardEntry.vppScreenNames
      ? { vpp: { screens: Object.fromEntries(boardEntry.vppScreenNames.map((name) => [name, true])) } }
      : {}),
    ...(boardEntry.networkInterfaces ? { networkInterfaces: boardEntry.networkInterfaces } : {}),
    ...(boardEntry.serialPorts ? { serialPorts: boardEntry.serialPorts } : {}),
    ...(boardEntry.defaultSerial ? { defaultSerial: boardEntry.defaultSerial } : {}),
  })

  // Same gate as the conflict refusal above, and for the same reason: only a
  // target that builds THIS firmware reads these macros. Runtime v4 serves from
  // `conf/modbus_slave.json` and the simulator from a fixed block, so narrowing
  // there would warn about a transport neither of them was going to read --
  // noise on a project that is merely passing through another target.
  const modbusServer = !targetServesOneSlave
    ? modbusSelection.server
    : narrowModbusTransports(modbusSelection.server, modbusProfile.transports, (dropped) => {
        // Named, not silent. A dropped transport is the difference between the
        // firmware the user asked for and the one they get, and on a board with no
        // console there is nowhere else for them to find out.
        for (const transport of dropped) {
          emit({
            stage: 'validate',
            level: 'warning',
            message:
              transport === 'tcp'
                ? 'Modbus TCP was requested, but this board declares no network carrier. It was left out of the build.'
                : 'Modbus RTU was requested, but this board declares no serial transport for it. It was left out of the build.',
          })
        }
      })

  const masterTarget: MasterTarget = isRuntimeV3
    ? 'runtime-v3'
    : isSimulator
      ? 'simulator'
      : isRuntimeV4
        ? 'runtime-v4'
        : 'baremetal'
  const masterProfile = resolveModbusMasterProfile(
    {
      ...(boardEntry.compiler ? { compiler: boardEntry.compiler } : {}),
      ...(boardEntry.serialPorts ? { serialPorts: boardEntry.serialPorts } : {}),
      ...(boardEntry.defaultSerial ? { defaultSerial: boardEntry.defaultSerial } : {}),
    },
    targetCapabilities,
  )
  const rs485Board: Rs485Board = {
    ...(boardEntry.serialPorts ? { serialPorts: boardEntry.serialPorts } : {}),
    ...(boardEntry.rs485FixedPins ? { rs485FixedPins: boardEntry.rs485FixedPins } : {}),
    perUartAware: boardEntry.perUartAware === true,
  }
  const remoteDevices = processedData.remoteDevices ?? []
  const rtuServerUart =
    masterTarget === 'baremetal' ? resolveServedRtuUart(modbusServer, boardEntry.defaultSerial) : null
  const rs485Pins =
    masterTarget === 'baremetal' ? resolveRs485Pins(vppModbusState ?? {}, rs485Board, rtuServerUart) : {}
  const buildNetworkEnabled = vppModbusState !== undefined && isBuildNetworkEnabled(vppModbusState, modbusServer)
  const masterIssues = checkModbusMaster({
    devices: remoteDevices,
    profile: masterProfile,
    board: {
      ...(boardEntry.serialPorts ? { serialPorts: boardEntry.serialPorts } : {}),
      ...(boardEntry.defaultSerial ? { defaultSerial: boardEntry.defaultSerial } : {}),
      rs485Pins: masterTarget === 'baremetal' ? storedRs485Pins(vppModbusState ?? {}, rs485Board, rtuServerUart) : {},
    },
    rtuServerUart,
    networkEnabled: masterTarget !== 'baremetal' || buildNetworkEnabled,
    target: masterTarget,
    hasRemoteDevices: remoteDevices.length > 0,
    boardTarget,
  })
  for (const issue of masterIssues) {
    if (issue.severity === 'warning') emit({ stage: 'validate', message: issue.message, level: 'warning' })
  }
  if (masterIssues.some((issue) => issue.severity === 'error')) {
    return bailIssues(emit, 'validate', masterIssues)
  }

  let modbusMasterConfigH: string | undefined
  if (masterTarget === 'baremetal' && masterProfile.runsDevices && remoteDevices.some(isModbusRemoteDevice)) {
    const generated = generateModbusMasterHeader({
      devices: remoteDevices,
      profile: masterProfile,
      board: {
        ...(boardEntry.serialPorts ? { serialPorts: boardEntry.serialPorts } : {}),
        ...(boardEntry.defaultSerial ? { defaultSerial: boardEntry.defaultSerial } : {}),
      },
      rs485Pins,
    })
    if (!generated.ok) return bailIssues(emit, 'validate', generated.issues)
    modbusMasterConfigH = generated.header
  }

  // ---------------------------------------------------------------------
  // Step 1: Transpile the project IR straight to Structured Text via
  // the platform port.  Both adapters (editor + web) route through
  // the in-process JSON-fed transpiler (`st-transpiler/`),
  // so this hop never builds PLCOpen XML.  Native STRUCT declarations
  // are the only emission mode the transpiler supports — the legacy
  // matiec struct→FB rewrite isn't ported, so there are no
  // equivalents of the old struct-rewrite flags.
  // ---------------------------------------------------------------------
  emit({ stage: 'st', message: 'Generating Structured Text...', level: 'info' })
  // The pipeline carries the editor's schema-shape `PLCProjectData`,
  // but the port's `transpileToSt` is typed against the renderer's
  // port-shape (`middleware/shared/ports/types`).  The two diverge in
  // POU layout (discriminated union vs. flat record) and configuration
  // field name (`configuration` vs. `configurations`).  Each platform
  // port impl knows which shape it actually receives — desktop/editor
  // routes through `fromSchemaShape`; web routes through `fromPortShape`
  // after converting at the adapter boundary.  Casting to `never` here
  // erases the structural mismatch without losing runtime fidelity.
  const stResult = await port.transpileToSt({ projectData: processedData as never }, makePlatformLog(emit, 'st'))
  if (!stResult.ok || !stResult.programSt) {
    if (stResult.errors && stResult.errors.length > 0) {
      emitCompileErrorEvents(
        stResult.errors.map((e) => ({ formatted: e.message, raw: e as unknown as never })),
        (msg, level, compileError) => emit({ stage: 'st', message: msg, level, compileError }),
        'Structured Text generation failed:',
      )
    }
    return bailError(emit, 'st', 'Failed to generate Structured Text', stResult.errors)
  }
  const programSt = stResult.programSt

  // ---------------------------------------------------------------------
  // Step 3: Strucpp compile.  Emits generated.cpp/hpp,
  // generated_debug.cpp, debug-map.json, per-POU *.cpp splits, and the
  // program.st.map.json offset map.
  // ---------------------------------------------------------------------
  emit({ stage: 'strucpp', message: 'Compiling Structured Text to C++ with STruC++...', level: 'info' })
  const hasCBlocks = originalCppPous.length > 0
  // `buildKnownPous` is typed against the port-shape `PLCPou`; cast
  // through `never` for the same reason described in Step 0.
  const knownPous = buildKnownPous(processedData.pous as never)
  // MD5 of program.st — the runtime embeds this into defines.h via
  // `generateDefinesContent` for stale-program detection.  Each
  // platform's adapter implements `computeMd5` (editor: Node crypto;
  // web: spark-md5) so the shared module doesn't carry a
  // heavyweight hash dependency.  Both implementations produce
  // byte-identical hex.
  const md5 = await port.computeMd5(programSt)
  const strucppResult = runProgramBuildPipeline({
    source: programSt,
    md5,
    pous: knownPous,
    libraries: libraryArchives,
    missingLibraries,
    hasCBlocks,
    separateLibraryFiles: isSimulator,
    providedHeaders: plcLibraries.providedHeaders,
    globalConstants: plcLibraries.globalConstants,
  })
  if (strucppResult.splitterFallbackMessage) {
    emit({ stage: 'st', message: strucppResult.splitterFallbackMessage, level: 'info' })
  }
  if (!strucppResult.success) {
    emitCompileErrorEvents(
      describeUnavailableMqttBlocks(strucppResult.errors, plcLibraries, boardTarget),
      (msg, level, compileError) => emit({ stage: 'st', message: msg, level, compileError }),
      'STruC++ compilation failed:',
    )
    return bailError(emit, 'strucpp', 'STruC++ compilation failed')
  }
  for (const warn of strucppResult.warnings) {
    emit({ stage: 'st', message: warn.formatted ?? 'unknown warning', level: 'warning' })
  }
  if (strucppResult.debugMapSummary) {
    emit({ stage: 'st', message: strucppResult.debugMapSummary, level: 'info' })
  }
  if (masterTarget === 'baremetal') {
    const budgetIssues = checkNetworkBudget({
      networkSockets: targetCapabilities.networkSockets,
      masterProfile,
      devices: remoteDevices,
      modbusTcpServer: servesModbusTcp(modbusServer),
      mqttConnections: strucppResult.mqttClientInstances,
    })
    for (const issue of budgetIssues) emit({ stage: 'validate', message: issue.message, level: issue.severity })
  }

  // Cache the debug-map.json bytes so the debugger can map variable
  // addresses without re-reading them from disk later.
  const strucppFilesMap: Record<string, string> = {}
  for (const file of strucppResult.files) {
    strucppFilesMap[file.name] = file.content
  }
  if (masterTarget === 'baremetal' && usesMqttClient(strucppFilesMap)) {
    const networkIssue = mqttNetworkIssue({
      boardName: boardTarget,
      carriesTcp: modbusProfile.transports.includes('tcp'),
      networkEnabled: buildNetworkEnabled,
    })
    if (networkIssue !== null) return bailError(emit, 'validate', networkIssue)
  }
  const debugMapJson = strucppFilesMap['debug-map.json'] ?? ''
  if (cacheDebugData) {
    cacheDebugData(md5, debugMapJson)
  }

  // ---------------------------------------------------------------------
  // Step 4a: Runtime v4 branch — probe runtime version, compose v4
  // bundle, run version gates, upload.
  // ---------------------------------------------------------------------
  if (isRuntimeV4) {
    // Probed before the confs: the EtherCAT file format depends on the
    // runtime version.  Null on a compile-only or deviceless build.
    let versionCheck: CheckRuntimeVersionResult | null = null
    if (!compileOnly && deviceContext) {
      emit({ stage: 'runtime-version', message: 'Checking runtime version...', level: 'info' })
      versionCheck = await port.checkRuntimeVersion(
        { context: deviceContext },
        makePlatformLog(emit, 'runtime-version'),
      )
    }

    const usesMqtt = usesMqttClient(strucppFilesMap)
    if (usesMqtt && compileOnly && deviceContext) {
      emit({ stage: 'runtime-version', message: 'Checking runtime version...', level: 'info' })
      const probed = await port.checkRuntimeVersion(
        { context: deviceContext },
        makePlatformLog(emit, 'runtime-version'),
      )
      if (probed.version && !isMqttCapableRuntime(probed.version)) {
        return bailError(emit, 'runtime-version', describeMqttIncapableRuntime(probed.version))
      }
    }

    let confs
    try {
      emit({ stage: 'confs', message: 'Generating Runtime v4 conf files...', level: 'info' })
      // Derive each OPC-UA user's stored credential for this target, once,
      // before anything consumes `servers`. This is the point that knows both
      // the project and the target, and the storage format is a device property.
      // See ./opcua-credentials.ts.
      const opcuaCredentialServers = await materialiseOpcUaCredentials(
        processedData.servers,
        targetCapabilities.opcua,
        (message) => emit({ stage: 'confs', message, level: 'warning' }),
      )

      confs = generateRuntimeConfs({
        imageSizes: ioImage.sizes,
        // The same profile the sizer read, so the file that ships and the image
        // that holds it are selected by one answer.
        s7Profile: targetCapabilities.s7 ?? DEFAULT_S7_PROFILE,
        // generateRuntimeConfs declares a stricter inline server shape than
        // PLCServer (bufferMapping required, etc.); the cast bridges that
        // cross-module difference, not the credentials type which is now
        // concrete.
        servers: opcuaCredentialServers as never,
        remoteDevices: processedData.remoteDevices as never,
        instances: processedData.configuration.resource.instances.map(
          (inst: { name: string; task: string; program: string }) => ({
            name: inst.name,
            task: inst.task,
            program: inst.program,
          }),
        ),
        debugMapContent: debugMapJson,
        log: (message, level) => emit({ stage: 'confs', message, level }),
        runtimeVersion: versionCheck?.version ?? null,
      })
    } catch (error) {
      return bailError(
        emit,
        'confs',
        `Error generating Runtime v4 configs: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    emit({ stage: 'runtime-v4-bundle', message: 'Composing Runtime v4 upload bundle...', level: 'info' })
    const userTypeNames = (projectData.dataTypes ?? []).map((dataType) => dataType.name)
    const cBlocks = buildCBlocksFromPous(originalCppPous as never, userTypeNames)
    const bundle: RuntimeV4Bundle = composeRuntimeV4Bundle({
      programSt,
      md5,
      strucppFiles: strucppFilesMap,
      cBlocks: { header: cBlocks.header, code: cBlocks.code },
      strucppRuntimeHeaders,
      confs: {
        modbusSlave: confs.modbusSlave,
        modbusMaster: confs.modbusMaster,
        s7Comm: confs.s7Comm,
        opcUa: confs.opcUa,
        // Validated and format-picked by `generateRuntimeConfs`; null skips the file.
        ethercat: confs.ethercat,
        ethercatBusconfig: confs.ethercatBusconfig,
        ethercatIomapping: confs.ethercatIomapping,
      },
    })
    emit({
      stage: 'runtime-v4-bundle',
      message: `Runtime v4 bundle composed: ${Object.keys(bundle).length} files`,
      level: 'info',
    })

    let certificateTable: string | null = null
    if (usesMqtt) {
      try {
        certificateTable = generateProjectCertTable(projectData.certificates ?? [])
      } catch (error) {
        return bailError(
          emit,
          'runtime-v4-bundle',
          `Error generating certificate table: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (certificateTable !== null) {
      bundle[PROJECT_CERT_TABLE_FILE] = certificateTable
      emit({
        stage: 'runtime-v4-bundle',
        message: `Generated ${PROJECT_CERT_TABLE_FILE} (${projectData.certificates?.length ?? 0} certificate(s))`,
        level: 'info',
      })
    }

    // VPP boards (those from an installed `.vpp` package) ship a
    // vendor I/O driver alongside the program.  The platform port's
    // `packageVppPlugin` returns the extra files to merge in
    // (driver source under `vpp_plugin/`, the generated plugin
    // config under `conf/`, and `vpp_plugins.conf` which enables
    // the driver on the device).  Non-VPP boards return an empty
    // map and the bundle is unchanged.  Without this, programs
    // upload but the runtime runs as a generic v4 with no physical
    // I/O — the diagnostic surface for that failure is silence.
    const instances = (projectData.configuration?.resource?.instances ?? []).map((inst) => ({
      name: inst.name,
      program: inst.program,
    }))
    const vppExtensions = projectData.vppExtensions ?? {}
    const vppResult = await port.packageVppPlugin(
      { boardTarget, screenConfigInputs: { vppExtensions, debugMapContent: debugMapJson, instances } },
      makePlatformLog(emit, 'runtime-v4-bundle'),
    )
    if (vppResult.errors && vppResult.errors.length > 0) {
      return bailError(emit, 'runtime-v4-bundle', 'VPP plugin packaging failed.', vppResult.errors)
    }
    const vppFileCount = Object.keys(vppResult.files).length
    if (vppFileCount > 0) {
      Object.assign(bundle, vppResult.files)
      emit({
        stage: 'runtime-v4-bundle',
        message: `Merged ${vppFileCount} VPP plugin file(s) into bundle (bundle now ${Object.keys(bundle).length} files)`,
        level: 'info',
      })
    }

    // Persistent storage (RETAIN) settings travel with the program, exactly as
    // the VPP plugin config above does: the project owns them, the upload
    // installs them, and the runtime removes its copy when nothing arrives.
    //
    // That absent case is why this is a conditional rather than an always-write.
    // `generateRetainConf` answers null when the project has storage off, or
    // when the target's VPP handles retention itself — and the runtime reads a
    // missing retain.conf as "delete the one you have", which is what switches
    // the built-in file store off and leaves the vendor's driver as the only
    // store on the box.
    const retainConf = generateRetainConf({
      settings: persistentStorage,
      targetHidesPersistentStorage: targetHidesPersistentStorage ?? false,
    })
    if (retainConf !== null) {
      bundle['retain.conf'] = retainConf
      emit({
        stage: 'runtime-v4-bundle',
        message: 'Generated retain.conf (persistent storage on)',
        level: 'info',
      })
    }

    // The I/O image sizes travel the same way, and unconditionally: unlike
    // retain.conf there is no meaning in withholding the file, so there is no
    // branch here. A runtime too old to read it keeps its compiled-in
    // BUFFER_SIZE, which is today's behaviour.
    bundle['image.conf'] = generateImageConf(ioImage.sizes)
    emit({
      stage: 'runtime-v4-bundle',
      message: `Generated image.conf (${Object.keys(ioImage.sizes).length} address area(s) sized from the project)`,
      level: 'info',
    })

    if (hmi && versionCheck && !versionCheck.supportsHmi)
      return bailError(emit, 'runtime-version', HMI_UNSUPPORTED_RUNTIME)
    const hmiStep = await buildHmiArtefactStep({
      hmi,
      runtimeSupportsHmi: versionCheck ? versionCheck.supportsHmi : null,
      libraryArchives,
      capabilities: targetCapabilities,
      debugMapJson,
      md5,
      instances,
      runtimeHeaders: strucppRuntimeHeaders,
      port,
      log: makePlatformLog(emit, 'hmi'),
    })
    if (!hmiStep.ok) return bailError(emit, 'hmi', 'The HMI could not be built.')
    Object.assign(bundle, hmiStep.files)

    // Write the bundle out BEFORE the compile-only branch, so `compile` and
    // `upload` leave the same artifacts on disk. Until this existed, the bundle
    // only ever reached disk as a side effect of the upload, and a compile-only
    // v4 build left a build folder holding nothing but the VPP files.
    if (port.materializeRuntimeV4Bundle) {
      const materialized = await port.materializeRuntimeV4Bundle({ bundle }, makePlatformLog(emit, 'runtime-v4-bundle'))
      if (materialized.errors && materialized.errors.length > 0) {
        return bailError(
          emit,
          'runtime-v4-bundle',
          'Could not write the Runtime v4 build artifacts.',
          materialized.errors,
        )
      }
      emit({
        stage: 'runtime-v4-bundle',
        message: `Wrote ${materialized.written} build artifact(s) to the project build folder`,
        level: 'info',
      })
    }

    if (compileOnly) {
      emit({ stage: 'done', message: 'Compile only mode — skipping upload to runtime.', level: 'info' })
      return { success: true, md5, uploaded: false }
    }

    if (!deviceContext || !versionCheck) {
      emit({
        stage: 'upload',
        message: 'Runtime not configured or not logged in. Skipping upload to runtime.',
        level: 'warning',
      })
      return { success: true, md5, uploaded: false }
    }

    // Strucpp-compatibility gate: a 4.0.x runtime can't load the
    // strucpp artefacts.  Gate before uploading so the user gets
    // "upgrade your runtime" instead of a cryptic 500.
    if (!isStrucppCompatibleRuntime(versionCheck.version)) {
      return bailError(emit, 'runtime-version', describeIncompatibleRuntime(versionCheck.version))
    }
    if (usesMqtt && !isMqttCapableRuntime(versionCheck.version)) {
      return bailError(emit, 'runtime-version', describeMqttIncapableRuntime(versionCheck.version))
    }

    // The other direction (DOPE-448): the runtime published a
    // `minEditorVersion` at `/api/capabilities` and this editor is below
    // it.  Inert in two independent ways, both of which describe the
    // world as it is today: `versionCheck.minEditorVersion` is null for
    // every runtime predating that endpoint, and `editorVersion` is
    // absent for any caller that hasn't opted in — `isVersionAtLeast`
    // passes on an absent floor either way.
    if (editorVersion && !isVersionAtLeast(editorVersion, versionCheck.minEditorVersion)) {
      return bailError(
        emit,
        'runtime-version',
        describeEditorTooOldForRuntime({
          runtimeVersion: versionCheck.version,
          // Narrowed by the guard above: `isVersionAtLeast` only returns
          // false when it parsed a real floor out of this field.
          minEditorVersion: versionCheck.minEditorVersion ?? '',
          editorVersion,
          // Only the editor's direct-HTTPS context knows an address the
          // user would recognise; on web the device sits behind an
          // orchestrator agent, so the message omits the label rather
          // than printing an agent id nobody can act on.
          deviceLabel: deviceContext.kind === 'editor-https' ? deviceContext.ip : undefined,
        }),
      )
    }

    // Arc 4 (DOPE-448): the VPP whose HAL is about to be built on this
    // device declares a runtime floor, and this runtime is below it.
    // Checked here rather than at install time because the target device
    // is unknown until the user connects to one — and checked BEFORE the
    // upload, because the failure mode it prevents is a plugin that
    // loads on a live PLC and dies at scan time.
    if (!isVersionAtLeast(versionCheck.version, vppResult.minRuntimeVersion)) {
      return bailError(
        emit,
        'runtime-version',
        describeVppRuntimeMismatch({
          boardTarget,
          minRuntimeVersion: vppResult.minRuntimeVersion ?? '',
          runtimeVersion: versionCheck.version,
          deviceLabel: deviceContext.kind === 'editor-https' ? deviceContext.ip : undefined,
        }),
      )
    }

    // Persistent storage was configured, but this runtime has no built-in store
    // to configure. The upload still succeeds and retain.conf still installs —
    // an older core simply never reads it, so retention is quietly off. A
    // warning rather than a refusal: the program is fine, and the user asked
    // for the upload. Quiet is the one thing this must not be, because the
    // symptom only appears after a power cycle on a machine already installed.
    if (bundle['retain.conf'] !== undefined && !isRetainConfigCapableRuntime(versionCheck.version)) {
      emit({
        stage: 'runtime-version',
        message:
          `This project turns on persistent storage, but the runtime on this device is ` +
          `${versionCheck.version || 'older than'} — the built-in retain store arrived in ` +
          `${MIN_RETAIN_CONFIG_RUNTIME_VERSION}. The program will run, but RETAIN variables ` +
          `will start at their initial values after every restart until the runtime is updated.`,
        level: 'warning',
      })
    }

    emit({ stage: 'upload', message: 'Uploading Runtime v4 bundle...', level: 'info' })
    const uploadResult = await port.uploadRuntimeV4(
      {
        bundle,
        context: deviceContext,
        // Answered by the capability probe above, so the upload step does not
        // have to ask the device a second time -- and does not build a project
        // archive for a runtime that will discard it.
        supportsProjectSnapshot: versionCheck.supportsProjectSnapshot,
      },
      makePlatformLog(emit, 'upload'),
    )
    if (!uploadResult.ok) {
      return bailError(emit, 'upload', 'Failed to upload to runtime.', uploadResult.errors)
    }
    emit({ stage: 'done', message: 'Upload complete.', level: 'info' })
    return { success: true, md5, uploaded: true }
  }

  // ---------------------------------------------------------------------
  // Step 4b: Runtime v3 branch — uploads `program.st` and returns before the arduino-cli path.
  //
  // Strucpp already ran above purely as a correctness check; a strucpp
  // error bails before we get here, which is the desired behaviour
  // (catch user code errors without an on-device round-trip).
  //
  // C/C++ and Python function blocks are NOT supported on v3 — they
  // lower to strucpp `{external ...}` inline-C that v3's MatIEC can't
  // parse — and are rejected up front by the editor compile adapter
  // before this pipeline runs (see `createEditorCompilerAdapter`).  So
  // the ST that reaches here is plain IEC that MatIEC accepts; we just
  // upload it verbatim.
  // ---------------------------------------------------------------------
  if (isRuntimeV3) {
    if (compileOnly) {
      emit({ stage: 'done', message: 'Compile only mode — skipping upload to runtime v3.', level: 'info' })
      return { success: true, md5, uploaded: false }
    }
    if (!deviceContext) {
      emit({
        stage: 'upload',
        message: 'Runtime v3 not configured. Skipping upload.',
        level: 'warning',
      })
      return { success: true, md5, uploaded: false }
    }

    emit({ stage: 'upload', message: 'Uploading program.st to Runtime v3...', level: 'info' })
    const uploadResult = await port.uploadRuntimeV3(
      { programSt, context: deviceContext },
      makePlatformLog(emit, 'upload'),
    )
    if (!uploadResult.ok) {
      return bailError(emit, 'upload', 'Failed to upload to Runtime v3.', uploadResult.errors)
    }
    emit({ stage: 'done', message: 'Runtime v3 upload complete.', level: 'info' })
    return { success: true, md5, uploaded: true }
  }

  // ---------------------------------------------------------------------
  // Step 4c: Arduino / Simulator path — defines.h, firmware bundle, arduino-cli compile.
  // ---------------------------------------------------------------------
  // Build defines.h using the shared content authoring step.
  const definesH = generateDefinesContent({
    boardEntry,
    devicePinMapping,
    boardRuntime,
    ...(vppModbusState !== undefined ? { vppModbusState } : {}),
    ...(modbusServer !== undefined ? { modbusServer } : {}),
    // Never passed before this, so `DEBUG_IFACE` was always `Serial` and the
    // "is the server on the default port" test always compared against `Serial`
    // too. Harmless only for as long as every package declares `Serial`.
    ...(boardEntry.defaultSerial ? { defaultSerial: boardEntry.defaultSerial } : {}),
    ...(boardEntry.networkInterfaces ? { networkInterfaces: boardEntry.networkInterfaces } : {}),
    rs485Board,
    ...(strucppResult.retainBlobSize !== null ? { retainBlobSize: strucppResult.retainBlobSize } : {}),
    // Only for a target we actually size. Runtime v3 and the simulator keep
    // openplc.h's own fallbacks, so their defines.h is unchanged.
    ...(sizesTheImage ? { imageSizes: ioImage.sizes } : {}),
    ...(boardEntry.pinPull ? { pinPull: boardEntry.pinPull } : {}),
  })

  // A board reached only over Ethernet must never be handed an image with no
  // network. The firmware brings the link up on OPLC_NET_ENABLED, so its
  // absence here is the difference between a device that can be reflashed and
  // one that boots fine and is gone: no debugger, no upload, no discovery, and
  // nothing on the wire to say why. This was a warning ("Modbus TCP ... was
  // left out of the build") and the build continued -- which is how a LOGO! got
  // bricked from a project whose only fault was having no Modbus server.
  //
  // Refusing is safe precisely BECAUSE it is recoverable: the user turns the
  // Network screen on and builds again. Shipping the image is the unrecoverable
  // direction.
  if (boardEntry.uploadMethod === 'ethernet' && !definesH.includes('#define OPLC_NET_ENABLED')) {
    return bailError(
      emit,
      'validate',
      'This board is programmed over Ethernet, so a build with the network disabled could never be ' +
        'reached again — not by the debugger, the uploader, or Search. Enable the Network screen for ' +
        'this device and build again.',
    )
  }

  // VPP config header — emitted only for arduino-cli targets whose
  // capabilities flip `vppIo: true` (Arduino Opta + future P1AM).
  // The header carries every field the user filled on the device's
  // configuration screens as C preprocessor #defines; the HAL driver
  // `#include`s it to recover backplane / per-module settings without
  // a runtime JSON parser.  Non-VPP arduino-cli boards skip emission
  // and the firmware skeleton's placeholder `vpp_config.h` stays in
  // place (drivers can still `#include "vpp_config.h"` unconditionally).
  const vppConfigH = targetCapabilities.vppIo ? generateVppConfigContent({ vendorScreenData }) : undefined

  // OPC-UA config header, emitted only for baremetal targets whose VPP flips
  // `opcuaServer: true`. Reuses the same resolved address space the Runtime v4
  // branch hands to `generateRuntimeConfs`, so a variable resolves to one
  // `(arr, elem)` pair whichever runtime is built. A project with no enabled
  // server still gets a disabled header, because the runtime includes it always.
  // The in-process simulator runs USER LOGIC ONLY. It has no Ethernet and no
  // serial peripheral, so no server it could be handed is reachable — the same
  // reason Python function blocks are dropped for it.
  //
  // It still declares `opcuaServer` / `s7Server` / `modbusTcpServer` in
  // hals.json, and that is deliberate: those flags keep the server options
  // offered in the UI so a project authored for Runtime v4 is not stripped of
  // its configuration while someone simulates it. They answer "may the UI
  // offer a server?", never "can this firmware host one?".
  //
  // Modbus was already excluded this way. OPC-UA and S7 were not, and OPC-UA
  // failed loudly: `opcua_config.h` came out with `OPCUA_ENABLED 1`, which put
  // `#include <open62541.h>` in front of a compiler whose library set has no
  // such header, so every simulator build of a project with an enabled OPC-UA
  // server died at the preprocessor.
  const targetHostsServers = !targetCapabilities.isInProcessSimulator

  const buildEpochSeconds = Math.floor(Date.now() / 1000)

  let opcuaConfigH: string | undefined
  if (targetCapabilities.opcuaServer && targetCapabilities.opcua && targetHostsServers) {
    try {
      // Same derivation as the Runtime v4 branch: the credential this device
      // stores is this device's property, and here is where the target is known.
      const opcuaCredentialServers = await materialiseOpcUaCredentials(
        processedData.servers,
        targetCapabilities.opcua,
        (message) => emit({ stage: 'firmware-bundle', message, level: 'warning' }),
      )
      const resolvedOpcUa = buildOpcUaRuntimeConfig(
        opcuaCredentialServers,
        debugMapJson,
        processedData.configuration.resource.instances.map((inst: { name: string; task: string; program: string }) => ({
          name: inst.name,
          task: inst.task,
          program: inst.program,
        })),
        (message: string) => emit({ stage: 'firmware-bundle', message, level: 'warning' }),
      )
      opcuaConfigH = generateOpcUaHeaderContent({
        resolved: resolvedOpcUa,
        profile: targetCapabilities.opcua,
        buildEpochSeconds,
        warn: (message) => emit({ stage: 'firmware-bundle', message, level: 'warning' }),
      })
    } catch (error) {
      return bailError(
        emit,
        'firmware-bundle',
        `Error generating OPC-UA config header: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // S7Comm config header, emitted only for baremetal targets whose VPP flips
  // `s7Server: true`. A project with no enabled S7 server still gets a disabled
  // header rather than none, because the runtime includes it unconditionally.
  let s7commConfigH: string | undefined
  if (targetCapabilities.s7Server && targetCapabilities.s7 && targetHostsServers) {
    try {
      // Filter on ENABLED, like the OPC-UA lookup in generate-opcua-config —
      // otherwise a disabled first S7 server hides an enabled second one, and
      // the build ships the disabled config.
      const s7Server = (processedData.servers ?? []).find(
        (server: { protocol?: string; s7commSlaveConfig?: { server?: { enabled?: boolean } } }) =>
          server.protocol === 's7comm' && server.s7commSlaveConfig?.server?.enabled,
      ) as { s7commSlaveConfig?: S7CommSlaveConfigLike } | undefined

      s7commConfigH = generateS7CommHeaderContent({
        config: s7Server?.s7commSlaveConfig ?? null,
        profile: targetCapabilities.s7,
        warn: (message) => emit({ stage: 'firmware-bundle', message, level: 'warning' }),
      })
    } catch (error) {
      return bailError(
        emit,
        'firmware-bundle',
        `Error generating S7Comm config header: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const mqttConfigH =
    targetCapabilities.mqttClient && targetCapabilities.mqtt && targetHostsServers && usesMqttClient(strucppFilesMap)
      ? generateMqttConfigHeader(targetCapabilities.mqtt)
      : undefined

  let projectCertsH: string | undefined
  if (mqttConfigH !== undefined && targetCapabilities.mqtt?.tls === true) {
    try {
      projectCertsH = generateProjectCertsHeader(projectData.certificates ?? [], buildEpochSeconds)
    } catch (error) {
      return bailError(
        emit,
        'firmware-bundle',
        `Error generating certificate header: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    emit({
      stage: 'firmware-bundle',
      message: `Generated ${PROJECT_CERTS_HEADER_FILE} (${projectData.certificates?.length ?? 0} certificate(s))`,
      level: 'info',
    })
  }

  const hmiPanel = isSimulator ? null : resolveHmiPanel(targetCapabilities.hmi)
  let hmiFiles: Record<string, string> | undefined
  let hmiDefines = ''
  if (hmi && hmiPanel) {
    const hmiLog = makePlatformLog(emit, 'hmi')
    hmiLog(`Building the HMI for the board's panel (${hmi.screens.length} screen(s))...`, 'info')
    const composed = await composeHmiFirmware({
      sources: hmi,
      panel: hmiPanel,
      libraries: libraryArchives,
      capabilities: targetCapabilities,
      debugMapJson,
      md5,
      instances: (projectData.configuration?.resource?.instances ?? []).map((inst) => ({
        name: inst.name,
        program: inst.program,
      })),
      hmiSources: await port.readHmiSources(),
      testReadout: hmiTestReadout === true,
    })
    const where = (d: { file: string; line?: number }) => (d.line === undefined ? d.file : `${d.file}:${d.line}`)
    for (const w of composed.warnings) hmiLog(`${where(w)}: ${w.message}`, 'warning')
    if (!composed.ok) {
      for (const e of composed.errors) hmiLog(`${where(e)}: ${e.message}`, 'error')
      return bailError(emit, 'hmi', 'The HMI could not be built.')
    }
    hmiLog(`HMI built: ${composed.tags.length} PLC variable(s)`, 'info')
    hmiFiles = composed.files
    hmiDefines = composed.defines
  }

  // Compose firmware bundle (firmware skeleton + strucpp output +
  // c_blocks header/code + defines.h + optional vpp_config.h).
  // Pure function.
  emit({ stage: 'firmware-bundle', message: 'Composing firmware bundle...', level: 'info' })
  const userTypeNames = (projectData.dataTypes ?? []).map((dataType) => dataType.name)
  const cBlocks = buildCBlocksFromPous(originalCppPous as never, userTypeNames)
  const firmwareFiles = composeFirmwareBundle({
    strucppFiles: strucppFilesMap,
    cBlocks,
    definesH: definesH + hmiDefines + (loopTestReadout === true ? '\n#define LOOP_TEST_READOUT 1\n' : ''),
    programMd5H: generateProgramMd5Header(md5),
    vppConfigH,
    opcuaConfigH,
    s7commConfigH,
    modbusMasterConfigH,
    mqttConfigH,
    projectCertsH,
    firmwareSkeleton,
    hmiFiles,
  })

  if (isSimulator) return compileSimulatorModule(firmwareFiles, libraryArchives, port, emit, md5)

  // Build arduino-cli argv via the shared helper.  Same input/output
  // on both platforms.  `boardEntry` carries `platform` / `core` /
  // `c_flags` / etc. straight from `hals.json`.
  const arduinoArgs = buildArduinoCliCompileArgs(boardEntry, {
    sketchPath: 'examples/Baremetal/Baremetal.ino',
    libraryPath: 'src',
    avrLibStdCppInclude,
    parallel: arduinoCliParallel,
    // Prebuilt arduino-hal: link the precompiled vendor library alongside the
    // source integration layer. arduino-cli accepts a 2nd --library.
    ...(boardEntry.precompiledLibraryDir ? { prebuiltLibraryPath: boardEntry.precompiledLibraryDir } : {}),
  })

  // Run arduino-cli compile.  Editor: spawns the binary.  Web: HTTP
  // POST.  Both consume the same `files` map + `argv`.
  emit({ stage: 'arduino-compile', message: 'Compiling Arduino firmware...', level: 'info' })
  const compileOutput: string[] = []
  const compileLog = makePlatformLog(emit, 'arduino-compile')
  const compileResult = await port.compileArduino(
    { files: firmwareFiles, argv: arduinoArgs, parallel: arduinoCliParallel },
    (message, level) => {
      compileOutput.push(message)
      compileLog(message, level)
    },
  )
  if (!compileResult.ok) {
    if (compileResult.errors && compileResult.errors.length > 0) {
      emitCompileErrorEvents(
        compileResult.errors.map((e) => ({ formatted: e.message, raw: e as unknown as never })),
        (msg, level, compileError) => emit({ stage: 'arduino-compile', message: msg, level, compileError }),
        'Arduino compilation failed:',
      )
    }
    const output = [...compileOutput, ...(compileResult.errors ?? []).map((e) => e.message)].join('\n')
    const mqttRam = mqttConfigH !== undefined ? mqttRamOverflowMessage(output, boardTarget, Boolean(hmiFiles)) : null
    if (mqttRam) return bailError(emit, 'arduino-compile', mqttRam, compileResult.errors)
    const hmiRam = hmiFiles ? hmiRamOverflowMessage(output) : null
    if (hmiRam) return bailError(emit, 'arduino-compile', hmiRam, compileResult.errors)
    const failed = bailError(emit, 'arduino-compile', 'Arduino compilation failed', compileResult.errors)
    if (dependencyHintSurface) {
      if (detectsMissingArduinoCore(output)) {
        const hint = missingArduinoCoreHint({ surface: dependencyHintSurface })
        emit({ stage: 'error', message: hint, level: 'error' })
      }
    }
    return failed
  }

  if (mqttConfigH !== undefined) {
    const mqttMargin = mqttRamMarginMessage(
      compileOutput.join('\n'),
      boardTarget,
      mqttBoardProfile(boardEntry).staticLimit,
    )
    if (mqttMargin !== null) return bailError(emit, 'arduino-compile', mqttMargin)
  }

  // Compile-only: skip the physical upload step.
  if (compileOnly) {
    emit({ stage: 'done', message: 'Compile only mode — skipping upload to Arduino board.', level: 'info' })
    return { success: true, md5, binary: compileResult.binary, uploaded: false }
  }

  // Physical Arduino direct upload.  Uses `communicationPort` (the
  // user's serial-port pick) — no `deviceContext` involved; that
  // shape is for the HTTPS/orchestrator runtime-v4 transports, which
  // already returned above.  Web's `uploadArduinoBoard` adapter
  // no-ops because web doesn't target physical Arduinos directly.
  emit({ stage: 'upload', message: 'Uploading firmware to Arduino board...', level: 'info' })
  const uploadResult = await port.uploadArduinoBoard(
    {
      compilationPath: '',
      fqbn: typeof boardEntry.platform === 'string' ? boardEntry.platform : '',
      // User-selected serial port from the device-board UI picker.
      // Forwarded verbatim; the adapter decides what to do if the
      // caller didn't supply one (editor: fall back to the disk-
      // persisted value in `devices/configuration.json`).
      port: communicationPort ?? '',
      // Upload transport declared by the board's VPP target. Default "serial";
      // "ethernet" makes the editor pass the device IP as --port.
      uploadMethod: boardEntry.uploadMethod,
      // The address the caller asked for -- `openplc-cli --host`, or the
      // store's value in the GUI. The adapter prefers it over the project
      // file's persisted `runtimeIpAddress`, which is how a serial port has
      // always worked and is what makes `--host` mean anything: it reached the
      // pipeline all along and stopped here.
      ...(runtimeIpAddress ? { ipAddress: runtimeIpAddress } : {}),
    },
    makePlatformLog(emit, 'upload'),
  )
  if (!uploadResult.ok) {
    return bailError(emit, 'upload', 'Failed to upload to Arduino board.', uploadResult.errors)
  }

  emit({ stage: 'done', message: 'Arduino upload complete.', level: 'info' })
  return { success: true, md5, binary: compileResult.binary, uploaded: true }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** The simulator build: the composed firmware files compiled to one WebAssembly module, with no arduino-cli. */
async function compileSimulatorModule(
  firmwareFiles: Record<string, string>,
  libraryArchives: readonly unknown[],
  port: CompilerPlatformPort,
  emit: (event: PipelineProgressEvent) => void,
  md5: string,
): Promise<RunCompilePipelineResult> {
  const libraries = await simulatorLibraryUnits(firmwareFiles, libraryArchives, SIMULATOR_CXX_FLAGS)
  if (!libraries.ok) return bailError(emit, 'simulator-compile', libraries.error)
  const built = buildSimulatorWasmRequest(libraries.value.files, libraries.value.units)
  if (!built.ok) return bailError(emit, 'simulator-compile', built.error)
  emit({ stage: 'simulator-compile', message: 'Compiling the simulator module...', level: 'info' })
  const result = await port.compileToWasm(built.request, makePlatformLog(emit, 'simulator-compile'))
  if (!result.ok) return bailError(emit, 'simulator-compile', 'Simulator compilation failed.')
  const { units, cached } = result.stats
  emit({
    stage: 'simulator-compile',
    message: `Simulator module compiled: ${units} files (${cached} reused).`,
    level: 'info',
  })
  emit({ stage: 'done', message: 'Simulator firmware ready', level: 'info' })
  return { success: true, md5, binary: result.wasm, uploaded: false }
}
