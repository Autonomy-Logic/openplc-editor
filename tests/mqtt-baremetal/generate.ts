/**
 * Generates what run.mjs builds the bare-metal MQTT host harness with, through the real build steps:
 *   - `class-s/mqtt_config.h`, `class-m/mqtt_config.h` and `class-l/mqtt_config.h`, by the MQTT config generator,
 *     from the profiles the editor's board rule gives the stock ESP8266 D1 mini (class S), Siemens LOGO! 8 (class M)
 *     and Arduino Opta (class L), none of them with TLS;
 *   - `one-endpoint/modbus_master_config.h` (192.168.1.50:502) and `two-endpoints/modbus_master_config.h` (and
 *     192.168.1.51:503), the Modbus TCP master's tables for the projects the harness tests run beside MQTT;
 *   - `demo/`, the firmware files the shared compile pipeline hands to arduino-cli when project "mqtt-demo", its broker
 *     set to 127.0.0.1 at <broker-port> (1883 when omitted), is built for the stock ESP8266 D1 mini (class S, no TLS)
 *     over Wi-Fi with the network on, for the broker run;
 *   - `limits/`, the same for the class S program of project "mqtt-limits", its broker literal 10.0.0.5 replaced by
 *     127.0.0.1 at <broker-port>; generation fails unless at least one literal was replaced and none is left;
 *   - `tls/mqtt_config.h`, from the profile the board rule gives the stock ESP32-S3 over Wi-Fi: class L with TLS
 *     (2 connections, both may use TLS);
 *   - `certs-2026-12-07/project_certs.h` and `certs-2026-06-01/project_certs.h`, by the ESP32 certificate header
 *     generator, for the project list "plant-ca" and "line-ca" of the per-run PKI in <pki-dir> and "broken-ca", a
 *     block that is not DER, with the build time injected (2026-12-07 12:00:00 UTC and 2026-06-01 00:00:00 UTC);
 *   - `demo-tls/`, the firmware files of project "mqtt-demo" over TLS (TLS at its default, CA "plant-ca", broker
 *     127.0.0.1 at <tls-port>) built for the stock ESP32-WROOM over Wi-Fi with the network on, which the board rule
 *     gives class M with 1 TLS connection, with "plant-ca" in its list.
 * When the TLS inputs cannot be generated, it says why in `tls-skipped.txt` (and `demo-tls-skipped.txt`) and writes
 * the rest, so the other environments still run.
 * Usage: ts-node -T -r tsconfig-paths/register tests/mqtt-baremetal/generate.ts <out-dir> <pki-dir> [broker-port]
 *        [tls-port]
 */
import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { mqttDemo, withConfiguration } from '../../src/backend/shared/library/__tests__/fixtures/mqtt-demo'
import { bundledBuildLibraries } from '../../src/backend/shared/library/__tests__/fixtures/bundled-libraries'
import { simulatorFirmwareSkeleton } from '../../src/backend/shared/simulator/__tests__/fixtures/firmware-skeleton'
import {
  type BoardHalsBuildEntry,
  type PipelineProgressEvent,
  runCompilePipeline,
} from '../../src/backend/shared/compile/pipeline'
import { generateModbusMasterHeader } from '../../src/frontend/utils/modbus-master/generate-modbus-master-header'
import { generateMqttConfigHeader } from '../../src/frontend/utils/mqtt/generate-mqtt-config-header'
import type { CompilerPlatformPort } from '../../src/middleware/shared/ports/compiler-platform-port'
import type {
  BoardInfo,
  ModbusIOGroup,
  PLCProjectCertificate,
  PLCRemoteDevice,
} from '../../src/middleware/shared/ports/types'
import { resolveModbusMasterProfile } from '../../src/middleware/shared/utils/modbus-master-profile/profile'
import { resolveTargetCapabilities } from '../../src/middleware/shared/utils/target-capabilities'
import {
  ESP32_WROOM,
  type StockBoard,
  stockBoard,
} from '../../src/middleware/shared/utils/target-capabilities/__tests__/fixtures/stock-boards'
import { mqttBoardProfile } from '../../src/middleware/shared/utils/target-capabilities/mqtt-board-profile'

/** A bare-metal board that runs the Modbus TCP master. */
const BOARD: BoardInfo = {
  compiler: 'arduino-cli',
  core: 'esp32:esp32',
  preview: '',
  specs: {},
  serialPorts: ['Serial'],
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true, networkSockets: 8 },
}

/** A stock board the harness builds for, with the size class and TLS state the board rule must give it. */
interface HarnessBoard {
  name: string
  board: StockBoard
  sizeClass: 'S' | 'M' | 'L'
  tls: boolean
}

/** The stock ESP8266 D1 mini over Wi-Fi: class S, no TLS. */
const CLASS_S_BOARD: HarnessBoard = {
  name: 'ESP8266 D1 mini',
  board: stockBoard('esp8266:esp8266:d1_mini', ['Wi-Fi']),
  sizeClass: 'S',
  tls: false,
}

/** The stock Siemens LOGO! 8 over Ethernet: class M, no TLS. */
const CLASS_M_BOARD: HarnessBoard = {
  name: 'Siemens LOGO! 8',
  board: stockBoard('autonomylogic:tm4c:logo8', ['Ethernet']),
  sizeClass: 'M',
  tls: false,
}

/** The stock Arduino Opta over Ethernet: class L, no TLS. */
const CLASS_L_BOARD: HarnessBoard = {
  name: 'Arduino Opta',
  board: stockBoard('arduino:mbed_opta:opta', ['Ethernet']),
  sizeClass: 'L',
  tls: false,
}

/** The stock ESP32-S3 over Wi-Fi: class L, both connections over TLS. */
const TLS_BOARD: HarnessBoard = {
  name: 'ESP32-S3',
  board: stockBoard('esp32:esp32:esp32s3', ['Wi-Fi']),
  sizeClass: 'L',
  tls: true,
}

/** The stock ESP32-WROOM over Wi-Fi: class M with its 1 connection over TLS. */
const ESP32_WROOM_TLS_BOARD: HarnessBoard = { name: 'ESP32-WROOM', board: ESP32_WROOM, sizeClass: 'M', tls: true }

/** The MQTT profile the board rule gives `harness`; throws when its class or TLS state is not the one the harness needs. */
function boardProfile(harness: HarnessBoard) {
  const profile = resolveTargetCapabilities(harness.board).mqtt
  const sizeClass = mqttBoardProfile(harness.board).sizeClass
  if (!profile || sizeClass !== harness.sizeClass || profile.tls !== harness.tls)
    throw new Error(
      `the board rule gives ${harness.name} class ${sizeClass}, TLS ${String(profile?.tls)}; ` +
        `the harness needs class ${harness.sizeClass}, TLS ${String(harness.tls)}`,
    )
  return profile
}

/** A CERTIFICATE block that passes the PEM rule but whose 48 bytes are not DER, so mbedTLS cannot parse it. */
const NOT_DER_CERTIFICATE = `-----BEGIN CERTIFICATE-----\n${Buffer.alloc(48, 0x41).toString('base64')}\n-----END CERTIFICATE-----\n`

/** The build times project_certs.h is generated with, by output folder, in UTC epoch seconds. */
const BUILD_TIMES: ReadonlyArray<readonly [string, number]> = [
  ['certs-2026-12-07', Date.UTC(2026, 11, 7, 12) / 1000],
  ['certs-2026-06-01', Date.UTC(2026, 5, 1) / 1000],
]

/** The ESP32 certificate header generator, loaded when it exists. */
type ProjectCertsHeaderGenerator = (list: readonly PLCProjectCertificate[], buildEpochSeconds: number) => string

/** The generator of `project_certs.h`, or why it cannot be loaded. */
async function loadCertsHeaderGenerator(): Promise<ProjectCertsHeaderGenerator | string> {
  try {
    const loaded: { generateProjectCertsHeader?: ProjectCertsHeaderGenerator } = await import(
      '../../src/frontend/utils/certificates/generate-project-certs-header'
    )
    return loaded.generateProjectCertsHeader ?? 'generate-project-certs-header exports no generateProjectCertsHeader'
  } catch (err: unknown) {
    return `the ESP32 certificate header generator cannot be loaded: ${err instanceof Error ? err.message : err}`
  }
}

/** The class S program of project "mqtt-limits"; its broker is the IPv4 literal 10.0.0.5. */
const LIMITS_CLASS_S = join(__dirname, 'projects', 'mqtt-limits', 'class-s', 'pous', 'programs', 'main.st')

/** `source` with every `BROKER := '10.0.0.5'` set to 127.0.0.1 at `port`; throws unless one was replaced and none is left. */
function onLocalBroker(source: string, port: number): string {
  const parts = source.split("BROKER := '10.0.0.5'")
  const local = parts.join(`BROKER := '127.0.0.1', PORT := ${port}`)
  if (parts.length < 2) throw new Error('mqtt-limits names no broker 10.0.0.5 to replace')
  if (local.includes('10.0.0.5')) throw new Error('mqtt-limits still names 10.0.0.5 after the broker was replaced')
  return local
}

const GROUP: ModbusIOGroup = {
  id: 'g',
  name: 'Group',
  functionCode: '3',
  cycleTime: 100,
  offset: '0',
  length: 1,
  errorHandling: 'keep-last-value',
  ioPoints: [{ id: 'p', name: 'p', type: 'WORD', iecLocation: '%IW0' }],
}

/** A Modbus TCP slave at `host:port` with one group of one holding register. */
const slave = (name: string, host: string, port: number): PLCRemoteDevice => ({
  name,
  protocol: 'modbus-tcp',
  modbusTcpConfig: { transport: 'tcp', host, port, reconnect: true, slaveId: 1, timeout: 1000, ioGroups: [GROUP] },
})

/** `modbus_master_config.h` for `devices`, as the build generates it for BOARD. */
function masterHeader(devices: PLCRemoteDevice[]): string {
  const profile = resolveModbusMasterProfile(BOARD, resolveTargetCapabilities(BOARD))
  const board = { serialPorts: BOARD.serialPorts, defaultSerial: BOARD.defaultSerial }
  const generated = generateModbusMasterHeader({ devices, profile, board, rs485Pins: {} })
  if (!generated.ok) throw new Error(`the harness devices were refused: ${JSON.stringify(generated.issues)}`)
  return generated.header
}

/**
 * Builds the program `source` for the stock board of `harness`, with its Network screen and the network on, and
 * `certificates` as the project list; the files arduino-cli gets.
 */
async function packageBoardFirmware(
  name: string,
  source: string,
  harness: HarnessBoard,
  certificates?: PLCProjectCertificate[],
): Promise<Record<string, string>> {
  boardProfile(harness)
  const seen: { files: Record<string, string> | null } = { files: null }
  const refuse = () => Promise.reject(new Error('a step ran that this build does not take'))
  const port: CompilerPlatformPort = {
    computeMd5: () => Promise.resolve('a'.repeat(32)),
    transpileToSt: () => Promise.resolve({ ok: true, programSt: source }),
    compileArduino: (args) => {
      seen.files = args.files
      return Promise.resolve({ ok: true, binary: new Uint8Array([1]) })
    },
    compileToWasm: refuse,
    compileWasmModule: refuse,
    uploadRuntimeV4: refuse,
    uploadArduinoBoard: refuse,
    uploadRuntimeV3: refuse,
    checkRuntimeVersion: refuse,
    packageVppPlugin: () => Promise.resolve({ files: {} }),
    materializeRuntimeV4Bundle: refuse,
    readHmiSources: () => Promise.resolve({}),
  }
  const boardEntry: BoardHalsBuildEntry = {
    ...harness.board,
    vppScreenNames: ['Network'],
    capabilities: { pinMapping: true },
  }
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
        ...(certificates ? { certificates } : {}),
      },
      boardTarget: harness.name,
      boardRuntime: 'arduino-cli',
      boardEntry,
      devicePinMapping: [],
      isSimulator: false,
      isRuntimeV4: false,
      isRuntimeV3: false,
      compileOnly: true,
      libraryArchives: bundledBuildLibraries(),
      missingLibraries: [],
      firmwareSkeleton: simulatorFirmwareSkeleton(),
      strucppRuntimeHeaders: {},
      avrLibStdCppInclude: '',
      arduinoCliParallel: false,
      hmi: null,
      vppModbusState: { network: { enabled: true } },
    },
    port,
    (event: PipelineProgressEvent) => {
      if (event.level === 'error') errors.push(event.message)
    },
  )
  if (errors.length > 0) throw new Error(`the ${name} build failed:\n${errors.join('\n')}`)
  if (seen.files === null) throw new Error(`the ${name} build never reached arduino-cli`)
  return seen.files
}

/** `files` written under `out`/`dir`. */
function writeFiles(out: string, dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(out, dir, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

/** A port argument, or throws with the usage. */
function portOf(arg: string): number {
  const port = Number(arg)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('usage: generate.ts <out-dir> <pki-dir> [broker-port] [tls-port]')
  return port
}

/** Writes the TLS inputs of the harness environments; returns why it could not, or null. */
async function writeTlsInputs(out: string, list: PLCProjectCertificate[]): Promise<string | null> {
  const config = generateMqttConfigHeader(boardProfile(TLS_BOARD))
  if (!/^#define MQTT_TLS_ENABLED 1$/m.test(config))
    return 'the MQTT config generator writes no MQTT_TLS_ENABLED 1 for a profile with tls true'
  const generator = await loadCertsHeaderGenerator()
  if (typeof generator === 'string') return generator
  mkdirSync(join(out, 'tls'), { recursive: true })
  writeFileSync(join(out, 'tls', 'mqtt_config.h'), config)
  for (const [dir, epoch] of BUILD_TIMES) {
    mkdirSync(join(out, dir), { recursive: true })
    writeFileSync(join(out, dir, 'project_certs.h'), generator(list, epoch))
  }
  return null
}

/**
 * Writes `demo-tls/`, the pipeline's firmware of "mqtt-demo" over TLS; returns why it could not, or null. The build
 * must carry project_certs.h and an mqtt_config.h with MQTT_TLS_ENABLED 1.
 */
async function writeDemoTls(out: string, plantCa: string, tlsPort: number): Promise<string | null> {
  try {
    const files = await packageBoardFirmware(
      'mqtt-demo over TLS',
      mqttDemo('127.0.0.1', tlsPort, { caCert: 'plant-ca' }),
      ESP32_WROOM_TLS_BOARD,
      [{ name: 'plant-ca', pem: plantCa }],
    )
    if (files['src/project_certs.h'] === undefined) return 'the ESP32 TLS build carries no src/project_certs.h'
    if (!/^#define MQTT_TLS_ENABLED 1$/m.test(files['src/mqtt_config.h'] ?? ''))
      return 'the ESP32 TLS build carries no src/mqtt_config.h with MQTT_TLS_ENABLED 1'
    writeFiles(out, 'demo-tls', files)
    return null
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err)
  }
}

async function main(): Promise<void> {
  const [out, pki, portArg = '1883', tlsPortArg = '8883'] = process.argv.slice(2)
  if (!out || !pki || !existsSync(join(pki, 'plant-ca.crt')))
    throw new Error('usage: generate.ts <out-dir> <pki-dir> [broker-port] [tls-port]')
  const brokerPort = portOf(portArg)
  const tlsPort = portOf(tlsPortArg)
  for (const [dir, harness] of [
    ['class-s', CLASS_S_BOARD],
    ['class-m', CLASS_M_BOARD],
    ['class-l', CLASS_L_BOARD],
  ] as const) {
    mkdirSync(join(out, dir), { recursive: true })
    writeFileSync(join(out, dir, 'mqtt_config.h'), generateMqttConfigHeader(boardProfile(harness)))
  }

  const first = slave('First', '192.168.1.50', 502)
  const second = slave('Second', '192.168.1.51', 503)
  for (const [dir, devices] of [
    ['one-endpoint', [first]],
    ['two-endpoints', [first, second]],
  ] as const) {
    mkdirSync(join(out, dir), { recursive: true })
    writeFileSync(join(out, dir, 'modbus_master_config.h'), masterHeader([...devices]))
  }

  const limits = withConfiguration(onLocalBroker(readFileSync(LIMITS_CLASS_S, 'utf8'), brokerPort))
  for (const [dir, name, source] of [
    ['demo', 'mqtt-demo', mqttDemo('127.0.0.1', brokerPort)],
    ['limits', 'mqtt-limits', limits],
  ] as const) {
    writeFiles(out, dir, await packageBoardFirmware(name, source, CLASS_S_BOARD))
  }

  const plantCa = readFileSync(join(pki, 'plant-ca.crt'), 'utf8')
  const list: PLCProjectCertificate[] = [
    { name: 'plant-ca', pem: plantCa },
    { name: 'line-ca', pem: readFileSync(join(pki, 'line-ca.crt'), 'utf8') },
    { name: 'broken-ca', pem: NOT_DER_CERTIFICATE },
  ]
  const tlsSkipped = await writeTlsInputs(out, list)
  if (tlsSkipped !== null) writeFileSync(join(out, 'tls-skipped.txt'), `${tlsSkipped}\n`)
  const demoSkipped = await writeDemoTls(out, plantCa, tlsPort)
  if (demoSkipped !== null) writeFileSync(join(out, 'demo-tls-skipped.txt'), `${demoSkipped}\n`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
