import type { SystemLibrary } from '@root/middleware/shared/ports/library-types'

import { stlibToSystemLibrary } from '../../stlib-to-system-library'
import { structArchive } from './library-structs'

/** A manifest enumeration member, with its value as written when it declares one. */
export function manifestMember(name: string, value?: string) {
  return value === undefined ? { name } : { name, value }
}

/** A manifest ENUM entry with its `members` as an archive records them, valid or not. */
export function manifestEnum(name: string, members: readonly unknown[]) {
  return { name, kind: 'enum' as const, members }
}

/** An installed library declaring the enumerated type `E_MODE` with `STOP := 1` then `RUN := 0`. */
export const ENUM_LIBRARY: SystemLibrary = stlibToSystemLibrary(
  structArchive('enum-lib', [manifestEnum('E_MODE', [manifestMember('STOP', '1'), manifestMember('RUN', '0')])]),
)

/** The members `E_MODE` carries in the debugger, each with its declared value. */
export const E_MODE_MEMBERS = [
  { name: 'STOP', value: 1 },
  { name: 'RUN', value: 0 },
]
