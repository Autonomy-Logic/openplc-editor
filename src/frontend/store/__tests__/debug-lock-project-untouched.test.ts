import type { OpenPLCStore } from '../index'
import { selectIsEditingLocked } from '../slices/workspace/selectors'
import { createTestStore } from '../testing'

let store: OpenPLCStore

const seedTank = () => {
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'ld' }).ok).toBe(true)
  expect(
    store.getState().projectActions.createVariable({
      scope: 'local',
      associatedPou: 'main',
      data: {
        name: 'PUMP_RUN',
        class: 'local',
        type: { definition: 'base-type', value: 'bool' },
        location: '',
        documentation: '',
      },
    }).ok,
  ).toBe(true)
  expect(store.getState().projectActions.createServer({ data: { name: 'OPCUA1', protocol: 'opcua' } }).ok).toBe(true)
}

describe('everything works again once the debugger closes (TC26)', () => {
  beforeEach(() => {
    store = createTestStore()
    seedTank()
  })

  it('should release the editing lock', () => {
    store.getState().workspaceActions.setDebuggerVisible(true)
    expect(selectIsEditingLocked(store.getState())).toBe(true)

    store.getState().workspaceActions.clearDebugState()

    expect(selectIsEditingLocked(store.getState())).toBe(false)
  })

  it('should let a variable be added through the store again', () => {
    store.getState().workspaceActions.setDebuggerVisible(true)
    store.getState().workspaceActions.clearDebugState()

    const result = store.getState().projectActions.createVariable({
      scope: 'local',
      associatedPou: 'main',
      data: {
        name: 'TANK_LEVEL',
        class: 'local',
        type: { definition: 'base-type', value: 'int' },
        location: '',
        documentation: '',
      },
    })

    expect(result.ok).toBe(true)
  })
})
