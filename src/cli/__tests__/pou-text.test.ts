import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ladderRungsOf } from '@root/frontend/services/ai-shell/ladder-file'
import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import { listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { readGraphicalPouSections } from '@root/frontend/utils/PLC/pou-text-parser'

import { runPouText } from '../commands/pou-text'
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

const FBD_FILE = `PROGRAM Flow
  VAR
    Start : BOOL;
    Lamp : BOOL;
    T0 : TON;
  END_VAR

@t0 = T0:TON(IN := Start, PT := T#2s)
@lamp = OUT Lamp := @t0.Q
END_PROGRAM
`

beforeEach(async () => {
  store = createTestStore()
  const session = agentShellSession(store)
  await session.run('openplc pou create Main --type program --language ld')
  await session.acceptAll()
  await session.run(`cat > pous/programs/Main.ld <<'EOF'\n${FILE}EOF`)
  await session.run('openplc pou create Flow --type program --language fbd')
  await session.acceptAll()
  await session.run(`cat > pous/programs/Flow.fbd <<'EOF'\n${FBD_FILE}EOF`)
  await session.acceptAll()
  endAgentShellSession(store)
})

describe('openplc-cli export-text and import-text', () => {
  it('exports a Ladder POU as text, pin networks included', async () => {
    const { reporter, out } = capture()
    const result = await runPouText(
      store,
      { command: 'export-text', positionals: ['/project', 'Main'], flags: {} },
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
    const rungsOf = (file: string) => ladderRungsOf(JSON.parse(readGraphicalPouSections(file, 'program').body))
    const before = rungsOf(listProjectFiles(store).find((spec) => spec.path === 'pous/programs/Main.ld')?.content ?? '')
    const { reporter } = capture()
    const result = await runPouText(
      store,
      { command: 'import-text', positionals: [project, 'Main', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    const written = readFileSync(join(project, 'pous', 'programs', 'Main.ld'), 'utf-8')
    expect(written).toContain('"handleId": "R"')
    const after = rungsOf(written)
    expect(after.map((rung) => rung.id)).toEqual(['motor', 'counter'])
    expect(before.map((rung) => rung.id)).toEqual(['motor', 'counter'])
    expect(after[0]).toEqual(before[0])
    expect(after[1]).not.toEqual(before[1])
    expect(after[1].nodes.filter((node) => node.type === 'contact')).toHaveLength(4)
  })

  it('refuses invalid text with its line and column and writes nothing', async () => {
    const project = mkdtempSync(join(tmpdir(), 'ladder-cli-'))
    const edited = join(project, 'Main.txt')
    writeFileSync(edited, FILE.replace('-> Done;', '-> ;'))
    const { reporter, out } = capture()
    const result = await runPouText(
      store,
      { command: 'import-text', positionals: [project, 'Main', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).not.toBe(0)
    expect(out.join('')).toMatch(/line 15, column \d+: a coil needs a variable/)
  })

  it('exports an FBD POU as one line per element', async () => {
    const { reporter, out } = capture()
    const result = await runPouText(
      store,
      { command: 'export-text', positionals: ['/project', 'Flow'], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(out[0])).toMatchObject({ ok: true, pou: 'Flow', language: 'fbd' })
    expect(out[0]).toContain('@t0 = T0:TON(IN := Start AT 0,2, PT := T#2s AT 0,5) AT 11,0')
  })

  it('imports edited FBD text into the .fbd file', async () => {
    const project = mkdtempSync(join(tmpdir(), 'fbd-cli-'))
    mkdirSync(join(project, 'pous', 'programs'), { recursive: true })
    const edited = join(project, 'Flow.txt')
    writeFileSync(edited, FBD_FILE.replace('PT := T#2s', 'PT := T#9s'))
    const { reporter } = capture()
    const result = await runPouText(
      store,
      { command: 'import-text', positionals: [project, 'Flow', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    const written = readFileSync(join(project, 'pous', 'programs', 'Flow.fbd'), 'utf-8')
    expect(written).toContain('T#9s')
    expect(written).toContain('"id": "t0"')
  })

  it('imports a function block whose pins changed and writes the diagrams whose blocks it updated', async () => {
    const gate = (inputs: readonly string[]) =>
      [
        'FUNCTION_BLOCK Gate',
        '  VAR_INPUT',
        ...inputs.map((input) => `    ${input} : BOOL;`),
        '  END_VAR',
        '  VAR_OUTPUT',
        '    Q : BOOL;',
        '  END_VAR',
        '',
        '@q = OUT Q := A',
        'END_FUNCTION_BLOCK',
        '',
      ].join('\n')
    const user = 'PROGRAM User\n  VAR\n    Start : BOOL;\n    Lamp : BOOL;\n    G1 : Gate;\n  END_VAR\n\n'
    const session = agentShellSession(store)
    await session.run('openplc pou create Gate --type function-block --language fbd')
    await session.run(`cat > pous/function-blocks/Gate.fbd <<'EOF'\n${gate(['A', 'B'])}EOF`)
    await session.run('openplc pou create User --type program --language fbd')
    await session.run(
      `cat > pous/programs/User.fbd <<'EOF'\n${user}@g1 = G1:Gate(A := Start)\n@lamp = OUT Lamp := @g1.Q\nEND_PROGRAM\nEOF`,
    )
    expect(await session.acceptAll()).toBe(true)
    endAgentShellSession(store)

    const project = mkdtempSync(join(tmpdir(), 'fbd-cli-'))
    const edited = join(project, 'Gate.txt')
    writeFileSync(edited, gate(['A', 'B', 'C']))
    const { reporter, out } = capture()
    const result = await runPouText(
      store,
      { command: 'import-text', positionals: [project, 'Gate', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(out[0])).toMatchObject({
      written: expect.arrayContaining(['pous/function-blocks/Gate.fbd', 'pous/programs/User.fbd']),
      notes: ['pous/programs/User.fbd changed: 1 block(s) of Gate updated to its new pins'],
    })
    const diagram = readFileSync(join(project, 'pous', 'programs', 'User.fbd'), 'utf-8')
    expect(diagram).toContain('"id": "g1"')
    expect(diagram).toContain('"name": "C"')
  })
})

describe('openplc-cli export-text and import-text on SFC', () => {
  beforeEach(async () => {
    const session = agentShellSession(store)
    await session.run('openplc pou create Seq --type program --language sfc')
    await session.run('openplc sfc transition create Seq Ready --language ld')
    expect(await session.acceptAll()).toBe(true)
    endAgentShellSession(store)
  })

  it('exports an SFC chart as saved and a Ladder transition block in its text form', async () => {
    const chart = capture()
    await runPouText(store, { command: 'export-text', positionals: ['/project', 'Seq'], flags: {} }, chart.reporter)
    expect(JSON.parse(chart.out[0])).toMatchObject({ ok: true, path: 'pous/programs/Seq/Seq.sfc', language: 'sfc' })
    expect(chart.out[0]).toContain('INITIAL_STEP Init')
    const block = capture()
    await runPouText(store, { command: 'export-text', positionals: ['/project', 'Ready'], flags: {} }, block.reporter)
    expect(JSON.parse(block.out[0])).toMatchObject({ ok: true, path: 'pous/programs/Seq/Ready.ld', language: 'ld' })
    expect(block.out[0]).toContain('TRANSITION Ready')
  })

  it('imports a chart into its folder, with the runtime variables the editor declares', async () => {
    const project = mkdtempSync(join(tmpdir(), 'sfc-cli-'))
    const edited = join(project, 'Seq.txt')
    writeFileSync(
      edited,
      'PROGRAM Seq\n  VAR\n    Go : BOOL;\n  END_VAR\n\nINITIAL_STEP Init\nTRANSITION := Go;\nSTEP Run\nTRANSITION := NOT Go;\nJUMP Init\n\nEND_PROGRAM\n',
    )
    const { reporter, out } = capture()
    const result = await runPouText(
      store,
      { command: 'import-text', positionals: [project, 'Seq', edited], flags: {} },
      reporter,
    )
    expect(result.exitCode).toBe(0)
    expect(out[0]).toContain("declared the chart's runtime variables")
    const written = readFileSync(join(project, 'pous', 'programs', 'Seq', 'Seq.sfc'), 'utf-8')
    expect(written).toContain('Run : SFC_STEP;')
    expect(written).toContain('STEP Run')
  })
})
