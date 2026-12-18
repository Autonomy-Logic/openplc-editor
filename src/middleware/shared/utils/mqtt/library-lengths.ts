import { DEFAULT_MQTT_PROFILE } from '../target-capabilities/presets'
import type { MqttTargetProfile } from '../target-capabilities/types'

/** Constant that sizes the MQTT library's text inputs and outputs (topics, filters, broker, names, credentials). */
export const MQTT_STRING_LENGTH_CONSTANT = 'MQTT_STRING_LENGTH'

/** Constant that sizes the MQTT library's payloads (published, received and will payloads). */
export const MQTT_PAYLOAD_LENGTH_CONSTANT = 'MQTT_PAYLOAD_LENGTH'

/** Constant that sizes the MQTT library's client private key input. */
export const MQTT_KEY_LENGTH_CONSTANT = 'MQTT_KEY_LENGTH'

/**
 * The MQTT library's length constants for a target's MQTT profile, or the default profile without one: texts and
 * payloads one character over the profile's `stringLength` and `maxPayloadBytes`, the key at `privateKeyLength`.
 */
export function mqttLibraryConstants(profile: MqttTargetProfile | undefined): Record<string, number> {
  const { stringLength, maxPayloadBytes, privateKeyLength } = profile ?? DEFAULT_MQTT_PROFILE
  return {
    [MQTT_STRING_LENGTH_CONSTANT]: stringLength + 1,
    [MQTT_PAYLOAD_LENGTH_CONSTANT]: maxPayloadBytes + 1,
    [MQTT_KEY_LENGTH_CONSTANT]: privateKeyLength,
  }
}
