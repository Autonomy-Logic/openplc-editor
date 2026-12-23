/**
 * The POU editors as a diff draws them: the real Ladder and FBD editors under `PouDiffProvider`, with the marks of
 * the diff, the review controls, and editing locked.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useEffect } from 'react'

// Monaco does not load in jsdom: the text editors are stubbed, the diagram editors are the real ones.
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
    DiffEditor: ({ theme }: { theme?: string }) => <div data-testid='text-diff' data-theme={theme} />,
    loader: { config: () => undefined, init: () => Promise.resolve() },
  }
})

import {
  getTestId,
  installLadderScreen,
  queryTestId,
  renderWithStore,
  settle,
} from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/ladder-screen'
import {
  agentShellSession,
  type AgentShellSession,
  endAgentShellSession,
} from '@root/frontend/services/ai-shell/session'
import type { PouDiff } from '@root/frontend/services/pou-diff/pou-diff'
import { buildAllProjectFileContentsPure } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentReviewEditor } from '../../agent-review'
import { AgentPouReviewBoundary } from '../../agent-review/pou-review'
import { PouDiffProvider } from '../context'
import { PouFileDiffView } from '..'
import { PouDiffSurface } from '../surface'
import { VariablesDiff } from '../variables-diff'

installLadderScreen()

const LADDER = 'pous/programs/Belt.ld'
const DIAGRAM = 'pous/programs/Mixer.fbd'

const LADDER_VARS = `  VAR
    Start : BOOL;
    Stop : BOOL;
    Motor : BOOL;
    Jog : BOOL;
    Done : BOOL;
    Alarm : BOOL;
    Reset : BOOL;
    C0 : CTU;
  END_VAR`

const SEAL = ['RUNG seal', '  (Start | Motor) & !Stop -> Motor;']
const COUNT = ['RUNG count', '  Motor & C0:CTU(R := {Reset}, PV := 10) -> Done;']
const ALARM = ['RUNG alarm', '  Done & !Motor -> Alarm;']
const JAM = ['RUNG jam', '  Motor & Jog -> Alarm;']
const SEAL_CHANGED = ['RUNG seal', '  (Start | Motor | Jog) & !Stop -> Motor;']

const FBD_VARS = `  VAR
    Start : BOOL;
    Reset : BOOL;
    Stop : BOOL;
    Lamp : BOOL;
    Count : INT;
    T0 : TON;
    C0 : CTU;
  END_VAR`

const ELEMENTS = [
  '@t0 = T0:TON(IN := Start, PT := T#2s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 5)',
  '@lamp = OUT Lamp := @c0.Q',
  '@count = OUT Count := @c0.CV',
]
const ELEMENTS_CHANGED = [
  '@t0 = T0:TON(IN := Start, PT := T#9s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := @either.OUT, PV := 5)',
  '@lamp = OUT Lamp := @c0.Q',
  '@either = OR(IN1 := Reset, IN2 := Stop)',
]

const ladderFile = (...rungs: string[][]) => `PROGRAM Belt\n${LADDER_VARS}\n\n${rungs.flat().join('\n')}\nEND_PROGRAM\n`
const fbdFile = (elements: string[]) => `PROGRAM Mixer\n${FBD_VARS}\n\n${elements.join('\n')}\nEND_PROGRAM\n`

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}\n${result.stdout}`)
}

const write = (path: string, content: string) => run(`cat > ${path} <<'EOF'\n${content}EOF`)
const liveRungs = () =>
  (store.getState().ladderFlows.find((flow) => flow.name === 'Belt')?.rungs ?? []).map((rung) => rung.id)
const stored = (path: string) => buildAllProjectFileContentsPure(store)[path] ?? ''

/** The POU as its tab draws it while the agent has a change to it. */
const reviewOf = (name: string) => (
  <AgentPouReviewBoundary name={name}>{(review) => review && <PouDiffSurface diff={review} />}</AgentPouReviewBoundary>
)

function reviewed(name: string): PouDiff {
  const review = session.reviewOf(name)
  if (!review) throw new Error(`no review of ${name}`)
  return review
}

const groupNames = () =>
  screen
    .getAllByRole('group')
    .map((group) => group.getAttribute('aria-label') ?? '')
    .filter((name) => /^(Before|Changed rung|New rung|Removed rung) /.test(name))
const buttonNames = () =>
  screen
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? '')
    .filter((name) => /^(Accept|Reject) /.test(name))

/** The ids of the drawn elements of `type` in rung `rungId` of the diff. */
function nodesOf(diff: PouDiff, rungId: string, type: string): string[] {
  const rung = diff.store
    .getState()
    .ladderFlows.find((flow) => flow.name === 'Belt')
    ?.rungs.find((r) => r.id === rungId)
  return (rung?.nodes ?? []).filter((node) => node.type === type).map((node) => node.id)
}

/** The diff drawn with editing allowed: what the same editors do when nothing locks them. */
function unlocked(diff: PouDiff) {
  act(() => diff.store.setState({ workspace: { ...diff.store.getState().workspace, isReviewOnly: false } }))
  return (
    <PouDiffProvider diff={diff}>
      <PouDiffSurface diff={diff} />
    </PouDiffProvider>
  )
}

/** The kinds of name the Ladder fixture draws, by the start of their test id. */
const SHOWN_NAME_KINDS = ['ld-block-instance', 'ld-block-type', 'ld-name-COIL', 'ld-name-CONTACT', 'ld-name-VARIABLE']
const testIdOf = (element: Element) => element.getAttribute('data-testid') ?? ''
const nameKindOf = (element: Element) => /^(?:ld-block-[a-z]+|ld-name-[A-Z]+)/.exec(testIdOf(element))?.[0] ?? ''

const armFirstElement = () => fireEvent.keyDown(document.body, { key: '1', code: 'Digit1', altKey: true })
const isArmed = (root: ParentNode) =>
  root.querySelector('.cursor-crosshair') !== null || screen.queryByTestId('cursor-follower') !== null
const setDark = (dark: boolean) =>
  act(() => store.getState().workspaceActions.setSystemConfigs({ shouldUseDarkMode: dark }))

let restoreCanvas: (() => void) | undefined

beforeEach(async () => {
  // jsdom has no canvas; the FBD editor measures names with one and takes null for an answer.
  const previous = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => null })
  restoreCanvas = () => {
    if (previous) Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', previous)
  }
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Belt --type program --language ld')
  await run('openplc pou create Mixer --type program --language fbd')
  await session.acceptAll()
  await write(LADDER, ladderFile(SEAL, COUNT, ALARM))
  await write(DIAGRAM, fbdFile(ELEMENTS))
  await session.acceptAll()
})

afterEach(() => {
  endAgentShellSession(store)
  restoreCanvas?.()
})

describe('Ladder editor under an agent review', () => {
  beforeEach(() => write(LADDER, ladderFile(SEAL_CHANGED, JAM, COUNT)))

  it('labels each changed rung and names its accept and reject buttons by rung and mark', async () => {
    await renderWithStore(store, reviewOf('Belt'))

    expect(groupNames()).toEqual(['Before seal', 'Changed rung seal', 'New rung jam', 'Removed rung alarm'])
    expect(buttonNames()).toEqual([
      'Accept changed rung 1',
      'Reject changed rung 1',
      'Accept new rung 2',
      'Reject new rung 2',
      'Accept removed rung alarm',
      'Reject removed rung alarm',
    ])
    const labels = (name: string) => within(screen.getByRole('group', { name })).getAllByText(/./)[0].textContent
    expect(labels('Before seal')).toBe('Before')
    expect(labels('Changed rung seal')).toBe('Changed rung')
    expect(labels('New rung jam')).toBe('New rung')
    expect(labels('Removed rung alarm')).toBe('Removed rung')
    expect(within(screen.getByRole('group', { name: 'Before seal' })).queryAllByRole('button')).toEqual([])
    expect(screen.getByRole('button', { name: 'Accept new rung 2' }).textContent).toBe('Accept')
  })

  it('accepts and rejects one rung from its buttons', async () => {
    await renderWithStore(store, reviewOf('Belt'))

    fireEvent.click(screen.getByRole('button', { name: 'Accept new rung 2' }))
    await waitFor(() => expect(liveRungs()).toEqual(['seal', 'jam', 'count', 'alarm']))
    await settle()
    expect(groupNames()).toEqual(['Before seal', 'Changed rung seal', 'Removed rung alarm'])

    fireEvent.click(screen.getByRole('button', { name: 'Reject removed rung alarm' }))
    await waitFor(() => expect(groupNames()).toEqual(['Before seal', 'Changed rung seal']))
    expect(liveRungs()).toEqual(['seal', 'jam', 'count', 'alarm'])
  })

  it('disables the accept and reject of every rung while the debugger is open', async () => {
    act(() => store.getState().workspaceActions.setDebuggerVisible(true))
    await renderWithStore(store, reviewOf('Belt'))

    const rungButtons = buttonNames().map((name) => screen.getByRole('button', { name }))
    expect(rungButtons).toHaveLength(6)
    for (const button of rungButtons) expect(button).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Accept new rung 2' }))
    await settle()
    expect(liveRungs()).toEqual(['seal', 'count', 'alarm'])

    act(() => store.getState().workspaceActions.clearDebugState())
    for (const name of buttonNames()) expect(screen.getByRole('button', { name })).toHaveProperty('disabled', false)
  })

  /** Every name the editor draws as text that a click could open for typing: elements, pins, block type and instance. */
  const nameTexts = (root: ParentNode) =>
    Array.from(root.querySelectorAll('[data-testid^="ld-name-"], [data-testid^="ld-block-"]')).filter(
      (name) => !testIdOf(name).endsWith('-field'),
    )
  const fields = (root: ParentNode) => root.querySelectorAll('input, textarea').length

  it('keeps every name as text and arms no element to place', async () => {
    const { container } = await renderWithStore(store, reviewOf('Belt'))
    const names = nameTexts(container)
    const kinds = new Set(names.map(nameKindOf))
    expect([...kinds].sort()).toEqual(SHOWN_NAME_KINDS)

    for (const name of names) fireEvent.click(name)
    armFirstElement()
    await settle()

    expect(fields(container)).toBe(0)
    expect(isArmed(container)).toBe(false)
  })

  it('opens each kind of name for typing and arms an element in the same editors once nothing locks them', async () => {
    const { container } = await renderWithStore(store, unlocked(reviewed('Belt')))
    expect(fields(container)).toBe(0)

    const opened = new Set<string>()
    for (const kind of SHOWN_NAME_KINDS) {
      const name = nameTexts(container).find((text) => nameKindOf(text) === kind)
      if (!name) continue
      fireEvent.click(name)
      await settle()
      if (queryTestId(container, `${testIdOf(name)}-field`) !== null) opened.add(kind)
    }
    expect([...opened].sort()).toEqual(SHOWN_NAME_KINDS)

    armFirstElement()
    await settle()
    expect(isArmed(container)).toBe(true)
  })

  it('follows the theme of the project it is drawn over', async () => {
    const review = reviewed('Belt')
    await renderWithStore(store, reviewOf('Belt'))
    expect(review.store.getState().workspace.systemConfigs.shouldUseDarkMode).toBe(false)
    setDark(true)
    expect(review.store.getState().workspace.systemConfigs.shouldUseDarkMode).toBe(true)
    setDark(false)
    expect(review.store.getState().workspace.systemConfigs.shouldUseDarkMode).toBe(false)
  })
})

describe('Ladder editor under an agent review of rungs that changed place', () => {
  beforeEach(() => write(LADDER, ladderFile(ALARM, SEAL, COUNT)))

  it('draws the rung removed where it was and new where it is, and moves it when the new place is accepted', async () => {
    await renderWithStore(store, reviewOf('Belt'))
    expect(groupNames()).toEqual(['New rung alarm', 'Removed rung alarm'])
    expect(buttonNames()).toEqual([
      'Accept new rung 1',
      'Reject new rung 1',
      'Accept removed rung alarm',
      'Reject removed rung alarm',
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Accept new rung 1' }))
    await waitFor(() => expect(liveRungs()).toEqual(['alarm', 'seal', 'count']))
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('puts the rung back when its old place is rejected', async () => {
    await renderWithStore(store, reviewOf('Belt'))
    fireEvent.click(screen.getByRole('button', { name: 'Reject removed rung alarm' }))
    await waitFor(() => expect(store.getState().aiShell.textChanges).toEqual([]))
    expect(liveRungs()).toEqual(['seal', 'count', 'alarm'])
  })
})

describe('Ladder editor under a diff of two versions of the file', () => {
  it('labels the rungs that differ and offers nothing to accept or reject', async () => {
    const before = stored(LADDER)
    await write(LADDER, ladderFile(SEAL_CHANGED, JAM, COUNT))
    await session.acceptAll()
    const after = stored(LADDER)

    const { container } = await renderWithStore(
      store,
      <PouFileDiffView filePath={LADDER} original={before} current={after} />,
    )

    expect(groupNames()).toEqual(['Before seal', 'Changed rung seal', 'New rung jam', 'Removed rung alarm'])
    expect(buttonNames()).toEqual([])
    const [name] = Array.from(container.querySelectorAll('[data-testid^="ld-name-"]'))
    fireEvent.click(name)
    armFirstElement()
    await settle()
    expect(container.querySelectorAll('input, textarea')).toHaveLength(0)
    expect(isArmed(container)).toBe(false)
  })

  it('says so when the two versions draw the same', async () => {
    const before = stored(LADDER)
    await renderWithStore(store, <PouFileDiffView filePath={LADDER} original={before} current={before} />)
    expect(screen.getByText('No graphical changes detected')).toBeTruthy()
  })
})

describe('FBD editor under an agent review', () => {
  beforeEach(() => write(DIAGRAM, fbdFile(ELEMENTS_CHANGED)))

  const marks = (root: ParentNode, colour: string) =>
    root.querySelectorAll(`.react-flow__node.ring-${colour}-500`).length
  /** The name fields of the variable elements: every field of the diagram but the blocks' own. */
  const variableFields = (root: ParentNode) =>
    Array.from(root.querySelectorAll('textarea')).filter((field) => field.closest('.react-flow__node-block') === null)

  it('marks the added, changed and removed elements on the diagram', async () => {
    const { container } = await renderWithStore(store, reviewOf('Mixer'))
    expect({
      added: marks(container, 'green'),
      changed: marks(container, 'yellow'),
      removed: marks(container, 'red'),
    }).toEqual({
      added: 2,
      changed: 1,
      removed: 1,
    })
  })

  it('keeps every variable name read-only and arms no element to place', async () => {
    const { container } = await renderWithStore(store, reviewOf('Mixer'))
    const fields = variableFields(container)
    expect(fields.length).toBeGreaterThan(4)
    expect(fields.filter((field) => !field.readOnly).map((field) => field.value)).toEqual([])

    armFirstElement()
    await settle()
    expect(isArmed(container)).toBe(false)
  })

  it('lets the same editor edit names and arm an element once nothing locks it', async () => {
    const { container } = await renderWithStore(store, unlocked(reviewed('Mixer')))
    const fields = variableFields(container)
    expect(fields.length).toBeGreaterThan(4)
    expect(fields.filter((field) => field.readOnly)).toEqual([])

    armFirstElement()
    await settle()
    expect(isArmed(container)).toBe(true)
  })
})

describe('text diffs of a review', () => {
  const themes = () => screen.getAllByTestId('text-diff').map((diff) => diff.getAttribute('data-theme'))

  it('draws the changed variables in the theme of the project, as it is toggled', async () => {
    await write(
      LADDER,
      ladderFile(SEAL, COUNT, ALARM).replace('    Alarm : BOOL;', '    Alarm : BOOL;\n    Extra : BOOL;'),
    )
    const review = reviewed('Belt')
    await renderWithStore(
      store,
      <PouDiffProvider diff={review}>
        <VariablesDiff />
      </PouDiffProvider>,
    )
    expect(themes()).toEqual(['openplc-light'])
    setDark(true)
    expect(themes()).toEqual(['openplc-dark'])
  })

  it('draws the review tab in the theme of the project, as it is toggled', async () => {
    await run('openplc pou create Main --type program --language st')
    await session.acceptAll()
    await write('pous/programs/Main.st', 'PROGRAM Main\n  VAR\n    A : BOOL;\n  END_VAR\n  A := TRUE;\nEND_PROGRAM\n')
    await renderWithStore(store, <AgentReviewEditor />)
    expect(themes()).toEqual(['openplc-light'])
    setDark(true)
    expect(themes()).toEqual(['openplc-dark'])
  })
})
