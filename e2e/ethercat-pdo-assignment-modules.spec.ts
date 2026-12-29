/**
 * A modular station (UR20 coupler, modules in slots 1, 2 and 4) with PdoAssign turned on in
 * Process Data > Expert: the build's 0x1C12 / 0x1C13 writes list the coupler's and the modules'
 * PDOs in the order of rx_pdos / tx_pdos.
 *
 * Needs a production build plus the preload copy; see "Electron e2e" in CLAUDE.md.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { waitForApp } from './helpers/app-console'
import {
  buildFromMenu,
  findFile,
  launch,
  PROJECT_NAME,
  quitApp,
  UR20_STATION,
  writeEthercatProject,
} from './helpers/ethercat-project'

type Sdo = { index: string; subindex: number; value: number; complete_access?: boolean; value_bytes?: string }
type Slave = { rx_pdos: Array<{ index: string }>; tx_pdos: Array<{ index: string }>; sdo_configurations: Sdo[] }

/** PDO indices of a Complete Access assignment payload: a 16-bit count, then 16-bit little-endian items. */
function assignedIndices(payload: string | undefined): string[] {
  const hex = (payload ?? '').replace(/^0x/i, '')
  const out: string[] = []
  for (let at = 4; at + 4 <= hex.length; at += 4) {
    out.push(`0x${(hex.slice(at + 2, at + 4) + hex.slice(at, at + 2)).toUpperCase()}`)
  }
  return out
}

function readSlave(build: string): Slave | undefined {
  const path = findFile(build, 'ethercat.json')
  if (path === undefined) return undefined
  try {
    const parsed: Array<{ config: { slaves: Slave[] } }> = JSON.parse(readFileSync(path, 'utf-8'))
    return parsed[0]?.config.slaves[0]
  } catch {
    return undefined
  }
}

test('PdoAssign on a modular station assigns the coupler and module PDOs in bus order', async () => {
  test.setTimeout(180000)
  const { project, userData } = writeEthercatProject(
    join(realpathSync(tmpdir()), 'openplc-e2e-ethercat-pdo-assign'),
    '',
    UR20_STATION,
  )
  const { app, page } = await launch(userData)
  try {
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })
    await page.getByText('UR20_Coupler', { exact: true }).first().click({ timeout: 30000 })
    await page.getByRole('tab', { name: 'Process Data', exact: true }).click({ timeout: 30000 })
    await page.getByRole('button', { name: 'Expert', exact: true }).click({ timeout: 15000 })
    await page.getByRole('checkbox', { name: 'PdoAssign', exact: true }).check({ timeout: 15000 })

    await buildFromMenu(page, 'Build only')
    const build = join(project, 'build')
    await waitForApp(page, () => Promise.resolve(readSlave(build) !== undefined), {
      timeout: 120000,
      message: 'the build never wrote ethercat.json',
    })

    const slave = readSlave(build)
    const rx = slave?.rx_pdos.map((p) => p.index) ?? []
    const tx = slave?.tx_pdos.map((p) => p.index) ?? []
    expect(rx).toEqual(['0x16FF', '0x1601'])
    expect(tx).toEqual(['0x1AFF', '0x1A00', '0x1A01', '0x1A03'])

    const writes = (index: string): Sdo[] => (slave?.sdo_configurations ?? []).filter((s) => s.index === index)
    for (const [index, pdos] of [
      ['0x1C12', rx],
      ['0x1C13', tx],
    ] as const) {
      const [clear, list, ...rest] = writes(index)
      expect(rest, `${index}: ${JSON.stringify(writes(index))}`).toEqual([])
      expect(clear).toMatchObject({ subindex: 0, value: 0 })
      expect(clear?.complete_access).toBeUndefined()
      expect(list?.complete_access, `${index}: ${JSON.stringify(list)}`).toBe(true)
      expect(assignedIndices(list?.value_bytes), `${index} payload ${list?.value_bytes}`).toEqual(pdos)
    }
  } finally {
    await quitApp(app, page)
  }
})
