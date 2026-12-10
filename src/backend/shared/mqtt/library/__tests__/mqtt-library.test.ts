/** @jest-environment node */
import { PLC_PROVIDED_HEADERS } from '@root/middleware/shared/utils/hmi/widget-libraries'
import { plcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'
import { libraryPouRequirements, plcUnusablePous } from '@root/middleware/shared/utils/library/pou-requirements'
import { MQTT_API_VERSION } from '@root/middleware/shared/utils/mqtt/api-version'
import { resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'

import hals from '../../../firmware/hals.json'
import { bundledIecLibraries } from '../../../library/__tests__/fixtures/bundled-libraries'
import { mqttLibraryArchive } from '..'

/** A manifest variable as the C3 table states it: type, and the length of a STRING. */
interface DeclaredVar {
  name: string
  type: string
  maxLength?: number | string
  initialValue?: string
}

/** A function block entry of the archive manifest, as far as these tests read it. */
interface BlockEntry {
  name: string
  inputs: DeclaredVar[]
  outputs: DeclaredVar[]
  inouts: DeclaredVar[]
  documentation?: string
}

interface MqttArchive {
  manifest: {
    name: string
    headerVersions?: Record<string, string>
    functionBlocks: BlockEntry[]
    types?: unknown[]
  }
}

const BLOCKS = ['MQTT_CLIENT', 'MQTT_PUBLISH', 'MQTT_SUBSCRIBE', 'MQTT_UNSUBSCRIBE']

/** A length set unlike the delivered 254 / 1024 / 2048, so every length must come from the set. */
const LENGTHS = { stringLength: 100, payloadLength: 300, privateKeyLength: 500 }

const archiveOf = (lengths: typeof LENGTHS): MqttArchive => mqttLibraryArchive(lengths) as MqttArchive

const block = (archive: MqttArchive, name: string): BlockEntry => {
  const found = archive.manifest.functionBlocks.find((fb) => fb.name === name)
  if (!found) throw new Error(`${name} is not in the MQTT archive`)
  return found
}

/** Variables by name, with the type and the STRING length only. */
const byName = (vars: DeclaredVar[]): Record<string, { type: string; maxLength?: number }> =>
  Object.fromEntries(
    vars.map((v) => [
      v.name,
      v.maxLength === undefined ? { type: v.type } : { type: v.type, maxLength: Number(v.maxLength) },
    ]),
  )

const BOOL = { type: 'BOOL' }
const DINT = { type: 'DINT' }
const S = { type: 'STRING', maxLength: LENGTHS.stringLength }
const P = { type: 'STRING', maxLength: LENGTHS.payloadLength }
const K = { type: 'STRING', maxLength: LENGTHS.privateKeyLength }
const HANDLE = { type: 'MQTT_CONNECTION' }

/** The C3 interface for the length set `LENGTHS`: inputs, outputs and in-outs of each block. */
const C3: Record<string, { inputs: object; outputs: object; inouts: object }> = {
  MQTT_CLIENT: {
    inputs: {
      ENABLE: BOOL,
      BROKER: S,
      PORT: { type: 'UINT' },
      CLIENT_ID: S,
      USERNAME: S,
      PASSWORD: S,
      TLS: BOOL,
      CA_CERT: S,
      CLIENT_CERT: S,
      CLIENT_KEY: K,
      KEEP_ALIVE: { type: 'TIME' },
      CONNECT_TIMEOUT: { type: 'TIME' },
      WILL_TOPIC: S,
      WILL_PAYLOAD: P,
      WILL_QOS: { type: 'USINT' },
      WILL_RETAIN: BOOL,
    },
    outputs: { CONNECTED: BOOL, BUSY: BOOL, ERROR: BOOL, ERROR_ID: DINT, CONNECTION: HANDLE },
    inouts: {},
  },
  MQTT_PUBLISH: {
    inputs: { CLIENT: HANDLE, EXECUTE: BOOL, TOPIC: S, PAYLOAD: P, QOS: { type: 'USINT' }, RETAIN_FLAG: BOOL },
    outputs: { DONE: BOOL, BUSY: BOOL, ERROR: BOOL, ERROR_ID: DINT },
    inouts: {},
  },
  MQTT_SUBSCRIBE: {
    inputs: { CLIENT: HANDLE, EXECUTE: BOOL, TOPIC_FILTER: S, QOS: { type: 'USINT' } },
    outputs: {
      SUBSCRIBED: BOOL,
      RECEIVED: BOOL,
      TOPIC: S,
      PAYLOAD: P,
      LOST_COUNT: { type: 'UDINT' },
      ERROR: BOOL,
      ERROR_ID: DINT,
    },
    inouts: {},
  },
  MQTT_UNSUBSCRIBE: {
    inputs: { CLIENT: HANDLE, EXECUTE: BOOL, TOPIC_FILTER: S },
    outputs: { DONE: BOOL, BUSY: BOOL, ERROR: BOOL, ERROR_ID: DINT },
    inouts: {},
  },
}

/** The C3 defaults, by block and input; written values compared without case. */
const C3_DEFAULTS: Record<string, Record<string, string>> = {
  MQTT_CLIENT: {
    PORT: '0',
    TLS: 'TRUE',
    KEEP_ALIVE: 'T#30S',
    CONNECT_TIMEOUT: 'T#10S',
    WILL_QOS: '0',
    WILL_RETAIN: 'FALSE',
  },
  MQTT_PUBLISH: { QOS: '0', RETAIN_FLAG: 'FALSE' },
  MQTT_SUBSCRIBE: { QOS: '0' },
}

/** The C9 codes each block's help names, from the phase contract; every block also reports 17 and 18. */
const C9_CODES: Record<string, number[]> = {
  MQTT_CLIENT: [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 16, 19, 20, 21],
  MQTT_PUBLISH: [10, 11, 15, 21],
  MQTT_SUBSCRIBE: [10, 11, 12, 13, 14, 21],
  MQTT_UNSUBSCRIBE: [10, 21],
}

describe('the embedded MQTT library', () => {
  it('declares the C3 interface of its four blocks and the MQTT_CONNECTION handle, every STRING sized from the length set', () => {
    const archive = archiveOf(LENGTHS)

    expect(archive.manifest.name).toBe('MQTT')
    expect(archive.manifest.headerVersions).toEqual({ 'openplc_mqtt.h': String(MQTT_API_VERSION) })
    expect(archive.manifest.types).toContainEqual({
      name: 'MQTT_CONNECTION',
      kind: 'struct',
      fields: [{ name: 'SLOT', type: 'USINT' }],
    })
    for (const name of BLOCKS) {
      const fb = block(archive, name)
      expect({ name, inputs: byName(fb.inputs), outputs: byName(fb.outputs), inouts: byName(fb.inouts) }).toEqual({
        name,
        ...C3[name],
      })
      const defaults = Object.fromEntries(
        fb.inputs
          .filter((v) => v.name in (C3_DEFAULTS[name] ?? {}))
          .map((v) => [v.name, (v.initialValue ?? '').toUpperCase()]),
      )
      expect({ name, defaults }).toEqual({ name, defaults: C3_DEFAULTS[name] ?? {} })
    }
  })

  it('compiles a length set once, and another length set into its own archive', () => {
    const first = archiveOf(LENGTHS)
    const again = archiveOf({ ...LENGTHS })
    const other = archiveOf({ ...LENGTHS, payloadLength: 400 })

    expect(again).toBe(first)
    expect(other).not.toBe(first)
    expect(byName(block(other, 'MQTT_PUBLISH').inputs).PAYLOAD).toEqual({ type: 'STRING', maxLength: 400 })
  })

  it("documents each block's interface, CLIENT wiring, error codes, TLS default, STRING cut, credentials and the simulator", () => {
    const archive = archiveOf(LENGTHS)

    for (const name of BLOCKS) {
      const fb = block(archive, name)
      const doc = fb.documentation ?? ''
      const missing = [
        ...[...fb.inputs, ...fb.outputs, ...fb.inouts].map((v) => v.name).filter((v) => !doc.includes(v)),
        ...[...C9_CODES[name], 17, 18]
          .filter((code) => !new RegExp(`\\b${code}\\b`).test(doc))
          .map((code) => `code ${code}`),
        ...[
          ['the error output', /ERROR_ID/],
          ['the TLS default', /TLS[^.]*TRUE/],
          ['the STRING cut', /STRING[\s\S]*\b(cut|truncat)/i],
          ['the credentials warning', /password[\s\S]*\bAI\b|\bAI\b[\s\S]*password/i],
          ['the simulator note', /not available in the simulator/],
          ['the Runtime v4 hint', /Runtime v4/],
          ...(name === 'MQTT_CLIENT' ? [] : [['the CLIENT wiring', /CLIENT := client1\.CONNECTION/]]),
        ]
          .filter(([, pattern]) => !(pattern as RegExp).test(doc))
          .map(([label]) => label as string),
      ]
      expect({ name, missing }).toEqual({ name, missing: [] })
    }
  })

  it('offers its blocks to a target providing openplc_mqtt.h, and hides them from a board without MQTT', () => {
    const libraries = [mqttLibraryArchive(LENGTHS), ...bundledIecLibraries()]
    const requirements = libraryPouRequirements(libraries)
    const names = requirements.map((library) => library.name)
    const uno = resolveTargetCapabilities({
      compiler: 'arduino-cli',
      vpp: true,
      capabilities: { pinMapping: true },
    })
    const runtimeV4 = resolveTargetCapabilities(
      hals['OpenPLC Runtime v4'] as Parameters<typeof resolveTargetCapabilities>[0],
    )
    const hidden = (headers: ReturnType<typeof plcProvidedHeaders>): string[] =>
      [...(plcUnusablePous(requirements, names, headers).get('MQTT')?.keys() ?? [])].sort()

    expect(plcProvidedHeaders(runtimeV4)).toEqual([
      ...PLC_PROVIDED_HEADERS,
      { name: 'openplc_mqtt.h', version: String(MQTT_API_VERSION) },
    ])
    expect(plcProvidedHeaders(uno)).toEqual([...PLC_PROVIDED_HEADERS])
    expect(hidden(plcProvidedHeaders(uno))).toEqual(BLOCKS)
    expect(hidden(plcProvidedHeaders(runtimeV4))).toEqual([])
  })
})
