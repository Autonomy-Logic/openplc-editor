import type { ModbusRemoteTcpConfig, PLCRemoteDevice } from '../../ports/types'
import { endpointReconnect } from './endpoint'
import type { ModbusMasterProfile } from './profile'

/** Host a TCP device gets when none is stored, and the one the Runtime v4 JSON falls back to. */
export const DEFAULT_REMOTE_DEVICE_HOST = '127.0.0.1'

/** Port a TCP device gets when none is stored, and the one the Runtime v4 JSON falls back to. */
export const DEFAULT_REMOTE_DEVICE_PORT = 502

const DEFAULT_REMOTE_DEVICE_TIMEOUT_MS = 1000

const DEFAULT_REMOTE_DEVICE_SLAVE_ID = 1

/**
 * The first board UART an RTU device can use that is not `rtuServerUart`, the
 * Modbus RTU server's UART unless it is the only one; `undefined` where the
 * ports come from the runtime.
 */
export function firstBoardRtuPort(
  profile: ModbusMasterProfile,
  rtuServerUart: string | null = null,
): string | undefined {
  if (profile.rtuPorts.source !== 'board') return undefined
  const ports = profile.rtuPorts.ports
  return ports.find((port) => port !== rtuServerUart) ?? ports[0]
}

/** What a new device's defaults depend on in the project: its remote devices and the Modbus RTU server's UART. */
export interface RemoteDeviceDefaultsContext {
  devices?: readonly PLCRemoteDevice[]
  rtuServerUart?: string | null
}

/**
 * The Modbus configuration of a newly created remote device: the first
 * transport the target offers; on a baremetal RTU device the first spare board
 * UART that is not the Modbus RTU server's; Reconnect as the TCP devices already
 * on its endpoint agree on, unchecked otherwise and on an RTU device.
 */
export function createDefaultRemoteDeviceConfig(
  profile: ModbusMasterProfile,
  existing: RemoteDeviceDefaultsContext = {},
): ModbusRemoteTcpConfig {
  const transport = profile.transports[0]
  const serialPort = transport === 'rtu' ? firstBoardRtuPort(profile, existing.rtuServerUart ?? null) : undefined

  const config: ModbusRemoteTcpConfig = {
    ...(transport ? { transport } : {}),
    host: DEFAULT_REMOTE_DEVICE_HOST,
    port: DEFAULT_REMOTE_DEVICE_PORT,
    ...(serialPort ? { serialPort } : {}),
    slaveId: DEFAULT_REMOTE_DEVICE_SLAVE_ID,
    timeout: DEFAULT_REMOTE_DEVICE_TIMEOUT_MS,
    ioGroups: [],
    reconnect: false,
  }
  return { ...config, reconnect: endpointReconnect(existing.devices ?? [], config, profile) ?? false }
}
