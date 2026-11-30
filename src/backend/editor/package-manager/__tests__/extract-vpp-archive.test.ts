/** @jest-environment node */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import {
  extractFx3u,
  FX3U_VPP,
  rawZipEntriesFromDir,
  signTestPackage,
  writeRawZip,
} from '../../package-trust/__tests__/fixtures/sign-test-package'
import { extractVppArchive } from '../extract-vpp-archive'

interface TreeNode {
  path: string
  kind: 'directory' | 'file'
  mode: string
  sha256: string
}

function tree(root: string, under: string = root): TreeNode[] {
  return readdirSync(under, { withFileTypes: true })
    .flatMap((entry): TreeNode[] => {
      const full = join(under, entry.name)
      const node = {
        path: relative(root, full).split(sep).join('/'),
        mode: (statSync(full).mode & 0o777).toString(8),
      }
      if (entry.isDirectory()) {
        return [{ ...node, kind: 'directory', sha256: '' }, ...tree(root, full)]
      }
      return [
        {
          ...node,
          kind: 'file',
          sha256: createHash('sha256')
            .update(Uint8Array.from(readFileSync(full)))
            .digest('hex'),
        },
      ]
    })
    .sort((left, right) => left.path.localeCompare(right.path))
}

let work = ''
let packageDir = ''

beforeEach(() => {
  work = mkdtempSync(join(realpathSync(tmpdir()), 'extract-vpp-archive-'))
  packageDir = signTestPackage(join(work, 'package')).dir
})

afterEach(() => {
  rmSync(work, { recursive: true, force: true })
})

function destination(name: string): string {
  const dir = join(work, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

it('extracts the fx3u package into the tree extract-zip produced: same paths, same bytes, same permission bits', async () => {
  const reference = await extractFx3u(destination('reference'))
  const produced = destination('produced')

  await extractVppArchive(FX3U_VPP, produced)

  expect(tree(produced)).toEqual(tree(reference))
})

it('writes nothing when a later entry of the archive is a symbolic link', async () => {
  const archive = writeRawZip(join(work, 'abuse-04.vpp'), [
    ...rawZipEntriesFromDir(packageDir),
    { name: 'cfg', content: join(work, 'victim'), mode: 0o120777 },
  ])
  const dest = destination('dest')

  await expect(extractVppArchive(archive, dest)).rejects.toThrow('Refused package entry "cfg": symbolic link')
  expect(readdirSync(dest)).toEqual([])
})

it('refuses an entry whose mode is neither a regular file nor a directory', async () => {
  const archive = writeRawZip(join(work, 'fifo.vpp'), [
    ...rawZipEntriesFromDir(packageDir),
    { name: 'pipe', content: '', mode: 0o010644 },
  ])

  await expect(extractVppArchive(archive, destination('fifo-dest'))).rejects.toThrow(
    'Refused package entry "pipe": unsupported entry type',
  )
})
