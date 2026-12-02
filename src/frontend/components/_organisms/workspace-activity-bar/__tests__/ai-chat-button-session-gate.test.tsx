import { executeImportPlcopen } from '@root/frontend/services/import-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import type { OpenProjectResponseData } from '@root/frontend/store/slices/shared/types'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { ChatButton } from '../../../_molecules/workspace-activity-bar/default/chat'
import { DefaultWorkspaceActivityBar } from '../default'

/** A PLCopen XML file the importer parses into an empty project named `Imported`. */
const PLCOPEN_XML =
  '<?xml version="1.0"?><project><contentHeader name="Imported"/><types><dataTypes/><pous/></types><instances/></project>'

let store: OpenPLCStore

/** AI on for the deployment and consented to, so only the session's own flag decides. */
function enableAIForTheDeployment(): void {
  store.getState().aiActions.setAIEnabled(true)
  store.getState().aiActions.setAIConsented(true)
}

/** The smallest project the store opens. */
function openData(overrides: Partial<OpenProjectResponseData> = {}): OpenProjectResponseData {
  return {
    meta: { name: 'demo', type: 'plc-project', path: '/projects/demo' },
    projectData: {
      dataTypes: [],
      pous: [],
      configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
    },
    ...overrides,
  }
}

function renderButton() {
  return render(<ChatButton />, { wrapper: createStoreWrapper(store) })
}

/** Renders the whole activity bar and returns its items, the elements laid out in its column. */
function renderBarItems(): Element[] {
  store.getState().workspaceActions.setCanEdit(false)
  const { container } = render(<DefaultWorkspaceActivityBar />, {
    wrapper: createStoreWrapper(store, createTestPorts({ capabilities: EDITOR_CAPABILITIES })),
  })
  return Array.from(container.children)
}

/** The activity bar items that hold no element and no text, which the column still spaces out. */
function emptyItems(items: Element[]): Element[] {
  return items.filter((item) => item.childElementCount === 0 && (item.textContent ?? '') === '')
}

/** The two store switches that hide the AI chat button, each turned off on its own. */
const CHAT_HIDDEN_BY: ReadonlyArray<[string, () => void]> = [
  ['the session AI assistant is off', () => store.getState().workspaceActions.setAiAssistantEnabled(false)],
  ['AI is off for the deployment', () => store.getState().aiActions.setAIEnabled(false)],
]

beforeEach(() => {
  store = createTestStore()
  enableAIForTheDeployment()
})

describe('AI chat button with the session AI assistant off', () => {
  it('is not rendered', () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)

    renderButton()

    expect(screen.queryByTestId('ai-chat-button')).toBeNull()
    expect(screen.queryByRole('button', { name: 'AI Chat' })).toBeNull()
  })

  it('is not rendered after a project opens whose details say false', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))
    enableAIForTheDeployment()

    renderButton()

    expect(screen.queryByTestId('ai-chat-button')).toBeNull()
    expect(screen.queryByRole('button', { name: 'AI Chat' })).toBeNull()
  })

  it('stays hidden after a PLCopen import replaces the project', async () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))
    const project = createTestPorts({
      capabilities: EDITOR_CAPABILITIES,
      project: { pickPlcopenImportFile: () => Promise.resolve({ success: true, content: PLCOPEN_XML }) },
    }).project
    expect(await executeImportPlcopen(store, project)).toEqual({ success: true })
    enableAIForTheDeployment()

    renderButton()

    expect(screen.queryByTestId('ai-chat-button')).toBeNull()
  })

  it('stays hidden after a project is retrieved from a device', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))
    store
      .getState()
      .sharedWorkspaceActions.openRetrievedProject(
        openData({ meta: { name: 'retrieved', type: 'plc-project', path: '/scratch/retrieved' } }),
      )
    enableAIForTheDeployment()

    renderButton()

    expect(screen.queryByTestId('ai-chat-button')).toBeNull()
  })
})

describe('AI chat button with the session AI assistant on', () => {
  it('is rendered with its test id', () => {
    renderButton()

    expect(screen.getByTestId('ai-chat-button')).toBe(screen.getByRole('button', { name: 'AI Chat' }))
  })

  it.each([
    ['true', true],
    ['absent', undefined],
  ])('is rendered after a project opens whose details say %s', (_label, fromDetails) => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: fromDetails }))
    enableAIForTheDeployment()

    renderButton()

    expect(screen.getByTestId('ai-chat-button')).not.toBeNull()
  })

  it('opens the chat when clicked', () => {
    renderButton()

    fireEvent.click(screen.getByTestId('ai-chat-button'))

    expect(store.getState().ai.isChatOpen).toBe(true)
  })
})

describe('AI chat item in the activity bar', () => {
  it('holds the AI chat button in an item of its own when the assistant is on', () => {
    const items = renderBarItems()
    const button = screen.getByTestId('ai-chat-button')

    const item = items.find((candidate) => candidate.contains(button))

    expect(item).toBeDefined()
    expect(item).not.toBe(button)
  })

  it('has no empty item when the assistant is on', () => {
    expect(emptyItems(renderBarItems())).toEqual([])
  })

  it.each(CHAT_HIDDEN_BY)('has no empty item when %s', (_label, hideChat) => {
    hideChat()

    expect(emptyItems(renderBarItems())).toEqual([])
  })

  it.each(CHAT_HIDDEN_BY)('has one item fewer than with the chat button shown when %s', (_label, hideChat) => {
    const shown = renderBarItems().length
    cleanup()

    hideChat()

    expect(renderBarItems().length).toBe(shown - 1)
  })
})
