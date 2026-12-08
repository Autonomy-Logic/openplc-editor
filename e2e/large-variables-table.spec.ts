import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Locator, type Page, test } from '@playwright/test'
import { z } from 'zod'

import { launchEditor, openNewProject, type EditorSession } from './helpers/editor-session'
import { RendererErrors, saveProject, shutdown } from './helpers/electron-editor'
import {
  jsonVariable,
  type LocatedIoProject,
  RUNTIME_V4,
  writeLocatedIoProject,
  writeProject,
} from './helpers/large-project'

test.describe.configure({ mode: 'serial' })

const MB = 1024 * 1024
const HEAP_LIMIT_MB = 500
const OPEN_32K_LIMIT_MS = 30000
/** Rows a virtualized table may mount: the rows on screen plus 20 rows of overscan on each side. */
const MOUNTED_ROWS_LIMIT = 80

let session: EditorSession
let errors: RendererErrors
let crashed = false
let io8k: LocatedIoProject
let opened8k: string

/** The variables table on screen: a POU's, a global variable list's or the resource's. */
const variablesTable = (page: Page): Locator =>
  page.getByLabel('Variables table', { exact: true }).filter({ visible: true }).first()

/** The variable row numbered `position` in the table's "#" column, once mounted. */
const rowAt = (page: Page, position: number): Locator =>
  variablesTable(page).locator(`xpath=.//tr[@aria-label="Table row"][td[1][normalize-space()="${position}"]]`)

/** The text of the name cell, the second cell of a variable row. */
const nameOf = (row: Locator): Promise<string> => row.getByLabel('Table cell').nth(1).innerText()

/** Row numbers, as the "#" column shows them, and names of the variable rows the table has mounted. */
const mountedRows = (page: Page): Promise<Array<{ position: number; name: string }>> =>
  variablesTable(page)
    .locator('tbody > tr[aria-label="Table row"]')
    .evaluateAll((rows) =>
      rows.map((row) => ({
        position: Number(row.children[0]?.textContent?.trim()),
        name: row.children[1]?.textContent?.trim() ?? '',
      })),
    )

/** Scrolls the element that scrolls the table so the row at `position` is at its top, and waits until it is mounted. */
async function scrollToRow(page: Page, position: number): Promise<void> {
  await variablesTable(page).evaluate((table, position) => {
    let scroller = table.parentElement
    while (
      scroller &&
      !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
    )
      scroller = scroller.parentElement
    const first = table.querySelector('tbody > tr[aria-label="Table row"]')
    if (!scroller || !first) throw new Error('the table has no scrolling ancestor or no rows')
    const rowHeight = first.getBoundingClientRect().height
    const firstTop = first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    scroller.scrollTop = firstTop + (position - Number(first.children[0]?.textContent?.trim())) * rowHeight
  }, position)
  await expect(rowAt(page, position)).toBeVisible()
}

/** True when `row` lies wholly inside the viewport of the element that scrolls the table. */
const rowInView = (row: Locator): Promise<boolean> =>
  row.evaluate((element) => {
    let scroller = element.parentElement
    while (
      scroller &&
      !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
    )
      scroller = scroller.parentElement
    if (!scroller) return false
    const box = element.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1
  })

/** Index of the column headed `header` in the open table. */
async function columnIndex(page: Page, header: string): Promise<number> {
  const headers = await variablesTable(page).locator('thead th').allInnerTexts()
  const index = headers.findIndex((text) => text.trim() === header)
  expect(index, `the table has no ${header} column`).toBeGreaterThan(0)
  return index
}

/** Selects the row at `position`, types `value` into its `header` cell and leaves the cell, which commits it. */
async function editCell(page: Page, position: number, header: string, value: string): Promise<void> {
  const cells = rowAt(page, position).getByLabel('Table cell')
  await cells.nth(0).click()
  const cell = cells.nth(await columnIndex(page, header))
  await cell.click()
  await cell.locator('input').fill(value)
  await cell.locator('input').press('Tab')
  await expect(cell).toHaveText(value)
}

/** Every mounted row shows the variable `names` holds at its position, numbered with that position. */
async function expectRowsInOrder(page: Page, names: string[]): Promise<void> {
  const rows = await mountedRows(page)
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.length).toBeLessThanOrEqual(MOUNTED_ROWS_LIMIT)
  for (const row of rows) expect(row).toEqual({ position: row.position, name: names[row.position] })
  expect(rows.map((row) => row.position)).toEqual(rows.map((_, i) => rows[0].position + i))
}

/** Turns the mouse wheel down over the table, the way a user scrolls, and expects rows further down to mount. */
async function expectWheelScrolls(page: Page): Promise<void> {
  const box = await variablesTable(page).boundingBox()
  if (!box) throw new Error('the table is not on screen')
  const before = (await mountedRows(page)).at(-1)?.position ?? 0
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 120))
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, 2000)
        return (await mountedRows(page)).at(-1)?.position ?? 0
      },
      { message: 'the mouse wheel does not scroll the table to rows past the first ones mounted', timeout: 10000 },
    )
    .toBeGreaterThan(before + 20)
}

const savedVariableSchema = z.object({ name: z.string(), initialValue: z.unknown().optional() }).passthrough()
const savedResourceSchema = z.object({
  resource: z.object({ globalVariables: z.array(savedVariableSchema) }).passthrough(),
})
const savedProjectSchema = z.object({
  data: z
    .object({
      globalVariableLists: z.array(z.object({ name: z.string(), variables: z.array(savedVariableSchema) })).optional(),
      configuration: savedResourceSchema.optional(),
      configurations: savedResourceSchema.optional(),
      debugVariables: z
        .object({ pous: z.record(z.string(), z.array(z.string())) })
        .passthrough()
        .optional(),
    })
    .passthrough(),
})

/** The renderer's live JS heap after a forced garbage collection, in MB. */
async function heapAfterGcMb(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('HeapProfiler.collectGarbage')
    const usage = await cdp.send('Runtime.getHeapUsage')
    return Math.round(usage.usedSize / MB)
  } finally {
    await cdp.detach()
  }
}

/** The text of `file` once it matches `pattern`, waiting for the save to write it. */
async function savedText(file: string, pattern: RegExp): Promise<string> {
  let text = ''
  await expect
    .poll(
      () => {
        try {
          text = readFileSync(file, 'utf8')
        } catch {
          text = ''
        }
        return pattern.test(text)
      },
      { timeout: 30000, message: `${file} never matched ${pattern}` },
    )
    .toBe(true)
  return text
}

test.beforeAll(async () => {
  io8k = writeLocatedIoProject('io-8k', 4, 512, 512)
  session = await launchEditor('large-variables-table')
  errors = new RendererErrors(session.page)
  session.page.on('crash', () => {
    crashed = true
  })
})

test.afterAll(async () => {
  if (session) await shutdown(session.app)
})

test('a program of 8,192 located variables bound to 8,192 Modbus points opens with its table and code, under 500 MB of heap', async () => {
  test.setTimeout(300000)
  const { page } = session
  expect(io8k.variables).toHaveLength(8192)

  opened8k = (await openNewProject(session, io8k.path, 'io-8k')).path
  await page.getByText('main', { exact: true }).first().click()
  await errors.waitFor(rowAt(page, 0), 120000)
  expect(await nameOf(rowAt(page, 0))).toBe('di_0_0')
  await errors.waitFor(page.locator('.monaco-editor .view-line').filter({ hasText: /do_0_0\s:=\sNOT\sdi_0_0;/ }), 60000)

  const heapMb = await heapAfterGcMb(page)
  test.info().annotations.push({ type: 'heap-after-gc-mb', description: String(heapMb) })
  console.log(`Renderer heap after GC, 8,192 variables open: ${heapMb} MB`)
  expect(heapMb).toBeLessThan(HEAP_LIMIT_MB)
  expect(crashed).toBe(false)
  expect(errors.messages).toEqual([])
})

test('the program table mounts only the rows near its viewport and shows every variable in order while scrolling', async () => {
  const { page } = session
  await expectRowsInOrder(page, io8k.variables)
  for (const position of [4096, 8191 - 3, 1234]) {
    await scrollToRow(page, position)
    await expectRowsInOrder(page, io8k.variables)
  }
  await scrollToRow(page, 8191 - 3)
  expect(await nameOf(rowAt(page, 8191))).toBe(io8k.variables[8191])
  expect(errors.messages).toEqual([])
})

test('in the 8,192-variable table, editing, selecting, keyboard moves and the debug column act on the right variable', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  const container = page.getByLabel('Variables editor table container').filter({ visible: true }).first()

  await scrollToRow(page, 6000)
  const debugged = io8k.variables[6000]
  await rowAt(page, 6000).getByRole('button', { name: 'Toggle debug for this variable' }).click()

  const edited = io8k.variables[6002]
  await editCell(page, 6002, 'Initial Value', 'TRUE')
  expect(await nameOf(rowAt(page, 6002))).toBe(edited)

  const rows = await mountedRows(page)
  const lastInView = Math.max(
    ...(await Promise.all(rows.map(async (row) => ((await rowInView(rowAt(page, row.position))) ? row.position : -1)))),
  )
  const moved = io8k.variables[lastInView]
  await rowAt(page, lastInView).getByLabel('Table cell').nth(0).click()
  await container.focus()
  for (let step = 1; step <= 3; step++) {
    await container.press('Alt+ArrowDown')
    await expect(rowAt(page, lastInView + step)).toBeVisible()
    expect(await nameOf(rowAt(page, lastInView + step))).toBe(moved)
  }
  expect(await rowInView(rowAt(page, lastInView + 3))).toBe(true)
  expect(await nameOf(rowAt(page, lastInView))).toBe(io8k.variables[lastInView + 1])

  await saveProject(app)
  const main = await savedText(
    join(opened8k, 'pous', 'programs', 'main.st'),
    new RegExp(`\\b${edited}\\s*:\\s*\\w+\\s+AT\\s+%[\\w.]+\\s*:=\\s*TRUE;`),
  )
  const declared = [...main.matchAll(/^\s+(\w+)\s*:\s*\w+\s+AT\s/gm)].map((match) => match[1])
  const expected = [...io8k.variables]
  expected.splice(lastInView, 1)
  expected.splice(lastInView + 3, 0, moved)
  expect(declared).toEqual(expected)
  const saved = savedProjectSchema.parse(
    JSON.parse(await savedText(join(opened8k, 'project.json'), new RegExp(`"${debugged}"`))),
  )
  expect(saved.data.debugVariables?.pous.main).toEqual([debugged])
  expect(errors.messages).toEqual([])
})

test('in the 8,192-variable table, a cell draft survives scrolling away, and Alt+ArrowUp keeps the moved row below the header', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  const container = page.getByLabel('Variables editor table container').filter({ visible: true }).first()

  await scrollToRow(page, 3000)
  const cells = rowAt(page, 3000).getByLabel('Table cell')
  await cells.nth(0).click()
  const cell = cells.nth(await columnIndex(page, 'Initial Value'))
  await cell.click()
  await cell.locator('input').fill('FALSE')
  const box = await rowAt(page, 3000).getByLabel('Table cell').nth(0).boundingBox()
  if (!box) throw new Error('the edited row is not on screen')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, 2000)
        return (await mountedRows(page)).at(-1)?.position ?? 0
      },
      { message: 'the mouse wheel does not scroll the table away from the edited row', timeout: 10000 },
    )
    .toBeGreaterThan(3200)
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, -2000)
        return rowInView(rowAt(page, 3000))
      },
      { message: 'the mouse wheel does not scroll back to the edited row', timeout: 10000 },
    )
    .toBe(true)
  await expect(cell.locator('input')).toHaveValue('FALSE')
  await cell.locator('input').press('Tab')
  await expect(cell).toHaveText('FALSE')

  await scrollToRow(page, 5000)
  const moved = io8k.variables[5001]
  await rowAt(page, 5001).getByLabel('Table cell').nth(0).click()
  await container.focus()
  await container.press('Alt+ArrowUp')
  await expect(rowAt(page, 5000)).toBeVisible()
  expect(await nameOf(rowAt(page, 5000))).toBe(moved)
  const header = await variablesTable(page).locator('thead').boundingBox()
  const movedRow = await rowAt(page, 5000).boundingBox()
  expect(movedRow && header ? movedRow.y >= header.y + header.height - 1 : false).toBe(true)
  await container.press('Alt+ArrowDown')
  expect(await nameOf(rowAt(page, 5001))).toBe(moved)

  await saveProject(app)
  await savedText(
    join(opened8k, 'pous', 'programs', 'main.st'),
    new RegExp(`\\b${io8k.variables[3000]}\\s*:\\s*\\w+\\s+AT\\s+%[\\w.]+\\s*:=\\s*FALSE;`),
  )
  expect(errors.messages).toEqual([])
})

test('a program of 32,768 located variables bound to 32,768 Modbus points opens with its table within 30 s', async () => {
  test.setTimeout(300000)
  const io32k = writeLocatedIoProject('io-32k', 8, 1024, 1024)
  expect(io32k.variables).toHaveLength(32768)
  const fresh = await launchEditor('large-variables-table-32k')
  try {
    const freshErrors = new RendererErrors(fresh.page)
    const started = Date.now()
    await openNewProject(fresh, io32k.path, 'io-32k')
    await fresh.page.getByText('main', { exact: true }).first().click()
    await freshErrors.waitFor(rowAt(fresh.page, 0), 120000)
    const elapsed = Date.now() - started
    test.info().annotations.push({ type: 'open-32k-ms', description: String(elapsed) })
    console.log(`32,768 located variables: project and program table open in ${elapsed} ms`)
    expect(await nameOf(rowAt(fresh.page, 0))).toBe('di_0_0')
    expect(elapsed).toBeLessThan(OPEN_32K_LIMIT_MS)
    expect(freshErrors.messages).toEqual([])
  } finally {
    await shutdown(fresh.app)
  }
})

const GLOBALS = 3000
const listNames = Array.from({ length: GLOBALS }, (_, i) => `plant_${i}`)
const resourceNames = Array.from({ length: GLOBALS }, (_, i) => `res_${i}`)
let globalsProject: string | undefined

/** Opens, once per worker, a project with a global variable list `Plant` and resource globals of 3,000 variables each. */
async function openGlobalsProject(): Promise<string> {
  if (globalsProject) return globalsProject
  const path = writeProject({
    name: 'globals-3k',
    board: RUNTIME_V4,
    pous: {
      'programs/main.st': 'PROGRAM main\n  VAR\n    scans : UDINT;\n  END_VAR\n\nscans := scans + 1;\n\nEND_PROGRAM\n',
    },
    instances: [['instance0', 'main']],
    globalVariableLists: [{ name: 'Plant', variables: listNames.map((name) => jsonVariable(name, 'INT', 'global')) }],
    globalVariables: resourceNames.map((name) => jsonVariable(name, 'INT')),
  })
  globalsProject = (await openNewProject(session, path, 'globals-3k')).path
  return globalsProject
}

/** Opens `entry` from the project explorer, then checks that the mouse wheel scrolls it and the order of its rows at the top, middle and end, and sets the initial value of row `edited` to 42. */
async function scrollAndEditGlobals(page: Page, entry: string, names: string[], edited: number): Promise<void> {
  await page.getByText(entry, { exact: true }).first().click()
  await errors.waitFor(rowAt(page, 0), 60000)
  await expectRowsInOrder(page, names)
  await expectWheelScrolls(page)
  await expectRowsInOrder(page, names)
  for (const position of [GLOBALS / 2, GLOBALS - 3, edited]) {
    await scrollToRow(page, position)
    await expectRowsInOrder(page, names)
  }
  await editCell(page, edited, 'Initial Value', '42')
  expect(await nameOf(rowAt(page, edited))).toBe(names[edited])
}

/** Names of the variables in `variables` whose initial value is 42. */
const set42 = (variables: Array<{ name: string; initialValue?: unknown }>): string[] =>
  variables.filter((variable) => variable.initialValue === '42').map((variable) => variable.name)

test('resource globals of 3,000 variables scroll in order with the mouse wheel and save an edit to the right variable', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  const opened = await openGlobalsProject()
  await scrollAndEditGlobals(page, 'Resource', resourceNames, 2700)

  await saveProject(app)
  const saved = savedProjectSchema.parse(
    JSON.parse(await savedText(join(opened, 'project.json'), /"initialValue":\s*"42"/)),
  )
  const resource = (saved.data.configuration ?? saved.data.configurations)?.resource
  expect(set42(resource?.globalVariables ?? [])).toEqual([resourceNames[2700]])
  expect(errors.messages).toEqual([])
})

test('a global variable list of 3,000 variables scrolls in order with the mouse wheel and saves an edit to the right variable', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  const opened = await openGlobalsProject()
  await scrollAndEditGlobals(page, 'Plant', listNames, 2500)

  await saveProject(app)
  const saved = savedProjectSchema.parse(
    JSON.parse(
      await savedText(join(opened, 'project.json'), /"plant_2500",[^{}]*{[^{}]*}[^{}]*"initialValue":\s*"42"/),
    ),
  )
  const list = saved.data.globalVariableLists?.find((entry) => entry.name === 'Plant')
  expect(set42(list?.variables ?? [])).toEqual([listNames[2500]])
  expect(errors.messages).toEqual([])
})
