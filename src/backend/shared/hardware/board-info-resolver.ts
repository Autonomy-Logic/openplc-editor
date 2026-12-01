/**
 * Board build info resolver — single canonical source of truth for
 * board-info lookup across the OpenPLC compile pipeline.
 *
 * One uniform shape (`BoardBuildInfo`) regardless of catalog source:
 * `hals.json` (the built-in Simulator / Runtime v3 / Runtime v4
 * entries) or an installed VPP manifest (Arduino-family devices plus
 * future runtime-v4 plugins shipped as `.vpp` packages).
 *
 * Forward-compatible with the eventual web-side VPP catalog:
 * platform-specific I/O is injected through `BoardInfoResolverConfig`
 * (the package-manager source, hals-source path resolution, and
 * package-relative path resolution).  The editor passes its
 * filesystem-backed `PackageManagerModule`; web ships a no-op
 * `packageManager` stub today and a real impl when VPP-on-web lands.
 *
 * Pure: no fs I/O, no electron, no globals.  Caller is responsible
 * for loading `hals.json` ahead of time and passing the content in.
 *
 * Precedence: `hals.json` wins when a board exists in both catalogs.
 * Preserves the editor's pre-migration behavior; once builtin
 * entries leave `hals.json` (later VPP-migration phase) the
 * conflict surface disappears.
 */

import type { DebugSpec } from '../../../middleware/shared/ports/debug-spec-types'
import type {
  InstalledPackage,
  PackageManifest,
  PinPullSpec,
  PlatformOption,
} from '../../../middleware/shared/ports/types'
import { boardHardwareFromManifestDevice } from '../../../middleware/shared/utils/board-hardware/from-manifest-device'
import {
  findSerialScreenName,
  isRs485PerUartAware,
  uartPinMapPlacementIssues,
} from '../../../middleware/shared/utils/modbus-master-profile'
import { classifyBoardRuntime } from '../../../middleware/shared/utils/target-capabilities/runtime-kind'
import type { TargetCapabilities } from '../../../middleware/shared/utils/target-capabilities/types'
import { findVppDeviceByBoardName } from './find-vpp-device'

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/**
 * Slice of a `hals.json` entry the resolver reads.  Defined inline
 * (rather than reusing editor's zod-derived `BoardInfo`) so the
 * shared zone stays free of editor-only types and the web build
 * doesn't drag a zod schema into its bundle.
 */
export interface HalsBoardEntry {
  /** Toolchain selector: `'arduino-cli' | 'openplc-compiler' | 'simulator'`. */
  compiler: string
  core?: string
  platform?: string
  /** Manifest-relative HAL `.cpp` filename — fed through
   *  `resolveHalSourcePath` to the platform's opaque-key form
   *  (filesystem path on editor; bundled-asset key on web). */
  source?: string
  board_manager_url?: string
  c_flags?: string[]
  cxx_flags?: string[]
  ld_flags?: string[]
  define?: string | string[]
  extra_libraries?: string[]
  max_data_size?: number
  /** Per-board capability overrides — same merge semantics as the
   *  VPP-side `device.capabilities` field.  Resolved by
   *  `resolveTargetCapabilities` on top of the compiler preset. */
  capabilities?: Partial<TargetCapabilities>
  /** Declarative debug-channel resolver spec.  See `debug-spec.ts`
   *  for the schema.  Boards without a spec fall back to the
   *  "Debugging Not Available" outcome on the renderer side. */
  debug?: DebugSpec
}

/**
 * Map of board-name → entry, byte-identical with the shipped
 * `hals.json` content (Shared Surface Sync gate).
 */
export type HalsFileContent = Record<string, HalsBoardEntry>

/**
 * Narrow surface of the editor's `PackageManagerModule` the resolver
 * actually reads.  Web ships a no-op stub returning `[]` / `null`
 * until the VPP catalog lands on web; until then the VPP-lookup
 * branch is naturally bypassed.
 */
export interface PackageManagerPort {
  listInstalled(): InstalledPackage[]
  getInstalledPackageManifest(packageId: string): PackageManifest | null
}

/**
 * Platform-specific bits the resolver injects.  Keeping these out
 * of the shared class lets the resolver stay pure and bundler-
 * agnostic — editor passes node:fs / node:path-backed adapters;
 * web passes browser-friendly equivalents.
 */
export interface BoardInfoResolverConfig {
  /** Already-loaded `hals.json` content.  Editor reads from disk;
   *  web pulls via `import.meta.glob` at bundle time. */
  halsContent: HalsFileContent
  /** VPP package source.  Editor: `PackageManagerModule`.  Web:
   *  no-op stub today; real impl when VPP catalog lands on web. */
  packageManager: PackageManagerPort
  /** Convert a hals.json `source` field (relative HAL filename) to
   *  the opaque key downstream consumers will use.  Editor: an
   *  absolute filesystem path under `resources/sources/hal/`.  Web:
   *  a bundled-asset key under the same prefix. */
  resolveHalSourcePath: (relSource: string) => string
  /** Security-checked join for VPP-package-relative paths
   *  (`device.hal.source`, `device.hal.pluginEntry`, etc.).  The
   *  default implementation uses `path.resolve` + a traversal
   *  guard.  Editor uses the default; web won't call it until VPP
   *  lands on web, at which point its adapter overrides with
   *  whatever its package-storage scheme requires. */
  resolvePackageRelativePath: (packagePath: string, relPath: string) => string
  /** Text of a file inside an installed package, at a package-relative path; throws when it cannot be read.
   *  Absent → no package screen is read, so a device is per-UART aware only through `rs485FixedPins`. */
  readPackageFile?: (pkg: InstalledPackage, relPath: string) => string
}

/**
 * Compile/upload-time information about a board, sourced uniformly.
 * The compiler reads from this shape only; never directly from
 * `hals.json` or a VPP manifest.
 */
export interface BoardBuildInfo {
  /** Which catalog provided the entry. */
  source: 'hals' | 'vpp'
  /** Toolchain selector: `'arduino-cli' | 'openplc-compiler' | 'simulator'`. */
  compiler: string
  /** Mirror of `compiler` — convenience for callers that already
   *  treat the toolchain as the runtime identifier (editor's
   *  pre-migration `boardRuntime` variable). */
  boardRuntime: string
  /** `true` when this is the OpenPLC Simulator target.
   *  Derived from `compiler === 'simulator'`. */
  isSimulator: boolean
  /** `true` when this is the legacy `'OpenPLC Runtime v3'` daemon.
   *  Derived from the board name string — v3 and v4 share the
   *  `'openplc-compiler'` `compiler` field, so the name is the only
   *  classifier. */
  isRuntimeV3: boolean
  /** `true` when this is the v4 vPLC runtime (compiler === 'openplc-compiler'
   *  and not v3). */
  isRuntimeV4: boolean

  // arduino-cli targets ----------------------------------------------------
  core?: string
  /** FQBN.  Consumed by `buildArduinoCliCompileArgs` and the
   *  hex-path derivation that the simulator-firmware loader keys
   *  off (`platform.replaceAll(':', '.')`). */
  platform?: string
  boardManagerUrl?: string
  /** Opaque key for the HAL `.cpp` to copy into the Baremetal
   *  sketch.  Format determined by the platform's
   *  `resolveHalSourcePath` / `resolvePackageRelativePath`
   *  (filesystem path on editor; bundled-asset key on web). */
  halSourceFile?: string
  compilerFlags?: {
    c_flags?: string[]
    cxx_flags?: string[]
    ld_flags?: string[]
  }
  /** Per-board `#define` lines — fed straight into
   *  `generateDefinesContent`'s "Board defines" section. */
  define?: string | string[]
  extraArduinoLibraries?: string[]
  /** Opaque key for a package-supplied `libraries/` folder. */
  localLibrariesDir?: string
  /** Prebuilt arduino-hal (provisioning="prebuilt"): the precompiled Arduino
   *  library dir, linked via a 2nd `--library`. Its presence marks an arduino
   *  prebuilt board (the source HAL still compiles as the integration layer). */
  precompiledLibraryDir?: string
  /** Resolved paths of the VPP's on-device license-storage backend sources
   *  (`device.hal.licenseStore`), injected into the Baremetal sketch so they
   *  define the STRONG `license_store_*` symbols over the weak default.
   *
   *  This is the ONE representation of "this VPP ships storage". There is
   *  deliberately no capability mirroring it: every licensable VPP targets
   *  hardware that persists a licence, so a second derived boolean would be
   *  true wherever `isLicensable` is and only add a way for the two to
   *  disagree. */
  licenseStoreFiles?: string[]
  /** Per-VPP signing key id (`device.hal.licenseKeyId`). Informational in the
   *  editor: the activation request carries only `{ deviceId, packageId }` and
   *  the backend resolves its own key. Carried for the build side and for
   *  diagnosing a board that stores a blob and still runs demo. */
  licenseKeyId?: string
  /** Exact Arduino core version to install/verify before linking a prebuilt
   *  arduino library (ABI-locked). From `target.coreVersion`. */
  coreVersion?: string
  /** Upload transport for arduino-cli targets. Absent/"serial" (default):
   *  serial-port upload. "ethernet": network upload — the editor passes the
   *  device IP as arduino-cli's `--port`. From `target.uploadMethod`. */
  uploadMethod?: 'serial' | 'ethernet'
  /** Per-board capability overrides.  Merged by
   *  `resolveTargetCapabilities` on top of the compiler preset.
   *  Sourced from `hals.json` `capabilities` (static boards) or VPP
   *  manifest `device.capabilities` (VPP boards) — both paths feed
   *  the same shape so the pipeline reads a single field. */
  capabilities?: Partial<TargetCapabilities>
  /** Override for arduino-cli's `upload.maximum_data_size` check. */
  maxDataSize?: number
  /**
   * User-selectable FQBN sub-options surfaced from the VPP manifest.
   * The editor renders a dropdown per entry and appends
   * `:<key>=<chosen_id>` to `platform` at compile/upload time.
   * Absent for boards that don't expose variants; hals.json
   * builtins never carry this field.
   */
  platformOptions?: PlatformOption[]

  // runtime-v4 targets -----------------------------------------------------
  pluginType?: 'python' | 'native'
  pluginEntry?: string
  configTemplate?: string
  requirements?: string

  // VPP metadata -----------------------------------------------------------
  vppPackageId?: string
  vppDeviceId?: string
  vppPackagePath?: string
  /** Names of the configuration screens the device declares (the keys of
   *  `device.screens`, not their contents).
   *
   *  The compile side needs them for one question only: does this board ship a
   *  Network screen? That is how a package states it has a TCP carrier, and
   *  `resolveModbusServerProfile` reads it to decide whether Modbus TCP is on
   *  offer at all. Without it the pipeline cannot tell an ESP32 with Wi-Fi from
   *  an ATmega with nothing, and emits `MBTCP` into both. */
  vppScreenNames?: string[]

  // Physical transport the board exposes ------------------------------------
  /** Hardware UARTs, from the manifest device's `serialPorts`. */
  serialPorts?: string[]
  /** The UART the debugger answers on, from `defaultSerial`. Absent → `Serial`. */
  defaultSerial?: string
  /** TCP carriers the board can bring up, from `networkInterfaces`. */
  networkInterfaces?: string[]
  /** RS-485 enable pin the package fixes per UART, from `rs485FixedPins`. */
  rs485FixedPins?: Record<string, string>
  /** True when the device's Serial screen has a `uart-pin-map` field or the device declares `rs485FixedPins`. */
  perUartAware: boolean
  /** Per-pin pull-up/pull-down rules, from `defaults.pins.pull`. */
  pinPull?: PinPullSpec

  // Debug-channel resolver spec --------------------------------------------
  /** Declarative debug spec consumed by `resolveDebugConnection`.
   *  Carries through from both `hals.json` entries and VPP manifest
   *  device entries.  Undefined when the board didn't declare one;
   *  callers can fall back to "Debugging Not Available". */
  debug?: DebugSpec
}

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

/** Thrown by `BoardInfoResolver.resolve` when neither hals.json nor an installed VPP package has the board. */
export class BoardNotFoundError extends Error {
  constructor(readonly boardName: string) {
    super(`Board "${boardName}" not found in hals.json or any installed VPP package`)
    this.name = 'BoardNotFoundError'
  }
}

export class BoardInfoResolver {
  constructor(private readonly config: BoardInfoResolverConfig) {}

  /**
   * Resolve a board name to its uniform build-info shape.  Throws
   * `BoardNotFoundError` when the board isn't found in either catalog,
   * and an `Error` naming the board, package and file when a Serial
   * screen the VPP device declares cannot be read or parsed.
   */
  resolve(boardName: string): BoardBuildInfo {
    const fromHals = this.#tryHalsLookup(boardName)
    if (fromHals) return this.#withFlags(boardName, fromHals)

    const fromVpp = this.#tryVppLookup(boardName)
    if (fromVpp) return this.#withFlags(boardName, fromVpp)

    throw new BoardNotFoundError(boardName)
  }

  #tryHalsLookup(
    boardName: string,
  ): Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> | null {
    const entry = this.config.halsContent[boardName]
    if (!entry) return null
    return this.#fromHalsEntry(entry)
  }

  #fromHalsEntry(
    entry: HalsBoardEntry,
  ): Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> {
    const info: Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> = {
      source: 'hals',
      compiler: entry.compiler,
      perUartAware: false,
    }
    if (entry.core) info.core = entry.core
    if (entry.platform) info.platform = entry.platform
    if (entry.board_manager_url) info.boardManagerUrl = entry.board_manager_url
    if (entry.source) info.halSourceFile = this.config.resolveHalSourcePath(entry.source)
    const flags = this.#collectFlags(entry.c_flags, entry.cxx_flags, entry.ld_flags)
    if (flags) info.compilerFlags = flags
    if (entry.define) info.define = entry.define
    if (entry.extra_libraries) info.extraArduinoLibraries = entry.extra_libraries
    if (entry.max_data_size !== undefined) info.maxDataSize = entry.max_data_size
    if (entry.capabilities) info.capabilities = entry.capabilities
    if (entry.debug) info.debug = entry.debug
    return info
  }

  #tryVppLookup(
    boardName: string,
  ): Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> | null {
    const match = findVppDeviceByBoardName(this.config.packageManager, boardName)
    return match ? this.#fromVppDevice(boardName, match.device, match.pkg, match.manifest) : null
  }

  #fromVppDevice(
    boardName: string,
    device: PackageManifest['devices'][number],
    pkg: InstalledPackage,
    manifest: PackageManifest,
  ): Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> {
    const hardware = boardHardwareFromManifestDevice(device)
    const info: Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'> = {
      source: 'vpp',
      compiler: this.#mapTargetTypeToCompiler(device.target.type),
      vppPackageId: manifest.package.id,
      vppDeviceId: device.id,
      vppPackagePath: pkg.path,
      ...hardware,
      perUartAware: isRs485PerUartAware({
        rs485FixedPins: hardware.rs485FixedPins,
        serialScreen: hardware.rs485FixedPins ? undefined : this.#readSerialScreen(boardName, device, pkg),
      }),
    }
    if (device.target.core) info.core = device.target.core
    if (device.target.platform) info.platform = device.target.platform
    if (device.target.boardManagerUrl) info.boardManagerUrl = device.target.boardManagerUrl
    if (device.target.platformOptions && device.target.platformOptions.length > 0) {
      info.platformOptions = device.target.platformOptions
    }
    if (device.target.coreVersion) info.coreVersion = device.target.coreVersion
    if (device.target.uploadMethod) info.uploadMethod = device.target.uploadMethod

    // The physical transport the board exposes, and which screens it ships.
    // The renderer's `BoardInfo` has carried these since the screen split; the
    // compile side never received them, so the emitter had no way to know what
    // the board can actually serve over.
    if (device.screens) info.vppScreenNames = Object.keys(device.screens)
    if (device.defaults?.pins?.pull) info.pinPull = device.defaults.pins.pull

    const resolveRel = this.config.resolvePackageRelativePath
    if (device.hal.source) info.halSourceFile = resolveRel(pkg.path, device.hal.source)
    if (device.hal.pluginEntry) info.pluginEntry = resolveRel(pkg.path, device.hal.pluginEntry)
    if (device.hal.configTemplate) info.configTemplate = resolveRel(pkg.path, device.hal.configTemplate)
    if (device.hal.requirements) info.requirements = resolveRel(pkg.path, device.hal.requirements)
    if (device.hal.libraries) info.localLibrariesDir = resolveRel(pkg.path, device.hal.libraries)
    if (device.hal.precompiledLibrary) info.precompiledLibraryDir = resolveRel(pkg.path, device.hal.precompiledLibrary)

    const flags = this.#collectFlags(
      device.hal.compilerFlags?.c_flags,
      device.hal.compilerFlags?.cxx_flags,
      device.hal.compilerFlags?.ld_flags,
    )
    if (flags) info.compilerFlags = flags
    if (device.hal.define) info.define = device.hal.define
    if (device.hal.extraArduinoLibraries) info.extraArduinoLibraries = device.hal.extraArduinoLibraries
    if (device.hal.licenseKeyId) info.licenseKeyId = device.hal.licenseKeyId

    // `hal.licenseStore` resolves to build inputs and nothing else. It used to
    // ALSO derive a `capabilities.licenseStore` boolean; that is gone, because
    // every licensable VPP targets hardware that persists a licence, so the
    // boolean was true wherever `isLicensable` was and its only job was one
    // diagnostic sentence.
    const licenseStoreFiles = normalizeToArray(device.hal.licenseStore)
    if (licenseStoreFiles.length > 0) {
      info.licenseStoreFiles = licenseStoreFiles.map((file) => resolveRel(pkg.path, file))
    }
    if (device.capabilities) info.capabilities = device.capabilities

    if (device.hal.pluginType === 'python' || device.hal.pluginType === 'native') {
      info.pluginType = device.hal.pluginType
    }
    if (device.debug) info.debug = device.debug
    return info
  }

  /**
   * Parsed Serial screen definition of `device`, or `undefined` when no reader is configured or the device
   * declares no Serial screen.
   * @throws Error naming the board, the package and the screen's path when the screen cannot be read or parsed,
   *   or when it places a `uart-pin-map` field anywhere but as `rs485_en_pins` directly in the section `serial`.
   */
  #readSerialScreen(boardName: string, device: PackageManifest['devices'][number], pkg: InstalledPackage): unknown {
    const read = this.config.readPackageFile
    const screenName = findSerialScreenName(device.screens)
    if (!read || !device.screens || screenName === undefined) return undefined
    const relPath = device.screens[screenName]
    let screen: unknown
    try {
      screen = JSON.parse(read(pkg, relPath))
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Board "${boardName}": cannot read the Serial screen "${relPath}" of package ${pkg.packageId}: ${cause}`,
      )
    }
    const issues = uartPinMapPlacementIssues(screen)
    if (issues.length > 0) {
      throw new Error(
        `Board "${boardName}": the Serial screen "${relPath}" of package ${pkg.packageId} places a uart-pin-map field where the build cannot read its pins: ${issues.join('; ')}`,
      )
    }
    return screen
  }

  /** Add runtime-classification flags + `boardRuntime` mirror on
   *  top of the base shape.  Centralised so hals and VPP lookups
   *  classify identically. */
  #withFlags(
    boardName: string,
    base: Omit<BoardBuildInfo, 'boardRuntime' | 'isSimulator' | 'isRuntimeV3' | 'isRuntimeV4'>,
  ): BoardBuildInfo {
    return { ...base, ...classifyBoardRuntime(boardName, base.compiler) }
  }

  #mapTargetTypeToCompiler(targetType: string): string {
    if (targetType === 'arduino-cli') return 'arduino-cli'
    if (targetType === 'runtime-v4') return 'openplc-compiler'
    return targetType
  }

  #collectFlags(c?: string[], cxx?: string[], ld?: string[]): BoardBuildInfo['compilerFlags'] | undefined {
    if (!c && !cxx && !ld) return undefined
    const out: NonNullable<BoardBuildInfo['compilerFlags']> = {}
    if (c) out.c_flags = c
    if (cxx) out.cxx_flags = cxx
    if (ld) out.ld_flags = ld
    return out
  }
}

/**
 * A manifest field declared as `string | string[]` as a flat list of non-empty
 * entries. Blank strings are dropped rather than resolved: a `licenseStore: ""`
 * would otherwise resolve to the package root and read as "storage present".
 */
function normalizeToArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  const list = Array.isArray(value) ? value : [value]
  return list.filter((entry) => entry.trim().length > 0)
}
