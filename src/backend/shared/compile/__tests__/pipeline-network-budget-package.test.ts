/**
 * TC76 wiring (AC19 b5): the build of a bare-metal board warns when the sockets its project needs exceed the board's
 * `networkSockets`. A signed test package declaring 4 sockets and an Ethernet carrier, so the Modbus TCP server keeps
 * its listener, is written at test time with the editor's trust test kit and resolved by the package manager; project
 * "mqtt-demo" (one MQTT_CLIENT) with three Modbus TCP master endpoints and the Modbus TCP server then goes through the
 * shared compile pipeline with the real STruC++: 1 + 3 + 1 = 5 sockets.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'

jest.mock('electron', () => ({ app: { getPath: jest.fn(() => '/mock/path') } }))
jest.mock('../../../editor/services/logger-service', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

import { buildForTestPackage } from '../../../editor/package-trust/__tests__/fixtures/test-package-build'
import { MQTT_DEMO } from '../../library/__tests__/fixtures/mqtt-demo'
import type { PLCProjectData } from '../../types/PLC/open-plc'

type RemoteDevice = NonNullable<PLCProjectData['remoteDevices']>[number]
type Server = NonNullable<PLCProjectData['servers']>[number]

/** A Modbus TCP master endpoint at `host`:502 with one holding register. */
const endpoint = (name: string, host: string, iecLocation: string): RemoteDevice => ({
  name,
  protocol: 'modbus-tcp',
  modbusTcpConfig: {
    transport: 'tcp',
    host,
    port: 502,
    reconnect: true,
    slaveId: 1,
    timeout: 1000,
    ioGroups: [
      {
        id: `g-${name}`,
        name: 'Inputs',
        functionCode: '3',
        cycleTime: 100,
        offset: '0',
        length: 1,
        errorHandling: 'keep-last-value',
        ioPoints: [{ id: `p-${name}`, name: `p_${name}`, type: 'WORD', iecLocation }],
      },
    ],
  },
})

/** The Modbus TCP server, enabled: its listener takes one socket. */
const MODBUS_TCP_SERVER: Server = {
  name: 'Modbus',
  protocol: 'modbus-tcp',
  modbusSlaveConfig: { enabled: true, transports: ['tcp'], networkInterface: '0.0.0.0', port: 502, slaveId: 1 },
}

describe('TC76 wiring: the build warns when MQTT and Modbus exceed the board sockets', () => {
  let userData = ''

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'tc76-'))
    jest.mocked(app.getPath).mockReturnValue(userData)
  })

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true })
  })

  it('warns that 5 sockets exceed 4 for 1 MQTT connection, 3 endpoints and the server, and builds on', async () => {
    const build = await buildForTestPackage({
      userData,
      packageId: 'com.test.four-sockets',
      board: 'FOUR-SOCKETS',
      capabilities: { modbusTcpMaster: true, networkSockets: 4, mqttClient: true },
      networkInterfaces: ['Ethernet'],
      programSt: MQTT_DEMO,
      servers: [MODBUS_TCP_SERVER],
      remoteDevices: [
        endpoint('First', '10.0.0.21', '%IW0'),
        endpoint('Second', '10.0.0.22', '%IW1'),
        endpoint('Third', '10.0.0.23', '%IW2'),
      ],
      vppModbusState: { network: { enabled: true } },
    })

    expect({
      integrityOk: build.integrityOk,
      errors: build.events.filter((event) => event.level === 'error').map((event) => event.message),
      socketWarnings: build.events
        .filter((event) => event.level === 'warning' && /socket/i.test(event.message))
        .map((event) => event.message),
    }).toEqual({
      integrityOk: true,
      errors: [],
      socketWarnings: ["5 sockets needed exceed the board's 4 (MQTT 1, Modbus TCP master 3, Modbus server 1)."],
    })
  }, 120_000)
})
