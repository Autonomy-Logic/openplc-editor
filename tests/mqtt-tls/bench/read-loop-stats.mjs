#!/usr/bin/env node
/**
 * Reads the loop test readout (function code 0x51, `MB_FC_LOOP_GET_STATS`) of a bare-metal firmware built with
 * `openplc-cli compile --loop-test-readout`, over Modbus TCP as the editor's debugger reaches a networked board, and
 * prints its five counters and the TC79 verdict.
 *
 *   node tests/mqtt-tls/bench/read-loop-stats.mjs <board-ipv4> [--port <n>] [--unit <id>] [--reset] [--json]
 *
 * The port defaults to 502 and the unit id to 1 (the debugger's slave id). `--reset` starts the counts over after the
 * read. Request PDU `[0x51][flags]`, bit 0 = reset; response PDU `[0x51][status][n][n x u32 big-endian]`. Exit 0 when
 * the readout meets TC79 (no overrun, longest interval under 11,000 µs, at least 100 handshakes completed, at most one
 * in progress at once), 1 when it does not, 2 when the board did not answer the readout.
 */
import { Socket } from 'node:net'

const FC_LOOP_GET_STATS = 0x51
const STATUS_SUCCESS = 0x7e
const RESET_FLAG = 0x01
const TIMEOUT_MS = 5000
const MBAP_BYTES = 7
const FIGURES = ['longestIntervalUs', 'scanOverruns', 'handshakesCompleted', 'maxHandshakesInProgress', 'scans']
const TC79 = { longestIntervalUnderUs: 11000, overruns: 0, minHandshakes: 100, maxInProgress: 1 }

function parseArgs(argv) {
  const opts = { host: null, port: 502, unit: 1, reset: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') opts.port = Number(argv[++i])
    else if (argv[i] === '--unit') opts.unit = Number(argv[++i])
    else if (argv[i] === '--reset') opts.reset = true
    else if (argv[i] === '--json') opts.json = true
    else if (opts.host === null && !argv[i].startsWith('--')) opts.host = argv[i]
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  if (opts.host === null) throw new Error('the board address is missing')
  return opts
}

/** Sends one MBAP request carrying `pdu` to `opts.unit` and resolves the response PDU. */
function request(opts, pdu) {
  return new Promise((resolve, reject) => {
    const socket = new Socket()
    let received = Buffer.alloc(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`no answer from ${opts.host}:${opts.port} within ${TIMEOUT_MS} ms`))
    }, TIMEOUT_MS)
    const finish = (error, value) => {
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    socket.on('error', (error) => finish(error))
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk])
      if (received.length < MBAP_BYTES) return
      const length = received.readUInt16BE(4)
      if (received.length >= 6 + length) finish(null, received.subarray(MBAP_BYTES, 6 + length))
    })
    socket.connect(opts.port, opts.host, () => {
      const header = Buffer.alloc(MBAP_BYTES)
      header.writeUInt16BE(1, 0)
      header.writeUInt16BE(0, 2)
      header.writeUInt16BE(pdu.length + 1, 4)
      header.writeUInt8(opts.unit, 6)
      socket.write(Buffer.concat([header, pdu]))
    })
  })
}

/** The counters of a readout response PDU, or an error naming what is wrong with it. */
function parseReadout(pdu) {
  if (pdu.length >= 2 && pdu[0] === (FC_LOOP_GET_STATS | 0x80))
    throw new Error(`the board refused the readout with exception ${pdu[1]}: is it built with --loop-test-readout?`)
  if (pdu.length < 3 || pdu[0] !== FC_LOOP_GET_STATS) throw new Error(`unexpected response ${pdu.toString('hex')}`)
  if (pdu[1] !== STATUS_SUCCESS) throw new Error(`the readout answered status 0x${pdu[1].toString(16)}`)
  const n = pdu[2]
  if (n < FIGURES.length || pdu.length < 3 + n * 4)
    throw new Error(`the readout holds ${n} counters in ${pdu.length} bytes, not ${FIGURES.length}`)
  return Object.fromEntries(FIGURES.map((name, i) => [name, pdu.readUInt32BE(3 + i * 4)]))
}

/** The TC79 checks the counters fail, empty when they pass. */
function tc79Failures(c) {
  const failures = []
  if (c.scanOverruns !== TC79.overruns) failures.push(`${c.scanOverruns} scan overruns, not ${TC79.overruns}`)
  if (c.longestIntervalUs >= TC79.longestIntervalUnderUs)
    failures.push(`longest interval ${c.longestIntervalUs} µs, not under ${TC79.longestIntervalUnderUs}`)
  if (c.handshakesCompleted < TC79.minHandshakes)
    failures.push(`${c.handshakesCompleted} handshakes completed, not at least ${TC79.minHandshakes}`)
  if (c.maxHandshakesInProgress > TC79.maxInProgress)
    failures.push(`${c.maxHandshakesInProgress} handshakes in progress at once, not at most ${TC79.maxInProgress}`)
  return failures
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  let counters
  try {
    counters = parseReadout(await request(opts, Buffer.from([FC_LOOP_GET_STATS, opts.reset ? RESET_FLAG : 0])))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
    return
  }
  const failures = tc79Failures(counters)
  if (opts.json) console.log(JSON.stringify({ ...counters, tc79: failures.length === 0, failures }, null, 2))
  else {
    for (const name of FIGURES) console.log(`${name}: ${counters[name]}`)
    console.log(failures.length === 0 ? 'TC79: pass' : `TC79: fail (${failures.join('; ')})`)
  }
  process.exitCode = failures.length === 0 ? 0 : 1
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 2
})
