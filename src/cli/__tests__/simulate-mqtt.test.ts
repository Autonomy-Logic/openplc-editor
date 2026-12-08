import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createTestStore } from '@root/frontend/store/testing'
import type { WasmCompileRequest } from '@root/middleware/shared/ports/wasm-toolchain-types'

const USER_DATA = mkdtempSync(join(tmpdir(), 'simulate-mqtt-userdata-'))

jest.mock('electron', () => ({
  app: {
    getPath: () => USER_DATA,
    getAppPath: () => process.cwd(),
    getName: () => 'openplc-editor',
    getVersion: () => '0.0.0-test',
    isPackaged: false,
  },
}))

/** The simulator's compile requests, captured in place of the WebAssembly toolchain. */
const mockWasmRequests: WasmCompileRequest[] = []
jest.mock('@root/backend/editor/wasm-toolchain/desktop-wasm-toolchain', () => ({
  getDesktopWasmCompileService: () => ({
    compile: (request: WasmCompileRequest) => {
      mockWasmRequests.push(request)
      return Promise.resolve({
        ok: true,
        wasm: new Uint8Array([0, 97, 115, 109]),
        stats: { units: request.units.length, cached: 0 },
        diagnostics: [],
      })
    },
  }),
}))

import { CompilerModule } from '@root/backend/editor/compiler'

import { compileProject } from '../commands/build'
import { SIMULATOR_BOARD } from '../commands/simulate'
import { Reporter } from '../output'

const PROJECT_JSON = JSON.stringify({
  meta: { name: 'Mqtt', type: 'plc-project' },
  data: {
    dataTypes: [],
    pous: [],
    configuration: {
      resource: {
        tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
        instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
        globalVariables: [],
      },
    },
    libraries: [],
    debugVariables: { global: [], pous: {} },
  },
})

/** A program that enables MQTT_CLIENT for broker 10.0.0.5 and counts its scans. */
const MAIN_ST =
  'PROGRAM main\nVAR\n  client : MQTT_CLIENT;\n  scans : DINT;\n  state : DINT;\nEND_VAR\n\n' +
  "scans := scans + 1;\nclient(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);\nstate := client.ERROR_ID;\n\nEND_PROGRAM\n"

const roots: string[] = [USER_DATA]
mkdirSync(join(USER_DATA, 'User', 'Runtime'), { recursive: true })
writeFileSync(join(USER_DATA, 'User', 'Runtime', 'arduino-core-control.json'), '[]')

function writeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'simulate-mqtt-cli-'))
  roots.push(root)
  mkdirSync(join(root, 'devices'), { recursive: true })
  mkdirSync(join(root, 'pous', 'programs'), { recursive: true })
  writeFileSync(join(root, 'project.json'), PROJECT_JSON)
  writeFileSync(
    join(root, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: SIMULATOR_BOARD,
      communicationPort: '',
      runtimeIpAddress: '',
      selectedPlatformOptions: {},
    }),
  )
  writeFileSync(join(root, 'devices', 'pin-mapping.json'), '{}')
  writeFileSync(join(root, 'pous', 'programs', 'main.st'), MAIN_ST)
  return root
}

beforeAll(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(CompilerModule.prototype, 'checkArduinoCliAvailability').mockResolvedValue({ success: true, data: 'test' })
  jest.spyOn(CompilerModule.prototype, 'checkStrucppAvailability').mockReturnValue({ success: true, data: 'test' })
})

afterAll(() => {
  jest.restoreAllMocks()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('openplc-cli simulate of a program using MQTT', () => {
  it('builds the simulator module with the MQTT stub in place of the client', async () => {
    const output: string[] = []
    const reporter = new Reporter({
      mode: 'json',
      streams: { out: (chunk: string) => output.push(chunk), err: (chunk: string) => output.push(chunk) },
      quiet: false,
    })

    const built = await compileProject(
      createTestStore(),
      {
        projectPath: writeProject(),
        target: SIMULATOR_BOARD,
        mayCreateUser: false,
        withUpload: false,
        compileOnly: false,
        cleanBuild: false,
        autoApprove: false,
      },
      reporter,
    )

    expect({ ok: built.ok, output: built.ok ? '' : output.join('') }).toEqual({ ok: true, output: '' })
    const request = mockWasmRequests[mockWasmRequests.length - 1]
    const sources = request.units.map((unit) => unit.source)
    expect(sources).toContain('wasm-sim/sim_mqtt.cpp')
    expect(
      sources.filter((source) => /\/(mqtt_client|bm_stream_\w+|bm_tls\w*)\.cpp$|\/core_mqtt\w*\.c$/.test(source)),
    ).toEqual([])
  }, 60_000)
})
