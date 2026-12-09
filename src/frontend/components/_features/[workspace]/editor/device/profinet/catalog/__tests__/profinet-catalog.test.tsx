import { createMemoryRowStore } from '@root/backend/shared/device-description/__tests__/fixtures/memory-row-store'
import { readGsdmlFixture } from '@root/backend/shared/profinet/__tests__/fixtures/gsdml-fixtures'
import { runGsdmlParseOp } from '@root/backend/shared/profinet/gsdml-parse-ops'
import { createGsdmlRepositoryPort } from '@root/backend/shared/profinet/gsdml-repository-port'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import type { GsdmlRepositorySummary } from '@root/middleware/shared/ports/gsdml-repository-mechanisms'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { ProfinetCatalogEditor } from '../index'

const MODULAR = readGsdmlFixture('modular-head.gsdml.xml')
const WITH_SAFETY = MODULAR.replace(
  '<VirtualSubmoduleItem ID="DI 8" ',
  '<VirtualSubmoduleItem ID="DI 8" PROFIsafeSupported="true" ',
)

function renderCatalog() {
  const store = createTestStore()
  const gsdml = createGsdmlRepositoryPort({
    parser: { run: (request) => Promise.resolve(runGsdmlParseOp(request)) },
    store: createMemoryRowStore<GsdmlRepositorySummary>().store,
  })
  render(<ProfinetCatalogEditor />, {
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

describe('PROFINET device catalog', () => {
  afterEach(cleanup)

  it('imports a file and shows its summary, its row and its catalog', async () => {
    renderCatalog()
    expect(await screen.findByTestId('gsdml-catalog-empty')).toBeTruthy()

    importFile('device.xml', MODULAR)

    const summary = await screen.findByTestId('gsdml-import-summary')
    expect(summary.textContent).toContain('Example Devices')
    expect(summary.textContent).toContain('7 module(s) recognised, 0 unsupported item(s) logged')
    expect(screen.queryByTestId('gsdml-import-warning')).toBeNull()

    const row = screen.getByTestId('gsdml-catalog-row')
    fireEvent.click(within(row).getByRole('button', { name: 'Expand device.xml' }))
    await screen.findByTestId('gsdml-catalog-details')
    expect(screen.getAllByTestId('gsdml-dap-row')).toHaveLength(3)
    expect(screen.getAllByTestId('gsdml-module-row')).toHaveLength(7)
  })

  it('rejects a malformed file with its reason and adds nothing', async () => {
    const store = renderCatalog()
    await screen.findByTestId('gsdml-catalog-empty')

    importFile('broken.xml', '<ISO15745Profile><ProfileBody>')

    const errors = await screen.findByTestId('gsdml-import-errors')
    expect(errors.textContent).toContain('broken.xml')
    expect(errors.textContent).toContain('GSDML XML is malformed')
    expect(screen.getByTestId('gsdml-catalog-empty')).toBeTruthy()
    expect(screen.queryByTestId('gsdml-import-summary')).toBeNull()
    expect(store.getState().logs.some((log) => log.level === 'error' && log.message.includes('broken.xml'))).toBe(true)
  })

  it('imports a PROFIsafe module disabled, names it in the warning and logs it', async () => {
    const store = renderCatalog()
    await screen.findByTestId('gsdml-catalog-empty')

    importFile('safety.xml', WITH_SAFETY)

    const warning = await screen.findByTestId('gsdml-import-warning')
    expect(warning.textContent).toContain('(PROFIsafe)')
    expect(screen.getByTestId('gsdml-import-summary').textContent).toContain('1 unsupported item(s) logged')
    await waitFor(() =>
      expect(store.getState().logs.some((log) => log.level === 'warning' && log.message.includes('(PROFIsafe)'))).toBe(
        true,
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand safety.xml' }))
    await screen.findByTestId('gsdml-catalog-details')
    const disabled = screen
      .getAllByTestId('gsdml-module-row')
      .filter((li) => li.getAttribute('aria-disabled') === 'true')
    expect(disabled).toHaveLength(1)
    expect(disabled[0].textContent).toContain('PROFIsafe: not supported')
  })
})
