import type {
  ModbusIOGroup,
  OpcUaAuthMethod,
  OpcUaSecurityProfile,
  OpcUaServerSettings,
  OpcUaUser,
  PLCInstance,
  PLCRemoteDevice,
  PLCServer,
  PLCTask,
  S7CommServerSettings,
} from '../../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../../store'
import type { ProjectActions } from '../../../store/slices/project/types'
import { newUuid } from '../../../utils/new-uuid'
import type { ParsedArgs } from './args'
import {
  buildWith,
  built,
  type BuiltCommand,
  describedCommand,
  fromResponse,
  identifierProblem,
  refuse,
  sameName,
  usage,
} from './command-kit'
import {
  ArgumentError,
  parseAssignments,
  parseBoolean,
  parseChoice,
  parseInteger,
  parsePort,
  requireFlag,
  SECRET_PLACEHOLDER,
} from './values'

const SERVER_PROTOCOLS = ['modbus-tcp', 's7comm', 'opcua'] as const
// EtherNet/IP and PROFINET have no configuration in the editor yet, so the shell does not create them either.
const REMOTE_PROTOCOLS = ['modbus-tcp', 'ethercat'] as const
const PARITIES = ['N', 'E', 'O'] as const
const FUNCTION_CODES = ['1', '2', '3', '4', '5', '6', '15', '16'] as const
const ERROR_HANDLING = ['keep-last-value', 'set-to-zero'] as const
const POLICIES = ['None', 'Basic128Rsa15', 'Basic256', 'Basic256Sha256'] as const
const MODES = ['None', 'Sign', 'SignAndEncrypt'] as const
const AUTH_METHODS = ['Anonymous', 'Username', 'Certificate'] as const
const ROLES = ['viewer', 'operator', 'engineer'] as const
const TRIGGERS = ['Cyclic', 'Interrupt'] as const
const TRANSPORTS = ['tcp', 'rtu'] as const

const MODBUS_SERVER_KEYS = [
  'enabled',
  'transports',
  'networkInterface',
  'port',
  'slaveId',
  'serialPort',
  'baudRate',
  'parity',
  'stopBits',
  'dataBits',
] as const
const S7_KEYS = [
  'enabled',
  'bindAddress',
  'port',
  'maxClients',
  'workIntervalMs',
  'sendTimeoutMs',
  'recvTimeoutMs',
  'pingTimeoutMs',
  'pduSize',
] as const
const OPCUA_KEYS = [
  'enabled',
  'name',
  'applicationUri',
  'productUri',
  'bindAddress',
  'port',
  'endpointPath',
  'cycleTimeMs',
] as const
const REMOTE_KEYS = [
  'transport',
  'host',
  'port',
  'reconnect',
  'serialPort',
  'baudRate',
  'parity',
  'stopBits',
  'dataBits',
  'timeout',
  'slaveId',
] as const
const IO_GROUP_KEYS = ['name', 'functionCode', 'cycleTime', 'offset', 'length', 'errorHandling'] as const
const PROFILE_KEYS = ['name', 'enabled', 'policy', 'mode', 'auth', 'anonymousRole'] as const
const USER_KEYS = ['password', 'role'] as const
const TASK_KEYS = ['name', 'triggering', 'interval', 'priority'] as const
const INSTANCE_KEYS = ['name', 'task', 'program'] as const

type ModbusServerUpdate = Parameters<ProjectActions['updateServerConfig']>[1]
type RemoteUpdate = Parameters<ProjectActions['updateRemoteDeviceConfig']>[1]

const project = (store: OpenPLCStore) => store.getState().project.data
const actions = (store: OpenPLCStore) => store.getState().projectActions
const findServer = (store: OpenPLCStore, name: string): PLCServer | undefined =>
  project(store).servers?.find((server) => server.name === name)
const findRemote = (store: OpenPLCStore, name: string): PLCRemoteDevice | undefined =>
  project(store).remoteDevices?.find((device) => device.name === name)

const IEC_INTERVAL = /^T#\d+(\.\d+)?(ms|s|m|h|us|ns)$/i

function parseAuthMethods(value: string): OpcUaAuthMethod[] {
  const methods = value.split(',').map((method) => parseChoice('auth', method.trim(), AUTH_METHODS))
  if (methods.length === 0) throw new ArgumentError('auth needs at least one method')
  return methods
}

// ---------------------------------------------------------------- servers

function modbusUpdate(assignments: Map<string, string>): ModbusServerUpdate {
  const update: ModbusServerUpdate = {}
  for (const [key, value] of assignments) {
    if (key === 'enabled') update.enabled = parseBoolean(key, value)
    else if (key === 'transports') update.transports = value.split(',').map((t) => parseChoice(key, t, TRANSPORTS))
    else if (key === 'networkInterface') update.networkInterface = value
    else if (key === 'port') update.port = parsePort(key, value)
    else if (key === 'slaveId') update.slaveId = parseInteger(key, value, 0, 247)
    else if (key === 'serialPort') update.serialPort = value
    else if (key === 'baudRate') update.baudRate = parseInteger(key, value, 1)
    else if (key === 'parity') update.parity = parseChoice(key, value, PARITIES)
    else if (key === 'stopBits') update.stopBits = parseInteger(key, value, 1, 2)
    else if (key === 'dataBits') update.dataBits = parseInteger(key, value, 5, 8)
  }
  return update
}

function s7Update(assignments: Map<string, string>): Partial<S7CommServerSettings> {
  const update: Partial<S7CommServerSettings> = {}
  for (const [key, value] of assignments) {
    if (key === 'enabled') update.enabled = parseBoolean(key, value)
    else if (key === 'bindAddress') update.bindAddress = value
    else if (key === 'port') update.port = parsePort(key, value)
    else if (key === 'maxClients') update.maxClients = parseInteger(key, value, 1)
    else if (key === 'workIntervalMs') update.workIntervalMs = parseInteger(key, value, 1)
    else if (key === 'sendTimeoutMs') update.sendTimeoutMs = parseInteger(key, value, 1)
    else if (key === 'recvTimeoutMs') update.recvTimeoutMs = parseInteger(key, value, 1)
    else if (key === 'pingTimeoutMs') update.pingTimeoutMs = parseInteger(key, value, 1)
    else if (key === 'pduSize') update.pduSize = parseInteger(key, value, 240, 960)
  }
  return update
}

function opcuaUpdate(assignments: Map<string, string>): {
  server: Partial<OpcUaServerSettings>
  cycleTimeMs?: number
} {
  const server: Partial<OpcUaServerSettings> = {}
  let cycleTimeMs: number | undefined
  for (const [key, value] of assignments) {
    if (key === 'enabled') server.enabled = parseBoolean(key, value)
    else if (key === 'port') server.port = parsePort(key, value)
    else if (key === 'cycleTimeMs') cycleTimeMs = parseInteger(key, value, 1)
    else if (key === 'name') server.name = value
    else if (key === 'applicationUri') server.applicationUri = value
    else if (key === 'productUri') server.productUri = value
    else if (key === 'bindAddress') server.bindAddress = value
    else if (key === 'endpointPath') server.endpointPath = value
  }
  return cycleTimeMs === undefined ? { server } : { server, cycleTimeMs }
}

function setServer(store: OpenPLCStore, name: string, settings: string[]) {
  const server = findServer(store, name)
  if (!server) return refuse(`server ${name} does not exist`)
  if (server.protocol === 'modbus-tcp') {
    const update = modbusUpdate(parseAssignments(settings, MODBUS_SERVER_KEYS))
    return fromResponse(actions(store).updateServerConfig(name, update), `server ${name} not changed`)
  }
  if (server.protocol === 's7comm') {
    const update = s7Update(parseAssignments(settings, S7_KEYS))
    return fromResponse(actions(store).updateS7CommServerSettings(name, update), `server ${name} not changed`)
  }
  if (server.protocol === 'opcua') {
    const { server: settingsUpdate, cycleTimeMs } = opcuaUpdate(parseAssignments(settings, OPCUA_KEYS))
    const update: Record<string, unknown> = { server: settingsUpdate }
    if (cycleTimeMs !== undefined) update.cycleTimeMs = cycleTimeMs
    return fromResponse(actions(store).updateOpcUaServerConfig(name, update), `server ${name} not changed`)
  }
  return refuse(`${server.protocol} servers have no settings to change yet`)
}

const SERVER_HELP = [
  `openplc server create <name> --protocol ${SERVER_PROTOCOLS.join('|')}`,
  'openplc server delete <name>',
  'openplc server rename <name> <new name>',
  `openplc server set <name> key=value ... (modbus-tcp: ${MODBUS_SERVER_KEYS.join(', ')}; s7comm: ${S7_KEYS.join(', ')}; opcua: ${OPCUA_KEYS.join(', ')})`,
  `openplc server profile add <server> --name <name> --policy ${POLICIES.join('|')} --mode ${MODES.join('|')} --auth Anonymous,Username,Certificate [--anonymousRole ${ROLES.join('|')}]`,
  `openplc server profile set <server> <profile> key=value ... (${PROFILE_KEYS.join(', ')})`,
  'openplc server profile remove <server> <profile>',
  `openplc server user add <server> --username <name> --password <password> --role ${ROLES.join('|')}`,
  `openplc server user set <server> <username> key=value ... (${USER_KEYS.join(', ')}; password='${SECRET_PLACEHOLDER}' keeps the stored one)`,
  'openplc server user remove <server> <username>',
]

function serverProfileCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [server, profileName, ...settings] = args.positional
  if (!server) return usage(SERVER_HELP.join('\n  '))
  const opcua = (store: OpenPLCStore) => findServer(store, server)?.opcuaServerConfig
  const label = `OPC-UA server ${server} security profile ${args.flags.name ?? profileName ?? ''}`.trim()
  const read = (store: OpenPLCStore) => opcua(store)?.securityProfiles
  if (verb === 'add') {
    const profile: OpcUaSecurityProfile = {
      id: newUuid(),
      name: requireFlag(args.flags, 'name'),
      enabled: true,
      securityPolicy: parseChoice('policy', requireFlag(args.flags, 'policy'), POLICIES),
      securityMode: parseChoice('mode', requireFlag(args.flags, 'mode'), MODES),
      authMethods: parseAuthMethods(requireFlag(args.flags, 'auth')),
    }
    const role = args.flags.anonymousRole
    if (role !== undefined) profile.anonymousRole = parseChoice('anonymousRole', role, ROLES)
    return describedCommand(`Add ${label}`, read, (store) => {
      if (!opcua(store)) return refuse(`${server} is not an OPC-UA server`)
      return fromResponse(actions(store).addOpcUaSecurityProfile(server, profile), 'profile not added')
    })
  }
  if (!profileName) return usage(SERVER_HELP.join('\n  '))
  const findProfile = (store: OpenPLCStore) => opcua(store)?.securityProfiles.find((p) => p.name === profileName)
  if (verb === 'remove') {
    return describedCommand(`Remove ${label}`, read, (store) => {
      const profile = findProfile(store)
      if (!profile) return refuse(`profile ${profileName} does not exist on ${server}`)
      return fromResponse(actions(store).removeOpcUaSecurityProfile(server, profile.id), 'profile not removed')
    })
  }
  if (verb === 'set') {
    const assignments = parseAssignments(settings, PROFILE_KEYS)
    const updates: Partial<OpcUaSecurityProfile> = {}
    for (const [key, value] of assignments) {
      if (key === 'name') updates.name = value
      else if (key === 'enabled') updates.enabled = parseBoolean(key, value)
      else if (key === 'policy') updates.securityPolicy = parseChoice(key, value, POLICIES)
      else if (key === 'mode') updates.securityMode = parseChoice(key, value, MODES)
      else if (key === 'auth') updates.authMethods = parseAuthMethods(value)
      else if (key === 'anonymousRole') updates.anonymousRole = parseChoice(key, value, ROLES)
    }
    return describedCommand(`Change ${label}`, read, (store) => {
      const profile = findProfile(store)
      if (!profile) return refuse(`profile ${profileName} does not exist on ${server}`)
      return fromResponse(actions(store).updateOpcUaSecurityProfile(server, profile.id, updates), 'profile not changed')
    })
  }
  return usage(SERVER_HELP.join('\n  '))
}

function serverUserCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [server, username, ...settings] = args.positional
  if (!server) return usage(SERVER_HELP.join('\n  '))
  const opcua = (store: OpenPLCStore) => findServer(store, server)?.opcuaServerConfig
  const read = (store: OpenPLCStore) => opcua(store)?.users
  if (verb === 'add') {
    const password = requireFlag(args.flags, 'password')
    if (password === SECRET_PLACEHOLDER) {
      throw new ArgumentError(`${SECRET_PLACEHOLDER} stands for a stored password; give the new user's password`)
    }
    const user: OpcUaUser = {
      id: newUuid(),
      type: 'password',
      username: requireFlag(args.flags, 'username'),
      password,
      passwordHash: null,
      certificateId: null,
      role: parseChoice('role', requireFlag(args.flags, 'role'), ROLES),
    }
    return describedCommand(`Add OPC-UA server ${server} user ${user.username ?? ''}`, read, (store) => {
      if (!opcua(store)) return refuse(`${server} is not an OPC-UA server`)
      return fromResponse(actions(store).addOpcUaUser(server, user), 'user not added')
    })
  }
  if (!username) return usage(SERVER_HELP.join('\n  '))
  const findUser = (store: OpenPLCStore) => opcua(store)?.users.find((u) => u.username === username)
  if (verb === 'remove') {
    return describedCommand(`Remove OPC-UA server ${server} user ${username}`, read, (store) => {
      const user = findUser(store)
      if (!user) return refuse(`user ${username} does not exist on ${server}`)
      return fromResponse(actions(store).removeOpcUaUser(server, user.id), 'user not removed')
    })
  }
  if (verb === 'set') {
    const updates: Partial<OpcUaUser> = {}
    for (const [key, value] of parseAssignments(settings, USER_KEYS)) {
      if (key === 'password') {
        if (value !== SECRET_PLACEHOLDER) updates.password = value
      } else if (key === 'role') updates.role = parseChoice(key, value, ROLES)
    }
    return describedCommand(`Change OPC-UA server ${server} user ${username}`, read, (store) => {
      const user = findUser(store)
      if (!user) return refuse(`user ${username} does not exist on ${server}`)
      return fromResponse(actions(store).updateOpcUaUser(server, user.id, updates), 'user not changed')
    })
  }
  return usage(SERVER_HELP.join('\n  '))
}

function serverCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const help = SERVER_HELP.join('\n  ')
  if (verb === 'profile') return serverProfileCommand(args.positional[0] ?? '', shift(args))
  if (verb === 'user') return serverUserCommand(args.positional[0] ?? '', shift(args))
  const [name, second, ...rest] = args.positional
  if (!name) return usage(help)
  if (verb === 'create') {
    const protocol = parseChoice('protocol', requireFlag(args.flags, 'protocol'), SERVER_PROTOCOLS)
    return built(`Create ${protocol} server ${name}`, (store) =>
      fromResponse(store.getState().serverActions.create({ name, protocol }), `server ${name} not created`),
    )
  }
  if (verb === 'delete') {
    return built(`Delete server ${name}`, (store) => {
      if (!findServer(store, name)) return refuse(`server ${name} does not exist`)
      return fromResponse(store.getState().serverActions.delete(name), `server ${name} not deleted`)
    })
  }
  if (verb === 'rename' && second) {
    return built(`Rename server ${name} to ${second}`, (store) =>
      fromResponse(store.getState().serverActions.rename(name, second), `server ${name} not renamed`),
    )
  }
  if (verb === 'set') {
    const settings = second === undefined ? [] : [second, ...rest]
    return describedCommand(
      `Server ${name}`,
      (store) => findServer(store, name),
      (store) => setServer(store, name, settings),
    )
  }
  return usage(help)
}

const shift = (args: ParsedArgs): ParsedArgs => ({ ...args, positional: args.positional.slice(1) })

// ---------------------------------------------------------------- remote devices

function remoteUpdate(assignments: Map<string, string>): RemoteUpdate {
  const update: RemoteUpdate = {}
  for (const [key, value] of assignments) {
    if (key === 'transport') update.transport = parseChoice(key, value, TRANSPORTS)
    else if (key === 'host') update.host = value
    else if (key === 'port') update.port = parsePort(key, value)
    else if (key === 'reconnect') update.reconnect = parseBoolean(key, value)
    else if (key === 'serialPort') update.serialPort = value
    else if (key === 'baudRate') update.baudRate = parseInteger(key, value, 1)
    else if (key === 'parity') update.parity = parseChoice(key, value, PARITIES)
    else if (key === 'stopBits') update.stopBits = parseInteger(key, value, 1, 2)
    else if (key === 'dataBits') update.dataBits = parseInteger(key, value, 5, 8)
    else if (key === 'timeout') update.timeout = parseInteger(key, value, 1)
    else if (key === 'slaveId') update.slaveId = parseInteger(key, value, 0, 247)
  }
  return update
}

type IOGroupFields = Omit<ModbusIOGroup, 'id' | 'ioPoints'>

function ioGroupUpdate(assignments: Map<string, string>): Partial<IOGroupFields> {
  const update: Partial<IOGroupFields> = {}
  for (const [key, value] of assignments) {
    if (key === 'name') update.name = value
    else if (key === 'functionCode') update.functionCode = parseChoice(key, value, FUNCTION_CODES)
    else if (key === 'cycleTime') update.cycleTime = parseInteger(key, value, 1)
    else if (key === 'offset') update.offset = String(parseInteger(key, value, 0, 65535))
    else if (key === 'length') update.length = parseInteger(key, value, 1, 2000)
    else if (key === 'errorHandling') update.errorHandling = parseChoice(key, value, ERROR_HANDLING)
  }
  return update
}

const REMOTE_HELP = [
  `openplc remote-device create <name> --protocol ${REMOTE_PROTOCOLS.join('|')}`,
  'openplc remote-device delete <name>',
  'openplc remote-device rename <name> <new name>',
  `openplc remote-device set <name> key=value ... (${REMOTE_KEYS.join(', ')})`,
  `openplc remote-device io-group add <device> --name <name> --functionCode ${FUNCTION_CODES.join('|')} --offset <n> --length <n> [--cycleTime <ms>] [--errorHandling ${ERROR_HANDLING.join('|')}]`,
  `openplc remote-device io-group set <device> <group> key=value ... (${IO_GROUP_KEYS.join(', ')})`,
  'openplc remote-device io-group delete <device> <group>',
  'openplc remote-device alias <device> <group> <point name or number> <alias>',
]

function ioGroupCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [device, groupName, ...settings] = args.positional
  if (!device) return usage(REMOTE_HELP.join('\n  '))
  const read = (store: OpenPLCStore) => findRemote(store, device)?.modbusTcpConfig?.ioGroups
  if (verb === 'add') {
    const group: ModbusIOGroup = {
      id: newUuid(),
      name: requireFlag(args.flags, 'name'),
      functionCode: parseChoice('functionCode', requireFlag(args.flags, 'functionCode'), FUNCTION_CODES),
      offset: String(parseInteger('offset', requireFlag(args.flags, 'offset'), 0, 65535)),
      length: parseInteger('length', requireFlag(args.flags, 'length'), 1, 2000),
      cycleTime: parseInteger('cycleTime', args.flags.cycleTime ?? '100', 1),
      errorHandling: parseChoice('errorHandling', args.flags.errorHandling ?? 'keep-last-value', ERROR_HANDLING),
    }
    return describedCommand(`Add IO group ${group.name} to ${device}`, read, (store) =>
      fromResponse(actions(store).addIOGroup(device, group), 'IO group not added'),
    )
  }
  if (!groupName) return usage(REMOTE_HELP.join('\n  '))
  const findGroup = (store: OpenPLCStore) => read(store)?.find((g) => g.name === groupName)
  if (verb === 'delete') {
    return describedCommand(`Delete IO group ${groupName} of ${device}`, read, (store) => {
      const group = findGroup(store)
      if (!group) return refuse(`IO group ${groupName} does not exist on ${device}`)
      return fromResponse(actions(store).deleteIOGroup(device, group.id), 'IO group not deleted')
    })
  }
  if (verb === 'set') {
    const update = ioGroupUpdate(parseAssignments(settings, IO_GROUP_KEYS))
    return describedCommand(`IO group ${groupName} of ${device}`, read, (store) => {
      const group = findGroup(store)
      if (!group) return refuse(`IO group ${groupName} does not exist on ${device}`)
      return fromResponse(actions(store).updateIOGroup(device, group.id, update), 'IO group not changed')
    })
  }
  return usage(REMOTE_HELP.join('\n  '))
}

function remoteDeviceCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const help = REMOTE_HELP.join('\n  ')
  if (verb === 'io-group') return ioGroupCommand(args.positional[0] ?? '', shift(args))
  const [name, second, third, fourth, ...rest] = args.positional
  if (!name) return usage(help)
  if (verb === 'create') {
    const protocol = parseChoice('protocol', requireFlag(args.flags, 'protocol'), REMOTE_PROTOCOLS)
    return built(`Create ${protocol} remote device ${name}`, (store) =>
      fromResponse(store.getState().remoteDeviceActions.create({ name, protocol }), `${name} not created`),
    )
  }
  if (verb === 'delete') {
    return built(`Delete remote device ${name}`, (store) => {
      if (!findRemote(store, name)) return refuse(`remote device ${name} does not exist`)
      return fromResponse(store.getState().remoteDeviceActions.delete(name), `${name} not deleted`)
    })
  }
  if (verb === 'rename' && second) {
    return built(`Rename remote device ${name} to ${second}`, (store) =>
      fromResponse(store.getState().remoteDeviceActions.rename(name, second), `${name} not renamed`),
    )
  }
  if (verb === 'set') {
    const update = remoteUpdate(parseAssignments([second, third, fourth, ...rest].filter(isText), REMOTE_KEYS))
    return describedCommand(
      `Remote device ${name}`,
      (store) => findRemote(store, name),
      (store) => {
        if (!findRemote(store, name)) return refuse(`remote device ${name} does not exist`)
        return fromResponse(actions(store).updateRemoteDeviceConfig(name, update), `${name} not changed`)
      },
    )
  }
  if (verb === 'alias' && second && third && fourth !== undefined) {
    return describedCommand(
      `Alias in ${name}/${second}`,
      (store) => findRemote(store, name)?.modbusTcpConfig?.ioGroups,
      (store) => {
        const group = findRemote(store, name)?.modbusTcpConfig?.ioGroups.find((g) => g.name === second)
        if (!group) return refuse(`IO group ${second} does not exist on ${name}`)
        const points = group.ioPoints ?? []
        const point = points.find((p) => p.name === third) ?? points[Number(third)]
        if (!point) return refuse(`IO point ${third} does not exist in ${second}`)
        return fromResponse(actions(store).updateIOPointAlias(name, group.id, point.id, fourth), 'alias not set')
      },
    )
  }
  return usage(help)
}

const isText = (value: string | undefined): value is string => value !== undefined

// ---------------------------------------------------------------- tasks and instances

function taskFields(assignments: Map<string, string>, base: PLCTask): PLCTask {
  const task = { ...base }
  for (const [key, value] of assignments) {
    if (key === 'name') task.name = value
    else if (key === 'triggering') task.triggering = parseChoice(key, value, TRIGGERS)
    else if (key === 'priority') task.priority = parseInteger(key, value, 0, 99)
    else if (key === 'interval') {
      if (!IEC_INTERVAL.test(value)) throw new ArgumentError('interval must be an IEC time such as T#20ms')
      task.interval = value
    }
  }
  return task
}

const TASK_HELP = [
  `openplc task add <name> --interval T#20ms [--triggering ${TRIGGERS.join('|')}] [--priority 0..99]`,
  `openplc task set <name> key=value ... (${TASK_KEYS.join(', ')})`,
  'openplc task delete <name>',
  'openplc instance add <name> --task <task> --program <program>',
  `openplc instance set <name> key=value ... (${INSTANCE_KEYS.join(', ')})`,
  'openplc instance delete <name>',
]

const tasksOf = (store: OpenPLCStore) => project(store).configurations.resource.tasks
const instancesOf = (store: OpenPLCStore) => project(store).configurations.resource.instances

function taskCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name, ...settings] = args.positional
  if (!name) return usage(TASK_HELP.join('\n  '))
  if (verb === 'add') {
    const assignments = new Map<string, string>([['interval', requireFlag(args.flags, 'interval')]])
    if (args.flags.triggering) assignments.set('triggering', args.flags.triggering)
    if (args.flags.priority) assignments.set('priority', args.flags.priority)
    const data = taskFields(assignments, { name, triggering: 'Cyclic', interval: '', priority: 0 })
    return describedCommand(`Add task ${name}`, tasksOf, (store) => {
      const problem = nameProblem('task', name, tasksOf(store), -1)
      if (problem) return refuse(problem)
      return fromResponse(actions(store).createTask({ data }), `task ${name} not added`)
    })
  }
  const rowOf = (store: OpenPLCStore) => tasksOf(store).findIndex((task) => task.name === name)
  if (verb === 'delete') {
    return describedCommand(`Delete task ${name}`, tasksOf, (store) => {
      const rowId = rowOf(store)
      if (rowId < 0) return refuse(`task ${name} does not exist`)
      if (instancesOf(store).some((instance) => instance.task === name)) {
        return refuse(`task ${name} still runs instances; move or delete them first`)
      }
      actions(store).deleteTask({ rowId })
      return { ok: true }
    })
  }
  if (verb === 'set') {
    const assignments = parseAssignments(settings, TASK_KEYS)
    return describedCommand(`Task ${name}`, tasksOf, (store) => {
      const rowId = rowOf(store)
      if (rowId < 0) return refuse(`task ${name} does not exist`)
      const data = taskFields(assignments, tasksOf(store)[rowId])
      const problem = data.name === name ? undefined : nameProblem('task', data.name, tasksOf(store), rowId)
      if (problem) return refuse(problem)
      const result = fromResponse(actions(store).updateTask({ rowId, data }), `task ${name} not changed`)
      if (result.ok && data.name !== name) moveInstances(store, name, data.name)
      return result
    })
  }
  return usage(TASK_HELP.join('\n  '))
}

/** Why the row `own` of `taken` cannot be called `name`: not an identifier, or the name of another row. */
function nameProblem(
  kind: 'task' | 'instance',
  name: string,
  taken: ReadonlyArray<{ name: string }>,
  own: number,
): string | undefined {
  const problem = identifierProblem(name)
  if (problem) return `${kind} name ${problem}`
  const duplicate = taken.some((row, index) => index !== own && sameName(row.name, name))
  return duplicate ? `${kind} ${name} already exists` : undefined
}

/** Points the instances of task `from` at `to`. */
function moveInstances(store: OpenPLCStore, from: string, to: string): void {
  instancesOf(store).forEach((instance, rowId) => {
    if (instance.task === from) actions(store).updateInstance({ rowId, data: { ...instance, task: to } })
  })
}

function instanceFields(store: OpenPLCStore, instance: PLCInstance): PLCInstance | string {
  if (!tasksOf(store).some((task) => task.name === instance.task)) return `task ${instance.task} does not exist`
  const program = project(store).pous.find((pou) => pou.name === instance.program)
  if (!program || program.pouType !== 'program') return `program ${instance.program} does not exist`
  return instance
}

function instanceCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name, ...settings] = args.positional
  if (!name) return usage(TASK_HELP.join('\n  '))
  if (verb === 'add') {
    const instance: PLCInstance = {
      name,
      task: requireFlag(args.flags, 'task'),
      program: requireFlag(args.flags, 'program'),
    }
    return describedCommand(`Add instance ${name}`, instancesOf, (store) => {
      const problem = nameProblem('instance', name, instancesOf(store), -1)
      if (problem) return refuse(problem)
      const data = instanceFields(store, instance)
      if (typeof data === 'string') return refuse(data)
      return fromResponse(actions(store).createInstance({ data }), `instance ${name} not added`)
    })
  }
  const rowOf = (store: OpenPLCStore) => instancesOf(store).findIndex((instance) => instance.name === name)
  if (verb === 'delete') {
    return describedCommand(`Delete instance ${name}`, instancesOf, (store) => {
      const rowId = rowOf(store)
      if (rowId < 0) return refuse(`instance ${name} does not exist`)
      actions(store).deleteInstance({ rowId })
      return { ok: true }
    })
  }
  if (verb === 'set') {
    const assignments = parseAssignments(settings, INSTANCE_KEYS)
    return describedCommand(`Instance ${name}`, instancesOf, (store) => {
      const rowId = rowOf(store)
      if (rowId < 0) return refuse(`instance ${name} does not exist`)
      const next = { ...instancesOf(store)[rowId] }
      for (const [key, value] of assignments) {
        if (key === 'name') next.name = value
        else if (key === 'task') next.task = value
        else if (key === 'program') next.program = value
      }
      const problem = next.name === name ? undefined : nameProblem('instance', next.name, instancesOf(store), rowId)
      if (problem) return refuse(problem)
      const data = instanceFields(store, next)
      if (typeof data === 'string') return refuse(data)
      return fromResponse(actions(store).updateInstance({ rowId, data }), `instance ${name} not changed`)
    })
  }
  return usage(TASK_HELP.join('\n  '))
}

// ---------------------------------------------------------------- global variable lists

const GVL_HELP = ['openplc gvl create <name>', 'openplc gvl delete <name>', 'openplc gvl rename <name> <new name>']

function gvlCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name, newName] = args.positional
  if (!name) return usage(GVL_HELP.join('\n  '))
  const gvl = (store: OpenPLCStore) => store.getState().globalVariableListActions
  if (verb === 'create') {
    return built(`Create global variable list ${name}`, (store) =>
      fromResponse(gvl(store).create(name), `list ${name} not created`),
    )
  }
  if (verb === 'delete') {
    return built(`Delete global variable list ${name}`, (store) => {
      if (!(project(store).globalVariableLists ?? []).some((list) => list.name === name)) {
        return refuse(`global variable list ${name} does not exist`)
      }
      gvl(store).delete(name)
      return { ok: true }
    })
  }
  if (verb === 'rename' && newName) {
    return built(`Rename global variable list ${name} to ${newName}, with its references`, (store) =>
      fromResponse(gvl(store).rename(name, newName), `list ${name} not renamed`),
    )
  }
  return usage(GVL_HELP.join('\n  '))
}

// ---------------------------------------------------------------- dispatch

const BUILDERS: Record<string, { help: string[]; build: (verb: string, args: ParsedArgs) => BuiltCommand }> = {
  server: { help: SERVER_HELP, build: serverCommand },
  'remote-device': { help: REMOTE_HELP, build: remoteDeviceCommand },
  task: { help: TASK_HELP, build: taskCommand },
  instance: { help: TASK_HELP, build: instanceCommand },
  gvl: { help: GVL_HELP, build: gvlCommand },
}

/** Builds the change command for a configuration noun, or undefined when the noun is not one. */
export function buildConfigCommand(noun: string, verb: string, args: ParsedArgs): BuiltCommand | undefined {
  const builder = BUILDERS[noun]
  if (!builder) return undefined
  return buildWith(builder.help.join('\n  '), () => builder.build(verb, args))
}

export const CONFIG_HELP = [...SERVER_HELP, ...REMOTE_HELP, ...TASK_HELP, ...GVL_HELP]
