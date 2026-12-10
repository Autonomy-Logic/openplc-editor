/**
 * The embedded MQTT library: the four MQTT client function blocks, compiled in-process from sources generated with a
 * target's string lengths. Every PLC build compiles against it; it is never listed in a project and never removed.
 */
import type { StlibArchiveDTO } from '../../../../middleware/shared/ports/library-port'
import type { ProvidedHeader } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { libraryPouRequirements, unusablePous } from '../../../../middleware/shared/utils/library/pou-requirements'
import { plcProvidedHeaders } from '../../../../middleware/shared/utils/library/provided-headers'
import { MQTT_API_VERSION, MQTT_HEADER } from '../../../../middleware/shared/utils/mqtt/api-version'
import { DEFAULT_MQTT_PROFILE, type TargetCapabilities } from '../../../../middleware/shared/utils/target-capabilities'
import { compileStlib } from '../../library/compile-stlib'
import type { ProgramBuildDiagnostic } from '../../library/program-build-pipeline'
import { isStlibArchiveDTO } from '../../library/stlib-archive-json'
import { loadStrucpp } from '../../library/strucpp-runtime'
import { ContentHash } from '../../wasm-toolchain/content-hash'
import type { MqttLibraryLengths } from './blocks'
import { mqttLibrarySources } from './sources'

export type { MqttLibraryLengths } from './blocks'
export { mqttBlockDocumentation, mqttLibrarySources } from './sources'

/** The library's name, as its manifest and the library tree give it. */
export const MQTT_LIBRARY_NAME = 'MQTT'

/** The library's version: the MQTT client API version it is built against, as `<api>.0.0`. */
export const MQTT_LIBRARY_VERSION = `${MQTT_API_VERSION}.0.0`

/** Archives compiled in this process, by length set, API version, STruC++ version and sources hash. */
const archives = new Map<string, unknown>()

/**
 * The library's archive for `lengths`, as `compileStlib` produced it: compiled once per length set, MQTT client API
 * version, STruC++ version and generated sources, then the same object. Throws naming STruC++'s first error.
 */
export function mqttLibraryArchive(lengths: MqttLibraryLengths): unknown {
  const sources = mqttLibrarySources(lengths)
  const hash = new ContentHash()
  for (const source of sources)
    hash
      .update(source.fileName)
      .update(source.source)
      .update(source.documentation ?? '')
  const key = [
    lengths.stringLength,
    lengths.payloadLength,
    lengths.privateKeyLength,
    MQTT_API_VERSION,
    loadStrucpp().getVersion(),
    hash.digest(),
  ].join('|')
  const cached = archives.get(key)
  if (cached !== undefined) return cached
  const result = compileStlib(sources, {
    name: MQTT_LIBRARY_NAME,
    version: MQTT_LIBRARY_VERSION,
    namespace: 'openplc_mqtt',
    headers: [{ name: MQTT_HEADER, version: String(MQTT_API_VERSION) }],
  })
  if (!result.success || result.archive === undefined) {
    const first = result.errors?.[0]
    throw new Error(
      `The MQTT library did not compile: ${first ? `${first.file ?? ''}:${first.line ?? 0}: ${first.message}` : 'no archive'}`,
    )
  }
  archives.set(key, result.archive)
  return result.archive
}

/**
 * The string lengths the MQTT blocks take on a target, from its MQTT profile or the default profile without one: the
 * profile's `stringLength` and `privateKeyLength`, and a payload length of `maxPayloadBytes` + 1.
 */
export function mqttLibraryLengths(capabilities: Pick<TargetCapabilities, 'mqtt'>): MqttLibraryLengths {
  const { stringLength, maxPayloadBytes, privateKeyLength } = capabilities.mqtt ?? DEFAULT_MQTT_PROFILE
  return { stringLength, payloadLength: maxPayloadBytes + 1, privateKeyLength }
}

/**
 * The embedded libraries as the library pool lists them, beside the bundled ones: the MQTT library for the default
 * length set. A build replaces it with the archive for its target (`plcBuildLibraries`).
 */
export function embeddedLibraryArchives(): StlibArchiveDTO[] {
  const archive = mqttLibraryArchive(mqttLibraryLengths({}))
  if (!isStlibArchiveDTO(archive)) throw new Error('The MQTT library archive does not have the shape of a library')
  return [archive]
}

const isNamed = (archive: unknown, name: string): boolean =>
  typeof archive === 'object' &&
  archive !== null &&
  'manifest' in archive &&
  typeof archive.manifest === 'object' &&
  archive.manifest !== null &&
  'name' in archive.manifest &&
  archive.manifest.name === name

/** A PLC build's library archives and the headers it provides to their code, for one target. */
export interface PlcBuildLibraries {
  archives: unknown[]
  providedHeaders: readonly ProvidedHeader[]
  /** The MQTT library's archive among `archives`. */
  mqtt: unknown
}

/**
 * The libraries a PLC build for a target with `capabilities` compiles against: `archives` without any other MQTT
 * archive, then the MQTT library sized for the target; and the headers the target provides (`plcProvidedHeaders`).
 */
export function plcBuildLibraries(
  archives: readonly unknown[],
  capabilities: Pick<TargetCapabilities, 'mqtt' | 'mqttClient'>,
): PlcBuildLibraries {
  const mqtt = mqttLibraryArchive(mqttLibraryLengths(capabilities))
  return {
    archives: [...archives.filter((archive) => !isNamed(archive, MQTT_LIBRARY_NAME)), mqtt],
    providedHeaders: plcProvidedHeaders(capabilities),
    mqtt,
  }
}

const INCLUDES_MQTT_HEADER = new RegExp(`^\\s*#\\s*include\\s*"${MQTT_HEADER.replace('.', '\\.')}"`, 'm')

/** Whether a program's generated files include `openplc_mqtt.h`: its code reaches an MQTT block. */
export function usesMqttClient(generatedFiles: Readonly<Record<string, string>>): boolean {
  return Object.values(generatedFiles).some((content) => INCLUDES_MQTT_HEADER.test(content))
}

/**
 * The refusal of an MQTT block on a target without the MQTT client. A board from a package is asked to be updated to a
 * package version that declares MQTT support.
 */
export function describeMqttBlockUnavailable(block: string, targetName: string, fromPackage: boolean): string {
  return (
    `${block} is not available on ${targetName}.` +
    (fromPackage ? ' Update the board package to a version that declares MQTT support.' : '')
  )
}

/**
 * `diagnostics` of a PLC build with each STruC++ error for an MQTT block the target cannot use (a requirement the build
 * does not meet, as `unusablePous` gives it) replaced by `describeMqttBlockUnavailable`, at the same place.
 */
export function describeUnavailableMqttBlocks(
  diagnostics: readonly ProgramBuildDiagnostic[],
  libraries: PlcBuildLibraries,
  targetName: string,
  fromPackage: boolean,
): ProgramBuildDiagnostic[] {
  const unusable = unusablePous(
    libraryPouRequirements([libraries.mqtt]),
    [MQTT_LIBRARY_NAME],
    libraries.providedHeaders,
  )
  const blockByReason = new Map<string, string>()
  for (const [block, reasons] of unusable.get(MQTT_LIBRARY_NAME) ?? []) {
    for (const reason of reasons) blockByReason.set(reason, block)
  }
  return diagnostics.map((diagnostic) => {
    const block = blockByReason.get(diagnostic.raw.message)
    if (block === undefined) return diagnostic
    const message = describeMqttBlockUnavailable(block, targetName, fromPackage)
    return { formatted: message, raw: { ...diagnostic.raw, message } }
  })
}
