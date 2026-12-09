import type {
  DescriptionFileStore,
  DescriptionStoredRow,
} from '@root/middleware/shared/ports/device-description-repository'

import {
  createFileDescriptionRowStore,
  DESCRIPTION_INDEX_FILE,
  type DescriptionIndexFormat,
  isRecord,
} from '../description-file-store'

interface Summary {
  name: string
}

const FORMAT: DescriptionIndexFormat<Summary> = {
  label: 'Sample',
  version: 1,
  isSummary: (value): value is Summary => isRecord(value) && typeof value.name === 'string',
}

const ID = '5279f43b-65a4-479c-90f1-4c04acd45c57'
const ROW: DescriptionStoredRow<Summary> = {
  id: ID,
  filename: 'device.xml',
  loadedAt: '2026-12-09T00:00:00.000Z',
  contentHash: 'abc',
  summaryVersion: 1,
  summary: { name: 'Device' },
}

function memoryFolder(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial))
  const folder: DescriptionFileStore = {
    read: (name) => Promise.resolve(files.get(name) ?? null),
    write: (name, text) => {
      files.set(name, text)
      return Promise.resolve()
    },
    remove: (name) => {
      files.delete(name)
      return Promise.resolve()
    },
    list: () => Promise.resolve([...files.keys()]),
  }
  return { folder, files }
}

describe('file-backed description row store', () => {
  it('keeps rows and XML as given under the format version, and removes both', async () => {
    const { folder, files } = memoryFolder()
    const store = createFileDescriptionRowStore(folder, FORMAT)

    await store.insert(ROW, '<xml/>')
    expect(JSON.parse(files.get(DESCRIPTION_INDEX_FILE) ?? 'null')).toEqual({ version: 1, items: [ROW] })
    expect(await store.list()).toEqual([ROW])
    expect(await store.readXml(ID)).toBe('<xml/>')

    await store.remove(ID)
    expect(await store.list()).toEqual([])
    expect(files.has(`${ID}.xml`)).toBe(false)
  })

  it('backs up an index whose rows are not of the format, and one of an older version with no legacy reader', async () => {
    for (const text of [
      JSON.stringify({ version: 1, items: [{ ...ROW, summary: { vendor: {} } }] }),
      JSON.stringify({ version: 0, items: [ROW] }),
    ]) {
      const { folder, files } = memoryFolder({ [DESCRIPTION_INDEX_FILE]: text })
      const store = createFileDescriptionRowStore(folder, FORMAT)

      expect(await store.list()).toEqual([])
      const backups = [...files.keys()].filter((name) => name.endsWith('.bak'))
      expect(backups).toHaveLength(1)
      expect(files.get(backups[0])).toBe(text)
    }
  })

  it('refuses an index of a newer version, naming the format', async () => {
    const { folder } = memoryFolder({ [DESCRIPTION_INDEX_FILE]: JSON.stringify({ version: 2, items: [] }) })
    const store = createFileDescriptionRowStore(folder, FORMAT)

    await expect(store.list()).rejects.toThrow('This Sample repository was saved by a newer OpenPLC Editor')
  })
})
