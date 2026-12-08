/** The IEC libraries STruC++ bundles, for tests that build programs with the real compiler. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The bundled IEC archives every program build gets, without the opt-in OSCAT and motion libraries. */
const IEC_LIBRARIES = ['iec-standard-fb.stlib', 'additional-function-blocks.stlib', 'iec-std-functions.stlib']

/** The bundled IEC archives from `node_modules/strucpp/libs`, parsed, verbatim. */
export function bundledIecLibraries(): unknown[] {
  const dir = join(process.cwd(), 'node_modules', 'strucpp', 'libs')
  return IEC_LIBRARIES.map((file): unknown => JSON.parse(readFileSync(join(dir, file), 'utf8')))
}
