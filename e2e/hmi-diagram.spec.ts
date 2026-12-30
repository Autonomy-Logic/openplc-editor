/**
 * Process diagrams in the HMI designer, in the built app (TC03): a pipe is drawn by dragging from one vessel's port to
 * another's and shaped by dragging the points it offers, eight and then sixteen, joined with right angles or straight;
 * symbols are placed on the diagram's grid by dragging; deleting a symbol deletes its pipes.
 *
 * Running it needs a production build plus the preload at the path a NON-packaged app looks for it; see "Electron
 * e2e" in CLAUDE.md.
 */
import { join } from 'node:path'

import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

import {
  centre,
  hmiFixture,
  launchHmiApp,
  leaf,
  pickLayer,
  propertyField,
  save,
  screenOnDisk,
  status,
  waitFor as waitForIn,
  writeHmiFixture,
} from './helpers/hmi-app'

const F = hmiFixture('hmi-diagram')

const PLANT = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram := (DesignW := 600, DesignH := 360, Grid := 10);
    T1 : HmiVessel := (Parent := 'Area', Caption := 'T-1', X := 40, Y := 60, PrefWidth := 80, PrefHeight := 120);
    T2 : HmiVessel := (Parent := 'Area', Caption := 'T-2', X := 480, Y := 60, PrefWidth := 80, PrefHeight := 120);
    Ft : HmiReadout := (Parent := 'Area', Caption := 'FT', X := 260, Y := 10);
    Pm : HmiPump := (Parent := 'Area', X := 276, Y := 290, PrefWidth := 48, PrefHeight := 48);
    Feed : HmiPipe := (Parent := 'Area', Source := 'Ft', SourcePort := HMI_PORT#Bottom, Target := 'Pm', TargetPort := HMI_PORT#Top);
  END_VAR
END_FUNCTION_BLOCK
`

const waitFor = (page: Page, what: string, check: () => Promise<boolean>, timeoutMs?: number) =>
  waitForIn(F, page, what, check, timeoutMs)
const plantOnDisk = () => screenOnDisk(F, 'Plant')

/** Presses at `from`, moves to `to` in steps and releases there. */
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 })
  await page.mouse.move(to.x, to.y, { steps: 4 })
  await page.mouse.up()
}

const FREE = `FUNCTION_BLOCK Plant EXTENDS HmiScreen
  VAR
    Area : HmiDiagram := (AutoSize := TRUE, Span := 100);
    T1 : HmiVessel := (Parent := 'Area', Caption := 'T-1', X := 40, Y := 40, PrefWidth := 80, PrefHeight := 120);
    T2 : HmiVessel := (Parent := 'Area', Caption := 'T-2', X := 200, Y := 40, PrefWidth := 80, PrefHeight := 120);
  END_VAR
END_FUNCTION_BLOCK
`

test.describe('HMI diagram', () => {
  test.setTimeout(180000)

  test('keeps every element at its size when the drawing grows past the room', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Flow : BOOL;\n  END_VAR\n  Flow := Flow;\nEND_PROGRAM\n',
      screens: { Plant: FREE },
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
      const before = await boxOf('T1')
      const area = await page.getByTestId('hmi-canvas-overlay').boundingBox()
      if (!area) throw new Error('no canvas')
      await boxOf('T2')
      const t2 = await centre(page, 'hmi-selected-T2')
      await drag(page, t2, { x: area.x + area.width - 6, y: area.y + area.height - 6 })
      await waitFor(page, 'the preview after the move', async () => (await status(page)).startsWith('ready'))
      await save(app)
      await waitFor(page, 'the move on disk', async () => !plantOnDisk().includes('X := 200, Y := 40'))
      await page.screenshot({ path: join(F.shots, 'free-diagram.png') })
      const after = await boxOf('T1')
      expect(Math.round(after.width)).toBe(Math.round(before.width))
      expect(Math.round(after.height)).toBe(Math.round(before.height))
      expect(Math.round(after.x)).toBe(Math.round(before.x))
      expect(Math.round(after.y)).toBe(Math.round(before.y))
    } finally {
      app.process().kill('SIGKILL')
    }
  })

  test('draws pipes between ports, shapes them by their points, places symbols on the grid (TC03)', async () => {
    writeHmiFixture(F, {
      main: 'PROGRAM Main\n  VAR\n    Flow : BOOL;\n  END_VAR\n  Flow := Flow;\nEND_PROGRAM\n',
      screens: { Plant: PLANT },
      startScreen: 'Plant',
    })
    const { app, page } = await launchHmiApp(F)
    try {
      await page.getByText(F.name, { exact: true }).first().click({ timeout: 30000 })
      await waitFor(page, 'the HMI branch', async () => (await leaf(page, 'Plant').count()) > 0)
      await leaf(page, 'Plant').click()
      await waitFor(page, 'the preview', async () => (await status(page)).startsWith('ready'), 60000)

      await pickLayer(page, 'T1')
      const from = await centre(page, 'hmi-port-T1-1')
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + 40, from.y, { steps: 4 })
      const to = await centre(page, 'hmi-port-T2-3')
      await page.mouse.move(to.x, to.y, { steps: 4 })
      await page.mouse.up()
      await expect(page.getByTestId('hmi-selected-Pipe1')).toBeVisible({ timeout: 10000 })
      await waitFor(page, 'the preview with the pipe', async () => (await status(page)).startsWith('ready'))

      // The selected pipe offers eight points along its route; dragging one gives the pipe a shape of all eight.
      await expect(page.getByTestId('hmi-pipe-point-7')).toBeVisible({ timeout: 10000 })
      await expect(page.getByTestId('hmi-pipe-point-8')).toHaveCount(0)
      for (const point of ['hmi-pipe-point-2', 'hmi-pipe-point-5']) {
        const at = await centre(page, point)
        await drag(page, at, { x: at.x, y: at.y + 80 })
      }
      await page.waitForTimeout(500)
      await page.screenshot({ path: join(F.shots, 'tc03-points.png') })

      await pickLayer(page, 'T2')
      const vessel = await centre(page, 'hmi-selected-T2')
      await drag(page, vessel, { x: vessel.x - 25, y: vessel.y })
      await page.waitForTimeout(500)
      await page.screenshot({ path: join(F.shots, 'tc03-diagram.png') })

      await save(app)
      await waitFor(page, 'the saved diagram', async () => plantOnDisk().includes('Pipe1'))
      const saved = plantOnDisk()
      expect(saved).toContain(
        "Pipe1 : HmiPipe := (Parent := 'Area', Source := 'T1', SourcePort := HMI_PORT#Right, Target := 'T2', TargetPort := HMI_PORT#Left, Path := '",
      )
      const pathOf = (text: string) =>
        (/Pipe1 : HmiPipe := \([^)]*Path := '([^']*)'/.exec(text)?.[1] ?? '')
          .split(';')
          .filter((p) => p !== '')
          .map((p) => p.split(',').map(Number))
      const points = pathOf(saved)
      expect(points).toHaveLength(8)
      expect(points[2][1]).toBe(points[5][1])
      expect(points[2][1]).toBeGreaterThan(points[0][1] + 40)
      expect(points[2][0]).toBeLessThan(points[5][0])
      const t2x = Number(/T2 : HmiVessel := \([^)]*X := (\d+)/.exec(saved)?.[1])
      expect(t2x).toBeLessThan(480)
      expect(t2x % 10).toBe(0)

      // More points than a pipe reads from its Path: the shape is spread over 16 and the build gives it as a table.
      await pickLayer(page, 'Pipe1')
      const count = await propertyField(page, 'Points')
      await count.fill('16')
      await count.press('Enter')
      await expect(page.getByTestId('hmi-pipe-point-15')).toBeVisible({ timeout: 30000 })
      await waitFor(page, 'the preview with 16 points', async () => (await status(page)).startsWith('ready'))
      const routing = await propertyField(page, 'Routing')
      await routing.click()
      await page.getByRole('option', { name: 'Straight' }).click()
      await waitFor(page, 'the straight pipe', async () => (await status(page)).startsWith('ready'))
      await page.waitForTimeout(500)
      await page.screenshot({ path: join(F.shots, 'tc03-straight.png') })
      await save(app)
      await waitFor(page, 'the 16 points on disk', async () => pathOf(plantOnDisk()).length === 16)
      expect(plantOnDisk()).toContain('Routing := HMI_PIPE_ROUTING#Straight')
      await page.getByTestId('hmi-pipe-reset-shape').click()
      await save(app)
      await waitFor(page, 'the shape gone from disk', async () => pathOf(plantOnDisk()).length === 0)
      await expect(page.getByTestId('hmi-pipe-point-15')).toBeVisible({ timeout: 30000 })

      await pickLayer(page, 'T1')
      await page.getByTestId('hmi-canvas-overlay').press('Delete')
      await expect(page.getByTestId('hmi-outline-Pipe1')).toHaveCount(0, { timeout: 10000 })
      await expect(page.getByTestId('hmi-outline-Feed')).toBeVisible()
      await save(app)
      await waitFor(page, 'the deletion on disk', async () => !plantOnDisk().includes('T1 :'))
      expect(plantOnDisk()).not.toContain('Pipe1')
      expect(plantOnDisk()).toContain('Feed : HmiPipe')
    } finally {
      app.process().kill('SIGKILL')
    }
  })
})
