// @vitest-environment node
import type { SystemLibrary } from '@root/middleware/shared/ports/library-types'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const library = (name: string, block: string, extra: Partial<SystemLibrary> = {}): SystemLibrary => ({
  name,
  author: '',
  version: '1.0.0',
  stPath: '',
  cPath: '',
  pous: [
    {
      name: block,
      type: 'function-block',
      language: 'st',
      body: '',
      documentation: '',
      variables: [
        { name: 'IN', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'Q', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
      ],
    },
  ],
  ...extra,
})

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const listed = (target: OpenPLCStore = store): string[] =>
  (target.getState().project.data.libraries ?? []).map((ref) => ref.name)

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  const actions = store.getState().libraryActions
  actions.setSystemLibraries([
    library('iec-standard-fb', 'TON'),
    library('oscat-basic', 'FT_PID', {
      structs: [{ name: 'POINT', fields: [{ name: 'X', type: { definition: 'base-type', value: 'REAL' } }] }],
      enums: [
        {
          name: 'MODE',
          members: [
            { name: 'OFF', value: 0 },
            { name: 'ON', value: 1 },
          ],
        },
      ],
    }),
    library('motion', 'MC_Power'),
  ])
  actions.setBundledLibraryNames(['iec-standard-fb'])
  actions.setLibrarySources({
    'oscat-basic': [{ fileName: 'control.st', source: 'FUNCTION_BLOCK FT_PID\n  (* body *)\nEND_FUNCTION_BLOCK\n' }],
    motion: [{ fileName: '../escape.st', source: 'x' }],
  })
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('openplc library', () => {
  it('lists the installed libraries by what the project does with them', async () => {
    store.getState().libraryActions.setProjectLibraries([
      { name: 'motion', version: '1.0.0' },
      { name: 'gone', version: '2.0.0' },
    ])
    const result = await shell.run('openplc library list')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(
      [
        'Always on (pre-installed):',
        '  iec-standard-fb 1.0.0 (1 blocks)',
        'Added to this project:',
        '  motion 1.0.0 (1 blocks)',
        'Installed, not added (openplc library add <name>):',
        '  oscat-basic 1.0.0 (1 blocks)',
        'Listed by the project but not installed on this computer:',
        '  gone',
        '',
      ].join('\n'),
    )
    expect(overlay.pendingCommands()).toEqual([])
  })

  it('adds a library pending review, then shows its blocks, types and source', async () => {
    expect((await shell.run('ls /libraries')).stdout).not.toContain('oscat-basic')
    const added = await shell.run('openplc library add oscat-basic')
    expect(added.stdout).toContain('Add library oscat-basic (pending review)')
    expect(listed()).toEqual([])
    const files = await shell.run(
      'cat /libraries/oscat-basic/FT_PID.st /libraries/oscat-basic/TYPES.st && grep -rn "FUNCTION_BLOCK FT_PID" /libraries/oscat-basic/src',
    )
    expect(files.stdout).toContain('FUNCTION_BLOCK FT_PID\n  VAR_INPUT\n    IN : BOOL;')
    expect(files.stdout).toContain('TYPE POINT :\n  STRUCT\n    X : REAL;\n  END_STRUCT\nEND_TYPE')
    expect(files.stdout).toContain('TYPE MODE : (OFF := 0, ON := 1);')
    expect(files.stdout).toContain('/libraries/oscat-basic/src/control.st:1:FUNCTION_BLOCK FT_PID')
    expect((await shell.run('cat /project/project.json')).stdout).toContain('"oscat-basic"')
    expect((await overlay.acceptAll()).ok).toBe(true)
    expect(listed()).toEqual(['oscat-basic'])
  })

  it('refuses adding a library that is always on, already added or not installed', async () => {
    expect((await shell.run('openplc library add iec-standard-fb')).stderr).toContain('is always on')
    await shell.run('openplc library add motion')
    expect((await shell.run('openplc library add motion')).stderr).toContain('is already added')
    const unknown = await shell.run('openplc library add nope')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain('nope is not installed on this computer (installed, not added: oscat-basic)')
  })

  it('removes a library, and refuses while a POU uses one of its blocks', async () => {
    store.getState().libraryActions.setProjectLibraries([{ name: 'motion', version: '1.0.0' }])
    const declared = await shell.run(
      `sed -i 's/END_VAR/  Axis : MC_Power;\\nEND_VAR/' pous/programs/main.st && grep -c MC_Power pous/programs/main.st`,
    )
    expect(declared.stdout.trim()).toBe('1')
    const refused = await shell.run('openplc library remove motion')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('motion is in use')
    await overlay.rejectAll()
    const removed = await shell.run('openplc library remove motion && ls /libraries')
    expect(removed.stdout).toContain('Remove library motion (pending review)')
    expect(removed.stdout).not.toContain('motion\n')
    expect((await shell.run('openplc library remove iec-standard-fb')).stderr).toContain('always on')
    expect((await shell.run('openplc library remove oscat-basic')).stderr).toContain('is not added')
  })

  it('never serves a library source file whose name leaves its folder', async () => {
    await shell.run('openplc library add motion')
    expect((await shell.run('find / -name "escape*"')).stdout.trim()).toBe('')
  })

  it('reports usage for a missing name or an unknown verb', async () => {
    expect((await shell.run('openplc library add')).exitCode).toBe(2)
    expect((await shell.run('openplc library install x')).stderr).toContain('openplc library add <name>')
  })
})
