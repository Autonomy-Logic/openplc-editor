/**
 * Runtime Status of a connected OpenPLC Runtime v4 that runs an EtherCAT bus: EtherCAT Bus
 * Statistics shows the state the runtime reports for each master, and EtherCAT Slaves lists each
 * slave the runtime reports with its state. The spec reads the runtime's own status reply and
 * expects the page to show the same.
 *
 * Needs a production build plus the preload copy (see "Electron e2e" in CLAUDE.md) and a runtime:
 * E2E_RUNTIME_HOST, E2E_RUNTIME_USER and E2E_RUNTIME_PASS. Skipped without them.
 */
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { waitForApp, waitForText } from './helpers/app-console'
import {
  buildFromMenu,
  connectRuntime,
  EK1818_STATION,
  launch,
  PROJECT_NAME,
  quitApp,
  runtimeApi,
  writeEthercatProject,
} from './helpers/ethercat-project'

const HOST = process.env.E2E_RUNTIME_HOST ?? ''
const USER = process.env.E2E_RUNTIME_USER ?? ''
const PASS = process.env.E2E_RUNTIME_PASS ?? ''

interface BusSnapshot {
  masters: Array<{ name: string; state: string }>
  slaves: Array<{ master: string; position: string; name: string; state: string }>
}

interface ReportedMaster {
  name?: string
  state?: string
  slaves?: Array<{ position: number; name: string; state: string }>
}

/** The masters and slaves of the runtime's EtherCAT status reply, as the page words them. */
async function reportedByRuntime(token: string): Promise<BusSnapshot> {
  const reply = await runtimeApi(HOST, 'POST', '/api/plugin-command', { plugin: 'ethercat', command: 'status' }, token)
  const masters: ReportedMaster[] = Array.isArray(reply.masters) ? reply.masters : []
  const named = masters.map((master) => ({ ...master, name: master.name || 'default' }))
  return {
    masters: named.map((master) => ({ name: master.name, state: master.state ?? '' })),
    slaves: named.flatMap((master) =>
      (master.slaves ?? []).map((slave) => ({
        master: master.name,
        position: String(slave.position),
        name: slave.name,
        state: slave.state,
      })),
    ),
  }
}

/** The body rows of a statistics table, one array of cell texts per row; none while the table is absent. */
async function tableRows(page: Page, section: string): Promise<string[][]> {
  const rows = await page.locator(`#${section} tbody tr`).all()
  return Promise.all(rows.map((row) => row.locator('td').allInnerTexts()))
}

async function shownOnPage(page: Page): Promise<BusSnapshot> {
  const masters = await tableRows(page, 'ethercat-stats-section')
  const slaves = await tableRows(page, 'ethercat-slaves-section')
  return {
    masters: masters.map(([name, state]) => ({ name, state })),
    slaves: slaves.map(([master, position, name, state]) => ({ master, position, name, state })),
  }
}

test('Runtime Status shows the EtherCAT master and slave states the runtime reports', async () => {
  test.skip(HOST === '' || USER === '' || PASS === '', 'set E2E_RUNTIME_HOST, E2E_RUNTIME_USER and E2E_RUNTIME_PASS')
  test.setTimeout(300000)
  const { userData } = writeEthercatProject(
    join(realpathSync(tmpdir()), 'openplc-e2e-ethercat-bus-state'),
    HOST,
    EK1818_STATION,
  )
  const login = await runtimeApi(HOST, 'POST', '/api/login', { username: USER, password: PASS })
  const token = String(login.access_token ?? '')
  const { app, page } = await launch(userData)
  try {
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
    await connectRuntime(page, USER, PASS)
    await buildFromMenu(page, 'Build and upload')
    await waitForText(page, /Upload complete\./, { timeout: 240000 })

    await page.getByText('Runtime Status', { exact: true }).first().click({ timeout: 30000 })
    let lastRead = ''
    // Runtime Status shows the runtime's log, so only the app's own crash page counts as a failure here.
    await waitForApp(
      page,
      async () => {
        const shown = await shownOnPage(page)
        const reported = await reportedByRuntime(token)
        lastRead = JSON.stringify({ shown, reported })
        return reported.masters.length > 0 && JSON.stringify(shown) === JSON.stringify(reported)
      },
      { timeout: 90000, intervals: [2000], failure: /Something went wrong/i },
    ).catch((error: unknown) => {
      throw new Error(`The page never showed what the runtime reports. Last read: ${lastRead}\n${String(error)}`)
    })

    const shown = await shownOnPage(page)
    for (const master of shown.masters) expect(master.state, lastRead).toMatch(/^[A-Z]+$/)
    for (const slave of shown.slaves) expect(slave.state, lastRead).toMatch(/^[A-Z]/)
  } finally {
    await quitApp(app, page)
  }
})
