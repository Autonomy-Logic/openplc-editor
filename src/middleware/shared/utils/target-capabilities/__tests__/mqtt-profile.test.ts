import { PackageManifestSchema } from '../../../ports/package-manifest-schema'
import { showsProjectCertificates } from '../../certificates/visibility'
import { mqttBoardProfile } from '../mqtt-board-profile'
import { resolveTargetCapabilities } from '../resolve'
import type { MqttTargetProfile } from '../types'
import { ESP32_WROOM, type StockBoard, stockBoard } from './fixtures/stock-boards'

/** The string and private-key lengths of Runtime v4 and the simulator; the profile carries no payload length. */
const LENGTHS = { stringLength: 254, privateKeyLength: 2048 }

/** The limits of each bare-metal size class, with the lengths every class shares. */
const CLASS_LIMITS = {
  S: { maxConnections: 1, maxSubscriptionsPerConnection: 2, queueDepth: 1, maxPayloadBytes: 256 },
  M: { maxConnections: 1, maxSubscriptionsPerConnection: 4, queueDepth: 2, maxPayloadBytes: 512 },
  L: { maxConnections: 2, maxSubscriptionsPerConnection: 4, queueDepth: 4, maxPayloadBytes: 1024 },
} as const
const CLASS_LENGTHS = { stringLength: 254, privateKeyLength: 64 }

type SizeClass = keyof typeof CLASS_LIMITS

const SEQUENT_ESP32_PI = stockBoard('esp32:esp32:esp32doit-devkit-v1', ['Wi-Fi'])
const NANO_ESP32 = stockBoard('esp32:esp32:nano_nora', ['Wi-Fi'])
const ESP32_S3 = stockBoard('esp32:esp32:esp32s3:CDCOnBoot=cdc,USBMode=hwcdc', ['Wi-Fi'])
const ESP32_C3 = stockBoard('esp32:esp32:esp32c3:CDCOnBoot=cdc', ['Wi-Fi'])
const ESP32_S2 = stockBoard('esp32:esp32:esp32s2:CDCOnBoot=cdc', ['Wi-Fi'])
const OPTA = stockBoard('arduino:mbed_opta:opta:split=100_0,security=none', ['Ethernet'])
const D1_MINI = stockBoard('esp8266:esp8266:d1_mini', ['Wi-Fi'])
const UNLISTED = stockBoard('acme:samd:plc1')
const WS3U_14MX = stockBoard('STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX,upload_method=serialMethod')
const FX3U_14M = stockBoard('STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VCTX,upload_method=serialMethod')
const IS_ESP32_PLC21 = stockBoard('industrialshields:esp32:esp32plc:cpu=esp32plc21', ['Wi-Fi'])
const WROOM_WITH_ETHERNET = stockBoard(ESP32_WROOM.platform, ['Ethernet', 'Wi-Fi'])
const WROOM_WITHOUT_INTERFACES = stockBoard(ESP32_WROOM.platform)

/** The limits and lengths of a resolved MQTT profile, without its TLS keys. */
function limitsOf(profile: MqttTargetProfile | undefined) {
  if (!profile) return undefined
  const { tls: _tls, maxTlsConnections: _maxTls, ...limits } = profile
  return limits
}

describe('resolveTargetCapabilities — MQTT client', () => {
  it.each<[string, string, boolean, number]>([
    ['Runtime v4', 'openplc-compiler', true, 16],
    ['the simulator', 'simulator', false, 0],
  ])(
    'gives %s (compiler %s) the 16 / 16 / 16 / 1024 profile, no payload length, TLS %s on %s connections',
    (_target, compiler, tls, maxTlsConnections) => {
      const caps = resolveTargetCapabilities({ compiler })

      expect(caps.mqttClient).toBe(true)
      expect(caps.mqtt).toEqual({
        maxConnections: 16,
        maxSubscriptionsPerConnection: 16,
        queueDepth: 16,
        maxPayloadBytes: 1024,
        ...LENGTHS,
        tls,
        maxTlsConnections,
      })
    },
  )
})

describe('the MQTT class of a bare-metal board, from its FQBN', () => {
  it.each<[string, SizeClass, number | null, StockBoard]>([
    ['ESP32-WROOM', 'M', 124580, ESP32_WROOM],
    ['Sequent ESP32-Pi', 'M', 124580, SEQUENT_ESP32_PI],
    ['Arduino Nano ESP32', 'L', null, NANO_ESP32],
    ['ESP32-S3', 'L', null, ESP32_S3],
    ['ESP32-C3', 'L', null, ESP32_C3],
    ['ESP32-S2', 'M', null, ESP32_S2],
    ['Arduino Opta', 'L', null, OPTA],
    ['ESP8266 D1 mini', 'S', null, D1_MINI],
    ['the unlisted acme:samd:plc1', 'S', null, UNLISTED],
    ['WS3U-14MX (exact FQBN)', 'M', null, WS3U_14MX],
    ['FX3U-14M', 'S', null, FX3U_14M],
    ['Industrial Shields ESP32 PLC 21', 'M', 124580, IS_ESP32_PLC21],
  ])(
    'gives %s the limits of class %s, static limit %s, with no MQTT key in its stock package',
    (_board, sizeClass, staticLimit, board) => {
      const caps = resolveTargetCapabilities(board)
      const profile = mqttBoardProfile(board)

      expect({
        mqttClient: caps.mqttClient,
        limits: limitsOf(caps.mqtt),
        sizeClass: profile.sizeClass,
        staticLimit: profile.staticLimit,
      }).toEqual({
        mqttClient: true,
        limits: { ...CLASS_LIMITS[sizeClass], ...CLASS_LENGTHS },
        sizeClass,
        staticLimit,
      })
    },
  )
})

describe('the MQTT TLS of a bare-metal board, from the editor allowlist', () => {
  it.each<[string, boolean, number, boolean, StockBoard]>([
    ['ESP32-WROOM', true, 1, true, ESP32_WROOM],
    ['Sequent ESP32-Pi', true, 1, true, SEQUENT_ESP32_PI],
    ['Arduino Nano ESP32', true, 2, true, NANO_ESP32],
    ['ESP32-S3', true, 2, true, ESP32_S3],
    ['the single-core ESP32-C3', false, 0, false, ESP32_C3],
    ['Arduino Opta', false, 0, false, OPTA],
    ['ESP8266 D1 mini', false, 0, false, D1_MINI],
    ['the unlisted acme:samd:plc1', false, 0, false, UNLISTED],
    ['an ESP32-WROOM listing Ethernet', false, 0, false, WROOM_WITH_ETHERNET],
    ['an ESP32-WROOM listing no network interface', false, 0, false, WROOM_WITHOUT_INTERFACES],
    ['Industrial Shields ESP32 PLC 21 (core industrialshields:esp32)', false, 0, false, IS_ESP32_PLC21],
  ])(
    'gives %s TLS %s on %s connections, and the certificate list shown %s',
    (_board, tls, maxTlsConnections, shown, board) => {
      const caps = resolveTargetCapabilities(board)

      expect({
        tls: caps.mqtt?.tls,
        maxTlsConnections: caps.mqtt?.maxTlsConnections,
        shown: showsProjectCertificates(caps),
      }).toEqual({ tls, maxTlsConnections, shown })
    },
  )
})

describe('MQTT values a board package declares', () => {
  it('are accepted by the manifest schema and ignored: the ESP32-WROOM keeps MQTT and its class M profile with TLS', () => {
    const declaredMqtt = { stringLength: 64, maxSubscriptionsPerConnection: 3, tls: false, bogus: 'x' }
    const declared = { pinMapping: true, mqttClient: false, mqtt: declaredMqtt }
    const manifest = {
      formatVersion: '1.0',
      package: { id: 'vendor.esp32', name: 'ESP32', version: '1.0.0' },
      devices: [
        {
          id: 'esp32-wroom',
          name: 'ESP32-WROOM',
          target: { type: 'arduino-cli', core: ESP32_WROOM.core, platform: ESP32_WROOM.platform },
          capabilities: declared,
        },
      ],
    }

    const parsed = PackageManifestSchema.safeParse(manifest)
    const caps = resolveTargetCapabilities({ ...ESP32_WROOM, capabilities: declared })

    expect({
      parsed: parsed.success,
      mqttClient: caps.mqttClient,
      stringLength: caps.mqtt?.stringLength,
      maxSubscriptionsPerConnection: caps.mqtt?.maxSubscriptionsPerConnection,
      tls: caps.mqtt?.tls,
    }).toEqual({ parsed: true, mqttClient: true, stringLength: 254, maxSubscriptionsPerConnection: 4, tls: true })
  })
})
