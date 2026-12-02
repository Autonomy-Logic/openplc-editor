import { act, render, screen } from '@testing-library/react'
import { useEffect } from 'react'

vi.mock('monaco-editor', () => {
  const mockStub = (): object =>
    new Proxy(function stub() {}, {
      get: (_target, prop) => (prop === 'then' || typeof prop === 'symbol' ? undefined : mockStub()),
      has: () => true,
      apply: () => mockStub(),
      construct: () => mockStub(),
    })
  const members = [
    'editor',
    'languages',
    'Uri',
    'Range',
    'Selection',
    'Position',
    'MarkerSeverity',
    'KeyMod',
    'KeyCode',
  ]
  return Object.fromEntries(members.map((name) => [name, mockStub()]))
})

vi.mock('vscode-languageserver-protocol', () => {
  const requestTypes = [
    'CompletionRequest',
    'DefinitionRequest',
    'DocumentFormattingRequest',
    'DocumentSymbolRequest',
    'HoverRequest',
    'ReferencesRequest',
    'SignatureHelpRequest',
    'PublishDiagnosticsNotification',
    'DidChangeTextDocumentNotification',
    'DidCloseTextDocumentNotification',
    'DidOpenTextDocumentNotification',
    'InitializedNotification',
    'InitializeRequest',
    'SemanticTokensRefreshRequest',
    'SemanticTokensRequest',
  ]
  return Object.fromEntries(requestTypes.map((name) => [name, { type: name }]))
})

vi.mock('vscode-languageserver-protocol/browser', () => ({
  BrowserMessageReader: class {},
  BrowserMessageWriter: class {},
  createMessageConnection: () => ({ listen: () => undefined, dispose: () => undefined }),
}))

vi.mock('@monaco-editor/react', () => {
  type MockEditorProps = {
    options?: { inlineSuggest?: { enabled?: boolean } }
    onMount?: (editor: object, monaco: object) => void
  }
  const mockStub = (): object =>
    new Proxy(function stub() {}, {
      get: (_target, prop) => (prop === 'then' || typeof prop === 'symbol' ? undefined : mockStub()),
      apply: () => mockStub(),
      construct: () => mockStub(),
    })
  const mockWithMembers = (members: Record<string, unknown>): object =>
    new Proxy(members, {
      get: (target, prop) =>
        prop in target ? Reflect.get(target, prop) : typeof prop === 'symbol' ? undefined : mockStub(),
    })
  const MockEditor = ({ options, onMount }: MockEditorProps) => {
    useEffect(() => {
      const uri = { scheme: 'inmemory', fsPath: '/main.st', toString: () => 'inmemory://pou/main.st' }
      const model = mockWithMembers({ uri, getValue: () => 'x := 1;', setValue: () => undefined })
      const monaco = mockWithMembers({
        KeyMod: { CtrlCmd: 2048, Shift: 1024 },
        KeyCode: { Tab: 2, KeyL: 42, KeyS: 49 },
      })
      onMount?.(mockWithMembers({ getModel: () => model, getPosition: () => null }), monaco)
    }, [])
    return (
      <div data-testid='monaco-stub' data-inline-suggest={options?.inlineSuggest?.enabled === true ? 'on' : 'off'} />
    )
  }
  return {
    __esModule: true,
    default: MockEditor,
    Editor: MockEditor,
    DiffEditor: () => null,
    loader: { config: () => undefined, init: () => Promise.resolve() },
  }
})

import type { PLCPou } from '../../../../../../../middleware/shared/ports/types'
import { __resetInlineCompletionsForTests } from '../../../../../../services/ai/inline-completions'
import type { OpenPLCStore } from '../../../../../../store'
import { createStoreWrapper, createTestPorts, createTestStore } from '../../../../../../store/testing'
import { EDITOR_CAPABILITIES } from '../../../../../../../middleware/shared/ports/platform-capabilities'
import { MonacoEditor } from '..'

let store: OpenPLCStore
let warmCacheCalls = 0

const MAIN: PLCPou = {
  name: 'main',
  pouType: 'program',
  interface: { variables: [] },
  body: { language: 'st', value: 'x := 1;' },
  documentation: '',
}

function renderEditor() {
  const ports = createTestPorts({
    capabilities: { ...EDITOR_CAPABILITIES, hasAIAssistant: true, hasEdgeAccount: false, hasFileWatcher: false },
    ai: {
      warmCache: () => {
        warmCacheCalls += 1
      },
    },
    edgeAccount: {
      session: {
        isExpired: () => false,
        isAbsent: () => false,
        onExpired: () => () => undefined,
        onRestored: () => () => undefined,
        markRestored: () => undefined,
      },
    },
  })
  return render(<MonacoEditor name='main' path='/pous/programs/main.st' language='st' />, {
    wrapper: createStoreWrapper(store, ports),
  })
}

/** Renders the ST editor and lets the stub editor's mount, and the effects it sets off, settle. */
async function renderMountedEditor(): Promise<void> {
  renderEditor()
  await act(() => Promise.resolve())
}

beforeEach(() => {
  __resetInlineCompletionsForTests()
  warmCacheCalls = 0
  store = createTestStore()
  const current = store.getState().project
  store.getState().projectActions.setProject({ ...current, data: { ...current.data, pous: [MAIN] } })
  store.getState().aiActions.setAIEnabled(true)
  store.getState().aiActions.setAIConsented(true)
  store.getState().aiActions.setPreference('inlineCompletionsEnabled', true)
})

describe('ST editor with the session AI assistant off', () => {
  it('registers no inline completion, so the AI cache is never warmed', async () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)

    await renderMountedEditor()

    expect(warmCacheCalls).toBe(0)
  })

  it('does not turn inline suggestions on', async () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)

    await renderMountedEditor()

    expect(screen.getByTestId('monaco-stub').getAttribute('data-inline-suggest')).toBe('off')
  })
})

describe('ST editor with the session AI assistant on', () => {
  it('registers inline completion and warms the AI cache once', async () => {
    await renderMountedEditor()

    expect(warmCacheCalls).toBe(1)
  })

  it('turns inline suggestions on', async () => {
    await renderMountedEditor()

    expect(screen.getByTestId('monaco-stub').getAttribute('data-inline-suggest')).toBe('on')
  })
})
