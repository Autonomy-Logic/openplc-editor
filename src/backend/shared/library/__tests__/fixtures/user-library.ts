/** User library archives for tests, compiled with the installed STruC++ as a library project's build would. */
import type { StlibArchive } from 'strucpp'

import { isRequirementArchive } from '../../../../../middleware/shared/utils/library/pou-requirements'
import { loadStrucpp } from '../../strucpp-runtime'

/**
 * The archive of the library `name`, version 1.0.0, compiled from `source` against `dependencies` (archives,
 * verbatim). Throws when STruC++ reports an error.
 */
export function compileUserLibrary(name: string, source: string, dependencies: readonly unknown[] = []): StlibArchive {
  const strucpp = loadStrucpp()
  const built = strucpp.compileStlib([{ fileName: `${name}.st`, source }], {
    name,
    version: '1.0.0',
    namespace: name.replace(/[^A-Za-z0-9_]/g, '_'),
    dependencies: dependencies
      .filter(isRequirementArchive)
      .map((archive) => strucpp.loadStlibFromString(JSON.stringify(archive), archive.manifest.name)),
  })
  if (built.errors.length > 0) throw new Error(built.errors.map((e) => e.message).join('\n'))
  return structuredClone(built.archive)
}

/** `archive` declaring each of `libraries` (archives, verbatim) as a dependency, at its version, and nothing else. */
export function declaring(archive: StlibArchive, libraries: readonly unknown[]): StlibArchive {
  return {
    ...archive,
    dependencies: libraries
      .filter(isRequirementArchive)
      .map((library) => ({ name: library.manifest.name, version: library.manifest.version })),
  }
}
