/**
 * GSDML rows kept as files in one folder, over the generic file-backed description row store.
 *
 * Index format, version 1: `{ version: 1, items: GsdmlStoredRow[] }`, rows kept verbatim.
 */

import {
  createFileDescriptionRowStore,
  type DescriptionIndexFormat,
  isRecord,
} from '@root/backend/shared/device-description/description-file-store'
import type { DescriptionFileStore } from '@root/middleware/shared/ports/device-description-repository'
import type { GsdmlRepositorySummary, GsdmlRowStore } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'

function isSummary(value: unknown): value is GsdmlRepositorySummary {
  return isRecord(value) && typeof value.vendorId === 'string' && typeof value.deviceId === 'string'
}

const GSDML_INDEX_FORMAT: DescriptionIndexFormat<GsdmlRepositorySummary> = {
  label: 'GSDML',
  version: 1,
  isSummary,
}

/** The GSDML row store over text files in one folder. */
export function createFileGsdmlRowStore(files: DescriptionFileStore): GsdmlRowStore {
  return createFileDescriptionRowStore(files, GSDML_INDEX_FORMAT)
}
