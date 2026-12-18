import { createTestStore } from '@root/frontend/store/testing'

import { hasPendingAgentChanges, setAgentSessionEnder } from '..'

describe('aiShell slice', () => {
  it('tracks running state, the review and errors, and resets', () => {
    const store = createTestStore()
    const actions = store.getState().aiShellActions
    expect(hasPendingAgentChanges(store.getState())).toBe(false)

    actions.setRunning(true)
    expect(hasPendingAgentChanges(store.getState())).toBe(true)
    actions.setRunning(false)

    actions.setReview({
      textChanges: [{ path: 'pous/programs/Main.st', live: 'a', agent: 'b' }],
      changeItems: [],
      failures: ['Task t: task t no longer exists'],
    })
    actions.setError('refused')
    actions.selectPath('pous/programs/Main.st')
    expect(store.getState().aiShell.revision).toBe(1)
    expect(store.getState().aiShell.selectedPath).toBe('pous/programs/Main.st')
    expect(store.getState().aiShell.failures).toHaveLength(1)
    expect(store.getState().aiShell.error).toBe('refused')
    expect(hasPendingAgentChanges(store.getState())).toBe(true)

    actions.reset()
    expect(store.getState().aiShell).toEqual({
      running: false,
      reviewing: false,
      textChanges: [],
      changeItems: [],
      failures: [],
      error: null,
      revision: 0,
      selectedPath: null,
    })
  })

  it('ends the agent session registered for its own store, and none once it is cleared', () => {
    const store = createTestStore()
    const other = createTestStore()
    const end = vi.fn()
    store.getState().aiShellActions.endSession()
    setAgentSessionEnder(store, end)
    other.getState().aiShellActions.endSession()
    expect(end).not.toHaveBeenCalled()
    store.getState().aiShellActions.endSession()
    expect(end).toHaveBeenCalledTimes(1)
    setAgentSessionEnder(store, undefined)
    store.getState().aiShellActions.endSession()
    expect(end).toHaveBeenCalledTimes(1)
  })
})
