/**
 * The ESP32 TLS build through the shared compile pipeline, for a signed ESP32-WROOM test package declaring an OPC-UA
 * server and Wi-Fi, built with the network on, which the editor's TLS rule gives 1 TLS connection, with the MQTT library
 * STruC++ bundles: one build reads the clock once, so
 * project_certs.h and opcua_config.h carry the same build time (C11), and the loop test readout is built in only when
 * asked (TD21).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'

jest.mock('electron', () => ({ app: { getPath: jest.fn(() => '/mock/path') } }))
jest.mock('../../../editor/services/logger-service', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

import { PLANT_CA_2026 } from '../../../../frontend/utils/__tests__/fixtures/project-certificates'
import { PROJECT_CERTS_HEADER_FILE } from '../../../../frontend/utils/certificates/generate-project-certs-header'
import {
  buildForTestPackage,
  type TestPackageBuild,
} from '../../../editor/package-trust/__tests__/fixtures/test-package-build'
import { mqttDemo } from '../../library/__tests__/fixtures/mqtt-demo'
import type { PLCServer } from '../../types/PLC/open-plc'

/** An enabled OPC-UA server with no node, complete per the project schema. */
const OPCUA_SERVER: PLCServer = {
  name: 'OPCUA1',
  protocol: 'opcua',
  opcuaServerConfig: {
    server: {
      enabled: true,
      name: 'OpenPLC OPC UA Server',
      applicationUri: 'urn:openplc:opcua:server',
      productUri: 'urn:openplc:runtime',
      bindAddress: '0.0.0.0',
      port: 4840,
      endpointPath: '/openplc/opcua',
    },
    securityProfiles: [
      {
        id: 'default-insecure',
        name: 'insecure',
        enabled: true,
        securityPolicy: 'None',
        securityMode: 'None',
        authMethods: ['Anonymous'],
        anonymousRole: 'viewer',
      },
    ],
    security: {
      serverCertificateStrategy: 'auto_self_signed',
      serverCertificateCustom: null,
      serverPrivateKeyCustom: null,
      trustedClientCertificates: [],
    },
    users: [],
    cycleTimeMs: 100,
    addressSpace: { namespaceUri: 'urn:openplc:opcua:namespace', nodes: [] },
  },
}

/** The content of the firmware file at `path`, or null. */
function fileAt(build: TestPackageBuild, path: string): string | null {
  return build.files?.[path] ?? null
}

/** The value of `#define <name> <digits>` in `text`, or null. */
function defineValue(text: string | null, name: string): number | null {
  const match = new RegExp(`^#define ${name} (\\d+)u?\\b`, 'm').exec(text ?? '')
  return match ? Number(match[1]) : null
}

/** Whether any generated file defines `name`. */
function defined(build: TestPackageBuild, name: string): boolean {
  return Object.values(build.files ?? {}).some((text) => new RegExp(`^\\s*#define ${name}\\b`, 'm').test(text))
}

describe('ESP32 TLS build through the compile pipeline', () => {
  let userData = ''

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'esp32-tls-'))
    jest.mocked(app.getPath).mockReturnValue(userData)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(userData, { recursive: true, force: true })
  })

  /** "mqtt-demo" over TLS with CA "plant-ca", built for the class M package board with OPC-UA over Wi-Fi. */
  const build = (loopTestReadout?: boolean): Promise<TestPackageBuild> =>
    buildForTestPackage({
      userData,
      packageId: 'com.test.esp32-wroom-tls',
      board: 'ESP32-WROOM',
      capabilities: { opcuaServer: true },
      networkInterfaces: ['Wi-Fi'],
      vppModbusState: { network: { enabled: true } },
      programSt: mqttDemo('10.0.0.5', 8883, { caCert: 'plant-ca' }),
      servers: [OPCUA_SERVER],
      certificates: [{ name: 'plant-ca', pem: PLANT_CA_2026 }],
      ...(loopTestReadout === undefined ? {} : { loopTestReadout }),
    })

  it('reads the build time once: project_certs.h and opcua_config.h carry the same epoch', async () => {
    let clock = Date.UTC(2026, 11, 7, 12)
    jest.spyOn(Date, 'now').mockImplementation(() => (clock += 61_000))

    const result = await build()
    const certs = fileAt(result, `src/${PROJECT_CERTS_HEADER_FILE}`)
    const opcua = fileAt(result, 'src/opcua_config.h')

    expect({
      errors: result.events.filter((event) => event.level === 'error').map((event) => event.message),
      floor: defineValue(certs, 'PROJECT_CERTS_TIME_FLOOR'),
    }).toEqual({ errors: [], floor: defineValue(opcua, 'OPCUA_BUILD_EPOCH') })
    expect(defineValue(certs, 'PROJECT_CERTS_TIME_FLOOR')).not.toBeNull()
  }, 120_000)

  it('builds the loop test readout in only when asked', async () => {
    const asked = await build(true)
    const plain = await build()

    expect({ asked: defined(asked, 'LOOP_TEST_READOUT'), plain: defined(plain, 'LOOP_TEST_READOUT') }).toEqual({
      asked: true,
      plain: false,
    })
  }, 240_000)
})
