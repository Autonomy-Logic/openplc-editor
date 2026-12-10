/**
 * The Ladder delete keys, built through the editor's UI: Delete removes only the selected element, Ctrl+Delete
 * (Cmd+Backspace on macOS) asks to delete the selected rung, and with Shift the key is left to Edit > Delete POU.
 *
 * Run against a production build (see "Electron e2e" in CLAUDE.md):
 * `npx playwright test e2e/ld-rung-delete-shortcut.spec.ts --workers=1`
 */
import { expect, type Locator, type Page, test } from '@playwright/test'

import { freshDirectory, freshProfile } from './helpers/editor-session'
import { shutdown } from './helpers/electron-editor'
import { addLdProgram, createProject, type DropStep, LadderBuilder, launchOn, treeLeaf } from './helpers/ladder-builder'

const IS_MAC = process.platform === 'darwin'
const RUNG_DELETE = IS_MAC ? 'Meta+Backspace' : 'Control+Delete'
const POU_DELETE = IS_MAC ? 'Meta+Shift+Backspace' : 'Control+Shift+Delete'
const POU_DELETE_ACCELERATOR = IS_MAC ? 'Cmd+Shift+Backspace' : 'Ctrl+Shift+delete'

const contact = (as: string, at: DropStep['at']): DropStep => ({ drop: 'contact', at, as, name: as })
const coil = (as: string, at: DropStep['at']): DropStep => ({ drop: 'coil', at, as, name: as })

/** A contact pair and a coil: a -> b -> q. */
const rungSteps = (prefix: string): DropStep[] => [
  contact(`${prefix}a`, { rail: 'left' }),
  contact(`${prefix}b`, { right: `${prefix}a` }),
  coil(`${prefix}q`, { right: `${prefix}b` }),
]

const rungs = (page: Page): Locator => page.locator('[aria-label="Rung container"]').filter({ visible: true })

const contacts = (rung: Locator): Locator => rung.locator('.react-flow__node-contact')

const confirmation = (page: Page): Locator => page.getByText('Are you sure you want to delete this item?')

/** Selects the `index`th contact of `rung` with a click and waits until it is the selected node. */
async function selectContact(rung: Locator, index: number): Promise<Locator> {
  const node = contacts(rung).nth(index)
  await node.click()
  await expect(node).toHaveClass(/\bselected\b/)
  return node
}

/** Answers the open delete confirmation with `choice`. */
async function answer(page: Page, choice: 'Delete' | 'Cancel'): Promise<void> {
  await expect(confirmation(page)).toBeVisible()
  await page.getByRole('button', { name: choice, exact: true }).filter({ visible: true }).last().click()
  await expect(confirmation(page)).toHaveCount(0)
}

test('Ladder delete keys: element, rung, and Delete POU with Shift', async () => {
  test.setTimeout(180_000)
  const session = await launchOn(freshProfile('ld-rung-delete'))
  const { app, page } = session
  try {
    await createProject(session, freshDirectory('ld-rung-delete'), 'ld-rung-delete')
    const builder = new LadderBuilder(page)
    await builder.buildRung({ comment: 'first', steps: rungSteps('') }, 'main')
    await builder.buildRung({ comment: 'second', steps: rungSteps('s') }, 'main')
    await expect(rungs(page)).toHaveCount(2)
    const first = rungs(page).nth(0)

    await test.step('Delete alone removes only the selected element', async () => {
      await selectContact(first, 0)
      await page.keyboard.press('Delete')
      await expect(contacts(first)).toHaveCount(1)
      await expect(confirmation(page)).toHaveCount(0)
      await expect(rungs(page)).toHaveCount(2)
    })

    await test.step(`${RUNG_DELETE} on an element asks to delete its rung and keeps the element`, async () => {
      await selectContact(first, 0)
      await page.keyboard.press(RUNG_DELETE)
      await answer(page, 'Cancel')
      await expect(contacts(first)).toHaveCount(1)
      await expect(rungs(page)).toHaveCount(2)
    })

    await test.step(`${RUNG_DELETE} on a rung selected from its number deletes that rung`, async () => {
      await rungs(page).nth(1).locator('[aria-label="Rung gutter"]').click()
      await page.keyboard.press(RUNG_DELETE)
      await answer(page, 'Delete')
      await expect(rungs(page)).toHaveCount(1)
      await expect(contacts(first)).toHaveCount(1)
    })

    await test.step(`${POU_DELETE} is not taken by the Ladder canvas`, async () => {
      await selectContact(first, 0)
      await page.keyboard.press(POU_DELETE)
      await expect(confirmation(page)).toHaveCount(0)
      await expect(contacts(first)).toHaveCount(1)
      await expect(rungs(page)).toHaveCount(1)
    })

    await test.step(`Edit > Delete POU carries ${POU_DELETE_ACCELERATOR} and deletes the open POU`, async () => {
      await addLdProgram(session, 'spare')
      await builder.buildRung({ comment: 'spare rung', steps: rungSteps('p') }, 'spare')
      await selectContact(rungs(page).nth(0), 0)
      const item = await app.evaluate(({ Menu }, accelerator) => {
        const items = Menu.getApplicationMenu()?.items.flatMap((entry) => entry.submenu?.items ?? []) ?? []
        const found = items.find((entry) => entry.accelerator === accelerator)
        if (found?.enabled !== true) return null
        found.click()
        return found.label
      }, POU_DELETE_ACCELERATOR)
      expect(item, `no enabled menu item has the accelerator ${POU_DELETE_ACCELERATOR}`).toBe('Delete Pou/Datatype')
      await answer(page, 'Delete')
      await expect(treeLeaf(page, 'spare')).toHaveCount(0)
      await expect(treeLeaf(page, 'main')).not.toHaveCount(0)
    })
  } catch (error) {
    await page.screenshot({ path: test.info().outputPath('failure.png') }).catch(() => undefined)
    throw error
  } finally {
    await shutdown(app)
  }
})
