import { createMemoryRowStore } from '@root/backend/shared/device-description/__tests__/fixtures/memory-row-store'
import { readGsdmlFixture } from '@root/backend/shared/profinet/__tests__/fixtures/gsdml-fixtures'
import { runGsdmlParseOp } from '@root/backend/shared/profinet/gsdml-parse-ops'
import { createGsdmlRepositoryPort } from '@root/backend/shared/profinet/gsdml-repository-port'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import type { GsdmlRepositorySummary } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { ProfinetEditor } from '../index'

const MODULAR = readGsdmlFixture('modular-head.gsdml.xml')
const WITH_SAFETY = MODULAR.replace('DeviceID="0x00B1"', 'DeviceID="0x00B5"').replace(
  '<VirtualSubmoduleItem ID="DI 8" ',
  '<VirtualSubmoduleItem ID="DI 8" PROFIsafeSupported="true" ',
)

async function renderBus(files: Record<string, string> = {}) {
  const store = createTestStore()
  const gsdml = createGsdmlRepositoryPort({
    parser: { run: (request) => Promise.resolve(runGsdmlParseOp(request)) },
    store: createMemoryRowStore<GsdmlRepositorySummary>().store,
  })
  for (const [name, text] of Object.entries(files)) await gsdml.importFile(name, text)
  expect(store.getState().remoteDeviceActions.create({ name: 'pn_bus', protocol: 'profinet' })).toEqual({ ok: true })
  render(<ProfinetEditor />, {
    wrapper: createStoreWrapper(store, createTestPorts({ capabilities: EDITOR_CAPABILITIES, gsdml })),
  })
  return store
}

function importFile(name: string, text: string): void {
  const file = new File([text], name, { type: 'text/xml' })
  // jsdom's File has no arrayBuffer; the component reads the bytes through it.
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(text).buffer) })
  fireEvent.change(screen.getByTestId('gsdml-import-input'), { target: { files: [file] } })
}

const busDevices = (store: ReturnType<typeof createTestStore>) =>
  store.getState().project.data.remoteDevices?.find((d) => d.name === 'pn_bus')?.profinetConfig?.devices ?? []

describe('PROFINET bus editor', () => {
  afterEach(cleanup)

  it('imports GSDML files in the Repository tab: summary, rejected file, unsupported module', async () => {
    const store = await renderBus()
    fireEvent.mouseDown(screen.getByTestId('profinet-tab-repository'))
    expect(await screen.findByTestId('gsdml-repository-empty')).toBeTruthy()

    importFile('device.xml', MODULAR)
    const summary = await screen.findByTestId('gsdml-import-summary')
    expect(summary.textContent).toContain('7 module(s) recognised, 0 unsupported item(s) logged')
    fireEvent.click(screen.getByRole('button', { name: 'Expand device.xml' }))
    expect(screen.getAllByTestId('gsdml-repository-device')).toHaveLength(3)

    importFile('broken.xml', '<ISO15745Profile><ProfileBody>')
    const errors = await screen.findByTestId('gsdml-import-errors')
    expect(errors.textContent).toContain('GSDML XML is malformed')
    expect(screen.getAllByTestId('gsdml-repository-row')).toHaveLength(1)

    importFile('safety.xml', WITH_SAFETY)
    const warning = await screen.findByTestId('gsdml-import-warning')
    expect(warning.textContent).toContain('(PROFIsafe)')
    await waitFor(() => expect(screen.getAllByTestId('gsdml-repository-row')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Expand safety.xml' }))
    expect(screen.getByTestId('gsdml-repository-unsupported').textContent).toContain('PROFIsafe is not supported')
    const logs = store.getState().logs
    expect(logs.some((log) => log.level === 'error' && log.message.includes('broken.xml'))).toBe(true)
    expect(logs.some((log) => log.level === 'warning' && log.message.includes('(PROFIsafe)'))).toBe(true)
  })

  it('adds a repository device to the bus and the project, and removes it', async () => {
    const store = await renderBus({ 'device.xml': MODULAR })

    fireEvent.click(screen.getByRole('button', { name: 'Add Device' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByPlaceholderText(/Search devices/), { target: { value: 'Head module B' } })
    fireEvent.click(await within(dialog).findByTestId('profinet-browser-device'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Device' }))

    const row = await screen.findByTestId('profinet-configured-device')
    expect(row.textContent).toContain('Head_module_B')
    expect(busDevices(store)).toMatchObject([
      { name: 'Head_module_B', vendorId: '0xf0a', deviceId: '0xb1', accessPointName: 'Head module B' },
    ])
    expect(store.getState().fileActions.getFile({ name: 'Head_module_B' }).file).toMatchObject({
      type: 'profinet-device',
      filePath: 'pn_bus',
    })
    const [device] = busDevices(store)
    expect(store.getState().profinetDeviceActions.rename('pn_bus', device.id, 'pn_bus').ok).toBe(false)

    fireEvent.click(row)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Device' }))
    await waitFor(() => expect(busDevices(store)).toEqual([]))
    expect(store.getState().fileActions.getFile({ name: 'Head_module_B' }).file).toBeUndefined()
  })
})
