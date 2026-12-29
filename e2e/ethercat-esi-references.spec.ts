/**
 * ESI file references of a modular station (UR20 coupler with three modules). The fixture's bus
 * names ESI files that are not in the repository, as a project does after its files were removed.
 *
 *   1. Importing the files links the coupler and its modules to them; a file in use is removed only
 *      after a confirmation; importing it again links the coupler again, and the link is saved.
 *   2. Save As copies the repository, so the copy opens with its ESI files.
 *
 * Needs a production build plus the preload copy; see "Electron e2e" in CLAUDE.md.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type ElectronApplication, expect, type Page, test } from '@playwright/test'

import { waitForApp } from './helpers/app-console'
import { saveProject, writeProfile } from './helpers/electron-editor'
import { launch, PROJECT_NAME, quitApp, UR20_STATION, writeEthercatProject } from './helpers/ethercat-project'

const ESI_FIXTURES = join(__dirname, '..', 'src', 'backend', 'shared', 'ethercat', '__tests__', 'fixtures', 'esi-real')
const COUPLER_ESI = 'weidmueller-ur20-fbc.xml'
const MODULES_ESI = 'weidmueller-ur20-io.xml'
const MISSING_FILE =
  'The ESI file of this device is not in the repository (vendor 0x00000230, product code 0x4F911C30, ' +
  'revision 0x00000001). Import it in the Repository tab of the EtherCAT bus.'

interface StoredRefs {
  device: string
  modules: string[]
}

/** The ESI file ids the saved bus names: the coupler's and one per module. */
function storedRefs(project: string): StoredRefs | undefined {
  try {
    const bus: {
      ethercatConfig: {
        devices: Array<{
          esiDeviceRef: { repositoryItemId: string }
          modules: Array<{ esiModuleRef: { repositoryItemId: string } }>
        }>
      }
    } = JSON.parse(readFileSync(join(project, 'devices', 'remote', 'bus_a.json'), 'utf-8'))
    const coupler = bus.ethercatConfig.devices[0]
    return {
      device: coupler.esiDeviceRef.repositoryItemId,
      modules: coupler.modules.map((m) => m.esiModuleRef.repositoryItemId),
    }
  } catch {
    return undefined
  }
}

/** File name to id of the repository index on disk. */
function repositoryIds(project: string): Record<string, string> {
  try {
    const index: { items: Array<{ id: string; filename: string }> } = JSON.parse(
      readFileSync(join(project, 'devices', 'esi', 'repository.json'), 'utf-8'),
    )
    return Object.fromEntries(index.items.map((item) => [item.filename, item.id]))
  } catch {
    return {}
  }
}

const esiFolder = (project: string): string[] =>
  existsSync(join(project, 'devices', 'esi')) ? readdirSync(join(project, 'devices', 'esi')).sort() : []

/** Opens an explorer leaf; an unsaved leaf reads "* name". */
async function openLeaf(page: Page, name: string): Promise<void> {
  await page
    .getByText(new RegExp(`^(\\* )?${name}$`))
    .first()
    .click({ timeout: 30000 })
}

async function openProject(page: Page): Promise<void> {
  await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
}

/** Imports `files` in the bus's Repository tab and waits for their rows. */
async function importEsi(page: Page, files: string[]): Promise<void> {
  await openLeaf(page, 'bus_a')
  await page.getByRole('tab', { name: 'Repository' }).click({ timeout: 30000 })
  const chooser = page.waitForEvent('filechooser')
  await page.getByLabel('Upload ESI XML files. Click or drag and drop.').click()
  await (await chooser).setFiles(files.map((file) => join(ESI_FIXTURES, file)))
  for (const file of files) {
    await expect(page.getByRole('row').filter({ hasText: file }).first()).toBeVisible({ timeout: 60000 })
  }
}

/** Opens the coupler's Modules tab and waits until it can add a module, which needs the coupler's ESI. */
async function expectModulesTabLoaded(page: Page): Promise<void> {
  await openLeaf(page, 'UR20_Coupler')
  await page.getByRole('tab', { name: 'Modules', exact: true }).click({ timeout: 30000 })
  const addModule = page.locator('#add-ethercat-module-button:visible')
  await waitForApp(page, () => addModule.isEnabled(), {
    timeout: 30000,
    message: 'the Modules tab never loaded the coupler ESI',
  })
}

async function saveAndWait(app: ElectronApplication, page: Page, condition: () => boolean): Promise<void> {
  await saveProject(app)
  await waitForApp(page, () => Promise.resolve(condition()), { timeout: 30000, message: 'the save never reached disk' })
}

test('imported ESI files are linked to the devices that need them, and a file in use is removed only on confirmation', async () => {
  test.setTimeout(180000)
  const { project, userData } = writeEthercatProject(
    join(realpathSync(tmpdir()), 'openplc-e2e-esi-relink'),
    '',
    UR20_STATION,
  )
  let { app, page } = await launch(userData)
  try {
    await openProject(page)
    await openLeaf(page, 'UR20_Coupler')
    await page.getByRole('tab', { name: 'Modules', exact: true }).click({ timeout: 30000 })
    await expect(page.getByText(MISSING_FILE).first()).toBeVisible({ timeout: 30000 })

    // The coupler's tab stays open: it follows the import without being opened again.
    await importEsi(page, [COUPLER_ESI, MODULES_ESI])
    await expectModulesTabLoaded(page)

    await openLeaf(page, 'bus_a')
    await page.getByRole('tab', { name: 'Repository' }).click({ timeout: 30000 })
    const couplerRow = page.getByRole('row').filter({ hasText: COUPLER_ESI })
    await couplerRow.first().getByRole('button', { name: 'Remove', exact: true }).click({ timeout: 15000 })
    const confirm = page.getByTestId('esi-remove-confirm')
    await expect(confirm).toContainText('UR20_Coupler', { timeout: 15000 })
    // Nothing is removed while the question is open.
    expect(repositoryIds(project)).toHaveProperty([COUPLER_ESI])
    await page.getByTestId('esi-remove-confirm-accept').click()
    await expect.poll(() => COUPLER_ESI in repositoryIds(project), { timeout: 15000 }).toBe(false)
    await expect(confirm).toHaveCount(0)
    await expect(couplerRow).toHaveCount(0)

    await importEsi(page, [COUPLER_ESI])
    await expectModulesTabLoaded(page)
    await saveAndWait(app, page, () => storedRefs(project)?.device === repositoryIds(project)[COUPLER_ESI])
    const ids = repositoryIds(project)
    expect(storedRefs(project)).toEqual({ device: ids[COUPLER_ESI], modules: Array(3).fill(ids[MODULES_ESI]) })
    await quitApp(app, page)
    ;({ app, page } = await launch(userData))
    await openProject(page)
    await expectModulesTabLoaded(page)
  } finally {
    await quitApp(app, page)
  }
})

test('Save As copies the ESI repository, and the copy opens with its files', async () => {
  test.setTimeout(180000)
  const root = join(realpathSync(tmpdir()), 'openplc-e2e-esi-save-as')
  const { project, userData } = writeEthercatProject(root, '', UR20_STATION)
  const copy = join(root, 'copy')
  mkdirSync(copy)
  let { app, page } = await launch(userData)
  try {
    await openProject(page)
    await importEsi(page, [COUPLER_ESI, MODULES_ESI])
    await saveAndWait(app, page, () => storedRefs(project)?.device === repositoryIds(project)[COUPLER_ESI])

    // The folder picker is a native dialog: answer it with the empty folder, then ask for Save As.
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [folder] })
    }, copy)
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
      win?.webContents.send('project:save-as-accelerator')
    })
    // The index is the last file the copy writes.
    await waitForApp(page, () => Promise.resolve(esiFolder(copy).includes('repository.json')), {
      timeout: 30000,
      message: 'Save As never copied the ESI repository to the new folder',
    })

    expect(esiFolder(copy)).toEqual(esiFolder(project))
    expect(esiFolder(copy)).toHaveLength(3)
    expect(repositoryIds(copy)).toEqual(repositoryIds(project))
    expect(storedRefs(copy)).toEqual(storedRefs(project))
    await quitApp(app, page)

    rmSync(join(userData, 'User', 'History', 'projects.json'))
    writeProfile(userData, PROJECT_NAME, copy)
    ;({ app, page } = await launch(userData))
    await openProject(page)
    await expectModulesTabLoaded(page)
  } finally {
    await quitApp(app, page)
  }
})
