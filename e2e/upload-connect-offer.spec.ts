/**
 * Build and upload while not connected to an OpenPLC Runtime v4: the upload opens the runtime login, and a cancelled
 * login uploads nothing. The runtime is faked on port 8443 of `PROVISIONING_HOST`; set `E2E_PROVISIONING_HOST` to a
 * loopback name whose port 8443 is free. Needs a production build; see "Electron e2e" in CLAUDE.md.
 */
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { launch, shutdown, writeProfile } from './helpers/electron-editor'
import {
  type FakeHttpsEndpoint,
  portAnswers,
  PROVISIONING_HOST,
  provisioningAddress,
  startFakeRuntime,
} from './helpers/fake-provisioning-device'

const ROOT = join(realpathSync(tmpdir()), 'openplc-e2e-upload-connect-offer')
const PROJECT = join(ROOT, 'project')
const USER_DATA = join(ROOT, 'userdata')
const PROJECT_NAME = 'upload-offer'

/** A one-program ST project for a Runtime v4 at `host`, listed in a fresh profile. */
function writeFixture(host: string): void {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(join(PROJECT, 'pous', 'programs'), { recursive: true })
  mkdirSync(join(PROJECT, 'pous', 'function-blocks'), { recursive: true })
  mkdirSync(join(PROJECT, 'devices', 'servers'), { recursive: true })
  mkdirSync(join(PROJECT, 'devices', 'remote'), { recursive: true })
  writeFileSync(
    join(PROJECT, 'project.json'),
    JSON.stringify({
      meta: { name: PROJECT_NAME, type: 'plc-project' },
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
    }),
  )
  writeFileSync(
    join(PROJECT, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: 'OpenPLC Runtime v4',
      communicationPort: '',
      runtimeIpAddress: host,
      selectedPlatformOptions: {},
    }),
  )
  writeFileSync(join(PROJECT, 'devices', 'pin-mapping.json'), '{}')
  writeFileSync(
    join(PROJECT, 'pous', 'programs', 'main.st'),
    'PROGRAM main\n  VAR\n    Count : INT;\n  END_VAR\n\nCount := Count + 1;\n\nEND_PROGRAM\n',
  )
  writeProfile(USER_DATA, PROJECT_NAME, PROJECT)
}

/** The loopback address of the fake runtime, or null when the host name does not resolve or its port is taken. */
async function freeRuntimeAddress(): Promise<string | null> {
  const address = await provisioningAddress().catch(() => null)
  if (address === null || (await portAnswers(address, 8443))) return null
  return address
}

const loginDialog = (page: Page) => page.getByRole('dialog').filter({ hasText: 'Login to OpenPLC Runtime' })

test('Build and upload while not connected opens the runtime login, and a cancelled login uploads nothing', async () => {
  test.setTimeout(180000)
  const address = await freeRuntimeAddress()
  test.skip(address === null, `${PROVISIONING_HOST} must resolve to a loopback address with port 8443 free`)
  if (address === null) return

  let runtime: FakeHttpsEndpoint | null = null
  writeFixture(PROVISIONING_HOST)
  const { app, page } = await launch(USER_DATA)
  try {
    runtime = await startFakeRuntime(address, true)
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
    await page.getByRole('button', { name: 'Build options' }).click({ timeout: 30000 })
    await page.getByText('Build and upload', { exact: true }).click()

    await expect(loginDialog(page)).toBeVisible({ timeout: 60000 })
    expect(runtime.paths).toContain('/api/get-users-info')
    await loginDialog(page).getByRole('button', { name: 'Cancel' }).click()

    await page.getByRole('button', { name: 'Console' }).click()
    await expect.poll(() => page.locator('body').innerText(), { timeout: 30000 }).toContain('Upload cancelled.')
    await expect(loginDialog(page)).toHaveCount(0)
    expect(runtime.paths.filter((path) => path !== '/api/get-users-info')).toEqual([])
  } finally {
    await shutdown(app)
    await runtime?.close()
  }
})
