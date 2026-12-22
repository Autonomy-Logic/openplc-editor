import { createClientAgentHistoryStore } from '@root/backend/shared/ai-agent/agent-history/client-history-store'
import { createMemoryAgentHistoryFiles, sampleConversation } from '@root/backend/shared/ai-agent/agent-history/testing'
import { type AgentHistoryStore, UNLIMITED_AGENT_HISTORY } from '@root/middleware/shared/ports/agent-history'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { AIConversationList } from '../ai-conversation-list'

async function filledStore(): Promise<AgentHistoryStore> {
  const store = createClientAgentHistoryStore(
    { files: createMemoryAgentHistoryFiles(), localProjectLocation: (path) => path },
    { userId: 'u1', projectPath: '/plc/pump', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY },
  )
  await store.save(sampleConversation('c1', Date.now() - 2000, 'Timer'))
  await store.save(sampleConversation('c2', Date.now() - 1000, 'Counter'))
  return store
}

function renderList(history: AgentHistoryStore, handlers: { onRemoved?: (id: string | null) => void } = {}) {
  const onSelect = vi.fn()
  const onNewChat = vi.fn()
  const onRemoved = handlers.onRemoved ?? vi.fn()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AIConversationList
        history={history}
        historyKey='test'
        currentConversationId='c2'
        onSelect={onSelect}
        onNewChat={onNewChat}
        onRemoved={onRemoved}
      />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }))
  return { onSelect, onNewChat, onRemoved }
}

describe('the agent conversation history list', () => {
  it('lists the conversations newest first, every control with the pointer cursor', async () => {
    const { onSelect } = renderList(await filledStore())
    await screen.findByText('Counter')
    const titles = screen.getAllByText(/^(Timer|Counter)$/).map((node) => node.textContent)
    expect(titles).toEqual(['Counter', 'Timer'])
    for (const button of screen.getAllByRole('button')) expect(button.className).toContain('cursor-pointer')
    // The title leaves room for the row's controls whenever they show.
    const titleButton = screen.getByText('Timer').closest('button')
    expect(titleButton?.className).toContain('group-hover:pr-12')
    expect(titleButton?.className).toContain('group-focus-within:pr-12')
    fireEvent.click(screen.getByText('Timer'))
    expect(onSelect).toHaveBeenCalledWith('c1')
  })

  it('deletes one conversation after the confirmation, and not before', async () => {
    const history = await filledStore()
    const onRemoved = vi.fn()
    renderList(history, { onRemoved })
    await screen.findByText('Timer')
    const deleteTimer = within(screen.getByText('Timer').closest('li') ?? document.body).getByRole('button', {
      name: 'Delete',
    })
    fireEvent.click(deleteTimer)
    const confirm = screen.getByRole('alertdialog')
    expect(confirm.textContent).toContain('Delete "Timer"?')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect((await history.list()).map((summary) => summary.id)).toEqual(['c2', 'c1'])

    fireEvent.click(
      within(screen.getByText('Timer').closest('li') ?? document.body).getByRole('button', { name: 'Delete' }),
    )
    for (const button of within(screen.getByRole('alertdialog')).getAllByRole('button')) {
      expect(button.className).toContain('cursor-pointer')
    }
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith('c1'))
    expect((await history.list()).map((summary) => summary.id)).toEqual(['c2'])
    await waitFor(() => expect(screen.queryByText('Timer')).toBeNull())
    expect(screen.getByText('Counter')).toBeTruthy()
  })

  it("clears the project's history after the confirmation", async () => {
    const history = await filledStore()
    const onRemoved = vi.fn()
    renderList(history, { onRemoved })
    await screen.findByText('Timer')
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }))
    const confirm = screen.getByRole('alertdialog')
    expect(confirm.textContent).toContain('Clear the history of this project?')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Clear history' }))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith(null))
    expect(await history.list()).toEqual([])
    await screen.findByText('No conversations yet for this project.')
    expect(screen.queryByRole('button', { name: 'Clear history' })).toBeNull()
  })

  it('says so when a conversation cannot be deleted', async () => {
    const history = await filledStore()
    const failing: AgentHistoryStore = { ...history, remove: () => Promise.reject(new Error('disk full')) }
    const onRemoved = vi.fn()
    renderList(failing, { onRemoved })
    await screen.findByText('Timer')
    fireEvent.click(
      within(screen.getByText('Timer').closest('li') ?? document.body).getByRole('button', { name: 'Delete' }),
    )
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The conversation could not be deleted.')
    expect(onRemoved).not.toHaveBeenCalled()
  })
})
