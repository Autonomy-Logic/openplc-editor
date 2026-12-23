/**
 * SFC in a debug session on the OpenPLC Simulator: active steps and actions are drawn green, inline conditions show
 * the values they read, only the elements on screen are polled, the debugger panel lists the members of a step, and
 * the variables a chart runs on cannot be deleted. Needs a production build (CLAUDE.md, "Electron e2e").
 * `SFC_SHOTS=<dir>` writes screenshots.
 */
import { join } from 'node:path'

import { expect, type Page } from '@playwright/test'

import { waitForApp } from './helpers/app-console'
import { pollWindow, readDebugMapPaths, recordPolledIndexes } from './helpers/debug-polling'
import { openNewProject, test } from './helpers/editor-session'
import { saveProject } from './helpers/electron-editor'
import { SIMULATOR } from './helpers/large-project'

const FIXTURE = join(__dirname, 'fixtures', 'sfc-debug')
const SHOTS = process.env.SFC_SHOTS ?? ''

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

/** Names of the steps whose box is inside the chart's pane. */
const stepsOnScreen = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const pane = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sfc-editor"] .react-flow')).find(
      (candidate) => candidate.offsetParent !== null,
    )
    if (!pane) return []
    const view = pane.getBoundingClientRect()
    return Array.from(pane.querySelectorAll('[data-sfc-element="step"]'))
      .filter((step) => {
        const box = step.getBoundingClientRect()
        return box.bottom >= view.top && box.top <= view.bottom && box.right >= view.left && box.left <= view.right
      })
      .map((step) => step.getAttribute('data-sfc-name') ?? '')
  })

test.setTimeout(240000)

test('a running chart shows its active steps, actions and condition values, and polls only what is on screen', async ({
  editor,
}) => {
  const { app, page } = editor
  const opened = await openNewProject(editor, FIXTURE, 'sfc-debug')
  await page.getByText('Seq', { exact: true }).first().click()
  const chart = page.locator('[data-testid="sfc-chart"]:visible')
  const step = (name: string) => chart.locator(`[data-sfc-element="step"][data-sfc-name="${name}"]`)
  await expect(step('Start')).toHaveCount(1)
  await expect(chart.locator('[data-sfc-debug]')).toHaveCount(0)

  await page.getByRole('button', { name: 'Play' }).click({ timeout: 60000 })
  await page.getByRole('tab', { name: 'Console' }).click()
  const active = chart.locator('[data-sfc-debug="active-step"]')
  await waitForApp(page, async () => (await active.count()) > 0, {
    timeout: 150000,
    message: 'no step was ever drawn active',
  })

  // Start hands over to Run after 3 s; Run then stays, with its variable action and its action block running.
  await expect(step('Run').locator('[data-sfc-debug="active-step"]')).toHaveCount(1, { timeout: 30000 })
  await expect(active).toHaveCount(1)
  await expect(step('Run').locator('[data-sfc-debug="active-action"]')).toHaveCount(2)
  await expect(step('Start').locator('[data-sfc-debug="active-action"]')).toHaveCount(0)
  await expect(chart.locator('[data-sfc-debug-value="Cycles"]').first()).toHaveText(/^= \d+$/)
  await expect(chart.locator('[data-sfc-debug-value="Hold"]').first()).toHaveText(/^= (FALSE|0)$/i)
  await expect(chart.locator('[data-sfc-debug-value="Start.T"]').first()).toHaveText(/\d/)
  await shot(page, 'sfc-debug-running')

  // The debugger panel lists the members of a step and of an action.
  const panel = page
    .getByText('Variables', { exact: true })
    .filter({ visible: true })
    .locator('xpath=../following-sibling::div[1]')
  const row = (label: string) =>
    panel.getByText(label, { exact: true }).first().locator('xpath=ancestor::div[.//button][1]')
  await row('Seq.Run').getByRole('button', { name: 'Expand' }).click()
  await expect(panel.getByText('X', { exact: true }).first()).toBeVisible()
  await expect(panel.getByText('_TQ', { exact: true }).first()).toBeVisible()
  await expect(row('X')).toContainText(/TRUE/i)
  await shot(page, 'sfc-debug-panel')
  await row('Seq.Run').getByRole('button', { name: 'Collapse' }).click()

  // No value badge reaches into another element of the chart.
  const overlaps = await chart.evaluate((root) => {
    const boxes = (selector: string) => Array.from(root.querySelectorAll(selector), (el) => el.getBoundingClientRect())
    const others = boxes('[data-sfc-element="step"] > rect, [data-sfc-element="action"] > rect')
    return boxes('[data-sfc-debug-value] > rect').filter((badge) =>
      others.some(
        (box) =>
          badge.left < box.right - 0.5 &&
          box.left < badge.right - 0.5 &&
          badge.top < box.bottom - 0.5 &&
          box.top < badge.bottom - 0.5,
      ),
    ).length
  })
  expect(overlaps).toBe(0)

  // An action block shows the values of its chart's variables.
  await page.getByTestId('project-tree-sfc-action-block').filter({ hasText: 'Count' }).click()
  await expect(page.locator('.view-lines:visible').first()).toContainText(/Cycles.{1,4}\d+/, { timeout: 20000 })
  await shot(page, 'sfc-debug-block')
  await page.getByText('Seq', { exact: true }).first().click()
  await expect(active).toHaveCount(1)

  // A function block chart follows the instance picked: Fast has reached Lit, Slow is still in Off.
  await page.getByText('Blink', { exact: true }).first().click()
  const instance = page.locator('select:visible').filter({ has: page.locator('option[value="Main:Fast"]') })
  const blinkActive = (name: string) => step(name).locator('[data-sfc-debug="active-step"]')
  await instance.selectOption('Main:Fast')
  await expect(blinkActive('Lit')).toHaveCount(1, { timeout: 30000 })
  await expect(blinkActive('Off')).toHaveCount(0)
  await expect(step('Lit').locator('[data-sfc-debug="active-action"]')).toHaveCount(1)
  await instance.selectOption('Main:Slow')
  await expect(blinkActive('Off')).toHaveCount(1, { timeout: 30000 })
  await expect(blinkActive('Lit')).toHaveCount(0)
  await expect(chart.locator('[data-sfc-debug-value="Period"]')).toHaveText(/^= \d/)
  await shot(page, 'sfc-debug-function-block')
  await page.getByText('Seq', { exact: true }).first().click()
  await expect(active).toHaveCount(1)

  // Zoomed in, only the steps on screen are polled.
  const paths = readDebugMapPaths(opened.path, SIMULATOR)
  await recordPolledIndexes(app)
  const zoomIn = page.locator('[data-testid="sfc-editor"]:visible .react-flow__controls-zoomin')
  for (let click = 0; click < 6; click += 1) await zoomIn.click()
  const all = await chart
    .locator('[data-sfc-element="step"]')
    .evaluateAll((steps) => steps.map((element) => element.getAttribute('data-sfc-name') ?? ''))
  const stepPath = (name: string, member: string) => `seq0.${name}.${member}`.toLowerCase()
  const window = await pollWindow(
    app,
    paths,
    async () => new Set((await stepsOnScreen(page)).map((name) => stepPath(name, 'x'))),
    () => true,
  )
  const shown = new Set(await stepsOnScreen(page))
  const hidden = all.filter((name) => !shown.has(name))
  expect(shown.size).toBeGreaterThan(0)
  expect(hidden.length).toBeGreaterThan(10)
  expect(hidden.filter((name) => window.polled.has(stepPath(name, 'x')))).toEqual([])
  await shot(page, 'sfc-debug-zoomed')

  if (SHOTS) {
    const pane = page.locator('[data-testid="sfc-editor"]:visible .react-flow__pane')
    const box = await pane.boundingBox()
    if (!box) throw new Error('the chart has no pane')
    for (let drag = 0; drag < 1; drag += 1) {
      await page.mouse.move(box.x + 60, box.y + 40)
      await page.mouse.down()
      await page.mouse.move(box.x + 60, box.y + box.height - 20, { steps: 4 })
      await page.mouse.up()
    }
    await shot(page, 'sfc-debug-top')
  }
})

test('the variables a chart runs on cannot be deleted from the variables table', async ({ editor }) => {
  const { app, page } = editor
  await openNewProject(editor, FIXTURE, 'sfc-vars')
  await page.getByText('Seq', { exact: true }).first().click()
  const container = page.getByLabel('Variables editor table container').filter({ visible: true }).first()
  const rows = container.locator('tbody tr')
  const runRow = rows.filter({ has: page.locator('input[value="Run"], :text-is("Run")') }).first()
  await expect(runRow).toBeVisible()
  await runRow.locator('td').first().click()
  await container.press('Delete')
  await expect(page.getByText('Variable used by the chart').first()).toBeVisible()
  await expect(runRow).toBeVisible()

  // A plain variable of the same POU is still deleted.
  const spareRow = rows.filter({ has: page.locator('input[value="Spare"], :text-is("Spare")') }).first()
  await spareRow.locator('td').first().click()
  await container.press('Delete')
  await expect(rows.filter({ has: page.locator('input[value="Spare"], :text-is("Spare")') })).toHaveCount(0)
  await saveProject(app)

  // A click on a name that changes nothing leaves the POU saved; renaming a step follows it into the conditions.
  const chart = page.locator('[data-testid="sfc-chart"]:visible')
  const startBox = chart.locator('[data-sfc-element="step"][data-sfc-name="Start"] > rect').first()
  const unsavedTab = page.getByRole('tab', { name: '* Seq' })
  await expect(unsavedTab).toHaveCount(0, { timeout: 20000 })
  await startBox.click({ force: true })
  await page.keyboard.press('F2')
  await expect(chart.locator('input')).toHaveCount(1)
  await page.locator('[data-testid="sfc-editor"]:visible .react-flow__pane').click({ position: { x: 5, y: 5 } })
  await page.waitForTimeout(500)
  expect(await unsavedTab.count()).toBe(0)
  await startBox.click({ force: true })
  await page.keyboard.press('F2')
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('Opening')
  await page.keyboard.press('Enter')
  await expect(chart.locator('[data-sfc-element="transition"][data-sfc-name="Opening.T > T#3s"]')).toHaveCount(1)
  await expect(chart.locator('[data-sfc-element="jump"][data-sfc-name="Opening"]')).toHaveCount(1)

  // Undo, as in FBD: one undo restores the step name and its references.
  const undone = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []) ?? []
    const undo = items.find((item) => item.accelerator === 'Ctrl+Z' || item.accelerator === 'Cmd+Z')
    if (!undo?.enabled) return false
    undo.click()
    return true
  })
  expect(undone).toBe(true)
  await expect(chart.locator('[data-sfc-element="transition"][data-sfc-name="Start.T > T#3s"]')).toHaveCount(1)
  await expect(chart.locator('[data-sfc-element="jump"][data-sfc-name="Start"]')).toHaveCount(1)
  // A variable action refuses a variable that is not BOOL and keeps its own.
  const lampRow = chart.locator('[data-sfc-element="step"][data-sfc-name="Start"] [data-sfc-element="action"]').first()
  await lampRow.locator('rect').nth(1).click({ force: true })
  await page.keyboard.press('F2')
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('Cycles')
  await page.keyboard.press('Enter')
  await expect(page.getByText("'Cycles' is not a BOOL variable.", { exact: false }).first()).toBeVisible()
  await expect(lampRow).toHaveAttribute('data-sfc-name', 'Lamp')
  // An entry action runs code, as in CODESYS: a plain name must be an action block of the chart.
  const runBox = chart.locator('[data-sfc-element="step"][data-sfc-name="Run"] > rect').first()
  const entryRows = chart.locator('[data-sfc-element="step"][data-sfc-name="Run"] [data-sfc-element="action"]')
  const rowsBefore = await entryRows.count()
  await runBox.click({ button: 'right', force: true })
  await page.getByText('Add entry action', { exact: true }).click()
  await page.keyboard.insertText('Reset')
  await page.keyboard.press('Enter')
  await expect(page.getByText("'Reset' is not an action block of this chart.", { exact: false }).first()).toBeVisible()
  await page.keyboard.press('F2')
  await page.keyboard.insertText('Count')
  await page.keyboard.press('Enter')
  await expect(entryRows).toHaveCount(rowsBefore + 1)
  await expect(entryRows.last()).toHaveAttribute('data-sfc-action-type', 'block')
  await expect(entryRows.last()).toHaveAttribute('data-sfc-name', 'Count')

  await saveProject(app)
  await expect(page.getByRole('tab', { name: '* Seq' })).toHaveCount(0, { timeout: 20000 })
  await shot(page, 'sfc-variable-delete-refused')
})
