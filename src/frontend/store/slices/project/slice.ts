import { produce } from 'immer'
import type { StoreApi } from 'zustand'
import { StateCreator } from 'zustand'

import type {
  BoardInfo,
  ModbusIOPoint,
  OpcUaServerConfig,
  PLCPou,
  PLCServer,
  PLCVariable,
  S7CommLogging,
  S7CommPlcIdentity,
  S7CommServerSettings,
} from '../../../../middleware/shared/ports/types'
import { hmiScreenPath, hmiWidgetPath, sortHmiFiles } from '../../../../middleware/shared/utils/hmi/project-files'
import { renameBlockHeader, renameHmiReferences } from '../../../../middleware/shared/utils/hmi/references'
import { defaultHmiSettings } from '../../../../middleware/shared/utils/hmi/settings'
import {
  type AddressPool,
  buildAddressPool,
  buildAliasRegistry,
  describeAliasRejection,
  nextFreeAddress,
  resolveProjectAliases,
  type SourceRef,
  validateAliasEdit,
} from '../../../../middleware/shared/utils/iec-address'
import { planAliasNormalization } from '../../../../middleware/shared/utils/iec-address/normalize-aliases'
import {
  activeKindsFor,
  buildAliasIndex,
  channelKey,
  ethercatConsumerId,
  type IecAddressRegistry,
  migrateToRegistry,
  modbusConsumerId,
  moduleRegistryChannelId,
  recalculate as recalculateRegistry,
  restoreAliasesFromMemory,
  unpinAllocatableChannels,
} from '../../../../middleware/shared/utils/iec-address/registry'
import {
  createDefaultRemoteDeviceConfig,
  type ModbusMasterProfile,
  resolveBoardModbusMasterProfile,
  resolveRtuServerUart,
} from '../../../../middleware/shared/utils/modbus-master-profile'
import { isSfcChart } from '../../../../middleware/shared/utils/sfc-layout/model'
import {
  type AddressProducerCapabilities,
  resolveAddressProducerCapabilities,
} from '../../../../middleware/shared/utils/target-capabilities'
import { renameDataTypeInDataType, renameDataTypeInVariableType } from '../../../utils/data-type-references'
import { buildTypeContext, parseIecStringToVariables } from '../../../utils/generate-iec-string-to-variables'
import { generateIecVariablesToString } from '../../../utils/generate-iec-variables-to-string'
import { isLegalIdentifier } from '../../../utils/keywords'
import { clampIOGroupLength, resolveIOGroupErrorHandling } from '../../../utils/modbus/io-group'
import { parseDataTypeFromText } from '../../../utils/PLC/data-type-declarations'
import { serializeDataTypeToText } from '../../../utils/PLC/data-type-serializer'
import { renameGlobalVariableListInPou } from '../../../utils/PLC/global-variable-list-references'
import { serializeGlobalVariableListToText } from '../../../utils/PLC/global-variable-list-serializer'
import { parseGlobalVariableListFromText } from '../../../utils/PLC/global-variable-list-text-parser'
import { pouRelativePath } from '../../../utils/PLC/sfc-pou-text'
import { sfcRuntimeVariableOf, sfcRuntimeVariableRole, withSfcRuntimeVariables } from '../../../utils/PLC/sfc-variables'
import { parseVariableDeclarations } from '../../../utils/PLC/variable-declarations'
import { applyVariablesToText } from '../../../utils/variable-text-edits'
import {
  collectScreenPersistenceKeys,
  IO_MAPPING_KEY,
  serializeOutsideIoMapping,
} from '../../../utils/vpp/persistence-keys'
import { elementNameCollision } from '../shared/name-collision'
import type { ProjectResponse, ProjectSlice, ProjectSliceRoot, VariableScope } from './types'
import { getVariableBasedOnRowIdOrVariableId } from './utils'
import { createVariableValidation, updateVariableValidation, validateVariableSet } from './validation/variables'

const ok = (data?: unknown): ProjectResponse => ({ ok: true, data })
const fail = (message: string, title?: string): ProjectResponse => ({ ok: false, message, title })

/** IEC identifiers are case-insensitive — the rule every element-name lookup folds by. */
const nameMatches = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

// Default S7Comm configurations
const DEFAULT_S7COMM_SERVER_SETTINGS: S7CommServerSettings = {
  enabled: false,
  bindAddress: '0.0.0.0',
  port: 102,
  maxClients: 32,
  workIntervalMs: 100,
  sendTimeoutMs: 3000,
  recvTimeoutMs: 3000,
  pingTimeoutMs: 10000,
  pduSize: 480,
}

const DEFAULT_S7COMM_PLC_IDENTITY: S7CommPlcIdentity = {
  name: 'OpenPLC Runtime',
  moduleType: 'CPU 315-2 PN/DP',
  serialNumber: 'S C-OPENPLC01',
  copyright: 'OpenPLC Project',
  moduleName: 'OpenPLC',
}

const DEFAULT_S7COMM_LOGGING: S7CommLogging = {
  logConnections: true,
  logDataAccess: false,
  logErrors: true,
}

// Default OPC-UA configuration
const DEFAULT_OPCUA_SERVER_CONFIG: OpcUaServerConfig = {
  server: {
    enabled: false,
    name: 'OpenPLC OPC UA Server',
    applicationUri: 'urn:openplc:opcua:server',
    productUri: 'urn:openplc:runtime',
    bindAddress: '0.0.0.0',
    port: 4840,
    endpointPath: '/openplc/opcua',
  },
  securityProfiles: [
    {
      id: 'default-insecure',
      name: 'insecure',
      enabled: true,
      securityPolicy: 'None',
      securityMode: 'None',
      authMethods: ['Anonymous'],
      anonymousRole: 'viewer',
    },
  ],
  security: {
    serverCertificateStrategy: 'auto_self_signed',
    serverCertificateCustom: null,
    serverPrivateKeyCustom: null,
    trustedClientCertificates: [],
  },
  users: [],
  cycleTimeMs: 100,
  addressSpace: {
    namespaceUri: 'urn:openplc:opcua:namespace',
    nodes: [],
  },
}

/**
 * What a new Modbus server answers on, decided by the target it is created for.
 *
 * A microcontroller gets RTU: nearly every VPP board has a UART and most have no
 * network at all, so RTU is the transport that is almost always there. A Runtime
 * v4 target gets TCP, which is the only one it serves.
 *
 * Seeding `['tcp']` everywhere is what made a board with no network carrier
 * compile `MBTCP` into a firmware with no stack the moment the user switched the
 * server on -- the screen offered only RTU while the store still said TCP. The
 * build narrows transports to what the board can carry regardless, so this is
 * the choice that keeps the common case from ever reaching that narrowing.
 */
function seedTransports(live: ProjectSliceRoot): ('rtu' | 'tcp')[] {
  return resolveBoardInfo(live)?.compiler === 'arduino-cli' ? ['rtu'] : ['tcp']
}

function initializeServerProtocolConfig(serverData: PLCServer, transports: ('rtu' | 'tcp')[]): PLCServer {
  if (serverData.protocol === 'modbus-tcp' && !serverData.modbusSlaveConfig) {
    return {
      ...serverData,
      // `transports` has to be a real array from the start. `selectModbusServer`
      // only considers a server that declares one, so seeding nothing made a
      // newly created server invisible to the build while the screen, defaulting
      // the same field, said it was serving.
      modbusSlaveConfig: { enabled: false, transports, networkInterface: '0.0.0.0', port: 502 },
    }
  }
  if (serverData.protocol === 's7comm' && !serverData.s7commSlaveConfig) {
    return {
      ...serverData,
      s7commSlaveConfig: {
        server: { ...DEFAULT_S7COMM_SERVER_SETTINGS },
        plcIdentity: { ...DEFAULT_S7COMM_PLC_IDENTITY },
        dataBlocks: [],
        logging: { ...DEFAULT_S7COMM_LOGGING },
      },
    }
  }
  if (serverData.protocol === 'opcua' && !serverData.opcuaServerConfig) {
    return {
      ...serverData,
      opcuaServerConfig: { ...DEFAULT_OPCUA_SERVER_CONFIG },
    }
  }
  return serverData
}

function getFunctionCodeInfo(functionCode: '1' | '2' | '3' | '4' | '5' | '6' | '15' | '16'): {
  type: string
  iecPrefix: string
  isBit: boolean
} {
  switch (functionCode) {
    case '1':
      return { type: 'Digital Input (Coil Status)', iecPrefix: '%IX', isBit: true }
    case '2':
      return { type: 'Digital Input (Discrete Input)', iecPrefix: '%IX', isBit: true }
    case '3':
      return { type: 'Analog Input (Holding Register)', iecPrefix: '%IW', isBit: false }
    case '4':
      return { type: 'Analog Input (Input Register)', iecPrefix: '%IW', isBit: false }
    case '5':
      return { type: 'Digital Output (Single Coil)', iecPrefix: '%QX', isBit: true }
    case '6':
      return { type: 'Analog Output (Single Register)', iecPrefix: '%QW', isBit: false }
    case '15':
      return { type: 'Digital Output (Multiple Coils)', iecPrefix: '%QX', isBit: true }
    case '16':
      return { type: 'Analog Output (Multiple Registers)', iecPrefix: '%QW', isBit: false }
    default:
      return { type: 'Unknown', iecPrefix: '%MW', isBit: false }
  }
}

function generateIOPoints(
  functionCode: '1' | '2' | '3' | '4' | '5' | '6' | '15' | '16',
  length: number,
  groupName: string,
  /* Pool of every claim active for the current target. The bulk
   * allocator threads its own `pending` set alongside the pool so
   * each new point in the same batch sees the prior batch picks
   * without needing to rebuild the pool inside the loop. */
  pool: Parameters<typeof nextFreeAddress>[0],
  pending: Set<string>,
  /* Points that previously occupied this group (edit flow). Their
   * aliases are carried over positionally so resizing / editing a
   * group doesn't wipe the aliases the user attached to each slot. */
  existingPoints: ModbusIOPoint[] = [],
): ModbusIOPoint[] {
  const { type, iecPrefix, isBit } = getFunctionCodeInfo(functionCode)
  const points: ModbusIOPoint[] = []

  for (let i = 0; i < length; i++) {
    const iecLocation = nextFreeAddress(pool, iecPrefix, isBit, undefined, pending)
    pending.add(iecLocation)
    points.push({
      id: `${groupName}_${i}`,
      name: `${groupName}_${i}`,
      type,
      iecLocation,
      alias: existingPoints[i]?.alias ?? '',
    })
  }

  return points
}

/**
 * Points for a bulk import, each seeded with the first address of its class.
 * The registry reads only the class from that seed; `recalculateIecAddresses`
 * then places the whole batch in one pass.
 */
function seedIOPoints(
  functionCode: '1' | '2' | '3' | '4' | '5' | '6' | '15' | '16',
  length: number,
  groupName: string,
): ModbusIOPoint[] {
  const { type, iecPrefix, isBit } = getFunctionCodeInfo(functionCode)
  const iecLocation = isBit ? `${iecPrefix}0.0` : `${iecPrefix}0`
  return Array.from({ length }, (_, i) => ({
    id: `${groupName}_${i}`,
    name: `${groupName}_${i}`,
    type,
    iecLocation,
    alias: '',
  }))
}

// ---------------------------------------------------------------------------
// Variables-text ⇄ variables-table reconcile helpers
// ---------------------------------------------------------------------------

// `createVariable`, `updateVariable`, and `deleteVariable` below are
// reachable from outside the variables-editor itself — block drops,
// autocomplete "Add variable", block deletion, node type changes, etc.
// When that POU's variables editor is in text mode, the in-memory
// `pou.interface.variables` array and the `editor.variable.code`
// buffer are two views of the same data.  Mutating the array
// directly would diverge them: switching back to table mode would
// reparse the (stale) text and clobber the just-added variable.
//
// Each external mutation runs three steps to keep them in lockstep:
//
//   1. **Reconcile** (`reconcileVariablesText`) — if the editor is in
//      code mode, parse the text and replace the variables array with
//      the parsed result.  Mirrors what the explicit text→table mode
//      switch does, minus the rename/type-change dialogs (those are
//      polish for an explicit user mode switch, not an implicit
//      reconcile triggered by an unrelated diagram action).  If the
//      text doesn't parse, refuse the mutation — the call site
//      surfaces the failure via toast through the standard
//      `{ok: false, title, message}` return shape.
//   2. **Mutate** — apply the requested change to the variables array.
//   3. **Regenerate** (`regenerateVariablesText`) — if the editor is
//      in code mode, regenerate `editor.variable.code` from the new
//      variables so Monaco shows the new state immediately.
//
// Project save / load paths intentionally do NOT call these — the
// serializer roundtrip preserves invalid text verbatim (see
// `parse-project-files`), and we only need to reconcile when an
// external mutation is requested.

type ProjectSetState = StoreApi<ProjectSliceRoot>['setState']
type ProjectGetState = () => ProjectSliceRoot

// ---------------------------------------------------------------------------
// Central IEC address recalculation (registry-owned)
// ---------------------------------------------------------------------------

/** Consumer kinds the central recalculation reallocates. Pin mapping is fixed
 *  (hardware addresses), so pins are treated as constraints (seeded + kept
 *  pinned) that VPP / Modbus / EtherCAT allocate around; pins join in their
 *  own commit. */
const ALLOCATED_KINDS: ReadonlySet<string> = new Set(['vpp-io', 'modbus-tcp-remote', 'ethercat'])

/** IO-mapping (VPP) entry shape the recalc reads/writes. */
type VppMappingEntry = {
  iecAddress: string
  alias?: string
  slot: number
  channelName: string
  moduleId?: string
  [key: string]: unknown
}

/** Live VPP io-mapping entries (empty when the board has no VPP backplane). */
function readVppEntries(live: ProjectSliceRoot): VppMappingEntry[] {
  return (
    (
      live.deviceDefinitions.configuration.vendorScreenData?.['io-mapping'] as
        | { entries?: VppMappingEntry[] }
        | undefined
    )?.entries ?? []
  )
}

/** The active target's BoardInfo, or `undefined` when the board id doesn't
 *  resolve — a VPP board whose package isn't installed, a project authored on
 *  another machine, or the catalogue not having loaded yet. */
function resolveBoardInfo(live: ProjectSliceRoot): BoardInfo | undefined {
  return live.deviceAvailableOptions.availableBoards.get(live.deviceDefinitions.configuration.deviceBoard ?? '')
}

/** The active target's Modbus master profile; the empty profile when the board does not resolve. */
function resolveMasterProfile(live: ProjectSliceRoot): ModbusMasterProfile {
  return resolveBoardModbusMasterProfile(resolveBoardInfo(live))
}

/**
 * Capabilities for ADDRESS ALLOCATION. Never use for UI / feature gating.
 *
 * A target that answered is honoured exactly as declared. A target that did
 * NOT resolve is permissive instead of empty: `resolveTargetCapabilities`
 * returns `EMPTY_CAPABILITIES` for an unknown board, which is the safe answer
 * for gating and the wrong one here — it reads as "this target supports no
 * producers", so every consumer drops out of allocation and the recompaction
 * silently keeps whatever stale addresses each point already had (DOPE-440).
 */
function allocationCapabilities(live: ProjectSliceRoot): AddressProducerCapabilities {
  return resolveAddressProducerCapabilities(resolveBoardInfo(live))
}

/**
 * Allocating against an unresolved target is a legitimate fallback but an
 * invisible one, and this class of bug survived months precisely because it
 * was silent.
 *
 * Reported only once the catalogue has actually loaded. An EMPTY
 * `availableBoards` means board discovery hasn't finished — an ordinary
 * startup state where permissive allocation is simply correct, and where the
 * board may yet resolve. A board missing from a POPULATED catalogue is the
 * actionable case: the VPP package isn't installed, or the project came from
 * another machine.
 *
 * Deliberately NOT deduplicated. An earlier version latched the last reported
 * board in module scope to keep a never-resolving project from repeating
 * itself. That bought almost nothing — the empty-catalogue guard is what
 * removes the noise — and cost real correctness: module state outlives the
 * store, so a second project on the same unresolved board went silent, and
 * test outcomes depended on execution order. One line per recalculation, all
 * of them user-initiated mutations, is the honest signal.
 *
 * Called from `recalculateIecAddresses` only, never from the memoized
 * alias-index path, which is hot.
 */
function warnIfTargetUnresolved(live: ProjectSliceRoot): void {
  const board = live.deviceDefinitions.configuration.deviceBoard
  if (resolveBoardInfo(live)) return
  if (live.deviceAvailableOptions.availableBoards.size === 0) return
  console.warn(
    `[iec-address] Target "${board}" did not resolve — allocating with every producer active. ` +
      'Addresses may recompact once the target resolves (e.g. after installing its VPP package).',
  )
}

/**
 * Consumer kinds to scope allocation to, or `undefined` for "every kind" — exactly how `allocateAddresses` reads a
 * missing `activeKinds`.
 */
function activeKindsForAllocation(live: ProjectSliceRoot): Set<string> | undefined {
  const boardInfo = resolveBoardInfo(live)
  /* `resolveAddressProducerCapabilities`, the same resolver
     `allocationCapabilities` uses, and NOT `resolveTargetCapabilities`.
     Those two answer differently for a board that IS in the catalogue but
     declares neither a capability block nor a recognised `compiler`: the
     producer resolver is permissive, the target resolver answers
     EMPTY_CAPABILITIES. Using the target resolver here made
     `buildAddressPool` see every producer while `recalculateRegistry` saw
     none — two answers to the same question, which is the drift
     `activeKindsFor` was extracted to prevent.

     `undefined` is kept for a genuinely ABSENT boardInfo, because a missing
     Set means "every kind" to `allocateAddresses` while an empty one means
     "no producers", and those must not be confused. */
  return boardInfo ? activeKindsFor(resolveAddressProducerCapabilities(boardInfo)) : undefined
}

/**
 * Provisional address pool for a Modbus IO-group edit — the claims a new or
 * resized group must not land on. The final addresses come from
 * `recalculateIecAddresses`; this only seeds the point structure.
 *
 * Capability scoping stays the single authority on which producers are active
 * — no kind is forced on here. `allocationCapabilities` already turns Modbus
 * on for an unresolved target, and on a target that resolved and declared no
 * remote I/O the creation paths are gated in the UI, so a group can't be
 * seeded against a target the allocator won't manage afterwards.
 *
 * `clearGroup` drops one group's own points from the pool so a resize can
 * reuse the addresses it is about to give up.
 */
function buildModbusProducerPool(
  live: ProjectSliceRoot,
  clearGroup?: { deviceName: string; groupId: string },
): AddressPool {
  const board = live.deviceDefinitions.configuration.deviceBoard
  const remoteDevices = clearGroup
    ? live.project.data.remoteDevices?.map((d) =>
        d.name !== clearGroup.deviceName || !d.modbusTcpConfig
          ? d
          : {
              ...d,
              modbusTcpConfig: {
                ...d.modbusTcpConfig,
                ioGroups: d.modbusTcpConfig.ioGroups.map((g) =>
                  g.id === clearGroup.groupId ? { ...g, ioPoints: [] } : g,
                ),
              },
            },
      )
    : live.project.data.remoteDevices

  return buildAddressPool(
    {
      pinMapping: { pins: live.deviceDefinitions.pinMapping.pinsByBoard[board] ?? [] },
      vendorIoMapping: { entries: readVppEntries(live) },
      remoteDevices,
    },
    allocationCapabilities(live),
  )
}

/**
 * Build the capability-scoped registry from live producer state: derive
 * consumers (pins/VPP/Modbus/EtherCAT), restore any aliases held in the
 * session memory for channels that reappeared (remove→re-add), then
 * reallocate the `ALLOCATED_KINDS` while keeping the rest pinned as fixed
 * constraints. Read live state (never draft proxies) before `produce`.
 */
function buildIecRegistry(live: ProjectSliceRoot): IecAddressRegistry {
  const board = live.deviceDefinitions.configuration.deviceBoard
  const seeded = migrateToRegistry({
    pinMapping: { pins: live.deviceDefinitions.pinMapping.pinsByBoard[board] ?? [] },
    vendorIoMapping: { entries: readVppEntries(live) },
    remoteDevices: live.project.data.remoteDevices,
  })
  const restored = restoreAliasesFromMemory(seeded, live.iecAliasMemory ?? {})
  const activeKinds = activeKindsForAllocation(live)
  const unpinned = unpinAllocatableChannels(restored, ALLOCATED_KINDS)
  return recalculateRegistry(unpinned, activeKinds ? { activeKinds } : {}).registry
}

/** Key of the VPP I/O mapping in `producerAddressesByFile`; remote devices are keyed by their name. */
const VENDOR_IO_MAPPING_FILE = '\u0000vendor-io-mapping'

/** Every producer address, joined per file that stores it: a remote device by name, the VPP I/O mapping by `VENDOR_IO_MAPPING_FILE`. */
function producerAddressesByFile(live: ProjectSliceRoot): Map<string, string> {
  const byFile = new Map<string, string>()
  byFile.set(
    VENDOR_IO_MAPPING_FILE,
    readVppEntries(live)
      .map((entry) => entry.iecAddress)
      .join(','),
  )
  for (const device of live.project.data.remoteDevices ?? []) {
    const addresses: string[] = []
    for (const group of device.modbusTcpConfig?.ioGroups ?? []) {
      for (const point of group.ioPoints ?? []) addresses.push(point.iecLocation)
    }
    for (const slave of device.ethercatConfig?.devices ?? []) {
      for (const mapping of slave.channelMappings ?? []) addresses.push(mapping.iecLocation)
      for (const module of slave.modules ?? []) {
        for (const mapping of module.channelMappings ?? []) addresses.push(mapping.iecLocation)
      }
    }
    byFile.set(device.name, addresses.join(','))
  }
  return byFile
}

/** Names of the board's vendor screens whose save writes the VPP I/O mapping. */
function vendorIoMappingScreens(live: ProjectSliceRoot): string[] {
  const board = live.deviceAvailableOptions.availableBoards.get(live.deviceDefinitions.configuration.deviceBoard ?? '')
  const screens: Record<string, unknown> = board?.vpp?.screens ?? {}
  return Object.keys(screens).filter((name) => collectScreenPersistenceKeys(screens[name]).includes(IO_MAPPING_KEY))
}

/** Human-readable owner of a pool claim, for the load-time collision warning. */
function describeClaimSource(source: SourceRef): string {
  if (source.kind === 'vpp-io') return `I/O module ${source.ref.split(':')[0].replace('slot-', 'slot ')}`
  if (source.kind === 'pin-mapping') return `pin ${source.ref}`
  if (source.kind === 'ethercat') return source.ref.split(':')[0]
  return source.ref.slice(0, source.ref.lastIndexOf(':'))
}

/**
 * Single-entry memo for the `alias → address` index.
 *
 * The LSP asks for this index on every project reconcile — which fires on
 * every POU mutation, i.e. every keystroke in an ST editor — while
 * `buildIecRegistry` does a full migrate + reallocate over every producer.
 * The index depends only on producer state (pins, VPP entries, remote
 * devices, active board, alias memory), none of which a POU edit touches, so
 * an identity-keyed cache turns the hot path into a handful of `===` checks.
 *
 * Zustand/Immer guarantee reference stability when a slice didn't change, so
 * identity comparison is sound; when any input's identity moves, the next
 * call rebuilds and replaces the entry.
 */
interface AliasIndexCache {
  /** Raw `pinsByBoard[board]` — NOT defaulted to `[]`, which would mint a new
   *  array identity on every call and defeat the cache. */
  pins: ProjectSliceRoot['deviceDefinitions']['pinMapping']['pinsByBoard'][string] | undefined
  vendorScreenData: ProjectSliceRoot['deviceDefinitions']['configuration']['vendorScreenData']
  remoteDevices: ProjectSliceRoot['project']['data']['remoteDevices']
  board: ProjectSliceRoot['deviceDefinitions']['configuration']['deviceBoard']
  aliasMemory: ProjectSliceRoot['iecAliasMemory']
  index: ReadonlyMap<string, string>
}
let aliasIndexCache: AliasIndexCache | null = null

function getMemoizedAliasIndex(live: ProjectSliceRoot): ReadonlyMap<string, string> {
  const board = live.deviceDefinitions.configuration.deviceBoard
  const pins = live.deviceDefinitions.pinMapping.pinsByBoard[board]
  const vendorScreenData = live.deviceDefinitions.configuration.vendorScreenData
  const remoteDevices = live.project.data.remoteDevices
  const aliasMemory = live.iecAliasMemory

  if (
    aliasIndexCache &&
    aliasIndexCache.pins === pins &&
    aliasIndexCache.vendorScreenData === vendorScreenData &&
    aliasIndexCache.remoteDevices === remoteDevices &&
    aliasIndexCache.board === board &&
    aliasIndexCache.aliasMemory === aliasMemory
  ) {
    return aliasIndexCache.index
  }

  const index = buildAliasIndex(buildIecRegistry(live))
  aliasIndexCache = { pins, vendorScreenData, remoteDevices, board, aliasMemory, index }
  return index
}

/** Flatten the registry into a `channelKey -> { address, alias }` index for
 *  writing results back onto each producer. */
function indexRegistry(registry: IecAddressRegistry): Map<string, { address?: string; alias: string }> {
  const index = new Map<string, { address?: string; alias: string }>()
  for (const consumer of registry.consumers) {
    for (const channel of consumer.channels) {
      const key = channelKey(consumer.id, channel.channelId)
      index.set(key, { address: registry.assignments[key], alias: channel.alias ?? '' })
    }
  }
  return index
}

/** Write the registry's addresses + (memory-restored) aliases back onto the
 *  Modbus producers' `ioPoints`. Keyed exactly as `migrateToRegistry` built
 *  the consumers, so there is no mapping drift. Runs inside `produce`. */
function applyModbusAddresses(
  remoteDevices: ProjectSlice['project']['data']['remoteDevices'],
  index: ReadonlyMap<string, { address?: string; alias: string }>,
): void {
  if (!remoteDevices) return
  for (const device of remoteDevices) {
    const deviceRef = device.name || 'device'
    const groups = device.modbusTcpConfig?.ioGroups
    if (!groups) continue
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g]
      const consumerId = modbusConsumerId(deviceRef, group.id ?? String(g))
      for (const point of group.ioPoints ?? []) {
        const info = index.get(channelKey(consumerId, point.id))
        if (!info) continue
        if (info.address) point.iecLocation = info.address
        point.alias = info.alias
      }
    }
  }
}

/** Write the registry's addresses + aliases back onto the EtherCAT producers'
 *  `channelMappings`. Runs inside `produce`. */
function applyEthercatAddresses(
  remoteDevices: ProjectSlice['project']['data']['remoteDevices'],
  index: ReadonlyMap<string, { address?: string; alias: string }>,
): void {
  if (!remoteDevices) return
  for (const device of remoteDevices) {
    const deviceRef = device.name || 'device'
    const slaves = device.ethercatConfig?.devices
    if (!slaves) continue
    for (const slave of slaves) {
      const consumerId = ethercatConsumerId(deviceRef, slave.name || 'slave')
      for (const mapping of slave.channelMappings ?? []) {
        const info = index.get(channelKey(consumerId, mapping.channelId))
        if (!info) continue
        if (info.address) mapping.iecLocation = info.address
        mapping.alias = info.alias
      }
      // Module channels live under the same slave consumer, keyed by the
      // prefixed registry channel id — mirror the migrate side so the
      // recomputed address + alias flow back onto the on-disk mapping.
      for (const module of slave.modules ?? []) {
        for (const mapping of module.channelMappings ?? []) {
          const info = index.get(channelKey(consumerId, moduleRegistryChannelId(module.id, mapping.channelId)))
          if (!info) continue
          if (info.address) mapping.iecLocation = info.address
          mapping.alias = info.alias
        }
      }
    }
  }
}

/** Rebuild VPP io-mapping entries with the registry's addresses + aliases.
 *  Pure — returns a new entries array for `setVendorScreenData`. */
function applyVppEntries(
  entries: readonly VppMappingEntry[],
  index: ReadonlyMap<string, { address?: string; alias: string }>,
): VppMappingEntry[] {
  return entries.map((entry) => {
    const info = index.get(channelKey(`vpp-slot-${entry.slot}`, entry.channelName))
    if (!info) return entry
    return { ...entry, iecAddress: info.address ?? entry.iecAddress, alias: info.alias }
  })
}

/**
 * Mirror a shared global's debug (watch) flag across every reference to it.
 *
 * A VAR_EXTERNAL is a pointer to one CONFIGURATION VAR_GLOBAL, so "watch this
 * global in the debugger" is a property of the global, not of any single
 * reference. Toggling the debug icon on the global's own definition or on any
 * POU's VAR_EXTERNAL therefore updates them all in lockstep — so every table
 * shows the same icon state and the global polls/displays as one entity
 * (matching the canonical Config0:<name> key used by the debug tree and poller).
 *
 * Mutates the produce draft in place. Case-insensitive on the global name,
 * consistent with global-variable lookup elsewhere in this slice.
 */
function syncGlobalDebugFlag(slice: ProjectSlice, globalName: string, debug: boolean): void {
  const lower = globalName.toLowerCase()
  for (const g of slice.project.data.configurations.resource.globalVariables) {
    if (g.name.toLowerCase() === lower) g.debug = debug
  }
  for (const pou of slice.project.data.pous) {
    for (const v of pou.interface?.variables ?? []) {
      if (v.class === 'external' && v.name.toLowerCase() === lower) v.debug = debug
    }
  }
}

const reconcileVariablesText = (
  pouName: string | undefined,
  getState: ProjectGetState,
  setState: ProjectSetState,
): ProjectResponse => {
  /* istanbul ignore if -- callers only invoke this in the `scope === 'local'` branch where
     `associatedPou` is required; the `string | undefined` parameter type tracks the union
     used in createVariable / updateVariable, where global-scope callers never reach here */
  if (!pouName) return ok()
  const state = getState()
  const editorModel =
    state.editor.meta.name === pouName ? state.editor : state.editors.find((e) => e.meta.name === pouName)
  // Only the editors that expose a per-POU variables panel
  // participate.  Other editor types (datatype, device, server, etc.)
  // never own a variables-text view.
  if (!editorModel || (editorModel.type !== 'plc-textual' && editorModel.type !== 'plc-graphical')) return ok()
  if (editorModel.variable.display !== 'code') return ok()
  const code = editorModel.variable.code
  /* istanbul ignore if -- TS guarantees `code` is a string when `display === 'code'`; this
     runtime guard exists only as a belt-and-braces against the editor-model union drifting */
  if (typeof code !== 'string') return ok()

  const pou = state.project.data.pous.find((p) => p.name === pouName)
  const currentVariables = pou?.interface?.variables ?? []
  // Nothing typed since the last sync, so there is nothing to fold in.
  //
  // Against the POU's own text first, because that is what the buffer holds now
  // (DOPE-650): it used to be a re-canonicalisation of the model, and comparing
  // only against that left this early-out unreachable the moment the buffer
  // started carrying the user's formatting — so every table edit paid for a
  // parse it did not need. The serialisation is still compared for a POU that
  // has no text yet.
  // Unparsed text must still reach the parser below, or a batch of creates fails halfway.
  if (code === pou?.variablesText && pou?.variablesTextUnparsed !== true) return ok()
  if (code === generateIecVariablesToString(currentVariables)) return ok()

  try {
    const parsed = parseIecStringToVariables(
      code,
      state.project.data.pous,
      state.project.data.dataTypes,
      state.libraries,
    )
    // This is the IMPLICIT fold-in: it runs at the start of an ordinary table
    // mutation, on whatever the code view happens to hold. It refuses only what
    // would make the fold-in itself wrong — a duplicate name, which makes the
    // match between text and model ambiguous and lets one declaration overwrite
    // another.
    //
    // Everything else the validator checks is a property of the declaration the
    // user is looking at, not of this edit. Refusing those here meant a legacy
    // POU carrying one bad declaration — a located VAR_OUTPUT, say — blocked
    // every other edit in the POU, citing a variable the user never touched and
    // could not reach from the table. The full set is still gated where the user
    // asked for that text to be taken: the code view's explicit commit, the
    // project load, and the reload from disk.
    const validation = validateVariableSet(parsed)
    if (!validation.ok) {
      const duplicate = validation.errors.find((error) => error.title === 'Variable already exists')
      if (duplicate) return fail(duplicate.message, duplicate.title)
    }
    // `debug` and `id` are editor metadata: the declaration text has nowhere to
    // put them, so a re-parse always comes back with `debug: false` and no id.
    // Replacing wholesale therefore cleared every Debug tick in the POU — tick
    // two variables, drop a block on the ladder canvas, and the debugger
    // silently stopped showing them. Carry them across by name.
    const carried = new Map(currentVariables.map((variable) => [variable.name.toLowerCase(), variable]))
    const merged = parsed.map((variable) => {
      const previous = carried.get(variable.name.toLowerCase())
      if (!previous) return variable
      return {
        ...variable,
        debug: previous.debug ?? false,
        ...(previous.id !== undefined ? { id: previous.id } : {}),
      }
    })

    setState(
      produce((slice: ProjectSlice) => {
        const target = slice.project.data.pous.find((p) => p.name === pouName)
        if (target?.interface) target.interface.variables = merged
      }),
    )
    return ok()
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown parse error.'
    return fail(message, 'Variables table is invalid')
  }
}

/**
 * Fold a variables mutation back into the declaration text.
 *
 * The text is the source of truth (DOPE-650), so this PATCHES it rather than
 * regenerating it. It used to call `generateIecVariablesToString` over the
 * whole model and overwrite the buffer, which meant the first cell edit after
 * the user typed a comment deleted that comment, along with their blank lines
 * and alignment. `applyVariablesToText` splices only the fields that changed.
 *
 * It also no longer returns early when the editor is in table display. Under
 * the old contract the text existed only while it failed to parse, so there
 * was nothing to keep current outside code mode; now it is the artifact that
 * gets written to disk, and a table edit that did not reach it would be lost
 * on save.
 */
/**
 * A POU's declaration text, the artifact the project file actually stores.
 *
 * Optional on the type because it is absent only for a POU built in memory
 * this session and never yet serialised; everything loaded from disk has it,
 * because the loader keeps the block it read (DOPE-650). `undefined` means
 * "no text yet", which is the one case that has to be serialised from the
 * model rather than patched.
 */
/**
 * Rewrite `AT <oldAlias>` to `AT <newAlias>` in a POU's declaration text.
 *
 * The one repair that cannot go through the parser, because it exists for text
 * the parser cannot read: an alias like `Motor Start` is two identifiers to
 * STruC++, so the POU's declarations fail, its variable list comes back empty,
 * and a cascade over the model has nothing to walk. The binding lives only in
 * the text until the name is legal again.
 *
 * Deliberately narrow — it matches the `AT` keyword, the alias exactly as the
 * producer spells it, and a clause terminator behind it, so it cannot touch a
 * variable that merely shares the name or a mention inside a comment that is
 * not a location.
 */
const renameAliasInText = (text: string, oldAlias: string, newAlias: string): string => {
  const escaped = oldAlias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  // The KEYWORD is case-insensitive, the alias is not. The alias registry keys
  // on the exact name, so a variable bound to `PUMP` does not resolve to a
  // producer called `Pump` — and the model cascade above matches exactly for
  // that reason. A case-insensitive rename here rebound occurrences the model
  // had deliberately left alone, and the two then disagreed.
  return text.replace(new RegExp(`(\\b[Aa][Tt]\\s+)${escaped}(?=\\s*(?:;|:=))`, 'g'), `$1${newAlias}`)
}

const readPouVariablesText = (pou: PLCPou): string | undefined => pou.variablesText

const writePouVariablesText = (pouName: string, text: string, getState: ProjectGetState): void => {
  getState().projectActions.setPouVariablesText(pouName, text)
}

const regenerateVariablesText = (pouName: string | undefined, getState: ProjectGetState): void => {
  /* istanbul ignore if -- same callsite guarantees as reconcileVariablesText */
  if (!pouName) return
  const state = getState()
  const pou = state.project.data.pous.find((p) => p.name === pouName)
  if (!pou) return

  const variables = pou.interface?.variables ?? []
  const context = buildTypeContext(state.project.data.pous, state.project.data.dataTypes, state.libraries)

  const editorModel =
    state.editor.meta.name === pouName ? state.editor : state.editors.find((e) => e.meta.name === pouName)
  const variableView =
    editorModel !== undefined && (editorModel.type === 'plc-textual' || editorModel.type === 'plc-graphical')
      ? editorModel.variable
      : undefined
  const inCodeView = variableView?.display === 'code'
  const buffer =
    variableView?.display === 'code' && typeof variableView.code === 'string' ? variableView.code : undefined

  // Patch whichever text is the most current statement of what the user wrote.
  //
  // The open code-view buffer when there is one, because it is what the user is
  // looking at and it is ahead of the POU in exactly the window that matters:
  // `commitCode` calls `setPouVariables` BEFORE `setPouVariablesText`, so during
  // a commit the POU still holds the pre-edit text. Reading the POU first meant
  // the comment the user had just typed was patched out and then pushed back
  // over the buffer below — the very destruction the old comment here claimed
  // this line prevented, which `?? buffer` never actually did (the POU's text is
  // `undefined` only for a POU never yet serialised).
  //
  // A buffer mid-keystroke may not parse. `applyVariablesToText` falls back to a
  // canonical re-serialisation when it cannot scan, which would silently discard
  // the user's formatting, so an unparseable buffer is skipped and the POU's own
  // text is patched instead.
  const stored = readPouVariablesText(pou)
  const usableBuffer =
    buffer !== undefined && parseVariableDeclarations(buffer, context).errors.length === 0 ? buffer : undefined
  const current = usableBuffer ?? stored
  const nextText =
    current === undefined ? generateIecVariablesToString(variables) : applyVariablesToText(current, variables, context)

  if (nextText !== stored) writePouVariablesText(pouName, nextText, getState)

  if (!inCodeView || nextText === buffer) return
  // A buffer that does not parse is a declaration the user is still typing. The
  // stored text above is kept current either way, but pushing it over the buffer
  // would delete the half-written line they are looking at — which is what an
  // undo, or an alias cascade on project open, used to do to them mid-keystroke.
  if (buffer !== undefined && usableBuffer === undefined) return
  state.editorActions.updateModelVariablesForName(pouName, { display: 'code', code: nextText })
}

// Same contract as the variables pair above, for the `.dt` code view.

const findDatatypeEditorCode = (name: string, getState: ProjectGetState): string | undefined => {
  const state = getState()
  const editorModel = state.editor.meta.name === name ? state.editor : state.editors.find((e) => e.meta.name === name)
  if (editorModel?.type !== 'plc-datatype') return undefined
  if (editorModel.structure.display !== 'code') return undefined
  return editorModel.structure.code
}

const reconcileDatatypeText = (name: string, getState: ProjectGetState, setState: ProjectSetState): ProjectResponse => {
  const code = findDatatypeEditorCode(name, getState)
  if (typeof code !== 'string') return ok()

  const current = getState().project.data.dataTypes.find((d) => d.name === name)
  if (!current) return ok()
  // Buffer is a verbatim serialisation of the current type — nothing to fold in.
  if (code === serializeDataTypeToText(current)) return ok()

  const { dataType, error } = parseDataTypeFromText(code, name)
  if (!dataType) return fail(error ?? 'Unknown parse error.', 'Data type text is invalid')

  setState(
    produce((slice: ProjectSlice) => {
      const idx = slice.project.data.dataTypes.findIndex((d) => d.name === name)
      if (idx !== -1) slice.project.data.dataTypes[idx] = dataType
    }),
  )
  return ok()
}

const regenerateDatatypeText = (name: string, getState: ProjectGetState): void => {
  if (findDatatypeEditorCode(name, getState) === undefined) return
  const state = getState()
  const dataType = state.project.data.dataTypes.find((d) => d.name === name)
  if (!dataType) return
  state.editorActions.updateModelStructureForName(name, {
    display: 'code',
    code: serializeDataTypeToText(dataType),
  })
}

// Same contract again, for the Global Variable List code view.
//
// A GVL is only ever edited as text, so its editor model IS the draft: the component
// mirrors every keystroke into `structure.code` and this pair folds that buffer into the
// project. Without it a save landing while the caret is still in the editor serialises
// the variables from before the user started typing — the buffer had no way in, because
// nothing but a blur committed it.

/**
 * The variables array a scoped action works on.
 *
 * Every variable action resolved this the same way inline, which is how the three scopes
 * drifted: a Global Variable List's members are variables like a POU's locals and the
 * resource globals are, so they belong on the same actions rather than on a parallel set.
 *
 * `local` without a POU falls through to the resource globals, which is what the inline
 * ternaries did and what their callers rely on.
 */
const scopedVariables = (
  data: ProjectSlice['project']['data'],
  scope: VariableScope,
  associatedPou?: string,
  associatedList?: string,
): PLCVariable[] | undefined => {
  if (scope === 'local' && associatedPou) return data.pous.find((p) => p.name === associatedPou)?.interface?.variables
  if (scope === 'global-variable-list')
    return (data.globalVariableLists ?? []).find((l) => nameMatches(l.name, associatedList ?? ''))?.variables
  return data.configurations.resource.globalVariables
}

/**
 * Drop a list's preserved declaration text after its members change.
 *
 * `text` is the verbatim declaration kept when it could not be parsed, and it is what the
 * editor SHOWS while it is set. Editing a member through the table means the declaration
 * reads again, so leaving the old text would keep showing the broken version the user just
 * fixed — the same reason `updateGlobalVariableList` drops it.
 */
const clearGlobalVariableListText = (data: ProjectSlice['project']['data'], listName?: string): void => {
  const list = (data.globalVariableLists ?? []).find((l) => nameMatches(l.name, listName ?? ''))
  if (list) delete list.text
}

const findGlobalVariableListEditorCode = (name: string, getState: ProjectGetState): string | undefined => {
  const state = getState()
  const editorModel = state.editor.meta.name === name ? state.editor : state.editors.find((e) => e.meta.name === name)
  if (editorModel?.type !== 'plc-global-variable-list') return undefined
  if (editorModel.structure.display !== 'code') return undefined
  return editorModel.structure.code
}

/**
 * Fold the code view's buffer into the list.
 *
 * A buffer that does NOT parse is preserved verbatim on `text` rather than refused —
 * the same contract a POU's `variablesText` and an unparsed `.dt` file already follow.
 * Refusing would block the save on a half-finished declaration and lose it on reload,
 * which is the one outcome none of these editors is allowed to produce. The text comes
 * back in the code view on load, where it can be corrected.
 *
 * `variables` is left at its last good parse so the project still compiles; `text` is
 * what the editor shows while it is set, so the two can never disagree in front of the
 * user. Parsing again clears `text` and makes `variables` authoritative once more.
 */
const reconcileGlobalVariableListText = (
  name: string,
  getState: ProjectGetState,
  setState: ProjectSetState,
): ProjectResponse => {
  const code = findGlobalVariableListEditorCode(name, getState)
  if (typeof code !== 'string') return ok()

  const current = (getState().project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, name))
  if (!current) return ok()
  // Buffer is a verbatim serialisation of the current list — nothing to fold in.
  if (current.text === undefined && code === serializeGlobalVariableListToText(current)) return ok()
  if (code === current.text) return ok()

  const { globalVariableList } = parseGlobalVariableListFromText(code, current.name)

  setState(
    produce((slice: ProjectSlice) => {
      const lists = slice.project.data.globalVariableLists
      const idx = (lists ?? []).findIndex((l) => nameMatches(l.name, name))
      if (idx === -1 || !lists) return
      if (globalVariableList) {
        // Merged, not replaced: the parser only knows what the declaration text
        // carries, so a wholesale swap would drop `documentation` — and every
        // list-level field added later — on the first successful edit.
        //
        // `text` and `qualifier` are dropped first rather than merged over. Both
        // are absent from a successful parse when the text no longer has them, so
        // spreading onto them would keep a `CONSTANT` the user just deleted.
        const { text: _staleText, qualifier: _staleQualifier, ...kept } = lists[idx]
        lists[idx] = { ...kept, ...globalVariableList }
        return
      }
      lists[idx] = { ...lists[idx], text: code }
    }),
  )
  return ok()
}

const regenerateGlobalVariableListText = (name: string, getState: ProjectGetState): void => {
  if (findGlobalVariableListEditorCode(name, getState) === undefined) return
  const state = getState()
  const list = (state.project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, name))
  if (!list) return
  state.editorActions.updateModelStructureForName(name, {
    display: 'code',
    // A list still carrying unparsed text shows that text — regenerating from
    // `variables` here would overwrite what the user has yet to fix.
    code: list.text ?? serializeGlobalVariableListToText(list),
  })
}

/** The POU whose variables `name` edits: an SFC block's are its chart's. */
const declaringPou = <T extends string | undefined>(state: ProjectSliceRoot, name: T): T | string => {
  if (name === undefined) return name
  const block = (state.sfcBlocks ?? []).find((candidate) => candidate.name.toUpperCase() === name.toUpperCase())
  return block?.pou ?? name
}

/** Why `variable` of `pouName` cannot be removed, renamed or retyped: the POU's chart runs on it. Null otherwise. */
const sfcVariableLock = (
  state: ProjectSliceRoot,
  pouName: string | undefined,
  variable: PLCVariable,
): string | null => {
  const pou = state.project.data.pous.find((candidate) => candidate.name === pouName)
  if (!pou || pou.body.language !== 'sfc' || !isSfcChart(pou.body.value)) return null
  const actionBlocks = (state.sfcBlocks ?? [])
    .filter((block) => block.pou === pou.name && block.kind === 'action')
    .map((block) => block.name)
  const runtime = sfcRuntimeVariableOf(variable, pou.body.value, actionBlocks)
  if (!runtime) return null
  return `"${variable.name}" is the variable of ${sfcRuntimeVariableRole(runtime)}. Change the chart to rename or remove it.`
}

const createProjectSlice: StateCreator<ProjectSliceRoot, [], [], ProjectSlice> = (setState, getState) => ({
  project: {
    meta: { name: '', type: 'plc-project', path: '' },
    data: {
      dataTypes: [],
      pous: [],
      configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
      servers: [],
      remoteDevices: [],
      libraries: [],
    },
  },
  pendingDeletions: [],
  unparsedDataTypeFiles: [],
  dataTypesNeedMigration: false,
  iecAliasMemory: {},
  movedAddressFiles: { remoteDevices: [], vendorIoMapping: false },
  addressRepairDeferred: false,

  projectActions: {
    // -----------------------------------------------------------------------
    // Project state
    // -----------------------------------------------------------------------
    setProject: (state) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project = state
        }),
      )
    },
    setPous: (pous) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.pous = pous
        }),
      )
    },
    clearProjects: () => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project = {
            meta: { name: '', type: 'plc-project', path: '' },
            data: {
              dataTypes: [],
              pous: [],
              configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
              servers: [],
              remoteDevices: [],
              libraries: [],
            },
          }
          slice.pendingDeletions = []
          slice.unparsedDataTypeFiles = []
          slice.dataTypesNeedMigration = false
          // Session alias-memory is per-project; drop it on a fresh slate so
          // one project's remembered aliases can't leak into the next.
          slice.iecAliasMemory = {}
          slice.movedAddressFiles = { remoteDevices: [], vendorIoMapping: false }
          slice.addressRepairDeferred = false
        }),
      )
    },
    clearPendingDeletions: () => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.pendingDeletions = []
        }),
      )
    },

    // -----------------------------------------------------------------------
    // Meta
    // -----------------------------------------------------------------------
    updateMetaName: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.meta.name = name
        }),
      )
    },
    updateMetaPath: (path) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.meta.path = path
        }),
      )
    },
    updateLibraryManifest: (content) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.libraryManifest = content
        }),
      )
    },

    setMonitorLayout: (layout) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.monitor = layout
        }),
      )
    },

    getVppExtension: (packageId, screenId) => {
      return getState().project.data.vppExtensions?.[packageId]?.[screenId]
    },
    setVppExtension: (packageId, screenId, data) => {
      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.vppExtensions) slice.project.data.vppExtensions = {}
          if (!slice.project.data.vppExtensions[packageId]) slice.project.data.vppExtensions[packageId] = {}
          slice.project.data.vppExtensions[packageId][screenId] = data
        }),
      )
    },

    // -----------------------------------------------------------------------
    // POU
    // -----------------------------------------------------------------------
    createPou: (dto) => {
      const existing = getState().project.data.pous.find((p) => p.name === dto.data.name)
      if (existing) return fail('POU already exists')
      // `GVL` is reserved for the global variable namespace used by the Data Hub qualifier wire
      // format, so allowing a POU with that name would make `GVL.foo` ambiguous between the two
      // scopes. Case-insensitive because IEC identifiers are case-insensitive on compile.
      if (dto.data.name.toUpperCase() === 'GVL') return fail('POU name "GVL" is reserved for the global namespace')

      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.pous.push({
            name: dto.data.name,
            pouType: dto.type,
            interface: {
              returnType: dto.type === 'function' ? (dto.data as { returnType?: string }).returnType : undefined,
              variables: dto.data.variables ?? [],
            },
            body: dto.data.body,
            documentation: dto.data.documentation,
          })
        }),
      )
      if (dto.data.body.language === 'sfc') getState().projectActions.syncSfcVariables(dto.data.name)
      return ok()
    },
    updatePou: ({ name, content }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (pou) pou.body = content
        }),
      )
      if (content.language === 'sfc') getState().projectActions.syncSfcVariables(name)
    },
    syncSfcVariables: (name) => {
      const actionBlocks = (getState().sfcBlocks ?? [])
        .filter((block) => block.pou === name && block.kind === 'action')
        .map((block) => block.name)
      let changed = false
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (!pou || pou.body.language !== 'sfc' || !isSfcChart(pou.body.value)) return
          const current = pou.interface?.variables ?? []
          const next = withSfcRuntimeVariables(current, pou.body.value, actionBlocks)
          if (next === current) return
          pou.interface = { ...pou.interface, variables: next }
          changed = true
        }),
      )
      // Declarations are saved from their text: regenerate it.
      if (changed) regenerateVariablesText(name, getState)
    },
    deletePou: (name) => {
      const sfcBlocks = getState().sfcBlocks ?? []
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (pou) slice.pendingDeletions.push(pouRelativePath(pou, slice.project.data.pous, sfcBlocks))
          slice.project.data.pous = slice.project.data.pous.filter((p) => p.name !== name)
        }),
      )
    },
    updatePouDocumentation: (name, documentation) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (pou) pou.documentation = documentation
        }),
      )
    },
    updatePouReturnType: (name, returnType) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (pou?.interface) pou.interface.returnType = returnType
        }),
      )
    },
    /**
     * Record the POU's declaration text. This is the artifact the project file
     * stores and the thing the variables table is a view of (DOPE-650), so it
     * is written on every change rather than only while the text fails to
     * parse, which was the old contract.
     */
    setPouVariablesText: (name, text, unparsed = false) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (!pou) return
          pou.variablesText = text
          if (unparsed) pou.variablesTextUnparsed = true
          else delete pou.variablesTextUnparsed
        }),
      )
    },
    clearPouVariablesText: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (pou) delete pou.variablesText
        }),
      )
    },
    updatePouName: (oldName, newName) => {
      const sfcBlocks = getState().sfcBlocks ?? []
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === oldName)
          if (pou) {
            // Queue the OLD path for deletion. The next save serializes the
            // POU under its new path; without this, the old file lingers in
            // S3 (orphan-cleanup catches it) but the version-control badge
            // wouldn't see the deletion event and would over-count by 1.
            const pous = slice.project.data.pous
            slice.pendingDeletions.push(pouRelativePath(pou, pous, sfcBlocks))
            // SFC block files live in the POU's folder.
            for (const block of sfcBlocks) {
              const blockPou = block.pou === oldName ? pous.find((p) => p.name === block.name) : undefined
              if (blockPou) slice.pendingDeletions.push(pouRelativePath(blockPou, pous, sfcBlocks))
            }
            pou.name = newName

            // Graphical bodies (LD / FBD) carry a `name` field inside
            // `body.value` — that's the key the project-load path uses
            // to seed `ladderFlows[]` / `fbdFlows[]`.  Without syncing
            // it here, the on-disk serialized JSON keeps the OLD name
            // inside the body; on the next project open the flow gets
            // keyed under that stale name and the editor's lookup
            // (which uses the new `pou.name`) misses, rendering an
            // empty canvas.  Textual languages don't embed a name in
            // their body, so the cast guards on the shape.
            if (pou.body.language === 'ld' || pou.body.language === 'fbd') {
              const bodyValue = pou.body.value as { name?: string } | undefined
              if (bodyValue && typeof bodyValue === 'object') {
                bodyValue.name = newName
              }
            }

            // Cascade the rename into the configuration's `instances[]`.
            // Each instance binds an IEC task to a program POU by name;
            // without this cascade, renaming a program POU (e.g. the
            // template-seeded "main") would leave its instance pointing
            // at the now-deleted name, and the IEC compile step would
            // fail with a "program not found" error.  Only program POU
            // renames need to cascade — function-block instances aren't
            // tracked in `configurations.resource.instances`.
            if (pou.pouType === 'program') {
              for (const instance of slice.project.data.configurations.resource.instances) {
                if (instance.program === oldName) instance.program = newName
              }
            }
          }
        }),
      )
    },
    applyPouSnapshot: (name, variables, body) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === name)
          if (!pou) return
          pou.body = body
          /* istanbul ignore next -- defensive: interface is always present when POU exists */
          if (pou.interface) pou.interface.variables = variables
        }),
      )
      // Undo/redo and the external-file reload both land here. Without this the
      // table reverted and the text did not, and since the text is what gets
      // written to disk, the undo was silently discarded on the next save.
      regenerateVariablesText(name, getState)
    },

    // -----------------------------------------------------------------------
    // Variables
    // -----------------------------------------------------------------------
    createVariable: (dto) => {
      const { scope, rowToInsert } = dto
      const associatedPou = declaringPou(getState(), dto.associatedPou)
      let { data } = dto

      const [isNameLegal, reason] = isLegalIdentifier(data.name)
      if (!isNameLegal) {
        return fail(`'${data.name}' ${reason}`, 'Illegal Variable Name')
      }

      if (scope === 'local') {
        const reconcile = reconcileVariablesText(associatedPou, getState, setState)
        if (!reconcile.ok) return reconcile
      }

      // Apply the validator's name + location auto-increment against the
      // live store state. The "+ button" UI flow spreads the previous
      // variable as a template, so the validator walks the location forward
      // to the next free slot to avoid duplicate-address compile errors
      // (forum thread "openplc-420-teething-bugs", v4.2.0).
      const sourceVariables = scopedVariables(getState().project.data, scope, associatedPou, dto.associatedList) ?? []
      // A global is a top-level symbol next to POUs and types, so its clone has
      // to step over those names too, not only its own table.
      const nameTaken =
        scope === 'global'
          ? (name: string) => elementNameCollision(getState(), name, 'resource-global') !== null
          : undefined
      const validated = createVariableValidation(sourceVariables, data, nameTaken)
      // Single-field location model: `location` is the binding itself — an
      // alias name OR a literal `%addr`. It is stored verbatim (no
      // address→alias auto-adoption); alias→address resolution happens at
      // compile time. The legacy `alias` field is unused.
      data = { ...data, ...validated }

      if (scope === 'global') {
        const collision = elementNameCollision(getState(), data.name, 'resource-global')
        /* istanbul ignore next -- only when every auto-increment candidate is taken */
        if (collision) return fail(collision, 'Variable already exists')
      }

      let response: ProjectResponse = { ok: true }
      setState(
        produce((slice: ProjectSlice) => {
          const variables = scopedVariables(slice.project.data, scope, associatedPou, dto.associatedList)
          if (!variables) {
            response = fail(scope === 'global-variable-list' ? 'Global variable list not found' : 'POU not found')
            return
          }

          // Insert or append
          if (rowToInsert !== undefined) {
            const filtered = scope === 'local' ? variables.filter((v) => v.name !== 'OUT') : variables
            filtered.splice(rowToInsert, 0, data)
            if (scope === 'local' && associatedPou) {
              const pou = slice.project.data.pous.find((p) => p.name === associatedPou)!
              pou.interface!.variables = [...filtered]
            }
          } else {
            variables.push(data)
          }
          if (scope === 'global-variable-list') clearGlobalVariableListText(slice.project.data, dto.associatedList)
          response.data = data
        }),
      )
      if (scope === 'local' && response.ok) regenerateVariablesText(associatedPou, getState)
      return response
    },
    setPouVariables: ({ pouName, variables }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const pou = slice.project.data.pous.find((p) => p.name === pouName)
          if (pou?.interface) pou.interface.variables = variables
        }),
      )
      regenerateVariablesText(pouName, getState)
      return ok()
    },
    setGlobalVariables: ({ variables }) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.configurations.resource.globalVariables = variables
        }),
      )
      return ok()
    },
    updateVariable: ({ scope, associatedPou: named, associatedList, rowId, variableId, data: updates }) => {
      const associatedPou = declaringPou(getState(), named)
      if (scope === 'local') {
        const reconcile = reconcileVariablesText(associatedPou, getState, setState)
        if (!reconcile.ok) return reconcile
      }

      if (scope === 'global' && updates.name !== undefined) {
        const globals = getState().project.data.configurations.resource.globalVariables
        const current = getVariableBasedOnRowIdOrVariableId(globals, rowId, variableId)
        if (current) {
          const collision = elementNameCollision(getState(), updates.name, 'resource-global', current.variable.name)
          if (collision) return fail(collision, 'Variable already exists')
        }
      }

      let response: ProjectResponse = { ok: true }

      // Single-field location model: `location` is the binding (alias name
      // or literal `%addr`), stored verbatim. No address→alias adoption —
      // a manual literal stays manual even if an alias later appears at that
      // address; alias→address resolution happens at compile time.
      setState(
        produce((slice: ProjectSlice) => {
          const variables = scopedVariables(slice.project.data, scope, associatedPou, associatedList)
          if (!variables) {
            response = fail(scope === 'global-variable-list' ? 'Global variable list not found' : 'POU not found')
            return
          }

          const found = getVariableBasedOnRowIdOrVariableId(variables, rowId, variableId)
          if (!found) {
            response = { ok: false, title: 'Variable not found' }
            return
          }

          if (scope === 'local') {
            const current = found.variable
            const changesIdentity =
              (updates.name !== undefined && updates.name !== current.name) ||
              (updates.class !== undefined && updates.class !== current.class) ||
              (updates.type !== undefined &&
                (updates.type.definition !== current.type.definition || updates.type.value !== current.type.value))
            const lock = changesIdentity ? sfcVariableLock(getState(), associatedPou, current) : null
            if (lock) {
              response = fail(lock, 'Variable used by the chart')
              return
            }
          }

          const validationResponse = updateVariableValidation(variables, updates, found.variable)
          if (!validationResponse.ok) {
            response = validationResponse
            return
          }

          variables[found.index] = {
            ...variables[found.index],
            ...updates,
            ...(validationResponse.data ? validationResponse.data : {}),
          }
          response.data = variables[found.index]

          if (scope === 'global-variable-list') clearGlobalVariableListText(slice.project.data, associatedList)

          // A shared global's watch flag belongs to the global, not to any one
          // reference — keep the global's definition and every VAR_EXTERNAL to it
          // in sync so the debug icon toggles everywhere at once. A list member is
          // reached as `<list>.<member>` and never through a VAR_EXTERNAL of its own,
          // so there is nothing to keep in sync for one.
          if (updates.debug !== undefined && scope !== 'global-variable-list') {
            const target = variables[found.index]
            if (scope === 'global' || target.class === 'external') {
              syncGlobalDebugFlag(slice, target.name, updates.debug)
            }
          }
        }),
      )
      if (scope === 'local' && response.ok) regenerateVariablesText(associatedPou, getState)
      return response
    },
    getVariable: ({ scope, associatedPou, associatedList, rowId, variableId }) => {
      const variables = scopedVariables(
        getState().project.data,
        scope,
        declaringPou(getState(), associatedPou),
        associatedList,
      )
      if (!variables) return undefined

      const found = getVariableBasedOnRowIdOrVariableId(variables, rowId, variableId)
      return found?.variable
    },
    deleteVariable: ({ scope, associatedPou: named, associatedList, rowId, variableId, variableName, force }) => {
      const associatedPou = declaringPou(getState(), named)
      if (scope === 'local') {
        const reconcile = reconcileVariablesText(associatedPou, getState, setState)
        if (!reconcile.ok) return reconcile
      }

      // Deleting a global that POUs declare as `VAR_EXTERNAL` must handle those
      // references too. Without `force`, refuse and report the referencing POUs
      // (the editor surfaces a confirmation). With `force`, cascade-delete: drop
      // the global AND the matching external declaration from every such POU.
      let cascade: { globalName: string; pous: string[] } | null = null
      if (scope === 'global') {
        const state = getState()
        const globalVars = state.project.data.configurations.resource.globalVariables
        const variableToDelete = variableName
          ? globalVars.find((v) => v.name.toLowerCase() === variableName.toLowerCase())
          : getVariableBasedOnRowIdOrVariableId(globalVars, rowId, variableId)?.variable

        if (variableToDelete) {
          const referencingPous = state.project.data.pous
            .filter((pou) =>
              pou.interface?.variables?.some(
                (v) => v.class === 'external' && v.name.toLowerCase() === variableToDelete.name.toLowerCase(),
              ),
            )
            .map((pou) => pou.name)

          if (referencingPous.length > 0) {
            if (!force) {
              return {
                ok: false,
                title: 'Cannot Delete Global Variable',
                message: `The global variable "${variableToDelete.name}" is used as an external variable in the following POUs: ${referencingPous.join(', ')}.`,
                data: { referencingPous },
              }
            }
            cascade = { globalName: variableToDelete.name, pous: referencingPous }
          }
        }
      }

      let response: ProjectResponse = { ok: true }
      setState(
        produce((slice: ProjectSlice) => {
          const variables = scopedVariables(slice.project.data, scope, associatedPou, associatedList)
          if (!variables) {
            response = fail('Variable container not found')
            return
          }

          const idx = variableName
            ? variables.findIndex((v) => v.name.toLowerCase() === variableName.toLowerCase())
            : (getVariableBasedOnRowIdOrVariableId(variables, rowId, variableId)?.index ?? -1)
          if (idx === -1) {
            response = variableName
              ? fail(`Variable "${variableName}" not found`, 'Variable not found')
              : fail('Variable not found')
            return
          }
          const lock = scope === 'local' ? sfcVariableLock(getState(), associatedPou, variables[idx]) : null
          if (lock) {
            response = fail(lock, 'Variable used by the chart')
            return
          }
          variables.splice(idx, 1)

          if (scope === 'global-variable-list') clearGlobalVariableListText(slice.project.data, associatedList)

          // Cascade: remove the matching VAR_EXTERNAL from every referencing POU.
          if (cascade) {
            const { globalName, pous } = cascade
            for (const pouName of pous) {
              const pouVars = slice.project.data.pous.find((p) => p.name === pouName)?.interface?.variables
              const extIdx =
                pouVars?.findIndex(
                  (v) => v.class === 'external' && v.name.toLowerCase() === globalName.toLowerCase(),
                ) ?? -1
              if (pouVars && extIdx !== -1) pouVars.splice(extIdx, 1)
            }
          }
        }),
      )
      if (scope === 'local' && response.ok) regenerateVariablesText(associatedPou, getState)
      // Refresh the vars-text of every POU whose external declaration we removed.
      if (response.ok && cascade) {
        for (const pouName of cascade.pous) regenerateVariablesText(pouName, getState)
      }
      return response
    },
    rearrangeVariables: ({ scope, associatedPou: named, associatedList, rowId, variableId, newIndex }) => {
      const associatedPou = declaringPou(getState(), named)
      setState(
        produce((slice: ProjectSlice) => {
          const variables = scopedVariables(slice.project.data, scope, associatedPou, associatedList)
          if (!variables) return

          const found = getVariableBasedOnRowIdOrVariableId(variables, rowId, variableId)
          if (!found) return
          const [item] = variables.splice(found.index, 1)
          variables.splice(newIndex, 0, item)
          if (scope === 'global-variable-list') clearGlobalVariableListText(slice.project.data, associatedList)
        }),
      )
      // Reordering is a change to the declarations like any other, and the text
      // is what the file holds. Without this the table showed the new order, the
      // text kept the old one, and the next toggle to code view and back —
      // which re-parses the text — put the rows back where they were.
      if (scope === 'local') regenerateVariablesText(associatedPou, getState)
    },

    /**
     * Cascade-rename every variable whose `location` binds to `oldAlias`
     * so it points at `newAlias` instead.  See the type doc in
     * `project/types.ts` for the full contract — short version: when the
     * user renames the alias on a producer channel (pin mapping, VPP
     * module, Modbus TCP, EtherCAT), the bound variables follow so they
     * don't drop into the orphan (unlocated) path at compile time.
     * Case-sensitive match — the alias registry is case-sensitive, so
     * `location` must equal the producer alias exactly to resolve.
     */
    renameAlias: (oldAlias, newAlias) => {
      const trimmedOld = oldAlias?.trim() ?? ''
      const trimmedNew = newAlias?.trim() ?? ''
      // No-op when there's nothing to rename FROM.  Caller is the IO
      // mapping screen on first-time alias write where there's no
      // prior text to cascade.
      if (trimmedOld.length === 0) return { renamed: 0 }
      // Clearing an alias at its producer (empty newAlias) is a DELETION, not a
      // rename. We deliberately do NOT cascade the empty string onto bound
      // variables: they keep the old alias name in `location`, so they surface
      // as orphaned (amber warning) and resolve to unlocated at compile time —
      // exactly like deleting the whole producer/device. Cascading '' here
      // would silently wipe the user's I/O mapping with no trace, which is the
      // bug this guard prevents.
      if (trimmedNew.length === 0) return { renamed: 0 }
      // True no-op only when the name is unchanged. A CASE change must still
      // cascade — the alias registry is case-sensitive, so `location` has to
      // match the producer alias exactly to resolve at compile time.
      if (trimmedOld === trimmedNew) return { renamed: 0 }
      // An alias is an identifier; a `%` location is the other kind of value the
      // same field carries. `validateAliasEdit` refuses a `%` alias at every
      // producer editor, so a rename naming one is a caller mistake — and acting
      // on it would rebind every variable manually located at that address.
      if (trimmedOld.startsWith('%') || trimmedNew.startsWith('%')) return { renamed: 0 }

      let renamed = 0
      // Which POUs actually moved. Regenerating every POU's text on every
      // rename made a project-open repair O(aliases x POUs) parses — 20 legacy
      // aliases over 50 POUs measured 1.2s of parsing on the UI thread before
      // the workspace was interactive. A POU whose variables did not change has
      // nothing to fold into its text.
      const touched = new Set<string>()
      const cascade = (variable: PLCVariable): PLCVariable => {
        // `location` is the binding: a variable bound to this alias holds the
        // alias NAME in `location`. Manual literal locations start with `%`
        // and never equal a (non-`%`) alias name, so they're left untouched.
        if (variable.location !== trimmedOld) return variable
        renamed += 1
        // A genuine rename (both names non-empty): the bound variable follows
        // to the new alias so it stays located. (The empty-newAlias case is
        // handled above and never reaches here.)
        return { ...variable, location: trimmedNew }
      }

      setState(
        produce((slice: ProjectSlice) => {
          for (const pou of slice.project.data.pous) {
            /* istanbul ignore if -- schema guarantees `interface.variables`; defensive */
            if (!pou.interface?.variables) continue
            for (let i = 0; i < pou.interface.variables.length; i++) {
              const before = pou.interface.variables[i]
              const after = cascade(before)
              if (after !== before) touched.add(pou.name)
              pou.interface.variables[i] = after
            }
          }
          const globals = slice.project.data.configurations.resource.globalVariables
          if (globals) {
            for (let i = 0; i < globals.length; i++) {
              globals[i] = cascade(globals[i])
            }
          }
        }),
      )

      // Every bound variable's `location` just changed, so every POU's text has
      // to follow. Without this the producer said `NewAlias` and the text still
      // said `AT OldAlias`; the text is what gets saved, so on reopen the
      // variable was bound to an alias no producer declares — unlocated at
      // compile time, which is the exact failure `renameAlias` exists to
      // prevent.
      for (const pouName of touched) {
        regenerateVariablesText(pouName, getState)
      }

      // A POU the cascade could not reach, because its declarations do not
      // parse and its variable list is therefore empty. That is precisely the
      // project this repair exists for, so the rename has to reach the text
      // itself — otherwise the producer takes its new name and the declaration
      // is left bound to a name no producer holds.
      for (const pou of getState().project.data.pous) {
        if (touched.has(pou.name)) continue
        const text = pou.variablesText
        if (text === undefined) continue
        const rewritten = renameAliasInText(text, trimmedOld, trimmedNew)
        if (rewritten !== text) {
          getState().projectActions.setPouVariablesText(pou.name, rewritten, pou.variablesTextUnparsed)
        }
      }

      return { renamed }
    },

    // -----------------------------------------------------------------------
    // Global variable lists
    // -----------------------------------------------------------------------
    // A list's name becomes an IEC identifier the moment it is compiled, and IEC
    // identifiers are case-insensitive — `GVL` and `gvl` are one symbol there. So
    // every lookup below folds case, not just the uniqueness check: a lookup that
    // did not would miss the list it was handed and return silently, throwing the
    // user's edit away with no error anywhere.
    createGlobalVariableList: (name) => {
      const lists = getState().project.data.globalVariableLists ?? []
      // Caught here rather than at the struct instance, where the collision would
      // surface as a compiler message about a symbol the user never wrote.
      if (lists.some((list) => nameMatches(list.name, name))) {
        return fail('Global variable list already exists')
      }

      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.globalVariableLists = [
            ...(slice.project.data.globalVariableLists ?? []),
            { name, variables: [] },
          ]
        }),
      )
      return ok()
    },
    deleteGlobalVariableList: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          // No `pendingDeletions` entry: a list has no file of its own. It is
          // persisted inside `project.json`, so dropping it from the model is the
          // whole deletion — queuing a `globals/<name>.gvl` path would name a file
          // no writer in this codebase ever creates.
          slice.project.data.globalVariableLists = (slice.project.data.globalVariableLists ?? []).filter(
            (list) => !nameMatches(list.name, name),
          )
        }),
      )
    },
    updateGlobalVariableList: (name, variables) => {
      setState(
        produce((slice: ProjectSlice) => {
          const list = (slice.project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, name))
          if (!list) return
          list.variables = variables
          // Members arriving means the declaration reads again, so the preserved
          // text is stale — leaving it would keep showing the broken version the
          // user just fixed.
          delete list.text
        }),
      )
    },
    updateGlobalVariableListQualifier: (name, qualifier) => {
      setState(
        produce((slice: ProjectSlice) => {
          const list = (slice.project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, name))
          if (!list) return
          if (qualifier) list.qualifier = qualifier
          else delete list.qualifier
        }),
      )
    },
    updateGlobalVariableListName: (oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          const list = (slice.project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, oldName))
          if (!list) return
          list.name = newName
        }),
      )
    },
    duplicateGlobalVariableList: (sourceName, newName) => {
      const lists = getState().project.data.globalVariableLists ?? []
      const source = lists.find((l) => nameMatches(l.name, sourceName))
      if (!source) return fail('Global variable list not found')
      if (lists.some((l) => nameMatches(l.name, newName))) return fail('Global variable list already exists')

      // Cloned whole and renamed, so nothing on the record can be forgotten: members,
      // the header qualifier, the documentation and a preserved unparsed `text` all
      // come along. Spelling the fields out is what dropped `documentation` and `text`
      // from the duplicate before.
      //
      // Cloned from LIVE state, never from inside `produce` — a draft is a proxy and
      // `structuredClone` throws `DataCloneError` on one.
      const clone = { ...structuredClone(source), name: newName }

      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.globalVariableLists = [...(slice.project.data.globalVariableLists ?? []), clone]
        }),
      )
      return ok()
    },
    propagateGlobalVariableListRename: (oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.pous = slice.project.data.pous.map(
            (pou) => renameGlobalVariableListInPou(pou, oldName, newName) ?? pou,
          )
        }),
      )
    },
    reconcileGlobalVariableListText: (name) => reconcileGlobalVariableListText(name, getState, setState),
    regenerateGlobalVariableListText: (name) => regenerateGlobalVariableListText(name, getState),
    createDatatype: (dto) => {
      const existing = getState().project.data.dataTypes.find((d) => d.name === dto.data.name)
      if (existing) return fail('Data type already exists')

      setState(
        produce((slice: ProjectSlice) => {
          if (dto.rowToInsert !== undefined) {
            slice.project.data.dataTypes.splice(dto.rowToInsert, 0, dto.data)
          } else {
            slice.project.data.dataTypes.push(dto.data)
          }
        }),
      )
      return ok()
    },
    createHmiElement: (kind, name, source) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi ?? { screens: [], widgets: [], settings: defaultHmiSettings() }
          const list = kind === 'screen' ? hmi.screens : hmi.widgets
          if (list.some((f) => f.name.toUpperCase() === name.toUpperCase())) return
          list.push({ name, source })
          hmi.screens = sortHmiFiles(hmi.screens)
          hmi.widgets = sortHmiFiles(hmi.widgets)
          slice.project.data.hmi = hmi
        }),
      )
    },
    deleteHmiElement: (kind, name) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi
          if (!hmi) return
          slice.pendingDeletions.push(kind === 'screen' ? hmiScreenPath(name) : hmiWidgetPath(name))
          if (kind === 'screen') hmi.screens = hmi.screens.filter((f) => f.name !== name)
          else hmi.widgets = hmi.widgets.filter((f) => f.name !== name)
        }),
      )
    },
    renameHmiElement: (kind, oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi
          const file = (kind === 'screen' ? hmi?.screens : hmi?.widgets)?.find((f) => f.name === oldName)
          if (!hmi || !file) return
          slice.pendingDeletions.push(kind === 'screen' ? hmiScreenPath(oldName) : hmiWidgetPath(oldName))
          file.name = newName
          file.source = renameBlockHeader(file.source, oldName, newName)
          hmi.screens = sortHmiFiles(hmi.screens)
          hmi.widgets = sortHmiFiles(hmi.widgets)
        }),
      )
    },
    propagateHmiRename: (kind, oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi
          if (hmi) slice.project.data.hmi = renameHmiReferences(kind, oldName, newName, hmi)
        }),
      )
    },
    updateHmiSource: (kind, name, source) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi
          const file = (kind === 'screen' ? hmi?.screens : hmi?.widgets)?.find((f) => f.name === name)
          if (file) file.source = source
        }),
      )
    },
    updateHmiSettings: (settings) => {
      setState(
        produce((slice: ProjectSlice) => {
          const hmi = slice.project.data.hmi
          if (!hmi) return
          hmi.settings = settings
          delete hmi.unparsedSettings
        }),
      )
    },
    deleteDatatype: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          // Harmless when the file was never written (a type created and
          // deleted before any save): the editor's deletion pass is
          // existence-checked, the web's relies on delete-by-omission.
          slice.pendingDeletions.push(`datatypes/${name}.dt`)
          slice.project.data.dataTypes = slice.project.data.dataTypes.filter((d) => d.name !== name)
        }),
      )
    },
    updateDatatype: (name, data) => {
      setState(
        produce((slice: ProjectSlice) => {
          const idx = slice.project.data.dataTypes.findIndex((d) => d.name === name)
          if (idx === -1) return
          if (data) {
            slice.project.data.dataTypes[idx] = data
          }
        }),
      )
    },
    updateDatatypeName: (oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          const dt = slice.project.data.dataTypes.find((d) => d.name === oldName)
          if (!dt) return
          // Queue the OLD path — the next save serializes the type
          // under its new name (model: updatePouName).
          slice.pendingDeletions.push(`datatypes/${oldName}.dt`)
          dt.name = newName
        }),
      )
    },
    propagateDatatypeRename: (oldName, newName) => {
      setState(
        produce((slice: ProjectSlice) => {
          for (const pou of slice.project.data.pous) {
            for (const variable of pou.interface?.variables ?? []) {
              const nextType = renameDataTypeInVariableType(variable.type, oldName, newName)
              if (nextType) variable.type = nextType
            }
          }
          for (const variable of slice.project.data.configurations.resource.globalVariables) {
            const nextType = renameDataTypeInVariableType(variable.type, oldName, newName)
            if (nextType) variable.type = nextType
          }
          // A Global Variable List member is typed exactly like any other variable, so
          // it can name a user data type and go stale on that type's rename like the
          // rest. Its members are not in `globalVariables` — the list holds its own.
          for (const list of slice.project.data.globalVariableLists ?? []) {
            for (const variable of list.variables) {
              const nextType = renameDataTypeInVariableType(variable.type, oldName, newName)
              if (nextType) variable.type = nextType
            }
          }
          slice.project.data.dataTypes = slice.project.data.dataTypes.map(
            (dataType) => renameDataTypeInDataType(dataType, oldName, newName) ?? dataType,
          )
        }),
      )
    },
    createArrayDimension: ({ name, derivation: _derivation }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const dt = slice.project.data.dataTypes.find((d) => d.name === name)
          if (dt && dt.derivation === 'array') {
            dt.dimensions.push({ dimension: '' })
          }
        }),
      )
    },
    rearrangeStructureVariables: ({ associatedDataType, rowId, newIndex }) => {
      setState(
        produce((slice: ProjectSlice) => {
          if (!associatedDataType) return
          const dt = slice.project.data.dataTypes.find((d) => d.name === associatedDataType)
          if (!dt || dt.derivation !== 'structure') return
          const [item] = dt.variable.splice(rowId, 1)
          if (item) dt.variable.splice(newIndex, 0, item)
        }),
      )
    },
    applyDatatypeSnapshot: (name, data) => {
      setState(
        produce((slice: ProjectSlice) => {
          const idx = slice.project.data.dataTypes.findIndex((d) => d.name === name)
          if (idx !== -1) slice.project.data.dataTypes[idx] = data
        }),
      )
      regenerateDatatypeText(name, getState)
    },
    reconcileDatatypeText: (name) => reconcileDatatypeText(name, getState, setState),
    regenerateDatatypeText: (name) => regenerateDatatypeText(name, getState),
    regeneratePouVariablesText: (name) => regenerateVariablesText(name, getState),
    setUnparsedDataTypeFiles: (files) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.unparsedDataTypeFiles = files
        }),
      )
    },
    setDataTypesNeedMigration: (needsMigration) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.dataTypesNeedMigration = needsMigration
        }),
      )
    },
    removeUnparsedDataTypeFile: (relativePath) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.unparsedDataTypeFiles = slice.unparsedDataTypeFiles.filter((f) => f.relativePath !== relativePath)
        }),
      )
    },

    // -----------------------------------------------------------------------
    // Tasks
    // -----------------------------------------------------------------------
    createTask: (dto) => {
      const tasks = getState().project.data.configurations.resource.tasks
      if (tasks.some((t) => t.name === dto.data.name)) return fail('Task already exists')

      setState(
        produce((slice: ProjectSlice) => {
          const tasks = slice.project.data.configurations.resource.tasks
          if (dto.rowToInsert !== undefined) {
            tasks.splice(dto.rowToInsert, 0, dto.data)
          } else {
            tasks.push(dto.data)
          }
        }),
      )
      return ok()
    },
    setTasks: ({ tasks }) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.configurations.resource.tasks = tasks
        }),
      )
      return ok()
    },
    updateTask: (dto) => {
      setState(
        produce((slice: ProjectSlice) => {
          const tasks = slice.project.data.configurations.resource.tasks
          if (dto.rowId >= 0 && dto.rowId < tasks.length) {
            tasks[dto.rowId] = { ...tasks[dto.rowId], ...dto.data }
          }
        }),
      )
      return ok()
    },
    deleteTask: ({ rowId }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const tasks = slice.project.data.configurations.resource.tasks
          if (rowId >= 0 && rowId < tasks.length) tasks.splice(rowId, 1)
        }),
      )
    },
    rearrangeTasks: ({ rowId, newIndex }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const tasks = slice.project.data.configurations.resource.tasks
          if (rowId < 0 || rowId >= tasks.length) return
          const [item] = tasks.splice(rowId, 1)
          tasks.splice(newIndex, 0, item)
        }),
      )
    },

    // -----------------------------------------------------------------------
    // Instances
    // -----------------------------------------------------------------------
    createInstance: (dto) => {
      const instances = getState().project.data.configurations.resource.instances
      if (instances.some((i) => i.name === dto.data.name)) return fail('Instance already exists')

      setState(
        produce((slice: ProjectSlice) => {
          const instances = slice.project.data.configurations.resource.instances
          if (dto.rowToInsert !== undefined) {
            instances.splice(dto.rowToInsert, 0, dto.data)
          } else {
            instances.push(dto.data)
          }
        }),
      )
      return ok()
    },
    setInstances: ({ instances }) => {
      setState(
        produce((slice: ProjectSlice) => {
          slice.project.data.configurations.resource.instances = instances
        }),
      )
      return ok()
    },
    updateInstance: (dto) => {
      setState(
        produce((slice: ProjectSlice) => {
          const instances = slice.project.data.configurations.resource.instances
          if (dto.rowId >= 0 && dto.rowId < instances.length) {
            instances[dto.rowId] = { ...instances[dto.rowId], ...dto.data }
          }
        }),
      )
      return ok()
    },
    deleteInstance: ({ rowId }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const instances = slice.project.data.configurations.resource.instances
          if (rowId >= 0 && rowId < instances.length) instances.splice(rowId, 1)
        }),
      )
    },
    rearrangeInstances: ({ rowId, newIndex }) => {
      setState(
        produce((slice: ProjectSlice) => {
          const instances = slice.project.data.configurations.resource.instances
          if (rowId < 0 || rowId >= instances.length) return
          const [item] = instances.splice(rowId, 1)
          instances.splice(newIndex, 0, item)
        }),
      )
    },

    // -----------------------------------------------------------------------
    // Servers
    // -----------------------------------------------------------------------
    createServer: (dto) => {
      const servers = getState().project.data.servers ?? []
      if (servers.some((s) => s.name === dto.data.name)) return fail('Server already exists')

      // ONE SERVER PER PROTOCOL. Each emitter ships one config file built from
      // the first server of its protocol, so a second one never reaches the
      // device -- it was only ever refused at build time, after the user had
      // configured it. A project that already holds two is left alone: the
      // rule governs creation, and rewriting someone's project on load is not
      // this editor's call.
      const sameProtocol = servers.find((s) => s.protocol === dto.data.protocol)
      if (sameProtocol) {
        return fail(
          `A ${dto.data.protocol} server already exists: "${sameProtocol.name}". Only one reaches the device.`,
        )
      }

      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.servers) slice.project.data.servers = []
          slice.project.data.servers.push(initializeServerProtocolConfig(dto.data, seedTransports(getState())))
        }),
      )
      return ok()
    },
    deleteServer: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.servers) return
          slice.pendingDeletions.push(`devices/servers/${name}.json`)
          slice.project.data.servers = slice.project.data.servers.filter((s) => s.name !== name)
        }),
      )
      return ok()
    },
    updateServerName: (name, newName) => {
      /* istanbul ignore next -- defensive: servers array initialized during createServer */
      const servers = getState().project.data.servers ?? []
      if (servers.some((s) => s.name === newName)) return fail('Server name already exists')

      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (server) {
            // See `updatePouName` — queue old path so the version-control
            // badge doesn't over-count the rename.
            slice.pendingDeletions.push(`devices/servers/${name}.json`)
            server.name = newName
          }
        }),
      )
      return ok()
    },
    updateServerConfig: (name, config) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.modbusSlaveConfig) return
          if (config.enabled !== undefined) server.modbusSlaveConfig.enabled = config.enabled
          if (config.transports !== undefined) server.modbusSlaveConfig.transports = config.transports
          if (config.networkInterface !== undefined) server.modbusSlaveConfig.networkInterface = config.networkInterface
          if (config.port !== undefined) server.modbusSlaveConfig.port = config.port
          if (config.slaveId !== undefined) server.modbusSlaveConfig.slaveId = config.slaveId
          if (config.serialPort !== undefined) server.modbusSlaveConfig.serialPort = config.serialPort
          if (config.baudRate !== undefined) server.modbusSlaveConfig.baudRate = config.baudRate
          if (config.parity !== undefined) server.modbusSlaveConfig.parity = config.parity
          if (config.stopBits !== undefined) server.modbusSlaveConfig.stopBits = config.stopBits
          if (config.dataBits !== undefined) server.modbusSlaveConfig.dataBits = config.dataBits
          if (config.bufferMapping) {
            /* MERGE OVER WHAT IS STORED, NEVER OVER THE DEFAULTS.
             *
             * This used to start from DEFAULT_BUFFER_MAPPING when the server
             * had no mapping yet, so editing ONE field persisted all eight --
             * the other seven silently materialised at the old fixed sizes
             * (8192 bits, 1024 registers). A project that had never asked for
             * an exposure then carried a full one, and `compute-io-image`
             * reads a persisted count as a request: the image came back to the
             * constant this task exists to remove, and BR10 ("the image may
             * end up smaller, and that is one of the main gains") could never
             * hold for such a project.
             *
             * Absent stays absent. It means "expose whatever the image turns
             * out to be", which is also what FR16 asks of the server. */
            const base = server.modbusSlaveConfig.bufferMapping ?? {}
            const patch = config.bufferMapping
            server.modbusSlaveConfig.bufferMapping = {
              ...base,
              ...(base.holdingRegisters || patch.holdingRegisters
                ? { holdingRegisters: { ...base.holdingRegisters, ...patch.holdingRegisters } }
                : {}),
              ...(base.coils || patch.coils ? { coils: { ...base.coils, ...patch.coils } } : {}),
              ...(base.discreteInputs || patch.discreteInputs
                ? { discreteInputs: { ...base.discreteInputs, ...patch.discreteInputs } }
                : {}),
              ...(base.inputRegisters || patch.inputRegisters
                ? { inputRegisters: { ...base.inputRegisters, ...patch.inputRegisters } }
                : {}),
            }
          }
        }),
      )
      return ok()
    },
    clearServerBufferCount: (name, group, field) => {
      setState(
        produce((slice: ProjectSlice) => {
          const config = slice.project.data.servers?.find((s) => s.name === name)?.modbusSlaveConfig
          const mapping = config?.bufferMapping
          if (!config || !mapping) return
          // Enumerated rather than indexed by string: the shape is eight known
          // fields and a cast would hide a typo in one of them.
          if (group === 'holdingRegisters' && mapping.holdingRegisters) {
            if (field === 'qwCount') delete mapping.holdingRegisters.qwCount
            if (field === 'mwCount') delete mapping.holdingRegisters.mwCount
            if (field === 'mdCount') delete mapping.holdingRegisters.mdCount
            if (field === 'mlCount') delete mapping.holdingRegisters.mlCount
            if (Object.keys(mapping.holdingRegisters).length === 0) delete mapping.holdingRegisters
          }
          if (group === 'coils' && mapping.coils) {
            if (field === 'qxBits') delete mapping.coils.qxBits
            if (field === 'mxBits') delete mapping.coils.mxBits
            if (Object.keys(mapping.coils).length === 0) delete mapping.coils
          }
          if (group === 'discreteInputs' && mapping.discreteInputs) {
            if (field === 'ixBits') delete mapping.discreteInputs.ixBits
            if (Object.keys(mapping.discreteInputs).length === 0) delete mapping.discreteInputs
          }
          if (group === 'inputRegisters' && mapping.inputRegisters) {
            if (field === 'iwCount') delete mapping.inputRegisters.iwCount
            if (Object.keys(mapping.inputRegisters).length === 0) delete mapping.inputRegisters
          }
          // An empty mapping is not the same as no mapping: the first reads as
          // a server that was configured and the second as one that never was.
          if (Object.keys(mapping).length === 0) delete config.bufferMapping
        }),
      )
      return ok()
    },

    // -----------------------------------------------------------------------
    // S7Comm
    // -----------------------------------------------------------------------
    updateS7CommServerSettings: (name, settings) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig) return
          Object.assign(server.s7commSlaveConfig.server, settings)
        }),
      )
      return ok()
    },
    updateS7CommPlcIdentity: (name, identity) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig?.plcIdentity) return
          Object.assign(server.s7commSlaveConfig.plcIdentity, identity)
        }),
      )
      return ok()
    },
    addS7CommDataBlock: (name, block) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig) return
          server.s7commSlaveConfig.dataBlocks.push(block)
        }),
      )
      return ok()
    },
    updateS7CommDataBlock: (name, index, block) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig) return
          const blocks = server.s7commSlaveConfig.dataBlocks
          if (index >= 0 && index < blocks.length) {
            Object.assign(blocks[index], block)
          }
        }),
      )
      return ok()
    },
    removeS7CommDataBlock: (name, index) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig) return
          const blocks = server.s7commSlaveConfig.dataBlocks
          if (index >= 0 && index < blocks.length) blocks.splice(index, 1)
        }),
      )
      return ok()
    },
    updateS7CommSystemArea: (name, _area, config) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig) return
          const slaveConfig = server.s7commSlaveConfig as unknown as Record<string, unknown>
          const existing = slaveConfig[_area]
          if (existing && typeof existing === 'object') {
            Object.assign(existing, config)
          } else {
            slaveConfig[_area] = { enabled: false, sizeBytes: 1, ...config }
          }
        }),
      )
      return ok()
    },
    updateS7CommLogging: (name, logging) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.s7commSlaveConfig?.logging) return
          Object.assign(server.s7commSlaveConfig.logging, logging)
        }),
      )
      return ok()
    },

    // -----------------------------------------------------------------------
    // OPC-UA
    // -----------------------------------------------------------------------
    updateOpcUaServerConfig: (name, config) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          // The UI wraps sub-object updates (e.g. { server: { enabled: true } })
          // while top-level fields (e.g. { cycleTimeMs: 100 }) are passed directly.
          const { server: serverUpdates, ...topLevelUpdates } = config
          if (serverUpdates && typeof serverUpdates === 'object') {
            Object.assign(server.opcuaServerConfig.server, serverUpdates)
          }
          if (Object.keys(topLevelUpdates).length > 0) {
            Object.assign(server.opcuaServerConfig, topLevelUpdates)
          }
        }),
      )
      return ok()
    },
    addOpcUaSecurityProfile: (name, profile) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.securityProfiles.push(profile)
        }),
      )
      return ok()
    },
    updateOpcUaSecurityProfile: (name, profileId, updates) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          const profile = server.opcuaServerConfig.securityProfiles.find((p) => p.id === profileId)
          if (profile) Object.assign(profile, updates)
        }),
      )
      return ok()
    },
    removeOpcUaSecurityProfile: (name, profileId) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.securityProfiles = server.opcuaServerConfig.securityProfiles.filter(
            (p) => p.id !== profileId,
          )
        }),
      )
      return ok()
    },
    addOpcUaUser: (name, user) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.users.push(user)
        }),
      )
      return ok()
    },
    updateOpcUaUser: (name, userId, updates) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          const user = server.opcuaServerConfig.users.find((u) => u.id === userId)
          if (user) Object.assign(user, updates)
        }),
      )
      return ok()
    },
    removeOpcUaUser: (name, userId) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.users = server.opcuaServerConfig.users.filter((u) => u.id !== userId)
        }),
      )
      return ok()
    },
    updateOpcUaServerCertificateStrategy: (name, strategy, certificate, privateKey) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.security.serverCertificateStrategy = strategy
          if (certificate !== undefined) server.opcuaServerConfig.security.serverCertificateCustom = certificate
          if (privateKey !== undefined) server.opcuaServerConfig.security.serverPrivateKeyCustom = privateKey
        }),
      )
      return ok()
    },
    addOpcUaTrustedCertificate: (name, cert) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.security.trustedClientCertificates.push(cert)
        }),
      )
      return ok()
    },
    removeOpcUaTrustedCertificate: (name, certId) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.security.trustedClientCertificates =
            server.opcuaServerConfig.security.trustedClientCertificates.filter((c) => c.id !== certId)
        }),
      )
      return ok()
    },
    updateOpcUaAddressSpaceNamespace: (name, namespace) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.addressSpace.namespaceUri = namespace
        }),
      )
      return ok()
    },
    addOpcUaNode: (name, node) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.addressSpace.nodes.push(node)
        }),
      )
      return ok()
    },
    updateOpcUaNode: (name, nodeId, updates) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          const node = server.opcuaServerConfig.addressSpace.nodes.find((n) => n.id === nodeId)
          if (node) Object.assign(node, updates)
        }),
      )
      return ok()
    },
    removeOpcUaNode: (name, nodeId) => {
      setState(
        produce((slice: ProjectSlice) => {
          const server = slice.project.data.servers?.find((s) => s.name === name)
          if (!server?.opcuaServerConfig) return
          server.opcuaServerConfig.addressSpace.nodes = server.opcuaServerConfig.addressSpace.nodes.filter(
            (n) => n.id !== nodeId,
          )
        }),
      )
      return ok()
    },
    addOpcUaNodes: (name, nodes) => {
      const server = getState().project.data.servers?.find((s) => s.name === name)
      if (!server?.opcuaServerConfig) return fail('OPC-UA server not found')

      setState(
        produce((slice: ProjectSlice) => {
          const target = slice.project.data.servers?.find((s) => s.name === name)
          if (!target?.opcuaServerConfig) return
          const taken = new Set(target.opcuaServerConfig.addressSpace.nodes.map((n) => n.id))
          for (const node of nodes) {
            if (taken.has(node.id)) continue
            taken.add(node.id)
            target.opcuaServerConfig.addressSpace.nodes.push(node)
          }
        }),
      )
      return ok()
    },
    removeOpcUaNodes: (name, nodeIds) => {
      const server = getState().project.data.servers?.find((s) => s.name === name)
      if (!server?.opcuaServerConfig) return fail('OPC-UA server not found')

      setState(
        produce((slice: ProjectSlice) => {
          const target = slice.project.data.servers?.find((s) => s.name === name)
          if (!target?.opcuaServerConfig) return
          const doomed = new Set(nodeIds)
          target.opcuaServerConfig.addressSpace.nodes = target.opcuaServerConfig.addressSpace.nodes.filter(
            (n) => !doomed.has(n.id),
          )
        }),
      )
      return ok()
    },

    // -----------------------------------------------------------------------
    // Remote devices
    // -----------------------------------------------------------------------
    createRemoteDevice: (dto) => {
      const devices = getState().project.data.remoteDevices ?? []
      if (devices.some((d) => d.name === dto.data.name)) return fail('Remote device already exists')

      const live = getState()
      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.remoteDevices) slice.project.data.remoteDevices = []
          const device = { ...dto.data }
          if (device.protocol === 'modbus-tcp' && !device.modbusTcpConfig) {
            device.modbusTcpConfig = createDefaultRemoteDeviceConfig(resolveMasterProfile(live), {
              devices,
              rtuServerUart: resolveRtuServerUart(live.project.data.servers, resolveBoardInfo(live)),
            })
          }
          slice.project.data.remoteDevices.push(device)

          // EtherCAT bus is driven by a dedicated thread inside the
          // runtime plugin, not by an injected IEC task. Nothing to do
          // here on add/rename/delete.
        }),
      )
      return ok()
    },
    deleteRemoteDevice: (name) => {
      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.remoteDevices) return
          slice.pendingDeletions.push(`devices/remote/${name}.json`)
          slice.project.data.remoteDevices = slice.project.data.remoteDevices.filter((d) => d.name !== name)
        }),
      )
      // Removing a device frees its addresses — recompact the survivors
      // project-wide (bug #4) and let bound variables follow.
      getState().projectActions.recalculateIecAddresses()
      return ok()
    },
    updateRemoteDeviceName: (name, newName) => {
      /* istanbul ignore next -- defensive: remoteDevices array initialized during createRemoteDevice */
      const devices = getState().project.data.remoteDevices ?? []
      if (devices.some((d) => d.name === newName)) return fail('Device name already exists')

      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === name)
          if (!device) return

          // See `updatePouName` — queue old path so the version-control
          // badge doesn't over-count the rename.
          slice.pendingDeletions.push(`devices/remote/${name}.json`)

          device.name = newName
          const moved = slice.movedAddressFiles.remoteDevices.indexOf(name)
          if (moved >= 0) slice.movedAddressFiles.remoteDevices[moved] = newName
        }),
      )
      return ok()
    },
    updateRemoteDeviceConfig: (name, config) => {
      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === name)
          if (!device?.modbusTcpConfig) return
          // Transport selector + TCP fields
          if (config.transport !== undefined) device.modbusTcpConfig.transport = config.transport
          if (config.host !== undefined) device.modbusTcpConfig.host = config.host
          if (config.port !== undefined) device.modbusTcpConfig.port = config.port
          if (config.reconnect !== undefined) device.modbusTcpConfig.reconnect = config.reconnect
          // RTU (serial) fields — previously dropped, so editing an RTU remote
          // device silently lost its serial settings on save.
          if (config.serialPort !== undefined) device.modbusTcpConfig.serialPort = config.serialPort
          if (config.baudRate !== undefined) device.modbusTcpConfig.baudRate = config.baudRate
          if (config.parity !== undefined) device.modbusTcpConfig.parity = config.parity
          if (config.stopBits !== undefined) device.modbusTcpConfig.stopBits = config.stopBits
          if (config.dataBits !== undefined) device.modbusTcpConfig.dataBits = config.dataBits
          // Common fields
          if (config.slaveId !== undefined) device.modbusTcpConfig.slaveId = config.slaveId
          if (config.timeout !== undefined) device.modbusTcpConfig.timeout = config.timeout
          if (
            config.reconnect === undefined &&
            device.modbusTcpConfig.reconnect === undefined &&
            (device.modbusTcpConfig.transport ?? 'tcp') === 'tcp'
          ) {
            device.modbusTcpConfig.reconnect = true
          }
        }),
      )
      return ok()
    },
    /**
     * Repair I/O aliases saved before they had to be identifiers (DOPE-650).
     *
     * `AT <alias>` is read back by STruC++ as an identifier, so `Motor Start`
     * and `relay-1` are not names it can read. The editor used to accept them,
     * so projects carrying them exist and must keep working: they are renamed
     * on load, and every variable bound to the old name follows through
     * `renameAlias`.
     *
     * Renamed rather than dropped. Dropping the alias would leave its bound
     * variables pointing at a name no producer declares, which resolves to
     * unlocated at compile time — a silent wrong answer, and the precise
     * failure the alias machinery exists to prevent.
     *
     * Returns the repairs so the caller can report them; an untouched project
     * returns an empty list and nothing is written.
     */
    normalizeProjectAliases: () => {
      const live = getState()
      const board = live.deviceDefinitions.configuration.deviceBoard
      const pins = live.deviceDefinitions.pinMapping.pinsByBoard[board] ?? []
      const vppEntries = readVppEntries(live)
      const remoteDevices = live.project.data.remoteDevices ?? []

      const aliases: string[] = [
        ...pins.map((pin) => pin.alias ?? ''),
        ...vppEntries.map((entry) => entry.alias ?? ''),
        ...remoteDevices.flatMap((device) => [
          ...(device.modbusTcpConfig?.ioGroups ?? []).flatMap((group) =>
            (group.ioPoints ?? []).map((point) => point.alias ?? ''),
          ),
          ...(device.ethercatConfig?.devices ?? []).flatMap((slave) => [
            ...(slave.channelMappings ?? []).map((channel) => channel.alias ?? ''),
            ...(slave.modules ?? []).flatMap((module) => module.channelMappings.map((channel) => channel.alias ?? '')),
          ]),
        ]),
      ].filter((alias) => alias.trim() !== '')

      const plan = planAliasNormalization(aliases)
      if (plan.length === 0) return { repairs: [] }

      // Two producers can carry the SAME illegal alias, and the plan gives each
      // its own replacement (`Motor_Start`, `Motor_Start2`) precisely so they do
      // not both land on one name. Keying a Map by `from` collapsed those two
      // entries and rewrote both producers to the second replacement — leaving a
      // duplicate alias behind and, because the cascade below still walked the
      // full plan, moving every bound variable onto `Motor_Start`, a name no
      // producer held any more. Replacements are handed out in plan order
      // instead, which is the order the aliases were collected in just above.
      const queued = new Map<string, string[]>()
      for (const entry of plan) queued.set(entry.from, [...(queued.get(entry.from) ?? []), entry.to])
      const remap = (alias: string | undefined): string | undefined => {
        if (alias === undefined) return alias
        const pending = queued.get(alias)
        if (pending === undefined || pending.length === 0) return alias
        return pending.shift()
      }

      setState(
        produce((slice: ProjectSliceRoot) => {
          for (const pin of slice.deviceDefinitions.pinMapping.pinsByBoard[board] ?? []) {
            pin.alias = remap(pin.alias)
          }
          for (const entry of readVppEntries(slice)) {
            entry.alias = remap(entry.alias)
          }
          for (const device of slice.project.data.remoteDevices ?? []) {
            for (const group of device.modbusTcpConfig?.ioGroups ?? []) {
              for (const point of group.ioPoints ?? []) point.alias = remap(point.alias)
            }
            for (const slave of device.ethercatConfig?.devices ?? []) {
              for (const channel of slave.channelMappings ?? []) channel.alias = remap(channel.alias)
              for (const module of slave.modules ?? []) {
                for (const channel of module.channelMappings) channel.alias = remap(channel.alias)
              }
            }
          }
        }),
      )

      // Cascade after the producers are written, so a variable that already
      // held the new name (impossible today, but cheap to be safe about) is
      // not renamed twice.
      //
      // Only the FIRST replacement for a given name cascades. A variable bound
      // to an alias two producers shared cannot say which one it meant — that
      // ambiguity is why the registry resolves duplicates first-wins — so it
      // follows the first, and cascading the second afterwards would move it
      // again, onto a producer it was never bound to.
      const cascaded = new Set<string>()
      for (const entry of plan) {
        if (cascaded.has(entry.from)) continue
        cascaded.add(entry.from)
        getState().projectActions.renameAlias(entry.from, entry.to)
      }

      return { repairs: plan }
    },
    recalculateIecAddresses: () => {
      // Central, capability-scoped recalculation via the IEC address
      // registry. Build the registry from live producer state (VPP + Modbus
      // reallocated; pins/EtherCAT held as fixed constraints), restoring any
      // aliases the session memory remembers for reappeared channels, then
      // write the compacted addresses + aliases back onto every producer.
      //
      // Bound variables need no update here: they reference producer aliases
      // by NAME (stable), so a moved address is picked up automatically at
      // compile time. Only a producer *rename* touches variables — via
      // `renameAlias`, called by the alias editors.
      const live = getState()
      warnIfTargetUnresolved(live)
      const before = producerAddressesByFile(live)
      const registry = buildIecRegistry(live)
      const index = indexRegistry(registry)

      // VPP io-mapping lives in device-slice vendorScreenData — write it via
      // the device action so the layouts (which render from the store) update.
      const vppEntries = readVppEntries(live)
      if (vppEntries.length > 0) {
        // Other fields stored with the mapping are kept; only the addresses move.
        const stored = live.deviceDefinitions.configuration.vendorScreenData?.['io-mapping']
        getState().deviceActions.setVendorScreenData('io-mapping', {
          ...(stored && typeof stored === 'object' ? stored : {}),
          entries: applyVppEntries(vppEntries, index),
        })
      }

      // Modbus ioPoints + EtherCAT channelMappings live in project.data —
      // write them on the draft.
      setState(
        produce((slice: ProjectSlice) => {
          applyModbusAddresses(slice.project.data.remoteDevices, index)
          applyEthercatAddresses(slice.project.data.remoteDevices, index)
        }),
      )

      const after = producerAddressesByFile(getState())
      const moved = [...after].filter(([file, addresses]) => before.has(file) && before.get(file) !== addresses)
      if (moved.length > 0) {
        const vendorIoMapping = moved.some(([file]) => file === VENDOR_IO_MAPPING_FILE)
        const remoteDevices = moved.map(([file]) => file).filter((file) => file !== VENDOR_IO_MAPPING_FILE)
        setState(
          produce((slice: ProjectSlice) => {
            for (const name of remoteDevices) {
              if (!slice.movedAddressFiles.remoteDevices.includes(name))
                slice.movedAddressFiles.remoteDevices.push(name)
            }
            if (vendorIoMapping) slice.movedAddressFiles.vendorIoMapping = true
          }),
        )
        const { fileActions, workspaceActions } = getState()
        const openScreens = vendorIoMappingScreens(getState()).filter((name) => fileActions.getFile({ name }).file)
        const unsaved = [
          ...remoteDevices,
          ...(vendorIoMapping ? (openScreens.length > 0 ? openScreens : ['Configuration']) : []),
        ]
        const flipped: string[] = []
        for (const name of unsaved) {
          if (!fileActions.getFile({ name }).file?.saved) continue
          fileActions.updateFile({ name, saved: false })
          if (!remoteDevices.includes(name)) flipped.push(name)
        }
        if (flipped.length > 0) {
          const { configuration, pinMapping } = getState().deviceDefinitions
          const configurationOutsideMapping = serializeOutsideIoMapping(configuration, pinMapping.pinsByBoard)
          setState(
            produce((slice: ProjectSlice) => {
              const marked = slice.movedAddressFiles.markedUnsaved ?? []
              slice.movedAddressFiles.markedUnsaved = [...marked, ...flipped.filter((name) => !marked.includes(name))]
              if (flipped.includes('Configuration') && slice.movedAddressFiles.configurationBeforeMove === undefined) {
                slice.movedAddressFiles.configurationBeforeMove = configurationOutsideMapping
              }
            }),
          )
        }
        workspaceActions.setEditingState('unsaved')
      }
      return ok()
    },
    repairIecAddressConflicts: () => {
      const live = getState()
      const catalogueLoaded = live.deviceAvailableOptions.availableBoards.size > 0
      if (!resolveBoardInfo(live) && !catalogueLoaded) {
        setState(
          produce((slice: ProjectSlice) => {
            slice.addressRepairDeferred = true
          }),
        )
        return { conflicts: [] }
      }
      const { conflicts } = buildModbusProducerPool(live)
      if (conflicts.length === 0) return { conflicts: [] }

      const byOwners = new Map<string, string[]>()
      for (const conflict of conflicts) {
        const [first, ...others] = conflict.sources.map(describeClaimSource)
        for (const other of others) {
          const key = JSON.stringify([first, other])
          byOwners.set(key, [...(byOwners.get(key) ?? []), conflict.address])
        }
      }
      getState().projectActions.recalculateIecAddresses()
      for (const [key, addresses] of byOwners) {
        const [first, other] = JSON.parse(key) as [string, string]
        const owners =
          other === first
            ? `${first} was saved with the same I/O address twice`
            : `${other} and ${first} were saved on the same I/O address`
        getState().consoleActions.addLog({
          level: 'warning',
          message:
            `${owners} (${addresses.join(', ')}). ` +
            'All I/O addresses were re-packed so each is used once, which can move other devices too; ' +
            'the moved files are marked unsaved, save the project to keep them.',
        })
      }
      return { conflicts }
    },
    resumeDeferredAddressRepair: () => {
      if (!getState().addressRepairDeferred) return
      setState(
        produce((slice: ProjectSlice) => {
          slice.addressRepairDeferred = false
        }),
      )
      getState().projectActions.repairIecAddressConflicts()
    },
    clearMovedAddressFiles: (written) => {
      setState(
        produce((slice: ProjectSlice) => {
          if (written) {
            const devices = written.remoteDevices ?? []
            slice.movedAddressFiles.remoteDevices = slice.movedAddressFiles.remoteDevices.filter(
              (name) => !devices.includes(name),
            )
            if (written.vendorIoMapping) {
              slice.movedAddressFiles.vendorIoMapping = false
              slice.movedAddressFiles.markedUnsaved = []
              delete slice.movedAddressFiles.configurationBeforeMove
            }
            return
          }
          slice.movedAddressFiles = { remoteDevices: [], vendorIoMapping: false }
        }),
      )
    },
    rememberChannelAlias: (memoryKey, alias) => {
      // Record (or clear) an alias in the session memory keyed by the
      // channel's stable semantic identity, so removing a producer and
      // re-adding the same one restores the alias. Session-scoped — never
      // serialized.
      setState(
        produce((slice: ProjectSlice) => {
          const trimmed = alias.trim()
          if (trimmed.length > 0) slice.iecAliasMemory[memoryKey] = trimmed
          else delete slice.iecAliasMemory[memoryKey]
        }),
      )
      return ok()
    },
    getCompileReadyProjectData: () => {
      // Compile-time alias resolution (editor-side; the compiler/runtime never
      // see aliases). The resolution RULES live in `resolveProjectAliases`, a
      // pure function shared with openplc-web and with the headless CLI, which
      // compiles without a store. This action's only job is to pair the live
      // project data with the memoized alias index — so a project compiled
      // from the terminal resolves identically to one compiled from the GUI.
      const live = getState()
      const resolved = resolveProjectAliases(live.project.data, getMemoizedAliasIndex(live))
      const sfcBlocks = live.sfcBlocks ?? []
      return sfcBlocks.length > 0 ? { ...resolved, sfcBlocks } : resolved
    },
    getAliasIndex: () => getMemoizedAliasIndex(getState()),
    addIOGroup: (deviceName, group) => {
      // Read producer state from the live store before entering produce
      // so the pool reflects every active source (pin-mapping, VPP,
      // every Modbus / EtherCAT remote device — including this one's
      // existing groups, which must not be reclaimed).
      const pool = buildModbusProducerPool(getState())

      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === deviceName)
          if (!device?.modbusTcpConfig) return

          const pending = new Set<string>()
          // The UI validates and blocks; the store GUARANTEES the invariant,
          // because a zero-point group emits a malformed runtime config
          // (`len` is shipped verbatim by generate-modbus-master-config).
          const length = clampIOGroupLength(group.functionCode, group.length)
          const errorHandling = resolveIOGroupErrorHandling(group.functionCode, group.errorHandling)
          const ioPoints = generateIOPoints(group.functionCode, length, group.name, pool, pending)
          device.modbusTcpConfig.ioGroups.push({ ...group, length, errorHandling, ioPoints })
        }),
      )
      // Central recalculation is the authority for final addresses: it
      // recompacts all remote-device producers project-wide and reconciles
      // bound variables. (The provisional addresses above just seed the
      // point structure/classes.)
      getState().projectActions.recalculateIecAddresses()
      return ok()
    },
    updateIOGroup: (deviceName, groupId, updates) => {
      // Editing a group's length / function code / name must regenerate
      // its I/O points — the previous implementation only `Object.assign`ed
      // the metadata, so the point list (and therefore the effective size
      // shown in the table) never changed (bug: "size stays as originally
      // set"). We regenerate ONLY this group's points here — no
      // project-wide reallocation. To let the group reuse its own freed
      // addresses, the pool is built from every producer EXCEPT this
      // group's current points (all other Modbus groups, pin-mapping, VPP
      // and EtherCAT claims are still honoured). Existing aliases are
      // carried over positionally.
      const pool = buildModbusProducerPool(getState(), { deviceName, groupId })

      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === deviceName)
          if (!device?.modbusTcpConfig) return
          const group = device.modbusTcpConfig.ioGroups.find((g) => g.id === groupId)
          if (!group) return
          const existingPoints = group.ioPoints ?? []
          Object.assign(group, updates)
          // Normalize the PERSISTED field, not just the point count: `length`
          // is what reaches the runtime as `len`. Two wins fall out — switching
          // a group to FC 5/6 forces 1 even if the caller forgets, and a bad
          // length loaded from an old project file self-heals on first edit.
          group.length = clampIOGroupLength(group.functionCode, group.length)
          group.errorHandling = resolveIOGroupErrorHandling(group.functionCode, group.errorHandling)
          const pending = new Set<string>()
          group.ioPoints = generateIOPoints(group.functionCode, group.length, group.name, pool, pending, existingPoints)
        }),
      )
      getState().projectActions.recalculateIecAddresses()
      return ok()
    },
    deleteIOGroup: (deviceName, groupId) => {
      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === deviceName)
          if (!device?.modbusTcpConfig) return
          device.modbusTcpConfig.ioGroups = device.modbusTcpConfig.ioGroups.filter((g) => g.id !== groupId)
        }),
      )
      // Recompact so the groups that followed reclaim the freed addresses.
      getState().projectActions.recalculateIecAddresses()
      return ok()
    },
    importIOGroups: (deviceName, groups, options) => {
      const replace = options?.replace ?? false
      const live = getState()
      const target = live.project.data.remoteDevices?.find((d) => d.name === deviceName)
      if (!target?.modbusTcpConfig) {
        return { ok: false, title: 'Import failed', message: `Remote device "${deviceName}" was not found.` }
      }

      // Point ids are `<groupName>_<index>`: a duplicate name on one device
      // would collide. IEC identifiers are case-insensitive, hence the fold.
      const names = [...(replace ? [] : target.modbusTcpConfig.ioGroups), ...groups].map((g) => g.name.toLowerCase())
      const duplicate = names.find((name, index) => names.indexOf(name) !== index)
      if (duplicate !== undefined) {
        return {
          ok: false,
          title: 'Import failed',
          message: `More than one IO group would be named "${duplicate}". IO group names must be unique per device.`,
        }
      }

      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === deviceName)
          if (!device?.modbusTcpConfig) return
          if (replace) device.modbusTcpConfig.ioGroups = []

          for (const group of groups) {
            const length = clampIOGroupLength(group.functionCode, group.length)
            const errorHandling = resolveIOGroupErrorHandling(group.functionCode, group.errorHandling)
            const ioPoints = seedIOPoints(group.functionCode, length, group.name)
            device.modbusTcpConfig.ioGroups.push({ ...group, length, errorHandling, ioPoints })
          }
        }),
      )
      // One project-wide allocation assigns every address of the batch.
      getState().projectActions.recalculateIecAddresses()
      return ok({ imported: groups.length })
    },
    updateIOPointAlias: (deviceName, groupId, pointId, alias) => {
      // Phase 1 — write-time alias-uniqueness gate (global, across
      // all producers).  Build a fresh registry from the live state
      // and reject the edit on collision.  See
      // `module-slots-layout.tsx::handleAliasChange` for the longer
      // rationale.
      const live = getState()
      const sourceRef = { kind: 'modbus-tcp-remote' as const, ref: `${deviceName}:${pointId}` }
      const registry = buildAliasRegistry(buildModbusProducerPool(live))
      const validation = validateAliasEdit(registry, alias, sourceRef)
      if (!validation.ok) {
        const rejection = describeAliasRejection(validation, alias)
        return { ok: false, title: rejection.title, message: rejection.description }
      }

      // Phase 2 — capture the old alias and cascade rename onto
      // bound variables BEFORE writing the new alias so the
      // downstream sync sees variables pointing at the new name and
      // refreshes locations rather than orphaning them.
      const oldAlias =
        live.project.data.remoteDevices
          ?.find((d) => d.name === deviceName)
          ?.modbusTcpConfig?.ioGroups?.find((g) => g.id === groupId)
          ?.ioPoints?.find((p) => p.id === pointId)?.alias ?? ''
      if (oldAlias) {
        getState().projectActions.renameAlias(oldAlias, alias)
      }

      setState(
        produce((slice: ProjectSlice) => {
          const device = slice.project.data.remoteDevices?.find((d) => d.name === deviceName)
          if (!device?.modbusTcpConfig) return
          const group = device.modbusTcpConfig.ioGroups.find((g) => g.id === groupId)
          if (!group) return
          const point = group.ioPoints?.find((p) => p.id === pointId)
          if (point) point.alias = alias
        }),
      )
      return ok()
    },
    updateEthercatConfig: (deviceName, ethercatConfig) => {
      // Capture the previous channel aliases so an alias RENAME cascades onto
      // bound variables (whose `location` holds the alias name). Unlike
      // pin/VPP/Modbus, EtherCAT rewrites its channel list wholesale, so we
      // diff old→new here rather than at a discrete alias editor.
      const prevDevice = getState().project.data.remoteDevices?.find((d) => d.name === deviceName)
      const prevAliasByChannel = new Map<string, string>()
      for (const slave of prevDevice?.ethercatConfig?.devices ?? []) {
        for (const mapping of slave.channelMappings ?? []) {
          if (mapping.alias) prevAliasByChannel.set(`${slave.name}:${mapping.channelId}`, mapping.alias)
        }
      }

      let response = ok()
      setState(
        produce((slice: ProjectSlice) => {
          if (!slice.project.data.remoteDevices) {
            response = { ok: false, message: 'No remote devices found' }
            return
          }
          const device = slice.project.data.remoteDevices.find((d) => d.name === deviceName)
          if (!device) {
            response = { ok: false, message: 'Remote device not found' }
            return
          }
          if (device.protocol !== 'ethercat') {
            response = { ok: false, message: 'Device is not an EtherCAT device' }
            return
          }
          device.ethercatConfig = ethercatConfig
          // Bus timing now lives entirely in masterConfig (cycleTimeUs +
          // taskPriority); the runtime plugin's bus thread reads them
          // directly. No IEC task needs syncing.
        }),
      )
      if (response.ok) {
        // Cascade any alias rename onto bound variable locations.
        for (const slave of ethercatConfig.devices ?? []) {
          for (const mapping of slave.channelMappings ?? []) {
            const old = prevAliasByChannel.get(`${slave.name}:${mapping.channelId}`)
            if (old && old !== (mapping.alias ?? '')) getState().projectActions.renameAlias(old, mapping.alias ?? '')
          }
        }
        // Channel-mapping changes go through the central registry so EtherCAT
        // addresses are packed alongside VPP/Modbus.
        getState().projectActions.recalculateIecAddresses()
      }
      return response
    },
  },
})

export { createProjectSlice }
