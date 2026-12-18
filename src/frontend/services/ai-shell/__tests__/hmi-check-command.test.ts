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

describe('openplc hmi check', () => {
  it('says so when the project has no HMI, without building', async () => {
    const result = await shell.run('openplc hmi check')
    expect(result.stdout).toBe('The project has no HMI screens or widgets.\n')
    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([])
  })

  it('builds the pending screens with the project program as context', async () => {
    await shell.run('openplc pou create Main --type program --language st')
    await shell.run('openplc hmi create screen Home')
    await shell.run('openplc hmi create widget Gauge')
    const result = await shell.run('openplc hmi check')
    expect(result.stdout).toBe('The HMI compiles: 1 screen, 1 widget.\n')
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].screens.map((screen) => screen.name)).toEqual(['Home'])
    expect(requests[0].widgets.map((widget) => widget.name)).toEqual(['Gauge'])
    expect(requests[0].projectNames).toContain('Main')
    expect(requests[0].widgetPreview).toBeUndefined()
  })

  it('builds each widget on its own when there is no screen', async () => {
    await shell.run('openplc hmi create widget Gauge')
    await shell.run('openplc hmi create widget Dial')
    const result = await shell.run('openplc hmi check')
    expect(result.stdout).toBe('The HMI compiles: 0 screens, 2 widgets.\n')
    expect(requests.map((request) => request.widgetPreview).sort()).toEqual(['Dial', 'Gauge'])
  })

  it('reports the errors with their file and line, and fails', async () => {
    await shell.run('openplc hmi create screen Home')
    answer = () => ({
      ok: false,
      errors: [{ file: 'Home', line: 7, message: "Undefined type 'HmiNope'" }],
      warnings: [{ file: 'HMI', message: 'no start screen is set' }],
    })
    const result = await shell.run('openplc hmi check')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(
      "openplc hmi: the HMI does not compile\nHome:7: Undefined type 'HmiNope'\nwarning: HMI: no start screen is set\n",
    )
  })

  it('reports a build that throws as a failure', async () => {
    await shell.run('openplc hmi create screen Home')
    answer = () => {
      throw new Error('toolchain missing')
    }
    const result = await shell.run('openplc hmi check')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('HMI: the build failed: toolchain missing')
  })

  it('is unavailable where the editor cannot build the HMI', async () => {
    await shell.run('openplc hmi create screen Home')
    setHmiChecker(null)
    const result = await shell.run('openplc hmi check')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('openplc hmi: unavailable: this editor cannot build the HMI here\n')
  })
})

describe('openplc build --check with an HMI', () => {
  it('compiles the HMI after the program', async () => {
    await shell.run('openplc hmi create screen Home')
    const result = await shell.run('openplc build --check')
    expect(result.stdout).toBe('The project compiles.\nThe HMI compiles: 1 screen, 0 widgets.\n')
    expect(result.exitCode).toBe(0)
  })

  it('fails when the program compiles and the HMI does not', async () => {
    await shell.run('openplc hmi create screen Home')
    answer = () => ({ ok: false, errors: [{ file: 'Home', message: 'bad binding' }], warnings: [] })
    const result = await shell.run('openplc build --check')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('openplc build: the program compiles, but the HMI does not\nHome: bad binding\n')
  })

  it('says the HMI was not compiled where it cannot be built', async () => {
    await shell.run('openplc hmi create screen Home')
    setHmiChecker(null)
    const result = await shell.run('openplc build --check')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('the HMI screens and widgets were not compiled here')
  })

  it('says nothing about the HMI when the project has none', async () => {
    const result = await shell.run('openplc build --check')
    expect(result.stdout).toBe('The project compiles.\n')
    expect(result.stderr).toBe('')
  })
})
