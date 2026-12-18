// @vitest-environment node
import { createTestStore } from '@root/frontend/store/testing'
import type { ProgramCheck } from '@root/middleware/shared/ports/compiler-port'
import { setHmiChecker } from '@root/middleware/shared/ports/hmi-checker'
import type { HmiPreviewBuild, HmiPreviewRequest } from '@root/middleware/shared/ports/hmi-preview-types'
import { setProgramChecker } from '@root/middleware/shared/ports/program-checker'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const built = (warnings: HmiPreviewBuild['warnings'] = []): HmiPreviewBuild => ({
  ok: true,
  wasm: new Uint8Array(),
  pages: {},
  setters: {},
  elementIds: [],
  factory: { types: {} },
  warnings,
  stats: { units: 0, cached: 0 },
})

let shell: AgentShell
let requests: HmiPreviewRequest[]
let answer: (request: HmiPreviewRequest) => HmiPreviewBuild

beforeEach(() => {
  shell = new AgentShell(new AgentOverlay(createTestStore()))
  requests = []
  answer = () => built()
  setHmiChecker({
    build: (request) => {
      requests.push(request)
      return Promise.resolve(answer(request))
    },
  })
  setProgramChecker((): Promise<ProgramCheck> => Promise.resolve({ ok: true, standIns: [] }))
})

afterEach(() => {
  setHmiChecker(null)
  setProgramChecker(null)
})

const STAND_IN = /HorizontalStack1 : HmiHorizontalStack/

describe('openplc hmi check', () => {
  it('needs the name of one screen or widget', async () => {
    const result = await shell.run('openplc hmi check')
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe('openplc hmi: usage: openplc hmi check <screen|widget>\n')
    expect(requests).toEqual([])
  })

  it('names what the project has when the name is unknown, without building', async () => {
    await shell.run('openplc hmi create screen Home')
    await shell.run('openplc hmi create widget Gauge')
    const result = await shell.run('openplc hmi check Nope')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe("openplc hmi: no screen or widget 'Nope'; the project has: Home, Gauge\n")
    expect(requests).toEqual([])
  })

  it('builds the screen asked about, with the other screens as empty stand-ins', async () => {
    await shell.run('openplc pou create Main --type program --language st')
    await shell.run('openplc hmi create screen Home')
    await shell.run('openplc hmi create screen Detail')
    await shell.run("sed -i 's/HorizontalStack1/Body/' /project/hmi/Home.st /project/hmi/Detail.st")
    const result = await shell.run('openplc hmi check home')
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('Screen Home compiles.\n')
    expect(requests).toHaveLength(1)
    const sources = new Map(requests[0].screens.map((screen) => [screen.name, screen.source]))
    expect([...sources.keys()].sort()).toEqual(['Detail', 'Home'])
    expect(sources.get('Home')).toContain('Body : HmiHorizontalStack')
    expect(sources.get('Detail')).toMatch(STAND_IN)
    expect(requests[0].projectNames).toContain('Main')
    expect(requests[0].widgetPreview).toBeUndefined()
  })

  it('builds the preview of the widget asked about, with every screen as a stand-in', async () => {
    await shell.run('openplc hmi create screen Home')
    await shell.run("sed -i 's/HorizontalStack1/Body/' /project/hmi/Home.st")
    await shell.run('openplc hmi create widget Gauge')
    await shell.run('openplc hmi create widget Dial')
    const result = await shell.run('openplc hmi check Dial')
    expect(result.stdout).toBe('Widget Dial compiles.\n')
    expect(requests).toHaveLength(1)
    expect(requests[0].widgetPreview).toBe('Dial')
    expect(requests[0].screens[0].source).toMatch(STAND_IN)
    expect(requests[0].widgets.map((widget) => widget.name).sort()).toEqual(['Dial', 'Gauge'])
  })

  it('reports the errors with their file and line, and fails', async () => {
    await shell.run('openplc hmi create screen Home')
    answer = () => ({
      ok: false,
      errors: [{ file: 'Home', line: 7, message: "Undefined type 'HmiNope'" }],
      warnings: [{ file: 'HMI', message: 'a warning' }],
    })
    const result = await shell.run('openplc hmi check Home')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(
      "openplc hmi: Home does not compile\nHome:7: Undefined type 'HmiNope'\nwarning: HMI: a warning\n",
    )
  })

  it('reports a build that throws as a failure', async () => {
    await shell.run('openplc hmi create screen Home')
    answer = () => {
      throw new Error('toolchain missing')
    }
    const result = await shell.run('openplc hmi check Home')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('HMI: the build failed: toolchain missing')
  })

  it('is unavailable where the editor cannot build the HMI', async () => {
    await shell.run('openplc hmi create screen Home')
    setHmiChecker(null)
    const result = await shell.run('openplc hmi check Home')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('openplc hmi: unavailable: this editor cannot build the HMI here\n')
  })
})

describe('openplc build --check with an HMI', () => {
  it('does not build the HMI and says how to check it', async () => {
    await shell.run('openplc hmi create screen Home')
    const result = await shell.run('openplc build --check')
    expect(result.stdout).toBe('The project compiles.\n')
    expect(result.stderr).toContain('openplc hmi check <name>')
    expect(requests).toEqual([])
  })

  it('says nothing about the HMI when the project has none', async () => {
    const result = await shell.run('openplc build --check')
    expect(result.stdout).toBe('The project compiles.\n')
    expect(result.stderr).toBe('')
  })
})
