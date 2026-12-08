/** The dependencies a built library declares, against the real strucpp: exactly the archives the build passes. */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

import { libraryBuildFromTranspiledSt } from '../build-pipeline'
import { compileStlib } from '../compile-stlib'
import { __setStrucppRuntimeForTests } from '../strucpp-runtime'

const manifest = { name: 'time_lib', version: '1.0.0', namespace: 'time_lib', extra: {} }

const SOURCE = `FUNCTION_BLOCK Time_Holder
  VAR_INPUT PT : TIME; END_VAR
  VAR_OUTPUT ET : TIME; END_VAR
  ET := PT;
END_FUNCTION_BLOCK
PROGRAM main
  VAR LocalVar : INT; END_VAR
  LocalVar := 3;
END_PROGRAM
`

const nameVersion = (archive: unknown): { name: string; version: string } => {
  const { name, version } = (archive as { manifest: { name: string; version: string } }).manifest
  return { name, version }
}

beforeAll(() => __setStrucppRuntimeForTests(null))

describe('library dependencies', () => {
  it('declares every bundled library and the listed ones, used or not', () => {
    const libsDir = join(process.cwd(), 'node_modules', 'strucpp', 'libs')
    const bundled = readdirSync(libsDir)
      .filter((f) => f.endsWith('.stlib'))
      .sort()
      .map((f): unknown => JSON.parse(readFileSync(join(libsDir, f), 'utf8')))
    const listed = compileStlib(
      [{ fileName: 'listed.st', source: 'FUNCTION Listed_One : INT Listed_One := 1; END_FUNCTION' }],
      { name: 'listed-lib', version: '2.1.0', namespace: 'listed_lib' },
    ).archive
    const archives = [...bundled, listed]

    const res = libraryBuildFromTranspiledSt(
      SOURCE,
      [
        { name: 'Time_Holder', kind: 'FUNCTION_BLOCK' },
        { name: 'main', kind: 'PROGRAM' },
      ],
      manifest,
      { dependencyArchives: archives },
    )

    expect(res.errors).toEqual([])
    expect((res.archive as { dependencies: unknown }).dependencies).toEqual(archives.map(nameVersion))
  })
})
