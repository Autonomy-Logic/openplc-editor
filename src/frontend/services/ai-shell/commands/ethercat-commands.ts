import { createDefaultSlaveConfig } from '../../../../backend/shared/ethercat/device-config-defaults'
import { enrichDeviceData } from '../../../../backend/shared/ethercat/enrich-device-data'
import { type EthercatConfig, EthercatConfigSchema } from '../../../../backend/shared/types/PLC/open-plc'
import { getShellEsiPort } from '../../../../middleware/shared/ports/esi-port-registry'
import type {
  ConfiguredEtherCATDevice,
  ConfiguredEtherCATModule,
  ESIDevice,
  ESIDeviceSummary,
  ESIModule,
  ESIRepositoryItemLight,
  EtherCATChannelMapping,
  PersistedChannelInfo,
  PersistedPdo,
  SDOConfigurationEntry,
} from '../../../../middleware/shared/ports/esi-types'
import type { PLCRemoteDevice } from '../../../../middleware/shared/ports/types'
import {
  buildModuleForSlot,
  checkStation,
  removeModuleAndCompact,
  resolveEsiModule,
  sanitizeAxisName,
  shiftModule,
  type SlotIncrements,
  validateEthercatProject,
} from '../../../../middleware/shared/utils/ethercat'
import type { OpenPLCStore } from '../../../store'
import { elementNameCollision } from '../../../store/slices/shared/name-collision'
import { newUuid } from '../../../utils/new-uuid'
import { getShortDeviceName } from '../../../utils/short-device-name'
import { generateUniqueSlaveName } from '../../../utils/unique-slave-name'
import type { ApplyResult } from '../apply-code-text'
import { addressPool, aliasProblem } from './address-pool'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, fromResponse, refuse, usage } from './command-kit'
import { ArgumentError, parseAssignments, parseBoolean, parseChoice, parseInteger } from './values'

const MASTER_KEYS = ['enabled', 'networkInterface', 'cycleTimeUs', 'watchdogTimeoutCycles', 'taskPriority'] as const
const DEFAULT_MASTER: NonNullable<EthercatConfig['masterConfig']> = {
  networkInterface: 'eth0',
  cycleTimeUs: 1000,
  watchdogTimeoutCycles: 3,
}
const CONFIG_GROUPS = ['startupChecks', 'addressing', 'timeouts', 'watchdog', 'distributedClocks', 'coeFlags'] as const

export const ETHERCAT_HELP = [
  'openplc remote-device create <bus> --protocol ethercat (creates the bus the commands below configure)',
  'openplc ethercat esi list [text] (devices and modules of the ESI repository, with the reference to add them by)',
  `openplc ethercat bus <bus> [key=value ...] (${MASTER_KEYS.join(', ')}; without keys, shows the bus)`,
  'openplc ethercat check (what a build would reject in the EtherCAT configuration, e.g. a coupler without modules)',
  'openplc ethercat slave list <bus>',
  'openplc ethercat slave show <bus> <slave[/module]> [--sdo]',
  'openplc ethercat slave add <bus> <esi item>:<device number> [--name <name>]',
  'openplc ethercat slave remove <bus> <slave>',
  'openplc ethercat slave rename <bus> <slave> <new name>',
  'openplc ethercat slave move <bus> <slave> <position>',
  'openplc ethercat slave set <bus> <slave> <group>.<key>=<value> ... (keys as slave show prints them, e.g. addressing.ethercatAddress=1001, cia402.enabled=false)',
  'openplc ethercat pdo assign|unassign <bus> <slave> <pdo index>',
  'openplc ethercat alias <bus> <slave[/module]> <channel id or name> <alias> (an empty alias clears it)',
  'openplc ethercat sdo set <bus> <slave[/module]> <index>:<subindex> <value>',
  'openplc ethercat module add <bus> <coupler> <esi item>:<module ident> [--slot <n>]',
  'openplc ethercat module remove <bus> <coupler> <module>',
  'openplc ethercat module move <bus> <coupler> <module> up|down',
]

const help = (): string => ETHERCAT_HELP.join('\n  ')

/** What an `openplc ethercat` command comes to: text for a question, a command for a change. */
export type EthercatOutcome = { text: string } | BuiltCommand

type Station = { rxPdos?: PersistedPdo[]; txPdos?: PersistedPdo[] }
type Channels = {
  channelMappings: EtherCATChannelMapping[]
  channelInfo?: PersistedChannelInfo[]
  sdoConfigurations?: SDOConfigurationEntry[]
}

const findBus = (store: OpenPLCStore, name: string): PLCRemoteDevice | undefined =>
  store.getState().project.data.remoteDevices?.find((device) => device.name === name && device.protocol === 'ethercat')

const slavesOf = (bus: PLCRemoteDevice): ConfiguredEtherCATDevice[] => bus.ethercatConfig?.devices ?? []

const noBus = (name: string): ApplyResult =>
  refuse(`no EtherCAT bus named '${name}'; create it with openplc remote-device create ${name} --protocol ethercat`)

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Stores the bus with `devices` (and `master` when given), refusing what the project schema rejects. */
function commit(
  store: OpenPLCStore,
  busName: string,
  devices: ConfiguredEtherCATDevice[],
  master?: EthercatConfig['masterConfig'],
): ApplyResult {
  const bus = findBus(store, busName)
  if (!bus) return noBus(busName)
  const next = { masterConfig: master ?? bus.ethercatConfig?.masterConfig ?? DEFAULT_MASTER, devices }
  const parsed = EthercatConfigSchema.safeParse(next)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return refuse(`${issue?.path.join('.') ?? 'configuration'}: ${issue?.message ?? 'not valid'}`)
  }
  return fromResponse(store.getState().projectActions.updateEthercatConfig(busName, next), `${busName} not changed`)
}

/** Applies `change` to one slave of the bus and stores the result. */
function changeSlave(
  store: OpenPLCStore,
  busName: string,
  slaveName: string,
  change: (slave: ConfiguredEtherCATDevice) => ConfiguredEtherCATDevice | ApplyResult,
): ApplyResult {
  const bus = findBus(store, busName)
  if (!bus) return noBus(busName)
  const slave = slavesOf(bus).find((candidate) => candidate.name === slaveName)
  if (!slave) return refuse(`no slave '${slaveName}' on ${busName}; see openplc ethercat slave list ${busName}`)
  const next = change(slave)
  if ('ok' in next) return next
  return commit(
    store,
    busName,
    slavesOf(bus).map((candidate) => (candidate.id === slave.id ? next : candidate)),
  )
}

/** `slave` or `slave/module`; a module name may itself hold a slash. */
function splitTarget(target: string): [string, string | undefined] {
  const at = target.indexOf('/')
  return at < 0 ? [target, undefined] : [target.slice(0, at), target.slice(at + 1)]
}

const isResult = <T extends object>(value: T | ApplyResult): value is ApplyResult => 'ok' in value

/** Applies `change` to the slave itself, or to one of its modules when `target` is `slave/module`. */
function changeChannels(
  store: OpenPLCStore,
  busName: string,
  target: string,
  change: (owner: Channels, ref: string) => Partial<Channels> | ApplyResult,
): ApplyResult {
  const [slaveName, moduleName] = splitTarget(target)
  return changeSlave(store, busName, slaveName, (slave) => {
    if (moduleName === undefined) {
      const next = change(slave, `${busName}:${slave.name}`)
      return isResult(next) ? next : { ...slave, ...next }
    }
    const module = slave.modules?.find((candidate) => candidate.name === moduleName)
    if (!module) return refuse(`no module '${moduleName}' on ${slaveName}`)
    const next = change(module, `${busName}:${slave.name}:${module.id}`)
    if (isResult(next)) return next
    return {
      ...slave,
      modules: (slave.modules ?? []).map(
        (candidate): ConfiguredEtherCATModule => (candidate.id === module.id ? { ...module, ...next } : candidate),
      ),
    }
  })
}

const text = (lines: string[]): EthercatOutcome => ({ text: `${lines.join('\n')}\n` })

function flatConfig(slave: ConfiguredEtherCATDevice): Array<[string, boolean | number]> {
  const rows: Array<[string, boolean | number]> = []
  for (const group of CONFIG_GROUPS) {
    for (const [key, value] of Object.entries(slave.config[group] ?? {})) {
      if (typeof value === 'boolean' || typeof value === 'number') rows.push([`${group}.${key}`, value])
    }
  }
  for (const [key, value] of Object.entries(slave.cia402 ?? {})) {
    if (typeof value === 'boolean' || typeof value === 'number') rows.push([`cia402.${key}`, value])
  }
  return rows
}

function pdoLines(station: Station): string[] {
  const line = (direction: string, pdo: PersistedPdo): string => {
    const marks = [
      pdo.assigned === false ? 'unassigned' : 'assigned',
      pdo.fixed ? 'fixed' : '',
      pdo.mandatory ? 'mandatory' : '',
    ]
    return `  ${direction}  ${pdo.index}  ${pdo.name}  ${marks.filter(Boolean).join(', ')}  ${pdo.entries.length} entries`
  }
  return [
    ...(station.rxPdos ?? []).map((pdo) => line('rx', pdo)),
    ...(station.txPdos ?? []).map((pdo) => line('tx', pdo)),
  ]
}

function channelLines(owner: Channels): string[] {
  const info = new Map((owner.channelInfo ?? []).map((channel) => [channel.channelId, channel]))
  return owner.channelMappings.map((mapping) => {
    const channel = info.get(mapping.channelId)
    return `  ${mapping.channelId}  ${channel?.name ?? ''}  ${channel?.direction ?? ''}  ${channel?.iecType ?? ''}  ${mapping.iecLocation}  ${mapping.alias ?? ''}`.trimEnd()
  })
}

const sdoLines = (owner: Channels): string[] =>
  (owner.sdoConfigurations ?? []).map(
    (entry) =>
      `  ${entry.index}:${entry.subIndex}  ${entry.objectName} / ${entry.name}  ${entry.dataType}  ${entry.value}`,
  )

function showBus(store: OpenPLCStore, busName: string): EthercatOutcome {
  const bus = findBus(store, busName)
  if (!bus) return text([`no EtherCAT bus named '${busName}'`])
  const master = bus.ethercatConfig?.masterConfig ?? DEFAULT_MASTER
  return text([
    `Bus ${busName}:`,
    ...MASTER_KEYS.filter((key) => master[key] !== undefined).map((key) => `  ${key} = ${String(master[key])}`),
    `  slaves: ${slavesOf(bus).length}`,
  ])
}

function listSlaves(store: OpenPLCStore, busName: string): EthercatOutcome {
  const bus = findBus(store, busName)
  if (!bus) return text([`no EtherCAT bus named '${busName}'`])
  const lines = ['Slaves (position, name, vendor, product, revision, type, channels):']
  const slaves = [...slavesOf(bus)].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  if (slaves.length === 0) lines.push('  none')
  for (const slave of slaves) {
    lines.push(
      `  ${slave.position ?? '-'}  ${slave.name}  ${slave.vendorId}  ${slave.productCode}  ${slave.revisionNo}  ${slave.slaveType ?? ''}  ${slave.channelMappings.length}`,
    )
    for (const module of slave.modules ?? []) {
      lines.push(
        `    slot ${module.slot}  ${slave.name}/${module.name}  ${module.ident}  ${module.channelMappings.length}`,
      )
    }
  }
  return text(lines)
}

function showSlave(store: OpenPLCStore, busName: string, target: string, withSdo: boolean): EthercatOutcome {
  const bus = findBus(store, busName)
  if (!bus) return text([`no EtherCAT bus named '${busName}'`])
  const [slaveName, moduleName] = splitTarget(target)
  const slave = slavesOf(bus).find((candidate) => candidate.name === slaveName)
  if (!slave) return text([`no slave '${slaveName}' on ${busName}`])
  const module =
    moduleName === undefined ? undefined : slave.modules?.find((candidate) => candidate.name === moduleName)
  if (moduleName !== undefined && !module) return text([`no module '${moduleName}' on ${slaveName}`])
  const owner = module ?? slave
  const lines = [`${module ? 'Module' : 'Slave'} ${target} on ${busName}:`]
  if (!module) {
    lines.push('Settings:', ...flatConfig(slave).map(([key, value]) => `  ${key} = ${String(value)}`))
    if (slave.isModularCoupler) lines.push(`Modular coupler with ${(slave.modules ?? []).length} modules`)
  }
  lines.push('PDOs (direction, index, name, state):', ...pdoLines(owner))
  lines.push('Channels (id, name, direction, type, address, alias):', ...channelLines(owner))
  const sdoCount = (owner.sdoConfigurations ?? []).length
  lines.push(
    withSdo
      ? 'Startup parameters (index:subindex, name, type, value):'
      : `Startup parameters: ${sdoCount} (--sdo lists them)`,
  )
  if (withSdo) lines.push(...sdoLines(owner))
  return text(lines)
}

async function repository(): Promise<ESIRepositoryItemLight[] | string> {
  const esi = getShellEsiPort()
  if (!esi) return 'the ESI repository is not available here'
  const loaded = await esi.loadRepositoryLight()
  return loaded.success ? loaded.items : `the ESI repository could not be read: ${loaded.error}`
}

async function listEsi(filter: string): Promise<EthercatOutcome> {
  const items = await repository()
  if (typeof items === 'string') return text([items])
  const wanted = filter.toLowerCase()
  const lines = ['Devices (reference, vendor, name, product, revision, inputs/outputs):']
  const moduleLines = ['Modules (reference, vendor, name):']
  for (const item of items) {
    item.devices.forEach((device, index) => {
      const line = `  ${item.id}:${index}  ${item.vendor.name}  ${device.type.name || device.name}  ${device.type.productCode}  ${device.type.revisionNo}  ${device.inputChannelCount}/${device.outputChannelCount}${device.isModularCoupler ? '  modular coupler' : ''}`
      if (line.toLowerCase().includes(wanted)) lines.push(line)
    })
    for (const module of item.modules ?? []) {
      const line = `  ${item.id}:${module.ident}  ${item.vendor.name}  ${module.name}`
      if (line.toLowerCase().includes(wanted)) moduleLines.push(line)
    }
  }
  if (lines.length === 1) lines.push('  none')
  return text(moduleLines.length > 1 ? [...lines, ...moduleLines] : lines)
}

function splitReference(reference: string): [string, string] {
  const at = reference.lastIndexOf(':')
  if (at <= 0) throw new ArgumentError(`'${reference}' is not a reference from openplc ethercat esi list`)
  return [reference.slice(0, at), reference.slice(at + 1)]
}

async function addSlave(busName: string, reference: string, name: string | undefined): Promise<EthercatOutcome> {
  const [itemId, indexText] = splitReference(reference)
  const deviceIndex = parseInteger('device number', indexText, 0, 100000)
  const items = await repository()
  if (typeof items === 'string') return usage(items)
  const item = items.find((candidate) => candidate.id === itemId)
  const summary: ESIDeviceSummary | undefined = item?.devices[deviceIndex]
  const esi = getShellEsiPort()
  if (!item || !summary || !esi) return usage(`no device '${reference}'; see openplc ethercat esi list`)
  const loaded = await esi.loadDeviceFull(itemId, deviceIndex)
  if (!loaded.success) return usage(`the device '${reference}' could not be loaded: ${loaded.error}`)
  const device: ESIDevice = loaded.device
  const id = newUuid()
  return built(`Add ${getShortDeviceName(summary)} to ${busName}`, (store) => {
    const bus = findBus(store, busName)
    if (!bus) return noBus(busName)
    const { coeFlags, ...enriched } = enrichDeviceData(device, new Set(addressPool(store).byAddress.keys()))
    const taken = (candidate: string): boolean =>
      elementNameCollision(store.getState(), candidate, 'ethercat-slave') !== null
    const base = enriched.cia402?.enabled
      ? sanitizeAxisName(name ?? getShortDeviceName(summary))
      : (name ?? getShortDeviceName(summary))
    if (name !== undefined && taken(base)) return refuse(`the name '${base}' is already in use`)
    const slaveName = name === undefined ? generateUniqueSlaveName(base, taken) : base
    const slaves = slavesOf(bus)
    const slave: ConfiguredEtherCATDevice = {
      id,
      position: slaves.length > 0 ? Math.max(...slaves.map((existing) => existing.position ?? 0)) + 1 : 1,
      name: slaveName,
      esiDeviceRef: { repositoryItemId: itemId, deviceIndex },
      vendorId: item.vendor.id,
      productCode: summary.type.productCode,
      revisionNo: summary.type.revisionNo,
      addedFrom: 'repository',
      config: { ...createDefaultSlaveConfig(), coeFlags },
      ...enriched,
    }
    const stored = commit(store, busName, [...slaves, slave])
    if (stored.ok) store.getState().fileActions.addFile({ name: slaveName, type: 'ethercat-device', filePath: busName })
    return stored
  })
}

async function addModule(
  busName: string,
  coupler: string,
  reference: string,
  slotText?: string,
): Promise<EthercatOutcome> {
  const [itemId, ident] = splitReference(reference)
  const slot = slotText === undefined ? undefined : parseInteger('slot', slotText, 1, 1024)
  const items = await repository()
  if (typeof items === 'string') return usage(items)
  const item = items.find((candidate) => candidate.id === itemId)
  const esi = getShellEsiPort()
  const esiModule: ESIModule | undefined = item && esi ? await resolveEsiModule(esi, item, ident) : undefined
  if (!esiModule) return usage(`no module '${reference}' with ESI details; see openplc ethercat esi list`)
  const id = newUuid()
  return built(`Add module ${esiModule.name} to ${coupler}`, (store) =>
    changeSlave(store, busName, coupler, (slave) => {
      const increments = incrementsOf(slave)
      if (!increments) return refuse(`${coupler} is not a modular coupler`)
      const modules = slave.modules ?? []
      const taken = new Set(modules.map((module) => module.slot))
      let free = 1
      while (taken.has(free)) free += 1
      const used = new Set(addressPool(store).byAddress.keys())
      const fresh = buildModuleForSlot({
        id,
        slot: slot ?? free,
        esiModule,
        increments,
        repositoryItemId: itemId,
        usedAddresses: used,
      })
      const named = {
        ...fresh,
        name: generateUniqueSlaveName(fresh.name, (candidate) => modules.some((module) => module.name === candidate)),
      }
      const station = [...modules, named]
      const problems = placementProblems(slave, station, id)
      return problems.length > 0 ? refuse(problems.join('; ')) : { ...slave, modules: station }
    }),
  )
}

const incrementsOf = (slave: ConfiguredEtherCATDevice): SlotIncrements | undefined =>
  slave.slotsSpec === undefined
    ? undefined
    : { slotIndexIncrement: slave.slotsSpec.slotIndexIncrement, slotPdoIncrement: slave.slotsSpec.slotPdoIncrement }

const placementProblems = (
  slave: ConfiguredEtherCATDevice,
  station: readonly ConfiguredEtherCATModule[],
  moduleId?: string,
): string[] =>
  checkStation(slave.slotsSpec, station)
    .filter((issue) => issue.kind === 'placement' && (moduleId === undefined || issue.module?.id === moduleId))
    .map((issue) => issue.text)

function moduleCommand(args: ParsedArgs): EthercatOutcome | Promise<EthercatOutcome> {
  const [sub, busName, coupler, target, direction] = args.positional
  if (!sub || !busName || !coupler || !target) return usage(help())
  if (sub === 'add') return addModule(busName, coupler, target, args.flags.slot)
  const withModule =
    (
      change: (
        slave: ConfiguredEtherCATDevice,
        module: ConfiguredEtherCATModule,
        increments: SlotIncrements,
      ) => ConfiguredEtherCATModule[] | ApplyResult,
    ) =>
    (store: OpenPLCStore): ApplyResult =>
      changeSlave(store, busName, coupler, (slave) => {
        const module = slave.modules?.find((candidate) => candidate.name === target)
        const increments = incrementsOf(slave)
        if (!module || !increments) return refuse(`no module '${target}' on ${coupler}`)
        const next = change(slave, module, increments)
        if (!Array.isArray(next)) return next
        return { ...slave, modules: next.length > 0 ? next : undefined }
      })
  if (sub === 'remove') {
    return built(
      `Remove module ${target} from ${coupler}`,
      withModule((slave, module, increments) => removeModuleAndCompact(slave.modules ?? [], module.id, increments)),
    )
  }
  if (sub === 'move' && direction) {
    const step = parseChoice('direction', direction, ['up', 'down'] as const) === 'up' ? -1 : 1
    return built(
      `Move module ${target} ${direction}`,
      withModule((slave, module, increments) => {
        const next = shiftModule(slave.modules ?? [], module.id, step, increments)
        const problems = placementProblems(slave, next)
        return problems.length > 0 ? refuse(problems.join('; ')) : next
      }),
    )
  }
  return usage(help())
}

function parseSetting(key: string, value: string, current: boolean | number): boolean | number {
  if (typeof current === 'boolean') return parseBoolean(key, value)
  const number = Number(value)
  if (value.trim() === '' || !Number.isFinite(number)) throw new ArgumentError(`${key} takes a number, not '${value}'`)
  if (!key.startsWith('cia402.') && (!Number.isInteger(number) || number < 0)) {
    throw new ArgumentError(`${key} takes a whole number of 0 or more, not '${value}'`)
  }
  return number
}

function setSlave(slave: ConfiguredEtherCATDevice, settings: string[]): ConfiguredEtherCATDevice | ApplyResult {
  const known = new Map(flatConfig(slave))
  let next = slave
  for (const setting of settings) {
    const at = setting.indexOf('=')
    const key = at < 0 ? setting : setting.slice(0, at)
    const current = known.get(key)
    if (at < 0 || current === undefined) {
      return refuse(`'${key}' is not a setting of ${slave.name}; settings: ${[...known.keys()].join(', ')}`)
    }
    const value = parseSetting(key, setting.slice(at + 1), current)
    const [group = '', field = ''] = key.split('.')
    if (group === 'cia402') {
      if (next.cia402) next = { ...next, cia402: { ...next.cia402, [field]: value } }
      continue
    }
    const name = CONFIG_GROUPS.find((candidate) => candidate === group)
    if (name) next = { ...next, config: { ...next.config, [name]: { ...next.config[name], [field]: value } } }
  }
  return next
}

function slaveCommand(store: OpenPLCStore, args: ParsedArgs): EthercatOutcome | Promise<EthercatOutcome> {
  const [sub, busName, slaveName, ...rest] = args.positional
  if (!sub || !busName) return usage(help())
  if (sub === 'list') return listSlaves(store, busName)
  if (!slaveName) return usage(help())
  if (sub === 'show') return showSlave(store, busName, slaveName, args.flags.sdo !== undefined)
  if (sub === 'add') return addSlave(busName, slaveName, args.flags.name)
  const findId = (target: OpenPLCStore): string | undefined => {
    const bus = findBus(target, busName)
    return bus ? slavesOf(bus).find((slave) => slave.name === slaveName)?.id : undefined
  }
  const missing = (): ApplyResult => refuse(`no slave '${slaveName}' on ${busName}`)
  if (sub === 'remove') {
    return built(`Remove slave ${slaveName} from ${busName}`, (target) => {
      const id = findId(target)
      return id ? fromResponse(target.getState().ethercatDeviceActions.delete(busName, id), 'not removed') : missing()
    })
  }
  const [value] = rest
  if (sub === 'rename' && value) {
    return built(`Rename slave ${slaveName} to ${value}`, (target) => {
      const id = findId(target)
      return id
        ? fromResponse(target.getState().ethercatDeviceActions.rename(busName, id, value), 'not renamed')
        : missing()
    })
  }
  if (sub === 'move' && value) {
    const position = parseInteger('position', value, 1, 65535)
    return built(`Move slave ${slaveName} to position ${position}`, (target) => {
      const bus = findBus(target, busName)
      if (!bus) return noBus(busName)
      const ordered = [...slavesOf(bus)].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      const moving = ordered.find((slave) => slave.name === slaveName)
      if (!moving) return missing()
      if (position > ordered.length) return refuse(`${busName} has ${ordered.length} slaves`)
      const others = ordered.filter((slave) => slave.id !== moving.id)
      others.splice(position - 1, 0, moving)
      return commit(
        target,
        busName,
        others.map((slave, index) => ({ ...slave, position: index + 1 })),
      )
    })
  }
  if (sub === 'set' && rest.length > 0) {
    return built(`Change ${rest.join(' ')} on slave ${slaveName}`, (target) =>
      changeSlave(target, busName, slaveName, (slave) => setSlave(slave, rest)),
    )
  }
  return usage(help())
}

function busCommand(store: OpenPLCStore, args: ParsedArgs): EthercatOutcome {
  const [busName, ...settings] = args.positional
  if (!busName) return usage(help())
  if (settings.length === 0) return showBus(store, busName)
  const assignments = parseAssignments(settings, MASTER_KEYS)
  const number = (key: (typeof MASTER_KEYS)[number], min: number, max: number): number | undefined => {
    const value = assignments.get(key)
    return value === undefined ? undefined : parseInteger(key, value, min, max)
  }
  const enabled = assignments.get('enabled')
  const networkInterface = assignments.get('networkInterface')
  if (networkInterface !== undefined && !/^[\w.:-]+$/.test(networkInterface)) {
    throw new ArgumentError(`'${networkInterface}' is not a network interface name`)
  }
  const update = {
    enabled: enabled === undefined ? undefined : parseBoolean('enabled', enabled),
    networkInterface,
    cycleTimeUs: number('cycleTimeUs', 100, 100000),
    watchdogTimeoutCycles: number('watchdogTimeoutCycles', 1, 100),
    taskPriority: number('taskPriority', 1, 31),
  }
  return built(`Change ${settings.join(' ')} on bus ${busName}`, (target) => {
    const bus = findBus(target, busName)
    if (!bus) return noBus(busName)
    const master = { ...(bus.ethercatConfig?.masterConfig ?? DEFAULT_MASTER) }
    if (update.enabled !== undefined) master.enabled = update.enabled
    if (update.networkInterface !== undefined) master.networkInterface = update.networkInterface
    if (update.cycleTimeUs !== undefined) master.cycleTimeUs = update.cycleTimeUs
    if (update.watchdogTimeoutCycles !== undefined) master.watchdogTimeoutCycles = update.watchdogTimeoutCycles
    if (update.taskPriority !== undefined) master.taskPriority = update.taskPriority
    return commit(target, busName, slavesOf(bus), master)
  })
}

function pdoCommand(args: ParsedArgs): EthercatOutcome {
  const [sub, busName, slaveName, index] = args.positional
  if ((sub !== 'assign' && sub !== 'unassign') || !busName || !slaveName || !index) return usage(help())
  const assigned = sub === 'assign'
  return built(`${assigned ? 'Assign' : 'Unassign'} PDO ${index} on ${slaveName}`, (store) =>
    changeSlave(store, busName, slaveName, (slave) => {
      const all = [...(slave.rxPdos ?? []), ...(slave.txPdos ?? [])]
      const pdo = all.find((candidate) => sameText(candidate.index, index))
      if (!pdo)
        return refuse(`no PDO '${index}' on ${slaveName}; see openplc ethercat slave show ${busName} ${slaveName}`)
      if (!assigned && pdo.mandatory) return refuse(`PDO ${pdo.index} is mandatory`)
      const flip = (list: PersistedPdo[] | undefined): PersistedPdo[] | undefined =>
        list?.map((candidate) => (sameText(candidate.index, index) ? { ...candidate, assigned } : candidate))
      return { ...slave, rxPdos: flip(slave.rxPdos), txPdos: flip(slave.txPdos) }
    }),
  )
}

function aliasCommand(args: ParsedArgs): EthercatOutcome {
  const [busName, target, channel, alias] = args.positional
  if (!busName || !target || !channel || alias === undefined) return usage(help())
  return built(
    alias === '' ? `Clear the alias of ${channel} on ${target}` : `Name ${channel} on ${target} '${alias}'`,
    (store) =>
      changeChannels(store, busName, target, (owner, ref) => {
        const byName = owner.channelInfo?.find((info) => info.name === channel)?.channelId
        const mapping = owner.channelMappings.find(
          (candidate) => candidate.channelId === channel || candidate.channelId === byName,
        )
        if (!mapping)
          return refuse(`no channel '${channel}' on ${target}; see openplc ethercat slave show ${busName} ${target}`)
        if (alias !== '') {
          const problem = aliasProblem(store, alias, { kind: 'ethercat', ref: `${ref}:${mapping.channelId}` })
          if (problem) return refuse(problem)
        }
        return {
          channelMappings: owner.channelMappings.map((candidate) =>
            candidate.channelId === mapping.channelId
              ? { ...candidate, alias: alias === '' ? undefined : alias }
              : candidate,
          ),
        }
      }),
  )
}

/** Reads a startup value the way the runtime does: decimal, 0x or #x hexadecimal, TRUE or FALSE. */
function isStartupValue(value: string): boolean {
  const trimmed = value.trim()
  if (/^(true|false)$/i.test(trimmed)) return true
  return trimmed !== '' && Number.isFinite(Number(trimmed.replace(/^#x/i, '0x')))
}

function sdoCommand(args: ParsedArgs): EthercatOutcome {
  const [sub, busName, target, address, value] = args.positional
  if (sub !== 'set' || !busName || !target || !address || value === undefined) return usage(help())
  const [index, subText] = splitReference(address)
  const subIndex = parseInteger('subindex', subText, 0, 255)
  if (!isStartupValue(value)) throw new ArgumentError(`'${value}' is not a number, a 0x value, TRUE or FALSE`)
  return built(`Set startup parameter ${address} of ${target} to ${value}`, (store) =>
    changeChannels(store, busName, target, (owner) => {
      const entries = owner.sdoConfigurations ?? []
      const entry = entries.find((candidate) => sameText(candidate.index, index) && candidate.subIndex === subIndex)
      if (!entry)
        return refuse(
          `no startup parameter '${address}' on ${target}; see openplc ethercat slave show ${busName} ${target} --sdo`,
        )
      return { sdoConfigurations: entries.map((candidate) => (candidate === entry ? { ...entry, value } : candidate)) }
    }),
  )
}

/** Answers or builds an `openplc ethercat` command; `store` is the project with the pending changes. */
export async function ethercatCommand(store: OpenPLCStore, verb: string, args: ParsedArgs): Promise<EthercatOutcome> {
  try {
    if (verb === 'esi') {
      return args.positional[0] === 'list' ? await listEsi(args.positional.slice(1).join(' ')) : usage(help())
    }
    if (verb === 'check') {
      const problems = validateEthercatProject(store.getState().project.data.remoteDevices)
      return text(problems.length > 0 ? problems : ['The EtherCAT configuration is consistent.'])
    }
    if (verb === 'bus') return busCommand(store, args)
    if (verb === 'slave') return await slaveCommand(store, args)
    if (verb === 'pdo') return pdoCommand(args)
    if (verb === 'alias') return aliasCommand(args)
    if (verb === 'sdo') return sdoCommand(args)
    if (verb === 'module') return await moduleCommand(args)
    return usage(help())
  } catch (error) {
    if (error instanceof ArgumentError) return usage(`${error.message}\n  ${help()}`)
    throw error
  }
}
