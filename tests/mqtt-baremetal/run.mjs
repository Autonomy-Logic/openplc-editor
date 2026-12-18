/**
 * @file run.mjs
 * The bare-metal MQTT client and the network seam it shares with the Modbus TCP master, on native compilers. Generates
 * the class S, M and L mqtt_config.h, the master's tables and the "mqtt-demo" and "mqtt-limits" firmware with the
 * real build steps (generate.ts), then builds
 * the real firmware units (baremetal_net.cpp, the MQTT client, its stream, coreMQTT, the Modbus TCP master) against
 * fake network libraries in harness time, one program per network environment and MQTT profile:
 *   - client:   EthernetENC, the CLIENT branch with a blocking connect (BR44 paths), class S;
 *   - client_m: the same branch with the class M profile of ESP32-WROOM, for its limits;
 *   - client_l: the same branch with the class L profile, which has the second connection a disable onto another slot
 *               needs;
 *   - w5x00:    Arduino Ethernet over a fake W5100 register map, the W5X00 branch, class S;
 *   - lwip:   the ESP32 lwIP sockets;
 *   - mbed:   mbed's TCPSocket (Portenta, Giga);
 *   - tls:        the ESP32 lwIP branch with TLS on the class L dual-core profile (2 connections, both may use TLS),
 *                 the TLS worker inline and the project certificates of the per-run PKI built on 2026-12-07 12:00 UTC;
 *   - tls_tc78:   the same, built on 2026-06-01 00:00 UTC;
 *   - tls_thread: the tls program with the TLS worker on a pthread;
 * and runs every test of each program in its own process, so a test that hangs or crashes fails alone. The programs
 * build with MQTT_DEBUG_LOG=1, and a TC73 test fails when the password appears in its output.
 * The TLS programs link the pinned host mbedTLS (MBEDTLS_VERSION, checked against MBEDTLS_SHA256), built once per
 * compiler and sanitizer into the cache with tls/harness_mbedtls_user_config.h, and wrap its handshake calls for
 * tls/tls_watch.cpp. A TLS build off ESP32 or on a single-core ESP32 must stop at an #error.
 * --sanitize builds with AddressSanitizer and UndefinedBehaviorSanitizer, and tls_thread under ThreadSanitizer and
 * under AddressSanitizer.
 * --broker also builds "mqtt-demo", the class S "mqtt-limits" and "mqtt-demo" over TLS for the computer, with the lwIP
 * branch over POSIX sockets, and runs each against Eclipse Mosquitto 2.0 in Docker (tests/mqtt-tls/broker/run.sh)
 * published on free host ports, so a broker already listening on 1883 is left alone: a subscriber receives
 * mqtt-demo's message, mqtt-limits echoes a message it subscribed to, before and after each of two broker restarts,
 * and the TLS mqtt-demo publishes through the broker's TLS listener.
 * Needs STruC++ installed (`npm run setup:strucpp`), the OpenSSL CLI and, once, network access for the mbedTLS archive;
 * --broker needs Docker, mosquitto_sub and mosquitto_pub.
 *
 *   node tests/mqtt-baremetal/run.mjs [--cc "gcc clang"] [--sanitize] [--broker]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const HARNESS = join(HERE, 'harness')
const BAREMETAL = join(ROOT, 'resources', 'sources', 'Baremetal')
const GLUE = join(ROOT, 'resources', 'sources', 'arduino')
const SIM = join(ROOT, 'resources', 'sources', 'wasm-sim')
const RUNTIME_INCLUDE = join(ROOT, 'node_modules', 'strucpp', 'src', 'runtime', 'include')
const MQTT_TLS = join(ROOT, 'tests', 'mqtt-tls')
const TLS_HARNESS = join(HARNESS, 'tls')
/** The host mbedTLS the TLS programs link: the version the esp32:esp32 core 3.3.10 ships, from its release archive. */
const MBEDTLS_VERSION = '3.6.5'
const MBEDTLS_URL = `https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-${MBEDTLS_VERSION}/mbedtls-${MBEDTLS_VERSION}.tar.bz2`
const MBEDTLS_SHA256 = '4a11f1777bb95bf4ad96721cac945a26e04bf19f57d905f241fe77ebeddf46d8'
/** Where the archive, its sources and the built libraries are kept between runs (cached by CI). */
const CACHE = process.env.MQTT_BAREMETAL_CACHE ?? join(ROOT, 'node_modules', '.cache', 'mqtt-baremetal')
const MBEDTLS_CONFIG = '-DMBEDTLS_USER_CONFIG_FILE="harness_mbedtls_user_config.h"'
/** The mbedTLS calls tls/tls_watch.cpp sees, linked with -Wl,--wrap. */
const WRAPPED = [
  'mbedtls_ssl_handshake',
  'mbedtls_ssl_handshake_step',
  'mbedtls_ssl_setup',
  'mbedtls_ssl_session_reset',
  'mbedtls_ssl_free',
]
/** The host builds of the TLS worker: the job runs inside poll(), or on a pthread. */
const WORKER_INLINE = '-DBM_TLS_WORKER_HOST_INLINE'
const WORKER_THREAD = '-DBM_TLS_WORKER_HOST_PTHREAD'
/** The PKI address the recording TLS servers and the broker present: the address the TLS programs dial. */
const PKI_BROKER_IP = '127.0.0.1'
/** Headers of the Arduino glue the firmware units include, copied beside them. */
const GLUE_HEADERS = [
  'openplc.h',
  'arduino_runtime_glue.h',
  'modbus_master_types.h',
  'opcua_config.h',
  's7comm_config.h',
]
/** ArduinoCore-API units the simulator also links: Print, Stream, String, IPAddress and the Common helpers. */
const ARDUINO_API = ['Common.cpp', 'Print.cpp', 'Stream.cpp', 'String.cpp', 'IPAddress.cpp'].map((f) =>
  join(SIM, 'core', 'api', f),
)
/** The firmware units under test: the network seam, the Modbus TCP master and the MQTT client with its stream. */
const FIRMWARE_UNIT =
  /^(baremetal_net|modbus_master|modbus_master_tcp|mqtt_client|bm_stream_\w+|bm_tls\w*|openplc_mqtt_certs_weak)\.cpp$|^core_mqtt\w*\.c$/
const CXX = { gcc: 'g++', clang: 'clang++', cc: 'c++' }
/**
 * MQTT debug output on, so TC73 reads what MQTT_LOG writes to Serial; HOST keeps the ArduinoCore-API from
 * redeclaring the C library's atexit.
 */
const CXXFLAGS = ['-std=gnu++11', '-O1', '-Wall', '-DARDUINO=10819', '-DHOST', '-DMQTT_DEBUG_LOG=1']
const CFLAGS = ['-std=gnu99', '-O1', '-Wall', '-DARDUINO=10819', '-DHOST', '-DMQTT_DEBUG_LOG=1']
const SANITIZE = ['-O1', '-g', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer']
/** Flags of each sanitizer mode; `address` is SANITIZE. */
const MODES = {
  none: [],
  address: SANITIZE,
  thread: ['-O1', '-g', '-fsanitize=thread', '-fno-omit-frame-pointer'],
}
/** Longest a single test may run before it counts as a hang. */
const TEST_TIMEOUT_MS = 120000
const PASSWORD = 'Mq-pass-184'

/**
 * One network environment: the defines.h it builds with (and extra compiler defines), the fake library folders on its
 * include path, the Modbus master tables it links, the MQTT profile whose mqtt_config.h it builds with and the test
 * sources it runs. A TLS environment (`tls`) also takes the project_certs.h of `certs`, the host mbedTLS and the
 * handshake watch; `sanitizers` replaces the address mode under --sanitize.
 */
const ENVIRONMENTS = {
  client: {
    defines: ['MBTCP_ETHERNET', 'MBETH_SPI', 'MBTCP_ETH_ENC28J60'],
    flags: [],
    fakes: ['enc28j60'],
    master: 'one-endpoint',
    profile: 'class-s',
    tests: [
      'client_test.cpp',
      'publish_test.cpp',
      'lifecycle_test.cpp',
      'subscribe_test.cpp',
      'flood_test.cpp',
      'violation_test.cpp',
    ],
  },
  client_m: {
    defines: ['MBTCP_ETHERNET', 'MBETH_SPI', 'MBTCP_ETH_ENC28J60'],
    flags: [],
    fakes: ['enc28j60'],
    master: 'one-endpoint',
    profile: 'class-m',
    tests: ['limits_test.cpp'],
  },
  client_l: {
    defines: ['MBTCP_ETHERNET', 'MBETH_SPI', 'MBTCP_ETH_ENC28J60'],
    flags: [],
    fakes: ['enc28j60'],
    master: 'one-endpoint',
    profile: 'class-l',
    tests: ['topic_test.cpp', 'reconnect_test.cpp', 'violation_test.cpp', 'subscribe_test.cpp'],
  },
  w5x00: {
    defines: ['MBTCP_ETHERNET', 'MBETH_SPI'],
    flags: [],
    fakes: ['w5x00'],
    master: 'two-endpoints',
    profile: 'class-s',
    tests: ['w5x00_test.cpp', 'wiznet_test.cpp', 'wiznet_receive_test.cpp'],
  },
  lwip: {
    defines: ['BOARD_ESP32', 'MBTCP_WIFI'],
    flags: ['-DARDUINO_ARCH_ESP32'],
    fakes: ['wifi', 'lwip'],
    master: 'one-endpoint',
    profile: 'class-s',
    tests: ['send_some_test.cpp'],
  },
  mbed: {
    defines: ['MBETH_MBED_LWIP'],
    flags: ['-DARDUINO_ARCH_MBED'],
    fakes: ['mbed'],
    master: 'one-endpoint',
    profile: 'class-s',
    tests: ['send_some_test.cpp'],
  },
  tls: {
    defines: ['BOARD_ESP32', 'MBTCP_WIFI'],
    flags: ['-DARDUINO_ARCH_ESP32', WORKER_INLINE],
    fakes: ['wifi', 'lwip', 'esp32', 'tls'],
    master: 'one-endpoint',
    profile: 'tls',
    certs: 'certs-2026-12-07',
    tls: true,
    tests: ['tls_test.cpp', 'tls_worker_test.cpp'],
  },
  tls_tc78: {
    defines: ['BOARD_ESP32', 'MBTCP_WIFI'],
    flags: ['-DARDUINO_ARCH_ESP32', WORKER_INLINE],
    fakes: ['wifi', 'lwip', 'esp32', 'tls'],
    master: 'one-endpoint',
    profile: 'tls',
    certs: 'certs-2026-06-01',
    tls: true,
    tests: ['tls_expiry_test.cpp'],
  },
  tls_thread: {
    defines: ['BOARD_ESP32', 'MBTCP_WIFI'],
    flags: ['-DARDUINO_ARCH_ESP32', WORKER_THREAD, '-DHARNESS_TLS_THREAD'],
    fakes: ['wifi', 'lwip', 'esp32', 'tls'],
    master: 'one-endpoint',
    profile: 'tls',
    certs: 'certs-2026-12-07',
    tls: true,
    sanitizers: ['thread', 'address'],
    tests: ['tls_worker_test.cpp'],
  },
}

/**
 * The #error rows: a TLS build for a board that is not an ESP32 (the ENC28J60 environment) and one on a single-core
 * ESP32 must stop at the #error of bm_tls.h, not at a missing header or another error.
 */
const TLS_ERROR_ROWS = [
  { row: 'off_esp32', env: 'client', flags: [WORKER_INLINE] },
  { row: 'single_core', env: 'tls', flags: ['-DCONFIG_FREERTOS_UNICORE=1'] },
]

/** Topic mqtt-limits subscribes to with plant/+/cmd, and the topic it echoes each message to. */
const LIMITS_COMMAND = 'plant/line2/cmd'
const LIMITS_ECHO = 'plant/echo/1'
/** How long the computer build of mqtt-limits runs, and how long each echo may take, in seconds. */
const LIMITS_RUN_S = 180
const LIMITS_ECHO_S = 40
/** Broker restarts the mqtt-limits run makes, each followed by an echo. */
const LIMITS_RESTARTS = 2

function parseArgs(argv) {
  const opts = { cc: ['cc'], sanitize: false, broker: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cc') opts.cc = argv[++i].split(/\s+/).filter(Boolean)
    else if (argv[i] === '--sanitize') opts.sanitize = true
    else if (argv[i] === '--broker') opts.broker = true
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  return opts
}

/** Runs `cmd` with `args` without waiting; resolves to its exit status, standard output and standard error. */
function runAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** Runs the thunks in `jobs`, at most `limit` at a time; resolves to their results in order. */
async function pool(jobs, limit) {
  const results = new Array(jobs.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++
      results[index] = await jobs[index]()
    }
  })
  await Promise.all(lanes)
  return results
}

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  if (r.error && r.error.code !== 'ETIMEDOUT') throw r.error
  return r
}

function must(r, what) {
  if (r.status !== 0) {
    process.stderr.write(r.stdout ?? '')
    process.stderr.write(r.stderr ?? '')
    throw new Error(`${what} failed (exit ${r.status})`)
  }
  return r.stdout
}

/** The extracted sources of the pinned mbedTLS, downloaded and checked against MBEDTLS_SHA256 the first time. */
async function mbedtlsSource() {
  const dir = join(CACHE, `mbedtls-${MBEDTLS_VERSION}`)
  if (existsSync(join(dir, 'include', 'mbedtls', 'ssl.h'))) return dir
  mkdirSync(CACHE, { recursive: true })
  const archive = join(CACHE, `mbedtls-${MBEDTLS_VERSION}.tar.bz2`)
  if (!existsSync(archive)) {
    const response = await fetch(MBEDTLS_URL)
    if (!response.ok) throw new Error(`the mbedTLS ${MBEDTLS_VERSION} download failed: HTTP ${response.status}`)
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()))
  }
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
  if (digest !== MBEDTLS_SHA256) {
    rmSync(archive, { force: true })
    throw new Error(`the mbedTLS archive has SHA-256 ${digest}, not the pinned ${MBEDTLS_SHA256}`)
  }
  must(run('tar', ['xjf', archive, '-C', CACHE]), 'mbedTLS extraction')
  return dir
}

/** Compiler flags every unit that includes mbedTLS headers takes: its headers and the harness configuration. */
function mbedtlsIncludes(source) {
  return [`-I${join(source, 'include')}`, `-I${TLS_HARNESS}`, MBEDTLS_CONFIG]
}

/** The static mbedTLS library for `cc` in sanitizer `mode`, built from `source` unless the cache has it. */
async function mbedtlsLibrary(cc, mode, source) {
  const compiler = basename(cc)
  const flags = ['-std=c99', '-O1', '-g', ...MODES[mode], ...mbedtlsIncludes(source), `-I${join(source, 'library')}`]
  const key = createHash('sha256')
    .update(JSON.stringify([compiler, MBEDTLS_VERSION, MODES[mode]]))
    .update(readFileSync(join(TLS_HARNESS, 'harness_mbedtls_user_config.h')))
    .digest('hex')
    .slice(0, 16)
  const dir = join(CACHE, `lib-${compiler}-${mode}-${key}`)
  const lib = join(dir, 'libmbedtls-harness.a')
  if (existsSync(lib)) return lib
  mkdirSync(dir, { recursive: true })
  const units = readdirSync(join(source, 'library')).filter((f) => f.endsWith('.c'))
  const results = await pool(
    units.map((unit) => async () => {
      const obj = join(dir, unit.replace(/\.c$/, '.o'))
      const r = await runAsync(cc, [...flags, '-c', join(source, 'library', unit), '-o', obj])
      return { unit, obj, ...r }
    }),
    availableParallelism(),
  )
  const failed = results.find((r) => r.status !== 0)
  if (failed) throw new Error(`mbedTLS ${failed.unit} (${compiler}, ${mode}) failed:\n${failed.stderr}`)
  must(run('ar', ['rcs', lib, ...results.map((r) => r.obj)]), 'mbedTLS archive')
  return lib
}

/** Link arguments of a TLS program: the library, pthreads and, for the handshake watch, the wrapped calls. */
function tlsLink(lib, watch) {
  return [lib, '-lpthread', ...(watch ? [`-Wl,${WRAPPED.map((f) => `--wrap=${f}`).join(',')}`] : [])]
}

/** The firmware folder of an environment: Baremetal, the glue headers and the generated headers, side by side. */
function firmwareDir(work, gen, name, env) {
  const dir = join(work, name, 'firmware')
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(BAREMETAL)) copyFileSync(join(BAREMETAL, f), join(dir, f))
  for (const f of GLUE_HEADERS) copyFileSync(join(GLUE, f), join(dir, f))
  copyFileSync(join(gen, env.profile, 'mqtt_config.h'), join(dir, 'mqtt_config.h'))
  if (env.certs) copyFileSync(join(gen, env.certs, 'project_certs.h'), join(dir, 'project_certs.h'))
  copyFileSync(join(gen, env.master, 'modbus_master_config.h'), join(dir, 'modbus_master_config.h'))
  writeFileSync(join(dir, 'defines.h'), env.defines.map((d) => `#define ${d}\n`).join(''))
  return dir
}

/** Compiles `sources` with `cc`, with `flags` or `flags(source)`, and links them, with `link`, into `out`; returns `out`. */
function build(cc, work, tag, sources, flags, extra, link = []) {
  const cxx = CXX[basename(cc)] ?? cc
  const objects = sources.map((src) => {
    const obj = join(work, `${basename(cc)}_${tag}_${basename(dirname(src))}_${basename(src).replace(/\W/g, '_')}.o`)
    const isC = src.endsWith('.c')
    const quiet = src.startsWith(join(SIM, 'core')) ? ['-w'] : []
    const unitFlags = typeof flags === 'function' ? flags(src) : flags
    const args = [...(isC ? CFLAGS : CXXFLAGS), ...unitFlags, ...quiet, ...extra, '-c', src, '-o', obj]
    must(run(isC ? cc : cxx, args), `${isC ? cc : cxx} ${basename(src)} (${tag})`)
    return obj
  })
  const out = join(work, `${basename(cc)}_${tag}`)
  must(run(cxx, [...extra, ...objects, ...link, '-lm', '-o', out]), `link ${basename(out)}`)
  return out
}

/** Include flags of an environment's units: its firmware folder, its fakes, the harness and, for TLS, mbedTLS. */
function environmentIncludes(fw, env, mbedtls) {
  return [
    `-I${fw}`,
    ...env.fakes.map((f) => `-I${join(HARNESS, f)}`),
    `-I${join(HARNESS, 'arduino')}`,
    `-I${HARNESS}`,
    `-I${join(SIM, 'core')}`,
    ...(mbedtls ? mbedtlsIncludes(mbedtls) : []),
  ]
}

/** Builds the test program of one environment with `cc`; a TLS environment links `tls` ({ source, lib }). */
function buildEnvironment(cc, work, gen, name, env, extra, tls = null) {
  const fw = firmwareDir(work, gen, name, env)
  const includes = environmentIncludes(fw, env, tls?.source)
  const units = readdirSync(fw).filter((f) => FIRMWARE_UNIT.test(f))
  for (const required of ['baremetal_net.cpp', 'mqtt_client.cpp', 'modbus_master_tcp.cpp']) {
    if (!units.includes(required)) throw new Error(`the firmware has no ${required}`)
  }
  const fakes = env.fakes.flatMap((f) =>
    readdirSync(join(HARNESS, f))
      .filter((s) => s.endsWith('.cpp'))
      .map((s) => join(HARNESS, f, s)),
  )
  const sources = [
    ...units.map((f) => join(fw, f)),
    ...ARDUINO_API,
    join(HARNESS, 'arduino', 'host_libc.cpp'),
    join(HARNESS, 'harness.cpp'),
    join(HARNESS, 'main.cpp'),
    ...fakes,
    ...env.tests.map((t) => join(HERE, t)),
  ]
  return build(cc, work, name, sources, [...env.flags, ...includes], extra, tls ? tlsLink(tls.lib, true) : [])
}

/**
 * How a test program of sanitizer `mode` is started: a ThreadSanitizer program on Linux runs under `setarch -R`, address
 * randomization off for that process only, as gcc 13's ThreadSanitizer stops with "unexpected memory mapping" before
 * main under high mmap randomization.
 */
function launcher(mode, exe, args) {
  if (mode === 'thread' && process.platform === 'linux') return { cmd: 'setarch', args: ['-R', exe, ...args] }
  return { cmd: exe, args }
}

/** Runs every test of `exe`, built in sanitizer `mode`, each in its own process with `env`; returns the failures. */
function runTests(exe, label, env = process.env, mode = 'none') {
  const failures = []
  const list = launcher(mode, exe, ['--list'])
  const names = must(run(list.cmd, list.args, { env }), `${label} --list`)
    .split('\n')
    .filter(Boolean)
  for (const name of names) {
    const one = launcher(mode, exe, [name])
    const r = run(one.cmd, one.args, { timeout: TEST_TIMEOUT_MS, env })
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`
    if (r.error?.code === 'ETIMEDOUT') failures.push(`${label} ${name}: did not finish within ${TEST_TIMEOUT_MS} ms`)
    else if (r.status !== 0) failures.push(`${label} ${name} (exit ${r.status ?? r.signal})\n${output}`)
    else if (name.startsWith('tc73_') && output.includes(PASSWORD))
      failures.push(`${label} ${name}: the password appears in the program's output`)
    else process.stdout.write(`${label}: ${output}`)
  }
  return failures
}

/** Resolves `count` distinct TCP ports free on every host interface, found by binding port 0. */
async function freePorts(count) {
  const servers = []
  try {
    for (let i = 0; i < count; i++) {
      const server = createServer()
      servers.push(server)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '0.0.0.0', resolve)
      })
    }
    return servers.map((server) => server.address().port)
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  }
}

/**
 * Builds the computer program of the firmware generated in `gen/<dir>`, over POSIX sockets; returns the executable.
 * The `src/` units compile without the sketch folder on the include path, as arduino-cli's library pass does on
 * every core but esp32. With `tls` ({ source, lib }) it links mbedTLS and runs the TLS worker on a pthread.
 */
function buildComputerProgram(cc, work, gen, dir, extra, tls = null) {
  const generated = join(gen, dir)
  if (!existsSync(generated)) throw new Error(`generation wrote no ${dir} firmware`)
  const fw = join(generated, 'examples', 'Baremetal')
  const src = join(generated, 'src')
  const includes = [
    `-I${join(HARNESS, 'posix')}`,
    `-I${join(HARNESS, 'wifi')}`,
    ...(tls ? [`-I${join(HARNESS, 'esp32')}`, ...mbedtlsIncludes(tls.source), WORKER_THREAD] : []),
    `-I${join(HARNESS, 'arduino')}`,
    `-I${RUNTIME_INCLUDE}`,
    `-I${join(SIM, 'core')}`,
    '-include',
    join(SIM, 'stub', 'iec_python.h'),
  ]
  const program = readdirSync(src)
    .filter((f) => f.endsWith('.cpp') && f !== 'arduino.cpp')
    .map((f) => join(src, f))
  const firmware = readdirSync(fw)
    .filter((f) => FIRMWARE_UNIT.test(f) || f === 'openplc_retain_weak.cpp')
    .filter((f) => !/^modbus_master/.test(f))
    .map((f) => join(fw, f))
  const library = new Set(program)
  const flags = (unit) => [
    '-std=gnu++17',
    '-w',
    '-DBOARD_ESP32',
    '-DARDUINO_ARCH_ESP32',
    `-I${src}`,
    ...(library.has(unit) ? [] : [`-I${fw}`]),
    ...includes,
  ]
  const sources = [
    ...program,
    ...firmware,
    ...ARDUINO_API,
    join(HARNESS, 'arduino', 'host_libc.cpp'),
    join(HARNESS, 'wifi', 'wifi.cpp'),
    join(HARNESS, 'posix', 'posix.cpp'),
    ...(tls ? [join(HARNESS, 'esp32', 'esp_random.cpp')] : []),
    join(HARNESS, 'main.cpp'),
    join(HERE, 'demo_main.cpp'),
  ]
  return build(cc, work, dir, sources, flags, extra, tls ? tlsLink(tls.lib, false) : [])
}

/** Generates the per-run PKI of tests/mqtt-tls for PKI_BROKER_IP into `work`/mqtt-pki; returns the directory. */
function generatePki(work) {
  const pki = join(work, 'mqtt-pki')
  must(run('node', [join(MQTT_TLS, 'pki', 'generate.mjs'), pki, PKI_BROKER_IP]), 'PKI generation')
  return pki
}

/**
 * Starts Mosquitto 2.0 in Docker with the per-run PKI, published on `ports` (plain, TLS with server-ok, password); the
 * caller removes the container.
 */
function startBroker(work, ports) {
  const pki = join(work, 'mqtt-pki')
  const [plain, tls, password] = ports.map(String)
  const env = {
    ...process.env,
    MQTT_BENCH_PLAIN_PORT: plain,
    MQTT_BENCH_TLS_PORT: tls,
    MQTT_BENCH_PASSWORD_PORT: password,
  }
  must(run('bash', [join(MQTT_TLS, 'broker', 'run.sh'), pki], { env }), 'broker start')
}

/** Builds "mqtt-demo" for the computer, runs it against Mosquitto on `ports` (plain, TLS, password); the failures. */
async function runBroker(cc, work, gen, extra, ports) {
  const exe = buildComputerProgram(cc, work, gen, 'demo', extra)
  const plain = String(ports[0])
  startBroker(work, ports)
  try {
    const subscriber = spawn('mosquitto_sub', [
      '-h',
      '127.0.0.1',
      '-p',
      plain,
      '-t',
      'plant/tick',
      '-C',
      '1',
      '-W',
      '40',
    ])
    let received = ''
    subscriber.stdout.on('data', (chunk) => (received += chunk))
    const exited = new Promise((resolve) => subscriber.on('close', resolve))
    const demoRun = run(exe, ['30'], { timeout: 60000 })
    await exited
    if (demoRun.status !== 0) return [`mqtt-demo exited ${demoRun.status ?? demoRun.signal}\n${demoRun.stderr}`]
    if (received.trim() !== 'tick') return [`the subscriber to plant/tick received "${received.trim()}", not "tick"`]
    console.log(`${basename(cc)}: mqtt-demo published "tick" to Mosquitto on port ${plain}`)
    return []
  } finally {
    run('docker', ['rm', '-f', 'mqtt-tls-bench'])
  }
}

/** Resolves after `ms` of real time; the broker run talks to a real broker on a real clock. */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Publishes `payload` to the command topic on broker port `plain` once a second until `echoes` holds it or
 * LIMITS_ECHO_S pass; true when it did. The program subscribes on its own, so the first publishes may come before its
 * subscription.
 */
async function echoed(payload, echoes, plain) {
  for (let i = 0; i < LIMITS_ECHO_S; i++) {
    run('mosquitto_pub', ['-h', '127.0.0.1', '-p', plain, '-t', LIMITS_COMMAND, '-q', '1', '-m', payload])
    await pause(1000)
    if (echoes.includes(payload)) return true
  }
  return false
}

/** Subscribes to the echo topic on broker port `plain` and adds each message to `echoes`; returns the subscriber. */
function listenForEchoes(echoes, plain) {
  const subscriber = spawn('mosquitto_sub', ['-h', '127.0.0.1', '-p', plain, '-t', LIMITS_ECHO, '-q', '1'])
  let partial = ''
  subscriber.stdout.on('data', (chunk) => {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop() ?? ''
    echoes.push(...lines.map((line) => line.trim()))
  })
  return subscriber
}

/**
 * The computer build of the class S "mqtt-limits", whose MQTT_SUBSCRIBE blocks follow MQTT_CLIENT's CONNECTED,
 * subscribes to plant/+/cmd and echoes each message it receives to plant/echo/1. The broker then restarts
 * LIMITS_RESTARTS times and forgets every subscription; after each restart the program must reconnect and restore its
 * subscription with no program action, ignoring the rising edge of CONNECTED, and echo the next message. Returns the
 * failures.
 */
async function runLimitsBroker(cc, work, gen, extra, ports) {
  const exe = buildComputerProgram(cc, work, gen, 'limits', extra)
  const plain = String(ports[0])
  startBroker(work, ports)
  const program = spawn(exe, [String(LIMITS_RUN_S)])
  const echoes = []
  const subscribers = [listenForEchoes(echoes, plain)]
  try {
    if (!(await echoed('before-restart', echoes, plain)))
      return [`mqtt-limits echoed nothing to ${LIMITS_ECHO} within ${LIMITS_ECHO_S} s of its first command`]
    for (let restart = 1; restart <= LIMITS_RESTARTS; restart++) {
      must(run('docker', ['restart', 'mqtt-tls-bench']), 'broker restart')
      await pause(2000)
      subscribers.push(listenForEchoes(echoes, plain))
      if (!(await echoed(`after-restart-${restart}`, echoes, plain)))
        return [
          `mqtt-limits echoed nothing within ${LIMITS_ECHO_S} s after broker restart ${restart}: ` +
            'it did not reconnect and restore its subscription',
        ]
    }
    console.log(
      `${basename(cc)}: mqtt-limits subscribed, received and echoed before and after each of ${LIMITS_RESTARTS} broker restarts`,
    )
    return []
  } finally {
    for (const subscriber of subscribers) subscriber.kill()
    program.kill()
    run('docker', ['rm', '-f', 'mqtt-tls-bench'])
  }
}

/**
 * The computer build of "mqtt-demo" over TLS (TLS at its default, CA "plant-ca" from the project list), which the
 * real pipeline generated with project_certs.h and MQTT_TLS_ENABLED 1, publishes "tick" through the broker's TLS
 * listener; a subscriber on the plain listener receives it. Returns the failures.
 */
async function runTlsBroker(cc, work, gen, mode, ports, source) {
  const skipped = join(gen, 'demo-tls-skipped.txt')
  if (existsSync(skipped)) return [`mqtt-demo over TLS: not built, ${readFileSync(skipped, 'utf8').trim()}`]
  const lib = await mbedtlsLibrary(cc, mode, source)
  const exe = buildComputerProgram(cc, work, gen, 'demo-tls', MODES[mode], { source, lib })
  const plain = String(ports[0])
  startBroker(work, ports)
  try {
    const subscriber = spawn('mosquitto_sub', [
      '-h',
      '127.0.0.1',
      '-p',
      plain,
      '-t',
      'plant/tick',
      '-C',
      '1',
      '-W',
      '40',
    ])
    let received = ''
    subscriber.stdout.on('data', (chunk) => (received += chunk))
    const exited = new Promise((resolve) => subscriber.on('close', resolve))
    const demoRun = run(exe, ['30'], { timeout: 60000 })
    await exited
    if (demoRun.status !== 0)
      return [`mqtt-demo over TLS exited ${demoRun.status ?? demoRun.signal}\n${demoRun.stderr}`]
    if (received.trim() !== 'tick')
      return [`the subscriber to plant/tick received "${received.trim()}", not "tick", from mqtt-demo over TLS`]
    console.log(`${basename(cc)}: mqtt-demo over TLS published "tick" through Mosquitto's TLS listener on ${ports[1]}`)
    return []
  } finally {
    run('docker', ['rm', '-f', 'mqtt-tls-bench'])
  }
}

/** Why generation wrote no TLS inputs, or null when it wrote them all. */
function tlsInputsMissing(gen) {
  const skipped = join(gen, 'tls-skipped.txt')
  if (existsSync(skipped)) return readFileSync(skipped, 'utf8').trim()
  for (const file of ['tls/mqtt_config.h', 'certs-2026-12-07/project_certs.h', 'certs-2026-06-01/project_certs.h']) {
    if (!existsSync(join(gen, file))) return `generation wrote no ${file}`
  }
  return null
}

/**
 * The #error rows of TLS_ERROR_ROWS for `cc`: each TLS unit is compiled alone, and at least one must stop at the #error
 * of bm_tls.h while none misses a header. Returns the failures.
 */
function tlsErrorChecks(cc, work, gen, source) {
  const cxx = CXX[basename(cc)] ?? cc
  const failures = []
  for (const { row, env: base, flags } of TLS_ERROR_ROWS) {
    const env = { ...ENVIRONMENTS[base], profile: 'tls', certs: 'certs-2026-12-07' }
    const fw = firmwareDir(work, gen, `${basename(cc)}-error-${row}`, env)
    const includes = environmentIncludes(fw, { ...env, fakes: [...env.fakes, 'esp32', 'tls'] }, source)
    const units = readdirSync(fw).filter((f) => /^(mqtt_client|bm_stream_\w+|bm_tls\w*)\.cpp$/.test(f))
    const outputs = units.map((unit) => ({
      unit,
      ...run(cxx, [...CXXFLAGS, ...env.flags, ...flags, ...includes, '-fsyntax-only', join(fw, unit)]),
    }))
    const stopped = outputs
      .filter(
        (r) => r.status !== 0 && /bm_tls\.h:\d+:\d+: (fatal )?error:/.test(r.stderr) && /#\s*error/.test(r.stderr),
      )
      .map((r) => r.unit)
    const missing = outputs.filter((r) => /No such file or directory|file not found/.test(r.stderr))
    const label = `${basename(cc)} tls_error[${row}]`
    if (stopped.length === 0)
      failures.push(`${label}: no TLS unit stopped at the #error of bm_tls.h (units: ${units.join(', ')})`)
    else if (missing.length > 0)
      failures.push(`${label}: ${missing.map((r) => r.unit).join(', ')} missed a header\n${missing[0].stderr}`)
    else process.stdout.write(`${label}: ok, ${stopped.join(', ')} stopped at the #error of bm_tls.h\n`)
  }
  return failures
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const work = mkdtempSync(join(tmpdir(), 'mqtt-baremetal-'))
  const gen = join(work, 'gen')
  const failures = []
  const ports = opts.broker ? await freePorts(3) : null
  try {
    const pki = generatePki(work)
    const testEnv = { ...process.env, MQTT_BAREMETAL_PKI: pki, TSAN_OPTIONS: 'halt_on_error=1' }
    const generateArgs = [join(HERE, 'generate.ts'), gen, pki, ...(ports ? [String(ports[0]), String(ports[1])] : [])]
    must(run('npx', ['ts-node', '-T', '-r', 'tsconfig-paths/register', ...generateArgs], { cwd: ROOT }), 'generation')
    const tlsMissing = tlsInputsMissing(gen)
    const source = tlsMissing === null ? await mbedtlsSource() : null
    for (const cc of opts.cc) {
      for (const [name, env] of Object.entries(ENVIRONMENTS)) {
        const modes = opts.sanitize ? (env.sanitizers ?? ['address']) : ['none']
        for (const mode of modes) {
          const label = `${basename(cc)} ${name}${modes.length > 1 ? ` (${mode})` : ''}`
          if (env.tls && tlsMissing !== null) {
            failures.push(`${label}: not built, ${tlsMissing}`)
            continue
          }
          try {
            const tls = env.tls ? { source, lib: await mbedtlsLibrary(cc, mode, source) } : null
            const exe = buildEnvironment(cc, work, gen, `${name}-${mode}`, env, MODES[mode], tls)
            failures.push(...runTests(exe, label, testEnv, mode))
          } catch (err) {
            failures.push(`${label}: ${err instanceof Error ? err.message : err}`)
          }
        }
      }
      if (tlsMissing === null) failures.push(...tlsErrorChecks(cc, work, gen, source))
      else failures.push(`${basename(cc)} tls_error: not checked, ${tlsMissing}`)
    }
    if (opts.broker) {
      const mode = opts.sanitize ? 'address' : 'none'
      failures.push(...(await runBroker(opts.cc[0], work, gen, MODES[mode], ports)))
      failures.push(...(await runLimitsBroker(opts.cc[0], work, gen, MODES[mode], ports)))
      if (tlsMissing === null) failures.push(...(await runTlsBroker(opts.cc[0], work, gen, mode, ports, source)))
      else failures.push(`mqtt-demo over TLS: not built, ${tlsMissing}`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  for (const f of failures) console.error(`FAIL ${f}`)
  if (failures.length > 0) process.exit(1)
  console.log('mqtt-baremetal: all passed')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
