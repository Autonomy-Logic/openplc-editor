import { act, render } from '@testing-library/react'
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
import { createShadowStore } from '../../../../../../services/ai-shell/shadow-store'
import { buildPouDiff } from '../../../../../../services/pou-diff/pou-diff'
import type { OpenPLCStore } from '../../../../../../store'
import { createStoreWrapper, createTestPorts, createTestStore } from '../../../../../../store/testing'
import { EDITOR_CAPABILITIES } from '../../../../../../../middleware/shared/ports/platform-capabilities'
import { PouDiffProvider } from '../../pou-diff/context'
import { MonacoEditor } from '..'

const FILE_PATH = '/projects/demo/pous/programs/main.st'
const ON_DISK = 'x := 1;'
const AGENT = 'x := 2;'

const pouWith = (value: string): PLCPou => ({
  name: 'main',
  pouType: 'program',
  interface: { variables: [] },
  body: { language: 'st', value },
  documentation: '',
})

let store: OpenPLCStore
let reads: string[]
let watched: string[]
let listeners: ((filePath: string) => void)[]

const bodyOf = (target: OpenPLCStore) =>
  target.getState().project.data.pous.find((pou) => pou.name === 'main')?.body.value

function withPou(target: OpenPLCStore, pou: PLCPou) {
  const current = target.getState().project
  target.getState().projectActions.setProject({
    ...current,
    meta: { ...current.meta, path: '/projects/demo' },
    data: { ...current.data, pous: [pou] },
  })
}

/** A project port whose file on disk holds `ON_DISK`, recording every read and every watch. */
function watcherPorts() {
  return createTestPorts({
    capabilities: { ...EDITOR_CAPABILITIES, hasAIAssistant: false, hasEdgeAccount: false, hasFileWatcher: true },
    project: {
      readFileContent: (filePath: string) => {
        reads.push(filePath)
        return Promise.resolve({ success: true, content: `PROGRAM main\n  VAR\n  END_VAR\n${ON_DISK}\nEND_PROGRAM\n` })
      },
      watchFile: (filePath: string) => {
        watched.push(filePath)
        return Promise.resolve({ success: true })
      },
      unwatchFile: () => Promise.resolve({ success: true }),
      onFileExternalChange: (callback: (filePath: string) => void) => {
        listeners.push(callback)
        return () => {
          listeners = listeners.filter((listener) => listener !== callback)
        }
      },
    },
  })
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const editor = <MonacoEditor name='main' path='/pous/programs/main.st' language='st' />

beforeEach(() => {
  reads = []
  watched = []
  listeners = []
  store = createTestStore()
  withPou(store, pouWith(ON_DISK))
  store.getState().fileActions.setFiles({ files: { main: { type: 'program', filePath: FILE_PATH, saved: true } } })
})

describe('ST editor on a host with a file watcher', () => {
  it('reads the saved file when it mounts and when the file changes on disk', async () => {
    withPou(store, pouWith('x := 0;'))
    render(editor, { wrapper: createStoreWrapper(store, watcherPorts()) })
    await settle()

    expect(watched).toEqual([FILE_PATH])
    expect(reads).toEqual([FILE_PATH])
    expect(bodyOf(store)).toBe(ON_DISK)

    act(() => listeners.forEach((listener) => listener(FILE_PATH)))
    await settle()
    expect(reads).toEqual([FILE_PATH, FILE_PATH])
  })

  it('reads and watches nothing under a diff, whose body stays the changed one', async () => {
    const shadow = createShadowStore(store)
    withPou(shadow, pouWith(AGENT))
    const diff = buildPouDiff(store, shadow, { path: 'pous/programs/main.st', live: ON_DISK, agent: AGENT })
    if (!diff) throw new Error('no diff')
    expect(diff.store.getState().fileActions.getSavedState({ name: 'main' })).toBe(true)

    render(<PouDiffProvider diff={diff}>{editor}</PouDiffProvider>, {
      wrapper: createStoreWrapper(store, watcherPorts()),
    })
    await settle()
    act(() => listeners.forEach((listener) => listener(FILE_PATH)))
    await settle()

    expect(watched).toEqual([])
    expect(listeners).toEqual([])
    expect(reads).toEqual([])
    expect(bodyOf(diff.store)).toBe(AGENT)
  })

  it('reads and watches nothing in a review-only store drawn without the diff context', async () => {
    store.setState({ workspace: { ...store.getState().workspace, isReviewOnly: true } })
    withPou(store, pouWith(AGENT))
    render(editor, { wrapper: createStoreWrapper(store, watcherPorts()) })
    await settle()

    expect(watched).toEqual([])
    expect(reads).toEqual([])
    expect(bodyOf(store)).toBe(AGENT)
  })
})
