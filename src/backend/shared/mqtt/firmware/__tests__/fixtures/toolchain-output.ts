/** arduino-cli's real Uno output for an MQTT program over flash and RAM: both size lines, then the flash check stops it. */
export const AVR_FLASH_FIRST = [
  'Sketch uses 45732 bytes (141%) of program storage space. Maximum is 32256 bytes.',
  'Global variables use 18103 bytes (883%) of dynamic memory, leaving -16055 bytes for local variables. Maximum is 2048 bytes.',
  'Sketch too big; see https://support.arduino.cc/hc/en-us/articles/360013825179 for tips on reducing it.',
  'Error during build: text section exceeds available space in board',
].join('\n')
