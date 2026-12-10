import { MQTT_ENABLED_DEFINE, MQTT_PROFILE_DEFINES } from '@root/middleware/shared/utils/mqtt/profile-names'
import type { MqttTargetProfile } from '@root/middleware/shared/utils/target-capabilities/types'

import { readMqttDefines } from '../../__tests__/fixtures/mqtt-config-defines'
import { generateMqttConfigHeader } from '../generate-mqtt-config-header'

/** A profile whose every value differs from the default and from each other, so a swapped define shows. */
const PROFILE: MqttTargetProfile = {
  maxConnections: 3,
  maxSubscriptionsPerConnection: 5,
  queueDepth: 7,
  maxPayloadBytes: 300,
  stringLength: 64,
  privateKeyLength: 1500,
  tls: false,
}

describe('generateMqttConfigHeader', () => {
  it('writes MQTT_ENABLED and every profile value under the define MQTT_PROFILE_DEFINES names, with TLS off and no MQTT_PAYLOAD_LEN', () => {
    const header = generateMqttConfigHeader(PROFILE)

    expect({ defines: readMqttDefines(header), namesPayloadLength: header.includes('MQTT_PAYLOAD_LEN') }).toEqual({
      defines: {
        [MQTT_ENABLED_DEFINE]: 1,
        [MQTT_PROFILE_DEFINES.maxConnections]: 3,
        [MQTT_PROFILE_DEFINES.maxSubscriptionsPerConnection]: 5,
        [MQTT_PROFILE_DEFINES.queueDepth]: 7,
        [MQTT_PROFILE_DEFINES.maxPayloadBytes]: 300,
        [MQTT_PROFILE_DEFINES.stringLength]: 64,
        [MQTT_PROFILE_DEFINES.privateKeyLength]: 1500,
        [MQTT_PROFILE_DEFINES.tls]: 0,
      },
      namesPayloadLength: false,
    })
  })
})
