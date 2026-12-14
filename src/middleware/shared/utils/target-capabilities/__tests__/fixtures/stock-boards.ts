/** A bare-metal board as a stock package manifest resolves it: no capability block and no MQTT key. */
export interface StockBoard {
  compiler: 'arduino-cli'
  vpp: true
  core: string
  platform: string
  networkInterfaces?: string[]
}

/** The stock board with FQBN `platform`, its core the FQBN's first two segments, and `networkInterfaces` when given. */
export function stockBoard(platform: string, networkInterfaces?: string[]): StockBoard {
  return {
    compiler: 'arduino-cli',
    vpp: true,
    core: platform.split(':').slice(0, 2).join(':'),
    platform,
    ...(networkInterfaces ? { networkInterfaces } : {}),
  }
}

/** ESP32-WROOM as its stock package writes it: the classic ESP32 FQBN with an upload option, Wi-Fi only. */
export const ESP32_WROOM = stockBoard('esp32:esp32:esp32:UploadSpeed=230400', ['Wi-Fi'])
