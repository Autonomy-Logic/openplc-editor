/** @jest-environment node */
import type { StlibArchive } from 'strucpp'

import { PLC_PROVIDED_HEADERS } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { namedArchives } from '../../compile/steps/simulator-library-units'
import { libraryUnitPlan } from '../library-unit'
import { compileUserLibrary, declaring } from './fixtures/user-library'

const block = (name: string): string => `FUNCTION_BLOCK ${name}
  VAR_INPUT IN : BOOL; END_VAR
  VAR_OUTPUT Q : BOOL; END_VAR
  Q := IN;
END_FUNCTION_BLOCK
`

/** `archive` with its chunk `chunk` also referencing `name` of `library`. */
function referencing(archive: StlibArchive, chunk: string, library: string, name: string): StlibArchive {
  return {
    ...archive,
    chunks: archive.chunks.map((c) => (c.name === chunk ? { ...c, deps: [...c.deps, { library, name }] } : c)),
  }
}

describe('libraryUnitPlan', () => {
  it('plans two libraries that reference each other once each and nothing outside the build libraries', () => {
    const a = compileUserLibrary('lib-a', `${block('BlockA')}\n${block('OutsideA')}`)
    const b = compileUserLibrary('lib-b', block('BlockB'))
    const libA = referencing(
      referencing(declaring(a, [b]), 'BLOCKA', 'lib-b', 'BLOCKB'),
      'OUTSIDEA',
      'lib-missing',
      'GONE',
    )
    const libB = referencing(declaring(b, [a]), 'BLOCKB', 'lib-a', 'BLOCKA')
    const plan = libraryUnitPlan(new Set(['lib-a']), namedArchives([libA, libB]), PLC_PROVIDED_HEADERS)
    expect(plan.map((p) => [p.library.name, p.context.map((c) => c.name)])).toEqual([
      ['lib-a', ['lib-b']],
      ['lib-b', ['lib-a']],
    ])
  })
})
