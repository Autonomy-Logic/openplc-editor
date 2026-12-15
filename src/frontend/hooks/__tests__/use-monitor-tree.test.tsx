import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import type { DebugTreeNode, PLCVariable } from '@root/middleware/shared/ports/types'
import { act, renderHook } from '@testing-library/react'

import { useMonitorTree } from '../useMonitorTree'

const variable = (name: string, type = 'BOOL'): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'base-type', value: type },
  location: '',
  documentation: '',
  debug: false,
})

function storeWithProject() {
  const store = createTestStore()

  store.getState().projectActions.setProject({
    meta: { name: 'tank', type: 'plc-project', path: '/tank' },
    data: {
      dataTypes: [],
      pous: [
        {
          name: 'main',
          pouType: 'program',
          interface: { variables: [variable('motor'), variable('level', 'INT')] },
          body: { language: 'st', value: '' },
          documentation: '',
        },
      ],
      globalVariableLists: [],
      servers: [],
      remoteDevices: [],
      configurations: {
        resource: {
          tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
          instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
          globalVariables: [],
        },
      },
    },
  })

  return store
}

describe('useMonitorTree', () => {
  it('walks the project itself while no session is open, so a table can be laid out beforehand', () => {
    const store = storeWithProject()

    const { result } = renderHook(() => useMonitorTree(), { wrapper: createStoreWrapper(store) })

    expect([...result.current.keys()].sort()).toEqual(['main:motor', 'main:level'].sort())
  })

  it('keeps the tree it built while only the body of a POU changes', () => {
    const store = storeWithProject()

    const { result } = renderHook(() => useMonitorTree(), { wrapper: createStoreWrapper(store) })
    const before = result.current
    act(() => {
      store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'motor := TRUE;' } })
    })

    expect(result.current).toBe(before)
  })

  it('builds the tree again when a variable is declared', () => {
    const store = storeWithProject()

    const { result } = renderHook(() => useMonitorTree(), { wrapper: createStoreWrapper(store) })
    act(() => {
      store.getState().projectActions.createVariable({ scope: 'local', associatedPou: 'main', data: variable('alarm') })
    })

    expect([...result.current.keys()]).toContain('main:alarm')
  })

  it('hands over the session tree once the debugger publishes one', () => {
    const store = storeWithProject()
    const published: DebugTreeNode = {
      name: 'motor',
      fullPath: 'main.motor',
      compositeKey: 'main:motor',
      type: 'BOOL',
      isComplex: false,
      debugIndex: 7,
    }

    const { result } = renderHook(() => useMonitorTree(), { wrapper: createStoreWrapper(store) })
    act(() => {
      store.getState().workspaceActions.setDebugVariableTree(new Map([['main:motor', published]]))
    })

    expect([...result.current.keys()]).toEqual(['main:motor'])
    expect(result.current.get('main:motor')?.debugIndex).toBe(7)
  })

  it('answers with no tag for a project whose program has no instance to resolve', () => {
    const store = createTestStore()

    const { result } = renderHook(() => useMonitorTree(), { wrapper: createStoreWrapper(store) })

    expect(result.current.size).toBe(0)
  })
})
