/** The libraries STruC++ bundles, for tests that build programs with the real compiler. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The bundled archives every program build gets, without the opt-in OSCAT and motion libraries. */
const BUILD_LIBRARIES = [
  'iec-standard-fb.stlib',
  'additional-function-blocks.stlib',
  'iec-std-functions.stlib',
  'mqtt.stlib',
]

/** A bundled archive from `node_modules/strucpp/libs`, parsed, verbatim. */
const bundledArchive = (file: string): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), 'node_modules', 'strucpp', 'libs', file), 'utf8'))

/** The bundled archives every program build gets: the IEC libraries and the MQTT library. */
export function bundledBuildLibraries(): unknown[] {
  return BUILD_LIBRARIES.map(bundledArchive)
}

/** The MQTT library STruC++ bundles, `libs/mqtt.stlib`. */
export function bundledMqttLibrary(): unknown {
  return bundledArchive('mqtt.stlib')
}
