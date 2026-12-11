import type { BoardInfo, ModbusRemoteTcpConfig, PLCRemoteDevice } from '../../../ports/types'
import { resolveTargetCapabilities } from '../../target-capabilities'
import { endpointReconnect, type ModbusMasterProfile, resolveModbusMasterProfile } from '..'

const MEGA: BoardInfo = {
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  preview: '',
  specs: {},
  serialPorts: ['Serial', 'Serial1', 'Serial2', 'Serial3'],
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true, networkSockets: 4 },
}

const PROFILE: ModbusMasterProfile = resolveModbusMasterProfile(MEGA, resolveTargetCapabilities(MEGA))

/** The config of a new TCP device on the default endpoint, 127.0.0.1:502. */
const NEW_TCP: ModbusRemoteTcpConfig = { transport: 'tcp', host: '127.0.0.1', port: 502, timeout: 1000, ioGroups: [] }

const NEW_RTU: ModbusRemoteTcpConfig = { transport: 'rtu', serialPort: 'Serial1', timeout: 1000, ioGroups: [] }

/** A TCP device on 127.0.0.1:`port`, saved with `reconnect` (absent when `undefined`, as before the option). */
const tcp = (name: string, reconnect: boolean | undefined, port = 502): PLCRemoteDevice => ({
  name,
  protocol: 'modbus-tcp',
  modbusTcpConfig: {
    transport: 'tcp',
    host: '127.0.0.1',
    port,
    ...(reconnect === undefined ? {} : { reconnect }),
    slaveId: 1,
    timeout: 1000,
    ioGroups: [],
  },
})

const ETHERCAT_BUS: PLCRemoteDevice = { name: 'Bus', protocol: 'ethercat' }

describe('endpointReconnect: the Reconnect of the devices already on an endpoint (C11)', () => {
  it.each<[string, PLCRemoteDevice[], ModbusRemoteTcpConfig, boolean | undefined]>([
    ['a device saved without the field counts as checked', [tcp('Legacy', undefined)], NEW_TCP, true],
    ['unchecked devices give false', [tcp('A', false), ETHERCAT_BUS, tcp('B', false)], NEW_TCP, false],
    ['disagreeing devices give undefined', [tcp('A', true), tcp('B', false)], NEW_TCP, undefined],
    ['no device on the key gives undefined', [tcp('Other', true, 503)], NEW_TCP, undefined],
    ['an RTU config gives undefined', [tcp('A', true)], NEW_RTU, undefined],
  ])('%s', (_case, devices, config, expected) => {
    expect(endpointReconnect(devices, config, PROFILE)).toBe(expected)
  })
})
