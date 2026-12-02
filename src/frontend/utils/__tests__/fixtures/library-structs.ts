import type { StlibArchiveDTO } from '@root/middleware/shared/ports/library-port'
import type { SystemLibrary } from '@root/middleware/shared/ports/library-types'
import type { PLCDataType } from '@root/middleware/shared/ports/types'

import { stlibToSystemLibrary } from '../../stlib-to-system-library'

type ManifestType = StlibArchiveDTO['manifest']['types'][number]
type ManifestFunctionBlock = StlibArchiveDTO['manifest']['functionBlocks'][number]

/** A manifest STRUCT entry with its `fields` as an archive records them, valid or not. */
export function manifestStruct(name: string, fields: readonly unknown[]) {
  return { name, kind: 'struct' as const, fields }
}

/** A manifest struct field of a plain (non-array) type. */
export function manifestField(name: string, type: string) {
  return { name, type }
}

/** A `.stlib` archive named `name` holding `types` and `functionBlocks`. */
export function structArchive(
  name: string,
  types: ManifestType[],
  functionBlocks: ManifestFunctionBlock[] = [],
): StlibArchiveDTO {
  return {
    manifest: { name, version: '1.0.0', namespace: name, isBuiltin: false, functions: [], functionBlocks, types },
  }
}

/**
 * An installed library with STRUCT types: `ST_A` (X, Y : INT), `FB_A` with output `O : ST_A`, the self-referencing
 * `ST_LOOP`, the indirect cycle `ST_P` / `ST_Q`, and `ST_PAIR` with two `ST_A` fields.
 */
export const STRUCT_LIBRARY: SystemLibrary = stlibToSystemLibrary(
  structArchive(
    'struct-lib',
    [
      manifestStruct('ST_A', [manifestField('X', 'INT'), manifestField('Y', 'INT')]),
      manifestStruct('ST_LOOP', [manifestField('V', 'INT'), manifestField('NEXT', 'ST_LOOP')]),
      manifestStruct('ST_P', [manifestField('Q', 'ST_Q')]),
      manifestStruct('ST_Q', [manifestField('P', 'ST_P')]),
      manifestStruct('ST_PAIR', [manifestField('LEFT', 'ST_A'), manifestField('RIGHT', 'ST_A')]),
    ],
    [{ name: 'FB_A', inputs: [], outputs: [{ name: 'O', type: 'ST_A' }], inouts: [] }],
  ),
)

/** A project STRUCT `S_WRAP` whose field `INNER` is the library struct `ST_A`. */
export const WRAPPER_STRUCT: PLCDataType = {
  name: 'S_WRAP',
  derivation: 'structure',
  variable: [{ name: 'INNER', type: { definition: 'user-data-type', value: 'ST_A' } }],
}
