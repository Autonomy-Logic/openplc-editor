import { createMemoryRowStore } from '@root/backend/shared/device-description/__tests__/fixtures/memory-row-store'
import { readGsdmlFixture } from '@root/backend/shared/profinet/__tests__/fixtures/gsdml-fixtures'
import { runGsdmlParseOp } from '@root/backend/shared/profinet/gsdml-parse-ops'
import { createGsdmlRepositoryPort } from '@root/backend/shared/profinet/gsdml-repository-port'
import type { GsdmlRepositorySummary } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'

import { groupGsdmlItems, importGsdmlFiles } from '../gsdml-import'

const MODULAR = readGsdmlFixture('modular-head.gsdml.xml')

function port() {
  return createGsdmlRepositoryPort({
    parser: { run: (request) => Promise.resolve(runGsdmlParseOp(request)) },
    store: createMemoryRowStore<GsdmlRepositorySummary>().store,
  })
}

const file = (name: string, text: string, size?: number) => ({ name, size, read: () => Promise.resolve(text) })

describe('importGsdmlFiles', () => {
  it('imports each file on its own: added, duplicate, wrong name, too large and unreadable', async () => {
    const outcome = await importGsdmlFiles(port(), [
      file('GSDML-V2.45-Example-IO-20240101.xml', MODULAR),
      file('copy.xml', MODULAR),
      file('notes.txt', 'x'),
      file('huge.xml', '', 200 * 1024 * 1024),
      { name: 'locked.xml', read: () => Promise.reject(new Error('cannot read')) },
    ])

    expect(outcome.imported.map((item) => item.filename)).toEqual(['GSDML-V2.45-Example-IO-20240101.xml'])
    expect(outcome.duplicates).toEqual(['copy.xml'])
    expect(outcome.rejected.map((rejection) => rejection.filename)).toEqual(['notes.txt', 'huge.xml', 'locked.xml'])
    expect(outcome.rejected[2].error).toBe('cannot read')
  })

  it('groups the descriptions of one device together, the newest first', async () => {
    const gsdml = port()
    const older = MODULAR.replace('Example modular device', 'Example modular device, first edition')
    const other = MODULAR.replace('DeviceID="0x00B1"', 'DeviceID="0x00B2"')
    await importGsdmlFiles(gsdml, [
      file('GSDML-V2.45-Example-IO-20200101.xml', older),
      file('GSDML-V2.45-Example-Other-20220101.xml', other),
      file('GSDML-V2.45-Example-IO-20240101.xml', MODULAR),
    ])
    const listed = await gsdml.loadRepository()
    if (!listed.success) throw new Error(listed.error)

    expect(groupGsdmlItems(listed.items).map((group) => group.items.map((item) => item.filename))).toEqual([
      ['GSDML-V2.45-Example-IO-20240101.xml', 'GSDML-V2.45-Example-IO-20200101.xml'],
      ['GSDML-V2.45-Example-Other-20220101.xml'],
    ])
  })
})
