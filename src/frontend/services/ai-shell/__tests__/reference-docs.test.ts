// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { checkProgramSt, prepareUnitTests, unitTestPous } from '@root/backend/shared/testing/strucpp-unit-tests'
import { transpileToSt } from '@root/backend/shared/transpilers/st-transpiler'
import { fromPortShape } from '@root/backend/shared/transpilers/transpile-from-port'
import { preprocessPous } from '@root/backend/shared/utils/PLC/preprocess-pous'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'
import { examplePath, FBD_EXAMPLES, LADDER_EXAMPLES, type PouExample, UNIT_TEST_EXAMPLE } from '../reference-docs'

const LIBRARIES: unknown[] = ['iec-standard-fb', 'iec-std-functions'].map((name): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), 'node_modules/strucpp/libs', `${name}.stlib`), 'utf8')),
)

const TYPE = { programs: 'program', 'function-blocks': 'function-block', functions: 'function' } as const

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

/** Writes the example the way the reference says to: create the POU, then write its file. */
async function write(example: PouExample): Promise<string> {
  const path = examplePath(example)
  await run(`openplc pou create ${example.name} --type ${TYPE[example.folder]} --language ${example.language}`)
  await run(`cat > ${path} <<'EOF'\n${example.text}EOF`)
  return (await run(`cat ${path}`)).stdout.trimEnd()
}

/** The project's Structured Text with the pending changes, as the build generates it. */
async function programSt() {
  const projectData = (await overlay.shadowStore()).getState().projectActions.getCompileReadyProjectData()
  const preprocessed = preprocessPous(projectData, true, () => undefined)
  expect(preprocessed.validationError ?? '').toBe('')
  const transpiled = transpileToSt(fromPortShape(preprocessed.projectData))
  expect(transpiled.errors).toEqual([])
  return { st: transpiled.programSt ?? '', pous: unitTestPous(preprocessed.projectData.pous) }
}

beforeEach(() => {
  store = createTestStore()
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('reference examples', () => {
  it.each([...LADDER_EXAMPLES, ...FBD_EXAMPLES])('$language: $title', async (example) => {
    expect(await write(example)).toBe(example.text.trimEnd())
    await run(`openplc task add t0 --interval T#20ms && openplc instance add i0 --task t0 --program ${example.name}`)
    const { st, pous } = await programSt()
    expect(checkProgramSt(st, pous, LIBRARIES)).toEqual({ ok: true })
    expect((await overlay.acceptAll()).ok).toBe(true)
    expect((await run(`cat ${examplePath(example)}`)).stdout.trimEnd()).toBe(example.text.trimEnd())
  })

  it('unit test example: the block compiles and its tests are accepted by the test compiler', async () => {
    expect(await write(UNIT_TEST_EXAMPLE.pou)).toBe(UNIT_TEST_EXAMPLE.pou.text.trimEnd())
    const { st, pous } = await programSt()
    const tests = [{ fileName: UNIT_TEST_EXAMPLE.fileName, source: UNIT_TEST_EXAMPLE.test }]
    expect(prepareUnitTests(st, pous, tests, LIBRARIES)).toMatchObject({ ok: true })
  })

  it('serves the reference files, each naming only commands that exist', async () => {
    const readme = (await run('cat /reference/README')).stdout
    for (const file of ['commands.md', 'ladder.md', 'fbd.md', 'unit-tests.md', 'limits.md']) {
      expect(readme).toContain(file)
      expect((await run(`wc -c < /reference/${file}`)).stdout.trim()).not.toBe('0')
    }
    const text = (await run('cat /reference/ladder.md /reference/fbd.md /reference/unit-tests.md')).stdout
    for (const [, noun] of text.matchAll(/`openplc (\w+)/g)) {
      expect((await shell.run(`openplc help ${noun}`)).exitCode).toBe(0)
    }
    expect((await shell.run('echo x > /reference/ladder.md')).exitCode).not.toBe(0)
  })
})
