import { EDITOR_CAPABILITIES } from '../../../middleware/shared/ports/platform-capabilities'
import type { ProjectPort } from '../../../middleware/shared/ports/project-port'
import { executeImportPlcopen } from '../../services/import-actions'
import type { OpenPLCStore } from '../index'
import type { OpenProjectResponseData } from '../slices/shared/types'
import { createTestPorts, createTestStore } from '../testing'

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

/** A PLCopen XML file the importer parses into an empty project named `Imported`. */
const PLCOPEN_XML =
  '<?xml version="1.0"?><project><contentHeader name="Imported"/><types><dataTypes/><pous/></types><instances/></project>'

/** A project port whose import picker returns `PLCOPEN_XML`. */
function importPort(): ProjectPort {
  return createTestPorts({
    capabilities: EDITOR_CAPABILITIES,
    project: { pickPlcopenImportFile: () => Promise.resolve({ success: true, content: PLCOPEN_XML }) },
  }).project
}

/** Imports `PLCOPEN_XML` over the open project through File > Import from PLCOpen XML. */
async function importPlcopen(): Promise<void> {
  const result = await executeImportPlcopen(store, importPort())
  expect(result).toEqual({ success: true })
  expect(store.getState().project.meta.name).toBe('Imported')
}

/** Loads a project retrieved from a device, as the retrieve flow builds it: without the field. */
function retrieveProject(): void {
  store
    .getState()
    .sharedWorkspaceActions.openRetrievedProject(
      openData({ meta: { name: 'retrieved', type: 'plc-project', path: '/scratch/retrieved' } }),
    )
  expect(store.getState().project.meta.name).toBe('retrieved')
}

describe('replacing the content of the open project inside a session', () => {
  it('keeps the AI assistant off after a PLCopen import', async () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    await importPlcopen()

    expect(aiAssistantEnabled()).toBe(false)
  })

  it('keeps the AI assistant off after a project is retrieved from a device', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))

    retrieveProject()

    expect(aiAssistantEnabled()).toBe(false)
  })

  it('keeps the AI assistant on after a PLCopen import', async () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: true }))

    await importPlcopen()

    expect(aiAssistantEnabled()).toBe(true)
  })

  it('keeps the AI assistant on after a project is retrieved from a device', () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: true }))

    retrieveProject()

    expect(aiAssistantEnabled()).toBe(true)
  })

  it('turns the AI assistant back on when a project without the field opens after an AI-off import', async () => {
    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData({ aiAssistantEnabled: false }))
    await importPlcopen()

    store.getState().sharedWorkspaceActions.handleOpenProjectResponse(openData())

    expect(aiAssistantEnabled()).toBe(true)
  })
})
