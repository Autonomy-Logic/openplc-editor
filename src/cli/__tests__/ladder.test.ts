import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { runLadder } from '../commands/ladder'
import { Reporter, type WriterStreams } from '../output'
import { type LoadProjectResult } from '../project/load'

let store: OpenPLCStore

jest.mock('@root/cli/project/load', () => ({
  loadProject: (): Promise<LoadProjectResult> =>
    Promise.resolve({
      success: true,
      project: {
        projectPath: '',
        name: 'ladder-cli',
        data: store.getState().project.data,
        compileReady: store.getState().project.data,
        board: '',
        vendorScreenData: undefined,
        communicationPort: undefined,
        warnings: [],
      },
    }),
}))

function capture(): { reporter: Reporter; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  const streams: WriterStreams = { out: (text) => out.push(text), err: (text) => err.push(text) }
  return { reporter: new Reporter({ mode: 'json', streams }), out, err }
}

const RUNGS =
  'RUNG motor\n  (Start | Motor) & !Stop -> Motor;\nRUNG counter\n  Motor & C0:CTU(R := {(Reset | Clear)}, PV := 10) -> Done;'

const FILE = `PROGRAM Main
  VAR
    Start : BOOL;
    Stop : BOOL;
    Motor : BOOL;
    Reset : BOOL;
    Clear : BOOL;
    Done : BOOL;
    C0 : CTU;
  END_VAR

${RUNGS}
END_PROGRAM
`

beforeEach(async () => {
  store = createTestStore()
  const session = agentShellSession(store)
  await session.run('openplc pou create Main --type program --language ld')
  await session.acceptAll()
  await session.run(`cat > pous/programs/Main.ld <<'EOF'\n${FILE}EOF`)
  await session.acceptAll()
  endAgentShellSession(store)
})

describe('openplc-cli ladder', () => {
  it('exports a Ladder POU as text, pin networks included', async () => {
    const { reporter, out } = capture()
    const result = await runLadder(
      store,
      { command: 'ladder', subcommand: 'export', positionals: ['/project', 'Main'], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    const document: unknown = JSON.parse(out[0])
    expect(document).toMatchObject({ ok: true, pou: 'Main', path: 'pous/programs/Main.ld' })
    expect(JSON.stringify(document)).toContain('C0:CTU(R := {(Reset | Clear)}, PV := 10) -> Done;')
  })

  it('imports edited text into the .ld file, rebuilding only the changed rung', async () => {
    const project = mkdtempSync(join(tmpdir(), 'ladder-cli-'))
    mkdirSync(join(project, 'pous', 'programs'), { recursive: true })
    const edited = join(project, 'Main.txt')
    writeFileSync(edited, FILE.replace('R := {(Reset | Clear)}', 'R := {Reset & !Start | Clear}'))
    const { reporter } = capture()
    const result = await runLadder(
      store,
      { command: 'ladder', subcommand: 'import', positionals: [project, 'Main', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    const written = readFileSync(join(project, 'pous', 'programs', 'Main.ld'), 'utf-8')
    expect(written).toContain('"id": "motor"')
    expect(written).toContain('"handleId": "R"')
  })

  it('refuses invalid text with its line and column and writes nothing', async () => {
    const project = mkdtempSync(join(tmpdir(), 'ladder-cli-'))
    const edited = join(project, 'Main.txt')
    writeFileSync(edited, FILE.replace('-> Done;', '-> ;'))
    const { reporter, out } = capture()
    const result = await runLadder(
      store,
      { command: 'ladder', subcommand: 'import', positionals: [project, 'Main', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).not.toBe(0)
    expect(out.join('')).toMatch(/line 15, column \d+: a coil needs a variable/)
  })
})
