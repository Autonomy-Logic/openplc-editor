/**
 * Builds a program through the shared compile pipeline for the ESP32-WROOM device of a signed test package: the
 * package is written at test time with the trust test kit, installed as a user would and resolved by the editor's
 * package manager; STruC++ is real and arduino-cli is replaced by a port that keeps the files it would get. The test
 * file mocks `electron` and points `app.getPath` at `userData`.
 */
import { join } from 'node:path'

import type { CompilerPlatformPort } from '../../../../../middleware/shared/ports/compiler-platform-port'
import { getHalsFile } from '../../../../shared/firmware/hals-loader'
import { BoardInfoResolver, type HalsFileContent } from '../../../../shared/hardware/board-info-resolver'
import { bundledBuildLibraries } from '../../../../shared/library/__tests__/fixtures/bundled-libraries'
import { simulatorFirmwareSkeleton } from '../../../../shared/simulator/__tests__/fixtures/firmware-skeleton'
import {
  type PipelineProgressEvent,
  runCompilePipeline,
  type RunCompilePipelineArgs,
} from '../../../../shared/compile/pipeline'
import { resolveBoardSelection } from '../../../../shared/compile/steps/resolve-board-selection'
import type { PLCProjectCertificate, PLCProjectData } from '../../../../shared/types/PLC/open-plc'
import { PackageManagerModule } from '../../../package-manager/package-manager-module'
import { installByHand, signTestPackage } from './sign-test-package'
import { TEST_AUTONOMY_KEY, testVerifyTrustedPackage } from './trust-test-kit'

/** One build for a test package board. */
export interface TestPackageBuildOptions {
  /** The folder `app.getPath('userData')` returns for this test. */
  userData: string
  packageId: string
  /** The board name, also the package and device name. */
  board: string
  /** The device's `capabilities` in the package manifest. */
  capabilities: Record<string, unknown>
  /** Network carriers the device declares; when given, the device also ships a Network screen. */
  networkInterfaces?: string[]
  /** The Structured Text the transpiler hands to STruC++. */
  programSt: string
  servers?: NonNullable<PLCProjectData['servers']>
  remoteDevices?: NonNullable<PLCProjectData['remoteDevices']>
  vppModbusState?: RunCompilePipelineArgs['vppModbusState']
  /** The project certificate list. */
  certificates?: PLCProjectCertificate[]
  /** Builds the loop test readout into the firmware, as `--loop-test-readout` asks. */
  loopTestReadout?: boolean
}

/** What the build did: every event, the files arduino-cli would get, and whether the package verified. */
export interface TestPackageBuild {
  events: PipelineProgressEvent[]
  files: Record<string, string> | null
  integrityOk: boolean
}

/** The Network screen a device with `networkInterfaces` ships: the enable switch and the interface choice. */
const NETWORK_SCREEN = {
  sections: [
    {
      id: 'network',
      title: 'Network',
      layout: 'form',
      fields: [
        { id: 'enabled', label: 'Enable Network', type: 'boolean', default: false },
        { id: 'interface', label: 'Interface', type: 'select', optionsRef: 'board.networkInterfaces', options: [] },
      ],
    },
  ],
}

/** The test package's files: one ESP32-WROOM-like device named `board` with `capabilities`. */
function packageFiles(options: TestPackageBuildOptions): Record<string, string> {
  const network = options.networkInterfaces
    ? {
        screens: { Network: 'screens/network.json' },
        networkInterfaces: options.networkInterfaces,
      }
    : {}
  return {
    'manifest.json': JSON.stringify({
      formatVersion: '1.0',
      package: { id: options.packageId, name: options.board, version: '1.0.0' },
      devices: [
        {
          id: 'esp32-wroom',
          name: options.board,
          target: { type: 'arduino-cli', core: 'esp32:esp32', platform: 'esp32:esp32:esp32' },
          hal: { type: 'arduino-hal', source: 'hal/esp32.cpp' },
          serialPorts: ['Serial'],
          defaultSerial: 'Serial',
          capabilities: options.capabilities,
          ...network,
        },
      ],
    }),
    'hal/esp32.cpp': 'void hardwareInit() {}\n',
    ...(options.networkInterfaces ? { 'screens/network.json': JSON.stringify(NETWORK_SCREEN) } : {}),
  }
}

/** Signs, installs and resolves the test package, then builds `programSt` for its board, compile only. */
export async function buildForTestPackage(options: TestPackageBuildOptions): Promise<TestPackageBuild> {
  const { userData, packageId, board } = options
  const source = signTestPackage(join(userData, 'source'), {
    key: TEST_AUTONOMY_KEY,
    packageId,
    version: '1.0.0',
    files: packageFiles(options),
  })
  installByHand(join(userData, 'packages'), packageId, source.dir, [board])
  const packageManager = new PackageManagerModule(testVerifyTrustedPackage())
  const resolver = new BoardInfoResolver({
    halsContent: getHalsFile<HalsFileContent>(),
    packageManager,
    resolveHalSourcePath: (rel) => join(userData, 'hal', rel),
    resolvePackageRelativePath: (pkg, rel) => join(pkg, rel),
  })
  const selection = resolveBoardSelection(resolver, board)
  if (!selection.ok) throw new Error(selection.error)

  const seen: { files: Record<string, string> | null } = { files: null }
  const refuse = () => Promise.reject(new Error('a step ran that this target does not take'))
  const port: CompilerPlatformPort = {
    computeMd5: () => Promise.resolve('a'.repeat(32)),
    transpileToSt: () => Promise.resolve({ ok: true, programSt: options.programSt }),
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
  const events: PipelineProgressEvent[] = []
  await runCompilePipeline(
    {
      projectData: {
        pous: [],
        dataTypes: [],
        configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
        servers: options.servers ?? [],
        remoteDevices: options.remoteDevices ?? [],
        libraries: [],
        ...(options.certificates ? { certificates: options.certificates } : {}),
      },
      boardTarget: board,
      boardRuntime: 'arduino-cli',
      boardEntry: selection.boardEntry,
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
      ...(options.vppModbusState ? { vppModbusState: options.vppModbusState } : {}),
      ...(options.loopTestReadout !== undefined ? { loopTestReadout: options.loopTestReadout } : {}),
    },
    port,
    (event) => events.push(event),
  )
  return { events, files: seen.files, integrityOk: packageManager.verifyBoardPackageIntegrity(board).ok }
}
