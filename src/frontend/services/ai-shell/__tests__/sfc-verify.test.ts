// @vitest-environment node
import { emitSfcPouSt } from '@root/backend/shared/transpilers/st-transpiler/sfc-pou-st'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { RunUnitTestsArgs } from '@root/middleware/shared/ports/compiler-port'
import { setSfcStEmitter } from '@root/middleware/shared/ports/sfc-st-emitter'
import { setUnitTestRunner } from '@root/middleware/shared/ports/unit-test-runner'

import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const BLINK = [
  'FUNCTION_BLOCK Blink',
  '  VAR_INPUT',
  '    Period : TIME;',
  '  END_VAR',
  '  VAR_OUTPUT',
  '    Light : BOOL;',
  '  END_VAR',
  '  VAR',
  '    Off : SFC_STEP := (_X := TRUE, _FIRST := TRUE);',
  '    Lit : SFC_STEP;',
  '  END_VAR',
  '',
  'INITIAL_STEP Off',
  'TRANSITION := Off.T >= Period;',
  'STEP Lit',
  '  N Light',
  'TRANSITION := Lit.T >= Period;',
  'JUMP Off',
  '',
  'END_FUNCTION_BLOCK',
].join('\n')

let store: OpenPLCStore
let session: AgentShellSession
let runs: RunUnitTestsArgs[]

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const write = (path: string, content: string) => session.run(`cat > ${path} <<'EOF'\n${content}\nEOF`)

beforeEach(() => {
  store = createTestStore()
  session = agentShellSession(store)
  runs = []
  setSfcStEmitter(emitSfcPouSt)
  setUnitTestRunner((args) => {
    runs.push(args)
    return Promise.resolve({ ok: true, stdout: '1 test, 1 passed, 0 failed\n', stderr: '', exitCode: 0 })
  })
})

afterEach(() => {
  endAgentShellSession(store)
  setSfcStEmitter(null)
  setUnitTestRunner(null)
})

describe('openplc pou st on an SFC POU', () => {
  beforeEach(async () => {
    await run('openplc pou create Blink --type function-block --language sfc')
    await run('openplc sfc action create Blink FlipLight')
    await write('pous/function-blocks/Blink/Blink.sfc', BLINK.replace('  N Light', '  N Light\n  P FlipLight()'))
    await write(
      'pous/function-blocks/Blink/FlipLight.st',
      "{attribute 'sfc_parent' := 'Blink'}\nACTION FlipLight\n\nLight := NOT Light;\n\nEND_ACTION",
    )
  })

  it('prints the Structured Text the compiler receives, with the pending chart and its blocks', async () => {
    const { stdout } = await run('openplc pou st Blink')
    expect(stdout).toContain('FUNCTION_BLOCK Blink')
    expect(stdout).toContain('Lit : SFC_STEP;')
    expect(stdout).toContain('_FlipLight : SFC_ACTION;')
    expect(stdout).toMatch(/Off\.T >= Period/)
    expect(stdout).toContain("{attribute 'sfc_parent' := 'Blink'}\nACTION FlipLight")
    expect(stdout).toContain('Light := NOT Light;')
  })

  it('points a block to its chart, and says when the transpiler is not there', async () => {
    const block = await session.run('openplc pou st FlipLight')
    expect(block.exitCode).toBe(1)
    expect(block.stderr).toContain('FlipLight is a block of Blink: openplc pou st Blink prints it with its chart')
    setSfcStEmitter(null)
    const missing = await session.run('openplc pou st Blink')
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain('the SFC transpiler is not available here')
  })

  it('compiles an SFC function block under test with its chart and blocks', async () => {
    await write('/tests/blink.st', "TEST 'lit after the period'\n  VAR\n    b : Blink;\n  END_VAR\nEND_TEST")
    await run('openplc test')
    const data = runs[0]?.projectData
    expect(data?.pous.find((pou) => pou.name === 'Blink')?.body.language).toBe('sfc')
    expect(data?.sfcBlocks).toEqual([{ kind: 'action', name: 'FlipLight', language: 'st', pou: 'Blink' }])
  })
})

describe('openplc scratch test with an SFC file', () => {
  it('builds a chart that uses only variables, inline code and conditions', async () => {
    await write('/scratch/blink.sfc', BLINK.replace(/Blink/g, 'ScratchBlink'))
    await write('/scratch/blink_test.st', "TEST 't'\n  VAR\n    b : ScratchBlink;\n  END_VAR\nEND_TEST")
    await run('openplc scratch test')
    const scratch = runs[0]?.projectData.pous.find((pou) => pou.name === 'ScratchBlink')
    expect(scratch?.body.language).toBe('sfc')
    expect((await run('ls pous 2>/dev/null; echo done')).stdout.trim()).toBe('done')
  })

  it('refuses a chart that calls a block, and an SFC function', async () => {
    await write('/scratch/blink.sfc', BLINK.replace(/Blink/g, 'ScratchBlink').replace('  N Light', '  N Flash()'))
    const calls = await session.run('openplc scratch test /scratch/blink.sfc')
    expect(calls.exitCode).toBe(2)
    expect(calls.stderr).toContain('a scratch chart cannot call action or transition blocks (Flash())')
    await write('/scratch/fn.sfc', 'FUNCTION Fn : BOOL\n\nINITIAL_STEP A\nTRANSITION := TRUE;\nJUMP A\n\nEND_FUNCTION')
    const fn = await session.run('openplc scratch test /scratch/fn.sfc')
    expect(fn.exitCode).toBe(2)
    expect(fn.stderr).toContain('SFC is for a PROGRAM or a FUNCTION_BLOCK')
  })
})
