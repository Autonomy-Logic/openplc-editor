/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { StlibArchive } from 'strucpp'

import { PLC_PROVIDED_HEADERS } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { libraryCodeParts, libraryPartFileName, libraryPartIndex } from '../library-code-parts'
import { libraryUnit } from '../library-unit'
import { loadStrucpp } from '../strucpp-runtime'

const LIBS = join(process.cwd(), 'node_modules', 'strucpp', 'libs')

function oscat(): { archive: StlibArchive; content: string } {
  const archive = loadStrucpp().loadStlibFromString(
    readFileSync(join(LIBS, 'oscat-basic.stlib'), 'utf8'),
    'oscat-basic',
  )
  const built = libraryUnit(archive, [], { dir: 'lib', providedHeaders: PLC_PROVIDED_HEADERS })
  if (!built.ok || !built.unit) throw new Error('oscat-basic gave no unit')
  return { archive, content: built.unit.files[built.unit.source] }
}

const codeChunks = (archive: StlibArchive) => (archive.chunks ?? []).filter((c) => c.cpp.length > 0)

describe('libraryCodeParts', () => {
  const { archive, content } = oscat()
  const total = codeChunks(archive)
    .filter((c) => content.includes(c.cpp))
    .reduce((sum, c) => sum + c.cpp.length, 0)

  it('keeps a library that fits one part whole', () => {
    expect(libraryCodeParts('lib_oscat_basic.cpp', content, archive, total)).toBeNull()
  })

  it('puts every code chunk in exactly one part, each part opening and closing like the whole file', () => {
    const parts = libraryCodeParts('lib_oscat_basic.cpp', content, archive, Math.ceil(total / 5))
    if (!parts) throw new Error('no parts')
    const names = Object.keys(parts)
    expect(names.length).toBeGreaterThan(1)
    expect(names.length).toBeLessThanOrEqual(8)
    for (const name of names) expect(name).toMatch(/^lib_oscat_basic__part\d+\.cpp$/)
    const opening = content.slice(0, content.indexOf(codeChunks(archive)[0].cpp))
    for (const text of Object.values(parts)) {
      expect(text.startsWith(opening)).toBe(true)
      expect(text.trimEnd().endsWith('}  // namespace strucpp')).toBe(true)
    }
    for (const chunk of codeChunks(archive).filter((c) => content.includes(c.cpp))) {
      const holders = Object.values(parts).filter((text) => text.includes(chunk.cpp))
      expect(holders.length).toBeGreaterThanOrEqual(1)
    }
    const partBodies = Object.values(parts).reduce((sum, text) => sum + text.length - opening.length, 0)
    expect(partBodies).toBeLessThan(content.length + names.length * 64)
  })

  it('changes only the part of an edited chunk', () => {
    const budget = Math.ceil(total / 5)
    const before = libraryCodeParts('lib_oscat_basic.cpp', content, archive, budget)
    const [target] = codeChunks(archive).filter((c) => content.includes(c.cpp))
    const edited = `${target.cpp}// edited\n`
    const changedArchive: StlibArchive = {
      ...archive,
      chunks: (archive.chunks ?? []).map((c) => (c === target ? { ...c, cpp: edited } : c)),
    }
    const changedContent = content.replace(target.cpp, edited)
    const after = libraryCodeParts('lib_oscat_basic.cpp', changedContent, changedArchive, budget)
    if (!before || !after) throw new Error('no parts')
    expect(Object.keys(after)).toEqual(Object.keys(before))
    const changed = Object.keys(before).filter((name) => before[name] !== after[name])
    expect(changed).toHaveLength(1)
    expect(after[changed[0]]).toContain('// edited')
  })

  it('keeps a file that is not exactly the archive code', () => {
    expect(libraryCodeParts('lib_oscat_basic.cpp', `${content}\nint extra;\n`, archive, 1024)).toBeNull()
    const [, second] = codeChunks(archive).filter((c) => content.includes(c.cpp))
    const between = content.replace(second.cpp, `int extra;\n${second.cpp}`)
    expect(libraryCodeParts('lib_oscat_basic.cpp', between, archive, 1024)).toBeNull()
  })

  it('names parts as library files of the same library, with their index', () => {
    expect(libraryPartFileName('lib_oscat_basic.cpp', 3)).toBe('lib_oscat_basic__part3.cpp')
    expect(libraryPartIndex('lib_oscat_basic__part3.cpp')).toBe(3)
    expect(libraryPartIndex('lib_oscat_basic.cpp')).toBeUndefined()
  })
})
