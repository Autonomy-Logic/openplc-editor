import type { BoardInfo, PersistentStorageSettings } from '../../../../middleware/shared/ports/types'
import {
  canHostModbusMaster,
  devicesBaremetalCannotRun,
  isModbusRemoteDevice,
  resolveModbusMasterProfile,
} from '../../../../middleware/shared/utils/modbus-master-profile'
import { resolveTargetCapabilities } from '../../../../middleware/shared/utils/target-capabilities'
import type { OpenPLCStore } from '../../../store'
import {
  getSectionPersistenceKey,
  getSectionVppExtensionScreenId,
  isVppExtensionsSection,
  type PersistableSection,
} from '../../../utils/vpp/persistence-keys'
import type { ApplyResult } from '../apply-code-text'
import type { ParsedArgs } from './args'
import { type BuiltCommand, describedCommand, refuse, usage } from './command-kit'
import {
  ArgumentError,
  hideSecret,
  parseAssignments,
  parseBoolean,
  parseChoice,
  parseInteger,
  parseNumber,
  SECRET_PLACEHOLDER,
} from './values'

const STORAGE_KEYS = ['enabled', 'path', 'flushSeconds'] as const
const FORM_FIELD_TYPES = new Set(['boolean', 'number', 'select', 'password', 'ip-address', 'mac-address', 'text'])
const IP = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const MAC = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/

export const DEVICE_HELP = [
  'openplc device show',
  'openplc device boards',
  'openplc device board <board> [--force]',
  `openplc device storage set key=value ... (${STORAGE_KEYS.join(', ')})`,
  'openplc device screens',
  `openplc device screen set <screen> <section> field=value ... (a password field set to '${SECRET_PLACEHOLDER}' keeps the stored one)`,
]

type Field = {
  id: string
  type: string
  persistAs?: string
  min?: number
  max?: number
  options: string[]
  validation?: string
  maxLength?: number
}

type Section = PersistableSection & { id: string; layout: string; title?: string; fields: Field[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const number = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)

function readField(value: unknown): Field | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id)
  const type = text(value.type)
  if (!id || !type || !FORM_FIELD_TYPES.has(type)) return undefined
  const options = Array.isArray(value.options)
    ? value.options.flatMap((option) => {
        if (typeof option === 'string') return [option]
        const optionValue = isRecord(option) ? text(option.value) : undefined
        return optionValue === undefined ? [] : [optionValue]
      })
    : []
  return {
    id,
    type,
    persistAs: text(value.persistAs),
    min: number(value.min),
    max: number(value.max),
    options,
    validation: text(value.validation),
    maxLength: number(value.maxLength),
  }
}

/** The sections of a board's vendor screens, read defensively: package content is untrusted. */
function vendorScreensOf(board: BoardInfo | undefined): Map<string, Section[]> {
  const screens = new Map<string, Section[]>()
  for (const [name, screen] of Object.entries(board?.vpp?.screens ?? {})) {
    if (!isRecord(screen) || !Array.isArray(screen.sections)) continue
    const sections: Section[] = []
    for (const raw of screen.sections) {
      if (!isRecord(raw)) continue
      const id = text(raw.id)
      const layout = text(raw.layout)
      if (!id || !layout) continue
      const fields = Array.isArray(raw.fields) ? raw.fields.flatMap((f) => readField(f) ?? []) : []
      sections.push({
        id,
        layout,
        title: text(raw.title),
        fields,
        persistence: text(raw.persistence),
        storageId: text(raw.storageId),
        source: raw.source,
      })
    }
    screens.set(name, sections)
  }
  return screens
}

/** The sections of the current board's vendor screens. */
function vendorScreens(store: OpenPLCStore): Map<string, Section[]> {
  const state = store.getState()
  return vendorScreensOf(
    state.deviceAvailableOptions.availableBoards.get(state.deviceDefinitions.configuration.deviceBoard),
  )
}

function sectionValues(store: OpenPLCStore, section: Section): Record<string, unknown> {
  const state = store.getState()
  if (isVppExtensionsSection(section)) {
    const board = state.deviceDefinitions.configuration.deviceBoard
    const packageId = state.deviceAvailableOptions.availableBoards.get(board)?.vpp?.packageId
    const screenId = getSectionVppExtensionScreenId(section)
    const bucket = packageId && screenId ? state.project.data.vppExtensions?.[packageId]?.[screenId] : undefined
    return isRecord(bucket) ? bucket : {}
  }
  const key = getSectionPersistenceKey(section)
  const bucket = key ? state.deviceDefinitions.configuration.vendorScreenData?.[key] : undefined
  return isRecord(bucket) ? bucket : {}
}

function writeSection(store: OpenPLCStore, section: Section, patch: Record<string, unknown>): ApplyResult {
  const state = store.getState()
  const next = { ...sectionValues(store, section), ...patch }
  if (isVppExtensionsSection(section)) {
    const board = state.deviceDefinitions.configuration.deviceBoard
    const packageId = state.deviceAvailableOptions.availableBoards.get(board)?.vpp?.packageId
    const screenId = getSectionVppExtensionScreenId(section)
    if (!packageId || !screenId) return refuse(`section ${section.id} has no storage for this board`)
    state.projectActions.setVppExtension(packageId, screenId, next)
    return { ok: true }
  }
  const key = getSectionPersistenceKey(section)
  if (!key) return refuse(`section ${section.id} does not store values`)
  state.deviceActions.setVendorScreenData(key, next)
  return { ok: true }
}

function fieldValue(field: Field, value: string): string | number | boolean {
  if (field.type === 'boolean') return parseBoolean(field.id, value)
  if (field.type === 'number') return parseNumber(field.id, value, field.min, field.max)
  if (field.type === 'select') return parseChoice(field.id, value, field.options)
  if (field.type === 'ip-address' && !IP.test(value)) throw new ArgumentError(`${field.id} must be an IPv4 address`)
  if (field.type === 'mac-address' && !MAC.test(value)) throw new ArgumentError(`${field.id} must be a MAC address`)
  if (field.maxLength !== undefined && value.length > field.maxLength) {
    throw new ArgumentError(`${field.id} is longer than ${field.maxLength} characters`)
  }
  if (field.validation) {
    let pattern: RegExp | undefined
    try {
      pattern = new RegExp(field.validation)
    } catch {
      pattern = undefined
    }
    if (pattern && !pattern.test(value)) throw new ArgumentError(`${field.id} does not match ${field.validation}`)
  }
  return value
}

const fieldStorageKey = (field: Field): string => (field.persistAs ? field.persistAs : field.id)

/** The keys a board's vendor screens store their password fields under, in any section. */
export function passwordFieldKeys(board: BoardInfo | undefined): Set<string> {
  const keys = new Set<string>()
  for (const sections of vendorScreensOf(board).values()) {
    for (const field of sections.flatMap((section) => section.fields)) {
      if (field.type === 'password') keys.add(fieldStorageKey(field))
    }
  }
  return keys
}

/** The values of `section` with each stored password replaced by {@link SECRET_PLACEHOLDER}. */
function shownSectionValues(store: OpenPLCStore, section: Section): Record<string, unknown> {
  const values = { ...sectionValues(store, section) }
  for (const field of section.fields) {
    const key = fieldStorageKey(field)
    if (field.type === 'password' && key in values) values[key] = hideSecret(values[key])
  }
  return values
}

function setScreen(store: OpenPLCStore, screenName: string, sectionId: string, settings: string[]): ApplyResult {
  const section = vendorScreens(store)
    .get(screenName)
    ?.find((candidate) => candidate.id === sectionId)
  if (!section) return refuse(`screen ${screenName} has no section ${sectionId}; see 'openplc device screens'`)
  if (section.layout !== 'form') {
    return refuse(`section ${sectionId} is a ${section.layout} layout; only form sections can be set from the shell`)
  }
  const assignments = parseAssignments(
    settings,
    section.fields.map((field) => field.id),
  )
  const patch: Record<string, unknown> = {}
  for (const [id, value] of assignments) {
    const field = section.fields.find((candidate) => candidate.id === id)
    if (!field || (field.type === 'password' && value === SECRET_PLACEHOLDER)) continue
    patch[fieldStorageKey(field)] = fieldValue(field, value)
  }
  return writeSection(store, section, patch)
}

function boardWarnings(store: OpenPLCStore, board: string): string[] {
  const state = store.getState()
  const info = state.deviceAvailableOptions.availableBoards.get(board)
  const caps = resolveTargetCapabilities(info)
  const data = state.project.data
  const warnings: string[] = []
  const pythonBlocks = data.pous.some((p) => p.pouType === 'function-block' && p.body.language === 'python')
  const cppBlocks = data.pous.some((p) => p.pouType === 'function-block' && p.body.language === 'cpp')
  const runtimeV3 = board === 'OpenPLC Runtime v3'
  if ((!caps.pythonFunctionBlocks || runtimeV3) && pythonBlocks)
    warnings.push('Python function blocks are not supported')
  if (runtimeV3 && cppBlocks) warnings.push('C/C++ function blocks are not supported')
  const hostsServers = caps.modbusTcpServer || caps.opcuaServer || caps.s7Server
  if ((data.servers ?? []).length > 0 && !hostsServers) warnings.push('the servers will not run')
  const profile = resolveModbusMasterProfile(info, caps)
  const refused = devicesBaremetalCannotRun(data.remoteDevices ?? [], profile, { serialPorts: info?.serialPorts })
  if (refused.length > 0) warnings.push(`remote devices it cannot run: ${refused.join(', ')}`)
  const losingRemote = (data.remoteDevices ?? []).some(
    (device) =>
      !refused.includes(device.name) && (isModbusRemoteDevice(device) ? !canHostModbusMaster(profile) : !caps.ethercat),
  )
  if (losingRemote) warnings.push('some remote IO will not run')
  return warnings
}

const configuration = (store: OpenPLCStore) => store.getState().deviceDefinitions.configuration

/** Builds a device change command, or undefined when the verb is not a change. */
export function buildDeviceCommand(verb: string, args: ParsedArgs): BuiltCommand | undefined {
  if (verb === 'board') {
    const [board] = args.positional
    if (!board) return usage(DEVICE_HELP.join('\n  '))
    return describedCommand(
      'Device',
      (store) => configuration(store).deviceBoard,
      (store) => {
        const state = store.getState()
        if (!state.deviceAvailableOptions.availableBoards.has(board)) {
          return refuse(`board ${board} is not available; see 'openplc device boards'`)
        }
        if (state.runtimeConnection.connectionStatus === 'connected') {
          return refuse('a device is connected; the user must switch boards from the device screen')
        }
        const warnings = boardWarnings(store, board)
        if (warnings.length > 0 && args.flags.force !== 'true') {
          return refuse(`switching to ${board}: ${warnings.join('; ')}. Repeat with --force to switch anyway`)
        }
        state.deviceActions.setDeviceBoard(board)
        return { ok: true }
      },
    )
  }
  if (verb === 'storage') {
    const [action, ...settings] = args.positional
    if (action !== 'set') return usage(DEVICE_HELP.join('\n  '))
    const patch: Partial<PersistentStorageSettings> = {}
    for (const [key, value] of parseAssignments(settings, STORAGE_KEYS)) {
      if (key === 'enabled') patch.enabled = parseBoolean(key, value)
      else if (key === 'path') patch.path = value
      else if (key === 'flushSeconds') patch.flushSeconds = parseInteger(key, value, 1)
    }
    return describedCommand(
      'Persistent storage',
      (store) => configuration(store).persistentStorage,
      (store) => {
        store.getState().deviceActions.setPersistentStorage(patch)
        return { ok: true }
      },
    )
  }
  if (verb === 'screen') {
    const [action, screen, section, ...settings] = args.positional
    if (action !== 'set' || !screen || !section) return usage(DEVICE_HELP.join('\n  '))
    return describedCommand(
      `Device screen ${screen} / ${section}`,
      (store) => {
        const found = vendorScreens(store)
          .get(screen)
          ?.find((s) => s.id === section)
        return found ? shownSectionValues(store, found) : undefined
      },
      (store) => setScreen(store, screen, section, settings),
    )
  }
  return undefined
}

/** Answers the read-only device questions; undefined when the verb changes something. */
export function describeDevice(store: OpenPLCStore, verb: string): string | undefined {
  const state = store.getState()
  if (verb === 'show') {
    return `${JSON.stringify(
      {
        board: state.deviceDefinitions.configuration.deviceBoard,
        persistentStorage: state.deviceDefinitions.configuration.persistentStorage,
      },
      null,
      2,
    )}\n`
  }
  if (verb === 'boards') return `${[...state.deviceAvailableOptions.availableBoards.keys()].join('\n')}\n`
  if (verb === 'screens') {
    const lines: string[] = []
    for (const [name, sections] of vendorScreens(store)) {
      lines.push(`screen ${name}`)
      for (const section of sections) {
        lines.push(`  section ${section.id} (${section.layout})${section.title ? ` ${section.title}` : ''}`)
        const values = sectionValues(store, section)
        for (const field of section.fields) {
          const range = field.options.length > 0 ? ` [${field.options.join('|')}]` : ''
          const current = values[fieldStorageKey(field)]
          const shown = field.type === 'password' ? SECRET_PLACEHOLDER : JSON.stringify(current ?? null)
          lines.push(`    ${field.id}: ${field.type}${range} = ${shown}`)
        }
      }
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : 'The current board has no vendor screens.\n'
  }
  return undefined
}
