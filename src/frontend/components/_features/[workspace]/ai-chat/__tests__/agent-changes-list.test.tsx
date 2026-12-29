import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { AgentChangesList } from '../agent-changes-list'

const MAIN = 'pous/programs/Main.st'

let store: OpenPLCStore

async function agent(command: string) {
  const result = await agentShellSession(store).run(command)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

const wrapper = () => ({ wrapper: createStoreWrapper(store) })

beforeEach(async () => {
  store = createTestStore()
  await agent('openplc pou create Main --type program --language st')
  await agent('openplc datatype create Point --kind structure')
  await agent(`sed -i 's/END_VAR/  p : Point;\\nEND_VAR/' ${MAIN}`)
  expect(await agentShellSession(store).acceptAll()).toBe(true)
})

afterEach(() => {
  cleanup()
  endAgentShellSession(store)
})

describe('agent changes list', () => {
  it('shows a file changed only by a command as a preview with no buttons of its own', async () => {
    await agent('openplc datatype rename Point Coord')
    const [item] = store.getState().aiShell.changeItems
    render(<AgentChangesList />, wrapper())

    expect(screen.queryByRole('button', { name: `Accept ${MAIN}` })).toBeNull()
    expect(screen.queryByRole('button', { name: `Reject ${MAIN}` })).toBeNull()
    expect(screen.getAllByTitle(`Preview: accept or reject '${item.summary}'`).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByTitle(`${MAIN}: open with its changes`))
    expect(store.getState().tabs.some((tab) => tab.name === 'Main')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(store.getState().aiShell.changeItems).toEqual([]))
    expect(store.getState().aiShell.textChanges).toEqual([])
    expect(store.getState().project.data.dataTypes.map((dataType) => dataType.name)).toEqual(['Coord'])
  })

  it('keeps the buttons of a file the agent wrote', async () => {
    await agent(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    render(<AgentChangesList />, wrapper())
    expect(screen.getByRole('button', { name: `Reject ${MAIN}` })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: `Accept ${MAIN}` }))
    await waitFor(() => expect(store.getState().aiShell.textChanges).toEqual([]))
    const body = store.getState().project.data.pous.find((pou) => pou.name === 'Main')?.body.value
    expect(body).toContain('x := 1;')
  })

  it('shows that changes are being applied from the click until the last one is accepted', async () => {
    await agent(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    await agent('openplc datatype rename Point Coord')
    render(<AgentChangesList />, wrapper())
    expect(screen.queryByRole('status')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Accept all' }))
    expect(screen.getByRole('status').textContent).toBe('Applying changes…')
    expect(store.getState().aiShell.reviewing).toBe('all')
    expect(screen.queryByRole('button', { name: 'Accept all' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reject all' })).toBeNull()
    expect(screen.getByRole('button', { name: `Accept ${MAIN}` })).toHaveProperty('disabled', true)

    await waitFor(() => expect(store.getState().aiShell.reviewing).toBeNull())
    expect(store.getState().aiShell.changeItems).toEqual([])
    expect(store.getState().aiShell.textChanges).toEqual([])
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the indicator in place of the buttons of the one change being applied', async () => {
    await agent(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    render(<AgentChangesList />, wrapper())
    fireEvent.click(screen.getByRole('button', { name: `Accept ${MAIN}` }))
    expect(screen.getByRole('status').textContent).toBe('Applying…')
    expect(screen.queryByRole('button', { name: `Accept ${MAIN}` })).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept all' })).toHaveProperty('disabled', true)
    await waitFor(() => expect(store.getState().aiShell.textChanges).toEqual([]))
  })

  it('disables every accept and reject while the debugger is open, and enables them when it closes', async () => {
    await agent(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    await agent('openplc task add Fast --interval T#10ms')
    store.getState().workspaceActions.setDebuggerVisible(true)
    render(<AgentChangesList />, wrapper())

    const project = JSON.stringify(store.getState().project.data)
    const reviewButtons = () =>
      screen.getAllByRole('button').filter((button) => /^(Accept|Reject)/.test(button.textContent ?? ''))
    expect(reviewButtons().map((button) => button.textContent)).toEqual([
      'Reject all',
      'Accept all',
      'Reject',
      'Accept',
      'Reject',
      'Accept',
    ])
    for (const button of reviewButtons()) expect(button).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Accept all' }))
    expect(store.getState().aiShell.reviewing).toBeNull()
    expect(JSON.stringify(store.getState().project.data)).toBe(project)

    act(() => store.getState().workspaceActions.clearDebugState())
    expect(reviewButtons().filter((button) => button.hasAttribute('disabled'))).toEqual([])
  })

  it('dismisses the changes that no longer apply', async () => {
    await agent(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    store.getState().pouActions.delete('Main')
    await agentShellSession(store).publish()
    render(<AgentChangesList />, wrapper())
    expect(screen.getByText(`No longer applies: ${MAIN} no longer exists`)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the changes that no longer apply' }))
    await waitFor(() => expect(store.getState().aiShell.failures).toEqual([]))
    expect(agentShellSession(store).overlay.hasPending()).toBe(false)
  })
})
