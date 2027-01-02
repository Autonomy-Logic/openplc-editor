/**
 * A PLC structure on a screen: the inspector offers a widget's in-out only the variables of its type, the binding is
 * one line of the screen, and in the preview the widget's button writes one field of the PLC variable.
 *
 * Running it needs `npm run setup:hmi-widgets`, a production build and the preload at the path a NON-packaged app looks
 * in (see CLAUDE.md, "Electron e2e (Playwright)").
 */
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import {
  hmiFixture,
  launchHmiApp,
  leaf,
  pickLayer,
  previewBuilds,
  save,
  screenOnDisk,
  status,
  waitFor as waitForIn,
  writeHmiFixture,
} from './helpers/hmi-app'

const F = hmiFixture('hmi-struct-binding')

const MAIN = `PROGRAM Main
  VAR
    Pump : Motor;
    Level : REAL;
  END_VAR
  Level := Level;
END_PROGRAM
`

const FACE = `FUNCTION_BLOCK Face EXTENDS HmiComposite
  VAR_IN_OUT
    M : Motor;
  END_VAR
  VAR
    Lamp : HmiLamp := (X := 0, Y := 0, PrefWidth := 48, PrefHeight := 48);
    Go : HmiButton := (Text := 'Start', X := 0, Y := 60, PrefWidth := 120, PrefHeight := 40);
  END_VAR
  Lamp.Value := M.Running;
  IF Go.Clicked THEN M.Cmd := TRUE; END_IF;
END_FUNCTION_BLOCK
`

const PLANT = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Unit1 : Face := (Parent := 'Area', X := 40, Y := 40);
    Cmd : HmiLamp := (Parent := 'Area', X := 300, Y := 40, Caption := 'Cmd');
  END_VAR
  Cmd.Value := instance0.Main.Pump.Cmd;
END_FUNCTION_BLOCK
`

const waitFor = (page: Page, what: string, check: () => Promise<boolean>, timeoutMs?: number) =>
  waitForIn(F, page, what, check, timeoutMs)

/** The preview's color at a page point, as #RRGGBB. */
async function colorAt(page: Page, at: { x: number; y: number }): Promise<string> {
  return page.evaluate(({ x, y }) => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="hmi-canvas"] canvas')
    const context = canvas?.getContext('2d')
    if (!canvas || !context) throw new Error('no preview canvas')
    const rect = canvas.getBoundingClientRect()
    const px = Math.round(((x - rect.left) * canvas.width) / rect.width)
    const py = Math.round(((y - rect.top) * canvas.height) / rect.height)
    const [r, g, b] = context.getImageData(px, py, 1, 1).data
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase()
  }, at)
}

const rebuilt = async (page: Page, before: number): Promise<boolean> =>
  (await previewBuilds(page)) > before && (await status(page)).startsWith('ready')

test.describe('HMI structures', () => {
  test.setTimeout(180000)

  test('binds a PLC structure to a widget in-out, and the widget writes one of its fields', async () => {
    writeHmiFixture(F, {
      main: MAIN,
      dataTypes: [
        {
          name: 'Motor',
          derivation: 'structure',
          variable: [
            { name: 'Running', type: { definition: 'base-type', value: 'bool' } },
            { name: 'Speed', type: { definition: 'base-type', value: 'real' } },
            { name: 'Cmd', type: { definition: 'base-type', value: 'bool' } },
          ],
        },
      ],
      screens: { Plant: PLANT },
      widgets: { Face: FACE },
      startScreen: 'Plant',
    })
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Plant').count()) > 0)
      await leaf(page, 'Plant').click()
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)

      await pickLayer(page, 'Cmd')
      const cmd = await page.getByTestId('hmi-selected-Cmd').boundingBox()
      if (!cmd) throw new Error('the lamp is not on the canvas')
      const lamp = { x: cmd.x + cmd.height / 2, y: cmd.y + cmd.height / 2 }
      await pickLayer(page, 'Unit1')
      const unit = await page.getByTestId('hmi-selected-Unit1').boundingBox()
      if (!unit) throw new Error('the widget is not on the canvas')
      const go = { x: unit.x + unit.width / 2, y: unit.y + unit.height - unit.height / 6 }

      const before = await previewBuilds(page)
      await page.getByTestId('hmi-input-binding-M').click()
      await expect(page.getByRole('option', { name: 'instance0.Main.Pump : Motor', exact: true })).toBeVisible()
      await expect(page.getByRole('option', { name: /Level/ })).toHaveCount(0)
      await page.screenshot({ path: join(F.shots, 'struct-picker.png') })
      await page.getByRole('option', { name: 'instance0.Main.Pump : Motor', exact: true }).click()
      await waitFor(page, 'the rebuilt preview', async () => rebuilt(page, before), 60000)
      await save(app)
      await waitFor(page, 'the binding on disk', async () =>
        screenOnDisk(F, 'Plant').includes('Unit1.M := instance0.Main.Pump;'),
      )

      const beforeRun = await previewBuilds(page)
      await page.getByTestId('hmi-preview-mode').click()
      await waitFor(page, 'the preview in preview mode', async () => rebuilt(page, beforeRun), 60000)
      const off = await colorAt(page, lamp)
      await page.mouse.click(go.x, go.y)
      await waitFor(page, 'the Cmd lamp on after Start', async () => (await colorAt(page, lamp)) !== off, 20000)
      await page.screenshot({ path: join(F.shots, 'struct-written.png') })
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
