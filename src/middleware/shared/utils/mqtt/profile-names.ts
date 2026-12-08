import type { MqttTargetProfile } from '../target-capabilities/types'

/** Firmware define written from each MQTT profile key. */
export const MQTT_PROFILE_DEFINES: Readonly<Record<keyof MqttTargetProfile, string>> = {
  stringLength: 'MQTT_STRING_LEN',
  payloadLength: 'MQTT_PAYLOAD_LEN',
  privateKeyLength: 'MQTT_KEY_LEN',
  maxConnections: 'MQTT_MAX_CONNECTIONS',
  maxSubscriptionsPerConnection: 'MQTT_MAX_SUBSCRIPTIONS',
  queueDepth: 'MQTT_QUEUE_DEPTH',
  maxPayloadBytes: 'MQTT_MAX_PAYLOAD',
  tls: 'MQTT_TLS_ENABLED',
}

/** Firmware define set when the board declares `mqttClient`. */
export const MQTT_ENABLED_DEFINE = 'MQTT_ENABLED'

/** Firmware define for the TLS connection limit. */
export const MQTT_MAX_TLS_CONNECTIONS_DEFINE = 'MQTT_MAX_TLS_CONNECTIONS'

/** Values the generator sizes from one profile length. */
export type MqttLengthRole =
  | 'topic'
  | 'filter'
  | 'broker'
  | 'clientId'
  | 'username'
  | 'password'
  | 'certificateName'
  | 'payload'
  | 'willPayload'
  | 'clientPrivateKey'

/** The profile lengths and the values each one bounds. */
export const MQTT_LENGTH_ROLES: Readonly<
  Record<'stringLength' | 'payloadLength' | 'privateKeyLength', readonly MqttLengthRole[]>
> = {
  stringLength: ['topic', 'filter', 'broker', 'clientId', 'username', 'password', 'certificateName'],
  payloadLength: ['payload', 'willPayload'],
  privateKeyLength: ['clientPrivateKey'],
}
