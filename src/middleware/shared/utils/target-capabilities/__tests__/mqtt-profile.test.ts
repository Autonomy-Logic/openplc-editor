import { type BoardInfoLike, resolveTargetCapabilities } from '../resolve'

/** The string, payload and private-key lengths of Runtime v4 and the simulator. */
const LENGTHS = { stringLength: 254, payloadLength: 1024, privateKeyLength: 2048 }

/** The string, payload and private-key lengths of the default (class S) profile. */
const CLASS_S_LENGTHS = { stringLength: 254, payloadLength: 257, privateKeyLength: 64 }

/** A package board on the baremetal family carrying the given capability block. */
const packageBoard = (capabilities: BoardInfoLike['capabilities']): BoardInfoLike => ({
  compiler: 'arduino-cli',
  vpp: true,
  capabilities,
})

describe('resolveTargetCapabilities — MQTT client', () => {
  it('gives a board declaring mqttClient the class S profile, payload length 257 and key length 64, without TLS', () => {
    const caps = resolveTargetCapabilities(packageBoard({ mqttClient: true }))

    expect(caps.mqttClient).toBe(true)
    expect(caps.mqtt).toEqual({
      maxConnections: 1,
      maxSubscriptionsPerConnection: 2,
      queueDepth: 1,
      maxPayloadBytes: 256,
      ...CLASS_S_LENGTHS,
      tls: false,
    })
  })

  it('takes each value a board declares over the default, key by key', () => {
    const caps = resolveTargetCapabilities(
      packageBoard({ mqttClient: true, mqtt: { maxConnections: 2, queueDepth: 4, payloadLength: 512 } }),
    )

    expect(caps.mqtt).toEqual({
      maxConnections: 2,
      maxSubscriptionsPerConnection: 2,
      queueDepth: 4,
      maxPayloadBytes: 256,
      stringLength: 254,
      payloadLength: 512,
      privateKeyLength: 64,
      tls: false,
    })
  })

  it.each<[string, string, boolean]>([
    ['Runtime v4', 'openplc-compiler', true],
    ['the simulator', 'simulator', false],
  ])('gives %s (compiler %s) the 16 / 16 / 16 / 1024 profile, with TLS %s', (_target, compiler, tls) => {
    const caps = resolveTargetCapabilities({ compiler })

    expect(caps.mqttClient).toBe(true)
    expect(caps.mqtt).toEqual({
      maxConnections: 16,
      maxSubscriptionsPerConnection: 16,
      queueDepth: 16,
      maxPayloadBytes: 1024,
      ...LENGTHS,
      tls,
    })
  })

  it('gives no MQTT to a board without mqttClient true, even one declaring an mqtt block', () => {
    const plain = resolveTargetCapabilities({ compiler: 'arduino-cli' })
    const profileOnly = resolveTargetCapabilities(packageBoard({ mqtt: { maxConnections: 2 } }))

    expect(plain.mqttClient).not.toBe(true)
    expect(plain.mqtt).toBeUndefined()
    expect(profileOnly.mqttClient).not.toBe(true)
    expect(profileOnly.mqtt).toBeUndefined()
  })
})
