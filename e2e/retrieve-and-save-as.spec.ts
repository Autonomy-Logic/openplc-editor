/**
 * Retrieve a project from a PLC on the start screen, then keep it with Save As.
 *
 * The start screen offers Open > "Retrieve from PLC…", so no project has to be created or opened first. A retrieved
 * project has no location, and Save As accepts an empty folder or a folder holding an OpenPLC project, which it
 * replaces once the user agrees; a folder holding anything else is refused.
 *
 * Only the edges are stubbed in the main process: LAN discovery, the runtime login, the device download (it answers
 * with a fixture directory, as the real handler answers with the scratch directory it unpacked into) and the native
 * folder dialog. Everything between them is the real app.
 *
 * Running this suite needs a production build plus the preload at the path a NON-packaged app looks for it; see
 * "Electron e2e" in CLAUDE.md. No CI workflow runs Playwright today, so this is a local check.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ElectronApplication } from '@playwright/test'
import { expect, test } from '@playwright/test'

import { waitForText } from './helpers/app-console'
import { shutdown } from './helpers/electron-editor'
import { freshDirectory, launchEditor } from './helpers/editor-session'

/** Folders of one run, each under a new temporary directory. */
interface Folders {
  /** What the device "sent", already unpacked. */
  retrieved: string
  /** The project the user keeps on disk and wants to replace with the one from the PLC. */
  existing: string
  /** A folder with files that are not an OpenPLC project. */
  foreign: string
  /** A folder with nothing in it. */
  empty: string
}

/** What the app shows when the retrieve or a write fails; every wait below fails at once on it. */
const FLOW_FAILURE = /could not be opened|Could not save the project there|Folder could not be read|Retrieve stopped/i

const DEVICE_IP = '192.168.77.10'
const RETRIEVED_NAME = 'from-plc'
const RETRIEVED_MAIN = 'PROGRAM main\n  VAR\n    fromPlc : BOOL;\n  END_VAR\n\nfromPlc := TRUE;\n\nEND_PROGRAM\n'

function projectJson(name: string): string {
  return JSON.stringify({
    meta: { name, type: 'plc-project' },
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
      libraries: [],
      debugVariables: { global: [], pous: {} },
    },
  })
}

function writeProject(dir: string, name: string, pous: Record<string, string>): void {
  mkdirSync(join(dir, 'pous', 'programs'), { recursive: true })
  mkdirSync(join(dir, 'devices'), { recursive: true })
  writeFileSync(join(dir, 'project.json'), projectJson(name))
  writeFileSync(
    join(dir, 'devices', 'configuration.json'),
    JSON.stringify({ deviceBoard: 'OpenPLC Runtime v4', communicationPort: '', runtimeIpAddress: DEVICE_IP }),
  )
  writeFileSync(join(dir, 'devices', 'pin-mapping.json'), '{}')
  for (const [file, body] of Object.entries(pous)) writeFileSync(join(dir, 'pous', 'programs', file), body)
}

function writeFixtures(): Folders {
  const root = freshDirectory('retrieve-save-as')
  const folders: Folders = {
    retrieved: join(root, 'retrieved'),
    existing: join(root, 'existing'),
    foreign: join(root, 'foreign'),
    empty: join(root, 'empty'),
  }

  writeProject(folders.retrieved, RETRIEVED_NAME, { 'main.st': RETRIEVED_MAIN })
  writeProject(folders.existing, 'kept-on-disk', {
    'main.st': 'PROGRAM main\n  VAR\n    old : BOOL;\n  END_VAR\n\nold := TRUE;\n\nEND_PROGRAM\n',
    'OldOnly.st': 'PROGRAM OldOnly\n  VAR\n    x : BOOL;\n  END_VAR\n\nx := x;\n\nEND_PROGRAM\n',
  })
  writeFileSync(join(folders.existing, 'README.md'), 'notes the user keeps beside the project')

  mkdirSync(folders.foreign, { recursive: true })
  writeFileSync(join(folders.foreign, 'report.txt'), 'not a project')
  mkdirSync(folders.empty, { recursive: true })
  return folders
}

/** One device on the LAN that accepts any login and hands back the fixture project. */
async function stubDeviceEdges(app: ElectronApplication, retrievedPath: string): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, { ip, retrieved, name }) => {
      ipcMain.removeHandler('runtime:discover-devices')
      ipcMain.handle('runtime:discover-devices', () => ({
        success: true,
        devices: [{ ipAddress: ip, hostname: 'line-plc', projectName: name, projectTimestamp: '' }],
      }))
      ipcMain.removeHandler('runtime:login')
      ipcMain.handle('runtime:login', () => ({ success: true, accessToken: 'e2e-token' }))
      ipcMain.removeHandler('runtime:retrieve-project')
      ipcMain.handle('runtime:retrieve-project', () => ({
        success: true,
        projectPath: retrieved,
        projectName: name,
        libraries: [],
      }))
    },
    { ip: DEVICE_IP, retrieved: retrievedPath, name: RETRIEVED_NAME },
  )
}

/** The next native folder dialog answers with `folder`. */
const nextFolderDialogPicks = (app: ElectronApplication, folder: string) =>
  app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog
  }, folder)

/** Save As is a native menu accelerator, which Playwright's keyboard never reaches. */
const saveAs = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.webContents.send('project:save-as-accelerator')
  })

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const listing = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf-8' }).sort()

test.describe.configure({ mode: 'serial' })

test('retrieves from the start screen and saves over an existing OpenPLC project only after confirmation', async () => {
  test.setTimeout(180000)
  const { retrieved, existing, foreign, empty } = writeFixtures()
  const existingBefore = listing(existing)
  const { app, page } = await launchEditor('retrieve-save-as')
  await stubDeviceEdges(app, retrieved)

  try {
    // 1. Open > Retrieve from PLC…, with no project open.
    await page.getByRole('button', { name: /^open$/i }).click()
    await page.getByRole('menuitem', { name: /retrieve from plc/i }).click()
    await expect(page.getByText('Retrieve Project from PLC')).toBeVisible()

    // 2. Pick the device, sign in, retrieve.
    await page.getByRole('button', { name: new RegExp(RETRIEVED_NAME) }).click({ timeout: 30000 })
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByPlaceholder('Username').fill('admin')
    await page.getByPlaceholder('Password').fill('admin')
    await page.getByRole('button', { name: 'Sign in and retrieve' }).click()

    // The workspace opens on the retrieved project.
    await waitForText(page, new RegExp(`Retrieved "${RETRIEVED_NAME}"`), { timeout: 30000, failure: FLOW_FAILURE })
    await expect(page.getByRole('button', { name: /new project/i })).toHaveCount(0)

    // 3. A folder with other files is refused, and nothing is written there.
    await nextFolderDialogPicks(app, foreign)
    await saveAs(app)
    await waitForText(page, /Folder is not empty/, { timeout: 15000, failure: FLOW_FAILURE })
    expect(listing(foreign)).toEqual(['report.txt'])

    // 4. A folder with an OpenPLC project asks first; declining leaves it untouched.
    await nextFolderDialogPicks(app, existing)
    await saveAs(app)
    await expect(page.getByText('Replace the existing project?')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('confirm-overwrite-project-path')).toHaveText(existing)
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('Replace the existing project?')).toHaveCount(0)
    expect(listing(existing)).toEqual(existingBefore)
    expect(JSON.parse(readFileSync(join(existing, 'project.json'), 'utf-8')).meta.name).toBe('kept-on-disk')

    // 5. Agreeing replaces the project: its files are the retrieved ones, the old-only POU is gone, other files stay.
    await saveAs(app)
    await page.getByRole('button', { name: 'Replace project' }).click({ timeout: 15000 })
    await waitForText(page, new RegExp(`Saved to ${escapeRegExp(existing)}\\.`), {
      timeout: 15000,
      failure: FLOW_FAILURE,
    })

    expect(JSON.parse(readFileSync(join(existing, 'project.json'), 'utf-8')).meta.name).toBe(RETRIEVED_NAME)
    expect(readFileSync(join(existing, 'pous', 'programs', 'main.st'), 'utf-8')).toContain('fromPlc')
    expect(existsSync(join(existing, 'pous', 'programs', 'OldOnly.st'))).toBe(false)
    expect(readFileSync(join(existing, 'README.md'), 'utf-8')).toBe('notes the user keeps beside the project')

    // 6. The project now has a location, so a further Save As into an empty folder writes without asking.
    await nextFolderDialogPicks(app, empty)
    await saveAs(app)
    await waitForText(page, new RegExp(`Saved to ${escapeRegExp(empty)}\\.`), { timeout: 15000, failure: FLOW_FAILURE })
    expect(JSON.parse(readFileSync(join(empty, 'project.json'), 'utf-8')).meta.name).toBe(RETRIEVED_NAME)
    await expect(page.getByText('Replace the existing project?')).toHaveCount(0)
  } finally {
    await shutdown(app)
  }
})
