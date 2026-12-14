import { staticRamOverflowBytes, staticRamUsage } from '../../hmi/firmware/ram-overflow'

/** RAM figure, in bytes, from which a board's free RAM is no longer checked. */
export const MQTT_MARGIN_BAND_BYTES = 131072
/** Least RAM, in bytes, an MQTT build leaves free on a board under `MQTT_MARGIN_BAND_BYTES`. */
export const MQTT_MIN_FREE_BYTES = 8192
/** Least share of the RAM figure an MQTT build leaves free on a board under `MQTT_MARGIN_BAND_BYTES`. */
export const MQTT_MIN_FREE_SHARE = 0.25

/** The refusal of an MQTT build whose static data is `over` bytes over `boardName`'s RAM; 0 leaves the amount out. */
function overflowMessage(over: number, boardName: string, withHmi: boolean): string {
  const amount = over > 0 ? ` (${over} bytes over)` : ''
  return withHmi
    ? `The program's HMI screens and MQTT blocks do not fit in ${boardName}'s RAM${amount}. Use fewer screens or MQTT blocks, or a board with more memory.`
    : `The program and its MQTT blocks do not fit in ${boardName}'s RAM${amount}. Use fewer MQTT blocks, or a board with more memory.`
}

/** What to tell the user when a failed build using the MQTT blocks ran out of static RAM; null when the output shows no overflow. */
export function mqttRamOverflowMessage(output: string, boardName: string, withHmi: boolean): string | null {
  const over = staticRamOverflowBytes(output)
  return over === null ? null : overflowMessage(over, boardName, withHmi)
}

/**
 * The refusal of a successful build using the MQTT blocks on a board under `MQTT_MARGIN_BAND_BYTES` that leaves less
 * free RAM than the larger of `MQTT_MIN_FREE_SHARE` of the RAM figure and `MQTT_MIN_FREE_BYTES`, or whose static data is
 * over the figure. The figure is `staticLimit`, else the size report's maximum. Null when the build passes or the
 * output has no size report.
 */
export function mqttRamMarginMessage(output: string, boardName: string, staticLimit: number | null): string | null {
  const usage = staticRamUsage(output)
  if (usage === null) return null
  const figure = staticLimit ?? usage.maximumBytes
  if (figure >= MQTT_MARGIN_BAND_BYTES) return null
  if (usage.usedBytes > figure) return overflowMessage(usage.usedBytes - figure, boardName, false)
  const free = figure - usage.usedBytes
  const needed = Math.max(Math.ceil(figure * MQTT_MIN_FREE_SHARE), MQTT_MIN_FREE_BYTES)
  if (free >= needed) return null
  return (
    `The program and its MQTT blocks leave ${free} bytes of ${boardName}'s RAM free; at least ${needed} bytes must ` +
    'stay free for the stack and heap. Use fewer MQTT blocks, or a board with more memory.'
  )
}
