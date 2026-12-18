import {
  MQTT_BOARD_CLASSES,
  MQTT_TLS_BOARD_IDS,
  type MqttBoardClassRow,
  type MqttSizeClass,
} from './mqtt-board-classes'
import { DEFAULT_MQTT_PROFILE, MQTT_CLASS_L_PROFILE, MQTT_CLASS_M_PROFILE } from './presets'
import type { MqttTargetProfile } from './types'

/** The board fields the MQTT board rule reads. */
export interface MqttBoardLike {
  compiler?: string
  core?: string
  platform?: string
  networkInterfaces?: string[]
}

/** A bare-metal board's MQTT size class, its MQTT profile and its static RAM limit in bytes (null when the table sets none). */
export interface MqttBoardProfile {
  sizeClass: MqttSizeClass
  profile: MqttTargetProfile
  staticLimit: number | null
}

/** The most TLS connections a bare-metal board holds at once. */
const MAX_BAREMETAL_TLS_CONNECTIONS = 2

const PROFILE_BY_CLASS: Readonly<Record<MqttSizeClass, MqttTargetProfile>> = {
  S: DEFAULT_MQTT_PROFILE,
  M: MQTT_CLASS_M_PROFILE,
  L: MQTT_CLASS_L_PROFILE,
}

/** The table row of an FQBN: the exact FQBN, then its first three `:` segments, then its first two; undefined when none is listed. */
function classRow(platform: string | undefined): MqttBoardClassRow | undefined {
  if (platform === undefined) return undefined
  const segments = platform.split(':')
  const keys = [platform, segments.slice(0, 3).join(':'), segments.slice(0, 2).join(':')]
  for (const key of keys) {
    const row = MQTT_BOARD_CLASSES[key]
    if (row !== undefined) return row
  }
  return undefined
}

/** Whether a board may use TLS: an `arduino-cli` `esp32:esp32` board whose FQBN board id is allowlisted and which lists
 *  its network interfaces, none of them Ethernet. */
function allowsTls(board: MqttBoardLike): boolean {
  return (
    board.compiler === 'arduino-cli' &&
    board.core === 'esp32:esp32' &&
    MQTT_TLS_BOARD_IDS.has(board.platform?.split(':')[2] ?? '') &&
    board.networkInterfaces !== undefined &&
    !board.networkInterfaces.includes('Ethernet')
  )
}

/** The MQTT class, profile and static RAM limit of a bare-metal board, from its FQBN in the editor's board table and the TLS rule. */
export function mqttBoardProfile(board: MqttBoardLike): MqttBoardProfile {
  const row = classRow(board.platform)
  const sizeClass = row?.sizeClass ?? 'S'
  const base = PROFILE_BY_CLASS[sizeClass]
  const profile = allowsTls(board)
    ? { ...base, tls: true, maxTlsConnections: Math.min(MAX_BAREMETAL_TLS_CONNECTIONS, base.maxConnections) }
    : { ...base, tls: false, maxTlsConnections: 0 }
  return { sizeClass, profile, staticLimit: row?.staticLimit ?? null }
}
