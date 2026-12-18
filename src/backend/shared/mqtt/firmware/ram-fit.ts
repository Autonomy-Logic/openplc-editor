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

/** A build's static RAM against its figure: free bytes (negative when over) and the free bytes the margin asks for. */
export interface MqttRamFit {
  figureBytes: number
  usedBytes: number
  freeBytes: number
  /** Free bytes a board under `MQTT_MARGIN_BAND_BYTES` must keep; null from that figure up. */
  neededBytes: number | null
}

/**
 * The static RAM fit of a build from its size report. The figure is `staticLimit`, else the report's maximum; the
 * needed bytes are the larger of `MQTT_MIN_FREE_SHARE` of the figure and `MQTT_MIN_FREE_BYTES` under
 * `MQTT_MARGIN_BAND_BYTES`. Null when the output has no size report.
 */
export function mqttRamFit(output: string, staticLimit: number | null): MqttRamFit | null {
  const usage = staticRamUsage(output)
  if (usage === null) return null
  const figureBytes = staticLimit ?? usage.maximumBytes
  const neededBytes =
    figureBytes < MQTT_MARGIN_BAND_BYTES
      ? Math.max(Math.ceil(figureBytes * MQTT_MIN_FREE_SHARE), MQTT_MIN_FREE_BYTES)
      : null
  return { figureBytes, usedBytes: usage.usedBytes, freeBytes: figureBytes - usage.usedBytes, neededBytes }
}

/**
 * The refusal of a successful build using the MQTT blocks on a board under `MQTT_MARGIN_BAND_BYTES` that leaves less
 * free RAM than `mqttRamFit` asks for, or whose static data is over the figure. Null when the build passes or the
 * output has no size report.
 */
export function mqttRamMarginMessage(output: string, boardName: string, staticLimit: number | null): string | null {
  const fit = mqttRamFit(output, staticLimit)
  if (fit === null || fit.neededBytes === null) return null
  if (fit.freeBytes < 0) return overflowMessage(-fit.freeBytes, boardName, false)
  if (fit.freeBytes >= fit.neededBytes) return null
  return (
    `The program and its MQTT blocks leave ${fit.freeBytes} bytes of ${boardName}'s RAM free; at least ` +
    `${fit.neededBytes} bytes must stay free for the stack and heap. Use fewer MQTT blocks, or a board with more memory.`
  )
}
