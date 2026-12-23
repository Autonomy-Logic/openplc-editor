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
import { MAX_DURATION_MS, MAX_READ_VARIABLES, MAX_TRACE_SAMPLES, MAX_TRACE_VARIABLES } from '../commands/debug-command'
import { AgentOverlay } from '../overlay'
import {
  COMMENTS_EXAMPLE,
  examplePath,
  FBD_EXAMPLE_READ_BACK,
  FBD_EXAMPLES,
  LADDER_EXAMPLES,
  type PouExample,
  SFC_EXAMPLE,
  UNIT_TEST_EXAMPLE,
} from '../reference-docs'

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

const withoutPositions = (text: string): string => text.replace(/ AT -?\d+,-?\d+/g, '')

describe('reference examples', () => {
  it.each([...LADDER_EXAMPLES, ...FBD_EXAMPLES])('$language: $title', async (example) => {
    const written = await write(example)
    expect(example.language === 'fbd' ? withoutPositions(written) : written).toBe(example.text.trimEnd())
    await run(`openplc task add t0 --interval T#20ms && openplc instance add i0 --task t0 --program ${example.name}`)
    const { st, pous } = await programSt()
    expect(checkProgramSt(st, pous, LIBRARIES)).toEqual({ ok: true })
    expect((await overlay.acceptAll()).ok).toBe(true)
    const accepted = (await run(`cat ${examplePath(example)}`)).stdout.trimEnd()
    expect(example.language === 'fbd' ? withoutPositions(accepted) : accepted).toBe(example.text.trimEnd())
    if (example.language === 'fbd') {
      const elements = accepted.split('\n').filter((line) => line.startsWith('@'))
      for (const line of elements) expect(line).toMatch(/ AT -?\d+,-?\d+$/)
      await run(`cat ${examplePath(example)} > /tmp/same && cat /tmp/same > ${examplePath(example)}`)
      expect((await overlay.textChanges()).map((change) => change.path)).toEqual([])
      expect((await run(`openplc pou check ${example.name}`)).stdout).toContain('result: no layout problem')
    }
  })

  it('fbd reference: the positions it shows are the ones the first example reads back with', async () => {
    const [example] = FBD_EXAMPLES
    await write(example)
    const lines = (await run(`cat ${examplePath(example)}`)).stdout.split('\n')
    expect(lines.filter((line) => line.startsWith('@'))).toEqual(FBD_EXAMPLE_READ_BACK)
    const text = (await run('cat /reference/fbd.md')).stdout
    for (const line of FBD_EXAMPLE_READ_BACK) expect(text).toContain(line)
    const usages = (await run('openplc help pou')).stdout
    for (const [, verb] of text.matchAll(/openplc pou (\w+)/g)) expect(usages).toContain(`openplc pou ${verb} `)
  })

  it('fbd reference: the sizes it states are the ones the editor draws', async () => {
    const path = examplePath(FBD_EXAMPLES[0])
    await write(FBD_EXAMPLES[0])
    const geometry = (await run('openplc pou geometry Filler @t0 @c0 @lamp')).stdout
    expect(geometry).toMatch(/@t0 {3}T0:TON {3}at 11,0 {3}size 3\.75 x 7\.5 /)
    expect(geometry).toMatch(/inputs {4}IN {3}at 11,3 {3}PT {3}at 11,6/)
    expect(geometry).toMatch(/@c0 {3}C0:CTU {3}at \d+,0 {3}size 3\.75 x 10\.5 /)
    expect(geometry).toMatch(/@lamp {3}OUT Lamp {3}at \d+,2 {3}size 8 x 2 /)
    await run(`printf '%s\\n' '@k = CONNECTOR x := @t0.Q' '@n = CONTINUATION x' '@c = COMMENT "note"' > /tmp/more`)
    await run(`sed -i '/^@count = /r /tmp/more' ${path}`)
    const table = (await run('openplc pou geometry Filler')).stdout
    expect(table).toMatch(/@k +CONNECTOR x +at -?\d+,-?\d+ +size 7 x 2/)
    expect(table).toMatch(/@n +CONTINUATION x +at -?\d+,-?\d+ +size 7 x 2/)
    expect(table).toMatch(/@c +COMMENT +at -?\d+,-?\d+ +size 9 x 3/)
    expect(table).toMatch(/IN Start +at 0,2 +size 8 x 2 +-> @t0\.IN/)
  })

  it('comments example: every comment reads back where it was written, and the program compiles', async () => {
    expect(await write(COMMENTS_EXAMPLE)).toBe(COMMENTS_EXAMPLE.text.trimEnd())
    await run('openplc task add t0 --interval T#20ms && openplc instance add i0 --task t0 --program Tank')
    const { st, pous } = await programSt()
    expect(checkProgramSt(st, pous, LIBRARIES)).toEqual({ ok: true })
    expect((await run('cat /reference/comments.md')).stdout).toContain(COMMENTS_EXAMPLE.text.trimEnd())
  })

  it('sfc example: the chart and its blocks read back as written, compile, and its tests are accepted', async () => {
    const folder = `/project/pous/${SFC_EXAMPLE.folder}/${SFC_EXAMPLE.name}`
    await run(`openplc pou create ${SFC_EXAMPLE.name} --type program --language sfc`)
    for (const block of SFC_EXAMPLE.blocks) {
      await run(`openplc sfc ${block.kind} create ${SFC_EXAMPLE.name} ${block.name}`)
    }
    const chart = await shell.run(`cat > ${folder}/${SFC_EXAMPLE.name}.sfc <<'EOF'\n${SFC_EXAMPLE.chart}EOF`)
    expect(chart.stderr).toBe('')
    for (const block of SFC_EXAMPLE.blocks) await run(`cat > ${folder}/${block.name}.st <<'EOF'\n${block.text}EOF`)
    expect((await run(`cat ${folder}/${SFC_EXAMPLE.name}.sfc`)).stdout.trimEnd()).toBe(SFC_EXAMPLE.chart.trimEnd())
    for (const block of SFC_EXAMPLE.blocks) {
      expect((await run(`cat ${folder}/${block.name}.st`)).stdout.trimEnd()).toBe(block.text.trimEnd())
    }
    await run(
      `openplc task add t0 --interval T#20ms && openplc instance add i0 --task t0 --program ${SFC_EXAMPLE.name}`,
    )
    const { st, pous } = await programSt()
    expect(checkProgramSt(st, pous, LIBRARIES)).toEqual({ ok: true })
    const tests = [{ fileName: '/tests/batcher.st', source: SFC_EXAMPLE.test }]
    expect(prepareUnitTests(st, pous, tests, LIBRARIES)).toMatchObject({ ok: true })
    const reference = (await run('cat /reference/sfc.md')).stdout
    expect(reference).toContain(SFC_EXAMPLE.chart.trimEnd())
    expect(reference).toContain(SFC_EXAMPLE.test.trimEnd())
    for (const [, noun, verb] of reference.matchAll(/`openplc (\w+) (\w+)/g)) {
      expect((await run(`openplc help ${noun}`)).stdout).toContain(`openplc ${noun} ${verb}`)
    }
    expect((await run('cat /reference/limits.md')).stdout).not.toContain('Sequential Function Chart')
  })

  it('unit test example: the block compiles and its tests are accepted by the test compiler', async () => {
    expect(await write(UNIT_TEST_EXAMPLE.pou)).toBe(UNIT_TEST_EXAMPLE.pou.text.trimEnd())
    const { st, pous } = await programSt()
    const tests = [{ fileName: UNIT_TEST_EXAMPLE.fileName, source: UNIT_TEST_EXAMPLE.test }]
    expect(prepareUnitTests(st, pous, tests, LIBRARIES)).toMatchObject({ ok: true })
  })

  it('serves the reference files, each naming only commands that exist', async () => {
    const readme = (await run('cat /reference/README')).stdout
    for (const file of [
      'commands.md',
      'ladder.md',
      'fbd.md',
      'sfc.md',
      'comments.md',
      'unit-tests.md',
      'debugging.md',
      'limits.md',
    ]) {
      expect(readme).toContain(file)
      expect((await run(`wc -c < /reference/${file}`)).stdout.trim()).not.toBe('0')
    }
    const text = (
      await run('cat /reference/ladder.md /reference/fbd.md /reference/unit-tests.md /reference/debugging.md')
    ).stdout
    for (const [, noun] of text.matchAll(/`openplc (\w+)/g)) {
      expect((await shell.run(`openplc help ${noun}`)).exitCode).toBe(0)
    }
    expect((await shell.run('echo x > /reference/ladder.md')).exitCode).not.toBe(0)
  })

  it('debugging reference: every debug command it names is one the shell has, and the bounds are the real ones', async () => {
    const text = (await run('cat /reference/debugging.md')).stdout
    const help = (await run('openplc help debug')).stdout
    const named = new Set([...text.matchAll(/openplc debug (\w+)/g)].map(([, verb]) => verb))
    expect([...named].sort()).toEqual(['close', 'force', 'list', 'open', 'read', 'release', 'trace', 'wait'])
    for (const verb of named) expect(help).toContain(`debug ${verb}`)
    expect(text).toContain(`at most ${MAX_READ_VARIABLES} variables in one command`)
    expect(text).toContain(
      `at most ${MAX_TRACE_VARIABLES} variables, ${MAX_TRACE_SAMPLES} rows and T#${MAX_DURATION_MS / 1000}s`,
    )
    expect((await shell.run(`openplc debug wait T#${MAX_DURATION_MS / 1000 + 1}s`)).exitCode).toBe(2)
  })
})
