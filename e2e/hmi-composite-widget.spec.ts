/**
 * Widgets made of widgets, in the built app: a widget block that extends HmiComposite is drawn on a screen with its
 * parts at the scale of its box, and one dropped from the palette shows with its parts and is saved.
 *
 * Running it needs a production build plus the preload at the path a NON-packaged app looks for it; see "Electron
 * e2e" in CLAUDE.md.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

import {
  centre,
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

const LINE = `FUNCTION_BLOCK Line EXTENDS HmiScreen
  VAR
    Area : HmiDiagram;
    Tank : HmiTank := (Parent := 'Area', X := 60, Y := 40, PrefWidth := 80, PrefHeight := 120, MaxValue := 10.0);
    Feed : HmiPump := (Parent := 'Area', X := 200, Y := 110, PrefWidth := 48, PrefHeight := 48);
    Pipe : HmiPipe := (Parent := 'Area', Source := 'Feed', SourcePort := HMI_PORT#Left, Target := 'Tank', TargetPort := HMI_PORT#Right);
    Rate : HmiSlider := (Parent := 'Area', X := 60, Y := 190, PrefWidth := 200);
    Note : HmiLabel := (Parent := 'Area', X := 360, Y := 40, Text := 'Line 1');
  END_VAR
  Tank.Value := instance0.Main.Level;
  Rate.Value := instance0.Main.Speed;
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

  test('edits a widget made of parts in the designer: a part is moved, another is dropped, the block is saved', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Flow : BOOL;\n  END_VAR\n  Flow := Flow;\nEND_PROGRAM\n',
      screens: { Plant: PLANT },
      widgets: { Dosing: DOSING },
      startScreen: 'Plant',
    })
    const widgetOnDisk = () => readFileSync(join(F.project, 'hmi', 'widgets', 'Dosing.st'), 'utf-8')
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Dosing').count()) > 0)
      await leaf(page, 'Dosing').click()
      await waitFor(page, 'the widget designer', async () => (await page.getByTestId('hmi-designer').count()) > 0)
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)
      await expect(page.getByTestId('hmi-palette-HmiDiagram'), 'no containers in a widget').toHaveCount(0)

      await expect(page.getByTestId('hmi-device'), 'a widget has no device list').toBeHidden()
      const drawing = async () => {
        const box = await page.getByTestId('hmi-canvas-overlay').boundingBox()
        if (!box) throw new Error('no canvas')
        return box
      }
      const before = await drawing()
      await page.getByTestId('hmi-widget-width').fill('480')
      await page.getByTestId('hmi-widget-width').press('Enter')
      await page.getByTestId('hmi-widget-height').fill('240')
      await page.getByTestId('hmi-widget-height').press('Enter')
      await waitFor(page, 'the drawing at its new size', async () => {
        const now = await drawing()
        const resized = now.width !== before.width || now.height !== before.height
        return Math.round((now.width / now.height) * 10) === 20 && resized
      })
      await waitFor(page, 'the preview at the new size', async () => (await status(page)).startsWith('ready'), 60000)

      await page.getByTestId('hmi-widget-variable-new').click()
      await page.getByTestId('hmi-widget-variable-name-Value').click()
      const nameField = page.getByTestId('hmi-widget-variable-name-Value').locator('input')
      await expect(nameField, 'one click edits the name').toBeFocused()
      await nameField.fill('Alarm')
      await nameField.press('Tab')
      await expect(page.getByTestId('hmi-widget-variable-row-Alarm'), 'the variable under its new name').toBeVisible()
      await expect(page.getByTestId('hmi-widget-variable-type-Alarm')).toContainText('BOOL')
      const classCell = page.getByTestId('hmi-widget-variable-class-Alarm')
      for (const picked of ['Output', 'Input']) {
        await classCell.getByRole('combobox').click()
        await page.getByRole('option', { name: picked, exact: true }).click()
        await page.waitForTimeout(500)
        await expect(classCell, `the class stays ${picked}`).toContainText(new RegExp(picked, 'i'))
      }
      await page.waitForTimeout(2000)
      await waitFor(page, 'the preview with the variable', async () => (await status(page)).startsWith('ready'), 60000)
      await page.screenshot({ path: join(F.shots, 'widget-variables-card.png') })

      await pickLayer(page, 'Go')
      await expect(page.getByTestId(`hmi-outline-HmiDesignArea`), 'the drawing itself is not listed').toHaveCount(0)
      const go = await centre(page, 'hmi-selected-Go')
      const pixels = () => page.evaluate(() => document.querySelector('canvas')?.toDataURL() ?? '')
      const still = await pixels()
      await page.waitForTimeout(500)
      expect(await pixels(), 'nothing moves by itself').toBe(still)
      await page.screenshot({ path: join(F.shots, 'widget-size-card.png') })
      await page.mouse.move(go.x, go.y)
      await page.mouse.down()
      await page.mouse.move(go.x + 20, go.y + 15, { steps: 4 })
      await waitFor(page, 'the part drawn where it is dragged', async () => (await pixels()) !== still, 5000)
      await page.screenshot({ path: join(F.shots, 'widget-drag-live.png') })
      await page.mouse.move(go.x + 40, go.y + 30, { steps: 4 })
      await page.mouse.up()

      await page.getByTestId('hmi-palette-tab-widgets').click()
      const area = await page.getByTestId('hmi-canvas-overlay').boundingBox()
      if (!area) throw new Error('no canvas')
      await htmlDrag(page, 'hmi-palette-HmiLamp', area.width * 0.7, area.height * 0.7)
      await waitFor(page, 'the dropped lamp', async () => (await page.getByTestId('hmi-selected-Lamp1').count()) > 0)

      await page.getByTestId('hmi-palette-tab-variables').click()
      await expect(page.getByTestId('hmi-widget-variable-Alarm')).toBeVisible()
      await waitFor(page, 'the lamp again', async () => (await page.getByTestId('hmi-selected-Lamp1').count()) > 0)
      const lamp = await centre(page, 'hmi-selected-Lamp1')
      await htmlDrag(page, 'hmi-widget-variable-Alarm', lamp.x - area.x, lamp.y - area.y)
      await page.getByTestId('hmi-prop-tab-actions').click()
      await page.getByTestId('hmi-state-new').click()
      await page.getByTestId('hmi-state-1-property').click()
      await page.getByRole('option', { name: 'OnColor', exact: true }).click()
      await page.getByTestId('hmi-state-1-operator').click()
      await page.getByRole('option', { name: 'above', exact: true }).click()
      await page.getByTestId('hmi-state-1-operand').fill('8.0')
      await page.getByTestId('hmi-state-1-operand').press('Enter')
      await page.getByTestId('hmi-state-1-value').click()
      await page.getByRole('option', { name: 'Danger', exact: true }).click()
      await waitFor(page, 'the preview after the edits', async () => (await status(page)).startsWith('ready'), 60000)
      await page.screenshot({ path: join(F.shots, 'widget-designer.png') })
      await save(app)
      await waitFor(page, 'the lamp on disk', async () => widgetOnDisk().includes('Lamp1 : HmiLamp'))
      const saved = widgetOnDisk()
      expect(saved).toContain("{attribute 'hmi_size' := '480x240'}\nFUNCTION_BLOCK Dosing EXTENDS HmiComposite")
      expect(saved).not.toContain('HmiDesignArea')
      expect(saved).not.toContain("Go : HmiButton := (Text := 'Start', X := 100, Y := 0,")
      expect(saved).toContain('Tank.Value := Level;')
      expect(saved).toContain('    Alarm : BOOL;')
      expect(saved).toContain('Lamp1.Value := Alarm;')
      expect(saved, 'the condition moved off the property it started on').not.toContain('Lamp1.Visible')
      expect(saved).toContain(
        '  IF Level > 8.0 THEN\n    Lamp1.OnColor := COLOR.Danger;\n  ELSE\n    Lamp1.OnColor := COLOR.Success;\n  END_IF;',
      )

      await leaf(page, 'Plant').click()
      await waitFor(
        page,
        'the screen with the changed widget',
        async () => (await status(page)).startsWith('ready'),
        60000,
      )
      await page.screenshot({ path: join(F.shots, 'screen-after-widget-edit.png') })
    } finally {
      app.process().kill('SIGKILL')
    }
  })

  test('groups selected elements into a new widget and keeps their bindings in the screen', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Level : REAL;\n    Speed : INT;\n  END_VAR\n  Level := Level;\nEND_PROGRAM\n',
      screens: { Line: LINE },
      startScreen: 'Line',
    })
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Line').count()) > 0)
      await leaf(page, 'Line').click()
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)

      await pickLayer(page, 'Tank')
      await page.getByTestId('hmi-outline-Feed').click({ modifiers: ['Shift'] })
      await page.getByTestId('hmi-outline-Rate').click({ modifiers: ['Shift'] })
      await expect(page.getByTestId('hmi-also-selected-Feed')).toBeVisible()
      await page.getByTestId('hmi-group').click()
      await page.getByTestId('hmi-group-name').fill('Station')
      await page.getByTestId('hmi-group-create').click()
      await waitFor(
        page,
        'the group on the canvas',
        async () => (await page.getByTestId('hmi-selected-Station1').count()) > 0,
        60000,
      )
      await waitFor(page, 'the preview with the group', async () => (await status(page)).startsWith('ready'), 60000)
      await expect(leaf(page, 'Station')).toBeVisible()
      await page.screenshot({ path: join(F.shots, 'grouped.png') })
      await save(app)
      const widgetFile = join(F.project, 'hmi', 'widgets', 'Station.st')
      await waitFor(page, 'the widget on disk', async () => existsSync(widgetFile))
      const widget = readFileSync(widgetFile, 'utf-8')
      expect(widget).toContain('FUNCTION_BLOCK Station EXTENDS HmiComposite')
      expect(widget).toContain("Pipe : HmiPipe := (Source := 'Feed'")
      expect(widget).toContain('Rate_Value : INT;')
      const screen = readFileSync(join(F.project, 'hmi', 'Line.st'), 'utf-8')
      expect(screen).toContain("Station1 : Station := (Parent := 'Area', X := 60, Y := 40);")
      expect(screen).toContain('Station1.Tank_Value := instance0.Main.Level;')
      expect(screen).toContain('Station1.Rate_Value := instance0.Main.Speed;')
      expect(screen).not.toContain('HmiTank')
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
