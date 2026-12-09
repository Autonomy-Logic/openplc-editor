#!/usr/bin/env node
/**
 * Builds project "mqtt-limits" for each board of the MQTT board set and checks its RAM headroom (TC75 evidence).
 *
 * The VPPs are built fresh from openplc-packages (`scripts/build.ts --unsigned`), signed with a key made for this run
 * (`scripts/keygen.ts`, `scripts/sign.ts`), installed into a scratch user data folder (`openplc-cli packages
 * install`) and compiled with `openplc-cli compile --target <board>`, one class project per board. A CLI that refuses
 * the local key is reported as a gap and nothing is built.
 *
 * The board set: the representatives below, every carrier device whose `maxDataSize` figure is from 32 KB to under
 * 128 KB, and every MQTT device whose figure comes from the manifest (`manifestRam`). A board from 32 KB to under
 * 128 KB passes when free RAM (`maximum_data_size` - static data) is at least 25 % of `maximum_data_size` and at least
 * 8,192 bytes; a board with a manifest figure must keep its static data below it; every other board must build and fit
 * flash or its app partition.
 *
 * Needs the openplc-packages checkout, a built CLI (`npm run build:cli:dev` or `npm run build:main`) and the Arduino
 * cores the boards pin; it installs nothing outside the scratch folder.
 *
 *   node tests/mqtt-baremetal/verify-builds.mjs [--json] [--packages <dir>] [--cli-entry <file>] [--only <id,...>]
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
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const PROJECTS = join(HERE, 'projects', 'mqtt-limits')
const ELECTRON = join(ROOT, 'node_modules', '.bin', 'electron')
const KIB = 1024
const HEADROOM_LOW = 32 * KIB
const HEADROOM_HIGH = 128 * KIB
const MIN_FREE_SHARE = 0.25
const MIN_FREE_BYTES = 8192
const CLASS_M_FROM = 64 * KIB
const CLASS_L_FROM = 256 * KIB
const BUILD_TIMEOUT_MS = 30 * 60 * 1000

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
  const opts = { json: false, packages: resolve(ROOT, '..', 'openplc-packages'), cliEntry: null, only: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true
    else if (argv[i] === '--packages') opts.packages = resolve(argv[++i])
    else if (argv[i] === '--cli-entry') opts.cliEntry = resolve(argv[++i])
    else if (argv[i] === '--only') opts.only = new Set(argv[++i].split(','))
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

/** The built CLI bundle: `--cli-entry`, else the development bundle, else the production main bundle. */
function cliEntry(opts) {
  const candidates = opts.cliEntry
    ? [opts.cliEntry]
    : [join(ROOT, 'openplc-cli.dev.js'), join(ROOT, 'release', 'app', 'dist', 'main', 'main.js')]
  const found = candidates.find((path) => existsSync(path))
  if (!found) throw new Error(`no built CLI at ${candidates.join(' or ')}: run npm run build:cli:dev`)
  return found
}

/** Runs `openplc-cli <args>` in JSON mode; Chromium's setuid sandbox is off, as the CLI shows no web content. */
function cli(entry, userData, args) {
  return run(ELECTRON, ['--no-sandbox', entry, '--cli', ...args, '--user-data', userData, '--json'], {
    cwd: ROOT,
    timeout: BUILD_TIMEOUT_MS,
  })
}

/** The JSON document a CLI run printed on stdout, or null. */
function cliResult(r) {
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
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

const classOf = (figure) => (figure === null ? null : figure < CLASS_M_FROM ? 'S' : figure < CLASS_L_FROM ? 'M' : 'L')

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
    if (covered.has(device.id) || device.licensable) continue
    const carrier = (device.device.networkInterfaces ?? []).length > 0
    const figure = table.maxDataSize[device.fqbn]
    const fromManifest = table.manifestRam[device.fqbn] !== undefined && device.device.capabilities?.mqttClient === true
    const inBand = carrier && typeof figure === 'number' && figure >= HEADROOM_LOW && figure < HEADROOM_HIGH
    if (!inBand && !fromManifest) continue
    const iface = (device.device.networkInterfaces ?? []).includes('Ethernet') ? 'Ethernet' : 'Wi-Fi'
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
    const from = join(packagesDir, 'keys', `${keyId}.${kind}.pem`)
    moved[kind] = join(work, `${keyId}.${kind}.pem`)
    renameSync(from, moved[kind])
  }
  return { keyId, privateKey: moved.private }
}

/** Builds each package unsigned and signs the VPP with the run's key; returns the VPP paths and the packages that failed. */
function buildPackages(packagesDir, packages, key, work) {
  const out = join(work, 'vpp')
  mkdirSync(out, { recursive: true })
  const failed = []
  for (const pkg of packages) {
    const r = run('npx', ['tsx', 'scripts/build.ts', '--package', pkg, '--unsigned'], { cwd: packagesDir })
    const built = /Built: (.+\.vpp)/.exec(r.stdout ?? '')
    if (r.status !== 0 || !built) {
      failed.push({ pkg, reason: outputOf(r).trim().split('\n').slice(-3).join(' ') })
      continue
    }
    const vpp = join(out, built[1].split('/').pop())
    renameSync(built[1].trim(), vpp)
    const s = run('npx', ['tsx', 'scripts/sign.ts', '--key', key.privateKey, '--keyId', key.keyId, vpp], {
      cwd: packagesDir,
    })
    if (s.status !== 0) failed.push({ pkg, reason: outputOf(s).trim().split('\n').slice(-2).join(' ') })
  }
  return { dir: out, failed }
}

/** A copy of the class project for `board`, its Network screen set to the board's choice. */
function projectFor(board, cls, work) {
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
  return dir
}

/** The static RAM a failed build is over, from the editor's own reader of compiler output. */
function ramOverflowReader() {
  const require = createRequire(import.meta.url)
  require('ts-node').register({
    transpileOnly: true,
    compilerOptions: { module: 'commonjs', moduleResolution: 'node' },
  })
  return require(join(ROOT, 'src', 'backend', 'shared', 'hmi', 'firmware', 'ram-overflow.ts')).staticRamOverflowBytes
}

/** The size report of a build: static data and its maximum, flash use and its maximum (the app partition on ESP32). */
function sizeReport(output) {
  const text = output.replace(/\r?\n/g, ' ')
  const ram = /Global variables use (\d+) bytes[^.]*?(?:\.[^M]*?Maximum is (\d+) bytes)?/i.exec(text)
  const flash = /Sketch uses (\d+) bytes \(\d+%\) of program storage space\. Maximum is (\d+) bytes/i.exec(text)
  return {
    staticData: ram ? Number(ram[1]) : null,
    maxData: ram?.[2] ? Number(ram[2]) : null,
    flash: flash ? Number(flash[1]) : null,
    flashMax: flash ? Number(flash[2]) : null,
  }
}

/** One results row: figures, class and the headroom verdict of one built board. */
function judge(board, table, build) {
  const recorded = figureBytes(table.maxDataSize[board.fqbn] ?? table.manifestRam[board.fqbn])
  const toolchain = build.maxData
  const figure = toolchain ?? recorded
  const source = toolchain !== null ? 'toolchain' : table.manifestRam[board.fqbn] !== undefined ? 'manifest' : 'table'
  const free = figure !== null && build.staticData !== null ? figure - build.staticData : null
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
    class: classOf(figure),
    staticData: build.staticData,
    freeRam: free,
    headroom,
    flash: build.flash,
    flashMax: build.flashMax,
    partitionFit: build.ok ? build.flash === null || build.flashMax === null || build.flash <= build.flashMax : false,
    ramOverflow: build.ramOverflow,
    error: build.ok ? null : build.error,
  }
}

function printTable(result) {
  if (result.gap) console.log(`GAP: ${result.gap}`)
  for (const f of result.packageFailures) console.log(`package ${f.pkg} not built: ${f.reason}`)
  const cols = [
    'board',
    'network',
    'fqbn',
    'figure',
    'figureSource',
    'class',
    'staticData',
    'freeRam',
    'headroom',
    'flash',
    'partitionFit',
  ]
  const rows = [cols, ...result.rows.map((row) => cols.map((c) => String(row[c] ?? '-')))]
  const widths = cols.map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  for (const r of rows) console.log(r.map((cell, i) => cell.padEnd(widths[i])).join('  '))
  for (const row of result.rows.filter((r) => r.error)) console.log(`${row.board} (${row.network}): ${row.error}`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const table = JSON.parse(readFileSync(join(opts.packages, 'scripts', 'data', 'max-data-size.json'), 'utf8'))
  const entry = cliEntry(opts)
  const work = mkdtempSync(join(tmpdir(), 'verify-builds-'))
  const result = { gap: null, packageFailures: [], rows: [] }
  try {
    let boards = boardSet(packageDevices(opts.packages), table)
    if (opts.only) boards = boards.filter((b) => opts.only.has(b.id))
    for (const b of boards.filter((b) => b.missing))
      result.packageFailures.push({ pkg: b.pkg, reason: `no device ${b.id}` })
    boards = boards.filter((b) => !b.missing)
    const key = makeKey(opts.packages, work)
    const vpps = buildPackages(opts.packages, [...new Set(boards.map((b) => b.pkg))], key, work)
    result.packageFailures.push(...vpps.failed)
    const userData = join(work, 'user-data')
    mkdirSync(userData)
    const install = cli(entry, userData, ['packages', 'install', vpps.dir])
    const installed = cliResult(install)
    const untrusted = /Untrusted signing key/i.test(outputOf(install))
    if (untrusted || installed?.ok !== true) {
      result.gap = untrusted
        ? `the CLI refuses packages signed with the local key ${key.keyId} (Untrusted signing key); no board was built`
        : `packages install failed: ${installed?.error?.message ?? outputOf(install).trim().split('\n').pop()}`
      return finish(opts, result, 3)
    }
    const overflowOf = ramOverflowReader()
    for (const board of boards) {
      const figure = figureBytes(table.maxDataSize[board.fqbn] ?? table.manifestRam[board.fqbn])
      const cls = classOf(figure) ?? 'S'
      const r = cli(entry, userData, ['compile', projectFor(board, cls, work), '--target', board.name, '--clean'])
      const output = outputOf(r)
      const ok = r.status === 0 && cliResult(r)?.ok === true
      const build = { ok, ...sizeReport(output), ramOverflow: ok ? null : overflowOf(output) }
      if (!ok) build.error = cliResult(r)?.error?.message ?? output.trim().split('\n').slice(-3).join(' ')
      result.rows.push(judge(board, table, build))
    }
    return finish(opts, result, result.rows.some((r) => r.headroom === 'fail' || r.headroom === 'build failed') ? 1 : 0)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function finish(opts, result, code) {
  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else printTable(result)
  process.exitCode = code
}

try {
  main()
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 2
}
