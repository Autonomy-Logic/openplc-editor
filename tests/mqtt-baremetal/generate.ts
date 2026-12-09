/**
 * Generates what run.mjs builds the bare-metal MQTT host harness with, through the real build steps:
 *   - `mqtt_config.h`, from the profile a board declaring `mqttClient` resolves to, by the MQTT config generator;
 *   - `one-endpoint/modbus_master_config.h` (192.168.1.50:502) and `two-endpoints/modbus_master_config.h` (and
 *     192.168.1.51:503), the Modbus TCP master's tables for the projects the harness tests run beside MQTT;
 *   - `demo/`, the firmware files the shared compile pipeline hands to arduino-cli when project "mqtt-demo", its broker
 *     set to 127.0.0.1 at <broker-port> (1883 when omitted), is built for a package board declaring `mqttClient`, for
 *     the broker run.
 * Usage: ts-node -T -r tsconfig-paths/register tests/mqtt-baremetal/generate.ts <out-dir> [broker-port]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { mqttDemo } from '../../src/backend/shared/library/__tests__/fixtures/mqtt-demo'
import { bundledIecLibraries } from '../../src/backend/shared/library/__tests__/fixtures/bundled-libraries'
import { simulatorFirmwareSkeleton } from '../../src/backend/shared/simulator/__tests__/fixtures/firmware-skeleton'
import {
  type BoardHalsBuildEntry,
  type PipelineProgressEvent,
  runCompilePipeline,
} from '../../src/backend/shared/compile/pipeline'
import { generateModbusMasterHeader } from '../../src/frontend/utils/modbus-master/generate-modbus-master-header'
import { generateMqttConfigHeader } from '../../src/frontend/utils/mqtt/generate-mqtt-config-header'
import type { CompilerPlatformPort } from '../../src/middleware/shared/ports/compiler-platform-port'
import type { BoardInfo, ModbusIOGroup, PLCRemoteDevice } from '../../src/middleware/shared/ports/types'
import { resolveModbusMasterProfile } from '../../src/middleware/shared/utils/modbus-master-profile/profile'
import { resolveTargetCapabilities } from '../../src/middleware/shared/utils/target-capabilities'

/** A bare-metal board that runs the Modbus TCP master and declares an MQTT client. */
const BOARD: BoardInfo = {
  compiler: 'arduino-cli',
  core: 'esp32:esp32',
  preview: '',
  specs: {},
  serialPorts: ['Serial'],
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true, networkSockets: 8, mqttClient: true },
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

/** Builds "mqtt-demo", broker 127.0.0.1:`brokerPort`, for a board with `mqttClient`; the files arduino-cli gets. */
async function demoFirmware(brokerPort: number): Promise<Record<string, string>> {
  const source = mqttDemo('127.0.0.1', brokerPort)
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
    compiler: 'arduino-cli',
    vpp: true,
    platform: 'esp32:esp32:esp32',
    core: 'esp32:esp32',
    capabilities: { pinMapping: true, mqttClient: true },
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
      },
      boardTarget: 'ESP32-WROOM',
      boardRuntime: 'arduino-cli',
      boardEntry,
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
  if (errors.length > 0) throw new Error(`the mqtt-demo build failed:\n${errors.join('\n')}`)
  if (seen.files === null) throw new Error('the mqtt-demo build never reached arduino-cli')
  return seen.files
}

async function main(): Promise<void> {
  const [out, portArg = '1883'] = process.argv.slice(2)
  const brokerPort = Number(portArg)
  if (!out || !Number.isInteger(brokerPort) || brokerPort < 1 || brokerPort > 65535)
    throw new Error('usage: generate.ts <out-dir> [broker-port]')
  const profile = resolveTargetCapabilities(BOARD).mqtt
  if (!profile) throw new Error('the harness board resolved no MQTT profile')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'mqtt_config.h'), generateMqttConfigHeader(profile))

  const first = slave('First', '192.168.1.50', 502)
  const second = slave('Second', '192.168.1.51', 503)
  for (const [dir, devices] of [
    ['one-endpoint', [first]],
    ['two-endpoints', [first, second]],
  ] as const) {
    mkdirSync(join(out, dir), { recursive: true })
    writeFileSync(join(out, dir, 'modbus_master_config.h'), masterHeader([...devices]))
  }

  for (const [path, content] of Object.entries(await demoFirmware(brokerPort))) {
    const target = join(out, 'demo', path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
