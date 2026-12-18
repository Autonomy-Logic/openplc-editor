import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { bundledBuildLibraries } from '../../../../../backend/shared/library/__tests__/fixtures/bundled-libraries'
import { plcBuildLibraries } from '../../../../../backend/shared/mqtt/library'
import { RUNTIME_V4_CAPABILITIES } from '../../target-capabilities'
import { MQTT_API_VERSION } from '../api-version'
import { MQTT_ERROR_CODES, type MqttErrorCodeRow } from '../error-codes'

/** A C9 row whose C enumerator is `name` behind the `OPENPLC_MQTT_ERR_` prefix. */
const row = (value: number, name: string, message: string): MqttErrorCodeRow => ({
  value,
  cName: `OPENPLC_MQTT_ERR_${name}`,
  message,
})

/** The C9 table as the contract fixes it: values appended only, never renumbered. */
const C9: MqttErrorCodeRow[] = [
  row(0, 'OK', 'no error'),
  row(1, 'NAME_RESOLUTION', 'name resolution failed'),
  row(2, 'BROKER_UNREACHABLE', 'broker unreachable'),
  row(3, 'AUTH_REFUSED', 'authentication refused'),
  row(4, 'CERT_INVALID', 'certificate invalid'),
  row(5, 'CERT_NAME_UNKNOWN', 'certificate name unknown'),
  row(6, 'CLIENT_KEY_MISMATCH', 'client key mismatch'),
  row(7, 'CLIENT_CERT_REQUIRES_TLS', 'client certificate requires TLS'),
  row(8, 'TLS_HANDSHAKE_FAILED', 'TLS handshake failed'),
  row(9, 'HOST_NAME_NOT_SUPPORTED', 'host name not supported'),
  row(10, 'NOT_CONNECTED', 'not connected'),
  row(11, 'TOO_LONG', 'too long'),
  row(12, 'QUEUE_OVERFLOW', 'queue overflow'),
  row(13, 'LIMIT_REACHED', 'connection, subscription or jobs-in-flight limit reached'),
  row(14, 'SUBSCRIPTION_REFUSED', 'subscription refused'),
  row(15, 'ACK_TIMEOUT', 'acknowledgement timeout'),
  row(16, 'PROTOCOL_VIOLATION', 'protocol violation'),
  row(17, 'NOT_SUPPORTED_ON_TARGET', 'not supported on this target'),
  row(18, 'NOT_AVAILABLE_IN_SIMULATOR', 'not available in the simulator'),
  row(19, 'CONNECTION_LOST', 'connection lost'),
  row(20, 'CONNECT_REFUSED', 'connection refused by the broker (CONNACK 1, 2 or 3)'),
  row(
    21,
    'INVALID_INPUT',
    'invalid input (empty broker or topic, QoS above 1, wildcard in a publish topic, malformed filter)',
  ),
]

/** The canonical MQTT client header: `resources/sources` in the editor, `src/assets/firmware` in the web. */
function mqttHeaderPath(): string {
  const candidates = ['resources/sources/Baremetal/openplc_mqtt.h', 'src/assets/firmware/Baremetal/openplc_mqtt.h'].map(
    (p) => join(process.cwd(), p),
  )
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error(`openplc_mqtt.h not found in ${candidates.join(' or ')}`)
  return found
}

/** The MQTT client header without comments or line continuations. */
function mqttHeader(): string {
  return readFileSync(mqttHeaderPath(), 'utf8')
    .replace(/\\\r?\n/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, '')
}

/** The enumerators of `openplc_mqtt_err` with their values, implicit values counted as C counts them. */
function errorEnum(header: string): Array<{ value: number; cName: string }> {
  const block = [...header.matchAll(/\benum\s*(\w*)\s*\{([^}]*)\}\s*(\w*)\s*;/g)].find(
    (match) => match[1] === 'openplc_mqtt_err' || match[3] === 'openplc_mqtt_err',
  )
  if (!block) throw new Error('enum openplc_mqtt_err not found in openplc_mqtt.h')
  let next = 0
  return block[2]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const match = /^(\w+)\s*(?:=\s*((?:0[xX][0-9a-fA-F]+)|\d+))?$/.exec(entry)
      if (!match) throw new Error(`unreadable enumerator in openplc_mqtt_err: ${entry}`)
      const value = match[2] === undefined ? next : Number(match[2])
      next = value + 1
      return { value, cName: match[1] }
    })
}

/** Every value given to `OPENPLC_MQTT_API_VERSION` by a `#define` in the header. */
function apiVersionDefines(header: string): number[] {
  return [...header.matchAll(/^[ \t]*#[ \t]*define[ \t]+OPENPLC_MQTT_API_VERSION[ \t]+(\d+)[uU]?[ \t]*$/gm)].map(
    (match) => Number(match[1]),
  )
}

describe('MQTT contract: C9 error codes and the C1 API version', () => {
  it('keeps one error list in the TS module and the C header, with the same API version', () => {
    const header = mqttHeader()

    expect(MQTT_ERROR_CODES).toEqual(C9)
    expect(errorEnum(header)).toEqual(C9.map(({ value, cName }) => ({ value, cName })))
    expect(apiVersionDefines(header)).toEqual([1])
    expect(MQTT_API_VERSION).toBe(1)
  })
})

/** The C9 codes each block reports besides 17 and 18, which every block reports (the per-block C9 table). */
const BLOCK_CODES: Record<string, number[]> = {
  MQTT_CLIENT: [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 16, 19, 20, 21],
  MQTT_PUBLISH: [10, 11, 13, 15, 19, 21],
  MQTT_SUBSCRIBE: [10, 11, 12, 13, 14, 15, 19, 21],
  MQTT_UNSUBSCRIBE: [10, 11, 13, 15, 19, 21],
}

/** A library archive as far as this test reads it: its header versions and its blocks' help. */
interface LibraryArchive {
  manifest: { headerVersions?: unknown; functionBlocks: Array<{ name: string; documentation?: string }> }
}

const isLibraryArchive = (value: unknown): value is LibraryArchive =>
  typeof value === 'object' &&
  value !== null &&
  'manifest' in value &&
  typeof value.manifest === 'object' &&
  value.manifest !== null &&
  'functionBlocks' in value.manifest &&
  Array.isArray(value.manifest.functionBlocks)

/** `<value> <NAME>` of each C9 code a block's help lists as `- <value> <NAME>: ...`, by value. */
const listedCodes = (documentation: string): string[] =>
  [...documentation.matchAll(/^- (\d+) ([A-Z_]+):/gm)]
    .map(([, value, name]) => ({ value: Number(value), name }))
    .sort((a, b) => a.value - b.value)
    .map(({ value, name }) => `${value} ${name}`)

/** `<value> <NAME>` of each code in `values` and of 17 and 18, by value, named as C9 names them. */
const expectedCodes = (values: number[]): string[] =>
  [...values, 17, 18]
    .sort((a, b) => a - b)
    .map((value) => `${value} ${C9.find((code) => code.value === value)?.cName.replace('OPENPLC_MQTT_ERR_', '')}`)

describe('MQTT contract: the MQTT library STruC++ bundles', () => {
  it("requires openplc_mqtt.h at MQTT_API_VERSION, lists each block's C9 codes and ships the canonical header", () => {
    const { mqtt } = plcBuildLibraries(bundledBuildLibraries(), RUNTIME_V4_CAPABILITIES)
    if (!isLibraryArchive(mqtt)) throw new Error('the MQTT library a build uses is not a library archive')
    const strucppHeader = join(process.cwd(), 'node_modules', 'strucpp', 'libs', 'sources', 'mqtt', 'openplc_mqtt.h')

    expect({
      headerVersions: mqtt.manifest.headerVersions,
      codes: Object.fromEntries(
        mqtt.manifest.functionBlocks.map((block) => [block.name, listedCodes(block.documentation ?? '')]),
      ),
      headerCopyIsCanonical: readFileSync(strucppHeader, 'utf8') === readFileSync(mqttHeaderPath(), 'utf8'),
    }).toEqual({
      headerVersions: { 'openplc_mqtt.h': String(MQTT_API_VERSION) },
      codes: Object.fromEntries(Object.entries(BLOCK_CODES).map(([block, values]) => [block, expectedCodes(values)])),
      headerCopyIsCanonical: true,
    })
  })
})
