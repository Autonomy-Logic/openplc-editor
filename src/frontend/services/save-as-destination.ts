/**
 * What a Save As destination already holds, and what replacing it means.
 *
 * Pure functions: the platform only lists the folder and reads files, every decision is made here so desktop and
 * web answer the same way.
 */

import { z } from 'zod'

import type { SaveAsScanRequest, WriteProjectFiles } from '../../middleware/shared/ports/project-port'
import { HMI_DIRECTORY, HMI_FILE_EXTENSIONS } from '../../middleware/shared/utils/hmi/project-files'

/** `empty` is written as is, `project` only after the user agrees to replace it, `foreign` is refused. */
export type SaveAsDestinationKind = 'empty' | 'project' | 'foreign'

/** Files an OS drops into any folder it has shown; they do not make a folder "not empty". */
const IGNORED_ENTRIES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

export function classifySaveAsDestination(entries: readonly string[]): SaveAsDestinationKind {
  const relevant = entries.filter((entry) => !IGNORED_ENTRIES.has(entry.toLowerCase()))
  if (relevant.length === 0) return 'empty'
  return relevant.some((entry) => entry.toLowerCase() === 'project.json') ? 'project' : 'foreign'
}

const ProjectJsonMetaSchema = z.object({
  meta: z.object({ type: z.enum(['plc-project', 'plc-library', 'PLC']) }),
})

/** A `project.json` belongs to OpenPLC only when its `meta.type` is one this editor writes. */
export function isOpenPlcProjectJson(content: string | undefined): boolean {
  if (!content) return false
  try {
    return ProjectJsonMetaSchema.safeParse(JSON.parse(content)).success
  } catch {
    return false
  }
}

const POU_EXTENSIONS: readonly string[] = ['.st', '.il', '.ld', '.fbd', '.py', '.cpp', '.json']

/** The directories the editor loads project files from when it opens a project, subfolders included. */
const LOADED_DIRECTORIES: ReadonlyArray<{ dir: string; extensions: readonly string[] }> = [
  { dir: 'pous/functions', extensions: POU_EXTENSIONS },
  { dir: 'pous/function-blocks', extensions: POU_EXTENSIONS },
  { dir: 'pous/programs', extensions: POU_EXTENSIONS },
  { dir: 'devices/servers', extensions: POU_EXTENSIONS },
  { dir: 'devices/remote', extensions: POU_EXTENSIONS },
  { dir: 'datatypes', extensions: ['.dt'] },
  { dir: HMI_DIRECTORY, extensions: HMI_FILE_EXTENSIONS },
]

/** What the platform has to report about a Save As destination for the decisions below. */
export const SAVE_AS_SCAN: SaveAsScanRequest = {
  readFiles: ['project.json', 'library.json'],
  listDirectories: LOADED_DIRECTORIES.map(({ dir }) => dir),
}

function isLoadedOnOpen(path: string): boolean {
  const lower = path.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const extension = dot === -1 ? '' : lower.slice(dot)
  return LOADED_DIRECTORIES.some(({ dir, extensions }) => lower.startsWith(`${dir}/`) && extensions.includes(extension))
}

type IncomingProjectFiles = Pick<
  WriteProjectFiles,
  'pouFiles' | 'serverFiles' | 'remoteDeviceFiles' | 'dataTypeFiles' | 'hmiFiles' | 'libraryManifest'
>

/** What is already in the destination, as the platform reported it for `SAVE_AS_SCAN`. */
export interface ExistingDestination {
  listed: readonly string[]
  files: Readonly<Record<string, string>>
}

const toForwardSlashes = (path: string): string => path.replace(/\\/g, '/')

/**
 * Files of the project being replaced that the incoming project does not write.
 *
 * The editor loads every POU, data type, device and HMI file it finds on disk, so leaving these behind would merge the
 * old project into the new one on the next open. Files the loader ignores are kept. Compared case-insensitively for
 * Windows and macOS file systems.
 */
export function computeOverwriteDeletions(existing: ExistingDestination, incoming: IncomingProjectFiles): string[] {
  const written = new Set(
    [
      ...incoming.pouFiles,
      ...incoming.serverFiles,
      ...incoming.remoteDeviceFiles,
      ...incoming.dataTypeFiles,
      ...incoming.hmiFiles,
    ].map((file) => toForwardSlashes(file.relativePath).toLowerCase()),
  )

  const deletions: string[] = []
  const seen = new Set<string>()
  for (const listedPath of existing.listed) {
    const path = toForwardSlashes(listedPath)
    const key = path.toLowerCase()
    if (!isLoadedOnOpen(path) || written.has(key) || seen.has(key)) continue
    seen.add(key)
    deletions.push(path)
  }

  if (existing.files['library.json'] !== undefined && incoming.libraryManifest === undefined) {
    deletions.push('library.json')
  }

  return deletions
}
