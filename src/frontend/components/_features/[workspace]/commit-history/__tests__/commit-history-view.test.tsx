/**
 * Byte-identical with openplc-editor's copy, so this file covers the desktop's screen too.
 * Ports come through PlatformProvider, so the same file runs under both runners.
 */

import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { EDITOR_CAPABILITIES } from '../../../../../../middleware/shared/ports/platform-capabilities'
import type { ThemePort } from '../../../../../../middleware/shared/ports/theme-port'
import type {
  Commit,
  CommitFile,
  CommitInfo,
  VersionControlPort,
} from '../../../../../../middleware/shared/ports/version-control-port'
import type { PlatformPorts } from '../../../../../../middleware/shared/providers/types'
import { createStoreWrapper, createTestStore } from '../../../../../store/testing'

// The POU's editors are not under test here, and they bring the whole code editor with them.
vi.mock('@root/frontend/components/_features/[workspace]/editor/pou-diff/surface', () => ({
  PouDiffSurface: () => <div data-testid='pou-diff-surface' />,
}))

let CommitHistoryView: (typeof import('..'))['CommitHistoryView']

// Loaded here so the mock above is in place first under both runners.
beforeAll(async () => {
  ;({ CommitHistoryView } = await import('..'))
})

/** A port whose every method answers `undefined`, except the ones handed in. */
function stubPort<T extends object>(overrides: Partial<T> = {}): T {
  return new Proxy({} as T, {
    get: (_, prop) => {
      if (Reflect.has(overrides, prop)) return Reflect.get(overrides, prop)
      return typeof prop === 'string' ? () => undefined : undefined
    },
  })
}

function makePorts(overrides: Partial<PlatformPorts>): PlatformPorts {
  return {
    compiler: stubPort(),
    runtime: stubPort(),
    debugger: stubPort(),
    simulator: stubPort(),
    project: stubPort(),
    device: stubPort(),
    orchestrator: stubPort(),
    system: stubPort(),
    window: stubPort(),
    accelerator: stubPort(),
    theme: stubPort(),
    versionControl: stubPort(),
    navigation: stubPort(),
    library: stubPort(),
    capabilities: EDITOR_CAPABILITIES,
    ...overrides,
  }
}

type CommitFiles = { files: CommitFile[]; parentFiles: CommitFile[]; commit: CommitInfo }

const getCommitFiles = jest.fn<Promise<CommitFiles>, [string, string]>()
const restoreCommit = jest.fn<Promise<{ message: string; restoredCommit: Commit }>, [string, string]>()

const versionControl = stubPort<VersionControlPort>({ getCommitFiles, restoreCommit })
const theme = stubPort<ThemePort>({ getCurrentTheme: () => 'light' })
const ports = makePorts({ versionControl, theme })

const COMMIT = {
  hash: 'abc1234567',
  shortHash: 'abc1234',
  message: 'Initial commit',
  author: 'me',
  timestamp: '2026-07-31T00:00:00.000Z',
}

/** A Ladder POU file as the project stores it, with one empty rung. */
const ladderFile = (comment: string, selectedNodes: string[]) =>
  `PROGRAM main\n  VAR\n    a : BOOL;\n  END_VAR\n\n${JSON.stringify(
    { name: 'main', rungs: [{ id: 'r1', comment, nodes: [], edges: [], selectedNodes }] },
    null,
    2,
  )}\nEND_PROGRAM\n`

const onBack = jest.fn<void, []>()
const onRestored = jest.fn<void, []>()

function renderView(initialFile?: string) {
  return render(
    <CommitHistoryView
      projectId='p1'
      commitHash='abc1234567'
      initialFile={initialFile}
      onBack={onBack}
      onRestored={onRestored}
    />,
    { wrapper: createStoreWrapper(createTestStore(), ports) },
  )
}

/** The confirm button inside the restore modal, told apart from the header's own Restore. */
function confirmRestoreButton(): HTMLElement {
  const card = screen.getByText('Restore to This Version?').parentElement

  if (!card) {
    throw new Error('restore modal rendered with no card')
  }

  return within(card).getByRole('button', { name: 'Restore' })
}

beforeEach(() => {
  getCommitFiles.mockReset()
  restoreCommit.mockReset()
  onBack.mockReset()
  onRestored.mockReset()
  getCommitFiles.mockResolvedValue({ commit: COMMIT, files: [], parentFiles: [] })
})

describe('the file list', () => {
  it('marks a file the commit introduced as added', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'pous/programs/main.st', content: 'x := TRUE;' }],
      parentFiles: [],
    })

    renderView()

    expect(await screen.findByText('main.st')).not.toBeNull()
    expect(screen.queryByTitle('Added')).not.toBeNull()
  })

  it('marks a changed file as modified', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'a.st', content: 'after' }],
      parentFiles: [{ path: 'a.st', content: 'before' }],
    })

    renderView()

    expect(await screen.findByTitle('Modified')).not.toBeNull()
  })

  it('lists a file the commit removed as deleted', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [],
      parentFiles: [{ path: 'gone.st', content: 'was here' }],
    })

    renderView()

    // A deletion is still a change the reviewer needs to see.
    expect(await screen.findByText('gone.st')).not.toBeNull()
    expect(screen.queryByTitle('Deleted')).not.toBeNull()
  })

  it('hides a file whose bytes changed but whose program did not', async () => {
    // Transient canvas state — selection, drag positions — leaked into older commits.
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [
        { path: 'pous/programs/main.ld', content: ladderFile('', ['n1']) },
        { path: 'real.st', content: 'after' },
      ],
      parentFiles: [
        { path: 'pous/programs/main.ld', content: ladderFile('', []) },
        { path: 'real.st', content: 'before' },
      ],
    })

    renderView()

    await screen.findByText('real.st')
    // Otherwise a commit that touched one file claims to have touched the whole project.
    expect(screen.queryByText('main.ld')).toBeNull()
    expect(screen.queryByText('1 file')).not.toBeNull()
  })

  it('still shows a graphical file whose program really did change', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'pous/programs/main.ld', content: ladderFile('starts the pump', []) }],
      parentFiles: [{ path: 'pous/programs/main.ld', content: ladderFile('', []) }],
    })

    renderView()

    expect(await screen.findByText('main.ld')).not.toBeNull()
  })

  it("keeps infrastructure files out of the user's view", async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'a.st', content: 'x' }],
      parentFiles: [{ path: 'git-data.tar.gz', content: 'blob' }],
    })

    renderView()

    // Infrastructure files must not appear as deletions.
    await screen.findByText('a.st')
    expect(screen.queryByText('git-data.tar.gz')).toBeNull()
  })

  it('narrows the list by the search box, and says so', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [
        { path: 'pous/alpha.st', content: 'a' },
        { path: 'pous/beta.st', content: 'b' },
      ],
      parentFiles: [],
    })

    renderView()
    await screen.findByText('alpha.st')

    // Focused by hand: every element sits at (0,0) here, so a real click lands in the
    // resize handle's hit area and the panel library swallows it before focus lands.
    const box = screen.getByPlaceholderText('Search files...')
    box.focus()
    await userEvent.type(box, 'alpha', { skipClick: true })

    expect(screen.queryByText('beta.st')).toBeNull()
    expect(screen.queryByText('1 of 2 files')).not.toBeNull()
  })
})

describe('the diff pane', () => {
  it('shows nothing until a file is chosen', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'a.st', content: 'x' }],
      parentFiles: [],
    })

    renderView()

    expect(await screen.findByText('Select a file to view the diff')).not.toBeNull()
  })

  it('opens straight onto the file the panel was clicked from', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'pous/programs/main.st', content: 'x' }],
      parentFiles: [],
    })

    renderView('pous/programs/main.st')

    // The pane names the file it is diffing — the tree only ever shows the leaf.
    expect(await screen.findByText('pous/programs/main.st')).not.toBeNull()
    expect(screen.queryByText('Select a file to view the diff')).toBeNull()
  })

  it('shows the diff for a file picked from the tree', async () => {
    getCommitFiles.mockResolvedValueOnce({
      commit: COMMIT,
      files: [{ path: 'pous/a.st', content: 'x' }],
      parentFiles: [],
    })

    renderView()
    await userEvent.click(await screen.findByText('a.st'))

    expect(screen.queryByText('pous/a.st')).not.toBeNull()
    expect(screen.queryByText('Select a file to view the diff')).toBeNull()
  })
})

describe('the header', () => {
  it('identifies the commit being read', async () => {
    renderView()

    expect(await screen.findByText('Initial commit')).not.toBeNull()
    expect(screen.queryByText('abc1234')).not.toBeNull()
  })

  it('leaves through the host, not through a URL', async () => {
    renderView()
    await screen.findByText('Initial commit')

    await userEvent.click(screen.getByRole('button', { name: /back/i }))

    // The desktop has no router to navigate; the host decides what leaving means.
    expect(onBack).toHaveBeenCalled()
  })

  it('tells the host to reload after a restore', async () => {
    restoreCommit.mockResolvedValueOnce({
      message: 'restored',
      restoredCommit: { ...COMMIT, id: 'c1', parentHash: null },
    })
    renderView()
    await screen.findByText('Initial commit')

    await userEvent.click(screen.getByRole('button', { name: /restore/i }))
    await userEvent.click(confirmRestoreButton())

    expect(restoreCommit).toHaveBeenCalledWith('p1', 'abc1234567')
    // A restore rewrote the working tree, so what the editor holds is now stale.
    await waitFor(() => expect(onRestored).toHaveBeenCalled())
  })

  it('does not claim success when the restore failed', async () => {
    restoreCommit.mockRejectedValueOnce(new Error('403'))
    renderView()
    await screen.findByText('Initial commit')

    await userEvent.click(screen.getByRole('button', { name: /restore/i }))
    await userEvent.click(confirmRestoreButton())

    await waitFor(() => expect(restoreCommit).toHaveBeenCalled())
    // Said inside the modal the reader is still looking at, rather than swallowed.
    expect(await screen.findByText('403')).not.toBeNull()
    expect(onRestored).not.toHaveBeenCalled()
  })
})

describe('while it cannot show anything', () => {
  it('says it is loading rather than showing an empty tree', () => {
    getCommitFiles.mockReturnValueOnce(new Promise(() => undefined))

    renderView()

    expect(screen.queryByText('Loading commit files...')).not.toBeNull()
  })

  it('offers a way out when the commit cannot be read', async () => {
    getCommitFiles.mockRejectedValueOnce(new Error('unreachable'))

    renderView()

    expect(await screen.findByText('Failed to load commit files')).not.toBeNull()
    await userEvent.click(screen.getByText('Back to workspace'))
    expect(onBack).toHaveBeenCalled()
  })
})
