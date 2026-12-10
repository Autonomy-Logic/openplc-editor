import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DescriptionFiles } from '../description-files'

describe('DescriptionFiles', () => {
  let root: string
  const files = new DescriptionFiles('GSDML')

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'description-files-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('reads, writes, lists and removes files in a folder it creates on the first write', async () => {
    const dir = join(root, 'profinet', 'gsdml')
    expect(await files.list(dir)).toEqual([])
    expect(await files.read(dir, 'repository.json')).toBeNull()

    await files.write(dir, 'repository.json', '{"version":1}')
    await files.write(dir, 'a.xml', '<a/>')

    expect(readFileSync(join(dir, 'repository.json'), 'utf-8')).toBe('{"version":1}')
    expect((await files.list(dir)).sort()).toEqual(['a.xml', 'repository.json'])

    await files.remove(dir, 'a.xml')
    await files.remove(dir, 'a.xml')
    expect(existsSync(join(dir, 'a.xml'))).toBe(false)
  })

  it('refuses a name that is a path, naming the format', async () => {
    await expect(files.read(root, '../repository.json')).rejects.toThrow('Invalid GSDML file name')
    await expect(files.write(root, 'sub/a.xml', 'x')).rejects.toThrow('Invalid GSDML file name')
    await expect(files.remove(root, '..')).rejects.toThrow('Invalid GSDML file name')
  })
})
