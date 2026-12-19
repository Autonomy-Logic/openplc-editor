// @vitest-environment node
import { checkProgramSt, unitTestPous, withNativeStandIns } from '@root/backend/shared/testing/strucpp-unit-tests'
import { transpileToSt } from '@root/backend/shared/transpilers/st-transpiler'
import { fromPortShape } from '@root/backend/shared/transpilers/transpile-from-port'
import { preprocessPous } from '@root/backend/shared/utils/PLC/preprocess-pous'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { ProgramCheck } from '@root/middleware/shared/ports/compiler-port'
import { setProgramChecker } from '@root/middleware/shared/ports/program-checker'
import type { PLCProjectData } from '@root/middleware/shared/ports/types'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

/** The editor adapter's check, without the libraries it loads over IPC. */
function check({ projectData }: { projectData: PLCProjectData }): Promise<ProgramCheck> {
  const { projectData: testable, standIns } = withNativeStandIns(projectData)
  const preprocessed = preprocessPous(testable, true, () => undefined)
  if (preprocessed.validationFailed) {
    return Promise.resolve({ ok: false, stage: 'program', output: preprocessed.validationError ?? 'not valid' })
  }
  const transpiled = transpileToSt(fromPortShape(preprocessed.projectData))
  if (transpiled.programSt === null || transpiled.errors.length > 0) {
    return Promise.resolve({ ok: false, stage: 'program', output: transpiled.errors.join('\n') })
  }
  const checked = checkProgramSt(transpiled.programSt, unitTestPous(preprocessed.projectData.pous), [])
  return Promise.resolve(checked.ok ? { ok: true, standIns } : { ok: false, stage: 'program', output: checked.output })
}

let store: OpenPLCStore
let shell: AgentShell

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const MAIN = `PROGRAM main
  VAR
    Count : INT;
  END_VAR
  Count := Count + 1;
END_PROGRAM
`

beforeEach(async () => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  shell = new AgentShell(new AgentOverlay(store))
  setProgramChecker(check)
  await run(`cat > pous/programs/main.st <<'EOF'\n${MAIN}EOF`)
  await run('openplc task add fast --interval T#20ms && openplc instance add inst0 --task fast --program main')
})

afterEach(() => setProgramChecker(null))

describe('openplc build --check', () => {
  it('compiles the project with the pending changes', async () => {
    const result = await run('openplc build --check')
    expect(result.stdout).toBe('The project compiles.\n')
    expect(result.stderr).toBe('')
  })

  it('reports the compiler errors of a pending change, by POU', async () => {
    await run(`sed -i 's/Count + 1/Count + Missing/' pous/programs/main.st`)
    const result = await shell.run('openplc build --check')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('openplc build: the project does not compile')
    expect(result.stderr).toContain('Missing')
    expect(result.stderr).toContain('main')
  })

  it.each(['cpp', 'python'] as const)(
    'checks a project with a %s block through an empty stand-in',
    async (language) => {
      expect(store.getState().pouActions.create({ type: 'function-block', name: 'Driver', language }).ok).toBe(true)
      const declared = (await run('cat pous/function-blocks/Driver.*')).stdout
      expect(declared.length).toBeGreaterThan(0)
      await run(
        `cat > pous/programs/main.st <<'EOF'\nPROGRAM main\n  VAR\n    Count : INT;\n    Drive : Driver;\n  END_VAR\n  Drive();\n  Count := Count + 1;\nEND_PROGRAM\nEOF`,
      )
      const result = await run('openplc build --check')
      expect(result.stdout).toBe('The project compiles.\n')
      expect(result.stderr).toContain('ran as empty stand-ins')
      expect(result.stderr).toContain('(Driver)')
    },
  )

  it('takes only --check, and says when the editor cannot compile here', async () => {
    const upload = await shell.run('openplc build')
    expect(upload.exitCode).toBe(2)
    expect(upload.stderr).toContain('usage: openplc build --check')
    setProgramChecker(null)
    const unavailable = await shell.run('openplc build --check')
    expect(unavailable.exitCode).toBe(1)
    expect(unavailable.stderr).toContain('unavailable')
  })
})
