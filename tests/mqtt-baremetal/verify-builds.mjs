#!/usr/bin/env node
/**
 * Builds project "mqtt-limits" for each board of the MQTT board set and checks its RAM headroom (TC75 evidence).
 *
 * Everything runs in this process, as the editor-only fixture
 * `src/backend/editor/package-trust/__tests__/fixtures/test-package-build.ts` does: the VPPs are built fresh from
 * openplc-packages (`scripts/build.ts --unsigned`) and signed with a key made for this run (`scripts/keygen.ts`,
 * `scripts/sign.ts`); each is extracted and installed by hand (`installByHand`) into a scratch `userData`, which
 * `electron`'s stubbed `app.getPath` returns; `PackageManagerModule` checks them with the trust test kit's verifier for
 * that key; each board is resolved with `BoardInfoResolver` and `resolveBoardSelection`; the class project goes
 * through `runCompilePipeline` with its devices, servers and Network state; and arduino-cli compiles the firmware with
 * the product's arguments (`buildArduinoCliCompileArgs`, `mergeStandardFlags`). No Electron process runs and the
 * product's trust anchor is untouched.
 *
 * The board set: the representatives below, every carrier device whose `maxDataSize` figure is from 32 KB to under
 * 128 KB, and every MQTT carrier device whose figure comes from the manifest (`manifestRam`). A board from 32 KB to
 * under 128 KB passes when free RAM (`maximum_data_size` - static data) is at least 25 % of `maximum_data_size` and at
 * least 8,192 bytes; a board with a manifest figure must keep its static data below it; every other board must build
 * and fit flash or its app partition. A device in the packages' class override map (`mqtt-class-overrides.json`) takes
 * the listed class, and its free RAM is reported against the listed `staticLimit`.
 *
 * arduino-cli is the editor's (`resources/bin/<platform>/<arch>/arduino-cli`); cores come from `--arduino-data`
 * (default ~/.arduino15) and libraries from `--arduino-user` (default the editor's
 * ~/.config/open-plc-editor/arduino/user). A missing core or library is reported with the command that installs it,
 * and that board is not built; nothing is installed.
 *
 *   node tests/mqtt-baremetal/verify-builds.mjs [--json] [--packages <dir>] [--only <id,...>]
 *     [--arduino-data <dir>] [--arduino-user <dir>] [--log <dir>] [--string-length <n>] [--tls]
 *
 * `--log <dir>` keeps each board's arduino-cli command and output in `<dir>/<board>.log`. `--string-length <n>` builds
 * every board with `stringLength` n in its MQTT profile instead of the one its manifest gives. `--tls` builds only the
 * TLS boards (`TLS_BOARDS`) with TLS on: every MQTT_CLIENT of the class project gets `TLS := TRUE` and
 * `CA_CERT := 'plant-ca'`, the project lists Plant CA 2026 as `plant-ca`, and a build whose `mqtt_config.h` does not
 * set `MQTT_TLS_ENABLED` 1 or that has no `project_certs.h` fails.
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import Module, { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const SRC = join(ROOT, 'src')
const SOURCES = join(ROOT, 'resources', 'sources')
const PROJECTS = join(HERE, 'projects', 'mqtt-limits')
const ARDUINO_CLI = join(ROOT, 'resources', 'bin', process.platform, process.arch, 'arduino-cli')
const KIB = 1024
const HEADROOM_LOW = 32 * KIB
const HEADROOM_HIGH = 128 * KIB
const MIN_FREE_SHARE = 0.25
const MIN_FREE_BYTES = 8192
const CLASS_M_FROM = 64 * KIB
const CLASS_L_FROM = 256 * KIB
const BUILD_TIMEOUT_MS = 30 * 60 * 1000
/** The devices `--tls` builds: the dual-core ESP32 boards whose manifests declare MQTT over TLS. */
const TLS_BOARDS = ['esp32-wroom', 'arduino-nano-esp32', 'sequent-esp32-pi', 'esp32-s3']
/** The project certificate name the `--tls` programs give CA_CERT. */
const TLS_CA_NAME = 'plant-ca'

/**
 * The representative boards: device id, package, and the Network screen choice the build uses (`interface`, and
 * `eth_driver` for an SPI Ethernet module). A device listed twice is built once per choice.
 */
const REPRESENTATIVES = [
  { id: 'esp32-wroom', pkg: 'com.openplc.espressif', net: { interface: 'Wi-Fi' } },
  { id: 'arduino-nano-esp32', pkg: 'com.openplc.arduino', net: { interface: 'Wi-Fi' } },
  { id: 'sequent-esp32-pi', pkg: 'com.openplc.sequent-microsystems', net: { interface: 'Wi-Fi' } },
  { id: 'esp32-s3', pkg: 'com.openplc.espressif', net: { interface: 'Wi-Fi' } },
  { id: 'esp32-c3', pkg: 'com.openplc.espressif', net: { interface: 'Wi-Fi' } },
  { id: 'arduino-opta', pkg: 'com.openplc.arduino-industrial', net: { interface: 'Ethernet' } },
  { id: 'arduino-giga', pkg: 'com.openplc.arduino', net: { interface: 'Wi-Fi' } },
  { id: 'p1am-200', pkg: 'com.automationdirect.p1am', net: { interface: 'Ethernet' } },
  { id: 'p1am-100', pkg: 'com.automationdirect.p1am', net: { interface: 'Ethernet' } },
  { id: 'blackpill-stm32-f411ce-dfu', pkg: 'com.openplc.stm32-community', net: { interface: 'Ethernet' } },
  { id: 'esp8266-nodemcu', pkg: 'com.openplc.espressif', net: { interface: 'Wi-Fi' } },
  { id: 'esp8266-d1-mini', pkg: 'com.openplc.espressif', net: { interface: 'Wi-Fi' } },
  { id: 'mkr-wifi', pkg: 'com.openplc.arduino', net: { interface: 'Wi-Fi' } },
  { id: 'nano-33-iot', pkg: 'com.openplc.arduino', net: { interface: 'Wi-Fi' } },
  { id: 'nano-rp2040-connect', pkg: 'com.openplc.arduino', net: { interface: 'Wi-Fi' } },
  { id: 'raspberry-pico-w', pkg: 'com.openplc.raspberry-pi', net: { interface: 'Wi-Fi' } },
  { id: 'raspberry-pico-w', pkg: 'com.openplc.raspberry-pi', net: { interface: 'Ethernet', eth_driver: 'wiznet' } },
  { id: 'arduino-uno-r4', pkg: 'com.openplc.arduino', net: { interface: 'Ethernet', eth_driver: 'wiznet' } },
  { id: 'arduino-uno-r4', pkg: 'com.openplc.arduino', net: { interface: 'Ethernet', eth_driver: 'enc28j60' } },
]

function parseArgs(argv) {
  const opts = {
    json: false,
    packages: resolve(ROOT, '..', 'openplc-packages'),
    only: null,
    arduinoData: join(homedir(), '.arduino15'),
    arduinoUser: join(homedir(), '.config', 'open-plc-editor', 'arduino', 'user'),
    log: null,
    stringLength: null,
    tls: false,
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true
    else if (argv[i] === '--packages') opts.packages = resolve(argv[++i])
    else if (argv[i] === '--only') opts.only = new Set(argv[++i].split(','))
    else if (argv[i] === '--arduino-data') opts.arduinoData = resolve(argv[++i])
    else if (argv[i] === '--arduino-user') opts.arduinoUser = resolve(argv[++i])
    else if (argv[i] === '--log') opts.log = resolve(argv[++i])
    else if (argv[i] === '--string-length') opts.stringLength = Number(argv[++i])
    else if (argv[i] === '--tls') opts.tls = true
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  return opts
}

function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options })
}

const outputOf = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`

function must(r, what) {
  if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status ?? r.signal}):\n${outputOf(r)}`)
  return r.stdout
}

/**
 * The editor modules the build uses, loaded through ts-node, with `electron` replaced by a stub whose `app.getPath`
 * returns paths under `userData` and whose app is not packaged, so paths resolve from the repository.
 */
function loadEditor(userData) {
  const app = {
    isPackaged: false,
    getPath: (name) => (name === 'userData' ? userData : join(userData, name)),
    getAppPath: () => ROOT,
    getVersion: () => '0.0.0-verify-builds',
    getName: () => 'openplc-editor',
    on: () => app,
    whenReady: () => Promise.resolve(),
  }
  const electron = { app }
  const load = Module._load
  Module._load = function loadWithElectronStub(request, ...rest) {
    return request === 'electron' ? electron : load.call(this, request, ...rest)
  }
  process.chdir(ROOT)
  const require = createRequire(import.meta.url)
  require('ts-node').register({ transpileOnly: true, project: join(ROOT, 'tsconfig.json') })
  require('tsconfig-paths').register({ baseUrl: ROOT, paths: { '@root/*': ['./src/*'] } })
  const from = (path) => require(join(SRC, path))
  return {
    ...from('backend/shared/firmware/hals-loader.ts'),
    ...from('backend/shared/hardware/board-info-resolver.ts'),
    ...from('backend/shared/compile/pipeline.ts'),
    ...from('backend/shared/compile/steps/resolve-board-selection.ts'),
    ...from('backend/shared/compile/steps/merge-strucpp-runtime-into-skeleton.ts'),
    ...from('backend/shared/firmware/build-arduino-cli-args.ts'),
    ...from('backend/shared/hmi/firmware/ram-overflow.ts'),
    ...from('backend/shared/packages/arduino-dependencies.ts'),
    ...from('backend/shared/library/__tests__/fixtures/bundled-libraries.ts'),
    ...from('backend/shared/library/__tests__/fixtures/mqtt-demo.ts'),
    ...from('backend/shared/simulator/__tests__/fixtures/firmware-skeleton.ts'),
    ...from('backend/editor/package-manager/package-manager-module.ts'),
    ...from('backend/editor/package-manager/extract-vpp-archive.ts'),
    ...from('backend/editor/package-manager/read-package-file.ts'),
    ...from('backend/editor/package-trust/__tests__/fixtures/sign-test-package.ts'),
    ...from('backend/editor/package-trust/__tests__/fixtures/trust-test-kit.ts'),
    ...from('backend/editor/compiler/compiler-module.ts'),
    ...from('backend/editor/compiler/editor-compiler-platform-port.ts'),
    ...from('backend/editor/services/user-service/data/types.ts'),
    ...from('frontend/utils/__tests__/fixtures/project-certificates.ts'),
  }
}

/** Every arduino-cli device of the packages checkout, with its package and FQBN. */
function packageDevices(packagesDir) {
  const devices = []
  const root = join(packagesDir, 'packages')
  for (const pkg of readdirSync(root)) {
    const file = join(root, pkg, 'manifest.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const licensable = (manifest.devices ?? []).some((d) => d.capabilities?.isLicensable === true)
    for (const device of manifest.devices ?? []) {
      if (device.target?.type !== 'arduino-cli') continue
      devices.push({ pkg, licensable, id: device.id, name: device.name, fqbn: device.target.platform, device })
    }
  }
  return devices
}

/** A recorded figure in bytes: a number, or a `manifestRam` text such as "256 KB". */
function figureBytes(value) {
  if (typeof value === 'number') return value
  const match = /^(\d+)\s*KB$/i.exec(String(value ?? '').trim())
  return match ? Number(match[1]) * KIB : null
}

/** The class of a board: its class override entry's, else the one of its RAM figure; null without either. */
function classOf(override, figure) {
  if (override) return override.class
  return figure === null ? null : figure < CLASS_M_FROM ? 'S' : figure < CLASS_L_FROM ? 'M' : 'L'
}

/** The board's entry in the class override map, or undefined when the map does not list its device id. */
const overrideOf = (overrides, board) => (Object.hasOwn(overrides, board.id) ? overrides[board.id] : undefined)

/** The carrier gate of the packages' data checks: a `Network` screen and `networkInterfaces` not explicitly empty. */
function hasCarrier(device) {
  const interfaces = device.networkInterfaces
  return device.screens?.Network !== undefined && !(Array.isArray(interfaces) && interfaces.length === 0)
}

/** The boards to build: the representatives, then the carrier devices from 32 KB to under 128 KB and the manifest-figure MQTT devices. */
function boardSet(devices, table) {
  const find = (id, pkg) => devices.find((d) => d.id === id && (pkg === undefined || d.pkg === pkg))
  const boards = []
  const seen = new Set()
  const add = (device, net, reason) => {
    const key = `${device.pkg}/${device.id}/${JSON.stringify(net)}`
    if (seen.has(key)) return
    seen.add(key)
    boards.push({ ...device, net, reason })
  }
  for (const rep of REPRESENTATIVES) {
    const device = find(rep.id, rep.pkg)
    if (device) add(device, rep.net, 'representative')
    else boards.push({ id: rep.id, pkg: rep.pkg, net: rep.net, reason: 'representative', missing: true })
  }
  const covered = new Set(boards.map((b) => b.id))
  for (const device of devices) {
    if (covered.has(device.id) || device.licensable || !hasCarrier(device.device)) continue
    const figure = table.maxDataSize[device.fqbn]
    const fromManifest = table.manifestRam[device.fqbn] !== undefined && device.device.capabilities?.mqttClient === true
    const inBand = typeof figure === 'number' && figure >= HEADROOM_LOW && figure < HEADROOM_HIGH
    if (!inBand && !fromManifest) continue
    const interfaces = device.device.networkInterfaces ?? []
    const iface = interfaces.length === 0 || interfaces.includes('Ethernet') ? 'Ethernet' : interfaces[0]
    add(device, { interface: iface }, inBand ? 'carrier 32-128 KB' : 'manifest figure')
    covered.add(device.id)
  }
  return boards
}

/** Makes this run's signing key with `scripts/keygen.ts` and moves the pair out of the checkout into `work`. */
function makeKey(packagesDir, work) {
  const keyId = `verify-builds-${process.pid}`
  must(run('npx', ['tsx', 'scripts/keygen.ts', '--keyId', keyId], { cwd: packagesDir }), 'keygen')
  const moved = {}
  for (const kind of ['private', 'public']) {
    moved[kind] = join(work, `${keyId}.${kind}.pem`)
    renameSync(join(packagesDir, 'keys', `${keyId}.${kind}.pem`), moved[kind])
  }
  return { keyId, privateKey: moved.private, publicKeyPem: readFileSync(moved.public, 'utf8') }
}

/** Builds each package unsigned and signs the VPP with the run's key; returns the VPPs by package and the failures. */
function buildPackages(packagesDir, packages, key, work) {
  const out = join(work, 'vpp')
  mkdirSync(out, { recursive: true })
  const vpps = new Map()
  const failed = []
  for (const pkg of packages) {
    const r = run('npx', ['tsx', 'scripts/build.ts', '--package', pkg, '--unsigned'], { cwd: packagesDir })
    const built = /Built: (.+\.vpp)/.exec(r.stdout ?? '')
    if (r.status !== 0 || !built) {
      failed.push({ pkg, reason: outputOf(r).trim().split('\n').slice(-3).join(' ') })
      continue
    }
    const vpp = join(out, basename(built[1].trim()))
    renameSync(built[1].trim(), vpp)
    const s = run('npx', ['tsx', 'scripts/sign.ts', '--key', key.privateKey, '--keyId', key.keyId, vpp], {
      cwd: packagesDir,
    })
    if (s.status !== 0) failed.push({ pkg, reason: outputOf(s).trim().split('\n').slice(-2).join(' ') })
    else vpps.set(pkg, vpp)
  }
  return { vpps, failed }
}

/** Extracts each signed VPP and installs it by hand into `userData/packages`, as the fixture does. */
async function installPackages(editor, vpps, devices, userData, work) {
  const packagesDir = join(userData, 'packages')
  mkdirSync(packagesDir, { recursive: true })
  for (const [pkg, vpp] of vpps) {
    const extracted = join(work, 'extracted', pkg)
    await editor.extractVppArchive(vpp, extracted)
    const names = devices.filter((d) => d.pkg === pkg).map((d) => d.name)
    editor.installByHand(packagesDir, pkg, extracted, names)
  }
}

/** The arduino-cli configuration of this run: the editor's, with the given cores and libraries and a scratch cache. */
function writeArduinoConfig(editor, opts, userData, work) {
  const quote = (path) => JSON.stringify(path)
  const file = join(userData, 'User', 'arduino-cli.yaml')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `directories:\n  data: ${quote(opts.arduinoData)}\n  user: ${quote(opts.arduinoUser)}\n` +
      `  builtin:\n    libraries: ${quote(join(homedir(), 'Arduino', 'libraries'))}\n` +
      `build_cache:\n  path: ${quote(join(work, 'arduino-cache'))}\n${editor.ARDUINO_DATA.trimStart()}`,
  )
  return file
}

/** The cores and libraries arduino-cli sees with `config`. */
function installedArduino(editor, config) {
  const cores = must(run(ARDUINO_CLI, ['core', 'list', '--json', '--config-file', config]), 'arduino-cli core list')
  const libs = must(run(ARDUINO_CLI, ['lib', 'list', '--json', '--config-file', config]), 'arduino-cli lib list')
  return editor.parseInstalledArduinoState(cores, libs)
}

/** The commands that install what `board` needs and `installed` lacks: its pinned core, its libraries and the global ones. */
function missingFor(editor, board, installed, opts) {
  const own = editor.collectArduinoDependencies({ devices: [board.device] })
  const needed = {
    cores: own.cores,
    libraries: [...new Set([...editor.STARTUP_ARDUINO_DEPENDENCIES.libraries, ...own.libraries])],
    gitLibraries: own.gitLibraries,
  }
  const env = `ARDUINO_DIRECTORIES_DATA=${JSON.stringify(opts.arduinoData)} ARDUINO_DIRECTORIES_USER=${JSON.stringify(opts.arduinoUser)}`
  return editor
    .planDependencyInstall(needed, installed)
    .flatMap((step) => editor.dependencyStepArgs(step))
    .map((args) => `${env} ${JSON.stringify(ARDUINO_CLI)} ${args.map((a) => JSON.stringify(a)).join(' ')}`)
}

/**
 * A copy of the class project for `board`, its Network screen set to the board's choice; with `tls`, every
 * MQTT_CLIENT connects over TLS with CA `TLS_CA_NAME`.
 */
function projectFor(board, cls, work, tls) {
  const dir = join(work, 'projects', `${board.id}-${board.net.interface}-${board.net.eth_driver ?? 'default'}`)
  cpSync(join(PROJECTS, `class-${cls.toLowerCase()}`), dir, { recursive: true })
  const file = join(dir, 'devices', 'configuration.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const base = config.vendorScreenData?.network ?? {}
  const network = { ...base, ...board.net, enabled: true }
  if (board.net.interface === 'Ethernet') network.mac_address = network.mac_address ?? 'DE:AD:BE:EF:00:01'
  else
    Object.assign(network, {
      wifi_ssid: base.wifi_ssid ?? 'OPENPLC-BENCH',
      wifi_password: base.wifi_password ?? 'set-on-the-bench',
    })
  config.deviceBoard = board.name
  config.vendorScreenData = { ...(config.vendorScreenData ?? {}), network }
  config.vendorScreenDataByBoard = { [board.name]: { network } }
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  if (tls) {
    const program = join(dir, 'pous', 'programs', 'main.st')
    const st = readFileSync(program, 'utf8')
    const withTls = st.replaceAll('TLS := FALSE', `TLS := TRUE, CA_CERT := '${TLS_CA_NAME}'`)
    if (withTls === st) throw new Error(`${program} has no MQTT_CLIENT with TLS := FALSE to turn TLS on`)
    writeFileSync(program, withTls)
  }
  return dir
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** The firmware skeleton as the editor loads it for arduino-cli: `arduino/` as `src/`, `Baremetal/` as the sketch folder. */
function arduinoSkeleton(editor) {
  return {
    ...editor.readSourceTree(join(SOURCES, 'arduino'), 'src', false),
    ...editor.readSourceTree(join(SOURCES, 'Baremetal'), 'examples/Baremetal', false),
  }
}

/** The bundled avr-libstdcpp headers copied to a path without spaces, as the editor does for AVR cores. */
function avrLibStdCpp(core, work) {
  if (!core?.startsWith('arduino:avr') && !core?.startsWith('arduino:megaavr')) return undefined
  const dir = join(work, 'avr-libstdcpp', 'include')
  if (!existsSync(dir)) cpSync(join(SOURCES, 'avr-libstdcpp', 'include'), dir, { recursive: true })
  return dir
}

/** The arduino-cli argv of the editor's `handleCompileArduinoProgram` for `info`, compiling `compilationPath`. */
function compileArgv(editor, info, compilationPath, selectedPlatformOptions, config, work) {
  const avrInclude = avrLibStdCpp(info.core, work)
  const cxxFlags = info.compilerFlags?.cxx_flags ? [...info.compilerFlags.cxx_flags] : []
  if (avrInclude) cxxFlags.push(`-I${avrInclude}`)
  const effectiveCxxFlags = editor.mergeStandardFlags(cxxFlags, info.core)
  const compileEntry = {
    platform: info.platform,
    core: info.core,
    c_flags: info.compilerFlags?.c_flags,
    cxx_flags: info.compilerFlags?.cxx_flags,
    ld_flags: info.compilerFlags?.ld_flags,
    max_data_size: info.maxDataSize,
  }
  return [
    ...editor.buildArduinoCliCompileArgs(compileEntry, {
      sketchPath: join(compilationPath, 'examples', 'Baremetal', 'Baremetal.ino'),
      libraryPath: join(compilationPath, 'src'),
      avrLibStdCppInclude: avrInclude,
      cleanBuild: true,
    }),
    '--fqbn',
    editor.CompilerModule.applyPlatformOptions(info.platform, info.platformOptions, selectedPlatformOptions),
    ...(effectiveCxxFlags.length > 0
      ? ['--build-property', `compiler.cpp.extra_flags=${effectiveCxxFlags.join(' ')}`]
      : []),
    ...(info.precompiledLibraryDir ? ['--library', info.precompiledLibraryDir] : []),
    '--config-file',
    config,
  ]
}

/** Builds the class project at `projectDir` for `board` through the shared pipeline and arduino-cli. */
async function buildBoard(editor, ctx, board, projectDir) {
  const { resolver, config, work } = ctx
  const selection = editor.resolveBoardSelection(resolver, board.name)
  if (!selection.ok) return { ok: false, error: selection.error, output: '' }
  const capabilities = selection.boardEntry.capabilities
  if (ctx.stringLength !== null && capabilities?.mqttClient === true)
    selection.boardEntry.capabilities = {
      ...capabilities,
      mqtt: { ...capabilities.mqtt, stringLength: ctx.stringLength },
    }
  const integrity = ctx.packageManager.verifyBoardPackageIntegrity(board.name)
  if (!integrity.ok) return { ok: false, error: `package integrity: ${integrity.error ?? 'refused'}`, output: '' }
  const info = resolver.resolve(board.name)
  if (!info.halSourceFile) return { ok: false, error: 'the board resolved no HAL source', output: '' }

  const skeleton = arduinoSkeleton(editor)
  const runtimeHeaders = editor.readSourceTree(
    join(ROOT, 'node_modules', 'strucpp', 'src', 'runtime', 'include'),
    'strucpp_runtime/include',
    false,
  )
  const staticFirmwareFiles = editor.mergeStrucppRuntimeIntoSkeleton({
    firmwareSkeleton: skeleton,
    strucppRuntimeHeaders: runtimeHeaders,
  })
  const firmwareSkeleton = editor.mergeStrucppRuntimeIntoSkeleton({
    firmwareSkeleton: skeleton,
    strucppRuntimeHeaders: runtimeHeaders,
    boardHalContent: readFileSync(info.halSourceFile, 'utf8'),
  })
  for (const file of info.licenseStoreFiles ?? [])
    firmwareSkeleton[`examples/Baremetal/${basename(file)}`] = readFileSync(file, 'utf8')

  const deviceConfig = readJson(join(projectDir, 'devices', 'configuration.json'))
  const vendorScreenData = deviceConfig.vendorScreenData ?? {}
  const pins = readJson(join(projectDir, 'devices', 'pin-mapping.json'))
  const serversDir = join(projectDir, 'devices', 'servers')
  const servers = existsSync(serversDir)
    ? readdirSync(serversDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => readJson(join(serversDir, f)))
    : []
  const programSt = editor.withConfiguration(readFileSync(join(projectDir, 'pous', 'programs', 'main.st'), 'utf8'))
  const compilationPath = join(projectDir, 'build', board.id)
  const argv = compileArgv(editor, info, compilationPath, deviceConfig.selectedPlatformOptions ?? {}, config, work)

  const seen = { output: '', status: null }
  const refuse = () => Promise.reject(new Error('a step ran that this build does not take'))
  const port = {
    computeMd5: () => Promise.resolve('a'.repeat(32)),
    transpileToSt: () => Promise.resolve({ ok: true, programSt }),
    compileArduino: async (args) => {
      await editor.syncBuildFolder(compilationPath, args.files, staticFirmwareFiles)
      const r = run(ARDUINO_CLI, argv, { timeout: BUILD_TIMEOUT_MS })
      seen.output = outputOf(r)
      seen.status = r.status
      if (ctx.log) writeFileSync(join(ctx.log, `${basename(projectDir)}.log`), [argv.join(' '), seen.output].join('\n'))
      return { ok: r.status === 0 }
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
  const errors = []
  const warnings = []
  const result = await editor.runCompilePipeline(
    {
      projectData: {
        pous: [],
        dataTypes: [],
        configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
        servers,
        remoteDevices: [],
        libraries: [],
        ...(ctx.tls ? { certificates: [{ name: TLS_CA_NAME, pem: editor.PLANT_CA_2026 }] } : {}),
      },
      boardTarget: board.name,
      boardRuntime: selection.boardRuntime,
      boardEntry: selection.boardEntry,
      devicePinMapping: Array.isArray(pins) ? pins : (pins[board.name] ?? []),
      isSimulator: selection.isSimulator,
      isRuntimeV4: selection.isRuntimeV4,
      isRuntimeV3: selection.isRuntimeV3,
      compileOnly: true,
      libraryArchives: editor.bundledBuildLibraries(),
      missingLibraries: [],
      firmwareSkeleton,
      strucppRuntimeHeaders: {},
      avrLibStdCppInclude: avrLibStdCpp(info.core, work) ?? '',
      arduinoCliParallel: true,
      vppModbusState: { serial: vendorScreenData.serial, network: vendorScreenData.network },
      vendorScreenData,
      hmi: null,
    },
    port,
    (event) => {
      if (event.level === 'error') errors.push(event.message)
      if (event.level === 'warning') warnings.push(event.message)
    },
  )
  const tls = tlsBuiltIn(compilationPath)
  const tlsMissing = ctx.tls && seen.status === 0 && !(tls.enabled && tls.certsHeader)
  const ok = result.success === true && seen.status === 0 && !tlsMissing
  const error = ok
    ? null
    : tlsMissing
      ? `TLS was not built in (MQTT_TLS_ENABLED 1: ${tls.enabled}, project_certs.h: ${tls.certsHeader})`
      : seen.status === null
        ? errors.join(' | ') || 'the pipeline never reached arduino-cli'
        : compilerErrors(seen.output)
  return {
    ok,
    error,
    tls: tls.enabled,
    output: seen.output,
    socketWarnings: warnings.filter((w) => /sockets needed/.test(w)),
    elf: ok ? exportedElf(compilationPath) : null,
  }
}

/** Whether the build folder's `mqtt_config.h` sets `MQTT_TLS_ENABLED` 1, and whether it holds `project_certs.h`. */
function tlsBuiltIn(compilationPath) {
  const config = join(compilationPath, 'src', 'mqtt_config.h')
  const enabled = existsSync(config) && /^#define MQTT_TLS_ENABLED 1\b/m.test(readFileSync(config, 'utf8'))
  return { enabled, certsHeader: existsSync(join(compilationPath, 'src', 'project_certs.h')) }
}

/** The first compiler errors of a failed arduino-cli run, or its last lines when it names none. */
function compilerErrors(output) {
  const lines = output.split('\n').map((line) => line.trim())
  const errors = lines.filter((line) => /: (fatal )?error: |undefined reference to /.test(line))
  return (errors.length > 0 ? errors.slice(0, 4) : lines.filter(Boolean).slice(-3)).join(' | ')
}

/**
 * The size report of a build: static data and its maximum, flash use and its maximum (the app partition on ESP32).
 * Reads arduino-cli's report and, where a core prints its own (ESP8266 `sizes.py`), that one.
 */
function sizeReport(output) {
  const text = output.replace(/\r?\n/g, ' ')
  const ram =
    /Global variables use (\d+) bytes[^.]*\.(?: Maximum is (\d+) bytes)?/i.exec(text) ??
    /Variables and constants in RAM \(global, static\), used (\d+) \/ (\d+) bytes/i.exec(text)
  const flash =
    /Sketch uses (\d+) bytes \(\d+%\) of program storage space\. Maximum is (\d+) bytes/i.exec(text) ??
    /Code in flash \(default, ICACHE_FLASH_ATTR\), used (\d+) \/ (\d+) bytes/i.exec(text)
  return {
    staticData: ram ? Number(ram[1]) : null,
    staticDataSource: ram ? 'size report' : null,
    maxData: ram?.[2] ? Number(ram[2]) : null,
    flash: flash ? Number(flash[1]) : null,
    flashMax: flash ? Number(flash[2]) : null,
  }
}

/** Sizes of the `.data` and `.bss` sections of an ELF32 little-endian image, as the SAMD cores' size recipe counts them. */
function elfStaticData(file) {
  const elf = readFileSync(file)
  if (elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 1 || elf[5] !== 1) return null
  const shoff = elf.readUInt32LE(0x20)
  const shentsize = elf.readUInt16LE(0x2e)
  const shnum = elf.readUInt16LE(0x30)
  const names = shoff + elf.readUInt16LE(0x32) * shentsize + 16
  const namesOffset = elf.readUInt32LE(names)
  let total = 0
  for (let i = 0; i < shnum; i++) {
    const header = shoff + i * shentsize
    const nameStart = namesOffset + elf.readUInt32LE(header)
    const name = elf.toString('latin1', nameStart, elf.indexOf(0, nameStart))
    if (name === '.data' || name === '.bss') total += elf.readUInt32LE(header + 20)
  }
  return total
}

/** The ELF arduino-cli exported (`--export-binaries`) next to the sketch of `compilationPath`, or null. */
function exportedElf(compilationPath) {
  const dir = join(compilationPath, 'examples', 'Baremetal', 'build')
  if (!existsSync(dir)) return null
  for (const board of readdirSync(dir)) {
    const file = join(dir, board, 'Baremetal.ino.elf')
    if (existsSync(file)) return file
  }
  return null
}

/** One results row: figures, class and the headroom verdict of one built board. */
function judge(board, table, override, build) {
  const recorded = figureBytes(table.maxDataSize[board.fqbn] ?? table.manifestRam[board.fqbn])
  const toolchain = build.maxData
  const figure = toolchain ?? recorded
  const source = toolchain !== null ? 'toolchain' : table.manifestRam[board.fqbn] !== undefined ? 'manifest' : 'table'
  const staticLimit = override?.staticLimit ?? null
  const limit = staticLimit ?? figure
  const free = limit !== null && build.staticData !== null ? limit - build.staticData : null
  let headroom = 'n/a'
  if (!build.ok) headroom = 'build failed'
  else if (figure !== null && figure >= HEADROOM_LOW && figure < HEADROOM_HIGH)
    headroom = free !== null && free >= MIN_FREE_SHARE * figure && free >= MIN_FREE_BYTES ? 'pass' : 'fail'
  else if (source === 'manifest') headroom = free !== null && free > 0 ? 'pass' : 'fail'
  return {
    board: board.name,
    device: board.id,
    package: board.pkg,
    network: `${board.net.interface}${board.net.eth_driver ? ` (${board.net.eth_driver})` : ''}`,
    fqbn: board.fqbn,
    recordedFigure: recorded,
    figure,
    figureSource: source,
    figureChanged: toolchain !== null && recorded !== null && toolchain !== recorded,
    class: classOf(override, figure),
    staticLimit,
    staticData: build.staticData,
    staticDataSource: build.staticDataSource,
    freeRam: free,
    headroom,
    flash: build.flash,
    flashMax: build.flashMax,
    partitionFit: build.ok ? build.flash === null || build.flashMax === null || build.flash <= build.flashMax : false,
    tls: build.tls === true,
    ramOverflow: build.ramOverflow,
    socketWarnings: build.socketWarnings ?? [],
    error: build.ok ? null : build.error,
  }
}

function printTable(result) {
  for (const gap of result.gaps) console.log(`GAP: ${gap}`)
  for (const f of result.packageFailures) console.log(`package ${f.pkg} not built: ${f.reason}`)
  for (const m of result.missing) console.log(`${m.board} not built, missing: ${m.commands.join(' && ')}`)
  const cols = [
    'board',
    'network',
    'fqbn',
    'recordedFigure',
    'figure',
    'figureSource',
    'class',
    'staticLimit',
    'staticData',
    'freeRam',
    'headroom',
    'flash',
    'flashMax',
    'partitionFit',
    'tls',
  ]
  const rows = [cols, ...result.rows.map((row) => cols.map((c) => String(row[c] ?? '-')))]
  const widths = cols.map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  for (const r of rows) console.log(r.map((cell, i) => cell.padEnd(widths[i])).join('  '))
  for (const row of result.rows.filter((r) => r.error)) console.log(`${row.board} (${row.network}): ${row.error}`)
  for (const row of result.rows.filter((r) => r.socketWarnings.length > 0))
    console.log(`${row.board} (${row.network}): ${row.socketWarnings.join(' ')}`)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const table = readJson(join(opts.packages, 'scripts', 'data', 'max-data-size.json'))
  const overrides = readJson(join(opts.packages, 'scripts', 'data', 'mqtt-class-overrides.json'))
  const result = { gaps: [], packageFailures: [], missing: [], rows: [] }
  if (!existsSync(ARDUINO_CLI)) {
    result.gaps.push(`no arduino-cli at ${ARDUINO_CLI}: run npm run setup:binaries`)
    return finish(opts, result, 3)
  }
  const work = mkdtempSync(join(tmpdir(), 'verify-builds-'))
  try {
    const userData = join(work, 'user-data')
    mkdirSync(userData)
    const editor = loadEditor(userData)
    const config = writeArduinoConfig(editor, opts, userData, work)
    const installed = installedArduino(editor, config)

    const devices = packageDevices(opts.packages)
    let boards = boardSet(devices, table)
    if (opts.only) boards = boards.filter((b) => opts.only.has(b.id))
    if (opts.tls) boards = boards.filter((b) => TLS_BOARDS.includes(b.id))
    for (const b of boards.filter((b) => b.missing))
      result.packageFailures.push({ pkg: b.pkg, reason: `no device ${b.id}` })
    boards = boards.filter((b) => !b.missing)
    const buildable = []
    for (const board of boards) {
      const commands = missingFor(editor, board, installed, opts)
      if (commands.length > 0) result.missing.push({ board: board.name, commands })
      else buildable.push(board)
    }

    const key = makeKey(opts.packages, work)
    const built = buildPackages(opts.packages, [...new Set(buildable.map((b) => b.pkg))], key, work)
    result.packageFailures.push(...built.failed)
    await installPackages(editor, built.vpps, devices, userData, work)
    const verifier = editor.loadModule(
      editor.generateTestModule(editor.SEED_A, { [key.keyId]: key.publicKeyPem }).source,
    )
    const packageManager = new editor.PackageManagerModule(verifier)
    const resolver = new editor.BoardInfoResolver({
      halsContent: editor.getHalsFile(),
      packageManager,
      resolveHalSourcePath: (rel) => join(SOURCES, 'hal', rel),
      resolvePackageRelativePath: (pkg, rel) => join(pkg, rel),
      readPackageFile: editor.readPackageFile,
    })
    if (opts.log) mkdirSync(opts.log, { recursive: true })
    const ctx = {
      resolver,
      packageManager,
      config,
      work,
      log: opts.log,
      stringLength: opts.stringLength,
      tls: opts.tls,
    }

    for (const board of buildable.filter((b) => built.vpps.has(b.pkg))) {
      const figure = figureBytes(table.maxDataSize[board.fqbn] ?? table.manifestRam[board.fqbn])
      const override = overrideOf(overrides, board)
      const projectDir = projectFor(board, classOf(override, figure) ?? 'S', work, opts.tls)
      if (!opts.json)
        console.error(
          `building ${board.name} (${board.net.interface}${board.net.eth_driver ? `, ${board.net.eth_driver}` : ''})`,
        )
      const outcome = await buildBoard(editor, ctx, board, projectDir)
      const report = sizeReport(outcome.output)
      if (report.staticData === null && outcome.elf) {
        report.staticData = elfStaticData(outcome.elf)
        report.staticDataSource = report.staticData === null ? null : 'elf'
      }
      const build = {
        ...outcome,
        ...report,
        ramOverflow: outcome.ok ? null : editor.staticRamOverflowBytes(outcome.output),
      }
      result.rows.push(judge(board, table, override, build))
      rmSync(join(projectDir, 'build'), { recursive: true, force: true })
    }
    const failed = result.rows.some((r) => r.headroom === 'fail' || r.headroom === 'build failed')
    const incomplete = result.missing.length > 0 || result.packageFailures.length > 0
    return finish(opts, result, failed ? 1 : incomplete ? 3 : 0)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function finish(opts, result, code) {
  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else printTable(result)
  process.exitCode = code
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err)
  process.exitCode = 2
})
