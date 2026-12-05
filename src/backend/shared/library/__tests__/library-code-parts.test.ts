/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { StlibArchive } from 'strucpp'

import { PLC_PROVIDED_HEADERS } from '../../../../middleware/shared/utils/hmi/widget-libraries'
import { libraryCodeParts, libraryHeaderForChunks, libraryPartFileName, libraryPartIndex } from '../library-code-parts'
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

describe('libraryHeaderForChunks', () => {
  const chunk = (name: string, deps: string[] = [], library = 'mine') => ({
    name,
    kind: 'functionBlock',
    header: `class ${name} {\n  int v;\n};`,
    cpp: `void ${name}::run() {}`,
    deps: deps.map((dep) => ({ library, name: dep })),
  })
  const archive = {
    manifest: { name: 'mine' },
    chunks: [chunk('A'), chunk('B', ['A']), chunk('C'), chunk('D', ['X'], 'other')],
  } as unknown as StlibArchive
  const section = (names: string[]) =>
    `// Library: mine\n${names.map((n) => `class ${n};`).join('\n')}\n\n${names
      .map((n) => `class ${n} {\n  int v;\n};`)
      .join('\n\n')}\n`
  const header = (names: string[]) =>
    `#pragma once\nnamespace strucpp {\n\n// Library: other\nclass X {};\n\n${section(names)}\n// Library: last\nclass Y {};\n\n}  // namespace strucpp\n`

  it('keeps the declarations the chunks reach and drops the rest of their library only', () => {
    const pruned = libraryHeaderForChunks(header(['A', 'B', 'C', 'D']), archive, ['B'])
    if (pruned === null) throw new Error('no header')
    expect(pruned).toContain('class A {')
    expect(pruned).toContain('class B {')
    expect(pruned).not.toContain('class C')
    expect(pruned).not.toContain('class D')
    expect(pruned).toContain('class X {};')
    expect(pruned).toContain('class Y {};')
  })

  it('gives the same header to a part whose chunks did not change when another chunk is added', () => {
    const withE = { ...archive, chunks: [...(archive.chunks ?? []), chunk('E')] } as StlibArchive
    expect(libraryHeaderForChunks(header(['A', 'B', 'C', 'D', 'E']), withE, ['B'])).toBe(
      libraryHeaderForChunks(header(['A', 'B', 'C', 'D']), archive, ['B']),
    )
  })

  it('gives no header when the library section is missing, repeated or lacks a declaration', () => {
    expect(libraryHeaderForChunks('namespace strucpp {\n}  // namespace strucpp\n', archive, ['A'])).toBeNull()
    expect(libraryHeaderForChunks(`${header(['A', 'B', 'C', 'D'])}\n// Library: mine\n`, archive, ['A'])).toBeNull()
    expect(libraryHeaderForChunks(header(['A', 'B', 'D']), archive, ['A'])).toBeNull()
  })
})
