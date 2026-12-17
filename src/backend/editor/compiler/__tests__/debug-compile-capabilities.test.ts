/**
 * The target capabilities the desktop debug compile hands STruC++: they come from the same board entry as the program
 * build (`resolveBoardSelection`), so a package board's MQTT headers and constants are the same in the debugger build
 * as in the firmware and the debug map matches it.
 */

import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
;(process as unknown as { resourcesPath: string }).resourcesPath = '/tmp/never-used'

jest.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/never-used',
    isPackaged: false,
    getAppPath: () => '/tmp/never-used',
  },
}))

jest.mock('@root/backend/shared/firmware/hals-loader', () => ({
  readHalsFile: jest.fn(async () => ({})),
}))

const listInstalled = jest.fn()
const getInstalledPackageManifest = jest.fn()
jest.mock('../../package-manager', () => ({
  formatPackageIntegrityError: () => 'integrity failure',
  PackageManagerModule: jest.fn().mockImplementation(() => ({
    listInstalled,
    getInstalledPackageManifest,
    verifyBoardPackageIntegrity: () => ({ ok: true }),
  })),
}))

// eslint-disable-next-line import/first
import type { PLCProjectData } from '@root/backend/shared/types/PLC/open-plc'

// eslint-disable-next-line import/first
import { MQTT_API_VERSION, MQTT_HEADER } from '../../../../middleware/shared/utils/mqtt/api-version'
// eslint-disable-next-line import/first
import { CompilerModule } from '../compiler-module'
// eslint-disable-next-line import/first
import type { CompileProgressChannel } from '../types'

const BOARD = 'ESP32-WROOM'
const PACKAGE_ID = 'com.test.esp32-wroom-mqtt'

/** The ESP32-WROOM package board declaring the MQTT client off, which a package board cannot do. */
const MQTT_OFF_MANIFEST = {
  formatVersion: '1.0',
  package: { id: PACKAGE_ID, name: 'ESP32', version: '1.0.0' },
  devices: [
    {
      id: 'esp32-wroom',
      name: BOARD,
      target: { type: 'arduino-cli', core: 'esp32:esp32', platform: 'esp32:esp32:esp32' },
      hal: { type: 'arduino-hal', source: 'hal/esp32.cpp' },
      capabilities: { mqttClient: false },
    },
  ],
}

const BUNDLED_ARCHIVES = [
  { manifest: { name: 'iec-standard-fb', version: '1.0.0', namespace: 'iec_standard_fb', isBuiltin: true } },
  { manifest: { name: 'MQTT', version: '1.0.0', namespace: 'mqtt', isBuiltin: true } },
]

/** A project whose program `main` runs an MQTT_CLIENT. */
const MQTT_PROJECT = {
  dataTypes: [],
  pous: [
    {
      type: 'program',
      data: {
        name: 'main',
        language: 'st',
        variables: [
          {
            name: 'client',
            class: 'local',
            type: { definition: 'derived', value: 'MQTT_CLIENT' },
            location: '',
            documentation: '',
          },
        ],
        body: {
          language: 'st',
          value: "client(ENABLE := TRUE, BROKER := '10.0.0.5', CLIENT_ID := 'demo', TLS := FALSE);",
        },
        documentation: '',
      },
    },
  ],
  configuration: {
    resource: {
      tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
      instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
      globalVariables: [],
    },
  },
  libraries: [],
} as unknown as PLCProjectData

function progressChannel(): CompileProgressChannel {
  return {
    start: () => {},
    postMessage: () => {},
    close: () => {},
  } as unknown as CompileProgressChannel
}

describe('compileForDebugger — target capabilities handed to STruC++', () => {
  let projectPath: string

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'debug-compile-capabilities-'))
    listInstalled.mockReturnValue([{ packageId: PACKAGE_ID, path: join(projectPath, 'package') }])
    getInstalledPackageManifest.mockImplementation((id: string) => (id === PACKAGE_ID ? MQTT_OFF_MANIFEST : null))
  })

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true })
  })

  it("provides the MQTT header and the board's MQTT constants for a package board declaring mqttClient false (ESP32-WROOM, class M)", async () => {
    const compiler = new CompilerModule()
    jest.spyOn(compiler, 'checkStrucppAvailability').mockReturnValue({ success: true, data: 'test' })
    const strucpp = jest.spyOn(compiler, 'handleCompileSTtoCpp').mockResolvedValue({ md5Hash: '', strucppFiles: {} })

    await compiler.compileForDebugger([join(projectPath, 'project.json'), BOARD, MQTT_PROJECT], progressChannel(), {
      loadEnabledArchives: () => ({ archives: BUNDLED_ARCHIVES, missing: [] }),
    })

    expect(strucpp.mock.calls.at(-1)?.[2]).toMatchObject({
      providedHeaders: expect.arrayContaining([{ name: MQTT_HEADER, version: String(MQTT_API_VERSION) }]),
      globalConstants: { MQTT_STRING_LENGTH: 255, MQTT_PAYLOAD_LENGTH: 513, MQTT_KEY_LENGTH: 64 },
    })
  })
})
