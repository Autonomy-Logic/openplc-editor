/**
 * Headers a PLC build provides to library code, by target capability: every PLC build provides `PLC_PROVIDED_HEADERS`,
 * and a target declaring a capability also provides that capability's header at its API version.
 */
import { PLC_PROVIDED_HEADERS, type ProvidedHeader } from '../hmi/widget-libraries'
import { MQTT_API_VERSION, MQTT_HEADER } from '../mqtt/api-version'
import type { TargetCapabilities } from '../target-capabilities/types'

/** A target capability whose builds provide a header to library code. */
type HeaderCapability = 'mqttClient'

/** The header each capability provides, with its API version. */
const CAPABILITY_HEADERS: ReadonlyArray<{ capability: HeaderCapability; header: ProvidedHeader }> = [
  { capability: 'mqttClient', header: { name: MQTT_HEADER, version: String(MQTT_API_VERSION) } },
]

/** Headers a PLC build for a target with `capabilities` provides: `PLC_PROVIDED_HEADERS`, then one per capability on. */
export function plcProvidedHeaders(
  capabilities: Pick<TargetCapabilities, HeaderCapability>,
): readonly ProvidedHeader[] {
  return [
    ...PLC_PROVIDED_HEADERS,
    ...CAPABILITY_HEADERS.filter((row) => capabilities[row.capability] === true).map((row) => row.header),
  ]
}

/** Headers some PLC build provides: `PLC_PROVIDED_HEADERS` and the header of every capability. */
export function anyPlcProvidedHeaders(): readonly ProvidedHeader[] {
  return [...PLC_PROVIDED_HEADERS, ...CAPABILITY_HEADERS.map((row) => row.header)]
}
