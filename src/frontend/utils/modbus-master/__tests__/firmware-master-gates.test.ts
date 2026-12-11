import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { BoardInfo, ModbusIOGroup, PLCRemoteDevice } from '@root/middleware/shared/ports/types'
import { resolveModbusMasterProfile } from '@root/middleware/shared/utils/modbus-master-profile'
import { resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'

import { generateModbusMasterHeader } from '../generate-modbus-master-header'

const FIRMWARE_ROOTS = [
  join(__dirname, '..', '..', '..', '..', '..', 'resources', 'sources'),
  join(__dirname, '..', '..', '..', '..', 'assets', 'firmware'),
]

const FIRMWARE_ROOT =
  FIRMWARE_ROOTS.find((candidate) => existsSync(join(candidate, 'arduino', 's7comm_config.h'))) ?? FIRMWARE_ROOTS[0]

const BAREMETAL_DIR = join(FIRMWARE_ROOT, 'Baremetal')
const ARDUINO_DIR = join(FIRMWARE_ROOT, 'arduino')

const MEGA: BoardInfo = {
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  preview: '',
  specs: {},
  serialPorts: ['Serial', 'Serial1', 'Serial2', 'Serial3'],
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true, networkSockets: 4 },
}

const PROFILE = resolveModbusMasterProfile(MEGA, resolveTargetCapabilities(MEGA))

const GROUP: ModbusIOGroup = {
  id: 'g1',
  name: 'G1',
  functionCode: '3',
  cycleTime: 100,
  offset: '0',
  length: 2,
  errorHandling: 'set-to-zero',
  ioPoints: [
    { id: 'g1_0', name: 'g1_0', type: 'WORD', iecLocation: '%IW100' },
    { id: 'g1_1', name: 'g1_1', type: 'WORD', iecLocation: '%IW101' },
  ],
}

const TCP_SLAVE: PLCRemoteDevice = {
  name: 'Slave',
  protocol: 'modbus-tcp',
  modbusTcpConfig: {
    transport: 'tcp',
    host: '192.168.1.50',
    port: 502,
    reconnect: true,
    slaveId: 1,
    timeout: 500,
    ioGroups: [GROUP],
  },
}

const RTU_SLAVE: PLCRemoteDevice = {
  name: 'Drive',
  protocol: 'modbus-tcp',
  modbusTcpConfig: {
    transport: 'rtu',
    serialPort: 'Serial1',
    baudRate: 19200,
    parity: 'E',
    stopBits: 1,
    dataBits: 8,
    slaveId: 1,
    timeout: 500,
    ioGroups: [GROUP],
  },
}

/** The `modbus_master_config.h` a baremetal build writes for `devices`. */
function generatedConfig(devices: PLCRemoteDevice[]): string {
  const generated = generateModbusMasterHeader({
    devices,
    profile: PROFILE,
    board: { serialPorts: MEGA.serialPorts, defaultSerial: MEGA.defaultSerial },
    rs485Pins: {},
  })
  if (!generated.ok) throw new Error(`the fixture was refused: ${JSON.stringify(generated.issues)}`)
  return generated.header
}

const STUB_CONFIG = (): string => readFileSync(join(ARDUINO_DIR, 'modbus_master_config.h'), 'utf-8')
const TCP_CONFIG = (): string => generatedConfig([TCP_SLAVE])
const RTU_CONFIG = (): string => generatedConfig([RTU_SLAVE])

const S7_ON =
  '#ifndef S7COMM_CONFIG_H\n#define S7COMM_CONFIG_H\n#define S7COMM_ENABLED 1\n#define S7COMM_MAX_CLIENTS 2\n#endif\n'

/** The macro a stand-in for a missing system or library header defines, e.g. `WiFiNINA.h` gives `STAND_IN_WIFININA_H`. */
const standInMacro = (header: string): string => `STAND_IN_${header.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

interface Build {
  /** The generated `defines.h`: board identity and network kind. */
  defines: string[]
  /** `modbus_master_config.h` as the build writes it. */
  masterConfig: string
  /** Overrides of the protocol config stubs in `arduino/`, by file name. */
  configs?: Record<string, string>
}

/**
 * Runs the C preprocessor over `entry` as a baremetal build would see it: the
 * build's own headers first, then `Baremetal/`, then `arduino/`. Every header
 * the host does not have (Arduino, the network libraries) becomes an empty
 * stand-in that only defines `standInMacro(name)`, so the output says which
 * ones the firmware pulled in. `-dM` returns the macros instead of the code.
 */
function preprocess(entry: { file: string } | { source: string }, build: Build, dumpMacros: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'mb-master-gates-'))
  try {
    const own = join(root, 'build')
    const standIns = join(root, 'stand-ins')
    mkdirSync(own)
    mkdirSync(standIns)
    writeFileSync(join(own, 'defines.h'), `${build.defines.map((name) => `#define ${name}`).join('\n')}\n`)
    writeFileSync(join(own, 'modbus_master_config.h'), build.masterConfig)
    for (const [name, content] of Object.entries(build.configs ?? {})) writeFileSync(join(own, name), content)

    let input: string
    if ('file' in entry) {
      input = entry.file
    } else {
      input = join(own, 'tu.cpp')
      writeFileSync(input, entry.source)
    }

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = spawnSync(
        'g++',
        [
          '-E',
          ...(dumpMacros ? ['-dM'] : []),
          '-x',
          'c++',
          '-std=gnu++17',
          '-iquote',
          own,
          '-iquote',
          BAREMETAL_DIR,
          '-iquote',
          ARDUINO_DIR,
          '-I',
          standIns,
          input,
        ],
        { encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, maxBuffer: 64 * 1024 * 1024 },
      )
      if (run.status === 0) return run.stdout
      const output = `${run.stderr ?? ''}${run.error?.message ?? ''}`
      const missing = /fatal error: ([^:\s]+): No such file or directory/.exec(output)?.[1]
      if (missing === undefined) throw new Error(`the preprocessor failed:\n${output}`)
      const standIn = join(standIns, missing)
      mkdirSync(dirname(standIn), { recursive: true })
      writeFileSync(standIn, `#pragma once\n#define ${standInMacro(missing)} 1\n`)
    }
    throw new Error('the preprocessor kept asking for headers')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** Whether `macro` is defined in a `-dM` dump. */
const defines = (dump: string, macro: string): boolean => new RegExp(`^#define ${macro}\\b`, 'm').test(dump)

/** Which of the two Wi-Fi library headers a `-dM` dump pulled in. */
const wifiHeaders = (dump: string): { wifiNina: boolean; wifi: boolean } => ({
  wifiNina: defines(dump, standInMacro('WiFiNINA.h')),
  wifi: defines(dump, standInMacro('WiFi.h')),
})

const NET_PROBE = `#include "baremetal_net.h"
#if BM_NET_ENABLED
#define PROBE_BM_NET_ON 1
#endif
`

/** The macros of a translation unit that includes only `baremetal_net.h`. */
const netSeam = (build: Build): string => preprocess({ source: NET_PROBE }, build, true)

/** The body of `void name()` in preprocessed code, without its braces, or `null` when it is not defined. */
function functionBody(code: string, name: string): string | null {
  const start = new RegExp(`\\bvoid\\s+${name}\\s*\\(\\s*(void)?\\s*\\)\\s*\\{`).exec(code)
  if (start === null) return null
  let depth = 1
  let index = start.index + start[0].length
  const bodyStart = index
  while (index < code.length && depth > 0) {
    if (code[index] === '{') depth += 1
    if (code[index] === '}') depth -= 1
    index += 1
  }
  return code.slice(bodyStart, index - 1)
}

/** Offsets of every call of `name` in `body`. */
const callsOf = (body: string, name: string): number[] =>
  [...body.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))].map((match) => match.index ?? -1)

const SKETCH = { file: join(BAREMETAL_DIR, 'Baremetal.ino') }

/** Baremetal.ino preprocessed for an ESP32 with the network up and the debugger on, as a baremetal build sees it. */
const sketch = (masterConfig: string, extra: string[] = []): string =>
  preprocess(
    SKETCH,
    { defines: ['BOARD_ESP32', 'DEBUGGER_ENABLED', 'MBTCP_WIFI', 'OPLC_NET_ENABLED', ...extra], masterConfig },
    false,
  )

const describeOnHost = process.env.MB_MASTER_HOST_COMPILE === '1' ? describe : describe.skip

describeOnHost('baremetal_net.h, the network seam', () => {
  it('opens for a TCP master alone, reading modbus_master_config.h itself', () => {
    expect(defines(netSeam({ defines: ['BOARD_ESP32'], masterConfig: TCP_CONFIG() }), 'PROBE_BM_NET_ON')).toBe(true)
  })

  it('stays closed for an RTU-only master', () => {
    expect(defines(netSeam({ defines: ['BOARD_ESP32'], masterConfig: RTU_CONFIG() }), 'PROBE_BM_NET_ON')).toBe(false)
  })

  it('stays closed with the skeleton stub and no server', () => {
    expect(defines(netSeam({ defines: ['BOARD_ESP32'], masterConfig: STUB_CONFIG() }), 'PROBE_BM_NET_ON')).toBe(false)
  })

  it('still opens for the S7 server without a master', () => {
    const dump = netSeam({
      defines: ['BOARD_ESP32'],
      masterConfig: STUB_CONFIG(),
      configs: { 's7comm_config.h': S7_ON },
    })
    expect(defines(dump, 'PROBE_BM_NET_ON')).toBe(true)
  })
})

describeOnHost('baremetal_net.h on a NINA board (BOARD_WIFININA with MBTCP_WIFI)', () => {
  const NINA = ['BOARD_WIFININA', 'MBTCP_WIFI']

  it('takes WiFiNINA for the TCP master, not the generic Wi-Fi branch', () => {
    const dump = netSeam({ defines: NINA, masterConfig: TCP_CONFIG() })
    expect(wifiHeaders(dump)).toEqual({ wifiNina: true, wifi: false })
  })

  it('takes WiFiNINA for the S7 listener too', () => {
    const dump = netSeam({ defines: NINA, masterConfig: STUB_CONFIG(), configs: { 's7comm_config.h': S7_ON } })
    expect(wifiHeaders(dump)).toEqual({ wifiNina: true, wifi: false })
  })

  it('leaves the ESP32 on its own Wi-Fi branch', () => {
    const dump = netSeam({ defines: ['BOARD_ESP32', 'MBTCP_WIFI'], masterConfig: TCP_CONFIG() })
    expect(wifiHeaders(dump)).toEqual({ wifiNina: false, wifi: true })
  })
})

describeOnHost('Baremetal.ino with a TCP master and no Modbus or S7 server', () => {
  const code = (): string => sketch(TCP_CONFIG())

  it('runs mb_master_task() from scheduler()', () => {
    expect(callsOf(functionBody(code(), 'scheduler') ?? '', 'mb_master_task').length).toBeGreaterThan(0)
  })

  it('runs mb_master_task() from the inter-cycle slack in loop()', () => {
    expect(callsOf(functionBody(code(), 'loop') ?? '', 'mb_master_task').length).toBeGreaterThan(0)
  })

  it.each(['scheduler', 'loop'])('re-imposes the forces in %s() after the master', (name) => {
    const body = functionBody(code(), name) ?? ''
    const master = callsOf(body, 'mb_master_task')
    const forces = callsOf(body, 'runtime_apply_located_forces')
    expect(master.length).toBeGreaterThan(0)
    expect(Math.max(...forces)).toBeGreaterThan(Math.max(...master))
  })

  it('maps the empty buffers in setup() (V7)', () => {
    const preprocessed = code()
    expect({
      called: callsOf(functionBody(preprocessed, 'setup') ?? '', 'mapEmptyBuffers').length > 0,
      defined: functionBody(preprocessed, 'mapEmptyBuffers') !== null,
    }).toEqual({ called: true, defined: true })
  })
})

describeOnHost('Baremetal.ino with the skeleton stub', () => {
  const code = (): string => sketch(STUB_CONFIG())

  it.each(['setup', 'scheduler', 'loop'])('calls nothing of the master from %s()', (name) => {
    expect(functionBody(code(), name) ?? '').not.toMatch(/\bmb_master_\w*\s*\(/)
  })

  it('leaves the empty buffers unmapped without a Modbus or S7 server', () => {
    expect(callsOf(functionBody(code(), 'setup') ?? '', 'mapEmptyBuffers')).toEqual([])
  })

  it('still maps the empty buffers for the Modbus server', () => {
    const setup = functionBody(sketch(STUB_CONFIG(), ['MODBUS_ENABLED']), 'setup') ?? ''
    expect(callsOf(setup, 'mapEmptyBuffers').length).toBe(1)
  })
})

/** The lines of preprocessed `output` that come from `fileName` itself, by the preprocessor's line markers. */
function ownCode(output: string, fileName: string): string {
  const kept: string[] = []
  let current = ''
  for (const line of output.split('\n')) {
    const marker = /^# \d+ "([^"]*)"/.exec(line)
    if (marker !== null) {
      current = marker[1]
      continue
    }
    if (current === fileName || current.endsWith(`/${fileName}`)) kept.push(line)
  }
  return kept.join('\n')
}

const C_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'return', 'sizeof', 'decltype', 'defined'])

/** Every function defined in `code`, by name (`Class::name` kept whole), with its body without the braces. */
function functionsOf(code: string): Array<{ name: string; body: string }> {
  const found: Array<{ name: string; body: string }> = []
  const head = /\b([A-Za-z_][\w:]*)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*(?:const\s*)?(?:->[^{;]*)?\{/g
  for (let match = head.exec(code); match !== null; match = head.exec(code)) {
    if (C_KEYWORDS.has(match[1])) continue
    let depth = 1
    let index = match.index + match[0].length
    const bodyStart = index
    while (index < code.length && depth > 0) {
      if (code[index] === '{') depth += 1
      if (code[index] === '}') depth -= 1
      index += 1
    }
    found.push({ name: match[1], body: code.slice(bodyStart, index - 1) })
    head.lastIndex = index
  }
  return found
}

/** `baremetal_net.cpp` preprocessed for `defines` with one TCP device, its own lines only. */
const netUnit = (defines: string[]): string =>
  ownCode(
    preprocess({ file: join(BAREMETAL_DIR, 'baremetal_net.cpp') }, { defines, masterConfig: TCP_CONFIG() }, false),
    'baremetal_net.cpp',
  )

/** A W5x00 shield on an AVR board: the SPI Ethernet branch and the library client. */
const W5X00 = ['MBTCP_ETHERNET']

/** A connection timeout set to zero, the form that makes Ethernet 2.0.2's `stop()` skip its graceful wait. */
const ZERO_TIMEOUT = /\bsetConnectionTimeout\s*\(\s*(?:\(\s*\w+\s*\)\s*)?0[uU]?[lL]?\s*\)/

describeOnHost('baremetal_net.cpp on a NINA board sends without waiting for the module (P07-1)', () => {
  const NINA = ['BOARD_WIFININA', 'MBTCP_WIFI']

  it('calls no checkDataSent(), the module query that polls with delay(100)', () => {
    expect(netUnit(NINA)).not.toMatch(/\bcheckDataSent\s*\(/)
  })

  it('calls no delay()', () => {
    expect(netUnit(NINA)).not.toMatch(/\bdelay\s*\(/)
  })

  it("never turns the library's send retry on", () => {
    expect(netUnit(NINA)).not.toMatch(/\bsetRetry\s*\(\s*true\s*\)/)
  })

  it("handles the sockets through the library's module driver", () => {
    expect(netUnit(NINA)).toMatch(/\bServerDrv\b/)
  })

  it('still takes WiFiNINA.h', () => {
    const dump = preprocess(
      { file: join(BAREMETAL_DIR, 'baremetal_net.cpp') },
      { defines: NINA, masterConfig: TCP_CONFIG() },
      true,
    )
    expect(wifiHeaders(dump)).toEqual({ wifiNina: true, wifi: false })
  })
})

describeOnHost('baremetal_net.cpp on a W5x00 board closes without waiting (P07-2)', () => {
  it('has a close form that does not wait: a zero connection timeout or an abort', () => {
    const code = netUnit(W5X00)
    expect(ZERO_TIMEOUT.test(code) || /\babort\s*\(/.test(code)).toBe(true)
  })

  it('never stops the master connection in Connection::close() with its connect timeout still set', () => {
    const close = functionsOf(netUnit(W5X00)).find((fn) => fn.name === 'Connection::close')
    if (close === undefined) throw new Error('Connection::close() is not defined for the W5x00 build')
    const stops = [...close.body.matchAll(/\.\s*stop\s*\(/g)].map((match) => match.index ?? 0)
    const zeroed = close.body.search(ZERO_TIMEOUT)
    expect(stops.filter((stop) => zeroed < 0 || zeroed > stop)).toEqual([])
  })
})

describeOnHost('modbus_master_tcp.cpp starts no connect in a pass that closed a connection (P07-2)', () => {
  const assignedIn = (body: string): string[] => {
    const names: string[] = []
    for (const match of body.matchAll(/(^|[;{}()\s])([A-Za-z_]\w*)\s*(?:=(?!=)|\+=|\|=|\+\+)/g)) {
      const before = body.slice(0, match.index + match[1].length)
      const statement = before.slice(
        Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1,
      )
      const prefix = statement.trim()
      if (prefix === '' || prefix.endsWith(')') || prefix === 'else') names.push(match[2])
    }
    return names
  }

  const unit = (): Array<{ name: string; body: string }> =>
    functionsOf(
      ownCode(
        preprocess(
          { file: join(BAREMETAL_DIR, 'modbus_master_tcp.cpp') },
          { defines: W5X00, masterConfig: TCP_CONFIG() },
          false,
        ),
        'modbus_master_tcp.cpp',
      ),
    )

  it('marks the pass on every close path, and the connect path reads that mark', () => {
    const functions = unit()
    const service = functions.find((fn) => fn.name === 'mb_master_tcp_service')
    if (service === undefined) throw new Error('mb_master_tcp_service() is not defined')
    const closePaths = functions.filter(
      (fn) => fn.name !== 'mb_master_tcp_start' && fn.name !== 'mb_master_tcp_stop' && /\.\s*close\s*\(/.test(fn.body),
    )
    const readByService = (name: string): boolean =>
      [...service.body.matchAll(new RegExp(`\\b${name}\\b(?!\\s*(?:=(?!=)|\\+=|\\|=|\\+\\+))`, 'g'))].length > 0

    expect(closePaths.length).toBeGreaterThan(0)
    expect(
      closePaths.filter((fn) => !assignedIn(fn.body).some((name) => readByService(name))).map((fn) => fn.name),
    ).toEqual([])
  })
})

/** An `opcua_config.h` with the server on and the debug log switched by `debugLog`. */
const opcuaConfig = (debugLog: 0 | 1): string =>
  `#ifndef OPCUA_CONFIG_H\n#define OPCUA_CONFIG_H\n#define OPCUA_ENABLED 1\n#define OPCUA_MAX_SESSIONS 2\n#define OPCUA_DEBUG_LOG ${debugLog}\n#endif\n`

/** The body of `class name` in preprocessed code, without its braces, or `null` when it is not declared. */
function classBody(code: string, name: string): string | null {
  const start = new RegExp(`\\bclass\\s+${name}\\b[^;{]*\\{`).exec(code)
  if (start === null) return null
  let depth = 1
  let index = start.index + start[0].length
  const bodyStart = index
  while (index < code.length && depth > 0) {
    if (code[index] === '{') depth += 1
    if (code[index] === '}') depth -= 1
    index += 1
  }
  return code.slice(bodyStart, index - 1)
}

/** Names of the member functions a class body declares, constructors and operators included. */
const declaredMembers = (body: string): string[] => [
  ...new Set([...body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1])),
]

/** Names of the members `code` calls on `object` with `object.name(`, in order of first call. */
const membersCalledOn = (code: string, object: string): string[] => [
  ...new Set([...code.matchAll(new RegExp(`\\b${object}\\s*\\.\\s*([A-Za-z_]\\w*)\\s*\\(`, 'g'))].map((m) => m[1])),
]

/** The argument text of every call of `name` in `code`, parentheses balanced. */
function callArguments(code: string, name: string): string[] {
  const found: string[] = []
  for (const match of code.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))) {
    let depth = 1
    let index = (match.index ?? 0) + match[0].length
    const start = index
    while (index < code.length && depth > 0) {
      if (code[index] === '(') depth += 1
      if (code[index] === ')') depth -= 1
      index += 1
    }
    found.push(code.slice(start, index - 1))
  }
  return found
}

describeOnHost('NINA OPC-UA debug log build (BOARD_WIFININA, MBTCP_WIFI, OPCUA_DEBUG_LOG 1)', () => {
  const NINA = ['BOARD_WIFININA', 'MBTCP_WIFI']

  const ninaOpcua = (file: string, debugLog: 0 | 1): string =>
    preprocess(
      { file: join(BAREMETAL_DIR, file) },
      { defines: NINA, masterConfig: STUB_CONFIG(), configs: { 'opcua_config.h': opcuaConfig(debugLog) } },
      false,
    )

  const members = (code: string, name: string): string[] => {
    const body = classBody(code, name)
    if (body === null) throw new Error(`class ${name} is not declared in the NINA build`)
    return declaredMembers(body)
  }

  it('declares available() on NinaServer', () => {
    expect(members(ninaOpcua('opcua_log.cpp', 1), 'NinaServer')).toContain('available')
  })

  it('declares port() on NinaClient', () => {
    expect(members(ninaOpcua('opcua_log.cpp', 1), 'NinaClient')).toContain('port')
  })

  it('declares on NinaServer every member opcua_log.cpp calls on the log server', () => {
    const code = ninaOpcua('opcua_log.cpp', 1)
    const called = membersCalledOn(ownCode(code, 'opcua_log.cpp'), 'g_log_server')
    const declared = members(code, 'NinaServer')

    expect(called.length).toBeGreaterThan(0)
    expect(called.filter((name) => !declared.includes(name))).toEqual([])
  })

  it('declares on NinaClient every member opcua_log.cpp calls on the log client', () => {
    const code = ninaOpcua('opcua_log.cpp', 1)
    const own = ownCode(code, 'opcua_log.cpp')
    const called = [...new Set([...membersCalledOn(own, 'g_log_client'), ...membersCalledOn(own, 'incoming')])]
    const declared = members(code, 'NinaClient')

    expect(called.length).toBeGreaterThan(0)
    expect(called.filter((name) => !declared.includes(name))).toEqual([])
  })

  it("declares on NinaClient the member baremetal_net.cpp's accept log calls on the accepted client", () => {
    const code = ninaOpcua('baremetal_net.cpp', 1)
    const logged = callArguments(ownCode(code, 'baremetal_net.cpp'), 'opcua_logf').flatMap((args) =>
      membersCalledOn(args, 'incoming'),
    )
    const declared = members(code, 'NinaClient')

    expect(logged.length).toBeGreaterThan(0)
    expect(logged.filter((name) => !declared.includes(name))).toEqual([])
  })

  it('compiles the log unit out with OPCUA_DEBUG_LOG 0', () => {
    expect(ownCode(ninaOpcua('opcua_log.cpp', 0), 'opcua_log.cpp')).not.toMatch(/\bg_log_server\b/)
  })
})

/** The body of the function `name` defined in `code`, by its plain or `bm_net::` qualified name, or `null`. */
const definedBody = (code: string, name: string): string | null =>
  functionsOf(code).find((fn) => fn.name === name || fn.name.endsWith(`::${name}`))?.body ?? null

/** The body of `bm_net::link_up()` in `baremetal_net.cpp` built for `defines` with one TCP device. */
function linkUpBody(defines: string[]): string {
  const body = definedBody(netUnit(defines), 'link_up')
  if (body === null) throw new Error(`bm_net::link_up() is not defined for ${defines.join(', ')}`)
  return body
}

const LINK_UP_WIFI: Array<[string, string[]]> = [
  ['ESP32 Wi-Fi', ['BOARD_ESP32', 'MBTCP_WIFI']],
  ['ESP8266', ['BOARD_ESP8266', 'MBTCP_WIFI']],
  ['NINA', ['BOARD_WIFININA', 'MBTCP_WIFI']],
  ['generic MBTCP_WIFI', ['MBTCP_WIFI']],
]

const LINK_UP_ALWAYS: Array<[string, string[]]> = [
  ['ENC28J60', ['MBTCP_ETHERNET', 'MBTCP_ETH_ENC28J60']],
  ['MBETH_MBED_LWIP', ['MBTCP_ETHERNET', 'MBETH_MBED_LWIP']],
  ['BOARD_LOGO8', ['BOARD_LOGO8', 'MBTCP_ETHERNET']],
]

const LINK_UP_EVERY: Array<[string, string[]]> = [
  ...LINK_UP_WIFI,
  ['W5x00', W5X00],
  ['ESP32 MBTCP_ETHERNET', ['BOARD_ESP32', 'MBTCP_ETHERNET']],
  ...LINK_UP_ALWAYS,
]

describeOnHost('baremetal_net.cpp answers bm_net::link_up() per adapter branch (MT-7)', () => {
  it.each(LINK_UP_WIFI)('%s: compares the Wi-Fi status with WL_CONNECTED', (_family, defines) => {
    expect(linkUpBody(defines)).toMatch(/\bWL_CONNECTED\b/)
  })

  it('W5x00: reads linkStatus() and counts every answer but LinkOFF as up', () => {
    const body = linkUpBody(W5X00)
    expect({ linkStatus: /\blinkStatus\s*\(/.test(body), linkOff: /\bLinkOFF\b/.test(body) }).toEqual({
      linkStatus: true,
      linkOff: true,
    })
  })

  it('ESP32 MBTCP_ETHERNET: reads linkUp() and the local address', () => {
    const body = linkUpBody(['BOARD_ESP32', 'MBTCP_ETHERNET'])
    expect({ linkUp: /\blinkUp\s*\(/.test(body), localIP: /\blocalIP\s*\(/.test(body) }).toEqual({
      linkUp: true,
      localIP: true,
    })
  })

  it.each(LINK_UP_ALWAYS)('%s: returns true', (_family, defines) => {
    expect(linkUpBody(defines).trim()).toMatch(/^return\s+true\s*;$/)
  })

  it.each(LINK_UP_EVERY)('%s: never waits', (_family, defines) => {
    const body = linkUpBody(defines)
    expect({ delay: /\bdelay\s*\(/.test(body), loop: /\b(?:while|for)\b/.test(body) }).toEqual({
      delay: false,
      loop: false,
    })
  })
})

/** A host program that runs `body` as `bool link_up()` against a fake `WiFi` set from argv: status, STA connected, STA link up, local IP. */
const linkUpHarness = (body: string): string => `#include <cstdint>
#include <cstdio>
#include <cstdlib>
enum wl_status_t { WL_IDLE_STATUS = 0, WL_CONNECTED = 3 };
struct IPAddress {
    uint32_t value;
    explicit IPAddress(uint32_t address) : value(address) {}
    bool operator!=(const IPAddress &other) const { return value != other.value; }
};
struct FakeSta {
    bool associated;
    bool interfaceUp;
    bool connected() const { return associated; }
    bool linkUp() const { return interfaceUp; }
};
struct FakeWiFi {
    wl_status_t current;
    uint32_t address;
    FakeSta STA;
    wl_status_t status() const { return current; }
    IPAddress localIP() const { return IPAddress(address); }
};
static FakeWiFi WiFi;
bool link_up()
{
${body}
}
int main(int argc, char **argv)
{
    if (argc != 5) return 2;
    WiFi.current = std::atoi(argv[1]) == 3 ? WL_CONNECTED : WL_IDLE_STATUS;
    WiFi.STA.associated = std::atoi(argv[2]) != 0;
    WiFi.STA.interfaceUp = std::atoi(argv[3]) != 0;
    WiFi.address = static_cast<uint32_t>(std::strtoul(argv[4], nullptr, 10));
    std::printf("%d\\n", link_up() ? 1 : 0);
    return 0;
}
`

/** The station state one row of the ESP32 Wi-Fi truth table sets on the fake `WiFi`. */
interface StationState {
  status: 'WL_CONNECTED' | 'WL_IDLE_STATUS'
  connected: boolean
  linkUp: boolean
  localIP: number
}

const STATION_ADDRESS = 0x1401a8c0

const ESP32_WIFI_LINK_ROWS: Array<[string, boolean, StationState]> = [
  [
    'associated, interface up and addressed',
    true,
    { status: 'WL_CONNECTED', connected: true, linkUp: true, localIP: STATION_ADDRESS },
  ],
  [
    'WL_CONNECTED kept through a disconnect (AUTH_EXPIRE)',
    false,
    { status: 'WL_CONNECTED', connected: false, linkUp: true, localIP: STATION_ADDRESS },
  ],
  [
    'WL_CONNECTED with the interface down',
    false,
    { status: 'WL_CONNECTED', connected: true, linkUp: false, localIP: STATION_ADDRESS },
  ],
  [
    'WL_CONNECTED with the address 0.0.0.0',
    false,
    { status: 'WL_CONNECTED', connected: true, linkUp: true, localIP: 0 },
  ],
  [
    'WL_IDLE_STATUS with the other three up',
    false,
    { status: 'WL_IDLE_STATUS', connected: true, linkUp: true, localIP: STATION_ADDRESS },
  ],
]

describeOnHost(
  'bm_net::link_up() on ESP32 Wi-Fi answers up only when the station is associated, its interface up and addressed (MT-10)',
  () => {
    let dir = ''
    let binary = ''

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'mb-master-link-up-'))
      binary = join(dir, 'link-up')
      const source = join(dir, 'link_up.cpp')
      writeFileSync(source, linkUpHarness(linkUpBody(['BOARD_ESP32', 'MBTCP_WIFI'])))
      const run = spawnSync('g++', ['-std=gnu++11', '-Wall', '-o', binary, source], {
        encoding: 'utf-8',
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      })
      if (run.status !== 0) {
        throw new Error(`link_up() did not build on the host:\n${run.stderr ?? ''}${run.error?.message ?? ''}`)
      }
    }, 120_000)

    afterAll(() => {
      if (dir !== '') rmSync(dir, { recursive: true, force: true })
    })

    it.each(ESP32_WIFI_LINK_ROWS)('%s: answers %s', (_row, expected, state) => {
      const run = spawnSync(
        binary,
        [
          state.status === 'WL_CONNECTED' ? '3' : '0',
          state.connected ? '1' : '0',
          state.linkUp ? '1' : '0',
          String(state.localIP),
        ],
        { encoding: 'utf-8' },
      )
      if (run.status !== 0) throw new Error(`the link_up() harness failed:\n${run.stderr ?? ''}`)
      expect(run.stdout.trim() === '1').toBe(expected)
    })
  },
)

/** The adapter families whose `link_up()` body is pinned, with the body each must keep, or `null` when only the absence of `STA` is pinned. */
const LINK_UP_UNCHANGED: Array<[string, string[], string | null]> = [
  ...LINK_UP_WIFI.filter(([family]) => family !== 'ESP32 Wi-Fi').map(
    ([family, defines]): [string, string[], string | null] => [
      family,
      defines,
      'return WiFi.status() == WL_CONNECTED;',
    ],
  ),
  ['ESP32 MBTCP_ETHERNET', ['BOARD_ESP32', 'MBTCP_ETHERNET'], null],
]

describeOnHost('bm_net::link_up() stays as it was on every adapter but ESP32 Wi-Fi (MT-10)', () => {
  it.each(LINK_UP_UNCHANGED)('%s: names no STA and keeps its body', (_family, defines, expected) => {
    const body = linkUpBody(defines)
    expect({
      sta: /\bSTA\b/.test(body),
      body: expected === null ? null : body.replace(/\s+/g, ' ').trim(),
    }).toEqual({ sta: false, body: expected })
  })
})

/** `modbus_tcp.cpp` preprocessed for `defines` with `masterConfig` (the skeleton stub by default), its own lines only. */
const tcpUnit = (defines: string[], masterConfig: string = STUB_CONFIG()): string =>
  ownCode(
    preprocess({ file: join(BAREMETAL_DIR, 'modbus_tcp.cpp') }, { defines, masterConfig }, false),
    'modbus_tcp.cpp',
  )

const ESP32_WIFI_NET = ['BOARD_ESP32', 'MBTCP_WIFI', 'OPLC_NET_ENABLED']
const ESP8266_WIFI_NET = ['BOARD_ESP8266', 'MBTCP_WIFI', 'OPLC_NET_ENABLED']

describeOnHost('modbus_tcp.cpp turns modem sleep off on ESP32 Wi-Fi with the TCP master only (MT-6, C5)', () => {
  it('with a TCP master, calls setSleep(false) in mbconfig_ethernet_iface() after WiFi.begin() and before the join wait', () => {
    const body = definedBody(tcpUnit(ESP32_WIFI_NET, TCP_CONFIG()), 'mbconfig_ethernet_iface')
    if (body === null) throw new Error('mbconfig_ethernet_iface() is not defined for an ESP32 Wi-Fi build')
    const begin = body.search(/\bbegin\s*\(/)
    const sleepOff = body.search(/\bsetSleep\s*\(\s*false\s*\)/)
    const joinWait = body.search(/\bwhile\b/)
    expect({ begin: begin >= 0, afterBegin: sleepOff > begin, beforeJoinWait: sleepOff < joinWait }).toEqual({
      begin: true,
      afterBegin: true,
      beforeJoinWait: true,
    })
  })

  it.each([
    ['ESP8266', ESP8266_WIFI_NET],
    ['NINA', ['BOARD_WIFININA', 'MBTCP_WIFI', 'OPLC_NET_ENABLED']],
    ['generic MBTCP_WIFI', ['MBTCP_WIFI', 'OPLC_NET_ENABLED']],
  ])('%s: calls no setSleep()', (_family, defines) => {
    expect(tcpUnit(defines)).not.toMatch(/\bsetSleep\s*\(/)
  })

  it.each([
    ['the skeleton stub (no remote device)', STUB_CONFIG],
    ['an RTU-only master', RTU_CONFIG],
  ])('ESP32 Wi-Fi with %s: calls no setSleep()', (_build, masterConfig) => {
    expect(tcpUnit(ESP32_WIFI_NET, masterConfig()).match(/\bsetSleep\s*\(/g) ?? []).toEqual([])
  })
})

/** Baremetal.ino preprocessed for `defines` with the debugger on and the skeleton stub. */
const sketchFor = (defines: string[]): string =>
  preprocess(SKETCH, { defines: ['DEBUGGER_ENABLED', ...defines], masterConfig: STUB_CONFIG() }, false)

/** The network builds of modbus_tcp.cpp and Baremetal.ino, each with no Wi-Fi supervision. */
const NETWORK_BUILDS: Array<[string, string[]]> = [
  ['ESP32 Wi-Fi', ESP32_WIFI_NET],
  ['ESP8266 Wi-Fi', ESP8266_WIFI_NET],
  ['ESP32 MBTCP_ETHERNET', ['BOARD_ESP32', 'MBTCP_ETHERNET', 'OPLC_NET_ENABLED']],
  ['NINA Wi-Fi', ['BOARD_WIFININA', 'MBTCP_WIFI', 'OPLC_NET_ENABLED']],
  ['ESP32 Wi-Fi without OPLC_NET_ENABLED', ['BOARD_ESP32', 'MBTCP_WIFI']],
]

describeOnHost('modbus_tcp.cpp and loop() carry no Wi-Fi supervision (CR14-1, CR14-2)', () => {
  it.each(NETWORK_BUILDS)(
    '%s: modbus_tcp.cpp defines no mbconfig_wifi_supervise() and calls no reconnect(), onEvent() or onStationMode*()',
    (_family, defines) => {
      const code = tcpUnit(defines)
      expect({
        supervise: definedBody(code, 'mbconfig_wifi_supervise') !== null,
        calls: [...code.matchAll(/\b(reconnect|onEvent|onStationMode\w*)\s*\(/g)].map((match) => match[1]),
      }).toEqual({ supervise: false, calls: [] })
    },
  )

  it.each(NETWORK_BUILDS)('%s: loop() names no mbconfig_wifi_supervise', (_family, defines) => {
    expect((functionBody(sketchFor(defines), 'loop') ?? '').match(/\bmbconfig_wifi_supervise\b/g) ?? []).toEqual([])
  })
})

/** `Arduino.h` for the send harness: `Print` with the core's `availableForWrite()` that returns 0, and `Stream`. */
const SEND_ARDUINO_STAND_IN = String.raw`#ifndef STAND_IN_ARDUINO_H
#define STAND_IN_ARDUINO_H
#include <stddef.h>
#include <stdint.h>
unsigned long millis();
class HardwareSerial
{
};
class IPAddress
{
public:
    IPAddress(uint8_t a, uint8_t b, uint8_t c, uint8_t d)
        : value(((uint32_t)a << 24) | ((uint32_t)b << 16) | ((uint32_t)c << 8) | d)
    {
    }
    explicit IPAddress(uint32_t address) : value(address) {}
    bool operator!=(const IPAddress &other) const { return value != other.value; }
    uint32_t value;
};
class Print
{
public:
    virtual ~Print() {}
    virtual size_t write(uint8_t) = 0;
    virtual size_t write(const uint8_t *buffer, size_t size) = 0;
    virtual int availableForWrite() { return 0; }
};
class Stream : public Print
{
public:
    virtual int available() = 0;
    virtual int read() = 0;
    virtual int peek() = 0;
    void setTimeout(unsigned long) {}
};
#endif
`

/** `Client.h` for the send harness: Arduino's abstract `Client`, with no `availableForWrite()` of its own. */
const SEND_CLIENT_STAND_IN = String.raw`#ifndef STAND_IN_CLIENT_H
#define STAND_IN_CLIENT_H
#include <Arduino.h>
class Client : public Stream
{
public:
    virtual int connect(IPAddress ip, uint16_t port) = 0;
    virtual int connect(const char *host, uint16_t port) = 0;
    virtual size_t write(uint8_t) = 0;
    virtual size_t write(const uint8_t *buf, size_t size) = 0;
    virtual int available() = 0;
    virtual int read() = 0;
    virtual int read(uint8_t *buf, size_t size) = 0;
    virtual int peek() = 0;
    virtual void flush() = 0;
    virtual void stop() = 0;
    virtual uint8_t connected() = 0;
    virtual operator bool() = 0;
};
#endif
`

/** `WiFi.h` for the send harness: a `WiFiClient` counting `write()` calls; its own `availableForWrite()` only with `STAND_IN_METERED`, else `Print`'s, as on WiFiS3. */
const SEND_WIFI_STAND_IN = String.raw`#ifndef STAND_IN_WIFI_H
#define STAND_IN_WIFI_H
#include <Client.h>
enum wl_status_t { WL_IDLE_STATUS = 0, WL_CONNECTED = 3 };
struct StandInWiFi
{
    wl_status_t status() { return WL_CONNECTED; }
};
extern StandInWiFi WiFi;
struct StandInCalls
{
    int writes;
    size_t write_returns;
    int room;
};
extern StandInCalls g_calls;
class WiFiClient : public Client
{
public:
    int connect(IPAddress, uint16_t) override { return 1; }
    int connect(const char *, uint16_t) override { return 1; }
    size_t write(uint8_t) override
    {
        g_calls.writes++;
        return g_calls.write_returns > 0 ? 1 : 0;
    }
    size_t write(const uint8_t *, size_t) override
    {
        g_calls.writes++;
        return g_calls.write_returns;
    }
#ifdef STAND_IN_METERED
    int availableForWrite() override { return g_calls.room; }
#endif
    int available() override { return 0; }
    int read() override { return -1; }
    int read(uint8_t *, size_t) override { return 0; }
    int peek() override { return -1; }
    void flush() override {}
    void stop() override {}
    uint8_t connected() override { return 1; }
    operator bool() override { return true; }
};
class WiFiServer
{
public:
    explicit WiFiServer(uint16_t) {}
};
#endif
`

/** Connects one `bm_net::Connection`, sends a 12-byte request with `write()` returning argv[1] (room argv[2]), and prints the result. */
const SEND_DRIVER = String.raw`#include <stdio.h>
#include <stdlib.h>
#include "baremetal_net.h"
StandInWiFi WiFi;
StandInCalls g_calls = {0, 0, 0};
unsigned long millis()
{
    return 0;
}
int main(int argc, char **argv)
{
    if (argc != 3)
        return 2;
    const uint8_t ip[4] = {192, 168, 1, 50};
    uint8_t request[12] = {0};
    bm_net::Connection conn;
    if (!conn.start(ip, 502, 500))
        return 3;
    g_calls.write_returns = (size_t)strtoul(argv[1], NULL, 10);
    g_calls.room = atoi(argv[2]);
    const bm_net::SendResult result = conn.send(request, sizeof(request));
    const bool connected = conn.poll() == bm_net::BM_CONN_CONNECTED;
    printf("{\"result\":%d,\"writes\":%d,\"connected\":%s}\n", (int)result, g_calls.writes, connected ? "true" : "false");
    return 0;
}
`

/** What one send of the harness reports. */
interface SendOutcome {
  result: 'BM_SEND_OK' | 'BM_SEND_NO_ROOM' | 'BM_SEND_LOST'
  writes: number
  connected: boolean
}

const SEND_RESULTS: Array<SendOutcome['result']> = ['BM_SEND_OK', 'BM_SEND_NO_ROOM', 'BM_SEND_LOST']

/** The Uno R4 WiFi branch of the seam: BOARD_PORTENTA with MBTCP_WIFI on a core that is neither ESP32 nor mbed. */
const UNO_R4_WIFI = ['BOARD_PORTENTA', 'MBTCP_WIFI']

describeOnHost('bm_net::Connection::send() on a library client with or without a send-room query (C2, M5)', () => {
  let dir = ''
  const binaries = { unmetered: '', metered: '' }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'mb-master-send-'))
    const own = join(dir, 'build')
    const standIns = join(dir, 'stand-ins')
    mkdirSync(own)
    mkdirSync(standIns)
    writeFileSync(join(own, 'defines.h'), `${UNO_R4_WIFI.map((name) => `#define ${name}`).join('\n')}\n`)
    writeFileSync(join(own, 'modbus_master_config.h'), TCP_CONFIG())
    writeFileSync(join(standIns, 'Arduino.h'), SEND_ARDUINO_STAND_IN)
    writeFileSync(join(standIns, 'Client.h'), SEND_CLIENT_STAND_IN)
    writeFileSync(join(standIns, 'WiFi.h'), SEND_WIFI_STAND_IN)
    writeFileSync(join(own, 'driver.cpp'), SEND_DRIVER)
    for (const kind of ['unmetered', 'metered'] as const) {
      const binary = join(dir, `send-${kind}`)
      const run = spawnSync(
        'g++',
        [
          '-std=gnu++11',
          '-Wall',
          ...(kind === 'metered' ? ['-DSTAND_IN_METERED'] : []),
          '-iquote',
          own,
          '-iquote',
          BAREMETAL_DIR,
          '-iquote',
          ARDUINO_DIR,
          '-I',
          standIns,
          '-o',
          binary,
          join(own, 'driver.cpp'),
          join(BAREMETAL_DIR, 'baremetal_net.cpp'),
        ],
        { encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' } },
      )
      if (run.status !== 0) {
        throw new Error(`baremetal_net.cpp did not build on the host:\n${run.stderr ?? ''}${run.error?.message ?? ''}`)
      }
      binaries[kind] = binary
    }
  }, 120_000)

  afterAll(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
  })

  const send = (kind: 'unmetered' | 'metered', writeReturns: number, room: number): SendOutcome => {
    const run = spawnSync(binaries[kind], [String(writeReturns), String(room)], { encoding: 'utf-8' })
    if (run.status !== 0) throw new Error(`the send harness failed (${run.status}):\n${run.stderr ?? ''}`)
    const raw: { result: number; writes: number; connected: boolean } = JSON.parse(run.stdout)
    return { result: SEND_RESULTS[raw.result], writes: raw.writes, connected: raw.connected }
  }

  it('writes once and judges by the count on a client without its own availableForWrite(); waits for room on a metered one', () => {
    expect({
      unmeteredWhole: send('unmetered', 12, 0),
      unmeteredNone: send('unmetered', 0, 0),
      unmeteredPartial: send('unmetered', 5, 0),
      meteredNoRoom: send('metered', 12, 0),
    }).toEqual({
      unmeteredWhole: { result: 'BM_SEND_OK', writes: 1, connected: true },
      unmeteredNone: { result: 'BM_SEND_NO_ROOM', writes: 1, connected: true },
      unmeteredPartial: { result: 'BM_SEND_LOST', writes: 1, connected: false },
      meteredNoRoom: { result: 'BM_SEND_NO_ROOM', writes: 0, connected: true },
    })
  })
})

/** Evaluates the adapter macros of `baremetal_net.h` with `#if`, one probe macro per value. */
const ADAPTER_PROBE = `#include "baremetal_net.h"
#if BM_NET_CONNECT == BM_NET_CONNECT_LWIP
#define PROBE_CONNECT_LWIP 1
#elif BM_NET_CONNECT == BM_NET_CONNECT_MBED
#define PROBE_CONNECT_MBED 1
#elif BM_NET_CONNECT == BM_NET_CONNECT_CLIENT
#define PROBE_CONNECT_CLIENT 1
#endif
#if BM_NET_CLOSE_WAITS == 0
#define PROBE_CLOSE_WAITS_0 1
#elif BM_NET_CLOSE_WAITS == 1
#define PROBE_CLOSE_WAITS_1 1
#endif
`

interface NetAdapter {
  connect: 'LWIP' | 'MBED' | 'CLIENT' | null
  closeWaits: 0 | 1 | null
  headers: { wifiNina: boolean; wifi: boolean }
}

/** The connection kind, the close rule and the Wi-Fi header `baremetal_net.h` selects for `build`. */
function netAdapter(build: Build): NetAdapter {
  const dump = preprocess({ source: ADAPTER_PROBE }, build, true)
  const connect = (['LWIP', 'MBED', 'CLIENT'] as const).find((kind) => defines(dump, `PROBE_CONNECT_${kind}`))
  const closeWaits = ([0, 1] as const).find((value) => defines(dump, `PROBE_CLOSE_WAITS_${value}`))
  return { connect: connect ?? null, closeWaits: closeWaits ?? null, headers: wifiHeaders(dump) }
}

/** The Industrial Shields ESP32 PLC on Wi-Fi: no BOARD_* identity, so it reaches the generic MBTCP_WIFI branch. */
const ISPLC_WIFI = ['ISPLC_ESP32_PLC_14_4_20MA', 'MBTCP_WIFI']

/** `bm_net::Connection::send()` in `baremetal_net.cpp` built for `defines` with one TCP device. */
function connectionSendBody(defines: string[]): string {
  const send = functionsOf(netUnit(defines)).find((fn) => fn.name === 'Connection::send')
  if (send === undefined) throw new Error(`bm_net::Connection::send() is not defined for ${defines.join(', ')}`)
  return send.body
}

/** Whether each `lwip_send()` call in `body` passes `MSG_DONTWAIT`, in call order. */
const lwipSendsDontWait = (body: string): boolean[] =>
  [...body.matchAll(/\blwip_send\s*\(([^;]*)\)\s*;/g)].map((call) => /\bMSG_DONTWAIT\b/.test(call[1]))

describeOnHost('Generic MBTCP_WIFI on the esp32 core: the non-blocking lwIP connection (F19-1, M5)', () => {
  it('selects BM_NET_CONNECT_LWIP without the close wait on the esp32 core, the library client with it elsewhere', () => {
    expect({
      esp32Core: netAdapter({ defines: [...ISPLC_WIFI, 'ARDUINO_ARCH_ESP32'], masterConfig: TCP_CONFIG() }),
      otherCore: netAdapter({ defines: ISPLC_WIFI, masterConfig: TCP_CONFIG() }),
    }).toEqual({
      esp32Core: { connect: 'LWIP', closeWaits: 0, headers: { wifiNina: false, wifi: true } },
      otherCore: { connect: 'CLIENT', closeWaits: 1, headers: { wifiNina: false, wifi: true } },
    })
  })

  it('sends with one lwip_send() and MSG_DONTWAIT in bm_net::Connection::send(), never a client write()', () => {
    const body = connectionSendBody([...ISPLC_WIFI, 'ARDUINO_ARCH_ESP32'])
    expect({
      lwipSend: lwipSendsDontWait(body),
      clientWrites: body.match(/(?:\.|->)\s*write\s*\(/g) ?? [],
    }).toEqual({ lwipSend: [true], clientWrites: [] })
  })
})
