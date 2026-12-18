// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { setUnitTestRunner } from '@root/middleware/shared/ports/unit-test-runner'

import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

beforeEach(() => {
  store = createTestStore()
  session = agentShellSession(store)
})

afterEach(() => {
  endAgentShellSession(store)
  setUnitTestRunner(null)
})

describe('openplc pou st', () => {
  it('prints the Structured Text of an FBD body, with the write gated by the block that has EN', async () => {
    await run('openplc pou create Main --type program --language fbd')
    const body = ['@a = ADD(EN := Go, IN1 := X, IN2 := 1)', '@o = OUT Y := @a.OUT'].join('\n')
    const declarations = '  VAR\n    Go : BOOL;\n    X : INT;\n    Y : INT;\n  END_VAR'
    await run(`cat > pous/programs/Main.fbd <<'EOF'\nPROGRAM Main\n${declarations}\n\n${body}\nEND_PROGRAM\nEOF`)
    const { stdout } = await run('openplc pou st Main')
    expect(stdout).toMatch(/ADD\(EN := Go, IN1 := X, IN2 := 1, ENO => (\w+_ENO)\)/)
    expect(stdout).toMatch(/IF \w+_ENO THEN\s+Y := \w+_OUT;\s+END_IF;/)
  })

  it('prints a Ladder body rung by rung, pending changes included', async () => {
    await run('openplc pou create Seal --type program --language ld')
    const declarations = '  VAR\n    Start : BOOL;\n    Stop : BOOL;\n    Motor : BOOL;\n  END_VAR'
    const rungs = 'RUNG r1\n  (Start | Motor) & !Stop -> Motor;\nRUNG r2\n  Stop -> Start;'
    await run(`cat > pous/programs/Seal.ld <<'EOF'\nPROGRAM Seal\n${declarations}\n\n${rungs}\nEND_PROGRAM\nEOF`)
    const { stdout } = await run('openplc pou st seal')
    expect(stdout).toContain('(* rung r1 *)')
    expect(stdout).toContain('(* rung r2 *)')
    expect(stdout).toContain('Motor := NOT(Stop) AND (Motor OR Start);')
    expect(stdout).toContain('Start := Stop;')
    expect(stdout.indexOf('rung r1')).toBeLessThan(stdout.indexOf('rung r2'))
  })

  it('refuses a textual POU, an unknown name and a missing name', async () => {
    await run('openplc pou create Calc --type function --language st')
    const textual = await session.run('openplc pou st Calc')
    expect(textual.exitCode).toBe(1)
    expect(textual.stderr).toContain('is written in st')
    const unknown = await session.run('openplc pou st Nope')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain('no POU named Nope; POUs: Calc')
    expect((await session.run('openplc pou st')).exitCode).toBe(2)
  })

  it('is listed in the help', async () => {
    expect((await run('openplc help pou')).stdout).toContain('openplc pou st <name>')
  })
})

describe('openplc test with a program that uses globals', () => {
  it('names the cause when the test build cannot create the program', async () => {
    setUnitTestRunner(() =>
      Promise.resolve({
        ok: false,
        stage: 'toolchain',
        output: "test_main.cpp:9:18: error: no matching constructor for initialization of 'Program_MAIN'",
      }),
    )
    await run('mkdir -p /tests && echo "TEST \'t\' END_TEST" > /tests/t.st')
    const result = await session.run('openplc test')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('cannot create an instance of program MAIN: it declares VAR_EXTERNAL')
    expect(result.stderr).toContain('openplc pou st')
    expect(result.stderr).toContain("initialization of 'Program_MAIN'")
  })

  it('names the cause when a test declares a library block in its own VAR', async () => {
    setUnitTestRunner(() =>
      Promise.resolve({
        ok: false,
        stage: 'toolchain',
        output: "test_main.cpp:25:5: error: unknown type name 'IEC_TON'",
      }),
    )
    await run('mkdir -p /tests && echo "TEST \'t\' END_TEST" > /tests/t.st')
    const result = await session.run('openplc test')
    expect(result.stderr).toContain('A test cannot declare TON in its own VAR')
  })
})
