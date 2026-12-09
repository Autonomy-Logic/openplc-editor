import type { GsdmlPort, GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'

import { isNewerGsdmlItem } from './find-gsdml-item'

/** The largest GSDML file an import accepts, in bytes. */
export const GSDML_MAX_FILE_BYTES = 100 * 1024 * 1024

/** A file offered to an import: its name, its size when known, and how to read its text. */
export interface GsdmlImportFile {
  readonly name: string
  readonly size?: number
  read(): Promise<string>
}

/** A file an import did not add, with the reason. */
export interface GsdmlImportRejection {
  readonly filename: string
  readonly error: string
}

/** What one import did: the items added, the files already stored and the files rejected. */
export interface GsdmlImportOutcome {
  readonly imported: readonly GsdmlRepositoryItem[]
  readonly duplicates: readonly string[]
  readonly rejected: readonly GsdmlImportRejection[]
}

/** The progress of an import, reported before each file. */
export interface GsdmlImportProgress {
  readonly filename: string
  readonly index: number
  readonly total: number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Imports GSDML files one at a time through the port. Never throws: a file that cannot be read, is too large, is not
 * `.xml` or is rejected by the parser is reported in `rejected`, and the other files are still imported.
 */
export async function importGsdmlFiles(
  port: GsdmlPort,
  files: readonly GsdmlImportFile[],
  onProgress?: (progress: GsdmlImportProgress) => void,
): Promise<GsdmlImportOutcome> {
  const imported: GsdmlRepositoryItem[] = []
  const duplicates: string[] = []
  const rejected: GsdmlImportRejection[] = []
  if (files.length === 0) rejected.push({ filename: '', error: 'No GSDML file was given. Import .xml GSDML files.' })
  for (const [index, file] of files.entries()) {
    onProgress?.({ filename: file.name, index, total: files.length })
    if (!file.name.toLowerCase().endsWith('.xml')) {
      rejected.push({ filename: file.name, error: 'Not a GSDML file: the name does not end in .xml.' })
      continue
    }
    if (file.size !== undefined && file.size > GSDML_MAX_FILE_BYTES) {
      const megabytes = Math.round(file.size / 1024 / 1024)
      rejected.push({ filename: file.name, error: `File too large (${megabytes} MB). The maximum is 100 MB.` })
      continue
    }
    try {
      const result = await port.importFile(file.name, await file.read())
      if (!result.success) rejected.push({ filename: file.name, error: result.error })
      else if (result.item) imported.push(result.item)
      else duplicates.push(file.name)
    } catch (error) {
      rejected.push({ filename: file.name, error: messageOf(error) })
    }
  }
  return { imported, duplicates, rejected }
}

/** The line an import writes for an item that has unsupported modules, naming each with its profile. */
export function unsupportedModulesLine(item: GsdmlRepositoryItem): string | null {
  if (item.unsupportedModuleCount === 0) return null
  const named = item.unsupportedModules.map((module) => `${module.name || module.id} (${module.profile})`)
  const more = item.unsupportedModuleCount - named.length
  const list = more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', ')
  return `${item.filename}: ${item.unsupportedModuleCount} module(s) use a profile that is not supported and cannot be used: ${list}.`
}

/** The stored descriptions of one device, newest first. */
export interface GsdmlDeviceGroup {
  readonly key: string
  readonly vendorId: string
  readonly deviceId: string
  readonly vendorName: string
  readonly items: readonly GsdmlRepositoryItem[]
}

/** Groups the items by vendor and device ident, groups in vendor name order, each with its newest item first. */
export function groupGsdmlItems(items: readonly GsdmlRepositoryItem[]): GsdmlDeviceGroup[] {
  const byKey = new Map<string, GsdmlRepositoryItem[]>()
  for (const item of items) {
    const key = `${item.vendorId}/${item.deviceId}`
    byKey.set(key, [...(byKey.get(key) ?? []), item])
  }
  return [...byKey.entries()]
    .map(([key, group]) => {
      const sorted = [...group].sort((a, b) => (isNewerGsdmlItem(a, b) ? -1 : isNewerGsdmlItem(b, a) ? 1 : 0))
      const newest = sorted[0]
      return { key, vendorId: newest.vendorId, deviceId: newest.deviceId, vendorName: newest.vendorName, items: sorted }
    })
    .sort((a, b) => a.vendorName.localeCompare(b.vendorName) || a.key.localeCompare(b.key))
}
