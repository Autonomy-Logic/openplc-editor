import type { BoardInfo, ModbusIOGroup, PLCRemoteDevice } from '../../../ports/types'
import { resolveModbusMasterProfile } from '../../modbus-master-profile'
import { resolveTargetCapabilities } from '../../target-capabilities'
import { checkNetworkBudget } from '..'

/** A bare-metal board with the Modbus TCP master and the MQTT client, declaring `networkSockets` when given. */
const board = (networkSockets?: number): BoardInfo => ({
  compiler: 'arduino-cli',
  core: 'arduino:samd',
  preview: '',
  specs: {},
  serialPorts: ['Serial', 'Serial1'],
  defaultSerial: 'Serial',
  capabilities: {
    modbusTcpMaster: true,
    mqttClient: true,
    ...(networkSockets === undefined ? {} : { networkSockets }),
  },
})

/** The 4-socket test profile of TC76. */
const TEST_PROFILE = board(4)
/** P1AM-100, with the 8 sockets its official manifest declares. */
const P1AM_100 = board(8)

const group: ModbusIOGroup = {
  id: 'g1',
  name: 'Inputs',
  functionCode: '3',
  cycleTime: 100,
  offset: '0',
  length: 1,
  errorHandling: 'keep-last-value',
  ioPoints: [{ id: 'p0', name: 'p0', type: 'WORD', iecLocation: '%IW0' }],
}

const tcp = (name: string, host: string, slaveId = 1): PLCRemoteDevice => ({
  name,
  protocol: 'modbus-tcp',
  modbusTcpConfig: { transport: 'tcp', host, port: 502, reconnect: true, slaveId, timeout: 1000, ioGroups: [group] },
})

const rtu = (name: string, slaveId = 1): PLCRemoteDevice => ({
  name,
  protocol: 'modbus-tcp',
  modbusTcpConfig: {
    transport: 'rtu',
    serialPort: 'Serial1',
    baudRate: 9600,
    parity: 'N',
    stopBits: 1,
    dataBits: 8,
    slaveId,
    timeout: 1000,
    ioGroups: [group],
  },
})

/** `count` Modbus TCP devices, each on its own endpoint. */
const endpoints = (count: number): PLCRemoteDevice[] =>
  Array.from({ length: count }, (_, i) => tcp(`D${i}`, `10.0.0.${i + 1}`))

interface Project {
  devices: PLCRemoteDevice[]
  modbusTcpServer: boolean
  mqttConnections: number
}

/** The warning messages of the network budget of `project` on `target`. */
function socketWarnings(target: BoardInfo, project: Project): string[] {
  const capabilities = resolveTargetCapabilities(target)
  return checkNetworkBudget({
    networkSockets: capabilities.networkSockets,
    masterProfile: resolveModbusMasterProfile(target, capabilities),
    ...project,
  })
    .filter((issue) => issue.severity === 'warning')
    .map((issue) => issue.message)
}

describe('checkNetworkBudget: MQTT connections, Modbus TCP master endpoints and the server listener (TC76)', () => {
  it.each<[string, BoardInfo, number, boolean, string[]]>([
    ['the test profile with 2 endpoints and the server', TEST_PROFILE, 2, true, []],
    [
      'the test profile with 3 endpoints and the server',
      TEST_PROFILE,
      3,
      true,
      ["5 sockets needed exceed the board's 4 (MQTT 1, Modbus TCP master 3, Modbus server 1)."],
    ],
    ['the test profile with 3 endpoints and the server off', TEST_PROFILE, 3, false, []],
    ['P1AM-100 with 6 endpoints and the server', P1AM_100, 6, true, []],
    [
      'P1AM-100 with 7 endpoints and the server',
      P1AM_100,
      7,
      true,
      ["9 sockets needed exceed the board's 8 (MQTT 1, Modbus TCP master 7, Modbus server 1)."],
    ],
  ])('counts 1 MQTT connection on %s', (_, target, endpointCount, modbusTcpServer, expected) => {
    const warnings = socketWarnings(target, { devices: endpoints(endpointCount), modbusTcpServer, mqttConnections: 1 })

    expect(warnings).toEqual(expected)
  })
})

describe('checkNetworkBudget: Modbus TCP endpoints (FR13)', () => {
  it('counts devices sharing one endpoint once', () => {
    const devices = [...endpoints(4), tcp('Second', '10.0.0.1', 2)]

    expect(socketWarnings(TEST_PROFILE, { devices, modbusTcpServer: false, mqttConnections: 0 })).toEqual([])
  })

  it('does not count RTU devices as endpoints', () => {
    const devices = [...endpoints(4), rtu('Bus1'), rtu('Bus2', 2)]

    expect(socketWarnings(TEST_PROFILE, { devices, modbusTcpServer: false, mqttConnections: 0 })).toEqual([])
  })

  it('stays silent when the board declares no socket count', () => {
    const project = { devices: endpoints(6), modbusTcpServer: true, mqttConnections: 2 }

    expect(socketWarnings(board(), project)).toEqual([])
  })
})
