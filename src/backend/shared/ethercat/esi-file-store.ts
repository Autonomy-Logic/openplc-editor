/**
 * ESI rows kept as files in one folder, over the generic file-backed description row store.
 *
 * Index format, version 3: `{ version: 3, items: EsiStoredRow[] }`, rows kept
 * verbatim. Versions 1 and 2 are read as rows without a summary, so the port
 * re-parses them.
 */

import {
  createFileDescriptionRowStore,
  DESCRIPTION_INDEX_FILE,
  type DescriptionIndexFormat,
  type DescriptionIndexRead,
  isDescriptionId,
  isRecord,
  readDescriptionIndex,
} from '@root/backend/shared/device-description/description-file-store'
import type {
  EsiFileStore,
  ESIRepositorySummary,
  EsiRowStore,
  EsiStoredRow,
} from '@root/middleware/shared/ports/esi-repository-mechanisms'

export const ESI_INDEX_FILE = DESCRIPTION_INDEX_FILE

function isSummary(value: unknown): value is ESIRepositorySummary {
  return isRecord(value) && isRecord(value.vendor) && Array.isArray(value.devices)
}

/** A row from a version 1 or 2 index: identity only; its inline summary is not trusted. */
function fromLegacyRow(value: unknown): EsiStoredRow | null {
  if (!isRecord(value) || !isDescriptionId(value.id)) return null
  if (typeof value.filename !== 'string') return null
  const ms = typeof value.loadedAt === 'number' ? value.loadedAt : NaN
  return {
    id: value.id,
    filename: value.filename,
    loadedAt: new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString(),
  }
}

const ESI_INDEX_FORMAT: DescriptionIndexFormat<ESIRepositorySummary> = {
  label: 'ESI',
  version: 3,
  isSummary,
  legacyRow: fromLegacyRow,
}

/** Interpret the text of `repository.json`. */
export function readEsiIndex(text: string): DescriptionIndexRead<ESIRepositorySummary> {
  return readDescriptionIndex(text, ESI_INDEX_FORMAT)
}

export function createFileEsiRowStore(files: EsiFileStore): EsiRowStore {
  return createFileDescriptionRowStore(files, ESI_INDEX_FORMAT)
}
