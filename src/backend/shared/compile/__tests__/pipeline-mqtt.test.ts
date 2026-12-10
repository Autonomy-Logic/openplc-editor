/**
 * The MQTT library STruC++ bundles through the shared compile pipeline, with the real STruC++ and the real transpiler: which
 * targets build a program using the blocks, what the build ships, and what refuses it. The ports stop at the target
 * toolchain and the device.
 */
import {
  craftedPem,
  PLANT_CA_2026,
  readCompiledCertTable,
} from '../../../../frontend/utils/__tests__/fixtures/project-certificates'
import type {
  CompilerPlatformPort,
  PlatformDeviceContext,
  RuntimeV4Bundle,
} from '../../../../middleware/shared/ports/compiler-platform-port'
import type { WasmCompileRequest } from '../../../../middleware/shared/ports/wasm-toolchain-types'
import { DEFAULT_MQTT_PROFILE } from '../../../../middleware/shared/utils/target-capabilities'
import { getHalsFile } from '../../firmware/hals-loader'
import { MIN_MQTT_RUNTIME_VERSION, parseRuntimeVersion } from '../../firmware/runtime-version-gate'
import { BoardInfoResolver, type HalsFileContent } from '../../hardware/board-info-resolver'
import { bundledBuildLibraries } from '../../library/__tests__/fixtures/bundled-libraries'
import { generatedMqttConstants, MQTT_DEMO, programSt } from '../../library/__tests__/fixtures/mqtt-demo'
import { simulatorFirmwareSkeleton } from '../../simulator/__tests__/fixtures/firmware-skeleton'
import { transpileToSt } from '../../transpilers/st-transpiler'
import type { TranspileBody, TranspileProject, TranspileVariable } from '../../transpilers/st-transpiler/types'
import type { RFEdge, RFNode } from '../../transpilers/st-transpiler/walker/types'
import type { DevicePin } from '../../types/PLC/devices'
import type { PLCProjectData } from '../../types/PLC/open-plc'
import {
  type BoardHalsBuildEntry,
  type PipelineProgressEvent,
  runCompilePipeline,
  type RunCompilePipelineArgs,
} from '../pipeline'
import { resolveBoardSelection } from '../steps/resolve-board-selection'

/** A program that only enables MQTT_CLIENT. */
const CLIENT_ONLY = programSt(
  '    client : MQTT_CLIENT;\n',
  "  client(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);",
)

/** What the port saw: the Runtime v4 bundle written out, the simulator's compile request and the firmware files. */
interface Seen {
  bundle: RuntimeV4Bundle | null
  wasmRequest: WasmCompileRequest | null
  firmware: Record<string, string> | null
}

function makePort(source: string, runtimeVersion = '4.99.0'): { port: CompilerPlatformPort; seen: Seen } {
  const seen: Seen = { bundle: null, wasmRequest: null, firmware: null }
  const refuse = jest.fn().mockRejectedValue(new Error('a step ran that this target does not take'))
  const port: CompilerPlatformPort = {
    computeMd5: jest.fn().mockResolvedValue('a'.repeat(32)),
    transpileToSt: jest.fn().mockResolvedValue({ ok: true, programSt: source }),
    compileArduino: jest.fn(({ files }: { files: Record<string, string> }) => {
      seen.firmware = files
      return Promise.resolve({ ok: true, binary: new Uint8Array([1]) })
    }),
    compileToWasm: jest.fn((request: WasmCompileRequest) => {
      seen.wasmRequest = request
      return Promise.resolve({
        ok: true,
        wasm: new Uint8Array([0, 97, 115, 109]),
        stats: { units: request.units.length, cached: 0 },
        diagnostics: [],
      })
    }),
    uploadRuntimeV4: jest.fn().mockResolvedValue({ ok: true }),
    uploadArduinoBoard: refuse,
    uploadRuntimeV3: refuse,
    checkRuntimeVersion: jest.fn().mockResolvedValue({
      ok: true,
      version: runtimeVersion,
      supportsProjectSnapshot: false,
      supportsHmi: false,
      minEditorVersion: null,
    }),
    packageVppPlugin: jest.fn().mockResolvedValue({ files: {} }),
    materializeRuntimeV4Bundle: jest.fn(({ bundle }: { bundle: RuntimeV4Bundle }) => {
      seen.bundle = { ...bundle }
      return Promise.resolve({ written: Object.keys(bundle).length })
    }),
    compileWasmModule: jest.fn().mockResolvedValue({
      ok: true,
      wasm: new Uint8Array([0, 97, 115, 109]),
      stats: { units: 1, cached: 0 },
      diagnostics: [],
    }),
    readHmiSources: jest.fn().mockResolvedValue({}),
  }
  return { port, seen }
}

const projectData: PLCProjectData = {
  pous: [],
  dataTypes: [],
  configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
  servers: [],
  remoteDevices: [],
  libraries: [],
}

/** The pipeline's board entry for a `hals.json` board, as the build resolves it, with no package installed. */
function halsBoardEntry(boardTarget: string): BoardHalsBuildEntry {
  const resolver = new BoardInfoResolver({
    halsContent: getHalsFile<HalsFileContent>(),
    packageManager: { listInstalled: () => [], getInstalledPackageManifest: () => null },
    resolveHalSourcePath: (rel) => `/fake/sources/${rel}`,
    resolvePackageRelativePath: (pkg, rel) => `${pkg}/${rel}`,
  })
  const selection = resolveBoardSelection(resolver, boardTarget)
  if (!selection.ok) throw new Error(selection.error)
  return selection.boardEntry
}

const deviceContext: PlatformDeviceContext = { kind: 'editor-https', ip: '192.168.1.10', jwt: 'jwt-token' }

const base: RunCompilePipelineArgs = {
  projectData,
  boardTarget: 'OpenPLC Runtime v4',
  boardRuntime: 'openplc-compiler',
  boardEntry: halsBoardEntry('OpenPLC Runtime v4'),
  devicePinMapping: [] as DevicePin[],
  isSimulator: false,
  isRuntimeV4: true,
  isRuntimeV3: false,
  compileOnly: true,
  libraryArchives: bundledBuildLibraries(),
  missingLibraries: [],
  firmwareSkeleton: {},
  strucppRuntimeHeaders: {},
  avrLibStdCppInclude: '',
  arduinoCliParallel: false,
  hmi: null,
}

const SIMULATOR: Partial<RunCompilePipelineArgs> = {
  boardTarget: 'OpenPLC Simulator',
  boardRuntime: 'simulator',
  boardEntry: halsBoardEntry('OpenPLC Simulator'),
  isSimulator: true,
  isRuntimeV4: false,
  compileOnly: false,
}

/** A bare-metal board from an installed package declaring the MQTT client with a 512-byte payload (class M). */
const MQTT_PACKAGE_BOARD: Partial<RunCompilePipelineArgs> = {
  boardTarget: 'ESP32-WROOM',
  boardRuntime: 'arduino-cli',
  boardEntry: {
    compiler: 'arduino-cli',
    vpp: true,
    platform: 'esp32:esp32:esp32',
    core: 'esp32:esp32',
    capabilities: { mqttClient: true, mqtt: { ...DEFAULT_MQTT_PROFILE, maxPayloadBytes: 512 } },
  },
  isSimulator: false,
  isRuntimeV4: false,
  firmwareSkeleton: simulatorFirmwareSkeleton(),
}

/** A bare-metal board from an installed package whose manifest declares no MQTT client. */
function packageBoard(boardTarget: string, platform: string): Partial<RunCompilePipelineArgs> {
  const boardEntry: BoardHalsBuildEntry = {
    compiler: 'arduino-cli',
    vpp: true,
    platform,
    core: platform.split(':').slice(0, 2).join(':'),
    capabilities: { pinMapping: true, modbusTcpMaster: true },
  }
  return {
    boardTarget,
    boardRuntime: 'arduino-cli',
    boardEntry,
    isSimulator: false,
    isRuntimeV4: false,
    firmwareSkeleton: simulatorFirmwareSkeleton(),
  }
}

async function build(source: string, target: Partial<RunCompilePipelineArgs> = {}, runtimeVersion?: string) {
  const { port, seen } = makePort(source, runtimeVersion)
  const events: PipelineProgressEvent[] = []
  const result = await runCompilePipeline({ ...base, ...target }, port, (e) => events.push(e))
  const errors = events.filter((e) => e.level === 'error').map((e) => e.message)
  return { result, errors, port, seen }
}

/** The Structured Text the editor's transpiler makes of a program `main` with `variables` and `body`. */
function transpiled(variables: TranspileVariable[], body: TranspileBody): string {
  const project: TranspileProject = {
    dataTypes: [],
    pous: [{ name: 'main', pouType: 'program', interface: { variables }, body }],
    configuration: {
      tasks: [{ name: 'task0', priority: 0, triggering: 'Cyclic', interval: 'T#20ms' }],
      instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
      globalVariables: [],
    },
  }
  const { programSt: st, errors } = transpileToSt(project)
  if (st === null || errors.length > 0) throw new Error(errors.join('\n'))
  return st
}

const local = (name: string, type: string, derived = false): TranspileVariable => ({
  name,
  class: 'local',
  type: derived ? { definition: 'derived', value: type } : { definition: 'base-type', value: type },
})

/** The program's variables for TC51: a client and its enable, a publish bound to it, its trigger and its texts. */
const PUBLISH_VARIABLES = [
  local('client', 'MQTT_CLIENT', true),
  local('pub', 'MQTT_PUBLISH', true),
  local('connect', 'BOOL'),
  local('go', 'BOOL'),
  local('done', 'BOOL'),
  local('topic', 'STRING'),
  local('payload', 'STRING'),
]

const BOOL_TYPE = { definition: 'base-type', value: 'BOOL' } as const
const HANDLE_TYPE = { definition: 'derived', value: 'MQTT_CONNECTION' } as const

/** MQTT_CLIENT as the block picker hands it to a graphical body. */
const clientBlock = (id: string, x: number, y: number): RFNode => ({
  id,
  type: 'block',
  position: { x, y },
  data: {
    numericId: '200',
    executionOrder: 0,
    executionControl: false,
    variable: { name: 'client' },
    variant: {
      name: 'MQTT_CLIENT',
      type: 'function-block',
      extensible: false,
      variables: [
        { name: 'ENABLE', class: 'input', type: BOOL_TYPE },
        { name: 'BROKER', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'PORT', class: 'input', type: { definition: 'base-type', value: 'UINT' } },
        { name: 'CLIENT_ID', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'USERNAME', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'PASSWORD', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'TLS', class: 'input', type: BOOL_TYPE },
        { name: 'CA_CERT', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'CLIENT_CERT', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'CLIENT_KEY', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'KEEP_ALIVE', class: 'input', type: { definition: 'base-type', value: 'TIME' } },
        { name: 'CONNECT_TIMEOUT', class: 'input', type: { definition: 'base-type', value: 'TIME' } },
        { name: 'WILL_TOPIC', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'WILL_PAYLOAD', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'WILL_QOS', class: 'input', type: { definition: 'base-type', value: 'USINT' } },
        { name: 'WILL_RETAIN', class: 'input', type: BOOL_TYPE },
        { name: 'CONNECTED', class: 'output', type: BOOL_TYPE },
        { name: 'BUSY', class: 'output', type: BOOL_TYPE },
        { name: 'ERROR', class: 'output', type: BOOL_TYPE },
        { name: 'ERROR_ID', class: 'output', type: { definition: 'base-type', value: 'DINT' } },
        { name: 'CONNECTION', class: 'output', type: HANDLE_TYPE },
      ],
    },
  },
})

/** MQTT_PUBLISH as the block picker hands it to a graphical body. */
const publishBlock = (id: string, x: number, y: number): RFNode => ({
  id,
  type: 'block',
  position: { x, y },
  data: {
    numericId: '300',
    executionOrder: 0,
    executionControl: false,
    variable: { name: 'pub' },
    variant: {
      name: 'MQTT_PUBLISH',
      type: 'function-block',
      extensible: false,
      variables: [
        { name: 'CLIENT', class: 'input', type: HANDLE_TYPE },
        { name: 'EXECUTE', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'TOPIC', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'PAYLOAD', class: 'input', type: { definition: 'base-type', value: 'STRING' } },
        { name: 'QOS', class: 'input', type: { definition: 'base-type', value: 'USINT' } },
        { name: 'RETAIN_FLAG', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'DONE', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'BUSY', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'ERROR', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
        { name: 'ERROR_ID', class: 'output', type: { definition: 'base-type', value: 'DINT' } },
      ],
    },
  },
})

let edgeId = 0
const edge = (source: string, target: string, sourceHandle: string | null, targetHandle: string | null): RFEdge => ({
  id: `e${edgeId++}`,
  source,
  target,
  sourceHandle,
  targetHandle,
})

/**
 * One rung: contact `connect` powers MQTT_CLIENT, a wire runs from its CONNECTION to MQTT_PUBLISH's CLIENT, `go` is
 * EXECUTE and DONE drives coil `done`.
 */
const LD_BODY: TranspileBody = {
  language: 'ld',
  value: {
    rungs: [
      {
        reactFlowViewport: [800, 300],
        nodes: [
          { id: 'L', type: 'powerRail', position: { x: 0, y: 30 }, data: { variant: 'left' } },
          {
            id: 'C',
            type: 'contact',
            position: { x: 60, y: 30 },
            data: { variant: 'default', variable: { name: 'connect' }, executionOrder: 0, numericId: '10' },
          },
          clientBlock('CLI', 120, 30),
          {
            id: 'V1',
            type: 'variable',
            position: { x: 160, y: 80 },
            data: { variant: 'input', variable: { name: 'go' }, executionOrder: 0, numericId: '11' },
          },
          {
            id: 'V2',
            type: 'variable',
            position: { x: 160, y: 120 },
            data: { variant: 'input', variable: { name: 'topic' }, executionOrder: 0, numericId: '12' },
          },
          {
            id: 'V3',
            type: 'variable',
            position: { x: 160, y: 160 },
            data: { variant: 'input', variable: { name: 'payload' }, executionOrder: 0, numericId: '13' },
          },
          publishBlock('PUB', 260, 30),
          {
            id: 'K',
            type: 'coil',
            position: { x: 400, y: 30 },
            data: { variant: 'default', variable: { name: 'done' }, executionOrder: 0, numericId: '20' },
          },
          { id: 'R', type: 'powerRail', position: { x: 600, y: 30 }, data: { variant: 'right' } },
        ],
        edges: [
          edge('L', 'C', 'left-rail', null),
          edge('C', 'CLI', null, 'ENABLE'),
          edge('CLI', 'PUB', 'CONNECTION', 'CLIENT'),
          edge('V1', 'PUB', null, 'EXECUTE'),
          edge('V2', 'PUB', null, 'TOPIC'),
          edge('V3', 'PUB', null, 'PAYLOAD'),
          edge('PUB', 'K', 'DONE', null),
          edge('K', 'R', null, null),
        ],
      },
    ],
  },
}

const fbdVariable = (id: string, kind: 'input-variable' | 'output-variable', name: string, y: number): RFNode => ({
  id,
  type: kind,
  position: { x: kind === 'input-variable' ? 0 : 500, y },
  data: { variant: kind, variable: { id: '', name }, executionOrder: 0, numericId: id },
})

/**
 * The same network in FBD: `connect` into MQTT_CLIENT, a wire from its CONNECTION to MQTT_PUBLISH's CLIENT, `go`,
 * `topic` and `payload` into MQTT_PUBLISH, DONE into `done`.
 */
const FBD_BODY: TranspileBody = {
  language: 'fbd',
  value: {
    rung: {
      reactFlowViewport: [800, 300],
      nodes: [
        fbdVariable('1', 'input-variable', 'go', 0),
        fbdVariable('2', 'input-variable', 'connect', 40),
        fbdVariable('3', 'input-variable', 'topic', 80),
        fbdVariable('4', 'input-variable', 'payload', 120),
        clientBlock('CLI', 120, 40),
        publishBlock('PUB', 250, 0),
        fbdVariable('5', 'output-variable', 'done', 0),
      ],
      edges: [
        edge('1', 'PUB', 'output', 'EXECUTE'),
        edge('2', 'CLI', 'output', 'ENABLE'),
        edge('CLI', 'PUB', 'CONNECTION', 'CLIENT'),
        edge('3', 'PUB', 'output', 'TOPIC'),
        edge('4', 'PUB', 'output', 'PAYLOAD'),
        edge('PUB', '5', 'DONE', 'input'),
      ],
    },
  },
}

const IL_BODY: TranspileBody = {
  language: 'il',
  value:
    'CAL client(ENABLE := connect)\n' +
    'CAL pub(CLIENT := client.CONNECTION, EXECUTE := go, TOPIC := topic, PAYLOAD := payload)\nLD pub.DONE\nST done\n',
}

/** A version one release below `min`: the patch before it, or the last patch of the minor before it. */
function releaseBefore(min: string): string {
  const v = parseRuntimeVersion(min)
  if (v === null) throw new Error(`MIN_MQTT_RUNTIME_VERSION does not parse: ${min}`)
  if (v.patch > 0) return `${v.major}.${v.minor}.${v.patch - 1}`
  if (v.minor > 0) return `${v.major}.${v.minor - 1}.99`
  return `${v.major - 1}.99.99`
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The C8 refusal, naming `MIN_MQTT_RUNTIME_VERSION` verbatim. */
const needsMinVersion = (): RegExp =>
  new RegExp(`MQTT blocks need Runtime v4 version [\`'"]?v?${escape(MIN_MQTT_RUNTIME_VERSION)}[\`'"]? or later`)

describe("TC51: the MQTT blocks take MQTT_CLIENT's CONNECTION as CLIENT in every IEC language", () => {
  it.each<[string, TranspileBody]>([
    ['IL', IL_BODY],
    ['LD', LD_BODY],
    ['FBD', FBD_BODY],
  ])(
    "builds a %s program wiring MQTT_CLIENT's CONNECTION to MQTT_PUBLISH's CLIENT for Runtime v4 with STruC++'s MQTT library",
    async (_, body) => {
      const { result, errors, seen } = await build(transpiled(PUBLISH_VARIABLES, body))

      expect(errors).toEqual([])
      expect(result.success).toBe(true)
      expect(String(seen.bundle?.['program.st'] ?? '')).toMatch(/\bpub\s*\(\s*CLIENT\s*:=\s*client\.CONNECTION\b/i)
      expect(Object.keys(generatedMqttConstants(seen.bundle))).toContain('MQTT_STRING_LENGTH')
    },
  )
})

describe('TC52: one program builds unchanged for every target family', () => {
  it('builds "mqtt-demo" for Runtime v4', async () => {
    const { result, errors } = await build(MQTT_DEMO)

    expect(errors).toEqual([])
    expect(result.success).toBe(true)
  })

  it('builds "mqtt-demo" for the simulator, linking the simulator stub of the MQTT client', async () => {
    const { result, errors, seen } = await build(MQTT_DEMO, {
      ...SIMULATOR,
      firmwareSkeleton: simulatorFirmwareSkeleton(),
    })

    expect(errors).toEqual([])
    expect(result.success).toBe(true)
    expect(seen.wasmRequest?.units.map((unit) => unit.source)).toContain('wasm-sim/sim_mqtt.cpp')
  })
})

describe('a build ships the MQTT library code sized for its target', () => {
  it("gives STruC++ a bare-metal board's MQTT constants, and the library code includes openplc_mqtt.h", async () => {
    const { result, errors, seen } = await build(MQTT_DEMO, MQTT_PACKAGE_BOARD)

    expect(errors).toEqual([])
    expect(result.success).toBe(true)
    expect(generatedMqttConstants(seen.firmware)).toEqual({
      MQTT_STRING_LENGTH: 255,
      MQTT_PAYLOAD_LENGTH: 513,
      MQTT_KEY_LENGTH: 64,
    })
    const including = Object.entries(seen.firmware ?? {})
      .filter(([, content]) => /#\s*include\s*"openplc_mqtt\.h"/.test(content))
      .map(([name]) => name)
    expect(including.length).toBeGreaterThan(0)
  })
})

describe('TC53: a program written for the v3 MQTT blocks does not build', () => {
  const v3Program = (declaration: string, call: string): string =>
    programSt(
      `    client : MQTT_CLIENT;\n${declaration}    ok : BOOL;\n`,
      `  client(ENABLE := TRUE, BROKER := '10.0.0.5', TLS := FALSE);\n${call}`,
    )

  it('stops on MQTT_CONNECT, a v3 block that no longer exists, naming it and not the v4 client', async () => {
    const { result, errors } = await build(
      v3Program(
        '    conn : MQTT_CONNECT;\n',
        "  conn(CONNECT := TRUE, BROKER := '10.0.0.5', PORT := 1883);\n  ok := conn.SUCCESS;",
      ),
    )

    expect(result.success).toBe(false)
    expect(errors.some((message) => /\bMQTT_CONNECT\b/.test(message))).toBe(true)
    expect(errors.filter((message) => /\bMQTT_CLIENT\b/.test(message))).toEqual([])
  })

  it('stops on MQTT_SUBSCRIBE called with its v3 interface, naming it and not the v4 client', async () => {
    const { result, errors } = await build(
      v3Program(
        '    subscriber : MQTT_SUBSCRIBE;\n',
        "  subscriber(SUBSCRIBE := TRUE, TOPIC := 'plant/cmd');\n  ok := subscriber.SUCCESS;",
      ),
    )

    expect(result.success).toBe(false)
    expect(errors.some((message) => /\bMQTT_SUBSCRIBE\b/.test(message))).toBe(true)
    expect(errors.filter((message) => /\bMQTT_CLIENT\b/.test(message))).toEqual([])
  })
})

describe('TC60: a board without MQTT does not build the blocks', () => {
  const UPDATE_PACKAGE = 'Update the board package to a version that declares MQTT support.'
  const notAvailableOn = (board: string): RegExp =>
    new RegExp(`\\bMQTT_CLIENT\\b[\`'"]? is not available on [\`'"]?${board}\\b`)

  it('refuses MQTT_CLIENT on the Arduino Uno before the toolchain, naming the board and asking for a package update', async () => {
    const { result, errors, port } = await build(CLIENT_ONLY, packageBoard('Arduino Uno', 'arduino:avr:uno'))

    expect(result.success).toBe(false)
    const refusal = errors.find((m) => notAvailableOn('Arduino Uno').test(m)) ?? ''
    expect(refusal).toContain(UPDATE_PACKAGE)
    expect(port.compileArduino).not.toHaveBeenCalled()
  })

  it('refuses MQTT_CLIENT on a board that is not from a package with the first sentence only', async () => {
    const { result, errors } = await build(CLIENT_ONLY, {
      boardTarget: 'Arduino Mega',
      boardRuntime: 'arduino-cli',
      boardEntry: { compiler: 'arduino-cli', platform: 'arduino:avr:mega', core: 'arduino:avr' },
      isSimulator: false,
      isRuntimeV4: false,
      firmwareSkeleton: simulatorFirmwareSkeleton(),
    })

    expect(result.success).toBe(false)
    const refusal = errors.find((m) => notAvailableOn('Arduino Mega').test(m))
    expect(refusal).toBeDefined()
    expect(refusal).not.toContain(UPDATE_PACKAGE)
  })
})

describe('TC62: a Runtime v4 below the MQTT minimum is refused with the minimum version', () => {
  it('refuses a build-only for the connected device before writing the bundle', async () => {
    const { result, errors, port } = await build(
      CLIENT_ONLY,
      { deviceContext, compileOnly: true },
      releaseBefore(MIN_MQTT_RUNTIME_VERSION),
    )

    expect(result.success).toBe(false)
    expect(errors.some((message) => needsMinVersion().test(message))).toBe(true)
    expect(port.materializeRuntimeV4Bundle).not.toHaveBeenCalled()
  })

  it('refuses an upload to the device and uploads nothing', async () => {
    const { result, errors, port } = await build(
      CLIENT_ONLY,
      { deviceContext, compileOnly: false },
      releaseBefore(MIN_MQTT_RUNTIME_VERSION),
    )

    expect(result.success).toBe(false)
    expect(errors.some((message) => needsMinVersion().test(message))).toBe(true)
    expect(port.uploadRuntimeV4).not.toHaveBeenCalled()
  })
})

/** The project certificate list with the one entry "plant-ca" holding `pem`, to spread into `projectData`. */
const certificateList = (pem: string) => ({ certificates: [{ name: 'plant-ca', pem }] })

describe('the Runtime v4 build carries the project certificate table', () => {
  it('ships openplc_project_certs.cpp beside the generated sources, a table a program reads "plant-ca" from', async () => {
    const { result, seen } = await build(CLIENT_ONLY, {
      projectData: { ...projectData, ...certificateList(PLANT_CA_2026) },
    })

    expect(result.success).toBe(true)
    const table = seen.bundle?.['openplc_project_certs.cpp']
    expect(readCompiledCertTable(typeof table === 'string' ? table : '')).toEqual([
      { name: 'plant-ca', pem: PLANT_CA_2026 },
    ])
  })

  it('AS-ED-03: stops on an entry whose PEM closes a C++ literal, naming the entry and the field "PEM", and writes nothing', async () => {
    const { result, errors, port } = await build(CLIENT_ONLY, {
      projectData: { ...projectData, ...certificateList(craftedPem('AS-ED-03')) },
    })

    expect(result.success).toBe(false)
    expect(errors).toEqual([
      'Error generating certificate table: certificate entry "plant-ca", field "PEM": not a certificate.',
      'Stopping compilation process.',
    ])
    expect(port.materializeRuntimeV4Bundle).not.toHaveBeenCalled()
  })
})
