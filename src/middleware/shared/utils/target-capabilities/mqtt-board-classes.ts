/** MQTT size class of a bare-metal board: L from 256 KiB of RAM for program data, M from 64 KiB, S below. */
export type MqttSizeClass = 'S' | 'M' | 'L'

/** A row of the board table: the board's size class and, when the toolchain overstates it, its static RAM limit in bytes. */
export interface MqttBoardClassRow {
  readonly sizeClass: MqttSizeClass
  readonly staticLimit?: number
}

/** Static RAM a classic ESP32 holds for program data, in bytes, below the figure its toolchain reports. */
const CLASSIC_ESP32_STATIC_LIMIT = 124580

const CLASSIC_ESP32: MqttBoardClassRow = { sizeClass: 'M', staticLimit: CLASSIC_ESP32_STATIC_LIMIT }
const CLASS_M: MqttBoardClassRow = { sizeClass: 'M' }
const CLASS_L: MqttBoardClassRow = { sizeClass: 'L' }
const CLASS_S: MqttBoardClassRow = { sizeClass: 'S' }

/** Keyed by an exact FQBN, a `vendor:arch:board` prefix or a `vendor:arch` prefix. */
export const MQTT_BOARD_CLASSES: Readonly<Record<string, MqttBoardClassRow>> = {
  'esp32:esp32:esp32': CLASSIC_ESP32,
  'esp32:esp32:esp32wrover': CLASSIC_ESP32,
  'esp32:esp32:esp32doit-devkit-v1': CLASSIC_ESP32,
  'industrialshields:esp32': CLASSIC_ESP32,
  'esp32:esp32:esp32s3': CLASS_L,
  'esp32:esp32:nano_nora': CLASS_L,
  'esp32:esp32:esp32c3': CLASS_L,
  'esp32:esp32:esp32c6': CLASS_L,
  'esp32:esp32:esp32s2': CLASS_S,
  'arduino:mbed_edge': CLASS_L,
  'arduino:mbed_giga': CLASS_L,
  'arduino:mbed_nano': CLASS_L,
  'arduino:mbed_opta': CLASS_L,
  'arduino:mbed_portenta': CLASS_L,
  'rp2040:rp2040': CLASS_L,
  'FACTS:samd:P1AM-200': CLASS_L,
  'arduino:zephyr:unoq': CLASS_L,
  'STMicroelectronics:stm32:GenF4': CLASS_M,
  'STMicroelectronics:stm32:Nucleo_144': CLASS_M,
  'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX,upload_method=serialMethod': CLASS_M,
  'autonomylogic:tm4c:logo8': CLASS_M,
  'autonomylogic:sam': CLASS_M,
  'esp8266:esp8266': CLASS_S,
}

/** FQBN board ids (third segment) of the dual-core `esp32:esp32` boards that may use TLS. */
export const MQTT_TLS_BOARD_IDS: ReadonlySet<string> = new Set([
  'esp32',
  'esp32wrover',
  'esp32doit-devkit-v1',
  'esp32s3',
  'nano_nora',
])
