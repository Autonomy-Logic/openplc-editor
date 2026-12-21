import type { DevicePin, IoMappingEntry, PinPullMode, PinType } from '../../../../middleware/shared/ports/types'
import {
  buildAddressPool,
  buildAliasRegistry,
  describeAliasRejection,
  validateAliasEdit,
} from '../../../../middleware/shared/utils/iec-address'
import { vppMemoryKey } from '../../../../middleware/shared/utils/iec-address/registry/migrate'
import { resolvePinPullRule } from '../../../../middleware/shared/utils/pin-pull'
import {
  resolveAddressProducerCapabilities,
  resolveTargetCapabilities,
} from '../../../../middleware/shared/utils/target-capabilities'
import type { OpenPLCStore } from '../../../store'
import type { ApplyResult } from '../apply-code-text'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, fromResponse, refuse, usage } from './command-kit'
import { ArgumentError, parseAssignments, parseChoice } from './values'

const PIN_TYPES: readonly PinType[] = ['digitalInput', 'digitalOutput', 'analogInput', 'analogOutput']
const PULLS: readonly PinPullMode[] = ['none', 'up', 'down']
const PIN_KEYS = ['pin', 'type', 'alias', 'pull'] as const

export const PIN_HELP = [
  'openplc pin list',
  `openplc pin add <pin> --type ${PIN_TYPES.join('|')} [--alias <name>] [--pull ${PULLS.join('|')}]`,
  `openplc pin set <pin> key=value ... (${PIN_KEYS.join(', ')}; alias= clears the alias)`,
  'openplc pin remove <pin>',
]

export const IO_HELP = ['openplc io list', 'openplc io alias <slot> <channel> <alias> (an empty alias clears it)']

type AliasSource = Parameters<typeof validateAliasEdit>[2]

const isIoEntry = (value: unknown): value is IoMappingEntry =>
  typeof value === 'object' &&
  value !== null &&
  'slot' in value &&
  typeof value.slot === 'number' &&
  'channelName' in value &&
  typeof value.channelName === 'string' &&
  'iecAddress' in value &&
  typeof value.iecAddress === 'string'

/** The module-system channels of the current board, or none when the board has no I/O table. */
export function ioEntries(store: OpenPLCStore): IoMappingEntry[] {
  const mapping = store.getState().deviceDefinitions.configuration.vendorScreenData?.['io-mapping']
  if (typeof mapping !== 'object' || mapping === null || !('entries' in mapping)) return []
  return Array.isArray(mapping.entries) ? mapping.entries.filter(isIoEntry) : []
}

const boardName = (store: OpenPLCStore): string => store.getState().deviceDefinitions.configuration.deviceBoard
const boardInfo = (store: OpenPLCStore) => store.getState().deviceAvailableOptions.availableBoards.get(boardName(store))
const pinsOf = (store: OpenPLCStore): DevicePin[] =>
  store.getState().deviceDefinitions.pinMapping.pinsByBoard[boardName(store)] ?? []

/** Every I/O address and alias the project claims, across the producers the board has. */
export function addressPool(store: OpenPLCStore) {
  return buildAddressPool(
    {
      pinMapping: { pins: pinsOf(store) },
      vendorIoMapping: { entries: ioEntries(store) },
      remoteDevices: store.getState().project.data.remoteDevices,
    },
    resolveAddressProducerCapabilities(boardInfo(store)),
  )
}

/** Why `alias` cannot name the channel `source`, by the rule every I/O screen of the editor applies. */
export function aliasProblem(store: OpenPLCStore, alias: string, source: AliasSource): string | undefined {
  const validation = validateAliasEdit(buildAliasRegistry(addressPool(store)), alias, source)
  return validation.ok ? undefined : describeAliasRejection(validation, alias).description
}

const hasPinTable = (store: OpenPLCStore): boolean => resolveTargetCapabilities(boardInfo(store)).pinMapping

const noPinTable = (store: OpenPLCStore): ApplyResult =>
  refuse(
    `the board '${boardName(store)}' has no pin table${ioEntries(store).length > 0 ? '; its I/O is listed by openplc io list' : ''}`,
  )

function boardPins(store: OpenPLCStore): Record<PinType, string[]> {
  const pins = boardInfo(store)?.pins
  return {
    digitalInput: pins?.defaultDin ?? [],
    digitalOutput: pins?.defaultDout ?? [],
    analogInput: pins?.defaultAin ?? [],
    analogOutput: pins?.defaultAout ?? [],
  }
}

/** The pull modes the board allows on `pin`, or none when the board has no pull setting. */
function pullOptions(store: OpenPLCStore, pin: string): PinPullMode[] {
  const spec = boardInfo(store)?.pins?.pull
  if (!spec) return []
  const rule = resolvePinPullRule(spec, pin)
  return rule.kind === 'fixed' ? [rule.value] : rule.options
}

export function describePins(store: OpenPLCStore, verb: string): string | undefined {
  if (verb !== 'list') return undefined
  if (!hasPinTable(store)) {
    const reason = noPinTable(store)
    return `${reason.ok ? '' : reason.reason}\n`
  }
  const pins = pinsOf(store)
  const used = new Set(pins.map((pin) => pin.pin))
  const lines = [`Board: ${boardName(store)}`, 'Mapped pins (pin, type, address, alias, pull):']
  if (pins.length === 0) lines.push('  none')
  for (const pin of pins) {
    lines.push(`  ${pin.pin}  ${pin.pinType}  ${pin.address}  ${pin.alias || '-'}  ${pin.pull ?? '-'}`)
  }
  lines.push('Pins of the board not mapped yet:')
  for (const [type, names] of Object.entries(boardPins(store))) {
    lines.push(`  ${type}: ${names.filter((name) => !used.has(name)).join(', ') || 'none'}`)
  }
  lines.push(
    'A pin address is set by its place among the pins of its type. A variable uses a pin with AT <alias> or AT <address>.',
    '',
  )
  return lines.join('\n')
}

export function describeIo(store: OpenPLCStore, verb: string): string | undefined {
  if (verb !== 'list') return undefined
  const entries = ioEntries(store)
  if (entries.length === 0) return `The board '${boardName(store)}' has no I/O table.\n`
  const lines = [`Board: ${boardName(store)}`, 'Channels (slot, module, channel, type, address, alias):']
  for (const entry of entries) {
    lines.push(
      `  ${entry.slot}  ${entry.moduleName}  ${entry.channelName}  ${entry.dataType}  ${entry.iecAddress}  ${entry.alias || '-'}`,
    )
  }
  lines.push('A variable uses a channel with AT <alias> or AT <address>.', '')
  return lines.join('\n')
}

/** Runs `task` on the pin table with `pin` selected, and puts the user's row selection back afterwards. */
function withPin(store: OpenPLCStore, pin: string, task: () => ApplyResult): ApplyResult {
  const index = pinsOf(store).findIndex((entry) => entry.pin === pin)
  if (index < 0) return refuse(`no pin '${pin}' is mapped; see openplc pin list`)
  const actions = store.getState().deviceActions
  const selected = store.getState().deviceDefinitions.pinMapping.currentSelectedPinTableRow
  actions.selectPinTableRow(index)
  try {
    return task()
  } finally {
    actions.selectPinTableRow(Math.min(selected, pinsOf(store).length - 1))
  }
}

const selectedPin = (store: OpenPLCStore): DevicePin | undefined =>
  pinsOf(store)[store.getState().deviceDefinitions.pinMapping.currentSelectedPinTableRow]

function setAlias(store: OpenPLCStore, alias: string): ApplyResult {
  const pin = selectedPin(store)
  if (!pin) return refuse('the pin is gone')
  const old = pin.alias ?? ''
  if (alias === old) return { ok: true }
  const state = store.getState()
  if (alias === '') {
    const board = boardName(store)
    const row = state.deviceDefinitions.pinMapping.currentSelectedPinTableRow
    const pins = pinsOf(store).map((entry) => (entry === pin ? { ...entry, alias: '' } : entry))
    state.deviceActions.setDeviceDefinitions({
      pinMapping: { ...state.deviceDefinitions.pinMapping.pinsByBoard, [board]: pins },
    })
    store.getState().deviceActions.selectPinTableRow(row)
    return { ok: true }
  }
  const problem = aliasProblem(store, alias, { kind: 'pin-mapping', ref: pin.address })
  if (problem) return refuse(problem)
  if (old) state.projectActions.renameAlias(old, alias)
  return fromResponse(store.getState().deviceActions.updatePin({ alias }), `alias '${alias}' was refused`)
}

function setPull(store: OpenPLCStore, pull: PinPullMode): ApplyResult {
  const pin = selectedPin(store)
  if (!pin) return refuse('the pin is gone')
  if (pin.pinType !== 'digitalInput') return refuse('pull applies to digital inputs only')
  const options = pullOptions(store, pin.pin)
  if (options.length === 0) return refuse(`the board '${boardName(store)}' has no pull setting`)
  if (!options.includes(pull)) return refuse(`pin ${pin.pin} allows pull ${options.join('|')}`)
  return fromResponse(store.getState().deviceActions.updatePin({ pull }), 'pull was refused')
}

type PinFields = { pin?: string; type?: PinType; alias?: string; pull?: PinPullMode }

/** Applies `fields` to the selected pin, one at a time and in the order the pin table would. */
function setFields(store: OpenPLCStore, fields: PinFields): ApplyResult {
  const actions = store.getState().deviceActions
  if (fields.pin !== undefined && fields.pin !== selectedPin(store)?.pin) {
    const renamed = fromResponse(actions.updatePin({ pin: fields.pin }), `pin name '${fields.pin}' was refused`)
    if (!renamed.ok) return renamed
  }
  if (fields.type !== undefined) {
    const typed = fromResponse(actions.updatePin({ pinType: fields.type }), 'the type was refused')
    if (!typed.ok) return typed
  }
  if (fields.alias !== undefined) {
    const aliased = setAlias(store, fields.alias)
    if (!aliased.ok) return aliased
  }
  return fields.pull === undefined ? { ok: true } : setPull(store, fields.pull)
}

function fieldsFrom(assignments: Map<string, string>): PinFields {
  const fields: PinFields = {}
  for (const [key, value] of assignments) {
    if (key === 'pin') fields.pin = value
    else if (key === 'type') fields.type = parseChoice(key, value, PIN_TYPES)
    else if (key === 'alias') fields.alias = value
    else if (key === 'pull') fields.pull = parseChoice(key, value, PULLS)
  }
  return fields
}

const help = (): string => PIN_HELP.join('\n  ')

export function buildPinCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [pin, ...rest] = args.positional
  if (!pin) return usage(help())
  if (verb === 'add') {
    if (rest.length > 0 || args.flags.type === undefined) return usage(help())
    const fields: PinFields = {
      type: parseChoice('type', args.flags.type, PIN_TYPES),
      ...(args.flags.alias === undefined ? {} : { alias: args.flags.alias }),
      ...(args.flags.pull === undefined ? {} : { pull: parseChoice('pull', args.flags.pull, PULLS) }),
    }
    return built(`Map pin ${pin} as ${fields.type}`, (store) => {
      if (!hasPinTable(store)) return noPinTable(store)
      if (pinsOf(store).some((entry) => entry.pin === pin)) return refuse(`pin '${pin}' is already mapped`)
      const actions = store.getState().deviceActions
      const before = store.getState().deviceDefinitions
      const selected = before.pinMapping.currentSelectedPinTableRow
      actions.selectPinTableRow(-1)
      actions.createNewPin()
      const result = setFields(store, { ...fields, pin })
      if (!result.ok) {
        const index = pinsOf(store).findIndex((entry) => entry.pin === pin || entry.pin === '')
        if (index >= 0) {
          store.getState().deviceActions.selectPinTableRow(index)
          store.getState().deviceActions.removePin()
        }
      }
      store.getState().deviceActions.selectPinTableRow(Math.min(selected, pinsOf(store).length - 1))
      return result
    })
  }
  if (verb === 'set') {
    if (rest.length === 0) return usage(help())
    const fields = fieldsFrom(parseAssignments(rest, PIN_KEYS))
    if (fields.pin === '') throw new ArgumentError('pin needs a name')
    return built(`Change pin ${pin}`, (store) =>
      hasPinTable(store) ? withPin(store, pin, () => setFields(store, fields)) : noPinTable(store),
    )
  }
  if (verb === 'remove') {
    if (rest.length > 0) return usage(help())
    return built(`Remove pin ${pin}`, (store) =>
      hasPinTable(store)
        ? withPin(store, pin, () => {
            store.getState().deviceActions.removePin()
            return { ok: true }
          })
        : noPinTable(store),
    )
  }
  return usage(help())
}

export function buildIoCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [slotText, channel, alias] = args.positional
  if (verb !== 'alias' || !slotText || !channel || alias === undefined || args.positional.length !== 3) {
    return usage(IO_HELP.join('\n  '))
  }
  const slot = Number(slotText)
  if (!Number.isInteger(slot)) throw new ArgumentError('slot must be a whole number')
  return built(`Name channel ${channel} of slot ${slot} '${alias}'`, (store) => {
    const entries = ioEntries(store)
    const entry = entries.find((e) => e.slot === slot && e.channelName === channel)
    if (!entry) return refuse(`no channel '${channel}' in slot ${slot}; see openplc io list`)
    if (entry.alias === alias) return { ok: true }
    const problem = aliasProblem(store, alias, { kind: 'vpp-io', ref: `slot-${slot}:${channel}` })
    if (problem) return refuse(problem)
    const state = store.getState()
    if (entry.alias && alias) state.projectActions.renameAlias(entry.alias, alias)
    const mapping = state.deviceDefinitions.configuration.vendorScreenData?.['io-mapping']
    state.deviceActions.setVendorScreenData('io-mapping', {
      ...(typeof mapping === 'object' && mapping !== null ? mapping : {}),
      entries: entries.map((e) => (e === entry ? { ...e, alias } : e)),
    })
    store.getState().projectActions.rememberChannelAlias(vppMemoryKey(entry.moduleId ?? '', slot, channel), alias)
    return { ok: true }
  })
}
