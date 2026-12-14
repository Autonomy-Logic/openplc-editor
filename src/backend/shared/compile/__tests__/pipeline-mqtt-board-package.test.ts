/**
 * TC80 (AC16 b2, AC16 b6): MQTT values a board package declares are ignored. A signed ESP32-WROOM package declaring
 * `mqttClient: false`, topic length 64 and 3 subscriptions per connection is written at test time with the editor's
 * trust test kit, installed as a user would and resolved by the editor's package manager; project "mqtt-demo" then goes
 * through the shared compile pipeline with the real STruC++, and the firmware handed to arduino-cli carries the class M
 * values of the editor's board table in `mqtt_config.h` and the MQTT library sized from them.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'

jest.mock('electron', () => ({ app: { getPath: jest.fn(() => '/mock/path') } }))
jest.mock('../../../editor/services/logger-service', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

import { readMqttDefines } from '../../../../frontend/utils/__tests__/fixtures/mqtt-config-defines'
import { MQTT_PROFILE_DEFINES } from '../../../../middleware/shared/utils/mqtt/profile-names'
import { buildForTestPackage } from '../../../editor/package-trust/__tests__/fixtures/test-package-build'
import { generatedMqttConstants, MQTT_DEMO } from '../../library/__tests__/fixtures/mqtt-demo'

describe('TC80: MQTT values a board package declares are ignored', () => {
  let userData = ''

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'tc80-'))
    jest.mocked(app.getPath).mockReturnValue(userData)
  })

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true })
  })

  it('builds "mqtt-demo" for an ESP32-WROOM package declaring MQTT off, topic length 64 and 3 subscriptions with class M values and TLS', async () => {
    const build = await buildForTestPackage({
      userData,
      packageId: 'com.test.esp32-wroom-mqtt',
      board: 'ESP32-WROOM',
      capabilities: { mqttClient: false, mqtt: { stringLength: 64, maxSubscriptionsPerConnection: 3 } },
      networkInterfaces: ['Wi-Fi'],
      vppModbusState: { network: { enabled: true } },
      programSt: MQTT_DEMO,
    })
    const config = Object.entries(build.files ?? {}).find(([name]) => name.endsWith('mqtt_config.h'))?.[1]

    expect({
      integrityOk: build.integrityOk,
      errors: build.events.filter((event) => event.level === 'error').map((event) => event.message),
      defines: config === undefined ? null : readMqttDefines(config),
      constants: generatedMqttConstants(build.files),
    }).toMatchObject({
      integrityOk: true,
      errors: [],
      defines: {
        [MQTT_PROFILE_DEFINES.stringLength]: 254,
        [MQTT_PROFILE_DEFINES.maxSubscriptionsPerConnection]: 4,
        [MQTT_PROFILE_DEFINES.maxConnections]: 1,
        [MQTT_PROFILE_DEFINES.tls]: 1,
        [MQTT_PROFILE_DEFINES.maxTlsConnections]: 1,
      },
      constants: { MQTT_STRING_LENGTH: 255 },
    })
  }, 120_000)
})
