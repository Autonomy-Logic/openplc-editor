// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { RunUnitTestsArgs } from '@root/middleware/shared/ports/compiler-port'
import { setProgramChecker } from '@root/middleware/shared/ports/program-checker'
import { setUnitTestRunner } from '@root/middleware/shared/ports/unit-test-runner'

import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const DOUBLER = [
  'FUNCTION_BLOCK ScratchDoubler',
  '  VAR_INPUT',
  '    X : INT;',
  '  END_VAR',
  '  VAR_OUTPUT',
  '    Y : INT;',
  '  END_VAR',
  '',
  'Y := X * 2;',
  '',
  'END_FUNCTION_BLOCK',
].join('\n')

const TEST = ["TEST 'doubles'", '  VAR', '    d : ScratchDoubler;', '  END_VAR', '  d(X := 2);', 'END_TEST'].join('\n')

let store: OpenPLCStore
let session: AgentShellSession
let runs: RunUnitTestsArgs[]

const write = (path: string, content: string) => session.run(`cat > ${path} <<'EOF'\n${content}\nEOF`)

const pouNames = (state: OpenPLCStore): string[] =>
  state
    .getState()
    .project.data.pous.map((pou) => pou.name)
    .sort()

beforeEach(() => {
  store = createTestStore()
  session = agentShellSession(store)
  runs = []
  setUnitTestRunner((args) => {
    runs.push(args)
    return Promise.resolve({ ok: true, stdout: '1 passed\n', stderr: '', exitCode: 0 })
  })
  setProgramChecker(() => Promise.resolve({ ok: true, standIns: [] }))
})

afterEach(() => {
  endAgentShellSession(store)
  setUnitTestRunner(null)
  setProgramChecker(null)
})

describe('openplc scratch test', () => {
  it('builds the scratch POUs with the project and runs the scratch tests, leaving the project as it was', async () => {
    await session.run('openplc pou create Keep --type function --language st')
    await write('/scratch/doubler.st', DOUBLER)
    await write('/scratch/doubler_test.st', TEST)
    const before = pouNames(await session.overlay.shadowStore())
    const result = await session.run('openplc scratch test')
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('1 passed\n')
    expect(runs).toHaveLength(1)
    const built = runs[0].projectData.pous.map((pou) => pou.name).sort()
    expect(built).toEqual(['Keep', 'ScratchDoubler'])
    const doubler = runs[0].projectData.pous.find((pou) => pou.name === 'ScratchDoubler')
    expect(doubler?.pouType).toBe('function-block')
    expect(JSON.stringify(doubler?.body)).toContain('Y := X * 2;')
    expect(runs[0].tests).toEqual([{ fileName: '/scratch/doubler_test.st', source: `${TEST}\n` }])
    expect(pouNames(await session.overlay.shadowStore())).toEqual(before)
    expect(pouNames(store)).not.toContain('ScratchDoubler')
  })

  it('only compiles when no TEST file is given', async () => {
    await write('/scratch/doubler.st', DOUBLER)
    const result = await session.run('openplc scratch test /scratch/doubler.st')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('scratch compiles (ScratchDoubler); no TEST file was given')
    expect(runs).toHaveLength(0)
  })

  it('takes a graphical scratch POU in its text form', async () => {
    const fbd = [
      'FUNCTION_BLOCK ScratchGate',
      '  VAR_INPUT',
      '    Go : BOOL;',
      '    X : INT;',
      '  END_VAR',
      '  VAR_OUTPUT',
      '    Y : INT;',
      '  END_VAR',
      '',
      '@a = ADD(EN := Go, IN1 := X, IN2 := 1)',
      '@o = OUT Y := @a.OUT',
      'END_FUNCTION_BLOCK',
    ].join('\n')
    await write('/scratch/gate.fbd', fbd)
    await write('/scratch/gate_test.st', TEST.replace('ScratchDoubler', 'ScratchGate'))
    const result = await session.run('openplc scratch test')
    expect(result.stderr).toBe('')
    expect(runs[0].projectData.pous.find((pou) => pou.name === 'ScratchGate')?.body.language).toBe('fbd')
  })

  it('reports a scratch POU the editor refuses, with its file', async () => {
    await write('/scratch/bad.st', 'FUNCTION_BLOCK ScratchBad\n  VAR\n    X INT\n  END_VAR\nEND_FUNCTION_BLOCK')
    const result = await session.run('openplc scratch test')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('openplc scratch: /scratch/bad.st: ')
    expect(runs).toHaveLength(0)
  })

  it('refuses a name the project uses, a file that is neither a POU nor tests, and files in the project', async () => {
    await session.run('openplc pou create ScratchDoubler --type function-block --language st')
    await write('/scratch/doubler.st', DOUBLER)
    const taken = await session.run('openplc scratch test')
    expect(taken.stderr).toContain('the project already has a POU named ScratchDoubler')
    await write('/scratch/notes.st', 'x := 1;')
    const neither = await session.run('openplc scratch test /scratch/notes.st')
    expect(neither.exitCode).toBe(2)
    expect(neither.stderr).toContain('starts with neither a POU header')
    const inProject = await session.run('openplc scratch test /project/pous/function-blocks/ScratchDoubler.st')
    expect(inProject.exitCode).toBe(2)
    expect(inProject.stderr).toContain('scratch files live outside the project')
    expect((await session.run('openplc scratch')).exitCode).toBe(2)
  })

  it('passes a compile failure through', async () => {
    setUnitTestRunner(() => Promise.resolve({ ok: false, stage: 'program', output: 'ScratchDoubler: line 9: boom' }))
    await write('/scratch/doubler.st', DOUBLER)
    await write('/scratch/doubler_test.st', TEST)
    const result = await session.run('openplc scratch test')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('the scratch POUs do not compile with the project; no tests ran')
    expect(result.stderr).toContain('line 9: boom')
  })
})
