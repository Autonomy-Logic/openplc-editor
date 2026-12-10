import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'

import { findGsdmlItem } from '../find-gsdml-item'

function item(id: string, overrides: Partial<GsdmlRepositoryItem>): GsdmlRepositoryItem {
  return {
    id,
    filename: `${id}.xml`,
    loadedAt: '2026-12-09T00:00:00.000Z',
    vendorId: '0xf0a',
    deviceId: '0xb1',
    vendorName: 'Example Devices',
    deviceInfoText: '',
    schemaVersion: 'V2.35',
    deviceAccessPointCount: 1,
    deviceAccessPoints: [],
    moduleCount: 0,
    submoduleCount: 0,
    noticeCount: 0,
    unsupportedModuleCount: 0,
    unsupportedModules: [],
    ...overrides,
  }
}

describe('findGsdmlItem', () => {
  it('finds a device by vendor and device ident in any letter case and zero padding, and nothing for another device', () => {
    const items = [item('a', { deviceId: '0xb2' }), item('b', {})]

    expect(findGsdmlItem(items, '0x0F0A', '0x00B1')?.id).toBe('b')
    expect(findGsdmlItem(items, '0x0f0a', '0x00b3')).toBeNull()
  })

  it('prefers the newest schema version, then the newest file date, then the latest import', () => {
    const old = item('old', { filename: 'GSDML-V2.35-Example-IO-20200101.xml' })
    const dated = item('dated', { filename: 'GSDML-V2.35-Example-IO-20240101.xml' })
    const schema = item('schema', { schemaVersion: 'V2.45', filename: 'GSDML-V2.45-Example-IO-20190101.xml' })
    const late = item('late', { filename: 'GSDML-V2.35-Example-IO-20240101.xml', loadedAt: '2026-12-10T00:00:00.000Z' })

    expect(findGsdmlItem([old, dated], '0x0f0a', '0x00b1')?.id).toBe('dated')
    expect(findGsdmlItem([dated, late, old], '0x0f0a', '0x00b1')?.id).toBe('late')
    expect(findGsdmlItem([old, schema, dated], '0x0f0a', '0x00b1')?.id).toBe('schema')
  })
})
