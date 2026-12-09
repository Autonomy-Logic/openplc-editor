import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { BoardInfo } from '@root/middleware/shared/ports/types'

import { Project } from '../project'

const RUNTIME_V4: BoardInfo = { compiler: 'openplc-compiler', core: 'openplc', preview: 'generic.png', specs: {} }
const SIMULATOR: BoardInfo = { compiler: 'simulator', core: 'simulator', preview: 'generic.png', specs: {} }

let store: OpenPLCStore

/** Renders the explorer of a project targeting `boardName`. */
function renderExplorerOn(boardName: string, board: BoardInfo) {
  store = createTestStore()
  act(() => {
    const { deviceActions } = store.getState()
    deviceActions.setAvailableOptions({ availableBoards: new Map([[boardName, board]]) })
    deviceActions.setDeviceBoard(boardName)
  })
  render(<Project />, { wrapper: createStoreWrapper(store, createTestPorts({ capabilities: EDITOR_CAPABILITIES })) })
}

afterEach(() => {
  cleanup()
})

describe('Device > Certificates', () => {
  it('shows on Runtime v4, whose MQTT client has TLS, opening /device/certificates, and not on the simulator, without TLS', () => {
    renderExplorerOn('OpenPLC Simulator', SIMULATOR)
    expect(screen.queryByText('Certificates')).toBeNull()
    cleanup()

    renderExplorerOn('OpenPLC Runtime v4', RUNTIME_V4)
    fireEvent.click(screen.getByText('Certificates'))

    const opened = store.getState().tabs.filter((tab) => tab.path === '/device/certificates')
    expect(opened.map((tab) => tab.name)).toEqual(['Certificates'])
  })
})
