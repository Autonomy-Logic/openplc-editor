/**
 * Capability resolution from the platform-abstracted BoardInfo shape.
 *
 * Every UI / build check that used to switch on `boardInfo.compiler`
 * goes through this helper instead. The platform that built the
 * BoardInfo is responsible for attaching the right capability block:
 *
 *   Desktop: hals.json entries declare `capabilities`; the VPP merger
 *            attaches a capability block to every injected VPP board.
 *   Web:     orchestrator devices attach Simulator / Runtime-v4
 *            capabilities depending on the device kind.
 *
 * For backward compatibility with hals.json files that haven't been
 * migrated yet, the helper falls back to the legacy `compiler` string.
 * This is a transition affordance — once every shipped hals.json has
 * been updated, the fallback path becomes dead code (but stays for
 * defensive purposes against user-supplied JSON).
 */

import { resolveHmiPanel } from './hmi-panel'
import { mqttBoardProfile } from './mqtt-board-profile'
import {
  ALL_ADDRESS_PRODUCERS_ACTIVE,
  ARDUINO_CLI_CAPABILITIES,
  DEFAULT_MQTT_PROFILE,
  DEFAULT_OPCUA_PROFILE,
  DEFAULT_S7_PROFILE,
  RUNTIME_V4_CAPABILITIES,
  SIMULATOR_CAPABILITIES,
} from './presets'
import type {
  AddressProducerCapabilities,
  MqttTargetProfile,
  OpcUaTargetProfile,
  S7TargetProfile,
  TargetCapabilities,
} from './types'

/** Minimal subset of BoardInfo the resolver consumes. Loosely typed
 *  so callers don't have to pin the full interface from middleware. */
/**
 * A capability block as a VPP manifest actually writes it.
 *
 * `Partial<TargetCapabilities>` makes the top-level keys optional but still
 * demands a complete `opcua` / `s7` profile, while the contract for both is
 * "declare only what you raise". The nested blocks have to be partial too.
 *
 * `modbusRtuMaster` is not declarable by a VPP manifest: the resolver ignores it
 * on a VPP board, so the family preset stands, and the master profile narrows it
 * to the board's spare UARTs. Built-in hals.json entries do declare it.
 *
 * `mqtt` is never declarable, and `mqttClient` only by a built-in hals.json entry:
 * the resolver ignores both on a VPP board and takes the MQTT profile from the
 * target's preset, or on an `arduino-cli` board from `mqttBoardProfile`.
 */
export type DeclaredCapabilities = Omit<Partial<TargetCapabilities>, 'opcua' | 's7' | 'mqtt' | 'modbusRtuMaster'> & {
  opcua?: Partial<OpcUaTargetProfile>
  s7?: Partial<S7TargetProfile>
}

export type BoardInfoLike = {
  compiler?: string
  capabilities?: DeclaredCapabilities
  /** How the board is flashed. Declared here so readers (e.g.
   *  `isEthernetUploadTarget`) test it without casting BoardInfo to an
   *  anonymous shape. */
  uploadMethod?: 'serial' | 'ethernet'
  /** Legacy hals.json BoardInfo flag: present and truthy when the board
   *  came from a VPP package. Used to flip `vppIo` on for v4-derived
   *  VPP boards that didn't ship an explicit capability block. */
  vpp?: unknown
  /** The board's Arduino core, e.g. `esp32:esp32`; read by the MQTT TLS rule. */
  core?: string
  /** The board's FQBN; selects its MQTT size class in the editor's board table. */
  platform?: string
  /** TCP carriers the board lists; read by the MQTT TLS rule. */
  networkInterfaces?: string[]
}

/**
 * Last-resort default when nothing — no capability block, no
 * recognizable compiler, no board info at all — is available. Safer
 * to assume nothing works than to leak hidden permissions.
 */
const EMPTY_CAPABILITIES: TargetCapabilities = {
  pinMapping: false,
  vppIo: false,
  modbusTcpMaster: false,
  modbusRtuMaster: false,
  ethercat: false,
  modbusTcpServer: false,
  modbusRtuServer: false,
  opcuaServer: false,
  s7Server: false,
  networkSockets: null,
  hmi: null,
  hmiDataWidgets: false,
  debuggerTransports: [],
  pythonFunctionBlocks: false,
  arduinoApiCompletions: false,
  hasRuntimeStats: false,
  isInProcessSimulator: false,
  nativeRetainStore: false,
  plcStateControl: false,
  directUsbUpload: false,
  isLicensable: false,
}

/**
 * Derive a baseline capability block from the legacy `compiler` field
 * (and the `vpp` hint, for v4-derived VPP boards).
 *
 * Used when the BoardInfo doesn't carry an explicit `capabilities`
 * block — older hals.json entries or test fixtures that pre-date the
 * capability concept.
 */
function inferFromCompiler(boardInfo: BoardInfoLike): TargetCapabilities {
  const isVpp = !!boardInfo.vpp
  switch (boardInfo.compiler) {
    case 'simulator':
      return SIMULATOR_CAPABILITIES
    case 'arduino-cli':
      return ARDUINO_CLI_CAPABILITIES
    case 'openplc-compiler':
      // Both Runtime v3 and Runtime v4 used `openplc-compiler` historically.
      // VPP boards always derive from v4 today; the v3 / v4 distinction for
      // non-VPP boards has to come from somewhere else (the board name —
      // the only existing signal). Default to v4 since it's the active
      // runtime; v3 is mapped explicitly on the board entry it belongs to.
      if (isVpp) {
        return { ...RUNTIME_V4_CAPABILITIES, vppIo: true }
      }
      return RUNTIME_V4_CAPABILITIES
    default:
      return EMPTY_CAPABILITIES
  }
}

/**
 * Resolve the effective capability block for a board.
 *
 * Resolution order:
 *   1. If `boardInfo.capabilities` is present, it's authoritative.
 *      Missing fields are filled in from the matching preset (compiler
 *      + vpp hint), so a manifest can declare only the overrides it
 *      cares about (e.g. SLM-RP4 just sets `vppIo: true`; a licensed VPP
 *      sets `isLicensable: true`).
 *   2. Otherwise, the preset matching the legacy `compiler` field.
 *   3. Otherwise, an empty (everything-disabled) block.
 *
 * Pure function — same input always produces the same output. Safe to
 * call from any hot path; expected cost is O(1).
 */
/**
 * Fill an OPC-UA profile from `DEFAULT_OPCUA_PROFILE`, so a VPP manifest can
 * declare only what it raises.
 *
 * Merged one level deep plus `hw`: a manifest that sets `hw: { trng: true }`
 * means "this part has a TRNG", not "and no SHA-256 accelerator either", and a
 * shallow spread would drop the unmentioned hardware facts to `undefined`.
 */
function resolveOpcUaProfile(declared: Partial<OpcUaTargetProfile> | undefined): OpcUaTargetProfile {
  if (!declared) return DEFAULT_OPCUA_PROFILE
  return {
    ...DEFAULT_OPCUA_PROFILE,
    ...declared,
    hw: { ...DEFAULT_OPCUA_PROFILE.hw, ...(declared.hw ?? {}) },
  }
}

/**
 * Fill an S7 profile from `DEFAULT_S7_PROFILE`, so a VPP manifest can declare
 * only what it raises. A flat merge suffices: unlike OPC-UA there is no nested
 * `hw` block, because classic S7 has no crypto to accelerate.
 */
/** The preset's own profile is the floor, not the microcontroller's: Runtime v4
 *  holds 64 areas and addresses every buffer, and answering it with the
 *  bare-metal eight sized a v4 project short of what its plugin serves. */
function resolveS7Profile(
  declared: Partial<S7TargetProfile> | undefined,
  base: S7TargetProfile | undefined,
): S7TargetProfile {
  const floor = base ?? DEFAULT_S7_PROFILE
  if (!declared) return floor
  return { ...floor, ...declared }
}

/** The MQTT profile of a target running the MQTT client: the board rule's on an `arduino-cli` board, else its
 *  preset's, else `DEFAULT_MQTT_PROFILE`. */
function targetMqttProfile(boardInfo: BoardInfoLike, base: TargetCapabilities): MqttTargetProfile {
  if (boardInfo.compiler === 'arduino-cli') return mqttBoardProfile(boardInfo).profile
  return base.mqtt ?? DEFAULT_MQTT_PROFILE
}

export function resolveTargetCapabilities(boardInfo: BoardInfoLike | undefined): TargetCapabilities {
  if (!boardInfo) return EMPTY_CAPABILITIES

  const base = inferFromCompiler(boardInfo)

  // The spread may put a partial nested profile on `merged`; both are replaced
  // with fully-resolved ones immediately below, so the partial never escapes.
  const declared = boardInfo.capabilities
  const merged = { ...base, ...(declared ?? {}) } as TargetCapabilities

  // Nested profiles are always resolved, even when the manifest carried no
  // capability block: returning `base` early left `opcua` / `s7` undefined on a
  // target whose preset enables a server, and the pipeline tests
  // `capability && profile` before emitting a config header. Still gated on the
  // server flag, because a profile on a target that cannot host one is noise.
  if (merged.opcuaServer) {
    merged.opcua = resolveOpcUaProfile(declared?.opcua)
  }

  if (merged.s7Server) {
    merged.s7 = resolveS7Profile(declared?.s7, base.s7)
  }

  const mqttClient = boardInfo.vpp ? base.mqttClient : merged.mqttClient
  delete merged.mqttClient
  delete merged.mqtt
  if (mqttClient !== undefined) merged.mqttClient = mqttClient
  if (mqttClient === true) merged.mqtt = targetMqttProfile(boardInfo, base)

  if (boardInfo.vpp) {
    merged.modbusRtuMaster = base.modbusRtuMaster
  }

  merged.hmi = resolveHmiPanel(declared?.hmi === undefined ? base.hmi : declared.hmi)

  return merged
}

/** The fields that say a producer is active. A block naming none of them has
 *  not spoken about producers, whatever else it declares. */
const ADDRESS_PRODUCER_KEYS = ['pinMapping', 'vppIo', 'modbusTcpMaster', 'modbusRtuMaster', 'ethercat'] as const

/**
 * True when nothing in the board info says which producers are active.
 *
 * A capability block counts only when it names a producer. One carrying just
 * `opcuaServer` says nothing here, and reading it as authoritative resolved
 * every producer to false — which is the all-false block this resolver exists
 * to avoid, not a declaration.
 *
 * The compiler path is derived from `inferFromCompiler` rather than by listing
 * the compilers again: that function already owns which strings it recognises
 * and answers `EMPTY_CAPABILITIES` — the very object, so reference equality
 * holds — for the ones it does not.
 */
function saysNothingAboutProducers(boardInfo: BoardInfoLike | undefined): boolean {
  if (!boardInfo) return true
  const declared: Partial<AddressProducerCapabilities> | undefined = boardInfo.capabilities
  if (declared && ADDRESS_PRODUCER_KEYS.some((key) => declared[key] !== undefined)) return false
  return inferFromCompiler(boardInfo) === EMPTY_CAPABILITIES
}

/**
 * Which producers claim IEC addresses — the answer for ADDRESS SPACE, never
 * for UI or feature gating.
 *
 * The difference from `resolveTargetCapabilities` is what happens when the
 * target says nothing. There, silence has to resolve to `EMPTY_CAPABILITIES`,
 * because the wrong answer for gating is offering an affordance the target
 * cannot back. Here that same answer is actively harmful: an all-false block
 * is indistinguishable from "this target supports no producers", so every
 * consumer drops out. In the store that froze addresses in place and reported
 * success; in the compile-time image sizer it would size every area
 * to zero and then refuse the build for want of a producer.
 *
 * So silence answers `ALL_ADDRESS_PRODUCERS_ACTIVE` instead. Permissive is the
 * safe direction in both callers: the worst case is an address space sized or
 * compacted for a producer the eventual target turns out not to support, while
 * the strict reading refuses work that is fine.
 *
 * Silence means a board that did not resolve at all (not in the catalogue: its
 * VPP package is not installed, the project came from another machine, or the
 * catalogue has not loaded yet) or an entry carrying neither a capability
 * block nor a recognised `compiler`.
 */
export function resolveAddressProducerCapabilities(boardInfo: BoardInfoLike | undefined): AddressProducerCapabilities {
  if (saysNothingAboutProducers(boardInfo)) return ALL_ADDRESS_PRODUCERS_ACTIVE
  return resolveTargetCapabilities(boardInfo)
}
