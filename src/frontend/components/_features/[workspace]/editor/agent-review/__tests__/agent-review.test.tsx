import { AgentChangesList } from '@root/frontend/components/_features/[workspace]/ai-chat/agent-changes-list'
import { AGENT_REVIEW_TAB, agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import type { AgentReviewEditor as ReviewEditor } from '..'
import type { AgentPouReviewBoundary as Boundary } from '../pou-review'
import type { VariablesDiff as Variables } from '../../pou-diff/variables-diff'

vi.mock('@root/frontend/components/_features/[workspace]/editor/diff-viewer/file-diff-view', () => ({
  FileDiffView: ({ filePath, current }: { filePath: string; current: string }) => (
    <pre data-testid='diff'>{`${filePath}\n${current}`}</pre>
  ),
}))

vi.mock('@root/frontend/components/_features/[workspace]/editor/diff-viewer/text-diff-view', () => ({
  TextDiffView: ({ original, modified }: { original: string; modified: string }) => (
    <pre data-testid='text-diff'>{`${original}\n=====\n${modified}`}</pre>
  ),
}))

vi.mock('@root/frontend/components/_features/[workspace]/editor/monaco', () => ({
  MonacoEditor: ({ name }: { name: string }) => <pre data-testid='code-editor'>{name}</pre>,
}))

vi.mock('@root/frontend/components/_features/[workspace]/editor/graphical', () => ({
  GraphicalEditor: ({ name }: { name: string }) => <pre data-testid='diagram-editor'>{name}</pre>,
}))

const MAIN = 'pous/programs/Main.st'
const GLOBALS = 'globals/Resource.var'

let store: OpenPLCStore
let AgentReviewEditor: typeof ReviewEditor
let AgentPouReviewBoundary: typeof Boundary
let VariablesDiff: typeof Variables

// Loaded after the mocks above are registered, which a static import does not wait for in every runner.
beforeAll(async () => {
  AgentReviewEditor = (await import('..')).AgentReviewEditor
  AgentPouReviewBoundary = (await import('../pou-review')).AgentPouReviewBoundary
  VariablesDiff = (await import('../../pou-diff/variables-diff')).VariablesDiff
})

async function agent(command: string) {
  const result = await agentShellSession(store).run(command)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

const wrapper = () => ({ wrapper: createStoreWrapper(store) })

beforeEach(async () => {
  store = createTestStore()
  await agent('openplc pou create Main --type program --language st')
  await agentShellSession(store).acceptAll()
})

afterEach(() => {
  cleanup()
  endAgentShellSession(store)
})

describe('agent changes list in the chat', () => {
  it('shows nothing when nothing waits for review', () => {
    const { container } = render(<AgentChangesList />, wrapper())
    expect(container.textContent).toBe('')
  })

  it('lists command changes and accepts them in order', async () => {
    await agent('openplc task add Slow --interval T#100ms')
    await agent('openplc task add Fast --interval T#10ms')
    render(<AgentChangesList />, wrapper())
    expect(screen.getByText('2 changes to review')).toBeTruthy()
    const accepts = screen.getAllByRole('button', { name: 'Accept' })
    expect(accepts[1].hasAttribute('disabled')).toBe(true)
    fireEvent.click(accepts[0])
    await waitFor(() => expect(store.getState().aiShell.changeItems.length).toBe(1))
    expect(store.getState().project.data.configurations.resource.tasks.some((task) => task.name === 'Slow')).toBe(true)
  })

  it('lists every changed file with its line counts and accepts or rejects one', async () => {
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' ${MAIN}`)
    await agent(`sed -i 's/END_VAR/  LineSpeed : INT;\\nEND_VAR/' ${GLOBALS}`)
    render(<AgentChangesList />, wrapper())
    expect(screen.getByText('Main.st')).toBeTruthy()
    expect(screen.getByText('Resource.var')).toBeTruthy()
    expect(screen.getAllByText(/^\+[1-9]\d*$/)).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: `Reject ${GLOBALS}` }))
    await waitFor(() => expect(store.getState().aiShell.textChanges.map((change) => change.path)).toEqual([MAIN]))
    fireEvent.click(screen.getByRole('button', { name: `Accept ${MAIN}` }))
    await waitFor(() => expect(store.getState().aiShell.textChanges).toEqual([]))
    const main = store.getState().project.data.pous.find((pou) => pou.name === 'Main')
    expect(main?.interface?.variables.some((variable) => variable.name === 'speed')).toBe(true)
  })

  it('opens a changed POU in its own editor and any other file in the review tab', async () => {
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' ${MAIN}`)
    await agent(`sed -i 's/END_VAR/  LineSpeed : INT;\\nEND_VAR/' ${GLOBALS}`)
    render(<AgentChangesList />, wrapper())
    fireEvent.click(screen.getByText('Main.st'))
    expect(store.getState().editor.meta.name).toBe('Main')
    fireEvent.click(screen.getByText('Resource.var'))
    expect(store.getState().editor.meta.name).toBe(AGENT_REVIEW_TAB)
    expect(store.getState().aiShell.selectedPath).toBe(GLOBALS)
  })

  it('rejects everything', async () => {
    await agent('openplc task add Slow --interval T#100ms')
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' ${MAIN}`)
    const { container } = render(<AgentChangesList />, wrapper())
    fireEvent.click(screen.getByRole('button', { name: 'Reject all' }))
    await waitFor(() => expect(container.textContent).toBe(''))
    expect(store.getState().project.data.configurations.resource.tasks.some((task) => task.name === 'Slow')).toBe(false)
  })
})

describe('agent review tab', () => {
  it('says when nothing waits for review', () => {
    render(<AgentReviewEditor />, wrapper())
    expect(screen.getByText('No changes waiting for review.')).toBeTruthy()
  })

  it('shows the selected file as a text diff and accepts it', async () => {
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' ${MAIN}`)
    await agent(`sed -i 's/END_VAR/  LineSpeed : INT;\\nEND_VAR/' ${GLOBALS}`)
    store.getState().aiShellActions.selectPath(GLOBALS)
    render(<AgentReviewEditor />, wrapper())
    expect(screen.getByTestId('diff').textContent).toContain(`${GLOBALS}\n`)
    expect(screen.getByTestId('diff').textContent).toContain('LineSpeed : INT;')
    fireEvent.click(screen.getByRole('button', { name: 'Accept file' }))
    await waitFor(() => expect(store.getState().aiShell.textChanges.map((change) => change.path)).toEqual([MAIN]))
    expect(screen.getByTestId('diff').textContent).toContain(`${MAIN}\n`)
    fireEvent.click(screen.getByRole('button', { name: 'Reject file' }))
    await waitFor(() => expect(screen.getByText('No changes waiting for review.')).toBeTruthy())
  })

  it('draws a POU the agent created with the editor of its language', async () => {
    await agent('openplc pou create Dosing --type function-block --language st')
    const created = store.getState().aiShell.textChanges.find((change) => change.path.endsWith('Dosing.st'))
    store.getState().aiShellActions.selectPath(created?.path ?? null)
    render(<AgentReviewEditor />, wrapper())
    await waitFor(() => expect(screen.getByTestId('code-editor').textContent).toBe('Dosing'))
    expect(screen.queryByRole('button', { name: 'View as text' })).toBeNull()
    // A POU that exists only through a pending command is a preview: it is settled with that command.
    expect(screen.queryByRole('button', { name: 'Accept file' })).toBeNull()
    expect(screen.getByText(/accept or reject it in the changes list/)).toBeTruthy()
  })
})

describe('variables of a POU under review', () => {
  it('shows the declarations as text, the project on one side and the agent on the other', async () => {
    await agent(`sed -i 's/END_VAR/  speed : INT;\\nEND_VAR/' ${MAIN}`)
    render(
      <AgentPouReviewBoundary name='Main'>{(review) => review && <VariablesDiff />}</AgentPouReviewBoundary>,
      wrapper(),
    )
    const [before, after] = (screen.getByTestId('text-diff').textContent ?? '').split('=====')
    expect(screen.getByLabelText('Changed variables')).toBeTruthy()
    expect(before).not.toContain('speed : INT;')
    expect(after).toContain('speed : INT;')
  })
})
