/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PLC_PROVIDED_HEADERS } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { libraryUnit } from '../library-unit'
import { loadStrucpp } from '../strucpp-runtime'

const LIBS = join(process.cwd(), 'node_modules', 'strucpp', 'libs')

describe('libraryUnit', () => {
  it('gives no unit, and no error, for a library with no code of its own', () => {
    const archive = loadStrucpp().loadStlibFromString(
      readFileSync(join(LIBS, 'iec-std-functions.stlib'), 'utf8'),
      'iec-std-functions',
    )
    expect(libraryUnit(archive, [], { dir: 'simlib', providedHeaders: PLC_PROVIDED_HEADERS })).toEqual({
      ok: true,
      unit: null,
    })
  })
})
