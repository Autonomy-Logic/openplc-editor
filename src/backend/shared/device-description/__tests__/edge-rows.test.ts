import type { GsdmlRepositorySummary } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'

import { descriptionUploadBody, gsdmlRowFromEdge, uploadedDescriptionRow } from '../edge-rows'

const SUMMARY: GsdmlRepositorySummary = {
  vendorId: '0xf0a',
  deviceId: '0xb1',
  vendorName: 'Example Devices',
  deviceInfoText: 'Example modular device',
  schemaVersion: '2.45',
  deviceAccessPointCount: 0,
  deviceAccessPoints: [],
  moduleCount: 0,
  submoduleCount: 0,
  noticeCount: 0,
  unsupportedModuleCount: 0,
  unsupportedModules: [],
}
const IDENTITY = { id: 'row-1', filename: 'device.xml', loadedAt: '2024-01-01T00:00:00.000Z' }

describe('description rows on the backend', () => {
  it('splits a backend row into its identity and its summary, and sends the summary back whole', () => {
    const row = gsdmlRowFromEdge({ ...IDENTITY, contentHash: 'abc', summaryVersion: 3, ...SUMMARY })
    expect(row).toEqual({ ...IDENTITY, contentHash: 'abc', summaryVersion: 3, summary: SUMMARY })
    expect(descriptionUploadBody(row, '<xml/>')).toEqual({
      filename: 'device.xml',
      content: '<xml/>',
      contentHash: 'abc',
      summaryVersion: 3,
      summary: SUMMARY,
    })
  })

  it('refuses an upload reply with no stored item', () => {
    expect(uploadedDescriptionRow({ data: { item: { id: 'row-1' } } })).toEqual({ id: 'row-1' })
    expect(() => uploadedDescriptionRow('<html>')).toThrow('Upload returned an unexpected response shape')
    expect(() => uploadedDescriptionRow({ data: { item: null } })).toThrow('unexpected response shape')
  })
})
