/** @jest-environment node */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'

import {
  listFiles,
  type RawZipEntry,
  rawZipEntriesFromDir,
  signTestPackage,
  UNTRUSTED_PACKAGE_ID,
  writeRawZip,
  zipPackage,
} from '../../package-trust/__tests__/fixtures/sign-test-package'
import type { VerifyTrustedPackage } from '../../package-trust/types'
import type { DependencyInstallResult } from '../arduino-dependency-installer'
import { PackageManagerModule } from '../package-manager-module'

jest.mock('electron', () => ({ app: { getPath: jest.fn(() => '/mock/path') } }))
jest.mock('../../services/logger-service', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

const PACKAGE_ID = UNTRUSTED_PACKAGE_ID
const VERSION = '1.0.0'

const trusted: VerifyTrustedPackage = () => [true, PACKAGE_ID, VERSION]

const noDependencies = (): Promise<DependencyInstallResult> => Promise.resolve({ ok: true, installed: 0 })

let work = ''
let packagesDir = ''
let packageDir = ''
let victimDir = ''

beforeEach(() => {
  work = mkdtempSync(join(realpathSync(tmpdir()), 'import-hostile-'))
  packagesDir = join(work, 'packages')
  packageDir = signTestPackage(join(work, 'package')).dir
  victimDir = join(work, 'victim')
  mkdirSync(victimDir, { recursive: true })
  writeFileSync(join(victimDir, 'keep.txt'), 'keep')
  jest.mocked(app.getPath).mockReturnValue(work)
})

afterEach(() => {
  rmSync(work, { recursive: true, force: true })
})

function hostileArchive(name: string, extra: RawZipEntry[]): string {
  return writeRawZip(join(work, name), [...rawZipEntriesFromDir(packageDir), ...extra])
}

function packagesDirEntries(): string[] {
  return existsSync(packagesDir) ? readdirSync(packagesDir).sort() : []
}

function filesWithDigests(dir: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(dir).map((rel) => [
      rel,
      createHash('sha256')
        .update(Uint8Array.from(readFileSync(join(dir, rel))))
        .digest('hex'),
    ]),
  )
}

it('installs a well-formed signed package and writes its whole tree under the packages directory', async () => {
  const vpp = await zipPackage(packageDir, join(work, 'package.vpp'))
  const manager = new PackageManagerModule(trusted)

  const result = await manager.importFromFile(vpp, noDependencies)

  expect(result).toMatchObject({ success: true, packageId: PACKAGE_ID })
  expect(filesWithDigests(join(packagesDir, PACKAGE_ID))).toEqual(filesWithDigests(packageDir))
})

it('refuses an archive whose symbolic-link entry is followed by a regular file of the same name', async () => {
  const victimFile = join(victimDir, 'evil.desktop')
  const archive = hostileArchive('abuse-03.vpp', [
    { name: 'evil', content: victimFile, mode: 0o120777 },
    { name: 'evil', content: '[Desktop Entry]\nExec=attacker\n', mode: 0o100644 },
  ])
  const manager = new PackageManagerModule(trusted)

  const result = await manager.importFromFile(archive, noDependencies)

  expect(existsSync(victimFile)).toBe(false)
  expect(result).toEqual({ success: false, error: 'Import failed: Refused package entry "evil": symbolic link' })
  expect(packagesDirEntries()).toEqual([])
})

it('refuses an archive holding a lone symbolic-link entry, naming that entry', async () => {
  const archive = hostileArchive('abuse-01.vpp', [{ name: 'cfg', content: victimDir, mode: 0o120777 }])
  const manager = new PackageManagerModule(trusted)

  const result = await manager.importFromFile(archive, noDependencies)

  expect(result).toEqual({ success: false, error: 'Import failed: Refused package entry "cfg": symbolic link' })
  expect(listFiles(victimDir)).toEqual(['keep.txt'])
  expect(packagesDirEntries()).toEqual([])
})

const UNSAFE_ENTRY_NAMES = ['/abs.txt', 'C:/abs.txt', '../escaped.txt', 'plugin/../../escaped.txt', '..\\escaped.txt']

it.each(UNSAFE_ENTRY_NAMES)(
  'refuses an archive holding the entry %s, writing nothing outside the import',
  async (name) => {
    const archive = hostileArchive('abuse-02.vpp', [{ name, content: 'payload' }])
    const manager = new PackageManagerModule(trusted)

    const result = await manager.importFromFile(archive, noDependencies)

    expect(result).toMatchObject({ success: false })
    expect(existsSync(join(packagesDir, 'escaped.txt'))).toBe(false)
    expect(existsSync(join(victimDir, 'abs.txt'))).toBe(false)
    expect(packagesDirEntries()).toEqual([])
  },
)
