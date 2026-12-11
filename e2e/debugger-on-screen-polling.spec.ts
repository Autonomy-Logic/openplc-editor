import { expect, type Locator, type Page, test } from '@playwright/test'

import { waitForApp } from './helpers/app-console'
import {
  EXTERNAL_VALUE,
  FBD_CELLS,
  fbdNotId,
  LD_RUNGS,
  SEQ_LENGTH,
  SOURCE_VARIABLES,
  writeDebugProject,
} from './helpers/debug-project'
import { pollWindow, readDebugMapPaths, recordPolledIndexes } from './helpers/debug-polling'
import { type EditorSession, launchEditor, openNewProject } from './helpers/editor-session'
import { RendererErrors, shutdown } from './helpers/electron-editor'
import { SIMULATOR } from './helpers/large-project'

test.describe.configure({ mode: 'serial' })

/** Height of one debugger panel row, in pixels. */
const PANEL_ROW = 20
/** Rows the panel mounts beyond each edge of its viewport. */
const PANEL_OVERSCAN = 10
const ENERGISED_FBD = 'rgb(0, 255, 0)'
/** Globals read through VAR_EXTERNAL; their live values are checked where the editors show them. */
const GLOBALS = new Set(['g_ext', 'gx_on'])

let session: EditorSession
let errors: RendererErrors
let paths: Map<number, string>

/** One row of the debugger panel: its label, type and value as shown, and its indent in pixels. */
interface PanelRow {
  label: string
  type: string
  value: string
  indent: number
}

/** The debugger panel's scrolling list, the element after the panel's "Variables" heading. */
const panelList = (page: Page): Locator =>
  page.getByText('Variables', { exact: true }).filter({ visible: true }).locator('xpath=../following-sibling::div[1]')

/** The rows the debugger panel has mounted, in display order, and its viewport height. */
const panelRows = (page: Page): Promise<{ rows: PanelRow[]; height: number; scrollHeight: number }> =>
  panelList(page).evaluate((list) => {
    const buttons = list.querySelectorAll(
      'button[aria-label="Expand"], button[aria-label="Collapse"], button[aria-label="Toggle graph visibility"]',
    )
    const rows = Array.from(buttons, (button) => {
      const row = button.parentElement?.parentElement
      const [label = '', type = '', value = ''] = Array.from(
        row?.querySelectorAll(':scope > div > p, :scope > div > div > p') ?? [],
      ).map((p) => p.textContent?.trim() ?? '')
      const grid = row?.querySelector('p')?.closest('[style*="padding-left"]')
      return { label, type, value, indent: grid instanceof HTMLElement ? parseFloat(grid.style.paddingLeft) || 0 : 0 }
    })
    return { rows, height: list.clientHeight, scrollHeight: list.scrollHeight }
  })

/** Scrolls the debugger panel so the row at `index` of the flattened tree is at its top. */
const scrollPanelTo = (page: Page, index: number): Promise<void> =>
  panelList(page).evaluate((list, top) => {
    list.scrollTop = top
  }, index * PANEL_ROW)

/** The row of the debugger panel labelled `label`, the `nth` one when several are mounted. */
const panelRow = (page: Page, label: string, nth = 0): Locator =>
  panelList(page).getByText(label, { exact: true }).nth(nth).locator('xpath=ancestor::div[.//button][1]')

/** Clicks the expand or collapse arrow of the panel row labelled `label`. */
async function toggleRow(page: Page, label: string, to: 'Expand' | 'Collapse', nth = 0): Promise<void> {
  await panelRow(page, label, nth).getByRole('button', { name: to }).click()
  await expect(
    panelRow(page, label, nth).getByRole('button', { name: to === 'Expand' ? 'Collapse' : 'Expand' }),
  ).toBeVisible()
}

/** Element `i` of `main.seq` as its panel row is labelled. */
const seqIndex = (label: string): number => Number(/^\[(\d+)\]$/.exec(label)?.[1] ?? NaN)

/** One line of the source editor on screen: its number and its text with the live values shown inline. */
interface SourceLine {
  number: number
  text: string
}

/** The lines of the visible Monaco editor that are on screen, with the editor's height. */
const sourceLines = (page: Page): Promise<{ lines: SourceLine[]; height: number }> =>
  page.evaluate(() => {
    const editor = Array.from(document.querySelectorAll<HTMLElement>('.monaco-editor')).find(
      (element) =>
        element.offsetParent !== null &&
        element.getBoundingClientRect().height > 40 &&
        element.querySelector('.view-line'),
    )
    if (!editor) return { lines: [], height: 0 }
    const view = editor.getBoundingClientRect()
    const onScreen = (element: Element): boolean => {
      const box = element.getBoundingClientRect()
      return box.height > 0 && box.bottom > view.top + 1 && box.top < view.bottom - 1
    }
    const textAt = new Map<number, string>()
    for (const line of Array.from(editor.querySelectorAll('.view-line'))) {
      if (onScreen(line))
        textAt.set(Math.round(line.getBoundingClientRect().top), (line.textContent ?? '').replace(/\u00a0/g, ' '))
    }
    const lines = Array.from(editor.querySelectorAll('.line-numbers'))
      .filter(onScreen)
      .map((element) => ({
        number: Number(element.textContent?.trim()),
        text: textAt.get(Math.round(element.getBoundingClientRect().top)) ?? '',
      }))
      .filter((line) => Number.isInteger(line.number) && line.number > 0)
      .sort((a, b) => a.number - b.number)
    return { lines, height: Math.round(view.height) }
  })

/** Drags the bottom panel's resize handle by `dy` pixels. */
async function dragBottomPanel(page: Page, dy: number): Promise<void> {
  const handle = await page.locator('#consoleResizeHandle').boundingBox()
  if (!handle) throw new Error('the bottom panel resize handle is not on screen')
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + dy, { steps: 15 })
  await page.mouse.up()
}

/** Opens the POU `name` from the project explorer. */
async function openPou(page: Page, name: string): Promise<void> {
  await page.getByText(name, { exact: true }).first().click()
}

test.beforeAll(async () => {
  test.setTimeout(420000)
  const fixture = writeDebugProject('debug-on-screen')
  session = await launchEditor('debug-on-screen')
  errors = new RendererErrors(session.page)
  const { page, app } = session
  const opened = await openNewProject(session, fixture, 'debug-on-screen')
  await openPou(page, 'main')
  await page.getByRole('button', { name: 'Play' }).click({ timeout: 60000 })
  await page.getByRole('tab', { name: 'Console' }).click()
  await waitForApp(page, async () => (await page.getByText('main.seq', { exact: true }).count()) > 0, {
    timeout: 360000,
    message: 'the debugger panel never showed main.seq',
  })
  paths = readDebugMapPaths(opened.path, SIMULATOR)
  await recordPolledIndexes(app)
})

test.afterAll(async () => {
  if (session) await shutdown(session.app)
})

test('the debugger panel mounts and polls only the rows on screen of an expanded 100,000-element array, and forced and graphed elements stay polled off screen', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  const seqPaths = (labels: string[]): Set<string> =>
    new Set(
      labels.filter((label) => !Number.isNaN(seqIndex(label))).map((label) => `instance0.seq[${seqIndex(label)}]`),
    )
  const expectWindow = async (offScreen: Set<string>) => {
    let mounted = new Set<string>()
    const window = await pollWindow(
      app,
      paths,
      async () => {
        mounted = seqPaths((await panelRows(page)).rows.map((row) => row.label))
        return new Set([...mounted, ...offScreen])
      },
      (path) => !path.startsWith('instance0.seq[') || mounted.has(path) || offScreen.has(path),
    )
    expect(window.missing).toEqual([])
    expect(window.extra).toEqual([])
    return window
  }

  await toggleRow(page, 'main.seq', 'Expand')
  await expect(panelRow(page, '[0]').getByText('3', { exact: true })).toBeVisible()
  const top = await panelRows(page)
  const limit = Math.ceil(top.height / PANEL_ROW) + 2 * PANEL_OVERSCAN + 1
  expect(top.scrollHeight).toBeGreaterThanOrEqual((SEQ_LENGTH + 4) * PANEL_ROW)
  expect(top.rows.length).toBeLessThanOrEqual(limit)
  await expectWindow(new Set())

  await panelRow(page, '[10]').getByText('[10]', { exact: true }).click()
  await page.getByText('Force Value', { exact: true }).click()
  await page.locator('#force-value-input').fill('-5')
  await page.getByRole('button', { name: 'OK', exact: true }).click()
  await expect(panelRow(page, '[10]').getByText('-5', { exact: true })).toBeVisible()
  await panelRow(page, '[11]').getByRole('button', { name: 'Toggle graph visibility' }).click()
  const offScreen = new Set(['instance0.seq[10]', 'instance0.seq[11]'])

  for (const element of [SEQ_LENGTH / 2, SEQ_LENGTH - 5]) {
    await scrollPanelTo(page, element + 1)
    await expect(panelRow(page, `[${element}]`)).toBeVisible()
    await expect
      .poll(async () => {
        const rows = (await panelRows(page)).rows.filter((row) => !Number.isNaN(seqIndex(row.label)))
        return rows
          .filter((row) => row.value !== String(seqIndex(row.label) * 7 + 3))
          .map((row) => `${row.label}=${row.value}`)
      })
      .toEqual([])
    const { rows } = await panelRows(page)
    expect(rows.length).toBeLessThanOrEqual(limit)
    expect(rows.some((row) => row.label === '[10]' || row.label === '[11]')).toBe(false)
    const window = await expectWindow(offScreen)
    test.info().annotations.push({
      type: `panel-polled-at-${element}`,
      description: `${[...window.polled].filter((path) => path.startsWith('instance0.seq[')).length} seq elements, ${rows.length} rows mounted`,
    })
  }

  await scrollPanelTo(page, 0)
  await panelRow(page, '[10]').getByText('[10]', { exact: true }).click()
  await page.getByText('Release Force', { exact: true }).click()
  await expect(panelRow(page, '[10]').getByText('73', { exact: true })).toBeVisible()
  await panelRow(page, '[11]').getByRole('button', { name: 'Toggle graph visibility' }).click()
  await toggleRow(page, 'main.seq', 'Collapse')
  expect(errors.messages).toEqual([])
})

test('the debugger panel shows each dimension of a 2-D array and of a 2-D function block array as its own level, with values', async () => {
  const { page } = session
  await toggleRow(page, 'main.grid', 'Expand')
  await toggleRow(page, '[1]', 'Expand')
  await expect(panelRow(page, '[2]').getByText('12', { exact: true })).toBeVisible()
  const grid = (await panelRows(page)).rows
  const from = grid.findIndex((row) => row.label === 'main.grid')
  expect(grid.slice(from, from + 8).map((row) => [row.label, row.value])).toEqual([
    ['main.grid', expect.any(String)],
    ['[0]', expect.any(String)],
    ['[1]', expect.any(String)],
    ['[0]', '10'],
    ['[1]', '11'],
    ['[2]', '12'],
    ['[3]', '13'],
    ['[2]', expect.any(String)],
  ])
  expect(grid[from + 3].indent).toBeGreaterThan(grid[from + 2].indent)
  expect(grid[from + 2].indent).toBeGreaterThan(grid[from].indent)
  await toggleRow(page, 'main.grid', 'Collapse')

  await toggleRow(page, 'main.cells', 'Expand')
  await toggleRow(page, '[1]', 'Expand')
  await toggleRow(page, '[2]', 'Expand')
  await expect(panelRow(page, 'last').getByText('112', { exact: true })).toBeVisible()
  const cells = (await panelRows(page)).rows
  const at = cells.findIndex((row) => row.label === 'main.cells')
  expect(cells.slice(at, at + 9).map((row) => [row.label, row.value])).toEqual([
    ['main.cells', expect.any(String)],
    ['[0]', expect.any(String)],
    ['[1]', expect.any(String)],
    ['[0]', expect.any(String)],
    ['[1]', expect.any(String)],
    ['[2]', expect.any(String)],
    ['step', '12'],
    ['last', '112'],
    ['main.scans', expect.any(String)],
  ])
  expect(cells[at + 6].indent).toBeGreaterThan(cells[at + 5].indent)
  expect(cells[at + 5].indent).toBeGreaterThan(cells[at + 2].indent)
  await toggleRow(page, 'main.cells', 'Collapse')
  expect(errors.messages).toEqual([])
})

/** Variables named on each line of the ST body, by line number. */
const stLineVariables = (line: number): string[] =>
  line === 1 ? ['instance1.ext_seen', 'g_ext'] : line - 2 < SOURCE_VARIABLES ? [`instance1.v${line - 2}`] : []

/** Variables named on each line of the IL body, by line number. */
const ilLineVariables = (line: number): string[] => {
  if (line === 1) return ['g_ext']
  if (line === 2) return ['instance2.il_seen']
  const k = (line - 4) / 2
  return Number.isInteger(k) && k >= 0 && k < SOURCE_VARIABLES ? [`instance2.w${k}`] : []
}

/**
 * Checks, for the source editor on screen, that the poll covers exactly the variables on its lines (one line of
 * margin either side allowed) and that each variable on screen shows its live value inline.
 */
async function expectSourceWindow(
  page: Page,
  instance: string,
  variablesOn: (line: number) => string[],
  valueOf: (path: string) => string,
): Promise<{ height: number; first: number; last: number; polled: number }> {
  let shown: SourceLine[] = []
  let height = 0
  const window = await pollWindow(
    session.app,
    paths,
    async () => {
      ;({ lines: shown, height } = await sourceLines(page))
      return new Set(shown.flatMap((line) => variablesOn(line.number)).filter((path) => !GLOBALS.has(path)))
    },
    (path) => {
      if (!path.startsWith(`${instance}.`) && path !== 'g_ext' && path !== 'gx_on') return true
      const first = shown[0]?.number ?? 0
      const last = shown.at(-1)?.number ?? 0
      for (let line = first - 1; line <= last + 1; line++) if (variablesOn(line).includes(path)) return true
      return false
    },
  )
  expect(window.missing).toEqual([])
  expect(window.extra).toEqual([])
  expect(shown.length).toBeGreaterThan(3)
  await expect
    .poll(async () => {
      const { lines } = await sourceLines(page)
      return lines.flatMap((line) =>
        variablesOn(line.number)
          .map((path) => `${path.split('.').at(-1)} = ${valueOf(path)} `)
          .filter((label) => !line.text.includes(label))
          .map((label) => `line ${line.number}: ${label}`),
      )
    })
    .toEqual([])
  const polled = [...window.polled].filter((path) => path.startsWith(`${instance}.`) || path === 'g_ext').length
  return { height, first: shown[0].number, last: shown.at(-1)!.number, polled }
}

/** Value each ST or IL variable holds: `g_ext` and its copies hold 777, variable `k` holds `3k + 1`. */
const sourceValue = (path: string): string => {
  const k = /\.[vw](\d+)$/.exec(path)?.[1]
  return k === undefined ? String(EXTERNAL_VALUE) : String(Number(k) * 3 + 1)
}

for (const [language, pou, instance, variablesOn] of [
  ['ST', 'stprog', 'instance1', stLineVariables],
  ['IL', 'ilprog', 'instance2', ilLineVariables],
] as const) {
  test(`debugging ${language} polls only the variables on the lines shown, following scrolls and bottom panel resizes, and shows the VAR_EXTERNAL global live`, async () => {
    test.setTimeout(180000)
    const { page } = session
    await openPou(page, pou)
    const start = await expectSourceWindow(page, instance, variablesOn, sourceValue)
    expect(start.first).toBe(1)
    expect(start.polled).toBeLessThan(SOURCE_VARIABLES / 4)

    const editor = await page.locator('.monaco-editor .view-lines').filter({ visible: true }).first().boundingBox()
    if (!editor) throw new Error('the source editor is not on screen')
    await page.mouse.move(editor.x + editor.width / 2, editor.y + 40)
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, 400)
          return (await sourceLines(page)).lines[0]?.number ?? 0
        },
        { timeout: 30000, intervals: [50] },
      )
      .toBeGreaterThan(50)
    const scrolled = await expectSourceWindow(page, instance, variablesOn, sourceValue)

    await dragBottomPanel(page, 250)
    await expect.poll(async () => (await sourceLines(page)).height).toBeGreaterThan(scrolled.height + 100)
    const taller = await expectSourceWindow(page, instance, variablesOn, sourceValue)
    expect(taller.last - taller.first).toBeGreaterThan(scrolled.last - scrolled.first)

    await dragBottomPanel(page, -450)
    await expect.poll(async () => (await sourceLines(page)).height).toBeLessThan(taller.height - 200)
    const shorter = await expectSourceWindow(page, instance, variablesOn, sourceValue)
    expect(shorter.last - shorter.first).toBeLessThan(taller.last - taller.first)
    await dragBottomPanel(page, 200)

    test.info().annotations.push({
      type: `${language}-polled`,
      description: [start, scrolled, taller, shorter].map((w) => `lines ${w.first}-${w.last}: ${w.polled}`).join('; '),
    })
    expect(errors.messages).toEqual([])
  })
}

/** Rung number of an LD program path, or null for a path outside the LD program. */
const ldRungOf = (path: string): number | null => {
  if (path === 'gx_on' || path === 'instance3.y_ext') return 0
  const k = /^instance3\.[xy]_(\d+)$/.exec(path)?.[1]
  return k === undefined ? null : Number(k)
}

/** Numbers of the LD rungs wholly and partly inside the LD canvas. */
const ldRungsOnScreen = (page: Page): Promise<{ whole: number[]; touched: number[]; height: number }> =>
  page
    .getByTestId('ld-pou-canvas')
    .filter({ visible: true })
    .first()
    .evaluate((canvas) => {
      const view = canvas.getBoundingClientRect()
      const whole: number[] = []
      const touched: number[] = []
      for (const rung of Array.from(canvas.querySelectorAll('[aria-label="Rung container"]'))) {
        const box = rung.getBoundingClientRect()
        const k = Number(rung.id.split('_').pop())
        if (box.bottom >= view.top - 2 && box.top <= view.bottom + 2) touched.push(k)
        if (box.top >= view.top && box.bottom <= view.bottom) whole.push(k)
      }
      return { whole, touched, height: Math.round(canvas.clientHeight) }
    })

/** The stroke colour of the wire from the contact to the coil of LD rung `k`. */
const ldWire = (page: Page, k: number): Promise<string> =>
  page
    .getByTestId(`rf__edge-e_CONTACT_ld_${k}_COIL_ld_${k}__output_input`)
    .locator('path')
    .first()
    .evaluate((path) => getComputedStyle(path).stroke)

test('debugging LD polls only the rungs on screen, following scrolls and bottom panel resizes, and shows the VAR_EXTERNAL global live', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  await openPou(page, 'ldprog')
  const check = async () => {
    let screen = { whole: [] as number[], touched: [] as number[], height: 0 }
    const window = await pollWindow(
      app,
      paths,
      async () => {
        screen = await ldRungsOnScreen(page)
        return new Set(
          screen.whole.flatMap((k) => (k === 0 ? ['instance3.y_ext'] : [`instance3.x_${k}`, `instance3.y_${k}`])),
        )
      },
      (path) => {
        const rung = ldRungOf(path)
        return rung === null ? !path.startsWith('instance3.') : screen.touched.includes(rung)
      },
    )
    expect(window.missing).toEqual([])
    expect(window.extra).toEqual([])
    expect(screen.whole.length).toBeGreaterThan(0)
    expect(screen.touched.length).toBeLessThan(LD_RUNGS / 2)
    return screen
  }

  const start = await check()
  expect(start.whole).toContain(0)
  await expect.poll(() => ldWire(page, 2)).not.toBe(await ldWire(page, 1))
  expect(await ldWire(page, 0)).toBe(await ldWire(page, 2))

  const canvas = await page.getByTestId('ld-pou-canvas').filter({ visible: true }).first().boundingBox()
  if (!canvas) throw new Error('the LD canvas is not on screen')
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 40)
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, 400)
        return (await ldRungsOnScreen(page)).touched[0] ?? 0
      },
      { timeout: 30000, intervals: [50] },
    )
    .toBeGreaterThan(10)
  const scrolled = await check()
  await dragBottomPanel(page, 250)
  await expect.poll(async () => (await ldRungsOnScreen(page)).height).toBeGreaterThan(scrolled.height + 100)
  const taller = await check()
  expect(taller.touched.length).toBeGreaterThan(scrolled.touched.length)
  await dragBottomPanel(page, -450)
  await expect.poll(async () => (await ldRungsOnScreen(page)).height).toBeLessThan(taller.height - 200)
  const shorter = await check()
  expect(shorter.touched.length).toBeLessThan(taller.touched.length)
  await dragBottomPanel(page, 200)
  test.info().annotations.push({
    type: 'LD-rungs-on-screen',
    description: [start, scrolled, taller, shorter].map((s) => `${s.touched[0]}-${s.touched.at(-1)}`).join('; '),
  })
  expect(errors.messages).toEqual([])
})

/** Debug-map paths an FBD node shows, by node id. */
const fbdNodeVariables = (id: string): string[] => {
  if (id === 'FBD-ext-in') return ['g_ext']
  if (id === 'FBD-ext-out') return ['instance4.e_copy']
  const match = /^FBD-(\d+)-(in|not|out|int)$/.exec(id)
  if (!match) return []
  const k = Number(match[1])
  return {
    in: [`instance4.b_${k}`],
    not: [`instance4._tmp_not${fbdNotId(k)}_out`],
    out: [`instance4.q_${k}`],
    int: [`instance4.n_${k}`],
  }[match[2] as 'in' | 'not' | 'out' | 'int']
}

/** Cell of an FBD node or of an FBD program path: `ext` for the global row, the cell number otherwise. */
const fbdCellOfNode = (id: string): string => /^FBD-(ext|\d+)-/.exec(id)?.[1] ?? ''
const fbdCellOfPath = (path: string): string | null => {
  if (path === 'g_ext' || path === 'instance4.e_copy') return 'ext'
  const tmp = /^instance4\._tmp_not(\d+)_out$/.exec(path)?.[1]
  if (tmp !== undefined) return String((Number(tmp) - 3000001) / 10)
  const k = /^instance4\.[bqn]_(\d+)$/.exec(path)?.[1]
  return k === undefined ? null : k
}

/** Ids of the FBD nodes wholly inside the pane, and the cells with a node or a wire touching it. */
const fbdOnScreen = (page: Page): Promise<{ whole: string[]; cells: string[] }> =>
  page
    .getByTestId('rf__wrapper')
    .filter({ visible: true })
    .first()
    .evaluate((pane) => {
      const view = pane.getBoundingClientRect()
      const whole: string[] = []
      const cells = new Set<string>()
      const touches = (box: DOMRect) =>
        box.right >= view.left - 2 &&
        box.left <= view.right + 2 &&
        box.bottom >= view.top - 2 &&
        box.top <= view.bottom + 2
      for (const element of Array.from(
        pane.querySelectorAll('[data-testid^="rf__node-FBD-"], [data-testid^="rf__edge-FBDE-"]'),
      )) {
        const id = (element.getAttribute('data-testid') ?? '').replace(/^rf__(node|edge)-/, '')
        const box = (element.querySelector('path') ?? element).getBoundingClientRect()
        const cell = /^FBDE?-(ext|\d+)/.exec(id)?.[1] ?? ''
        if (touches(box)) cells.add(cell)
        if (
          id.startsWith('FBD-') &&
          box.left >= view.left &&
          box.right <= view.right &&
          box.top >= view.top &&
          box.bottom <= view.bottom
        )
          whole.push(id)
      }
      return { whole, cells: [...cells] }
    })

/** Stroke colour of FBD wire `id`. */
const fbdWire = (page: Page, id: string): Promise<string> =>
  page
    .getByTestId(`rf__edge-${id}`)
    .locator('path')
    .first()
    .evaluate((path) => getComputedStyle(path).stroke)

test('debugging FBD polls only the nodes on screen, energises the wire out of NOT while its output is TRUE, and shows the VAR_EXTERNAL global live', async () => {
  test.setTimeout(180000)
  const { app, page } = session
  await openPou(page, 'fbdprog')
  const check = async () => {
    let screen = { whole: [] as string[], cells: [] as string[] }
    const window = await pollWindow(
      app,
      paths,
      async () => {
        screen = await fbdOnScreen(page)
        return new Set(screen.whole.flatMap(fbdNodeVariables).filter((path) => !GLOBALS.has(path)))
      },
      (path) => {
        const cell = fbdCellOfPath(path)
        return cell === null ? !path.startsWith('instance4.') : screen.cells.includes(cell)
      },
    )
    expect(window.missing).toEqual([])
    expect(window.extra).toEqual([])
    const cells = screen.cells.filter((cell) => cell !== 'ext').map(Number)
    expect(cells.length).toBeGreaterThan(0)
    expect(cells.length).toBeLessThan(FBD_CELLS / 2)
    await expect
      .poll(async () => {
        const wrong: string[] = []
        for (const k of cells) {
          const notOut = await fbdWire(page, `FBDE-${k}-not`)
          const input = await fbdWire(page, `FBDE-${k}-in`)
          if ((notOut === ENERGISED_FBD) !== (k % 2 === 1)) wrong.push(`NOT out of cell ${k}: ${notOut}`)
          if ((input === ENERGISED_FBD) !== (k % 2 === 0)) wrong.push(`input of cell ${k}: ${input}`)
        }
        return wrong
      })
      .toEqual([])
    return { screen, cells }
  }

  const start = await check()
  expect(start.screen.cells).toContain('ext')
  await expect(page.getByTestId('rf__node-FBD-ext-in')).toContainText(String(EXTERNAL_VALUE))
  await expect(page.getByTestId('rf__node-FBD-0-int')).toContainText('1')

  const pane = await page.getByTestId('rf__wrapper').filter({ visible: true }).first().boundingBox()
  if (!pane) throw new Error('the FBD pane is not on screen')
  await page.mouse.move(pane.x + pane.width * 0.9, pane.y + pane.height * 0.9)
  await page.mouse.down()
  await page.mouse.move(pane.x + pane.width * 0.9, pane.y + pane.height * 0.9 - 1200, { steps: 20 })
  await page.mouse.up()
  await expect.poll(async () => (await fbdOnScreen(page)).cells.includes('ext')).toBe(false)
  const panned = await check()
  expect(Math.min(...panned.cells)).toBeGreaterThan(Math.min(...start.cells))
  test.info().annotations.push({
    type: 'FBD-cells-on-screen',
    description: [start, panned].map((s) => s.screen.cells.join(',')).join('; '),
  })
  expect(errors.messages).toEqual([])
})
