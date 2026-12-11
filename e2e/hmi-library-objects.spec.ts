/**
 * A widget library's precompiled HMI objects in the built app: Build Library embeds them in the archive; a project's
 * preview that finds one unusable shows the notice and rewrites the installed archive with objects of this toolchain,
 * so the next session shows none.
 *
 * The measurement run, a local check like `hmi-first-build-timing.spec.ts`, builds a library from a folder of widget
 * sources and times the library build, the first preview and a Runtime v4 build, with and without the embedded
 * objects, appending one JSON line per run to `LIB_OBJECTS_OUT`:
 *
 *   LIB_OBJECTS_WIDGETS=/path/widgets LIB_OBJECTS_OUT=/path/results.jsonl \
 *     npx playwright test e2e/hmi-library-objects.spec.ts --workers=1
 *
 * Running needs a production build and the preload copy; see "Electron e2e" in CLAUDE.md.
 */
import { get } from 'node:https'
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { waitForText } from './helpers/app-console'
import { buildFromMenu, connectRuntime, launch, quitApp, runtimeApi } from './helpers/ethercat-project'
import { type HmiFixture, hmiFixture, launchHmiApp, leaf, status, waitFor, writeHmiFixture } from './helpers/hmi-app'
import { builtLibraryPath, LIBRARY_VERSION, writeLibraryProject } from './helpers/library-project'

const FIELD = 'wasmObjects'
const STALE_NOTICE = /could not be used with this version of the editor/
/** Base64 of text that is not gzip data: an embedded object no toolchain can use. */
const NOT_GZIP = 'bm90IGd6aXA='
/** Base64 of the gzip header every object the editor embeds starts with. */
const GZIP = /^H4sI/
const MAIN = 'PROGRAM Main\n  VAR\n    Running : BOOL;\n  END_VAR\n  Running := Running;\nEND_PROGRAM\n'

const widget = (name: string, colour: string) => `FUNCTION_BLOCK ${name} EXTENDS HmiElement
  VAR_INPUT
    {attribute 'hmi_main'}
    Value : BOOL;
  END_VAR
  METHOD PROTECTED OVERRIDE NaturalWidth : DINT
    NaturalWidth := 60;
  END_METHOD
  METHOD PROTECTED OVERRIDE NaturalHeight : DINT
    NaturalHeight := 40;
  END_METHOD
  METHOD PROTECTED OVERRIDE Draw : BOOL
    HMI_FillRect(Left, Top, Width, Height, 4, COLOR.${colour});
    Draw := TRUE;
  END_METHOD
END_FUNCTION_BLOCK
`

/** A screen with one instance of each widget in a stack. */
const screenOf = (name: string, widgets: readonly string[]) =>
  `FUNCTION_BLOCK ${name} EXTENDS HmiScreen
  VAR
    Col : HmiHorizontalStack := (Gap := 8, Padding := 8);
${widgets.map((w, i) => `    W${i} : ${w} := (Parent := 'Col');`).join('\n')}
  END_VAR
END_FUNCTION_BLOCK
`

type Archive = Record<string, unknown>

const readArchive = (path: string): Archive => JSON.parse(readFileSync(path, 'utf-8')) as Archive

const embeddedOf = (archive: Archive): Record<string, string> => {
  const field = archive[FIELD]
  return typeof field === 'object' && field !== null ? (field as Record<string, string>) : {}
}

/** Builds a library project holding `widgets` in the app; returns the archive's path and the build's ms. */
async function buildWidgetLibrary(
  slug: string,
  name: string,
  widgets: Record<string, string>,
): Promise<{ archive: string; ms: number }> {
  const { project, userData } = writeLibraryProject(slug, { name, globals: [], lists: [], functionBlocks: {} })
  mkdirSync(join(project, 'hmi', 'widgets'), { recursive: true })
  for (const [widgetName, source] of Object.entries(widgets))
    writeFileSync(join(project, 'hmi', 'widgets', `${widgetName}.st`), source)
  const { app, page } = await launch(userData)
  try {
    await page.getByText(name, { exact: true }).first().click({ timeout: 30000 })
    const started = Date.now()
    await page.getByRole('button', { name: 'Build Library', exact: true }).click({ timeout: 30000 })
    await waitForText(page, new RegExp(`Library built successfully: build/${name}\\.stlib`), {
      timeout: 30 * 60000,
      failure: /Library build failed|built without precompiled HMI widgets/,
    })
    const ms = Date.now() - started
    await waitForText(page, /Precompiled HMI widgets embedded: \d+ object\(s\)/)
    return { archive: builtLibraryPath(project, name), ms }
  } finally {
    await quitApp(app, page)
  }
}

/** Puts `archive` among the fixture profile's user-installed libraries, as the library manager stores it. */
function install(f: HmiFixture, name: string, archive: Archive): string {
  const libraries = join(f.userData, 'libraries')
  mkdirSync(join(libraries, name), { recursive: true })
  const stlibPath = join(libraries, name, `${name}.stlib`)
  writeFileSync(stlibPath, JSON.stringify(archive))
  writeFileSync(
    join(libraries, 'registry.json'),
    JSON.stringify({
      formatVersion: '1.0',
      libraries: {
        [name]: { version: LIBRARY_VERSION, installedAt: new Date().toISOString(), stlibPath, origin: 'stlib' },
      },
    }),
  )
  return stlibPath
}

/** Opens the fixture's project and its screen; returns the ms from the screen's click to its first frame. */
async function openScreen(f: HmiFixture, page: Page, screen: string): Promise<number> {
  await page.getByText(f.name, { exact: true }).first().click({ timeout: 30000 })
  await waitFor(f, page, 'the HMI branch', async () => (await leaf(page, screen).count()) > 0)
  const started = Date.now()
  await leaf(page, screen).click()
  await waitFor(
    f,
    page,
    `${screen}'s preview`,
    async () => {
      const now = await status(page)
      if (now.startsWith('failed'))
        throw new Error(`the preview failed: ${(await page.getByTestId('hmi-errors').allInnerTexts()).join(' | ')}`)
      return now.startsWith('ready')
    },
    15 * 60000,
  )
  return Date.now() - started
}

const notices = async (page: Page): Promise<string> =>
  (await page.getByTestId('hmi-warnings').allInnerTexts()).join('\n')

test.describe('precompiled HMI objects of a widget library', () => {
  test.setTimeout(300000)

  test('embeds them at Build Library, and a preview that cannot use them updates the installed archive', async () => {
    const name = 'gauge_lib'
    const { archive: built } = await buildWidgetLibrary('openplc-e2e-hmi-library-objects', name, {
      GaugeA: widget('GaugeA', 'Danger'),
      GaugeB: widget('GaugeB', 'Accent'),
    })
    const archive = readArchive(built)
    const embedded = embeddedOf(archive)
    expect(Object.keys(embedded).length).toBeGreaterThan(0)
    for (const text of Object.values(embedded)) expect(text).toMatch(GZIP)

    const f = hmiFixture('hmi-library-objects-stale')
    writeHmiFixture(f, {
      main: MAIN,
      screens: { Panel: screenOf('Panel', ['GaugeA', 'GaugeB']) },
      startScreen: 'Panel',
      libraries: [{ name, version: LIBRARY_VERSION }],
    })
    const [kind] = Object.keys(embedded)
    const stlibPath = install(f, name, { ...archive, [FIELD]: { ...embedded, [kind]: NOT_GZIP } })

    const first = await launchHmiApp(f)
    try {
      await openScreen(f, first.page, 'Panel')
      await waitFor(f, first.page, 'the notice', async () => STALE_NOTICE.test(await notices(first.page)))
      await waitFor(f, first.page, 'the rewritten archive', () =>
        Promise.resolve(GZIP.test(embeddedOf(readArchive(stlibPath))[kind] ?? '')),
      )
      const rewritten = readArchive(stlibPath)
      expect(Object.keys(embeddedOf(rewritten)).sort()).toEqual(Object.keys(embedded).sort())
      expect({ ...rewritten, [FIELD]: null }).toEqual({ ...archive, [FIELD]: null })
    } finally {
      first.app.process().kill('SIGKILL')
    }

    const second = await launchHmiApp(f)
    try {
      await openScreen(f, second.page, 'Panel')
      await second.page.waitForTimeout(2000)
      expect(await notices(second.page)).not.toMatch(STALE_NOTICE)
    } finally {
      second.app.process().kill('SIGKILL')
    }
  })
})

test.describe.serial('precompiled HMI objects of a large widget library: timing', () => {
  const WIDGETS = process.env.LIB_OBJECTS_WIDGETS ?? ''
  const OUT = process.env.LIB_OBJECTS_OUT ?? join(__dirname, '..', 'library-objects-timing.jsonl')
  const SCREEN_WIDGETS = Number(process.env.LIB_OBJECTS_SCREEN_WIDGETS ?? '12')
  const NAME = 'large_widgets'
  test.skip(WIDGETS === '', 'a local measurement: set LIB_OBJECTS_WIDGETS to a folder of widget sources')
  test.setTimeout(60 * 60000)

  let built = ''

  test('builds the library', async () => {
    const sources: Record<string, string> = {}
    for (const file of readdirSync(WIDGETS)
      .filter((f) => f.endsWith('.st'))
      .sort())
      sources[file.slice(0, -3)] = readFileSync(join(WIDGETS, file), 'utf-8')
    const { archive, ms } = await buildWidgetLibrary('openplc-e2e-hmi-library-objects-large', NAME, sources)
    built = join(join(OUT, '..'), `${NAME}.stlib`)
    copyFileSync(archive, built)
    const embedded = embeddedOf(readArchive(built))
    appendFileSync(
      OUT,
      `${JSON.stringify({
        step: 'build-library',
        widgets: Object.keys(sources).length,
        ms,
        objects: Object.keys(embedded).length,
        archiveBytes: statSync(built).size,
        embeddedBytes: Object.values(embedded).reduce((sum, text) => sum + text.length, 0),
      })}\n`,
    )
  })

  for (const variant of ['without-objects', 'with-objects'] as const) {
    test(`first preview and Runtime v4 build, library ${variant}`, async () => {
      const archive = readArchive(built)
      if (variant === 'without-objects') delete archive[FIELD]
      const names = readdirSync(WIDGETS)
        .filter((f) => f.endsWith('.st'))
        .sort()
        .slice(0, SCREEN_WIDGETS)
        .map((f) => f.slice(0, -3))
      const f = hmiFixture(`hmi-library-objects-${variant}`)
      writeHmiFixture(f, {
        main: MAIN,
        screens: { Panel: screenOf('Panel', names) },
        startScreen: 'Panel',
        libraries: [{ name: NAME, version: LIBRARY_VERSION }],
      })
      install(f, NAME, archive)
      const { app, page } = await launchHmiApp(f)
      try {
        const previewMs = await openScreen(f, page, 'Panel')
        const warnings = await notices(page)
        const started = Date.now()
        await buildFromMenu(page, 'Build only')
        await waitForText(page, /Compile only mode — skipping upload to runtime\./, {
          timeout: 30 * 60000,
          failure: /Build failed|compilation failed/i,
        })
        const buildMs = Date.now() - started
        const load = (await import('node:os')).loadavg()[0]
        appendFileSync(OUT, `${JSON.stringify({ step: 'consumer', variant, previewMs, buildMs, warnings, load })}\n`)
      } finally {
        app.process().kill('SIGKILL')
      }
    })
  }
})

const HOST = process.env.E2E_RUNTIME_HOST ?? ''
const USER = process.env.E2E_RUNTIME_USER ?? ''
const PASS = process.env.E2E_RUNTIME_PASS ?? ''

/** The HTTP status of a GET to the runtime; it serves a self-signed certificate. */
const runtimeGet = (path: string): Promise<number> =>
  new Promise((resolve, reject) => {
    get({ hostname: HOST, port: 8443, path, rejectUnauthorized: false }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    }).on('error', reject)
  })

/**
 * Builds and uploads to the connected runtime, then waits for the device's own compile and the PLC to run. Returns the
 * ms from the menu click to "Upload complete." and to the device's compile result.
 */
async function deploy(page: Page): Promise<{ uploadMs: number; deviceMs: number; deviceLog: string }> {
  const started = Date.now()
  await buildFromMenu(page, 'Build and upload')
  await waitForText(page, /Upload complete\./, {
    timeout: 30 * 60000,
    failure: /Build failed|compilation failed|Failed to upload to runtime/i,
  })
  const uploadMs = Date.now() - started
  const login = await runtimeApi(HOST, 'POST', '/api/login', { username: USER, password: PASS })
  const token = String(login.access_token)
  let state: Record<string, unknown> = {}
  await expect
    .poll(
      async () => {
        state = await runtimeApi(HOST, 'GET', '/api/compilation-status', undefined, token)
        return state.status
      },
      { timeout: 15 * 60000, intervals: [500] },
    )
    .toMatch(/^(SUCCESS|FAILED)$/)
  const deviceMs = Date.now() - started
  const deviceLog = (Array.isArray(state.logs) ? state.logs : []).join('\n')
  expect(state.status, deviceLog.slice(-2000)).toBe('SUCCESS')
  await expect
    .poll(async () => String((await runtimeApi(HOST, 'GET', '/api/status', undefined, token)).status), {
      timeout: 60000,
    })
    .toMatch(/RUNNING/)
  expect(await runtimeGet('/hmi/')).toBe(200)
  return { uploadMs, deviceMs, deviceLog }
}

test.describe('precompiled HMI objects of a widget library on a connected Runtime v4', () => {
  test.skip(HOST === '' || USER === '' || PASS === '', 'set E2E_RUNTIME_HOST, E2E_RUNTIME_USER and E2E_RUNTIME_PASS')
  test.setTimeout(600000)

  test('a project using the library deploys and runs, before and after its archive is updated', async () => {
    const name = 'gauge_lib'
    const { archive: built } = await buildWidgetLibrary('openplc-e2e-hmi-library-objects-rt', name, {
      GaugeA: widget('GaugeA', 'Danger'),
      GaugeB: widget('GaugeB', 'Accent'),
    })
    const archive = readArchive(built)
    const embedded = embeddedOf(archive)
    const f = hmiFixture('hmi-library-objects-rt')
    writeHmiFixture(f, {
      main: MAIN,
      screens: { Panel: screenOf('Panel', ['GaugeA', 'GaugeB']) },
      startScreen: 'Panel',
      runtimeIpAddress: HOST,
      libraries: [{ name, version: LIBRARY_VERSION }],
    })
    const [kind] = Object.keys(embedded)
    const stlibPath = install(f, name, { ...archive, [FIELD]: { ...embedded, [kind]: NOT_GZIP } })

    const first = await launchHmiApp(f)
    try {
      await first.page.getByText(f.name, { exact: true }).first().click({ timeout: 30000 })
      await connectRuntime(first.page, USER, PASS)
      await deploy(first.page)
      await openScreen(f, first.page, 'Panel')
      await waitFor(f, first.page, 'the notice', async () => STALE_NOTICE.test(await notices(first.page)))
      await waitFor(f, first.page, 'the rewritten archive', () =>
        Promise.resolve(GZIP.test(embeddedOf(readArchive(stlibPath))[kind] ?? '')),
      )
    } finally {
      first.app.process().kill('SIGKILL')
    }

    const second = await launchHmiApp(f)
    try {
      await second.page.getByText(f.name, { exact: true }).first().click({ timeout: 30000 })
      await connectRuntime(second.page, USER, PASS)
      await deploy(second.page)
      await openScreen(f, second.page, 'Panel')
      await second.page.waitForTimeout(2000)
      expect(await notices(second.page)).not.toMatch(STALE_NOTICE)
    } finally {
      second.app.process().kill('SIGKILL')
    }
  })
})

test.describe.serial('precompiled HMI objects of a large widget library on a connected Runtime v4: timing', () => {
  const WIDGETS = process.env.LIB_OBJECTS_WIDGETS ?? ''
  const OUT = process.env.LIB_OBJECTS_OUT ?? join(__dirname, '..', 'library-objects-timing.jsonl')
  const ARCHIVE = process.env.LIB_OBJECTS_ARCHIVE ?? ''
  const SCREEN_WIDGETS = Number(process.env.LIB_OBJECTS_SCREEN_WIDGETS ?? '12')
  const NAME = 'large_widgets'
  test.skip(
    WIDGETS === '' || ARCHIVE === '' || HOST === '' || USER === '' || PASS === '',
    'a local measurement: set LIB_OBJECTS_WIDGETS, LIB_OBJECTS_ARCHIVE (a built archive) and the E2E_RUNTIME_* variables',
  )
  test.setTimeout(60 * 60000)

  for (const variant of ['without-objects', 'with-objects', 'stale'] as const) {
    test(`deploy to the runtime then first preview, library ${variant}`, async () => {
      const archive = readArchive(ARCHIVE)
      const embedded = embeddedOf(archive)
      if (variant === 'without-objects') delete archive[FIELD]
      if (variant === 'stale')
        archive[FIELD] = Object.fromEntries(Object.keys(embedded).map((kind) => [kind, NOT_GZIP]))
      const names = readdirSync(WIDGETS)
        .filter((file) => file.endsWith('.st'))
        .sort()
        .slice(0, SCREEN_WIDGETS)
        .map((file) => file.slice(0, -3))
      const f = hmiFixture(`hmi-library-objects-rt-${variant}`)
      writeHmiFixture(f, {
        main: MAIN,
        screens: { Panel: screenOf('Panel', names) },
        startScreen: 'Panel',
        runtimeIpAddress: HOST,
        libraries: [{ name: NAME, version: LIBRARY_VERSION }],
      })
      install(f, NAME, archive)
      const { app, page } = await launchHmiApp(f)
      try {
        await page.getByText(f.name, { exact: true }).first().click({ timeout: 30000 })
        await connectRuntime(page, USER, PASS)
        const { uploadMs, deviceMs } = await deploy(page)
        const previewMs = await openScreen(f, page, 'Panel')
        const warnings = await notices(page)
        const load = (await import('node:os')).loadavg()[0]
        appendFileSync(
          OUT,
          `${JSON.stringify({ step: 'runtime-v4', variant, uploadMs, deviceMs, previewMs, warnings, load })}\n`,
        )
      } finally {
        app.process().kill('SIGKILL')
      }
    })
  }
})
