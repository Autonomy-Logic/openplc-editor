import { act, render, screen } from '@testing-library/react'
import { forwardRef, type ReactNode, useImperativeHandle } from 'react'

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

vi.mock('@monaco-editor/react', () => ({
  __esModule: true,
  default: () => <div data-testid='monaco-stub' />,
  Editor: () => <div data-testid='monaco-stub' />,
  DiffEditor: () => <div data-testid='monaco-diff-stub' />,
  loader: { config: () => undefined, init: () => Promise.resolve() },
}))

vi.mock('@root/frontend/components/_organisms/panel', () => {
  type MockPanelProps = { children?: ReactNode; id?: string; 'data-testid'?: string }
  const ResizablePanel = forwardRef<object, MockPanelProps>(({ children, id, 'data-testid': testId }, ref) => {
    useImperativeHandle(ref, () => ({
      collapse: () => undefined,
      expand: () => undefined,
      resize: () => undefined,
      isCollapsed: () => true,
      isExpanded: () => false,
      getSize: () => 0,
      getId: () => id ?? '',
    }))
    return (
      <div id={id} data-testid={testId}>
        {children}
      </div>
    )
  })
  return {
    ResizablePanelGroup: ({ children }: MockPanelProps) => <div>{children}</div>,
    ResizablePanel,
    ResizableHandle: () => null,
  }
})

import { EDITOR_CAPABILITIES } from '../../../middleware/shared/ports/platform-capabilities'
import { ExtensionPanelProvider } from '../../../middleware/shared/providers'
import type { OpenPLCStore } from '../../store'
import { createStoreWrapper, createTestPorts, createTestStore } from '../../store/testing'
import { WorkspaceScreen } from '../workspace-screen'

let store: OpenPLCStore

/** Stands in for the platform's chat panel, so the test sees whether the screen mounts it. */
function FakeChatPanel() {
  return <div data-testid='fake-chat-panel-content' />
}

function renderScreen() {
  const ports = createTestPorts({
    capabilities: { ...EDITOR_CAPABILITIES, hasAIAssistant: true, hasEdgeAccount: false, hasFileWatcher: false },
    packages: { onOpenManager: () => () => undefined, onBoardsUpdated: () => () => undefined },
    device: { getAvailableBoards: () => Promise.resolve(new Map()) },
  })
  const StoreWrapper = createStoreWrapper(store, ports)
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <StoreWrapper>
      <ExtensionPanelProvider panels={{ ChatPanel: FakeChatPanel }}>{children}</ExtensionPanelProvider>
    </StoreWrapper>
  )
  return render(<WorkspaceScreen />, { wrapper: Wrapper })
}

/** Renders the screen and lets the loads it starts on mount settle. */
async function renderSettledScreen(): Promise<void> {
  renderScreen()
  await act(() => Promise.resolve())
}

beforeEach(() => {
  store = createTestStore()
  store.getState().aiActions.setAIEnabled(true)
  store.getState().aiActions.setAIConsented(true)
})

describe('workspace chat panel with the session AI assistant off', () => {
  it('is not mounted even with the chat open', async () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)
    store.getState().aiActions.setChatOpen(true)

    await renderSettledScreen()

    expect(screen.queryByTestId('ai-chat-panel')).toBeNull()
    expect(screen.queryByTestId('fake-chat-panel-content')).toBeNull()
  })

  it('stays unmounted when the chat shortcut toggles the chat open', async () => {
    store.getState().workspaceActions.setAiAssistantEnabled(false)
    await renderSettledScreen()

    act(() => {
      store.getState().aiActions.toggleChat()
    })

    expect(store.getState().ai.isChatOpen).toBe(true)
    expect(screen.queryByTestId('ai-chat-panel')).toBeNull()
    expect(screen.queryByTestId('fake-chat-panel-content')).toBeNull()
  })
})

describe('workspace chat panel with the session AI assistant on', () => {
  it('is mounted in its test-id container when the chat is open', async () => {
    store.getState().aiActions.setChatOpen(true)

    await renderSettledScreen()

    const panel = screen.getByTestId('ai-chat-panel')
    expect(panel.contains(screen.getByTestId('fake-chat-panel-content'))).toBe(true)
  })

  it('opens when the chat shortcut toggles the chat open', async () => {
    await renderSettledScreen()

    act(() => {
      store.getState().aiActions.toggleChat()
    })

    expect(screen.getByTestId('ai-chat-panel')).not.toBeNull()
  })
})
