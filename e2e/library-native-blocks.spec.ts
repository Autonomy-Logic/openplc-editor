/**
 * A project using a user library with a C++ block and an ST block, on the OpenPLC Simulator: Play builds it, the C++
 * block included, and the debugger shows both blocks' outputs. A project function block named like the library's C++
 * block stops the build with an error naming it and the library, and no simulator starts.
 *
 * The library is built with the pinned STruC++ and installed into a fresh profile, as the library manager does.
 * Running needs a production build; see "Electron e2e" in CLAUDE.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { _electron as electron, type ElectronApplication, expect, type Page, test } from '@playwright/test'

import { loadStrucpp } from '../src/backend/shared/library/strucpp-runtime'
import { pageText, waitForApp, waitForText } from './helpers/app-console'
import { shutdown } from './helpers/electron-editor'
import { copyPreload, freshDirectory, freshProfile, openNewProject, waitForStartup } from './helpers/editor-session'

const MAIN_JS = join(__dirname, '..', 'release', 'app', 'dist', 'main', 'main.js')
const LIBRARY = 'network-tools'

const TCP_CLIENT_CPP = `(* Opens a socket *)
FUNCTION_BLOCK TCP_CLIENT
VAR_INPUT
  CONNECT : BOOL;
  PORT : INT;
END_VAR
VAR_OUTPUT
  CONNECTED : BOOL;
END_VAR
void setup() {}
void loop() { CONNECTED = CONNECT; }
END_FUNCTION_BLOCK
`

const SCALE_ST = `FUNCTION_BLOCK SCALE_ST
VAR_INPUT IN : INT; END_VAR
VAR_OUTPUT OUT : INT; END_VAR
OUT := IN * 2;
END_FUNCTION_BLOCK
`

const MAIN =
  'PROGRAM main\n' +
  '  VAR\n' +
  '    client : TCP_CLIENT;\n' +
  '    scaler : SCALE_ST;\n' +
  '    go : BOOL := TRUE;\n' +
  '    linked : BOOL;\n' +
  '    scaled : INT;\n' +
  '  END_VAR\n\n' +
  'client(CONNECT := go, PORT := 502);\n' +
  'linked := client.CONNECTED;\n' +
  'scaler(IN := 3);\n' +
  'scaled := scaler.OUT;\n\n' +
  'END_PROGRAM\n'

const OWN_TCP_CLIENT =
  'FUNCTION_BLOCK TCP_CLIENT\n' +
  '  VAR_INPUT\n' +
  '    CONNECT : BOOL;\n' +
  '    PORT : INT;\n' +
  '  END_VAR\n' +
  '  VAR_OUTPUT\n' +
  '    CONNECTED : BOOL;\n' +
  '  END_VAR\n\n' +
  'CONNECTED := CONNECT;\n\n' +
  'END_FUNCTION_BLOCK\n'

const CLASH = `FUNCTION_BLOCK 'TCP_CLIENT' has the name of a function block of library '${LIBRARY}'; rename it.`

/** Builds the library with the pinned STruC++ and installs it into a fresh profile, as the library manager does. */
function profileWithLibrary(): string {
  const built = loadStrucpp().compileStlib(
    [
      { fileName: 'TCP_CLIENT.cpp', source: TCP_CLIENT_CPP },
      { fileName: 'SCALE_ST.st', source: SCALE_ST },
    ],
    { name: LIBRARY, version: '1.0.0', namespace: 'network_tools' },
  )
  if (!built.success) throw new Error(`the library did not build: ${JSON.stringify(built.errors)}`)
  const userData = freshProfile('library-native-blocks')
  const folder = join(userData, 'libraries', LIBRARY)
  mkdirSync(folder, { recursive: true })
  const stlibPath = join(folder, `${LIBRARY}.stlib`)
  writeFileSync(stlibPath, JSON.stringify(built.archive))
  writeFileSync(
    join(userData, 'libraries', 'registry.json'),
    JSON.stringify({
      formatVersion: '1.0',
      libraries: { [LIBRARY]: { version: '1.0.0', installedAt: new Date().toISOString(), stlibPath, origin: 'stlib' } },
    }),
  )
  return userData
}

/** Writes the project to a new folder, with a project function block named like the library's C++ block if asked. */
function projectFixture(withOwnTcpClient: boolean): string {
  const fixture = join(freshDirectory('library-native-blocks-fixture'), 'project')
  mkdirSync(join(fixture, 'pous', 'programs'), { recursive: true })
  mkdirSync(join(fixture, 'devices'), { recursive: true })
  writeFileSync(
    join(fixture, 'project.json'),
    JSON.stringify({
      meta: { name: 'library-native-blocks', type: 'plc-project' },
      data: {
        dataTypes: [],
        pous: [],
        configuration: {
          resource: {
            tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
            instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
            globalVariables: [],
          },
        },
        libraries: [{ name: LIBRARY, version: '1.0.0' }],
        debugVariables: { global: [], pous: {} },
      },
    }),
  )
  writeFileSync(
    join(fixture, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: 'OpenPLC Simulator',
      communicationPort: '',
      runtimeIpAddress: '',
      selectedPlatformOptions: {},
    }),
  )
  writeFileSync(join(fixture, 'devices', 'pin-mapping.json'), '{}')
  writeFileSync(join(fixture, 'pous', 'programs', 'main.st'), MAIN)
  if (withOwnTcpClient) {
    mkdirSync(join(fixture, 'pous', 'function-blocks'), { recursive: true })
    writeFileSync(join(fixture, 'pous', 'function-blocks', 'TCP_CLIENT.st'), OWN_TCP_CLIENT)
  }
  return fixture
}

const running = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    const bridge: unknown = Reflect.get(window, 'bridge')
    const isRunning: unknown =
      typeof bridge === 'object' && bridge !== null ? Reflect.get(bridge, 'simulatorIsRunning') : null
    return typeof isRunning === 'function' ? Boolean(await isRunning.call(bridge)) : false
  })

/** Launches the editor on a profile holding the library and opens the project with `main` in the editor. */
async function openProject(withOwnTcpClient: boolean): Promise<{ app: ElectronApplication; page: Page }> {
  copyPreload()
  const app = await electron.launch({
    args: [MAIN_JS, `--user-data-dir=${profileWithLibrary()}`],
    env: { ...process.env, NODE_ENV: 'production' },
  })
  try {
    const page = await waitForStartup(app)
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((b) => b.webContents.getURL().includes('index.html'))
      win?.setSize(1500, 950)
    })
    await openNewProject({ app, page }, projectFixture(withOwnTcpClient), 'library-native-blocks')
    await page.getByText('main', { exact: true }).first().click({ timeout: 30000 })
    return { app, page }
  } catch (error) {
    await shutdown(app)
    throw error
  }
}

test.setTimeout(240000)

test('Play builds and runs a project using a library C++ block and ST block', async () => {
  const { app, page } = await openProject(false)
  try {
    // Each block's name shows once in the variables table and once more in the library tree once it is expanded.
    await page.getByText(LIBRARY, { exact: true }).first().click({ timeout: 30000 })
    await expect(page.getByText('SCALE_ST', { exact: true })).toHaveCount(2)
    await expect(page.getByText('TCP_CLIENT', { exact: true })).toHaveCount(2)
    await page.screenshot({ path: test.info().outputPath('project-with-library.png') })

    const play = page.getByRole('button', { name: 'Play', exact: true })
    await play.click({ timeout: 60000 })
    await waitForApp(page, () => running(page), { timeout: 120000, message: 'the simulator never started' })
    // Live values the debugger draws next to the code: the C++ block copies CONNECT, the ST block doubles IN.
    await waitForText(page, /linked\s*=\s*TRUE/, { timeout: 30000 })
    await waitForText(page, /scaled\s*=\s*6\b/, { timeout: 30000 })
    expect(await pageText(page)).not.toContain(CLASH)
    await page.screenshot({ path: test.info().outputPath('simulator-values.png') })

    await play.click()
    await waitForApp(page, async () => !(await running(page)), { timeout: 30000, message: 'Stop never stopped' })
  } finally {
    await shutdown(app)
  }
})

test('a project function block named like the library C++ block stops the build with an error', async () => {
  const { app, page } = await openProject(true)
  try {
    await page.getByRole('button', { name: 'Play', exact: true }).click({ timeout: 60000 })
    await page.getByRole('tab', { name: 'Console' }).click()
    await waitForText(page, new RegExp(CLASH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), {
      timeout: 90000,
      failure: /could not be loaded|Failed to start simulator|Something went wrong|Simulator is running/,
    })
    expect(await running(page)).toBe(false)
    await page.screenshot({ path: test.info().outputPath('clash-error.png') })
  } finally {
    await shutdown(app)
  }
})
