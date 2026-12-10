import { type BoardInfoLike, resolveTargetCapabilities } from '../resolve'

/** The string and private-key lengths of Runtime v4 and the simulator; the profile carries no payload length. */
const LENGTHS = { stringLength: 254, privateKeyLength: 2048 }

/** The string and private-key lengths of the default (class S) profile; the profile carries no payload length. */
const CLASS_S_LENGTHS = { stringLength: 254, privateKeyLength: 64 }

/** A package board on the baremetal family carrying the given capability block. */
const packageBoard = (capabilities: BoardInfoLike['capabilities']): BoardInfoLike => ({
  compiler: 'arduino-cli',
  vpp: true,
  capabilities,
})

describe('resolveTargetCapabilities — MQTT client', () => {
  it('gives a board declaring mqttClient the class S profile, key length 64 and no payload length, without TLS', () => {
    const caps = resolveTargetCapabilities(packageBoard({ mqttClient: true }))

    expect(caps.mqttClient).toBe(true)
    expect(caps.mqtt).toEqual({
      maxConnections: 1,
      maxSubscriptionsPerConnection: 2,
      queueDepth: 1,
      maxPayloadBytes: 256,
      ...CLASS_S_LENGTHS,
      tls: false,
      maxTlsConnections: 0,
    })
  })

  it('takes each value a board declares over the default, key by key', () => {
    const caps = resolveTargetCapabilities(
      packageBoard({
        mqttClient: true,
        mqtt: { maxConnections: 2, queueDepth: 4, maxPayloadBytes: 512, tls: true, maxTlsConnections: 2 },
      }),
    )

    expect(caps.mqtt).toEqual({
      maxConnections: 2,
      maxSubscriptionsPerConnection: 2,
      queueDepth: 4,
      maxPayloadBytes: 512,
      stringLength: 254,
      privateKeyLength: 64,
      tls: true,
      maxTlsConnections: 2,
    })
  })

  it.each<[string, string, boolean, number]>([
    ['Runtime v4', 'openplc-compiler', true, 16],
    ['the simulator', 'simulator', false, 0],
  ])(
    'gives %s (compiler %s) the 16 / 16 / 16 / 1024 profile, no payload length, TLS %s on %s connections',
    (_target, compiler, tls, maxTlsConnections) => {
      const caps = resolveTargetCapabilities({ compiler })

      expect(caps.mqttClient).toBe(true)
      expect(caps.mqtt).toEqual({
        maxConnections: 16,
        maxSubscriptionsPerConnection: 16,
        queueDepth: 16,
        maxPayloadBytes: 1024,
        ...LENGTHS,
        tls,
        maxTlsConnections,
      })
    },
  )

  it('gives no MQTT to a board without mqttClient true, even one declaring an mqtt block', () => {
    const plain = resolveTargetCapabilities({ compiler: 'arduino-cli' })
    const profileOnly = resolveTargetCapabilities(packageBoard({ mqtt: { maxConnections: 2 } }))

    expect(plain.mqttClient).not.toBe(true)
    expect(plain.mqtt).toBeUndefined()
    expect(profileOnly.mqttClient).not.toBe(true)
    expect(profileOnly.mqtt).toBeUndefined()
  })
})
