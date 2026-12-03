/** @jest-environment node */
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import {
  FX3U_VPP,
  rawZipEntriesFromDir,
  signTestPackage,
  writeRawZip,
} from '../../package-trust/__tests__/fixtures/sign-test-package'
import { VPP_ARCHIVE_LIMITS } from '../../../shared/utils/vpp/package-verification-core'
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

function appliedMode(requested: number): string {
  const probe = join(work, `probe-${requested.toString(8)}`)
  writeFileSync(probe, '', { mode: requested })
  return (statSync(probe).mode & 0o777).toString(8)
}

const FX3U_DIRECTORIES = ['assets', 'assets/boards', 'hal', 'hal/arduino', 'screens']

const FX3U_FILES: [string, string][] = [
  ['assets/boards/fx3u-14m.jpg', '52df56ae8c962874acfbe0ef114e2aceb8eac31a8215ffe2debbfc791bbf709f'],
  ['assets/boards/fx3u-24mr.jpg', 'f230e1c687f3e48de8c12262f4cd719453d9de26d6774f29c1fed5722120b0be'],
  ['assets/boards/generic.png', '17d3f9d2a0377ddaea7917558f6de2c54edf64da925ec7669a5d6586d87b1e39'],
  ['assets/logo.png', '17d3f9d2a0377ddaea7917558f6de2c54edf64da925ec7669a5d6586d87b1e39'],
  ['hal/arduino/fx3u-14-WS3U.cpp', 'e95e92eef848f9bbe68ae481407fcd4aae9f831578561368cc2d1405ee8822ad'],
  ['hal/arduino/fx3u-14.cpp', '29c36ada8a0f839c4d7e3145eda61fb499cbf47d1d6aec2d91c28b052b65db8c'],
  ['hal/arduino/fx3u-24MR-DT.cpp', '61c88691c91f369a17116fc8dbbafda54dbda5507752e978135576a0b0ea46cc'],
  ['manifest.json', '7212c2d6616f3d83cecae0d2997b19e82835c6a5d897a673ae44f56b856ce4f5'],
  ['screens/network-spi.json', '21c2b7e1d1dfad07daa9342f2188ca037bd34ab93b94c9c5faffe01b5e43daa5'],
  ['screens/serial.json', 'c4eda9e053a0ddb9c0c8d258ebe5e17024543bd6f7722489d912e4ef39dbcae6'],
  ['signature.json', '07bd3985847474190d75201cd0f58960d713ca35dc781a4394dabbf041d0080d'],
]

function recordedTree(fileMode: string, directoryMode: string): TreeNode[] {
  return [
    ...FX3U_DIRECTORIES.map((path): TreeNode => ({ path, kind: 'directory', mode: directoryMode, sha256: '' })),
    ...FX3U_FILES.map(([path, sha256]): TreeNode => ({ path, kind: 'file', mode: fileMode, sha256 })),
  ].sort((left, right) => left.path.localeCompare(right.path))
}

it('extracts the fx3u package into the tree recorded from the previous extractor: same paths, same bytes, same permission bits', async () => {
  const produced = destination('produced')
  const expected = recordedTree(appliedMode(0o644), appliedMode(0o777))

  await extractVppArchive(FX3U_VPP, produced)

  expect(tree(produced)).toEqual(expected)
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

it('extracts a DOS directory entry as a directory, so a file under it can be written', async () => {
  const archive = writeRawZip(join(work, 'dos-directory.vpp'), [
    { name: 'plugin', content: '', versionMadeBy: 20, externalFileAttributes: 0x10 },
    { name: 'plugin/main.c', content: 'int main(void) { return 0; }\n' },
  ])
  const dest = destination('dos-directory-dest')

  await extractVppArchive(archive, dest)

  expect(statSync(join(dest, 'plugin')).isDirectory()).toBe(true)
  expect(readFileSync(join(dest, 'plugin', 'main.c'), 'utf-8')).toBe('int main(void) { return 0; }\n')
})

it('writes nothing when an entry name holds a backslash', async () => {
  const archive = writeRawZip(join(work, 'backslash.vpp'), [
    ...rawZipEntriesFromDir(packageDir),
    { name: 'cfg\\settings.json', content: '{}' },
  ])
  const dest = destination('backslash-dest')

  await expect(extractVppArchive(archive, dest)).rejects.toThrow('invalid characters in fileName: cfg\\settings.json')
  expect(readdirSync(dest)).toEqual([])
})

it('writes nothing when the archive holds more entries than the limit', async () => {
  const entries = Array.from({ length: VPP_ARCHIVE_LIMITS.maxEntryCount + 1 }, (_, index) => ({
    name: `file-${index}.txt`,
    content: '',
  }))
  const archive = writeRawZip(join(work, 'too-many-entries.vpp'), entries)
  const dest = destination('too-many-entries-dest')

  await expect(extractVppArchive(archive, dest)).rejects.toThrow(
    `Refused package archive: more than ${VPP_ARCHIVE_LIMITS.maxEntryCount} entries`,
  )
  expect(readdirSync(dest)).toEqual([])
})
