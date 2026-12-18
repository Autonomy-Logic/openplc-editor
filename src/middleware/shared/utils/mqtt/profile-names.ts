import type { MqttTargetProfile } from '../target-capabilities/types'

/** Firmware define for the TLS connection limit. */
export const MQTT_MAX_TLS_CONNECTIONS_DEFINE = 'MQTT_MAX_TLS_CONNECTIONS'

/** Firmware define written from each MQTT profile key. */
export const MQTT_PROFILE_DEFINES: Readonly<Record<keyof MqttTargetProfile, string>> = {
  stringLength: 'MQTT_STRING_LEN',
  privateKeyLength: 'MQTT_KEY_LEN',
  maxConnections: 'MQTT_MAX_CONNECTIONS',
  maxSubscriptionsPerConnection: 'MQTT_MAX_SUBSCRIPTIONS',
  queueDepth: 'MQTT_QUEUE_DEPTH',
  maxPayloadBytes: 'MQTT_MAX_PAYLOAD',
  tls: 'MQTT_TLS_ENABLED',
  maxTlsConnections: MQTT_MAX_TLS_CONNECTIONS_DEFINE,
}

/** Firmware define set when the target resolves `mqttClient`. */
export const MQTT_ENABLED_DEFINE = 'MQTT_ENABLED'
