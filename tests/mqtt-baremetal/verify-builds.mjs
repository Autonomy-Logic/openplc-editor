#!/usr/bin/env node
/**
 * Builds project "mqtt-limits" for every stock bare-metal board and records each build's outcome (TC75 and TC83
 * evidence).
 *
 * The packages come from a checkout of openplc-packages `origin/development` (`--packages`); the script refuses a
 * checkout whose `HEAD` that checkout's `origin/development` does not contain. Everything runs in this process, as the
 * editor-only fixture `src/backend/editor/package-trust/__tests__/fixtures/test-package-build.ts` does: the VPPs are
 * built fresh (`scripts/build.ts --unsigned`) and signed with a key made for this run (`scripts/keygen.ts`,
 * `scripts/sign.ts`); a licensable package without `trusted_keys.json` gets one holding a license key made for this
 * run (`scripts/gen-trusted-keys.ts`, removed at the end); each VPP is extracted and installed by hand
 * (`installByHand`) into a scratch `userData`, which `electron`'s stubbed `app.getPath` returns;
 * `PackageManagerModule` checks them with the trust test kit's verifier for that key; each board is resolved with
 * `BoardInfoResolver` and `resolveBoardSelection`; the class project goes through `runCompilePipeline` with its
 * devices, servers and Network state; and arduino-cli compiles the firmware with the product's arguments
 * (`buildArduinoCliCompileArgs`, `mergeStandardFlags`), its output reaching the pipeline as the editor's port gives it.
 * No Electron process runs and the product's trust anchor is untouched.
 *
 * The board set: every `arduino-cli` device that ships a `Network` screen, once per distinct FQBN and HAL and per
 * network interface it lists (an SPI Ethernet screen once per `eth_driver` option), with the network on; and every
 * `arduino-cli` device without a `Network` screen once, through the pipeline alone (skipped with `--no-mqtt`). Each
 * board's class, `staticLimit` and TLS come from the editor (`mqttBoardProfile`, `resolveTargetCapabilities`); the RAM
 * figures from the size report in the text the pipeline received (`mqttRamFit`). Pass or fail is the pipeline's: its
 * network refusal, RAM overflow and RAM margin checks.
 * Outcomes: `built`, `memory error`, `no network`, `firmware #error`, `library break`, `not built` (a missing core or
 * library, with the command that installs it; nothing is installed), and `failed` for anything else.
 *
 * arduino-cli is the editor's (`resources/bin/<platform>/<arch>/arduino-cli`); cores come from `--arduino-data`
 * (default ~/.arduino15) and libraries from `--arduino-user` (default the editor's
 * ~/.config/open-plc-editor/arduino/user).
 *
 *   node tests/mqtt-baremetal/verify-builds.mjs --packages <origin/development checkout> [--tls] [--no-mqtt] [--json]
 *     [--only <id,...>] [--log <dir>] [--arduino-data <dir>] [--arduino-user <dir>]
 *
 * `--log <dir>` keeps each build's arduino-cli command and output in `<dir>/<build>.log`. `--tls` builds only the
 * boards whose resolved capabilities have `mqtt.tls`, with TLS on: every MQTT_CLIENT of the class project gets
 * `TLS := TRUE` and `CA_CERT := 'plant-ca'`, the project lists Plant CA 2026 as `plant-ca`, and a build whose
 * `mqtt_config.h` does not set `MQTT_TLS_ENABLED` 1 or that has no `project_certs.h` fails. Exit 0 when every TC75
 * build of the run's mode (TLS or not) ends `built` at its class and every other build ends with one of the six
 * outcomes, 1 otherwise. `--no-mqtt` builds `projects/no-mqtt/` (one program, no MQTT block) instead of the class
 * project, with no TC75 gate; each record names its `project`.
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
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const SRC = join(ROOT, 'src')
const SOURCES = join(ROOT, 'resources', 'sources')
const PROJECTS = join(HERE, 'projects', 'mqtt-limits')
/** The project `--no-mqtt` builds: one program, no MQTT block, the network on. */
const NO_MQTT_PROJECT = join(HERE, 'projects', 'no-mqtt')
const ARDUINO_CLI = join(ROOT, 'resources', 'bin', process.platform, process.arch, 'arduino-cli')
const BUILD_TIMEOUT_MS = 30 * 60 * 1000
/** The project certificate name the `--tls` programs give CA_CERT. */
const TLS_CA_NAME = 'plant-ca'
/** The pipeline's message for an arduino-cli failure it has no more specific message for. */
const GENERIC_ARDUINO_FAILURE = 'Arduino compilation failed'

/** The builds TC75 lists: each must end `built` at its class. `driver` is the SPI Ethernet module, when it has one. */
const TC75_BUILDS = [
  { id: 'arduino-nano-esp32', interface: 'Wi-Fi', tls: true, sizeClass: 'L' },
  { id: 'esp32-c3', interface: 'Wi-Fi', tls: false, sizeClass: 'L' },
  { id: 'arduino-opta', interface: 'Ethernet', tls: false, sizeClass: 'L' },
  { id: 'p1am-200', interface: 'Ethernet', tls: false, sizeClass: 'L' },
  { id: 'esp32-wroom', interface: 'Wi-Fi', tls: true, sizeClass: 'M' },
  { id: 'sequent-esp32-pi', interface: 'Wi-Fi', tls: true, sizeClass: 'M' },
  { id: 'blackpill-stm32-f411ce-dfu', interface: 'Ethernet', tls: false, sizeClass: 'M' },
  { id: 'esp8266-d1-mini', interface: 'Wi-Fi', tls: false, sizeClass: 'S' },
  { id: 'arduino-uno-r4', interface: 'Ethernet', driver: 'wiznet', tls: false, sizeClass: 'S' },
  { id: 'arduino-uno-r4', interface: 'Ethernet', driver: 'enc28j60', tls: false, sizeClass: 'S' },
  { id: 'p1am-100', interface: 'Ethernet', tls: false, sizeClass: 'S' },
]

/** The outcomes a build may record without failing the run. */
const OUTCOMES = new Set(['built', 'memory error', 'no network', 'firmware #error', 'library break', 'not built'])

function parseArgs(argv) {
  const opts = {
    json: false,
    packages: null,
    only: null,
    arduinoData: join(homedir(), '.arduino15'),
    arduinoUser: join(homedir(), '.config', 'open-plc-editor', 'arduino', 'user'),
    log: null,
    tls: false,
    noMqtt: false,
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true
    else if (argv[i] === '--packages') opts.packages = resolve(argv[++i])
    else if (argv[i] === '--only') opts.only = new Set(argv[++i].split(','))
    else if (argv[i] === '--arduino-data') opts.arduinoData = resolve(argv[++i])
    else if (argv[i] === '--arduino-user') opts.arduinoUser = resolve(argv[++i])
    else if (argv[i] === '--log') opts.log = resolve(argv[++i])
    else if (argv[i] === '--tls') opts.tls = true
    else if (argv[i] === '--no-mqtt') opts.noMqtt = true
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  if (opts.packages === null)
    throw new Error('--packages <checkout of openplc-packages origin/development> is required')
  if (opts.tls && opts.noMqtt)
    throw new Error('--tls and --no-mqtt cannot be combined: the no-mqtt project has no MQTT_CLIENT')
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
 * The commit of the packages checkout; throws when it has modified tracked files or when its `origin/development` does
 * not contain it.
 */
function packagesCommit(packagesDir) {
  const dirty = must(
    run('git', ['-C', packagesDir, 'status', '--porcelain', '--untracked-files=no']),
    'git status --porcelain --untracked-files=no',
  )
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.slice(3))
  if (dirty.length > 0) throw new Error(`${packagesDir} has modified tracked files: ${dirty.join(', ')}`)
  const head = must(run('git', ['-C', packagesDir, 'rev-parse', 'HEAD']), 'git rev-parse HEAD').trim()
  const contained = run('git', ['-C', packagesDir, 'merge-base', '--is-ancestor', head, 'origin/development'])
  if (contained.status === 1)
    throw new Error(`${packagesDir} is at ${head}, which its origin/development does not contain`)
  must(contained, 'git merge-base --is-ancestor HEAD origin/development')
  return head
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
    ...from('backend/shared/mqtt/firmware/network-check.ts'),
    ...from('backend/shared/mqtt/firmware/ram-fit.ts'),
    ...from('middleware/shared/utils/target-capabilities/index.ts'),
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

/** Every arduino-cli device of the packages checkout, with its package and FQBN; non-licensable packages first. */
function packageDevices(packagesDir) {
  const root = join(packagesDir, 'packages')
  const packages = []
  for (const pkg of readdirSync(root).sort()) {
    const file = join(root, pkg, 'manifest.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const licensable = (manifest.devices ?? []).some((d) => d.capabilities?.isLicensable === true)
    packages.push({ pkg, licensable, manifest })
  }
  packages.sort((a, b) => Number(a.licensable) - Number(b.licensable))
  const devices = []
  for (const { pkg, licensable, manifest } of packages) {
    for (const device of manifest.devices ?? []) {
      if (device.target?.type !== 'arduino-cli') continue
      devices.push({ pkg, licensable, id: device.id, name: device.name, fqbn: device.target.platform, device })
    }
  }
  return devices
}

/** The `eth_driver` option values of a device's Network screen, or [] when the screen has no such field. */
function ethDrivers(packagesDir, device) {
  const file = join(packagesDir, 'packages', device.pkg, device.device.screens.Network)
  const screen = JSON.parse(readFileSync(file, 'utf8'))
  for (const section of screen.sections ?? []) {
    const field = (section.fields ?? []).find((f) => f.id === 'eth_driver')
    if (field) return (field.options ?? []).map((o) => (typeof o === 'string' ? o : o.value))
  }
  return []
}

/** The Network screen choices of a device: each interface it lists, Ethernet once per `eth_driver` option. */
function networkChoices(packagesDir, device) {
  const choices = []
  for (const iface of device.device.networkInterfaces ?? []) {
    const drivers = iface === 'Ethernet' ? ethDrivers(packagesDir, device) : []
    if (drivers.length === 0) choices.push({ interface: iface })
    else for (const driver of drivers) choices.push({ interface: iface, eth_driver: driver })
  }
  return choices
}

/**
 * The builds of the run: one per distinct FQBN and HAL and per Network choice for the devices with a Network screen
 * (or one with no choice when they list no interface), one per distinct FQBN and HAL for the others (`net` null).
 * `devices` holds every device id a build stands for.
 */
function boardSet(devices, packagesDir) {
  const builds = new Map()
  for (const device of devices) {
    const hasScreen = device.device.screens?.Network !== undefined
    const choices = hasScreen ? networkChoices(packagesDir, device) : []
    for (const net of choices.length > 0 ? choices : [null]) {
      const key = JSON.stringify([device.fqbn, device.device.hal?.source ?? null, net])
      const build = builds.get(key)
      if (build) {
        if (!build.devices.includes(device.id)) build.devices.push(device.id)
      } else {
        builds.set(key, { ...device, net, devices: [device.id] })
      }
    }
  }
  return [...builds.values()]
}

/** Makes this run's package signing key with `scripts/keygen.ts` and moves the pair out of the checkout into `work`. */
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

/**
 * Writes a P-256 license key made for this run (`scripts/keygen.ts --type ec-p256`) as the `trusted_keys.json` of each
 * package of `licensable` that has none (`scripts/gen-trusted-keys.ts`), adding each file it wrote to `written`; the
 * key pair is then removed from the checkout.
 */
function writeTrustedKeys(packagesDir, licensable, written) {
  const pending = licensable.filter((pkg) => !existsSync(join(packagesDir, 'packages', pkg, 'trusted_keys.json')))
  if (pending.length === 0) return
  const keyId = `verify-builds-license-${process.pid}`
  const pair = ['private', 'public'].map((kind) => join(packagesDir, 'keys', `${keyId}.${kind}.pem`))
  try {
    must(
      run('npx', ['tsx', 'scripts/keygen.ts', '--keyId', keyId, '--type', 'ec-p256'], { cwd: packagesDir }),
      'keygen',
    )
    for (const pkg of pending) {
      const out = join('packages', pkg, 'trusted_keys.json')
      const r = run('npx', ['tsx', 'scripts/gen-trusted-keys.ts', '--keyId', keyId, '--out', out], {
        cwd: packagesDir,
      })
      if (existsSync(join(packagesDir, out))) written.push(join(packagesDir, out))
      must(r, `gen-trusted-keys ${pkg}`)
    }
  } finally {
    for (const file of pair) rmSync(file, { force: true })
  }
}

/** Builds each package unsigned and signs the VPP with the run's key; throws when one does not build or sign. */
function buildPackages(packagesDir, packages, key, work) {
  const out = join(work, 'vpp')
  mkdirSync(out, { recursive: true })
  const vpps = new Map()
  for (const pkg of packages) {
    const r = run('npx', ['tsx', 'scripts/build.ts', '--package', pkg, '--unsigned'], { cwd: packagesDir })
    const built = /Built: (.+\.vpp)/.exec(r.stdout ?? '')
    if (r.status !== 0 || !built) throw new Error(`package ${pkg} did not build:\n${outputOf(r)}`)
    const vpp = join(out, basename(built[1].trim()))
    renameSync(built[1].trim(), vpp)
    const s = run('npx', ['tsx', 'scripts/sign.ts', '--key', key.privateKey, '--keyId', key.keyId, vpp], {
      cwd: packagesDir,
    })
    must(s, `signing ${pkg}`)
    vpps.set(pkg, vpp)
  }
  return vpps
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

/** The name of a build: its device id and Network choice. */
const buildName = (board) =>
  board.net === null ? `${board.id}-none` : `${board.id}-${board.net.interface}-${board.net.eth_driver ?? 'default'}`

/**
 * A copy of the class project for `board` (the no-mqtt project with `noMqtt`), its Network screen set to the board's
 * choice with the network on (left as the project has it when the board has no choice); with `tls`, every MQTT_CLIENT
 * connects over TLS with CA `TLS_CA_NAME`.
 */
function projectFor(board, cls, work, tls, noMqtt) {
  const dir = join(work, 'projects', buildName(board))
  cpSync(noMqtt ? NO_MQTT_PROJECT : join(PROJECTS, `class-${cls.toLowerCase()}`), dir, { recursive: true })
  const file = join(dir, 'devices', 'configuration.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const base = config.vendorScreenData?.network ?? {}
  const network = { ...base, ...(board.net ?? {}), enabled: true }
  if (network.interface === 'Ethernet') network.mac_address = network.mac_address ?? 'DE:AD:BE:EF:00:01'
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

/**
 * Builds the class project at `projectDir` for `board` through the shared pipeline and arduino-cli. Returns the
 * pipeline's result, the stage and message it stopped with, arduino-cli's exit status (null when it never ran) and
 * output, and the info text the port passed to the pipeline's `log`.
 */
async function buildBoard(editor, ctx, board, selection, projectDir) {
  const { resolver, config, work } = ctx
  const integrity = ctx.packageManager.verifyBoardPackageIntegrity(board.name)
  if (!integrity.ok) throw new Error(`${board.name}: package integrity: ${integrity.error ?? 'refused'}`)
  const info = resolver.resolve(board.name)
  if (!info.halSourceFile) throw new Error(`${board.name}: the board resolved no HAL source`)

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

  const seen = { output: '', logged: [], status: null }
  const refuse = () => Promise.reject(new Error('a step ran that this build does not take'))
  const port = {
    computeMd5: () => Promise.resolve('a'.repeat(32)),
    transpileToSt: () => Promise.resolve({ ok: true, programSt }),
    compileArduino: async (args, log) => {
      await editor.syncBuildFolder(compilationPath, args.files, staticFirmwareFiles)
      const r = run(ARDUINO_CLI, argv, { timeout: BUILD_TIMEOUT_MS })
      seen.output = outputOf(r)
      seen.status = r.status
      if (ctx.log) writeFileSync(join(ctx.log, `${basename(projectDir)}.log`), [argv.join(' '), seen.output].join('\n'))
      const info = (text) => {
        seen.logged.push(text)
        log(text, 'info')
      }
      if (r.stdout) info(r.stdout)
      if (r.status === 0) {
        if (r.stderr) info(r.stderr)
        return { ok: true }
      }
      const message = `Compilation failed with code ${r.status ?? r.signal}\n${r.stderr ?? ''}`
      log(`Arduino compile failed: ${message}`, 'error')
      return { ok: false, errors: [{ message, line: 0, column: 0, severity: 'error' }] }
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
      if (event.level === 'error' && event.stage !== 'error')
        errors.push({ stage: event.stage, message: event.message })
    },
  )
  return {
    success: result.success === true,
    stop: errors.at(-1) ?? null,
    status: seen.status,
    output: seen.output,
    logged: seen.logged.join('\n'),
    tls: tlsBuiltIn(compilationPath),
  }
}

/** Whether the build folder's `mqtt_config.h` sets `MQTT_TLS_ENABLED` 1, and whether it holds `project_certs.h`. */
function tlsBuiltIn(compilationPath) {
  const config = join(compilationPath, 'src', 'mqtt_config.h')
  const enabled = existsSync(config) && /^#define MQTT_TLS_ENABLED 1\b/m.test(readFileSync(config, 'utf8'))
  return { enabled, certsHeader: existsSync(join(compilationPath, 'src', 'project_certs.h')) }
}

/** GCC's diagnostics in a build output: file, kind (`error`, `fatal error` or `note`) and the whole line. */
function diagnostics(output) {
  const found = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    const match = /^(.+?):\d+(?::\d+)?: (fatal error|error|note): /.exec(line)
    if (match) found.push({ file: match[1], kind: match[2], line })
  }
  return found
}

/**
 * The outcome of an arduino-cli run the pipeline failed with its generic message: the first `#error` line, else a
 * library break when a diagnostic names a file of the cores or libraries, else `failed` with the first errors.
 */
function compilerOutcome(output, opts) {
  const lines = output.split('\n').map((line) => line.trim())
  const firmwareError = lines.find((line) => /#error\b/.test(line))
  if (firmwareError) return { outcome: 'firmware #error', message: firmwareError }
  const found = diagnostics(output)
  const errors = found.filter((d) => d.kind !== 'note').map((d) => d.line)
  const outside = [opts.arduinoData, opts.arduinoUser, join(homedir(), 'Arduino')].map((dir) => `${dir}${sep}`)
  const library = found.find((d) => outside.some((dir) => d.file.startsWith(dir)))
  if (library) return { outcome: 'library break', message: [errors[0], library.line].filter(Boolean).join(' | ') }
  const message = errors.length > 0 ? errors.slice(0, 4).join(' | ') : lines.filter(Boolean).slice(-3).join(' | ')
  return { outcome: 'failed', message }
}

/** Flash used and its maximum (the app partition on ESP32) from arduino-cli's size report; nulls without one. */
function flashUsage(output) {
  const match = /Sketch uses (\d+) bytes \(\d+%\) of program storage space\. Maximum is (\d+) bytes/i.exec(
    output.replace(/\r?\n/g, ' '),
  )
  return { flashUsed: match ? Number(match[1]) : null, flashMax: match ? Number(match[2]) : null }
}

/** A build's static RAM used, its figure, its free RAM and the free RAM the pipeline asks for, from `mqttRamFit`. */
function ramFigures(editor, output, staticLimit) {
  const fit = editor.mqttRamFit(output, staticLimit)
  if (fit === null) return { ramUsed: null, ramFigure: staticLimit, ramFree: null, ramNeeded: null }
  return { ramUsed: fit.usedBytes, ramFigure: fit.figureBytes, ramFree: fit.freeBytes, ramNeeded: fit.neededBytes }
}

/** Whether `stop` is the pipeline's network refusal for `boardName`. */
function isNetworkRefusal(editor, stop, boardName) {
  const refusals = [
    editor.mqttNetworkIssue({ boardName, carriesTcp: false, networkEnabled: true }),
    editor.mqttNetworkIssue({ boardName, carriesTcp: true, networkEnabled: false }),
  ]
  return stop?.stage === 'validate' && refusals.includes(stop.message)
}

/** The outcome of one build: the pipeline's verdict, or the compiler's first error behind its generic one. */
function outcomeOf(editor, build, boardName, tlsAllowed, opts) {
  if (build.success) {
    if (build.tls.enabled && !tlsAllowed)
      return { outcome: 'failed', message: 'MQTT_TLS_ENABLED 1 on a board the TLS rule does not allow' }
    if (opts.tls && !(build.tls.enabled && build.tls.certsHeader))
      return {
        outcome: 'failed',
        message: `TLS was not built in (MQTT_TLS_ENABLED 1: ${build.tls.enabled}, project_certs.h: ${build.tls.certsHeader})`,
      }
    return { outcome: 'built' }
  }
  const message = build.stop?.message ?? 'the pipeline stopped without a message'
  if (build.status === null)
    return { outcome: isNetworkRefusal(editor, build.stop, boardName) ? 'no network' : 'failed', message }
  if (build.stop?.stage === 'arduino-compile' && build.stop.message !== GENERIC_ARDUINO_FAILURE)
    return { outcome: 'memory error', message }
  return compilerOutcome(build.output, opts)
}

/** Whether `record` is the build of TC75 entry `t`: one of its devices over the entry's interface and driver. */
const answers = (record, t) =>
  record.devices.includes(t.id) &&
  t.interface === record.networkInterface &&
  (t.driver ?? null) === (record.ethDriver ?? null)

/**
 * Whether the run fails: a TC75 build of this run's mode (`--tls` or not, narrowed by `--only`; none with `--no-mqtt`)
 * that is missing or not `built` at its class, or a build whose outcome is outside the six.
 */
function runFails(records, opts) {
  const required = opts.noMqtt
    ? []
    : TC75_BUILDS.filter((t) => t.tls === opts.tls && (opts.only === null || opts.only.has(t.id)))
  for (const t of required) {
    const record = records.find((r) => answers(r, t))
    if (!record || record.outcome !== 'built' || record.sizeClass !== t.sizeClass) return true
  }
  return records.some((r) => !OUTCOMES.has(r.outcome))
}

/** Prints one build's line: on stdout, or on stderr when stdout carries the JSON. */
function printLine(record, json) {
  const net = record.networkInterface
    ? `${record.networkInterface}${record.ethDriver ? ` (${record.ethDriver})` : ''}`
    : 'no Network screen'
  const head = `${record.id} [${record.fqbn}] ${net} class ${record.sizeClass}${record.tls ? ' TLS' : ''}: ${record.outcome}`
  const figures =
    record.outcome === 'built'
      ? ` flash ${record.flashUsed ?? '-'}/${record.flashMax ?? '-'}, RAM ${record.ramUsed ?? '-'} of ${record.ramFigure ?? '-'}, free ${record.ramFree ?? '-'}, needed ${record.ramNeeded ?? '-'}`
      : ''
  const line = `${head}${figures}${record.message ? ` - ${record.message}` : ''}`
  if (json) console.error(line)
  else console.log(line)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const commit = packagesCommit(opts.packages)
  console.error(`packages ${opts.packages} at ${commit}`)
  if (!existsSync(ARDUINO_CLI)) throw new Error(`no arduino-cli at ${ARDUINO_CLI}: run npm run setup:binaries`)
  const work = mkdtempSync(join(tmpdir(), 'verify-builds-'))
  const written = []
  try {
    const userData = join(work, 'user-data')
    mkdirSync(userData)
    const editor = loadEditor(userData)
    const config = writeArduinoConfig(editor, opts, userData, work)
    const installed = installedArduino(editor, config)

    const devices = packageDevices(opts.packages)
    let boards = boardSet(devices, opts.packages)
    if (opts.only) boards = boards.filter((b) => b.devices.some((id) => opts.only.has(id)))
    if (opts.noMqtt) {
      for (const board of boards.filter((b) => b.net === null))
        console.error(`${board.name}: skipped, no Network screen (--no-mqtt builds network boards only)`)
      boards = boards.filter((b) => b.net !== null)
    }

    const packages = [...new Set(boards.map((b) => b.pkg))]
    const licensable = packages.filter((pkg) => devices.some((d) => d.pkg === pkg && d.licensable))
    writeTrustedKeys(opts.packages, licensable, written)
    const key = makeKey(opts.packages, work)
    const vpps = buildPackages(opts.packages, packages, key, work)
    await installPackages(editor, vpps, devices, userData, work)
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
    const ctx = { resolver, packageManager, config, work, log: opts.log, tls: opts.tls }

    const records = []
    for (const board of boards) {
      const selection = editor.resolveBoardSelection(resolver, board.name)
      if (!selection.ok) throw new Error(`${board.name}: ${selection.error}`)
      const profile = editor.mqttBoardProfile(selection.boardEntry)
      const tls = editor.resolveTargetCapabilities(selection.boardEntry).mqtt?.tls === true
      if (opts.tls && !tls) continue
      const record = {
        id: board.id,
        project: opts.noMqtt ? 'no-mqtt' : 'mqtt-limits',
        devices: board.devices,
        fqbn: board.fqbn,
        networkInterface: board.net?.interface ?? null,
        ...(board.net?.eth_driver ? { ethDriver: board.net.eth_driver } : {}),
        sizeClass: profile.sizeClass,
        tls,
      }
      const commands = board.net === null ? [] : missingFor(editor, board, installed, opts)
      if (commands.length > 0) {
        records.push({ ...record, outcome: 'not built', message: commands.join(' && ') })
        printLine(records.at(-1), opts.json)
        continue
      }
      console.error(`building ${buildName(board)}`)
      const projectDir = projectFor(board, profile.sizeClass, work, opts.tls, opts.noMqtt)
      const build = await buildBoard(editor, ctx, board, selection, projectDir)
      const verdict = outcomeOf(editor, build, board.name, tls, opts)
      const figures =
        build.status === 0
          ? { ...flashUsage(build.logged), ...ramFigures(editor, build.logged, profile.staticLimit) }
          : {}
      records.push({ ...record, ...verdict, ...figures })
      printLine(records.at(-1), opts.json)
      rmSync(join(projectDir, 'build'), { recursive: true, force: true })
    }
    if (opts.json) console.log(JSON.stringify(records, null, 2))
    process.exitCode = runFails(records, opts) ? 1 : 0
  } finally {
    for (const file of written) rmSync(file, { force: true })
    rmSync(work, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err)
  process.exitCode = 1
})
