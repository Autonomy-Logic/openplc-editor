import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { act, renderHook } from '@testing-library/react'

import { useMonitoringPlacement } from '../use-monitoring-placement'

function renderPlacement() {
  const store = createTestStore()
  const { result } = renderHook(() => useMonitoringPlacement(), { wrapper: createStoreWrapper(store) })
  const tabNames = () => store.getState().tabs.map((tab) => tab.name)
  return { store, result, tabNames }
}

describe('useMonitoringPlacement', () => {
  it('opens the tables as a tab until the user docks them', () => {
    const { store, result, tabNames } = renderPlacement()

    act(() => result.current.open())

    expect(tabNames()).toEqual(['Monitoring'])
    expect(store.getState().editor.type).toBe('plc-monitoring')
    expect(store.getState().workspace.monitoringDock).toEqual({ isPreferred: false, isOpen: false })
  })

  it('docks the tables, closing their tab, and opens them docked from then on', () => {
    const { store, result, tabNames } = renderPlacement()

    act(() => result.current.open())
    act(() => result.current.dock())
    expect(tabNames()).toEqual([])
    expect(result.current.isDocked).toBe(true)
    expect(result.current.isDockOpen).toBe(true)

    act(() => result.current.hide())
    expect(store.getState().workspace.monitoringDock).toEqual({ isPreferred: true, isOpen: false })

    act(() => result.current.open())
    expect(store.getState().workspace.monitoringDock).toEqual({ isPreferred: true, isOpen: true })
    expect(tabNames()).toEqual([])
  })

  it('leaves the open tabs alone when docking with no monitoring tab open', () => {
    const { store, result, tabNames } = renderPlacement()
    act(() => {
      store.getState().tabsActions.updateTabs({ name: 'main', elementType: { type: 'program', language: 'st' } })
      store.getState().tabsActions.updateTabs({ name: 'other', elementType: { type: 'program', language: 'st' } })
      store.getState().tabsActions.setSelectedTab('main')
    })

    act(() => result.current.dock())

    expect(tabNames()).toEqual(['main', 'other'])
    expect(store.getState().selectedTab).toBe('main')
  })

  it('goes back to a tab, and opens there from then on', () => {
    const { store, result, tabNames } = renderPlacement()

    act(() => result.current.dock())
    act(() => result.current.openAsTab())

    expect(store.getState().workspace.monitoringDock).toEqual({ isPreferred: false, isOpen: false })
    expect(tabNames()).toEqual(['Monitoring'])

    act(() => result.current.open())
    expect(tabNames()).toEqual(['Monitoring'])
    expect(store.getState().workspace.monitoringDock.isOpen).toBe(false)
  })
})
