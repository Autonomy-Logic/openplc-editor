/**
 * Widgets made of widgets, in the built app: a widget block that extends HmiComposite is drawn on a screen with its
 * parts at the scale of its box, and one dropped from the palette shows with its parts and is saved.
 *
 * Running it needs a production build plus the preload at the path a NON-packaged app looks for it; see "Electron
 * e2e" in CLAUDE.md.
 */
import { join } from 'node:path'

import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

import {
  hmiFixture,
  htmlDrag,
  launchHmiApp,
  leaf,
  pickLayer,
  save,
  screenOnDisk,
  status,
  waitFor as waitForIn,
  writeHmiFixture,
} from './helpers/hmi-app'

const F = hmiFixture('hmi-composite-widget')

const DOSING = `FUNCTION_BLOCK Dosing EXTENDS HmiComposite
  VAR_INPUT
    Level : REAL;
  END_VAR
  VAR_OUTPUT
    Start : BOOL;
  END_VAR
  VAR
    Tank : HmiTank := (X := 0, Y := 0, PrefWidth := 80, PrefHeight := 120, MaxValue := 10.0);
    Feed : HmiPump := (X := 130, Y := 70, PrefWidth := 48, PrefHeight := 48);
    Line : HmiPipe := (Source := 'Feed', SourcePort := HMI_PORT#Left, Target := 'Tank', TargetPort := HMI_PORT#Right);
    Go : HmiButton := (Text := 'Start', X := 100, Y := 0, PrefWidth := 80, PrefHeight := 36);
  END_VAR
  Tank.Value := Level;
  Start := Go.Clicked;
END_FUNCTION_BLOCK
`

const PLANT = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram := (AutoSize := TRUE, Span := 100);
    Unit1 : Dosing := (Parent := 'Area', X := 20, Y := 20);
    Unit2 : Dosing := (Parent := 'Area', X := 240, Y := 20, PrefWidth := 360, PrefHeight := 240);
  END_VAR
  Unit1.Level := 4.0;
  Unit2.Level := 8.0;
END_FUNCTION_BLOCK
`

const waitFor = (page: Page, what: string, check: () => Promise<boolean>, timeoutMs?: number) =>
  waitForIn(F, page, what, check, timeoutMs)

test.describe('HMI widgets made of widgets', () => {
  test.setTimeout(180000)

  test('draws a widget made of parts at the scale of its box and takes one dropped from the palette', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Flow : BOOL;\n  END_VAR\n  Flow := Flow;\nEND_PROGRAM\n',
      screens: { Plant: PLANT },
      widgets: { Dosing: DOSING },
      startScreen: 'Plant',
    })
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Plant').count()) > 0)
      await leaf(page, 'Plant').click()
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)

      const boxOf = async (name: string) => {
        await pickLayer(page, name)
        const box = await page.getByTestId(`hmi-selected-${name}`).boundingBox()
        if (!box) throw new Error(`${name} is not on the canvas`)
        return box
      }
      const small = await boxOf('Unit1')
      const big = await boxOf('Unit2')
      expect(Math.round(big.width / small.width)).toBe(2)
      expect(Math.round(big.height / small.height)).toBe(2)
      await page.screenshot({ path: join(F.shots, 'composite-on-screen.png') })

      await page.getByTestId('hmi-palette-tab-widgets').click()
      const area = await page.getByTestId('hmi-canvas-overlay').boundingBox()
      if (!area) throw new Error('no canvas')
      await htmlDrag(page, 'hmi-palette-Dosing', 60, area.height - 80)
      await waitFor(
        page,
        'the dropped widget',
        async () => (await page.getByTestId('hmi-selected-Dosing1').count()) > 0,
      )
      await page.screenshot({ path: join(F.shots, 'composite-dropped.png') })
      await waitFor(page, 'the preview after the drop', async () => (await status(page)).startsWith('ready'), 60000)
      await save(app)
      await waitFor(page, 'the drop on disk', async () => screenOnDisk(F, 'Plant').includes('Dosing1 : Dosing'))
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
