/**
 * The MQTT library STruC++ bundles (`libs/mqtt.stlib`): the four MQTT client function blocks, their STRINGs sized by
 * the build's length constants. Every PLC build compiles against it; it is never listed in a project and never removed.
 */
import type { ProvidedHeader } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { libraryPouRequirements, unusablePous } from '../../../../middleware/shared/utils/library/pou-requirements'
import { plcProvidedHeaders } from '../../../../middleware/shared/utils/library/provided-headers'
import { MQTT_HEADER } from '../../../../middleware/shared/utils/mqtt/api-version'
import { mqttLibraryConstants } from '../../../../middleware/shared/utils/mqtt/library-lengths'
import type { TargetCapabilities } from '../../../../middleware/shared/utils/target-capabilities'
import type { ProgramBuildDiagnostic } from '../../library/program-build-pipeline'

/** The library's name, as its manifest and the library tree give it. */
export const MQTT_LIBRARY_NAME = 'MQTT'

const isNamed = (archive: unknown, name: string): boolean =>
  typeof archive === 'object' &&
  archive !== null &&
  'manifest' in archive &&
  typeof archive.manifest === 'object' &&
  archive.manifest !== null &&
  'name' in archive.manifest &&
  archive.manifest.name === name

/** A PLC build's library archives, the headers it provides to their code and the constants it compiles with. */
export interface PlcBuildLibraries {
  archives: unknown[]
  providedHeaders: readonly ProvidedHeader[]
  /** The MQTT library's archive among `archives`. */
  mqtt: unknown
  /** The MQTT library's length constants for the target (`mqttLibraryConstants`). */
  globalConstants: Readonly<Record<string, number>>
}

/**
 * The libraries a PLC build for a target with `capabilities` compiles against: `archives`, which hold the bundled
 * MQTT library; the headers the target provides (`plcProvidedHeaders`); and the MQTT library's length constants for
 * the target's MQTT profile. Throws when `archives` holds no MQTT library.
 */
export function plcBuildLibraries(
  archives: readonly unknown[],
  capabilities: Pick<TargetCapabilities, 'mqtt' | 'mqttClient'>,
): PlcBuildLibraries {
  const mqtt = archives.find((archive) => isNamed(archive, MQTT_LIBRARY_NAME))
  if (mqtt === undefined) throw new Error(`The ${MQTT_LIBRARY_NAME} library is missing from this installation`)
  return {
    archives: [...archives],
    providedHeaders: plcProvidedHeaders(capabilities),
    mqtt,
    globalConstants: mqttLibraryConstants(capabilities.mqtt),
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
