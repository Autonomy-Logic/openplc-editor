/**
 * The monitoring screen against a running PLC: Play builds the project to WebAssembly, runs it and connects
 * the debugger, so the screen reads real values and a force travels to the program and back.
 *
 * Running needs a production build plus the preload copy; see "Electron e2e" in CLAUDE.md.
 */
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { waitForApp } from './helpers/app-console'
import { launch, quitApp } from './helpers/ethercat-project'

const FIXTURE = join(
  __dirname,
  '..',
  'src',
  'backend',
  'shared',
  'simulator',
  '__tests__',
  'fixtures',
  'simulator-project',
)
const PROJECT_NAME = 'simulator-fixture'

function writeProject(slug: string): string {
  const root = join(realpathSync(tmpdir()), slug)
  const project = join(root, 'project')
  const userData = join(root, 'userdata')
  rmSync(root, { recursive: true, force: true })
  cpSync(FIXTURE, project, { recursive: true })
  const history = join(userData, 'User', 'History')
  const runtime = join(userData, 'User', 'Runtime')
  mkdirSync(history, { recursive: true })
  mkdirSync(runtime, { recursive: true })
  mkdirSync(join(userData, 'arduino', 'data'), { recursive: true })
  writeFileSync(
    join(history, 'projects.json'),
    JSON.stringify([
      {
        name: PROJECT_NAME,
        path: project,
        projectFilePath: join(project, 'project.json'),
        createdAt: new Date().toISOString(),
        lastOpenedAt: new Date().toISOString(),
      },
    ]),
  )
  writeFileSync(join(history, 'libraries.json'), '[]')
  for (const control of ['arduino-core-control.json', 'arduino-library-control.json']) {
    writeFileSync(join(runtime, control), '[]')
  }
  return userData
}

const simulatorRunning = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    const bridge: unknown = Reflect.get(window, 'bridge')
    const isRunning: unknown =
      typeof bridge === 'object' && bridge !== null ? Reflect.get(bridge, 'simulatorIsRunning') : null
    return typeof isRunning === 'function' ? Boolean(await isRunning.call(bridge)) : false
  })

const rowOf = (page: Page, name: string) => page.getByRole('row').filter({ hasText: name })

const valueOf = async (page: Page, name: string): Promise<string> =>
  (await rowOf(page, name).locator('td').nth(1).innerText()).trim()

async function addTag(page: Page, name: string): Promise<void> {
  await page.getByLabel(`Tag ${name}`, { exact: true }).dblclick()
}

test('reads live values from a running PLC and forces one through it', async () => {
  test.setTimeout(240000)
  const userData = writeProject('openplc-e2e-monitoring-simulator')
  const { app, page } = await launch(userData)
  try {
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
    await page.getByRole('button', { name: 'Play' }).click({ timeout: 60000 })
    await waitForApp(page, () => simulatorRunning(page), { timeout: 120000, message: 'the simulator never started' })

    await page.getByText('Monitoring', { exact: true }).first().click({ timeout: 30000 })
    await expect(page.getByLabel('Monitoring canvas')).toBeVisible()
    await page.getByRole('button', { name: 'New table' }).click()

    await addTag(page, 'counter')
    await addTag(page, 'force_me')
    await addTag(page, 'mirror')

    // The program counts every scan: the screen must show it moving, not a frozen first read.
    await waitForApp(page, async () => Number(await valueOf(page, 'main.counter')) > 0, {
      timeout: 60000,
      message: 'the screen never showed a live value',
    })
    const first = Number(await valueOf(page, 'main.counter'))
    await waitForApp(page, async () => Number(await valueOf(page, 'main.counter')) > first, { timeout: 30000 })

    expect(await valueOf(page, 'main.force_me')).toBe('FALSE')
    expect(await valueOf(page, 'main.mirror')).toBe('FALSE')

    // `mirror := force_me` runs in the PLC, so mirror turning TRUE proves the force reached the program.
    await rowOf(page, 'main.force_me').hover()
    await page.getByLabel('Force force_me').click()
    await page.getByRole('menuitem', { name: 'Force TRUE' }).click()

    await waitForApp(page, async () => (await valueOf(page, 'main.mirror')) === 'TRUE', {
      timeout: 30000,
      message: 'the force never reached the program',
    })
    await expect(rowOf(page, 'main.mirror').locator('.text-green-600')).toHaveCount(1)

    // A second write proves the channel stays open, and the program follows it back down.
    await rowOf(page, 'main.force_me').hover()
    await page.getByLabel('Force force_me').click()
    await page.getByRole('menuitem', { name: 'Force FALSE' }).click()
    await waitForApp(page, async () => (await valueOf(page, 'main.mirror')) === 'FALSE', {
      timeout: 30000,
      message: 'the second force never reached the program',
    })

    // Releasing stops forcing; it does not restore a value nothing in the program writes.
    await rowOf(page, 'main.force_me').hover()
    await page.getByLabel('Force force_me').click()
    await page.getByRole('menuitem', { name: 'Release force' }).click()
    await expect(rowOf(page, 'main.force_me').getByLabel('Force force_me')).toHaveText('Force', { timeout: 30000 })

    await page.getByRole('button', { name: 'Play' }).click()
    await waitForApp(page, async () => !(await simulatorRunning(page)), { timeout: 30000 })
  } finally {
    await quitApp(app, page)
  }
})
