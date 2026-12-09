import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type ElectronApplication, expect, type Locator, type Page, test } from '@playwright/test'

import { waitForText } from './helpers/app-console'
import { EK1818_STATION, launch, PROJECT_NAME, quitApp, writeEthercatProject } from './helpers/ethercat-project'

const FIXTURES = join(__dirname, '..', 'src', 'backend', 'shared', 'profinet', '__tests__', 'fixtures')

/** A synthetic modular device: 3 device access points, 7 modules. */
const MODULAR = readFileSync(join(FIXTURES, 'modular-head.gsdml.xml'), 'utf-8')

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

/** The catalog row of the file named @p filename. */
function catalogRow(page: Page, filename: string): Locator {
  return page.locator(`[data-testid="gsdml-catalog-row"][data-filename="${filename}"]`)
}

/** Gives the main window a fixed size, so the screenshots are the same on every display. */
async function sizeWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.setSize(1500, 950)
  })
}

/** Opens the project and its PROFINET device catalog. */
async function openCatalog(page: Page): Promise<void> {
  await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
  await page.getByText('PROFINET Device Catalog', { exact: true }).first().click({ timeout: 60000 })
  await expect(page.getByTestId('gsdml-catalog')).toBeVisible({ timeout: 30000 })
}

/** File names of the rows of the stored index, sorted; empty when there is no index. */
function storedFilenames(gsdmlDir: string): string[] {
  const index = join(gsdmlDir, 'repository.json')
  if (!existsSync(index)) return []
  const parsed: { items: Array<{ filename: string }> } = JSON.parse(readFileSync(index, 'utf-8'))
  return parsed.items.map((item) => item.filename).sort()
}

test('GSDML files are imported, rejected when malformed, flagged when unsupported and kept across a restart', async () => {
  test.setTimeout(180000)
  const root = join(realpathSync(tmpdir()), `openplc-e2e-gsdml-catalog-${test.info().repeatEachIndex}`)
  const { userData } = writeEthercatProject(root, '', EK1818_STATION)
  const uploads = join(root, 'uploads')
  mkdirSync(uploads, { recursive: true })
  for (const [name, text] of Object.entries(GSDML_FILES)) writeFileSync(join(uploads, name), text)
  const gsdmlDir = join(userData, 'profinet', 'gsdml')

  const first = await launch(userData)
  try {
    const { page } = first
    await sizeWindow(first.app)
    await openCatalog(page)
    await expect(page.getByTestId('gsdml-catalog-empty')).toBeVisible({ timeout: 30000 })
    const input = page.getByTestId('gsdml-import-input')

    await test.step('TC01: a valid file is imported with its access points, modules and submodules', async () => {
      await input.setInputFiles(join(uploads, VALID))
      await expect(page.getByTestId('gsdml-import-summary')).toContainText(
        '7 module(s) recognised, 0 unsupported item(s) logged',
        { timeout: 30000 },
      )
      await expect(catalogRow(page, VALID)).toContainText('3 access point(s), 7 module(s)')
      await page.getByRole('button', { name: `Expand ${VALID}` }).click()
      await expect(page.getByTestId('gsdml-dap-row')).toHaveCount(3, { timeout: 30000 })
      await expect(page.getByTestId('gsdml-module-row')).toHaveCount(7)
      await expect(page.getByTestId('gsdml-submodule-row').first()).toBeVisible()
      await page.screenshot({ path: test.info().outputPath('1-imported.png') })
      await page.getByRole('button', { name: `Collapse ${VALID}` }).click()
      expect(storedFilenames(gsdmlDir)).toEqual([VALID])
    })

    await test.step('TC02: a malformed file is rejected with its reason and nothing is added', async () => {
      await input.setInputFiles(join(uploads, 'broken.xml'))
      await expect(page.getByTestId('gsdml-import-errors')).toContainText('GSDML XML is malformed', { timeout: 30000 })
      await expect(page.getByTestId('gsdml-catalog-row')).toHaveCount(1)
      await page.screenshot({ path: test.info().outputPath('2-rejected.png') })
      expect(storedFilenames(gsdmlDir)).toEqual([VALID])
    })

    await test.step('TC03: a PROFIsafe module is imported disabled, named in the warning and logged', async () => {
      await input.setInputFiles(join(uploads, SAFETY))
      await expect(page.getByTestId('gsdml-import-warning')).toContainText('(PROFIsafe)', { timeout: 30000 })
      await expect(catalogRow(page, SAFETY)).toContainText('1 not supported')
      await page.getByRole('button', { name: `Expand ${SAFETY}` }).click()
      const disabled = page.locator('[data-testid="gsdml-module-row"][aria-disabled="true"]')
      await expect(disabled).toHaveCount(1, { timeout: 30000 })
      await expect(disabled).toContainText('PROFIsafe: not supported')
      await expect(page.getByTestId('gsdml-notices')).toContainText('uses PROFIsafe, which is not supported')
      await page.screenshot({ path: test.info().outputPath('3-unsupported.png') })
      await waitForText(page, /module\(s\) use a profile that is not supported and cannot be used/, { timeout: 30000 })
      expect(storedFilenames(gsdmlDir)).toEqual([VALID, SAFETY].sort())
      expect(readdirSync(gsdmlDir).filter((name) => name.endsWith('.xml'))).toHaveLength(2)
    })
  } finally {
    await quitApp(first.app, first.page)
  }

  const second = await launch(userData)
  try {
    await test.step('FR23: the imported files are in the catalog after a restart', async () => {
      await sizeWindow(second.app)
      await openCatalog(second.page)
      await expect(second.page.getByTestId('gsdml-catalog-row')).toHaveCount(2, { timeout: 30000 })
      await expect(catalogRow(second.page, VALID)).toBeVisible()
      await expect(catalogRow(second.page, SAFETY)).toContainText('1 not supported')
      await second.page.screenshot({ path: test.info().outputPath('4-after-restart.png') })
    })
  } finally {
    await quitApp(second.app, second.page)
  }
})
