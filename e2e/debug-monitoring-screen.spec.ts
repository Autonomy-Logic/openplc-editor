/**
 * The monitoring screen in the desktop build, driven through the test-only seam.
 *
 * Needs a production build made with OPENPLC_E2E_DEBUG_SEAM=1, as the seam is
 * absent from a plain build; see "Electron e2e" in CLAUDE.md.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ElectronApplication, Page } from '@playwright/test'
import { _electron as electron, expect, test } from '@playwright/test'

type DebugTreeNode = {
  name: string
  fullPath: string
  compositeKey: string
  type: string
  isComplex: boolean
  debugIndex?: number
}

type DebugSessionSeam = {
  open(): void
  close(): void
  isOpen(): boolean
  publishVariables(nodes: DebugTreeNode[], indexes?: Record<string, number>): void
  publishValues(values: { boolValues?: Record<string, string>; nonBoolValues?: Record<string, string> }): void
}

declare global {
  interface Window {
    __OPENPLC_E2E_DEBUG_SESSION__?: DebugSessionSeam
  }
}

const ROOT = join(tmpdir(), 'openplc-e2e-monitoring-screen')
const FIXTURE = join(ROOT, 'project')
const USER_DATA = join(ROOT, 'userdata')
const PROJECT_FILE = join(FIXTURE, 'project.json')

const TAGS: DebugTreeNode[] = [
  { name: 'motor', fullPath: 'main.motor', compositeKey: 'main:motor', type: 'BOOL', isComplex: false, debugIndex: 0 },
  { name: 'speed', fullPath: 'main.speed', compositeKey: 'main:speed', type: 'INT', isComplex: false, debugIndex: 1 },
  {
    name: 'SystemOn',
    fullPath: 'SystemOn',
    compositeKey: 'Config0:SystemOn',
    type: 'BOOL',
    isComplex: false,
    debugIndex: 2,
  },
]

const INDEXES = { 'main.motor': 0, 'main.speed': 1, SystemOn: 2 }

function writeFixture(): void {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(join(FIXTURE, 'pous', 'programs'), { recursive: true })
  mkdirSync(join(FIXTURE, 'devices'), { recursive: true })

  writeFileSync(
    PROJECT_FILE,
    JSON.stringify({
      meta: { name: 'monitoring', type: 'plc-project' },
      data: {
        dataTypes: [],
        pous: [],
        globalVariableLists: [],
        servers: [],
        remoteDevices: [],
        configuration: {
          resource: {
            tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
            instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
            globalVariables: [
              {
                name: 'SystemOn',
                class: 'global',
                type: { definition: 'base-type', value: 'BOOL' },
                location: '%IX0.0',
                initialValue: null,
                documentation: 'plant running',
                debug: true,
              },
            ],
          },
        },
        libraries: [],
        debugVariables: { global: [], pous: {} },
      },
    }),
  )

  writeFileSync(
    join(FIXTURE, 'pous', 'programs', 'main.st'),
    'PROGRAM main\n' +
      '  VAR\n' +
      '    motor : BOOL AT %QX0.0; (* main motor output *)\n' +
      '    speed : INT := 5; (* conveyor setpoint *)\n' +
      '  END_VAR\n\n' +
      'speed := speed;\n\n' +
      'END_PROGRAM\n',
  )

  writeFileSync(
    join(FIXTURE, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: 'OpenPLC Runtime v4',
      communicationPort: '',
      runtimeIpAddress: '192.168.1.50',
      selectedPlatformOptions: {},
    }),
  )
  writeFileSync(join(FIXTURE, 'devices', 'pin-mapping.json'), '{}')

  const history = join(USER_DATA, 'User', 'History')
  mkdirSync(history, { recursive: true })
  writeFileSync(
    join(history, 'projects.json'),
    JSON.stringify([
      {
        name: 'monitoring',
        path: FIXTURE,
        projectFilePath: PROJECT_FILE,
        createdAt: new Date().toISOString(),
        lastOpenedAt: new Date().toISOString(),
      },
    ]),
  )
  writeFileSync(join(history, 'libraries.json'), '[]')

  const runtime = join(USER_DATA, 'User', 'Runtime')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'arduino-core-control.json'), '[]')
  writeFileSync(join(runtime, 'arduino-library-control.json'), '[]')
}

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [join(__dirname, '..', 'release', 'app', 'dist', 'main', 'main.js'), `--user-data-dir=${USER_DATA}`],
    env: { ...process.env, NODE_ENV: 'production' },
  })
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    for (const w of app.windows()) {
      try {
        if (w.url().includes('index.html')) {
          await w.waitForLoadState('domcontentloaded')
          return { app, page: w }
        }
      } catch {
        /* window is closing; skip it */
      }
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('main window never appeared')
}

/** The window the harness opens is small enough to clip the project cards. */
async function sizeWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.setSize(1600, 1000)
  })
}

async function openProject(page: Page): Promise<void> {
  await page.getByText('monitoring', { exact: true }).first().click({ timeout: 30000 })
  await page.getByText('main', { exact: true }).first().click({ timeout: 30000 })
}

async function openSession(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => typeof window.__OPENPLC_E2E_DEBUG_SESSION__)).toBe('object')
  await page.evaluate(
    ({ nodes, indexes }) => {
      window.__OPENPLC_E2E_DEBUG_SESSION__?.open()
      window.__OPENPLC_E2E_DEBUG_SESSION__?.publishVariables(nodes, indexes)
    },
    { nodes: TAGS, indexes: INDEXES },
  )
}

/** Ctrl+S is a native menu accelerator, which Playwright's keyboard never reaches. */
const save = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.webContents.send('project:save-accelerator')
  })

type SavedMonitor = { data?: { monitor?: { tables: { name: string; entries: string[] }[] } } }

const rowOf = (page: Page, name: string) => page.getByRole('row').filter({ hasText: name })

test.describe('the monitoring screen through the test-only seam', () => {
  test.describe.configure({ mode: 'serial' })

  test('opens from the project tree, takes tags into a table and keeps that table in the project file', async () => {
    test.setTimeout(180000)
    writeFixture()
    const { app, page } = await launch()
    try {
      await sizeWindow(app)
      await openProject(page)
      await openSession(page)

      await page.getByText('Monitoring', { exact: true }).first().click({ timeout: 30000 })
      await expect(page.getByLabel('Monitoring canvas')).toBeVisible()

      await page.getByRole('button', { name: 'New table' }).click()
      await expect(page.getByLabel('Monitor table Table 1')).toBeVisible()

      await page.getByLabel('Tag motor').dblclick()
      await page.getByLabel('Tag SystemOn').dblclick()
      await expect(rowOf(page, 'main.motor')).toHaveCount(1)
      await expect(rowOf(page, 'Global.SystemOn')).toHaveCount(1)
      await expect(page.getByText('1 table, 2 tags')).toBeVisible()

      await page.getByLabel('Tag motor').dblclick()
      await expect(rowOf(page, 'main.motor')).toHaveCount(1)

      await save(app)
      await expect
        .poll(
          () => {
            const saved: SavedMonitor = JSON.parse(readFileSync(PROJECT_FILE, 'utf8'))
            return saved.data?.monitor?.tables.map((table) => [table.name, table.entries])
          },
          { timeout: 30000 },
        )
        .toEqual([['Table 1', ['main:motor', 'Config0:SystemOn']]])

      await rowOf(page, 'main.motor').hover()
      await page.getByLabel('Remove main.motor').click()
      await expect(rowOf(page, 'main.motor')).toHaveCount(0)

      await page.getByLabel('Close Table 1').click()
      await page.getByRole('button', { name: 'Close table' }).click()
      await expect(page.getByLabel('Monitor table Table 1')).toHaveCount(0)
    } finally {
      app.process().kill('SIGKILL')
    }
  })

  test('colours a live BOOL green while it is TRUE and red while it is FALSE', async () => {
    test.setTimeout(180000)
    writeFixture()
    const { app, page } = await launch()
    try {
      await sizeWindow(app)
      await openProject(page)
      await openSession(page)

      await page.getByText('Monitoring', { exact: true }).first().click({ timeout: 30000 })
      await page.getByRole('button', { name: 'New table' }).click()
      await page.getByLabel('Tag motor').dblclick()
      await page.getByLabel('Tag speed').dblclick()

      await page.evaluate(() =>
        window.__OPENPLC_E2E_DEBUG_SESSION__?.publishValues({
          boolValues: { 'main:motor': 'TRUE' },
          nonBoolValues: { 'main:speed': '1200' },
        }),
      )

      await expect(rowOf(page, 'main.motor').getByText('TRUE')).toBeVisible()
      await expect(rowOf(page, 'main.speed').getByText('1200')).toBeVisible()
      await expect(rowOf(page, 'main.motor').locator('.text-green-600')).toHaveCount(1)

      await page.evaluate(() =>
        window.__OPENPLC_E2E_DEBUG_SESSION__?.publishValues({ boolValues: { 'main:motor': 'FALSE' } }),
      )

      await expect(rowOf(page, 'main.motor').getByText('FALSE')).toBeVisible()
      await expect(rowOf(page, 'main.motor').locator('.text-red-600')).toHaveCount(1)
    } finally {
      app.process().kill('SIGKILL')
    }
  })

  test('docks the tables beside the program, where they keep reading the PLC, and goes back to a tab', async () => {
    test.setTimeout(180000)
    writeFixture()
    const { app, page } = await launch()
    try {
      await sizeWindow(app)
      await openProject(page)
      await openSession(page)

      await page.getByText('Monitoring', { exact: true }).first().click({ timeout: 30000 })
      await page.getByRole('button', { name: 'New table' }).click()
      await page.getByLabel('Tag motor').dblclick()
      await page.getByLabel('Tag speed').dblclick()

      await page.getByRole('button', { name: 'Side panel view' }).click()
      const panel = page.getByLabel('Monitoring panel', { exact: true })
      await expect(panel).toBeVisible()
      await expect(page.getByLabel('Monitoring canvas')).toHaveCount(0)
      await expect(page.locator('.view-lines:visible').first()).toContainText('speed := speed;')

      await page.evaluate(() =>
        window.__OPENPLC_E2E_DEBUG_SESSION__?.publishValues({
          boolValues: { 'main:motor': 'TRUE' },
          nonBoolValues: { 'main:speed': '1200' },
        }),
      )
      await expect(panel.getByRole('row').filter({ hasText: 'main.motor' }).getByText('TRUE')).toBeVisible()
      await expect(panel.getByRole('row').filter({ hasText: 'main.speed' }).getByText('1200')).toBeVisible()
      await expect(panel.getByRole('columnheader', { name: 'Type' })).toBeVisible()
      await expect(panel.getByText('motor', { exact: true })).toBeVisible()

      await panel.getByLabel('Collapse Table 1').click()
      await expect(panel.getByRole('row').filter({ hasText: 'main.motor' })).toHaveCount(0)
      await panel.getByLabel('Collapse Table 1').click()
      await expect(panel.getByRole('row').filter({ hasText: 'main.motor' })).toHaveCount(1)

      await panel.getByLabel('Hide monitoring panel').click()
      await expect(panel).toHaveCount(0)
      await page.getByText('Monitoring', { exact: true }).first().click()
      await expect(panel).toBeVisible()
      await expect(page.getByLabel('Monitoring canvas')).toHaveCount(0)

      await panel.getByLabel('Side panel view').click()
      await expect(panel).toHaveCount(0)
      await expect(page.getByLabel('Monitoring canvas')).toBeVisible()
      await expect(rowOf(page, 'main.motor')).toHaveCount(1)
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
