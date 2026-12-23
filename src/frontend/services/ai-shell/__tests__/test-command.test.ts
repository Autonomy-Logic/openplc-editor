// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { RunUnitTestsArgs, UnitTestRun } from '@root/middleware/shared/ports/compiler-port'
import { setUnitTestRunner } from '@root/middleware/shared/ports/unit-test-runner'

import { STOPPED_EXIT_CODE } from '../agent-shell'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const SCALE = 'pous/functions/Gain.st'
const TEST = `TEST 'test_scale'\n  ASSERT_EQ(Gain(10), 20);\nEND_TEST\n`

let store: OpenPLCStore
let session: AgentShellSession
let calls: RunUnitTestsArgs[]
let answer: UnitTestRun

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const gainBody = (args: RunUnitTestsArgs): unknown =>
  args.projectData.pous.find((pou) => pou.name === 'Gain')?.body.value

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  calls = []
  answer = { ok: true, stdout: 'STruC++ Test Runner v1.0\n  [PASS] test_scale\n', stderr: '', exitCode: 0 }
  setUnitTestRunner((args) => {
    calls.push(args)
    return Promise.resolve(answer)
  })
  await run('openplc pou create Gain --type function --language st')
  await session.acceptAll()
  await run(
    `cat > ${SCALE} <<'EOF'\nFUNCTION Gain : INT\n  VAR_INPUT\n    X : INT;\n  END_VAR\n\nGain := X;\nEND_FUNCTION\nEOF`,
  )
  await session.acceptAll()
})

afterEach(() => {
  setUnitTestRunner(null)
  endAgentShellSession(store)
})

describe('openplc test', () => {
  it('builds the project with the pending changes and passes the runner output and exit code through', async () => {
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    const result = await session.run('openplc test')

    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('[PASS] test_scale') })
    expect(calls).toHaveLength(1)
    expect(calls[0].tests).toEqual([{ fileName: 'scale.st', source: TEST }])
    expect(String(gainBody(calls[0]))).toContain('Gain := X * 2;')
    const live = store.getState().project.data.pous.find((pou) => pou.name === 'Gain')
    expect(String(live?.body.value)).not.toContain('X * 2')
  })

  it('returns a failing run as output and a non-zero exit code', async () => {
    answer = { ok: true, stdout: '  [FAIL] test_scale\n  expected 30, got 20\n', stderr: '', exitCode: 1 }
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    const result = await session.run('openplc test /tests/scale.st')

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('expected 30, got 20')
  })

  it.each([
    ['program', 'the project does not compile; no tests ran'],
    ['tests', 'the tests do not compile; no tests ran'],
    ['toolchain', 'the test build failed; no tests ran'],
    ['unsupported', 'this project cannot be unit tested; no tests ran'],
  ] as const)('reports a %s failure with the compiler output', async (stage, message) => {
    answer = { ok: false, stage, output: '[CONVEYOR / body line 1]\nUndeclared variable X9' }
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    const result = await session.run('openplc test')

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(result.stderr).toContain('Undeclared variable X9')
  })

  it('reports itself unavailable when the editor cannot build tests', async () => {
    setUnitTestRunner(null)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    const result = await session.run('openplc test')

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toMatch(/unavailable.*no tests ran/)
  })

  it('refuses to run without test files, with a missing file, or with a file in the project', async () => {
    expect(await session.run('openplc test')).toMatchObject({
      exitCode: 2,
      stderr: expect.stringContaining('no test files'),
    })
    expect(await session.run('openplc test /tests/none.st')).toMatchObject({
      exitCode: 2,
      stderr: expect.stringContaining('no such file'),
    })
    expect(await session.run(`openplc test ${SCALE}`)).toMatchObject({
      exitCode: 2,
      stderr: expect.stringContaining('tests live outside the project'),
    })
    expect(calls).toHaveLength(0)
  })

  it('runs every .st file under /tests, nested folders included, and resolves relative paths', async () => {
    await run(`mkdir -p /tests/units && cat > /tests/units/b.st <<'EOF'\n${TEST}EOF`)
    await run(`cat > /tests/a.st <<'EOF'\n${TEST}EOF`)
    await run(`echo notes > /tests/readme.txt`)

    await run('openplc test')
    await run('cd /tests/units && openplc test b.st')

    expect(calls.map((call) => call.tests.map((test) => test.fileName))).toEqual([
      ['a.st', 'units/b.st'],
      ['units/b.st'],
    ])
  })

  it('names each test file by its path under /tests, so files with one basename stay apart', async () => {
    const other = TEST.replace('test_scale', 'test_other')
    await run(`mkdir -p /tests/a /tests/b && cat > /tests/a/limits.st <<'EOF'\n${TEST}EOF`)
    await run(`cat > /tests/b/limits.st <<'EOF'\n${other}EOF`)

    await run('openplc test')
    await run('cd /tests && openplc test b/limits.st a/limits.st')

    expect(calls[0].tests).toEqual([
      { fileName: 'a/limits.st', source: TEST },
      { fileName: 'b/limits.st', source: other },
    ])
    expect(calls[1].tests.map((test) => test.fileName)).toEqual(['b/limits.st', 'a/limits.st'])
  })

  it('names a test file outside /tests by its whole path', async () => {
    await run(`mkdir -p /scratch && cat > /scratch/limits.st <<'EOF'\n${TEST}EOF`)

    await run('openplc test /scratch/limits.st')

    expect(calls[0].tests.map((test) => test.fileName)).toEqual(['/scratch/limits.st'])
  })
})

describe('agent tests', () => {
  it('stay out of the project and the review and remain for later commands while changes are pending', async () => {
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    expect((await run('ls -R /project')).stdout).not.toContain('scale.st')
    expect((await session.overlay.textChanges()).map((change) => change.path)).toEqual([SCALE])
    expect((await run('ls /tests')).stdout).toContain('scale.st')
  })

  it('stay after accepting everything, for the rest of the conversation', async () => {
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    expect(await session.acceptAll()).toBe(true)

    expect((await run('ls /tests')).stdout).toBe('scale.st\n')
  })

  it('stay after rejecting everything, for the rest of the conversation', async () => {
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    expect(await session.rejectAll()).toBe(true)

    expect((await run('ls /tests')).stdout).toBe('scale.st\n')
  })

  it('are gone when the session ends, as on a reload', async () => {
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    endAgentShellSession(store)
    session = agentShellSession(store)

    expect((await run('ls /tests')).stdout).toBe('')
  })

  it('stay while a change is still pending after a partial accept', async () => {
    await run('openplc pou create Other --type function --language st')
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)

    const [command] = session.overlay.pendingCommands()
    expect(await session.acceptItem(command.id)).toBe(true)

    expect((await run('ls /tests')).stdout).toContain('scale.st')
  })
})

describe('writing a file back to its live content', () => {
  it('leaves nothing pending for that file', async () => {
    await run(`sed -i 's/^Gain := X;$/Gain := X * 2;/' ${SCALE}`)
    expect(session.overlay.hasPending()).toBe(true)

    await run(`sed -i 's/^Gain := X \\* 2;$/Gain := X;/' ${SCALE}`)

    expect(session.overlay.hasPending()).toBe(false)
  })
})

describe('a cancelled openplc test', () => {
  it('ends at once and drops the result of the run it handed over', async () => {
    await run(`cat > /tests/scale.st <<'EOF'\n${TEST}EOF`)
    let finish: () => void = () => undefined
    setUnitTestRunner((args) => {
      calls.push(args)
      return new Promise<UnitTestRun>((resolve) => (finish = () => resolve(answer)))
    })
    setTimeout(() => session.cancelCommands(), 50)
    const result = await session.run('openplc test')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stdout).toBe('')
    expect(calls).toHaveLength(1)
    expect((await session.run('echo next')).stdout).toBe('next\n')
    finish()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await session.run('echo after')).stdout).toBe('after\n')
  })
})
