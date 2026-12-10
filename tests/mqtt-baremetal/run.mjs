/**
 * @file run.mjs
 * The bare-metal MQTT client and the network seam it shares with the Modbus TCP master, on native compilers. Generates
 * the class S, M and L mqtt_config.h, the master's tables and the "mqtt-demo" and "mqtt-limits" firmware with the
 * real build steps (generate.ts), then builds
 * the real firmware units (baremetal_net.cpp, the MQTT client, its stream, coreMQTT, the Modbus TCP master) against
 * fake network libraries in harness time, one program per network environment and MQTT profile:
 *   - client:   EthernetENC, the CLIENT branch with a blocking connect (BR44 paths), class S;
 *   - client_m: the same branch with the class M profile of ESP32-WROOM, for its limits;
 *   - client_l: the same branch with the class L profile;
 *   - w5x00:    Arduino Ethernet over a fake W5100 register map, the W5X00 branch, class S;
 *   - lwip:   the ESP32 lwIP sockets;
 *   - mbed:   mbed's TCPSocket (Portenta, Giga);
 * and runs every test of each program in its own process, so a test that hangs or crashes fails alone. The programs
 * build with MQTT_DEBUG_LOG=1, and a TC73 test fails when the password appears in its output.
 * --sanitize builds with AddressSanitizer and UndefinedBehaviorSanitizer.
 * --broker also builds "mqtt-demo" and the class S "mqtt-limits" for the computer, with the lwIP branch over POSIX
 * sockets, and runs each against Eclipse Mosquitto 2.0 in Docker (tests/mqtt-tls/broker/run.sh) published on free host
 * ports, so a broker already listening on 1883 is left alone: a subscriber receives mqtt-demo's message, and
 * mqtt-limits echoes a message it subscribed to, before and after the broker restarts.
 * Needs STruC++ installed (`npm run setup:strucpp`); --broker needs Docker, openssl, mosquitto_sub and mosquitto_pub.
 *
 *   node tests/mqtt-baremetal/run.mjs [--cc "gcc clang"] [--sanitize] [--broker]
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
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
  /^(baremetal_net|modbus_master|modbus_master_tcp|mqtt_client|bm_stream_\w+|openplc_mqtt_certs_weak)\.cpp$|^core_mqtt\w*\.c$/
const CXX = { gcc: 'g++', clang: 'clang++', cc: 'c++' }
/**
 * MQTT debug output on, so TC73 reads what MQTT_LOG writes to Serial; HOST keeps the ArduinoCore-API from
 * redeclaring the C library's atexit.
 */
const CXXFLAGS = ['-std=gnu++11', '-O1', '-Wall', '-DARDUINO=10819', '-DHOST', '-DMQTT_DEBUG_LOG=1']
const CFLAGS = ['-std=gnu99', '-O1', '-Wall', '-DARDUINO=10819', '-DHOST', '-DMQTT_DEBUG_LOG=1']
const SANITIZE = ['-O1', '-g', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer']
/** Longest a single test may run before it counts as a hang. */
const TEST_TIMEOUT_MS = 120000
const PASSWORD = 'Mq-pass-184'

/**
 * One network environment: the defines.h it builds with (and extra compiler defines), the fake library folders on its
 * include path, the Modbus master tables it links, the MQTT profile whose mqtt_config.h it builds with and the test
 * sources it runs.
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
    tests: ['topic_test.cpp', 'reconnect_test.cpp', 'violation_test.cpp'],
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
}

/** Topic mqtt-limits subscribes to with plant/+/cmd, and the topic it echoes each message to. */
const LIMITS_COMMAND = 'plant/line2/cmd'
const LIMITS_ECHO = 'plant/echo/1'
/** How long the computer build of mqtt-limits runs, and how long each echo may take, in seconds. */
const LIMITS_RUN_S = 120
const LIMITS_ECHO_S = 40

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

/** The firmware folder of an environment: Baremetal, the glue headers and the generated headers, side by side. */
function firmwareDir(work, gen, name, env) {
  const dir = join(work, name, 'firmware')
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(BAREMETAL)) copyFileSync(join(BAREMETAL, f), join(dir, f))
  for (const f of GLUE_HEADERS) copyFileSync(join(GLUE, f), join(dir, f))
  copyFileSync(join(gen, env.profile, 'mqtt_config.h'), join(dir, 'mqtt_config.h'))
  copyFileSync(join(gen, env.master, 'modbus_master_config.h'), join(dir, 'modbus_master_config.h'))
  writeFileSync(join(dir, 'defines.h'), env.defines.map((d) => `#define ${d}\n`).join(''))
  return dir
}

/** Compiles `sources` with `cc`, with `flags` or `flags(source)`, and links them into `out`; returns `out`. */
function build(cc, work, tag, sources, flags, extra) {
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
  must(run(cxx, [...extra, ...objects, '-lm', '-o', out]), `link ${basename(out)}`)
  return out
}

/** Builds the test program of one environment with `cc`. */
function buildEnvironment(cc, work, gen, name, env, extra) {
  const fw = firmwareDir(work, gen, name, env)
  const includes = [
    `-I${fw}`,
    ...env.fakes.map((f) => `-I${join(HARNESS, f)}`),
    `-I${join(HARNESS, 'arduino')}`,
    `-I${HARNESS}`,
    `-I${join(SIM, 'core')}`,
  ]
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
  return build(cc, work, name, sources, [...env.flags, ...includes], extra)
}

/** Runs every test of `exe`, each in its own process; returns the failures. */
function runTests(exe, label) {
  const failures = []
  const names = must(run(exe, ['--list']), `${label} --list`)
    .split('\n')
    .filter(Boolean)
  for (const name of names) {
    const r = run(exe, [name], { timeout: TEST_TIMEOUT_MS })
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
 * every core but esp32.
 */
function buildComputerProgram(cc, work, gen, dir, extra) {
  const generated = join(gen, dir)
  if (!existsSync(generated)) throw new Error(`generation wrote no ${dir} firmware`)
  const fw = join(generated, 'examples', 'Baremetal')
  const src = join(generated, 'src')
  const includes = [
    `-I${join(HARNESS, 'posix')}`,
    `-I${join(HARNESS, 'wifi')}`,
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
    join(HARNESS, 'main.cpp'),
    join(HERE, 'demo_main.cpp'),
  ]
  return build(cc, work, dir, sources, flags, extra)
}

/**
 * Starts Mosquitto 2.0 in Docker with the PKI of tests/mqtt-tls, published on `ports` (plain, TLS, password); the
 * caller removes the container.
 */
function startBroker(work, ports) {
  const pki = join(work, 'mqtt-pki')
  if (!existsSync(pki)) must(run('node', [join(MQTT_TLS, 'pki', 'generate.mjs'), pki]), 'PKI generation')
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
 * The computer build of the class S "mqtt-limits" subscribes to plant/+/cmd and echoes each
 * message it receives to plant/echo/1. The broker then restarts and forgets every subscription; the program must
 * reconnect and restore its subscription with no program action, and echo the next message. Returns the failures.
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
    must(run('docker', ['restart', 'mqtt-tls-bench']), 'broker restart')
    await pause(2000)
    subscribers.push(listenForEchoes(echoes, plain))
    if (!(await echoed('after-restart', echoes, plain)))
      return [
        `mqtt-limits echoed nothing within ${LIMITS_ECHO_S} s after the broker restarted: ` +
          'it did not reconnect and restore its subscription',
      ]
    console.log(`${basename(cc)}: mqtt-limits subscribed, received and echoed before and after a broker restart`)
    return []
  } finally {
    for (const subscriber of subscribers) subscriber.kill()
    program.kill()
    run('docker', ['rm', '-f', 'mqtt-tls-bench'])
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const work = mkdtempSync(join(tmpdir(), 'mqtt-baremetal-'))
  const gen = join(work, 'gen')
  const extra = opts.sanitize ? SANITIZE : []
  const failures = []
  const ports = opts.broker ? await freePorts(3) : null
  const generateArgs = [join(HERE, 'generate.ts'), gen, ...(ports ? [String(ports[0])] : [])]
  try {
    must(run('npx', ['ts-node', '-T', '-r', 'tsconfig-paths/register', ...generateArgs], { cwd: ROOT }), 'generation')
    for (const cc of opts.cc) {
      for (const [name, env] of Object.entries(ENVIRONMENTS)) {
        const exe = buildEnvironment(cc, work, gen, name, env, extra)
        failures.push(...runTests(exe, `${basename(cc)} ${name}`))
      }
    }
    if (opts.broker) {
      failures.push(...(await runBroker(opts.cc[0], work, gen, extra, ports)))
      failures.push(...(await runLimitsBroker(opts.cc[0], work, gen, extra, ports)))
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
