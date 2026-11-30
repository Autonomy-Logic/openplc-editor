/**
 * Ladder debug colours for members of globals: a contact or coil bound to a member of a resource global
 * (`Motor1.Running`, through VAR_EXTERNAL) or of a global variable list (`Equipment.Motor2.Running`, undeclared in the
 * POU) is drawn in the energized colour while the PLC holds it TRUE, the same colour as a local TRUE contact.
 *
 * The fixture seals both members in from locals that start TRUE. Play builds and runs it on the OpenPLC Simulator and
 * connects the debugger. Running needs a production build; see "Electron e2e" in CLAUDE.md.
 */
import { join } from 'node:path'

import { expect, type Locator, type Page } from '@playwright/test'

import { waitForApp, waitForText } from './helpers/app-console'
import { openNewProject, test } from './helpers/editor-session'

const FIXTURE = join(__dirname, 'fixtures', 'ld-debug-globals')

const LOCAL_TRUE = 'CONTACT_bbff3391-a137-4368-a9c2-0ec0d27fcc53'
const GLOBAL_MEMBER = {
  contact: 'CONTACT_dac6c7d3-b51f-44d0-8d3e-657a490285e2',
  coil: 'COIL_166fbbd6-745a-494c-8e08-e1c5c68ee4c9',
}
const GVL_MEMBER = {
  contact: 'CONTACT_4e64d7ae-f1b4-4475-a012-9beba11f51d4',
  coil: 'COIL_aa493c41-9175-4031-b549-ca45e75ee930',
}

const node = (page: Page, id: string): Locator => page.locator(`.react-flow__node[data-id="${id}"]`)

/** The stroke the element's symbol is drawn with, which is its debug colour. */
const symbolStroke = (page: Page, id: string): Promise<string | null> =>
  node(page, id).locator('svg path, svg line').first().getAttribute('stroke')

test('contacts and coils on members of globals and global variable lists light while TRUE', async ({ editor }) => {
  test.setTimeout(180000)
  const { page } = editor
  await openNewProject(editor, FIXTURE, 'ld-debug-globals')

  await page.getByText('main', { exact: true }).first().click()
  await expect(node(page, GLOBAL_MEMBER.contact)).toBeVisible({ timeout: 20000 })
  const idle = await symbolStroke(page, LOCAL_TRUE)
  expect(idle).not.toBeNull()

  await page.getByRole('button', { name: 'Play' }).click({ timeout: 60000 })
  await page.getByRole('tab', { name: 'Console' }).click()
  await waitForText(page, /Debugger connected\./, { timeout: 120000, message: 'the debugger never connected' })

  await waitForApp(page, async () => (await symbolStroke(page, LOCAL_TRUE)) !== idle, {
    timeout: 30000,
    message: 'the local TRUE contact never lit',
  })
  const on = await symbolStroke(page, LOCAL_TRUE)

  for (const id of [GLOBAL_MEMBER.contact, GLOBAL_MEMBER.coil, GVL_MEMBER.contact, GVL_MEMBER.coil]) {
    await expect.poll(() => symbolStroke(page, id), { timeout: 15000, message: `${id} is not lit` }).toBe(on)
  }

  await page.getByRole('button', { name: 'Play' }).click()
})
