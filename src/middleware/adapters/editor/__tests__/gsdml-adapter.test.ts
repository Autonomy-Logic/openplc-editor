/**
 * The desktop GSDML adapter only moves calls over the bridge: the parser runs in
 * the main process and files are read and written in the user-level folder.
 */

import { readGsdmlFixture } from '@root/backend/shared/profinet/__tests__/fixtures/gsdml-fixtures'
import { runGsdmlParseOp } from '@root/backend/shared/profinet/gsdml-parse-ops'

import { createEditorGsdmlAdapter } from '../gsdml-adapter'

type Bridge = typeof window.bridge

const GSDML = readGsdmlFixture('modular-head.gsdml.xml')

function installBridge(overrides: Partial<Bridge> = {}) {
  const files = new Map<string, string>()
  window.bridge = {
    gsdmlParse: (request: Parameters<Bridge['gsdmlParse']>[0]) => Promise.resolve(runGsdmlParseOp(request)),
    gsdmlFileRead: (name: string) => Promise.resolve({ ok: true, value: files.get(name) ?? null }),
    gsdmlFileWrite: (name: string, text: string) => {
      files.set(name, text)
      return Promise.resolve({ ok: true, value: undefined })
    },
    gsdmlFileRemove: (name: string) => {
      files.delete(name)
      return Promise.resolve({ ok: true, value: undefined })
    },
    gsdmlFileList: () => Promise.resolve({ ok: true, value: [...files.keys()] }),
    ...overrides,
  } as Bridge
  return files
}

describe('editor GSDML adapter', () => {
  it('imports a file through the bridge and finds it again from a new adapter on the same files', async () => {
    const files = installBridge()

    const imported = await createEditorGsdmlAdapter().importFile('device.xml', GSDML)
    expect(imported).toMatchObject({ success: true, item: { vendorId: '0xf0a', deviceId: '0xb1' } })
    expect([...files.keys()].filter((name) => name.endsWith('.xml'))).toHaveLength(1)
    expect(files.has('repository.json')).toBe(true)

    const reloaded = await createEditorGsdmlAdapter().loadRepository()
    expect(reloaded).toMatchObject({ success: true, items: [{ filename: 'device.xml', moduleCount: 7 }] })
  })

  it('reports a file failure of the main process as the error of the call', async () => {
    installBridge({ gsdmlFileWrite: () => Promise.resolve({ ok: false, error: 'disk full' }) })

    const result = await createEditorGsdmlAdapter().importFile('device.xml', GSDML)
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('disk full') })
  })
})
