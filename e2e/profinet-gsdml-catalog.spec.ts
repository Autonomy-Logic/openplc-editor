import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type ElectronApplication, expect, type Locator, type Page, test } from '@playwright/test'

import { waitForText } from './helpers/app-console'
import { saveProject } from './helpers/electron-editor'
import { EK1818_STATION, launch, PROJECT_NAME, quitApp, writeEthercatProject } from './helpers/ethercat-project'

const FIXTURES = join(__dirname, '..', 'src', 'backend', 'shared', 'profinet', '__tests__', 'fixtures')

/** A synthetic modular device: 3 device access points, 7 modules. */
const MODULAR = readFileSync(join(FIXTURES, 'modular-head.gsdml.xml'), 'utf-8')

const BUS = 'pn_bus'
const VALID = 'GSDML-V2.45-Example-IO-20240101.xml'
const SAFETY = 'GSDML-V2.45-Example-Safety-20240101.xml'

/** GSDML files the test imports, by name. */
const GSDML_FILES: Record<string, string> = {
  [VALID]: MODULAR,
  'broken.xml': readFileSync(join(FIXTURES, 'structural', 'malformed-unclosed.gsdml.xml'), 'utf-8'),
  [SAFETY]: MODULAR.replace('DeviceID="0x00B1"', 'DeviceID="0x00B5"').replace(
    '<VirtualSubmoduleItem ID="DI 8" ',
    '<VirtualSubmoduleItem ID="DI 8" PROFIsafeSupported="true" ',
  ),
}

/** The repository row of the file named @p filename. */
function repositoryRow(page: Page, filename: string): Locator {
  return page.locator(`[data-testid="gsdml-repository-row"][data-filename="${filename}"]`)
}

/** Gives the main window a fixed size, so the screenshots are the same on every display. */
async function sizeWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.setSize(1500, 950)
  })
}

/** File names of the rows of the stored index, sorted; empty when there is no index. */
function storedFilenames(gsdmlDir: string): string[] {
  const index = join(gsdmlDir, 'repository.json')
  if (!existsSync(index)) return []
  const parsed: { items: Array<{ filename: string }> } = JSON.parse(readFileSync(index, 'utf-8'))
  return parsed.items.map((item) => item.filename).sort()
}

test('an Opennet bus imports GSDML files, takes a device from the repository and keeps both across a restart', async () => {
  test.setTimeout(180000)
  const root = join(realpathSync(tmpdir()), `openplc-e2e-profinet-bus-${test.info().repeatEachIndex}`)
  const { project, userData } = writeEthercatProject(root, '', EK1818_STATION)
  const uploads = join(root, 'uploads')
  mkdirSync(uploads, { recursive: true })
  for (const [name, text] of Object.entries(GSDML_FILES)) writeFileSync(join(uploads, name), text)
  const gsdmlDir = join(userData, 'profinet', 'gsdml')
  // Tab and row colours change over a short transition; a screenshot waits for it to end.
  const shot = async (page: Page, name: string) => {
    await page.waitForTimeout(400)
    await page.screenshot({ path: test.info().outputPath(name) })
  }

  const first = await launch(userData)
  try {
    const { page } = first
    await sizeWindow(first.app)
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })

    await test.step('an Opennet bus is created from the + menu and opens with its Bus and Repository tabs', async () => {
      await page.locator('#create-plc-element-trigger').click({ timeout: 60000 })
      await page.getByText('Remote Device', { exact: true }).click({ timeout: 15000 })
      await page.locator('#remote-device-name').fill(BUS)
      await page.getByLabel('remote-device-protocol').click()
      await page.getByRole('option', { name: 'Opennet - Profinet compatible' }).click({ timeout: 15000 })
      await shot(page, '1-create-bus.png')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(page.getByRole('heading', { name: `Opennet Bus: ${BUS}` })).toBeVisible({ timeout: 30000 })
      await expect(page.getByText('No devices configured. Click + to add a device from the repository.')).toBeVisible()
      await page
        .getByText('Remote device created successfully')
        .waitFor({ state: 'hidden', timeout: 15000 })
        .catch(() => undefined)
      await shot(page, '2-bus-tab-empty.png')
    })

    await page.getByTestId('profinet-tab-repository').click()
    await expect(page.getByTestId('gsdml-repository-empty')).toBeVisible({ timeout: 30000 })
    const input = page.getByTestId('gsdml-import-input')

    await test.step('TC01: a valid file is imported and lists its devices', async () => {
      await input.setInputFiles(join(uploads, VALID))
      await expect(page.getByTestId('gsdml-import-summary')).toContainText(
        '7 module(s) recognised, 0 unsupported item(s) logged',
        { timeout: 30000 },
      )
      await page.getByRole('button', { name: `Expand ${VALID}` }).click()
      await expect(page.getByTestId('gsdml-repository-device')).toHaveCount(3, { timeout: 30000 })
      await shot(page, '3-repository-imported.png')
      await page.getByRole('button', { name: `Collapse ${VALID}` }).click()
      expect(storedFilenames(gsdmlDir)).toEqual([VALID])
    })

    await test.step('TC02: a malformed file is rejected with its reason and nothing is added', async () => {
      await input.setInputFiles(join(uploads, 'broken.xml'))
      await expect(page.getByTestId('gsdml-import-errors')).toContainText('GSDML XML is malformed', { timeout: 30000 })
      await expect(page.getByTestId('gsdml-repository-row')).toHaveCount(1)
      await shot(page, '4-repository-rejected.png')
      expect(storedFilenames(gsdmlDir)).toEqual([VALID])
    })

    await test.step('TC03: a PROFIsafe module is imported, named in the warning and logged', async () => {
      await input.setInputFiles(join(uploads, SAFETY))
      await expect(page.getByTestId('gsdml-import-warning')).toContainText('(PROFIsafe)', { timeout: 30000 })
      await expect(page.getByTestId('gsdml-repository-row')).toHaveCount(2, { timeout: 30000 })
      await page.getByRole('button', { name: `Expand ${SAFETY}` }).click()
      await expect(page.getByTestId('gsdml-repository-unsupported')).toContainText('PROFIsafe is not supported')
      await shot(page, '5-repository-unsupported.png')
      await waitForText(page, /module\(s\) use a profile that is not supported and cannot be used/, { timeout: 30000 })
      expect(storedFilenames(gsdmlDir)).toEqual([VALID, SAFETY].sort())
    })

    await test.step('a device of the repository is added to the bus and to the project tree', async () => {
      await page.getByTestId('profinet-tab-bus').click()
      await page.getByRole('button', { name: 'Add Device' }).click({ timeout: 30000 })
      const modal = page.getByRole('dialog')
      await modal.getByPlaceholder('Search devices by name, order number, or vendor...').fill('Head module B')
      await expect(modal.getByTestId('profinet-browser-device')).toHaveCount(2, { timeout: 30000 })
      await modal.getByTestId('profinet-browser-device').first().click()
      await shot(page, '6-add-device.png')
      await modal.getByRole('button', { name: 'Add Device', exact: true }).click()
      await expect(modal).toHaveCount(0, { timeout: 30000 })
      await expect(page.getByTestId('profinet-configured-device')).toContainText('Head_module_B')
      await expect(page.getByText('Head_module_B', { exact: true }).first()).toBeVisible()
      await shot(page, '7-bus-tab-device.png')
    })

    await test.step('the device opens from the project tree with its info and its modules', async () => {
      await page
        .locator('li', { hasText: /^Head_module_B$/ })
        .first()
        .click({ timeout: 30000 })
      await expect(page.getByTestId('profinet-device-info')).toContainText(VALID, { timeout: 30000 })
      await shot(page, '8-device-info.png')
      await page.getByTestId('profinet-device-tab-modules').click()
      await expect(page.getByTestId('profinet-module-row').first()).toBeVisible({ timeout: 30000 })
      await shot(page, '9-device-modules.png')
    })

    await saveProject(first.app)
    const busFile = join(project, 'devices', 'remote', `${BUS}.json`)
    await expect.poll(() => existsSync(busFile), { timeout: 30000 }).toBe(true)
    const saved: { profinetConfig: { devices: Array<{ name: string; vendorId: string }> } } = JSON.parse(
      readFileSync(busFile, 'utf-8'),
    )
    expect(saved.profinetConfig.devices).toMatchObject([{ name: 'Head_module_B', vendorId: '0xf0a' }])
  } finally {
    await quitApp(first.app, first.page)
  }

  const second = await launch(userData)
  try {
    const { page } = second
    await sizeWindow(second.app)
    await test.step('FR23: the bus, its device and the repository are there after a restart', async () => {
      await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
      await page.getByText(BUS, { exact: true }).first().click({ timeout: 60000 })
      await expect(page.getByTestId('profinet-configured-device')).toContainText('Head_module_B', { timeout: 30000 })
      await page.getByTestId('profinet-tab-repository').click()
      await expect(page.getByTestId('gsdml-repository-row')).toHaveCount(2, { timeout: 30000 })
      await expect(repositoryRow(page, SAFETY)).toBeVisible()
      await shot(page, '10-after-restart.png')
    })
  } finally {
    await quitApp(second.app, second.page)
  }
})
