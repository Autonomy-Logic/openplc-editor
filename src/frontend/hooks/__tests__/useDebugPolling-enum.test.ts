import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import { ENUM_LIBRARY } from '@root/frontend/utils/__tests__/fixtures/library-enums'
import { buildDebugTree } from '@root/frontend/utils/debug-tree-builder'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { renderHook, waitFor } from '@testing-library/react'

import { useDebugPolling } from '../useDebugPolling'

/** Program variable `mode` of the library enumerated type `E_MODE` (`STOP := 1`, `RUN := 0`). */
const MODE: PLCVariable = {
  name: 'mode',
  class: 'local',
  type: { definition: 'user-data-type', value: 'E_MODE' },
  location: '',
  documentation: '',
}

describe('useDebugPolling with a library enumerated variable', () => {
  it('shows a polled value as the name of the member that declares it (AS3)', async () => {
    const store = createTestStore()
    const tree = buildDebugTree(
      MODE,
      'main',
      'INSTANCE0',
      [{ name: 'INSTANCE0.MODE', type: 'INT', index: 7 }],
      { dataTypes: [], pous: [] },
      [...store.getState().libraries.system, ENUM_LIBRARY],
    )
    const ports = createTestPorts({
      capabilities: EDITOR_CAPABILITIES,
      debugger: { getVariablesList: () => Promise.resolve({ success: true, lastIndex: 0, data: [0, 0] }) },
    })
    store.getState().workspaceActions.setDebugGraphList([tree.compositeKey])
    store.getState().workspaceActions.setDebuggerVisible(true)
    const debugTreesRef = { current: { main: [tree] } }

    const { unmount } = renderHook(() => useDebugPolling({ debugTreesRef }), {
      wrapper: createStoreWrapper(store, ports),
    })

    await waitFor(() => expect(store.getState().workspace.debugNonBoolValues.get('main:mode')).toBe('RUN'))
    unmount()
  })
})
