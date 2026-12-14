import { bundledMqttLibrary } from '../../../../../backend/shared/library/__tests__/fixtures/bundled-libraries'
import { resolveTargetCapabilities, RUNTIME_V4_CAPABILITIES, SIMULATOR_CAPABILITIES } from '../../target-capabilities'
import { stockBoard } from '../../target-capabilities/__tests__/fixtures/stock-boards'
import { mqttLibraryConstants } from '../library-lengths'

/** The length constants the bundled MQTT archive declares as its defaults. */
function archiveDefaults(): unknown {
  const archive = bundledMqttLibrary()
  return typeof archive === 'object' && archive !== null && 'globalConstants' in archive
    ? archive.globalConstants
    : undefined
}

describe('mqttLibraryConstants', () => {
  it('sizes texts and payloads one over the limit and the key at it, the simulator at the archive defaults', () => {
    const classM = resolveTargetCapabilities(stockBoard('esp32:esp32:esp32'))

    expect({
      runtimeV4: mqttLibraryConstants(RUNTIME_V4_CAPABILITIES.mqtt),
      classM: mqttLibraryConstants(classM.mqtt),
      simulator: mqttLibraryConstants(SIMULATOR_CAPABILITIES.mqtt),
    }).toEqual({
      runtimeV4: { MQTT_STRING_LENGTH: 255, MQTT_PAYLOAD_LENGTH: 1025, MQTT_KEY_LENGTH: 2048 },
      classM: { MQTT_STRING_LENGTH: 255, MQTT_PAYLOAD_LENGTH: 513, MQTT_KEY_LENGTH: 64 },
      simulator: archiveDefaults(),
    })
  })
})
