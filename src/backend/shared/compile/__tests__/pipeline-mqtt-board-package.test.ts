/**
 * TC80 (AC16 b6): the MQTT lengths and limits of a bare-metal build come from the board package. A signed ESP32-WROOM
 * package is written at test time with the editor's trust test kit, installed as a user would and resolved by the
 * editor's package manager; project "mqtt-demo" then goes through the shared compile pipeline with the real STruC++,
 * and the firmware handed to arduino-cli carries the package's MQTT dimensions in `mqtt_config.h`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'

jest.mock('electron', () => ({ app: { getPath: jest.fn(() => '/mock/path') } }))
jest.mock('../../../editor/services/logger-service', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

import { readMqttDefines } from '../../../../frontend/utils/__tests__/fixtures/mqtt-config-defines'
import type { CompilerPlatformPort } from '../../../../middleware/shared/ports/compiler-platform-port'
import { MQTT_PROFILE_DEFINES } from '../../../../middleware/shared/utils/mqtt/profile-names'
import { PackageManagerModule } from '../../../editor/package-manager/package-manager-module'
import { installByHand, signTestPackage } from '../../../editor/package-trust/__tests__/fixtures/sign-test-package'
import {
  TEST_AUTONOMY_KEY,
  testVerifyTrustedPackage,
} from '../../../editor/package-trust/__tests__/fixtures/trust-test-kit'
import { getHalsFile } from '../../firmware/hals-loader'
import { BoardInfoResolver, type HalsFileContent } from '../../hardware/board-info-resolver'
import { bundledIecLibraries } from '../../library/__tests__/fixtures/bundled-libraries'
import { MQTT_DEMO } from '../../library/__tests__/fixtures/mqtt-demo'
import { simulatorFirmwareSkeleton } from '../../simulator/__tests__/fixtures/firmware-skeleton'
import { type PipelineProgressEvent, runCompilePipeline } from '../pipeline'
import { resolveBoardSelection } from '../steps/resolve-board-selection'

const PACKAGE_ID = 'com.test.esp32-wroom-mqtt'
const BOARD = 'ESP32-WROOM'

/** The test package: one ESP32-WROOM device declaring an MQTT client with topic length 64 and one connection. */
const PACKAGE_FILES: Record<string, string> = {
  'manifest.json': JSON.stringify({
    formatVersion: '1.0',
    package: { id: PACKAGE_ID, name: BOARD, version: '1.0.0' },
    devices: [
      {
        id: 'esp32-wroom',
        name: BOARD,
        target: { type: 'arduino-cli', core: 'esp32:esp32', platform: 'esp32:esp32:esp32' },
        hal: { type: 'arduino-hal', source: 'hal/esp32.cpp' },
        serialPorts: ['Serial'],
        defaultSerial: 'Serial',
        capabilities: { mqttClient: true, mqtt: { stringLength: 64, maxConnections: 1 } },
      },
    ],
  }),
  'hal/esp32.cpp': 'void hardwareInit() {}\n',
}

describe('TC80: MQTT lengths and limits come from the board package', () => {
  let userData = ''

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'tc80-'))
    jest.mocked(app.getPath).mockReturnValue(userData)
  })

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true })
  })

  it('builds "mqtt-demo" unchanged for the ESP32-WROOM package with topic length 64 and connection limit 1', async () => {
    const source = signTestPackage(join(userData, 'source'), {
      key: TEST_AUTONOMY_KEY,
      packageId: PACKAGE_ID,
      version: '1.0.0',
      files: PACKAGE_FILES,
    })
    installByHand(join(userData, 'packages'), PACKAGE_ID, source.dir, [BOARD])
    const packageManager = new PackageManagerModule(testVerifyTrustedPackage())
    const resolver = new BoardInfoResolver({
      halsContent: getHalsFile<HalsFileContent>(),
      packageManager,
      resolveHalSourcePath: (rel) => join(userData, 'hal', rel),
      resolvePackageRelativePath: (pkg, rel) => join(pkg, rel),
    })
    const selection = resolveBoardSelection(resolver, BOARD)
    if (!selection.ok) throw new Error(selection.error)

    const seen: { files: Record<string, string> | null } = { files: null }
    const refuse = jest.fn().mockRejectedValue(new Error('a step ran that this target does not take'))
    const port = {
      computeMd5: jest.fn().mockResolvedValue('a'.repeat(32)),
      transpileToSt: jest.fn().mockResolvedValue({ ok: true, programSt: MQTT_DEMO }),
      compileArduino: jest.fn((args: { files: Record<string, string> }) => {
        seen.files = args.files
        return Promise.resolve({ ok: true, binary: new Uint8Array([1]) })
      }),
      compileToWasm: refuse,
      compileWasmModule: refuse,
      uploadRuntimeV4: refuse,
      uploadArduinoBoard: refuse,
      uploadRuntimeV3: refuse,
      checkRuntimeVersion: refuse,
      packageVppPlugin: jest.fn().mockResolvedValue({ files: {} }),
      materializeRuntimeV4Bundle: refuse,
      readHmiSources: jest.fn().mockResolvedValue({}),
    } as unknown as CompilerPlatformPort
    const errors: string[] = []
    await runCompilePipeline(
      {
        projectData: {
          pous: [],
          dataTypes: [],
          configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
          servers: [],
          remoteDevices: [],
          libraries: [],
        },
        boardTarget: BOARD,
        boardRuntime: 'arduino-cli',
        boardEntry: selection.boardEntry,
        devicePinMapping: [],
        isSimulator: false,
        isRuntimeV4: false,
        isRuntimeV3: false,
        compileOnly: true,
        libraryArchives: bundledIecLibraries(),
        missingLibraries: [],
        firmwareSkeleton: simulatorFirmwareSkeleton(),
        strucppRuntimeHeaders: {},
        avrLibStdCppInclude: '',
        arduinoCliParallel: false,
        hmi: null,
      },
      port,
      (event: PipelineProgressEvent) => {
        if (event.level === 'error') errors.push(event.message)
      },
    )
    const config = Object.entries(seen.files ?? {}).find(([name]) => name.endsWith('mqtt_config.h'))?.[1]

    expect({
      integrity: packageManager.verifyBoardPackageIntegrity(BOARD),
      errors,
      defines: config === undefined ? null : readMqttDefines(config),
    }).toMatchObject({
      integrity: { ok: true },
      errors: [],
      defines: { [MQTT_PROFILE_DEFINES.stringLength]: 64, [MQTT_PROFILE_DEFINES.maxConnections]: 1 },
    })
  }, 120_000)
})
