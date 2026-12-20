/**
 * SFC editor proof of concept: creates an SFC program and builds a chart with the wire handle, the radial menu,
 * a placement shortcut and a toolbox drag, checks that a misplaced element is refused, and that the view zooms and pans.
 *
 * Needs a production build plus the preload copy; see "Electron e2e" in CLAUDE.md.
 * `SFC_SHOTS=<folder>` also writes screenshots of each stage.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Locator, type Page } from '@playwright/test'

import { openNewProject, test } from './helpers/editor-session'
import { saveProject } from './helpers/electron-editor'

const FIXTURE = join(
  __dirname,
  '..',
  'src',
  'backend',
  'shared',
  'simulator',
  '__tests__',
  'fixtures',
  'simulator-project',
)
const SHOTS = process.env.SFC_SHOTS ?? ''
const MOD = process.platform === 'darwin' ? 'Meta' : 'Alt'

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

const centre = async (locator: Locator) => {
  const box = await locator.boundingBox()
  if (!box) throw new Error('element has no box')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

test.setTimeout(180000)

test('an SFC chart is built with every placement path and refuses misplaced elements', async ({ editor }) => {
  const { page } = editor
  const project = await openNewProject(editor, FIXTURE, 'sfc-poc')

  await page.locator('#create-plc-element-trigger').click()
  await page.getByTestId('create-program').click()
  await page.locator('#pou-name').fill('Sequence')
  await page.getByLabel('pou-language').click()
  await page.getByRole('option', { name: 'Sequential Functional Chart' }).click()
  await page.locator('#pou-card-form button[type="submit"]').click()

  const chart = page.locator('[data-testid="sfc-chart"]:visible')
  const steps = chart.locator('[data-sfc-element="step"]')
  const transitions = chart.locator('[data-sfc-element="transition"]')
  await expect(steps).toHaveCount(1)
  await expect(chart.locator('[data-sfc-element="jump"]')).toHaveCount(1)
  await shot(page, '01-new-chart')

  // A transition block from the POU's own menu, an action block from the + menu with the POU picked in a dropdown.
  const tree = page.locator('#project-tree-container')
  const pouLeaf = tree.locator('li').filter({ hasText: 'Sequence' }).last()
  await pouLeaf.hover()
  await pouLeaf.locator('button').click()
  await page.getByText('Add Transition Block', { exact: true }).click()
  const blockDialog = page.getByTestId('sfc-block-dialog')
  await blockDialog.locator('#sfc-transition-name').fill('TankIsFull')
  await blockDialog.getByLabel('sfc-transition-language').click()
  await page.getByRole('option', { name: 'Structured Text' }).click()
  await shot(page, '01b-block-dialog')
  await blockDialog.getByRole('button', { name: 'Create' }).click()
  await expect(tree.getByTestId('project-tree-sfc-transition-block')).toContainText('TankIsFull')
  // The new block opens in the regular editor of its language.
  await expect(page.locator('.monaco-editor:visible').first()).toBeVisible()
  await shot(page, '01b2-transition-block-editor')

  await page.locator('#create-plc-element-trigger').click()
  await page.getByTestId('create-sfc-action-block').click()
  const blockForm = page.getByTestId('sfc-action-form')
  await blockForm.locator('#sfc-action-name').fill('FillTank')
  await blockForm.getByLabel('sfc-action-language').click()
  await page.getByRole('option', { name: 'Ladder Diagram' }).click()
  await expect(blockForm.getByLabel('sfc-action-pou')).toContainText('Sequence')
  await shot(page, '01c-block-card')
  await blockForm.getByRole('button', { name: 'Create' }).click()
  await expect(tree.getByTestId('project-tree-sfc-action-block')).toContainText('FillTank')
  await shot(page, '01d-tree')

  // A variable added in a block's table is declared on the chart, and every block of the chart shows it.
  const rows = page.locator('table:visible tbody tr')
  const rowsBefore = await rows.count()
  await page.getByText('+ Add variable').locator('visible=true').click()
  await expect(rows).toHaveCount(rowsBefore + 1)
  await shot(page, '01d2-action-block-editor')
  // Back to the chart, then to a block and back again from the tree.
  await pouLeaf.click()
  await expect(chart).toBeVisible()
  await expect(rows).toHaveCount(rowsBefore + 1)
  await tree.getByTestId('project-tree-sfc-transition-block').click()
  await expect(page.locator('.monaco-editor:visible').first()).toBeVisible()
  await expect(rows).toHaveCount(rowsBefore + 1)
  // A transition returns like a BOOL function: by assigning to its own name.
  await expect(page.getByTestId('sfc-block-breadcrumbs')).toContainText('Transition Block')
  const code = page.locator('.monaco-editor:visible').first()
  const problems = code.locator('.squiggly-error')
  await code.locator('.view-lines').click()
  await page.keyboard.insertText('NotTheTransition := TRUE;')
  await expect(problems.first()).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('TankIsFull := TRUE;')
  await expect(problems).toHaveCount(0, { timeout: 20_000 })
  await shot(page, '01d3-transition-block-shares-variables')
  await pouLeaf.click()
  await expect(chart).toBeVisible()

  // The SFC POU hides and shows its blocks.
  await tree.getByTestId('project-tree-leaf-arrow').click()
  await expect(tree.getByTestId('project-tree-sfc-action-block')).toHaveCount(0)
  await tree.getByTestId('project-tree-leaf-arrow').click()
  await expect(tree.getByTestId('project-tree-sfc-action-block')).toHaveCount(1)

  // Wire handle: a step and its transition.
  await chart.locator('[data-sfc-handle="insert"]').last().click({ force: true })
  await page.keyboard.type('Filling')
  await page.keyboard.press('Enter')
  await expect(steps).toHaveCount(2)
  await expect(transitions).toHaveCount(2)

  // Enter on the selected step adds the next one.
  await page.keyboard.press('Enter')
  await page.keyboard.type('Mixing')
  await page.keyboard.press('Enter')
  await expect(steps).toHaveCount(3)

  // Radial menu: an action on a step.
  const filling = chart.locator('[data-sfc-name="Filling"] rect').first()
  const pane = page.locator('[data-testid="sfc-editor"]:visible .react-flow__pane')
  const paneBox = await pane.boundingBox()
  if (!paneBox) throw new Error('no pane')
  const empty = { x: paneBox.x + paneBox.width - 120, y: paneBox.y + paneBox.height - 120 }
  await page.mouse.click(empty.x, empty.y, { button: 'right' })
  await expect(page.getByTestId('radial-menu')).toBeVisible()
  await shot(page, '02-radial-menu')
  await page.getByTestId('radial-menu-item-action').click({ force: true })
  await page.mouse.move(empty.x - 40, empty.y - 40)
  await shot(page, '03-action-targets')

  // A click away from every target is refused and adds nothing.
  await page.mouse.click(empty.x, empty.y)
  await expect(page.getByText('An action cannot go here', { exact: true })).toBeVisible()
  await expect(chart.locator('[data-sfc-element="action"]')).toHaveCount(0)

  const fillingPoint = await centre(filling)
  await page.mouse.move(fillingPoint.x, fillingPoint.y)
  await page.mouse.click(fillingPoint.x, fillingPoint.y)
  await page.keyboard.type('InletValve')
  await page.keyboard.press('Enter')
  const action = chart.locator('[data-sfc-element="action"]')
  await expect(action).toHaveCount(1)
  await expect(action).toHaveAttribute('data-sfc-action-type', 'variable')
  // The name did not exist: typing it created the variable.
  await expect(page.locator('table:visible').getByText('InletValve', { exact: true })).toBeVisible()

  // The qualifier list, then the action dialog on a double click: an inline action grows with its code.
  await action.locator('rect').first().click()
  await expect(page.getByTestId('sfc-option-menu')).toBeVisible()
  await shot(page, '03b-qualifier-menu')
  await page.mouse.click(paneBox.x + 30, paneBox.y + 30)
  const narrow = (await action.locator('rect').nth(1).boundingBox())?.width ?? 0
  await expect(page.getByTestId('sfc-option-menu')).toHaveCount(0)
  await action.locator('text').last().dblclick()
  const actionDialog = page.getByTestId('sfc-action-dialog')
  await actionDialog.getByTestId('sfc-variable-picker').locator('button').click()
  await expect(page.getByRole('option', { name: 'InletValve' })).toBeVisible()
  await shot(page, '03c-variable-picker')
  // The list takes the keyboard a moment after it shows; Escape is pressed until it has closed.
  await expect(async () => {
    await page.keyboard.press('Escape')
    await expect(page.getByRole('option', { name: 'InletValve' })).toHaveCount(0, { timeout: 1000 })
  }).toPass({ timeout: 15_000 })
  await actionDialog.getByText('Inline', { exact: true }).click()
  await actionDialog.locator('input.font-mono').first().fill('BatchCount := BatchCount + 1; Dosing := TRUE;')
  await shot(page, '03d-action-dialog')
  await actionDialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(action).toHaveAttribute('data-sfc-action-type', 'inline')
  expect((await action.locator('rect').nth(1).boundingBox())?.width ?? 0).toBeGreaterThan(narrow)

  const fitView = page.locator('[data-testid="sfc-editor"]:visible .react-flow__controls-fitview')
  await fitView.click()

  // Shortcut: an alternative branch on a transition.
  await page.keyboard.press(`${MOD}+Digit4`)
  const secondTransition = await centre(transitions.nth(1).locator('rect'))
  await page.mouse.move(secondTransition.x, secondTransition.y)
  await shot(page, '04-alternative-targets')
  await page.mouse.click(secondTransition.x, secondTransition.y)
  await page.keyboard.type('AbortRequest')
  await page.keyboard.press('Enter')
  await expect(transitions).toHaveCount(4)

  await expect(chart.locator('[data-sfc-name="AbortRequest"]')).toHaveCount(1)
  await fitView.click()

  // Toolbox drag: a parallel branch on a step; the initial step refuses it.
  const parallelTool = page.getByLabel('Parallel Branch')
  const mixing = chart.locator('[data-sfc-name="Mixing"] rect').first()
  await parallelTool.locator('[draggable="true"]').dragTo(mixing, { targetPosition: { x: 8, y: 8 } })
  await shot(page, '04b-after-drop')
  await expect(chart.locator('input')).toBeVisible()
  await page.keyboard.type('Heating')
  await page.keyboard.press('Enter')
  await expect(steps).toHaveCount(4)

  // A double click on a branch sets how many branches it has; one on a transition sets its type.
  await chart
    .locator('[data-sfc-rail="top"]')
    .last()
    .locator('rect')
    .dblclick({ position: { x: 6, y: 6 } })
  const branchDialog = page.getByTestId('sfc-branch-dialog')
  await branchDialog.locator('input[type="number"]').fill('4')
  await shot(page, '04c-branch-dialog')
  await branchDialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(steps).toHaveCount(6)
  await fitView.click()

  await transitions.first().locator('rect').dblclick()
  const transitionDialog = page.getByTestId('sfc-transition-dialog')
  await transitionDialog.getByText('Transition block', { exact: true }).click()
  await transitionDialog.getByTestId('sfc-transition-block-picker').locator('button').click()
  await shot(page, '04d-transition-block-picker')
  await page.getByRole('option', { name: 'TankIsFull' }).click()
  await shot(page, '04e-transition-dialog')
  await transitionDialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(transitions.first()).toHaveAttribute('data-sfc-transition-type', 'block')

  const init = chart.locator('[data-sfc-name="Init"] rect').first()
  await parallelTool.locator('[draggable="true"]').dragTo(init, { targetPosition: { x: 8, y: 8 } })
  await expect(page.getByText('A parallel branch cannot go here', { exact: true })).toBeVisible()
  await expect(steps).toHaveCount(6)
  await page.keyboard.press('Escape')
  await fitView.click()
  await shot(page, '05-chart')

  // The view zooms and pans freely.
  const viewport = page.locator('[data-testid="sfc-editor"]:visible .react-flow__viewport')
  const before = await viewport.getAttribute('style')
  await page.mouse.move(empty.x, empty.y)
  await page.mouse.wheel(0, 400)
  await page.mouse.down()
  await page.mouse.move(empty.x - 200, empty.y - 120, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => viewport.getAttribute('style')).not.toBe(before)
  await shot(page, '06-zoomed-and-panned')

  // Saved, the SFC POU is a folder: its chart as text, and one file per block with no declarations.
  const folder = join(project.path, 'pous', 'programs', 'Sequence')
  const chartFile = join(folder, 'Sequence.sfc')
  await saveProject(editor.app)
  await expect.poll(() => existsSync(chartFile), { timeout: 20_000 }).toBe(true)
  const saved = readFileSync(chartFile, 'utf8')
  expect(saved).toMatch(/^PROGRAM Sequence\n {2}VAR\n[\s\S]*END_VAR\n\nINITIAL_STEP Init\nTRANSITION TankIsFull\(\)\n/)
  expect(saved).toContain('\nPARALLEL\n  BRANCH\n    STEP Mixing\n')
  expect(saved).toMatch(/\nJUMP Init\n\nEND_PROGRAM$/)
  expect(readFileSync(join(folder, 'TankIsFull.st'), 'utf8')).toBe(
    "{attribute 'sfc_parent' := 'Sequence'}\nTRANSITION TankIsFull\n\nTankIsFull := TRUE;\n\nEND_TRANSITION",
  )
  expect(readFileSync(join(folder, 'FillTank.ld'), 'utf8')).toMatch(
    /^\{attribute 'sfc_parent' := 'Sequence'\}\nACTION FillTank\n\n\{[\s\S]*\}\n\nEND_ACTION$/,
  )
  expect(existsSync(join(project.path, 'pous', 'function-blocks', 'FillTank.ld'))).toBe(false)
  if (SHOTS) writeFileSync(join(SHOTS, 'Sequence.sfc'), saved)

  // The chart file is edited outside the editor, and the project opened again from the disk.
  const edited = saved.replace('STEP Filling', 'STEP Loading\n  N InletValve\n  P { Count := Count + 1; }')
  expect(edited).not.toBe(saved)
  writeFileSync(chartFile, edited)
  await editor.app.evaluate(({ BrowserWindow }, projectPath) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    win?.webContents.send('project:open-recent-accelerator', projectPath)
  }, project.path)
  await expect(chart).toHaveCount(0, { timeout: 30_000 })
  await expect(tree.getByTestId('project-tree-sfc-transition-block')).toContainText('TankIsFull')
  await expect(tree.getByTestId('project-tree-sfc-action-block')).toContainText('FillTank')
  await tree.locator('li').filter({ hasText: 'Sequence' }).last().click()
  await expect(chart).toBeVisible()
  await expect(steps).toHaveCount(6)
  await expect(chart.locator('[data-sfc-name="Loading"]')).toHaveCount(1)
  await expect(chart.locator('[data-sfc-name="Filling"]')).toHaveCount(0)
  await expect(transitions.first()).toHaveAttribute('data-sfc-transition-type', 'block')
  await fitView.click()
  await shot(page, '07-opened-from-disk')
  await tree.getByTestId('project-tree-sfc-transition-block').click()
  await expect(page.locator('.monaco-editor:visible .view-lines:visible').first()).toContainText('TankIsFull := TRUE;')

  // Saved again, the blocks come back byte for byte and the chart's step variables follow its steps.
  rmSync(folder, { recursive: true })
  await saveProject(editor.app)
  await expect.poll(() => existsSync(chartFile), { timeout: 20_000 }).toBe(true)
  await expect.poll(() => existsSync(join(folder, 'FillTank.ld')), { timeout: 20_000 }).toBe(true)
  const followed = edited
    .replace('    Filling : SFC_STEP;\n', '')
    .replace('    Step1 : SFC_STEP;\n', '    Step1 : SFC_STEP;\n    Loading : SFC_STEP;\n')
  expect(followed).not.toBe(edited)
  expect(readFileSync(chartFile, 'utf8')).toBe(followed)
  expect(readFileSync(join(folder, 'TankIsFull.st'), 'utf8')).toBe(
    "{attribute 'sfc_parent' := 'Sequence'}\nTRANSITION TankIsFull\n\nTankIsFull := TRUE;\n\nEND_TRANSITION",
  )

  // A block file changed outside the editor shows in its open tab.
  const blockCode = page.locator('.monaco-editor:visible .view-lines:visible').first()
  await expect(blockCode).toContainText('TankIsFull := TRUE;')
  writeFileSync(join(folder, 'TankIsFull.st'), 'TRANSITION TankIsFull\n\nTankIsFull := Level > 90;\n\nEND_TRANSITION')
  await expect(blockCode).toContainText('TankIsFull := Level > 90;', { timeout: 30_000 })

  // Renamed in the tree, a block keeps its place in the chart.
  const blockLeaf = tree.getByTestId('project-tree-sfc-transition-block')
  await blockLeaf.hover()
  await blockLeaf.locator('button').click()
  await page.getByText('Rename', { exact: true }).click()
  await page.keyboard.insertText('LevelReached')
  await page.keyboard.press('Enter')
  await expect(blockLeaf).toContainText('LevelReached')
  await tree.locator('li').filter({ hasText: 'Sequence' }).last().click()
  await expect(chart).toBeVisible()
  await expect(transitions.first()).toContainText('LevelReached')
  await saveProject(editor.app)
  await expect.poll(() => existsSync(join(folder, 'LevelReached.st')), { timeout: 20_000 }).toBe(true)
  expect(existsSync(join(folder, 'TankIsFull.st'))).toBe(false)
  expect(readFileSync(chartFile, 'utf8')).toContain('\nTRANSITION LevelReached()\n')

  // The chart file changed outside the editor is drawn again, with the chart open.
  await expect(chart.locator('[data-sfc-name="Loading"]')).toHaveCount(1)
  writeFileSync(chartFile, readFileSync(chartFile, 'utf8').replace('STEP Loading', 'STEP Charging'))
  await expect(chart.locator('[data-sfc-name="Charging"]')).toHaveCount(1, { timeout: 30_000 })
  await expect(chart.locator('[data-sfc-name="Loading"]')).toHaveCount(0)
  await expect(tree.getByTestId('project-tree-sfc-transition-block')).toContainText('LevelReached')

  // Renamed, the POU moves to a folder of its new name and the old one is gone.
  const sequenceLeaf = tree.locator('li').filter({ hasText: 'Sequence' }).last()
  await sequenceLeaf.hover()
  await sequenceLeaf.locator('button').first().click()
  await page.getByText('Rename', { exact: true }).click()
  await page.keyboard.insertText('Batch')
  await page.keyboard.press('Enter')
  await saveProject(editor.app)
  const moved = join(project.path, 'pous', 'programs', 'Batch')
  await expect.poll(() => existsSync(join(moved, 'Batch.sfc')), { timeout: 20_000 }).toBe(true)
  expect(readFileSync(join(moved, 'LevelReached.st'), 'utf8')).toContain(
    "{attribute 'sfc_parent' := 'Batch'}\nTRANSITION LevelReached\n",
  )
  expect(existsSync(join(moved, 'FillTank.ld'))).toBe(true)
  await expect.poll(() => existsSync(folder), { timeout: 20_000 }).toBe(false)
})
