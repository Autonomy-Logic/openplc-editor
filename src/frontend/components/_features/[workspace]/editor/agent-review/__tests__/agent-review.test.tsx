import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { AgentReviewEditor } from '..'

vi.mock('@root/frontend/components/_features/[workspace]/editor/diff-viewer/file-diff-view', () => ({
  FileDiffView: ({ filePath, current }: { filePath: string; current: string }) => (
    <pre data-testid='diff'>{`${filePath}\n${current}`}</pre>
  ),
}))

let store: OpenPLCStore

async function agent(command: string) {
  const result = await agentShellSession(store).run(command)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

beforeEach(async () => {
  store = createTestStore()
  await agent('openplc pou create Main --type program --language st')
  await agentShellSession(store).acceptAll()
})

afterEach(() => {
  cleanup()
  endAgentShellSession(store)
})

describe('agent review tab', () => {
  it('says when nothing waits for review', () => {
    render(<AgentReviewEditor />, { wrapper: createStoreWrapper(store) })
    expect(screen.getByText('No changes waiting for review.')).toBeTruthy()
  })

  it('lists command changes and accepts them in order', async () => {
    await agent('openplc task add Slow --interval T#100ms')
    await agent('openplc task add Fast --interval T#10ms')
    render(<AgentReviewEditor />, { wrapper: createStoreWrapper(store) })
    const accepts = screen.getAllByRole('button', { name: 'Accept' })
    expect(accepts[1].hasAttribute('disabled')).toBe(true)
    fireEvent.click(accepts[0])
    await waitFor(() => expect(store.getState().aiShell.changeItems.length).toBe(1))
    expect(store.getState().project.data.configurations.resource.tasks.some((task) => task.name === 'Slow')).toBe(true)
  })

  it('shows a code diff and accepts the whole file', async () => {
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' pous/programs/Main.st`)
    render(<AgentReviewEditor />, { wrapper: createStoreWrapper(store) })
    await waitFor(() => expect(screen.getAllByText('pous/programs/Main.st').length).toBeGreaterThan(0))
    expect(screen.getAllByText(/^(Changed|Added) at line/).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Accept file' }))
    await waitFor(() => expect(store.getState().aiShell.textChanges).toEqual([]))
  })

  it('rejects everything', async () => {
    await agent('openplc task add Slow --interval T#100ms')
    render(<AgentReviewEditor />, { wrapper: createStoreWrapper(store) })
    fireEvent.click(screen.getByRole('button', { name: 'Reject all' }))
    await waitFor(() => expect(screen.getByText('No changes waiting for review.')).toBeTruthy())
  })
})
