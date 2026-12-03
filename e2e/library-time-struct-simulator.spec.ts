/**
 * A user library built by the editor, with blocks using TIME and TON and a STRUCT type, played on the OpenPLC Simulator.
 * The library declares every bundled library; the Simulator builds only the libraries its blocks reference. An archive
 * that declares the code-less `iec-std-functions` plays too. The debugger tree expands the library STRUCT variable and
 * a library block's STRUCT output with live values.
 *
 * Running needs a production build; see "Electron e2e" in CLAUDE.md. `E2E_EVIDENCE_DIR` keeps the screenshots.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { APP_FAILURE, pageText, waitForApp } from './helpers/app-console'
import { launch, quitApp } from './helpers/ethercat-project'
import {
  buildLibrary,
  builtLibraryPath,
  consoleOf,
  type LibraryFixture,
  writeConsumerProject,
  writeLibraryProject,
} from './helpers/library-project'

const LIBRARY: LibraryFixture = {
  name: 'plant_lib',
  globals: [],
  lists: [],
  functionBlocks: {
    TIME_COPY:
      'FUNCTION_BLOCK TIME_COPY\n  VAR_INPUT I : TIME; END_VAR\n  VAR_OUTPUT O : TIME; END_VAR\n\nO := I;\n\nEND_FUNCTION_BLOCK\n',
    PULSE_COUNT:
      'FUNCTION_BLOCK PULSE_COUNT\n  VAR_INPUT PT : TIME; END_VAR\n  VAR_OUTPUT COUNT : DINT; END_VAR\n' +
      '  VAR t : TON; END_VAR\n\nt(IN := NOT t.Q, PT := PT);\nIF t.Q THEN COUNT := COUNT + 1; END_IF;\n\nEND_FUNCTION_BLOCK\n',
    FB_A: 'FUNCTION_BLOCK FB_A\n  VAR_OUTPUT o : ST_A; END_VAR\n\no.x := o.x + 1;\no.y := o.x * 2;\n\nEND_FUNCTION_BLOCK\n',
  },
}
const STRUCT_TYPE = 'TYPE\n  ST_A : STRUCT\n    x : INT;\n    y : INT;\n  END_STRUCT;\nEND_TYPE\n'

const PROGRAM =
  'PROGRAM main\n  VAR\n    a : ST_A;\n    fb : FB_A;\n    tc : TIME_COPY;\n    pc : PULSE_COUNT;\n' +
  '    et : TIME;\n    n : DINT;\n  END_VAR\n\n' +
  'fb();\na := fb.o;\ntc(I := T#250ms);\net := tc.O;\npc(PT := T#100ms);\nn := pc.COUNT;\n\nEND_PROGRAM\n'

const NO_CODE = /has no code of its own/
const FAILURE = new RegExp(`${APP_FAILURE.source}|${NO_CODE.source}`, 'i')

interface Leaf {
  elemIdx: number
  path: string
  size: number
}

const evidenceDir = (): string => {
  const dir = process.env.E2E_EVIDENCE_DIR ?? test.info().outputPath('evidence')
  mkdirSync(dir, { recursive: true })
  return dir
}

const shot = async (page: Page, name: string): Promise<void> => {
  await page.screenshot({ path: join(evidenceDir(), `${name}.png`) })
}

const keep = (name: string, content: string): void => writeFileSync(join(evidenceDir(), name), content)

/** Builds the library project through the editor and returns the archive it wrote. */
async function buildPlantLibrary(): Promise<string> {
  const { project, userData } = writeLibraryProject('openplc-e2e-plant-lib', LIBRARY)
  mkdirSync(join(project, 'datatypes'), { recursive: true })
  writeFileSync(join(project, 'datatypes', 'ST_A.dt'), STRUCT_TYPE)
  const { app, page } = await launch(userData)
  try {
    await page.getByText(LIBRARY.name, { exact: true }).first().click({ timeout: 30000 })
    await buildLibrary(page)
    await expect(
      consoleOf(page).getByText(`Library built successfully: build/${LIBRARY.name}.stlib`).first(),
    ).toBeVisible({ timeout: 60000 })
    await shot(page, '01-library-built')
  } finally {
    await quitApp(app, page)
  }
  return readFileSync(builtLibraryPath(project, LIBRARY.name), 'utf-8')
}

function simulatorProject(rootName: string, archive: string): string {
  const { project, userData } = writeConsumerProject(rootName, {
    name: 'plant',
    program: PROGRAM,
    library: { name: LIBRARY.name, archive },
  })
  writeFileSync(
    join(project, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: 'OpenPLC Simulator',
      communicationPort: '',
      runtimeIpAddress: '',
      selectedPlatformOptions: {},
    }),
  )
  return userData
}

const simulatorRunning = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    const bridge: unknown = Reflect.get(window, 'bridge')
    const isRunning: unknown =
      typeof bridge === 'object' && bridge !== null ? Reflect.get(bridge, 'simulatorIsRunning') : null
    return typeof isRunning === 'function' ? Boolean(await isRunning.call(bridge)) : false
  })

function readLeaves(project: string): Leaf[] {
  const map: unknown = JSON.parse(
    readFileSync(join(project, 'build', 'OpenPLC Simulator', 'src', 'debug-map.json'), 'utf8'),
  )
  const leaves: unknown = typeof map === 'object' && map !== null ? Reflect.get(map, 'leaves') : null
  if (!Array.isArray(leaves)) throw new Error('debug-map.json has no leaves')
  return leaves.filter(
    (leaf): leaf is Leaf =>
      typeof leaf === 'object' &&
      leaf !== null &&
      typeof Reflect.get(leaf, 'elemIdx') === 'number' &&
      typeof Reflect.get(leaf, 'path') === 'string',
  )
}

/** Signed little-endian values of `paths`, read through the debugger; null while it cannot read them. */
async function readValues(page: Page, leaves: Leaf[], paths: string[]): Promise<Record<string, number> | null> {
  const wanted = paths.map((path) => {
    const leaf = leaves.find((entry) => entry.path === path)
    if (!leaf) throw new Error(`No debug leaf for ${path}`)
    return leaf
  })
  const data = await page.evaluate(
    async (indexes) => {
      const bridge: unknown = Reflect.get(window, 'bridge')
      const read: unknown =
        typeof bridge === 'object' && bridge !== null ? Reflect.get(bridge, 'debuggerGetVariablesList') : null
      if (typeof read !== 'function') return null
      const result: unknown = await read.call(bridge, indexes)
      const bytes: unknown = typeof result === 'object' && result !== null ? Reflect.get(result, 'data') : null
      return Array.isArray(bytes) ? bytes.map(Number) : null
    },
    wanted.map((leaf) => leaf.elemIdx),
  )
  if (data === null) return null
  const view = new DataView(new Uint8Array(data).buffer)
  const values: Record<string, number> = {}
  let offset = 0
  for (const [i, leaf] of wanted.entries()) {
    if (offset + leaf.size > view.byteLength) return null
    values[paths[i]] =
      leaf.size === 2
        ? view.getInt16(offset, true)
        : leaf.size === 8
          ? Number(view.getBigInt64(offset, true))
          : view.getInt32(offset, true)
    offset += leaf.size
  }
  return values
}

/** Plays the consumer project and checks live values of every library block, through the debug protocol. */
async function playAndCheck(page: Page, project: string, label: string): Promise<void> {
  await page.getByText('plant', { exact: true }).first().click({ timeout: 30000 })
  await page.getByRole('button', { name: 'Play' }).click({ timeout: 60000 })
  await page.getByRole('tab', { name: 'Console' }).click()
  await waitForApp(page, () => simulatorRunning(page), {
    timeout: 180000,
    failure: FAILURE,
    message: 'the simulator never started',
  })
  await page.getByRole('tab', { name: 'Console' }).click()
  expect(await pageText(page)).not.toMatch(NO_CODE)
  await shot(page, `${label}-console`)
  keep(`${label}-console.txt`, await consoleOf(page).innerText())

  const leaves = readLeaves(project)
  const paths = ['INSTANCE0.A.X', 'INSTANCE0.A.Y', 'INSTANCE0.FB.O.X', 'INSTANCE0.N', 'INSTANCE0.ET']
  const read = () => readValues(page, leaves, paths)
  await waitForApp(page, async () => ((await read())?.['INSTANCE0.N'] ?? 0) > 0, {
    timeout: 30000,
    message: "the library's TON block never counted",
  })
  const first = await read()
  await waitForApp(page, async () => ((await read())?.['INSTANCE0.A.X'] ?? 0) > (first?.['INSTANCE0.A.X'] ?? 0), {
    timeout: 30000,
    message: 'the library STRUCT never changed',
  })
  const values = await read()
  if (!values) throw new Error('the debugger did not answer')
  keep(`${label}-values.json`, JSON.stringify(values, null, 2))
  expect(values['INSTANCE0.A.Y']).toBe(values['INSTANCE0.A.X'] * 2)
  expect(values['INSTANCE0.ET']).toBe(250_000_000)
}

test.describe.configure({ mode: 'serial' })

let built = ''

test('a library built by the editor declares every bundled library, and plays with live values', async () => {
  test.setTimeout(420000)
  built = await buildPlantLibrary()
  const archive: unknown = JSON.parse(built)
  const declared = (archive as { dependencies: Array<{ name: string }> }).dependencies.map((d) => d.name)
  keep('library-dependencies.json', JSON.stringify((archive as { dependencies: unknown }).dependencies, null, 2))
  const bundled = readdirSync(join(__dirname, '..', 'node_modules', 'strucpp', 'libs'))
    .filter((f) => f.endsWith('.stlib'))
    .map((f) => f.replace(/\.stlib$/, ''))
  for (const name of bundled) expect(declared).toContain(name)

  const userData = simulatorProject('openplc-e2e-plant', built)
  const { app, page } = await launch(userData)
  try {
    await playAndCheck(page, join(userData, '..', 'project'), '02-play')
    await expectDebuggerTree(page)
  } finally {
    await quitApp(app, page)
  }
})

test('a library archive built before the fix, declaring iec-std-functions, plays too', async () => {
  test.setTimeout(300000)
  expect(built).not.toBe('')
  const archive = JSON.parse(built) as { dependencies: unknown }
  archive.dependencies = [
    { name: 'iec-std-functions', version: '1.0.0' },
    { name: 'iec-standard-fb', version: '1.0.0' },
  ]
  const userData = simulatorProject('openplc-e2e-plant-legacy', JSON.stringify(archive))
  const { app, page } = await launch(userData)
  try {
    await playAndCheck(page, join(userData, '..', 'project'), '04-legacy-play')
  } finally {
    await quitApp(app, page)
  }
})

/** The `nth` debugger tree row whose label is `label`, alone or after a dotted prefix. */
const treeRow = (page: Page, label: string, nth = 0) =>
  page
    .locator('p', { hasText: new RegExp(`^(?:.*\\.)?${label}$`, 'i') })
    .locator('xpath=ancestor::div[3]')
    .filter({ has: page.getByRole('button', { name: /^(Expand|Collapse|Toggle graph visibility)$/ }) })
    .nth(nth)

/** The value a leaf row shows, once it shows a number. */
async function rowNumber(page: Page, label: string, nth = 0): Promise<number> {
  const value = treeRow(page, label, nth).locator('p').last()
  await expect(value).toHaveText(/^-?\d+$/, { timeout: 15000 })
  return Number(await value.innerText())
}

/** The debugger tree expands the library STRUCT variable and the library block's STRUCT output, with live values. */
async function expectDebuggerTree(page: Page): Promise<void> {
  const toggles = page.getByRole('button', { name: 'Toggle debug for this variable' })
  await toggles.nth(0).click({ timeout: 15000 })
  await toggles.nth(1).click()
  await page.getByRole('tab', { name: 'Debugger' }).click()
  await shot(page, '03a-debugger-collapsed')
  await treeRow(page, 'a').getByRole('button', { name: 'Expand' }).click({ timeout: 15000 })
  const x = await rowNumber(page, 'x')
  const y = await rowNumber(page, 'y')
  expect(Math.abs(y - 2 * x)).toBeLessThanOrEqual(4)
  await treeRow(page, 'fb').getByRole('button', { name: 'Expand' }).click({ timeout: 15000 })
  await treeRow(page, 'o').getByRole('button', { name: 'Expand' }).click({ timeout: 15000 })
  await rowNumber(page, 'x', 1)
  await rowNumber(page, 'y', 1)
  await shot(page, '03b-debugger-expanded')
}
