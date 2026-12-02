import type { OpenPLCStore } from '../index'
import type { OpenProjectResponseData } from '../slices/shared/types'
import { createTestStore } from '../testing'

let store: OpenPLCStore

beforeEach(() => {
  store = createTestStore()
})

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

/** Reads `workspace.aiAssistantEnabled`: off only after an explicit `false` from the opened project's details. */
const aiAssistantEnabled = (): boolean => store.getState().workspace.aiAssistantEnabled

describe('workspace.aiAssistantEnabled', () => {
  it('starts on', () => {
    expect(aiAssistantEnabled()).toBe(true)
  })

  it('is turned off by the action', () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)

    expect(aiAssistantEnabled()).toBe(false)
  })

  it('can be turned back on by the action', () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)
    store.getState().workspaceActions.setAiAssistantEnabled(true)

    expect(aiAssistantEnabled()).toBe(true)
  })

  it('is back on after the workspace is cleared', () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)

    store.getState().workspaceActions.clearWorkspace()

    expect(aiAssistantEnabled()).toBe(true)
  })
})

describe('opening a project', () => {
  it('turns the AI assistant off when the details say false', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    expect(aiAssistantEnabled()).toBe(false)
  })

  it('keeps the AI assistant off for a project that opens empty and read-only', () => {
    store
      .getState()
      .sharedWorkspaceActions.handleOpenProjectResponse(
        openData({ aiAssistantEnabled: false, fatalErrors: ['main is unreadable'] }),
      )

    expect(aiAssistantEnabled()).toBe(false)
  })

  it.each([
    ['true', true],
    ['absent', undefined],
  ])('turns the AI assistant back on when the details say %s', (_label, fromDetails) => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: fromDetails }))

    expect(aiAssistantEnabled()).toBe(true)
  })

  it('restores the default when another project without the field opens after an AI-off session', () => {
    const other = openData({ meta: { name: 'other', type: 'plc-project', path: '/projects/other' } })
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(other)

    expect(aiAssistantEnabled()).toBe(true)
  })

  it('is back on once an AI-off project is closed', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    store.getState().sharedWorkspaceActions.clearStatesOnCloseProject()

    expect(aiAssistantEnabled()).toBe(true)
  })
})
