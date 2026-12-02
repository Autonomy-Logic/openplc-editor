import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

import {
  hmiFixture,
  launchHmiApp,
  leaf,
  pickLayer,
  save,
  screenOnDisk,
  status,
  waitFor as waitForIn,
  writeHmiFixture,
} from './helpers/hmi-app'

const F = hmiFixture('hmi-element-name')

const PLANT = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Row : HmiVerticalStack := (Gap := 24, Padding := 24, AutoSize := FALSE);
    Title : HmiLabel := (Parent := 'Row', Text := 'Overview');
    Fixed, Spare : HmiLabel := (Parent := 'Row', Text := 'Shared');
  END_VAR
END_FUNCTION_BLOCK
`

/** Polls `check` until it holds, failing at once when the app reports a failure. */
const waitFor = (page: Page, what: string, check: () => Promise<boolean>, timeoutMs?: number) =>
  waitForIn(F, page, what, check, timeoutMs)

test.describe('HMI element name', () => {
  test.setTimeout(180000)

  test('the Name field renames an element the designer edits, and stays read-only for one edited in the code view', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Run : BOOL;\n  END_VAR\n  Run := Run;\nEND_PROGRAM\n',
      screens: { Plant: PLANT },
      startScreen: 'Plant',
    })
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Plant').count()) > 0)
      await leaf(page, 'Plant').click()
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)

      await pickLayer(page, 'Fixed')
      await expect(page.getByTestId('hmi-element-name')).toHaveValue('Fixed')
      await expect(page.getByTestId('hmi-element-name')).toBeDisabled()

      await pickLayer(page, 'Title')
      const name = page.getByTestId('hmi-element-name')
      await expect(name).toHaveValue('Title')
      await expect(name).toBeEnabled()
      await name.fill('Heading')
      await name.press('Enter')
      await expect(page.getByTestId('hmi-outline-Heading')).toBeVisible()
      await expect(page.getByTestId('hmi-outline-Title')).toHaveCount(0)

      await save(app)
      await waitFor(page, 'the renamed element on disk', async () =>
        /\bHeading\s*:\s*HmiLabel\s*:=\s*\(Parent := 'Row', Text := 'Overview'\);/.test(screenOnDisk(F, 'Plant')),
      )
      expect(screenOnDisk(F, 'Plant')).not.toMatch(/\bTitle\s*:/)
      expect(screenOnDisk(F, 'Plant')).toMatch(/\bFixed, Spare\s*:\s*HmiLabel\b/)
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
