import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

import type { Entry, ZipFile } from 'yauzl'
import { open } from 'yauzl'

import { isSafePackageEntryPath, VPP_ARCHIVE_LIMITS } from '../../shared/utils/vpp/package-verification-core'
import { assertPathContained } from '../utils/path-containment'

const FILE_TYPE_MASK = 0o170000
const SYMBOLIC_LINK = 0o120000
const REGULAR_FILE = 0o100000
const DIRECTORY = 0o040000
const PERMISSION_MASK = 0o777
const DEFAULT_FILE_PERMISSION = 0o644
const DEFAULT_DIRECTORY_PERMISSION = 0o755
const DOS_HOST = 0
const DOS_DIRECTORY_ATTRIBUTE = 0x10

function refusal(fileName: string, reason: string): Error {
  return new Error(`Refused package entry "${fileName}": ${reason}`)
}

function fileType(entry: Entry): number {
  return (entry.externalFileAttributes >>> 16) & FILE_TYPE_MASK
}

function permission(entry: Entry, fallback: number): number {
  const perm = (entry.externalFileAttributes >>> 16) & PERMISSION_MASK
  return perm === 0 ? fallback : perm
}

function isDosDirectory(entry: Entry): boolean {
  return entry.versionMadeBy >>> 8 === DOS_HOST && entry.externalFileAttributes === DOS_DIRECTORY_ATTRIBUTE
}

function isDirectoryEntry(entry: Entry): boolean {
  return entry.fileName.endsWith('/') || fileType(entry) === DIRECTORY || isDosDirectory(entry)
}

function entryName(entry: Entry): string {
  return entry.fileName.endsWith('/') ? entry.fileName.slice(0, -1) : entry.fileName
}

function openArchive(archivePath: string): Promise<ZipFile> {
  return new Promise((resolveArchive, rejectArchive) => {
    const options = { lazyEntries: true, autoClose: false, strictFileNames: true }
    open(archivePath, options, (error: Error | null, zipFile?: ZipFile) => {
      if (error) {
        rejectArchive(error)
        return
      }
      if (zipFile === undefined) {
        rejectArchive(new Error(`Could not read the package archive "${archivePath}"`))
        return
      }
      resolveArchive(zipFile)
    })
  })
}

async function readCentralDirectory(zipFile: ZipFile): Promise<Entry[]> {
  const entries: Entry[] = []
  for await (const entry of zipFile.eachEntry()) {
    if (entries.length >= VPP_ARCHIVE_LIMITS.maxEntryCount) {
      throw new Error(`Refused package archive: more than ${VPP_ARCHIVE_LIMITS.maxEntryCount} entries`)
    }
    entries.push(entry)
  }
  return entries
}

function assertEveryEntryAllowed(entries: Entry[], destDir: string): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    const { fileName } = entry
    const type = fileType(entry)
    if (type === SYMBOLIC_LINK) throw refusal(fileName, 'symbolic link')
    if (type !== REGULAR_FILE && type !== DIRECTORY && type !== 0) throw refusal(fileName, 'unsupported entry type')

    const name = entryName(entry)
    if (!isSafePackageEntryPath(name)) throw refusal(fileName, 'unsafe entry name')

    try {
      assertPathContained(destDir, resolve(destDir, fileName), 'package entry path')
    } catch {
      throw refusal(fileName, 'path escapes the destination')
    }

    if (seen.has(name)) throw refusal(fileName, 'duplicate entry')
    seen.add(name)
  }
}

async function writeEntries(zipFile: ZipFile, entries: Entry[], destDir: string): Promise<void> {
  for (const entry of entries) {
    const target = resolve(destDir, entry.fileName)
    if (isDirectoryEntry(entry)) {
      mkdirSync(target, { recursive: true, mode: permission(entry, DEFAULT_DIRECTORY_PERMISSION) })
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    const readStream = await zipFile.openReadStreamPromise(entry)
    await pipeline(readStream, createWriteStream(target, { mode: permission(entry, DEFAULT_FILE_PERMISSION) }))
  }
}

export async function extractVppArchive(archivePath: string, destDir: string): Promise<void> {
  const zipFile = await openArchive(archivePath)
  try {
    const entries = await readCentralDirectory(zipFile)
    assertEveryEntryAllowed(entries, destDir)
    await writeEntries(zipFile, entries, destDir)
  } finally {
    zipFile.close()
  }
}
