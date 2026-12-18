import type { PLCRemoteDevice } from '../../ports/types'
import { endpointKey, isModbusRemoteDevice, type ModbusMasterProfile } from '../modbus-master-profile'

/** What a bare-metal build opens sockets for, against the board's declared socket count. */
export interface NetworkBudgetInput {
  /** The board's resolved `networkSockets` capability; `null` when it declares none. */
  networkSockets: number | null
  /** The Modbus master profile whose endpoint keys group the TCP devices. */
  masterProfile: ModbusMasterProfile
  /** The project's remote devices; only Modbus TCP devices count, devices sharing `host:port` once. */
  devices: readonly PLCRemoteDevice[]
  /** Whether the build serves Modbus TCP, whose listener takes one socket. */
  modbusTcpServer: boolean
  /** MQTT_CLIENT instances of the compiled program, one connection each. */
  mqttConnections: number
}

export interface NetworkBudgetIssue {
  severity: 'warning'
  message: string
}

/** Modbus TCP master endpoints of `devices`: distinct endpoint keys of the Modbus TCP devices. */
function masterEndpointCount(devices: readonly PLCRemoteDevice[], profile: ModbusMasterProfile): number {
  const keys = new Set<string>()
  for (const device of devices) {
    if (!isModbusRemoteDevice(device)) continue
    const key = endpointKey(device.modbusTcpConfig, profile)
    if (key !== null) keys.add(key)
  }
  return keys.size
}

/**
 * The socket budget of a bare-metal build: MQTT connections, Modbus TCP master endpoints and the Modbus TCP server's
 * listener against the board's `networkSockets`. One warning when they exceed it; none when the board declares no
 * count or they fit.
 */
export function checkNetworkBudget(input: NetworkBudgetInput): NetworkBudgetIssue[] {
  if (input.networkSockets === null) return []
  const mqtt = input.mqttConnections
  const master = masterEndpointCount(input.devices, input.masterProfile)
  const server = input.modbusTcpServer ? 1 : 0
  const needed = mqtt + master + server
  if (needed <= input.networkSockets) return []
  return [
    {
      severity: 'warning',
      message: `${needed} sockets needed exceed the board's ${input.networkSockets} (MQTT ${mqtt}, Modbus TCP master ${master}, Modbus server ${server}).`,
    },
  ]
}
