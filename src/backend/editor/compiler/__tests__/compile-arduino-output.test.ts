/**
 * The text a successful arduino-cli build hands the pipeline.
 *
 * The pipeline's RAM checks read what the port passes to its `log` callback.
 * The ESP8266 core prints its RAM report on stderr, so this drives the real
 * `CompilerModule.handleCompileArduinoProgram` through the editor port's
 * `compileArduino`, with a fake arduino-cli child, and runs the margin check
 * on the collected text.
 */

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The CompilerModule constructor reads Electron's `process.resourcesPath` and `app` paths.
;(process as unknown as { resourcesPath: string }).resourcesPath = '/tmp/never-used'

jest.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/never-used',
    isPackaged: false,
    getAppPath: () => '/tmp/never-used',
  },
}))

jest.mock('strucpp', () => ({
  compileStlib: jest.fn(),
  loadStlibFromString: jest.fn((text: string) => JSON.parse(text)),
}))

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: jest.fn(),
}))

const listInstalled = jest.fn()
const getInstalledPackageManifest = jest.fn()
jest.mock('../../package-manager', () => ({
  formatPackageIntegrityError: jest.fn(),
  PackageManagerModule: jest.fn().mockImplementation(() => ({ listInstalled, getInstalledPackageManifest })),
}))

// eslint-disable-next-line import/first
import { spawn } from 'node:child_process'

// eslint-disable-next-line import/first
import { mqttRamMarginMessage } from '@root/backend/shared/mqtt/firmware/ram-fit'

// eslint-disable-next-line import/first
import { CompilerModule } from '../compiler-module'
// eslint-disable-next-line import/first
import { createEditorCompilerPlatformPort } from '../editor-compiler-platform-port'

const BOARD = 'ESP8266 D1 mini'

/** arduino-cli's own stdout for the build: no size report. */
const ARDUINO_CLI_STDOUT = [
  'Used platform   Version Path',
  'esp8266:esp8266 3.1.2   /home/u/.arduino15/packages/esp8266/hardware/esp8266/3.1.2',
  '',
].join('\n')

/** The ESP8266 core's RAM report, which its `sizes.py` writes to stderr: 62000 of 80192 bytes used. */
const ESP8266_CORE_STDERR = [
  '. Variables and constants in RAM (global, static), used 62000 / 80192 bytes (77%)',
  '║   SEGMENT  BYTES    DESCRIPTION',
  '╠══ DATA     1512     initialized variables',
  '╠══ RODATA   2992     constants       ',
  '╚══ BSS      57496    zeroed variables',
  '',
].join('\n')

/** An arduino-cli child that writes `stdout`, then `stderr`, then exits with `code`. */
function fakeArduinoCli(stdout: string, stderr: string, code: number) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(stdout))
    child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', code)
  })
  return child
}

/** `count` as a whole number in a message, quoted or not, with no digit separator. */
const figure = (count: number): RegExp => new RegExp(`(?<![\\d,.])${count}(?![\\d]|[,.]\\d)`)

describe('compileArduino on a successful arduino-cli build', () => {
  let projectPath: string

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'compile-arduino-output-'))
    listInstalled.mockReturnValue([{ packageId: 'test.esp8266', path: join(projectPath, 'package') }])
    getInstalledPackageManifest.mockReturnValue({
      package: { id: 'test.esp8266' },
      devices: [
        {
          id: 'd1-mini',
          name: BOARD,
          target: { type: 'arduino-cli', platform: 'esp8266:esp8266:d1_mini', core: 'esp8266:esp8266' },
          hal: {},
        },
      ],
    })
    jest.mocked(spawn).mockImplementation((() => fakeArduinoCli(ARDUINO_CLI_STDOUT, ESP8266_CORE_STDERR, 0)) as never)
  })

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true })
  })

  it("hands the pipeline the ESP8266 core's stderr RAM report, so the MQTT margin check refuses 18192 free", async () => {
    const compiler = new CompilerModule()
    const compilationPath = join(projectPath, 'build', BOARD)
    const port = createEditorCompilerPlatformPort(
      {
        handleCompileArduinoProgram: compiler.handleCompileArduinoProgram.bind(compiler),
        handleUploadProgram: compiler.handleUploadProgram.bind(compiler),
        handleVendorPluginPackaging: compiler.handleVendorPluginPackaging.bind(compiler),
      },
      {
        normalizedProjectPath: projectPath,
        hmiSourcesPath: join(projectPath, 'hmi'),
        compilationPath,
        sourceTargetFolderPath: join(compilationPath, 'src'),
        boardTarget: BOARD,
        boardCore: 'esp8266:esp8266',
        boardHalsContent: undefined,
        cleanBuild: false,
        mainProcessBridge: { makeRuntimeApiRequest: jest.fn(), makeRuntimeApiUpload: jest.fn() },
        compressSourceFolder: jest.fn(),
        wasmCompileService: { compile: jest.fn() },
        pollTimeoutMs: 1000,
        pollIntervalMs: 10,
        startTimeoutMs: 1000,
        startIntervalMs: 10,
      },
    )

    const collected: string[] = []
    const result = await port.compileArduino({ files: {}, argv: [], parallel: true }, (message) => {
      collected.push(message)
    })

    expect(result.ok).toBe(true)
    const message = mqttRamMarginMessage(collected.join('\n'), BOARD, null)
    expect(message).toEqual(expect.stringMatching(/\bMQTT\b/))
    expect(message).toContain(BOARD)
    expect(message).toMatch(figure(18192))
    expect(message).toMatch(figure(20048))
  })
})
