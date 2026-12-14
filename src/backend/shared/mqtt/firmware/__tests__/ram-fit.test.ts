import { mqttRamMarginMessage, mqttRamOverflowMessage } from '../ram-fit'
import { AVR_FLASH_FIRST } from './fixtures/toolchain-output'

/** arduino-cli's size report for a build whose static data uses `used` of `maximum` bytes. */
function sizeReport(used: number, maximum: number): string {
  const percent = Math.round((used * 100) / maximum)
  return [
    'Sketch uses 251234 bytes (19%) of program storage space. Maximum is 1310720 bytes.',
    `Global variables use ${used} bytes (${percent}%) of dynamic memory, leaving ${maximum - used} bytes for local variables. Maximum is ${maximum} bytes.`,
  ].join('\n')
}

/** The ESP8266 core's own RAM report for static data of `used` of `maximum` bytes, with its segment lines. */
function esp8266Report(used: number, maximum: number): string {
  const percent = Math.round((used * 100) / maximum)
  return [
    `. Variables and constants in RAM (global, static), used ${used} / ${maximum} bytes (${percent}%)`,
    '║   SEGMENT  BYTES    DESCRIPTION',
    '╠══ DATA     1512     initialized variables',
    '╠══ RODATA   2992     constants       ',
    `╚══ BSS      ${used - 1512 - 2992}    zeroed variables`,
    '. Instruction RAM (IRAM_ATTR, ICACHE_RAM_ATTR), used 60327 / 65536 bytes (92%)',
  ].join('\n')
}

/** arduino-cli's AVR output for static data of 2500 bytes in 2048. */
const AVR_NOT_ENOUGH_MEMORY = [
  'Sketch uses 21062 bytes (65%) of program storage space. Maximum is 32256 bytes.',
  'Global variables use 2500 bytes (122%) of dynamic memory, leaving -452 bytes for local variables. Maximum is 2048 bytes.',
  'Not enough memory; see https://support.arduino.cc/hc/en-us/articles/360013825179 for tips on reducing your footprint.',
  'data section exceeds available space in board',
].join('\n')

/** GNU ld's output for an ESP32 build whose static data overflows `dram0_0_seg`. */
const ESP32_DRAM_OVERFLOW = [
  "/home/u/.arduino15/packages/esp32/tools/esp-x32/2511/bin/../lib/gcc/xtensa-esp-elf/14.2.0/../../../../xtensa-esp-elf/bin/ld: Baremetal.ino.elf section `.dram0.bss' will not fit in region `dram0_0_seg'",
  "/home/u/.arduino15/packages/esp32/tools/esp-x32/2511/bin/../lib/gcc/xtensa-esp-elf/14.2.0/../../../../xtensa-esp-elf/bin/ld: region `dram0_0_seg' overflowed by 158592 bytes",
  'collect2: error: ld returned 1 exit status',
].join('\n')

/** `count` as a whole number in a message, quoted or not, with no digit separator. */
const figure = (count: number): RegExp => new RegExp(`(?<![\\d,.])${count}(?![\\d]|[,.]\\d)`)

/** A refusal naming MQTT, `board` and every figure in `counts`. */
function namesAll(message: string | null, board: string, counts: number[]): boolean {
  if (message === null) return false
  return /\bMQTT\b/.test(message) && message.includes(board) && counts.every((count) => figure(count).test(message))
}

/** What a refusal must name: the figures, and the bytes over when it is an overflow. */
interface Refusal {
  figures: number[]
  bytesOver?: number
}

/** Whether `message` says `count` bytes over. */
const saysBytesOver = (message: string | null, count: number): boolean =>
  new RegExp(`(?<!\\d)${count}[\`'"]? bytes over`).test(message ?? '')

describe('mqttRamMarginMessage', () => {
  it.each<[string, string, number | null, string, Refusal | null]>([
    ['8000 free of 32768', 'Arduino Uno R4 Minima', null, sizeReport(24768, 32768), { figures: [8000, 8192] }],
    ['10132 free of 32768', 'Arduino Uno R4 Minima', null, sizeReport(22636, 32768), null],
    ['6000 free of 20480', 'Bluepill F103CB', null, sizeReport(14480, 20480), { figures: [6000, 8192] }],
    [
      '31000 free of the 124580 static limit',
      'ESP32-WROOM',
      124580,
      sizeReport(93580, 327680),
      { figures: [31000, 31145] },
    ],
    ['31145 free of the 124580 static limit', 'ESP32-WROOM', 124580, sizeReport(93435, 327680), null],
    ['46444 free of the 124580 static limit', 'ESP32-WROOM', 124580, sizeReport(78136, 327680), null],
    [
      '130000 used over the 124580 static limit',
      'ESP32-WROOM',
      124580,
      sizeReport(130000, 327680),
      { figures: [5420], bytesOver: 5420 },
    ],
    ['52356 free of 523624, at least 128 KiB', 'Arduino Opta', null, sizeReport(471262, 523624), null],
    ['no size report', 'ESP32-WROOM', 124580, 'Compiling sketch...\nLinking everything together...', null],
    [
      "18192 free of 80192 in the ESP8266 core's report",
      'ESP8266 D1 mini',
      null,
      esp8266Report(62000, 80192),
      { figures: [18192, 20048] },
    ],
    ["31912 free of 80192 in the ESP8266 core's report", 'ESP8266 D1 mini', null, esp8266Report(48280, 80192), null],
  ])(
    'with %s on %s refuses naming MQTT, the board and its figures, or passes',
    (_case, board, staticLimit, output, refusal) => {
      const message = mqttRamMarginMessage(output, board, staticLimit)

      if (refusal === null) expect(message).toBeNull()
      else
        expect({
          names: namesAll(message, board, refusal.figures),
          bytesOver: refusal.bytesOver === undefined || saysBytesOver(message, refusal.bytesOver),
        }).toEqual({ names: true, bytesOver: true })
    },
  )
})

describe('mqttRamOverflowMessage', () => {
  it.each<[string, string, boolean, number | null, string]>([
    ["arduino-cli's AVR size check", 'Arduino Uno', false, 452, AVR_NOT_ENOUGH_MEMORY],
    ["arduino-cli's AVR output stopped at the flash check", 'Arduino Uno', false, 16055, AVR_FLASH_FIRST],
    ["GNU ld's region overflow", 'ESP32-WROOM', false, 158592, ESP32_DRAM_OVERFLOW],
    ["GNU ld's region overflow", 'ESP32-WROOM', true, 158592, ESP32_DRAM_OVERFLOW],
    ['a clean output', 'Arduino Uno R4 Minima', false, null, sizeReport(24768, 32768)],
  ])(
    'reads %s on %s, HMI %s, as a refusal naming MQTT, the board and %s bytes over',
    (_case, board, withHmi, over, output) => {
      const message = mqttRamOverflowMessage(output, board, withHmi)

      if (over === null) expect(message).toBeNull()
      else
        expect({
          names: namesAll(message, board, [over]),
          bytesOver: saysBytesOver(message, over),
          hmi: /\bHMI\b/.test(message ?? ''),
        }).toEqual({ names: true, bytesOver: true, hmi: withHmi })
    },
  )
})
