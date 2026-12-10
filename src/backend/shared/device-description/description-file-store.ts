/**
 * Description rows kept as files in one folder: `repository.json` plus `<id>.xml` per file. Turns a platform
 * `DescriptionFileStore` (plain file I/O) into a `DescriptionRowStore`.
 *
 * Index format: `{ version, items: DescriptionStoredRow[] }`, rows kept verbatim. An index of an older version is
 * read through `legacyRow` when the format has one. An index that is not valid JSON or has an unexpected shape is
 * kept once as a `.bak` copy and replaced by an empty index.
 */

import type {
  DescriptionFileStore,
  DescriptionRowStore,
  DescriptionStoredRow,
} from '@root/middleware/shared/ports/device-description-repository'

export const DESCRIPTION_INDEX_FILE = 'repository.json'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What one description format (ESI, GSDML) fixes about its file-backed row store. */
export interface DescriptionIndexFormat<S> {
  /** The format's name as error messages show it. */
  label: string
  /** The index version written; a newer one is refused. */
  version: number
  /** Whether a stored value is a summary of this format. */
  isSummary: (value: unknown) => value is S
  /** Reads a row of an older index version, or null when it is not one. Without it an older index is invalid. */
  legacyRow?: (value: unknown) => DescriptionStoredRow<S> | null
}

/** Whether the value is a plain object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether the text is a row id (a UUID), the only text a file name is built from. */
export function isDescriptionId(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value)
}

function xmlName(id: string): string {
  if (!UUID_REGEX.test(id)) throw new Error(`Invalid item ID: ${id}`)
  return `${id}.xml`
}

function isStoredRow<S>(value: unknown, format: DescriptionIndexFormat<S>): value is DescriptionStoredRow<S> {
  return (
    isRecord(value) &&
    isDescriptionId(value.id) &&
    typeof value.filename === 'string' &&
    typeof value.loadedAt === 'string' &&
    (value.contentHash === undefined || typeof value.contentHash === 'string') &&
    (value.summaryVersion === undefined || typeof value.summaryVersion === 'number') &&
    (value.summary === undefined || format.isSummary(value.summary))
  )
}

export type DescriptionIndexRead<S> = { rows: DescriptionStoredRow<S>[] } | { invalid: true }

/** Interpret the text of `repository.json`. */
export function readDescriptionIndex<S>(text: string, format: DescriptionIndexFormat<S>): DescriptionIndexRead<S> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { invalid: true }
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'number' || !Array.isArray(parsed.items)) return { invalid: true }
  if (parsed.version > format.version) {
    throw new Error(
      `This ${format.label} repository was saved by a newer OpenPLC Editor. Update the Editor to open it.`,
    )
  }
  const items: unknown[] = parsed.items
  if (parsed.version === format.version) {
    const rows = items.filter((item): item is DescriptionStoredRow<S> => isStoredRow(item, format))
    return rows.length === items.length ? { rows } : { invalid: true }
  }
  const legacyRow = format.legacyRow
  if (!legacyRow) return { invalid: true }
  const rows = items.map((item) => legacyRow(item))
  return rows.every((row): row is DescriptionStoredRow<S> => row !== null) ? { rows } : { invalid: true }
}

export function createFileDescriptionRowStore<S>(
  files: DescriptionFileStore,
  format: DescriptionIndexFormat<S>,
): DescriptionRowStore<S> {
  let lock: Promise<unknown> = Promise.resolve()
  const onScopeChanged = files.onScopeChanged?.bind(files)

  /** One index read-modify-write at a time, so concurrent calls cannot lose rows. */
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn)
    lock = run.catch(() => undefined)
    return run
  }

  async function readRows(): Promise<DescriptionStoredRow<S>[]> {
    const text = await files.read(DESCRIPTION_INDEX_FILE)
    if (text === null) return []
    const index = readDescriptionIndex(text, format)
    if ('rows' in index) return index.rows
    await files.write(`${DESCRIPTION_INDEX_FILE}.corrupt-${Date.now()}.bak`, text)
    // Replaced by an empty index so the backup is made once, not on every read.
    await writeRows([])
    return []
  }

  function writeRows(rows: DescriptionStoredRow<S>[]): Promise<void> {
    return files.write(DESCRIPTION_INDEX_FILE, JSON.stringify({ version: format.version, items: rows }, null, 2))
  }

  return {
    list: () => exclusive(readRows),

    insert: (row, xml) =>
      exclusive(async () => {
        const name = xmlName(row.id)
        const rows = await readRows()
        await files.write(name, xml)
        try {
          await writeRows([...rows, row])
        } catch (error) {
          // An XML the index does not reference is never kept.
          await files.remove(name).catch(() => undefined)
          throw error
        }
        return row
      }),

    update: (row) =>
      exclusive(async () => {
        const rows = await readRows()
        await writeRows(rows.map((r) => (r.id === row.id ? row : r)))
      }),

    // The index is written before files are deleted: a failure leaves an unreferenced XML, never a row without one.
    remove: (id) =>
      exclusive(async () => {
        const name = xmlName(id)
        const rows = await readRows()
        await writeRows(rows.filter((r) => r.id !== id))
        await files.remove(name)
      }),

    clear: () =>
      exclusive(async () => {
        const names = await files.list()
        await writeRows([])
        const removals = await Promise.allSettled(names.filter((n) => n.endsWith('.xml')).map((n) => files.remove(n)))
        const failed = removals.filter((r) => r.status === 'rejected').length
        // The index is already empty; report leftover files so the caller can clear again.
        if (failed > 0) throw new Error(`Could not delete ${failed} ${format.label} file(s); try clearing again.`)
      }),

    async readXml(id) {
      const xml = await files.read(xmlName(id))
      if (xml === null) throw new Error('XML file not found')
      return xml
    },

    ...(onScopeChanged && { onScopeChanged }),
  }
}
