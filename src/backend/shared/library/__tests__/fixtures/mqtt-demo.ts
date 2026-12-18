const CONFIGURATION =
  'CONFIGURATION Config0\n' +
  '  RESOURCE Res0 ON PLC\n' +
  '    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);\n' +
  '    PROGRAM instance0 WITH task0 : main;\n' +
  '  END_RESOURCE\n' +
  'END_CONFIGURATION\n'

/** The program `main` in `pou`, followed by the configuration that runs it. */
export const withConfiguration = (pou: string): string => `${pou.trimEnd()}\n\n${CONFIGURATION}`

/** A program `main` with the given declarations and body, and the configuration that runs it. */
export const programSt = (vars: string, body: string): string =>
  withConfiguration(`PROGRAM main\n  VAR\n${vars}  END_VAR\n${body}\nEND_PROGRAM\n`)

/** How "mqtt-demo" connects over TLS: TLS left at its default and the project certificate named as the CA. */
export interface MqttDemoTls {
  caCert: string
}

/**
 * Project "mqtt-demo": the four blocks on one client of `broker` (an IPv4 literal) at `port`, the block's default port
 * when omitted, and a payload that changes every scan. Without `tls` the client sets TLS to FALSE.
 */
export const mqttDemo = (broker: string, port?: number, tls?: MqttDemoTls): string =>
  programSt(
    '    client : MQTT_CLIENT;\n    pub : MQTT_PUBLISH;\n    subscriber : MQTT_SUBSCRIBE;\n    unsubscriber : MQTT_UNSUBSCRIBE;\n' +
      '    send : BOOL;\n    listen : BOOL := TRUE;\n    stop : BOOL;\n    last : STRING(1024);\n    state : DINT;\n',
    `  send := NOT send;\n  client(ENABLE := TRUE, BROKER := '${broker}'${port === undefined ? '' : `, PORT := ${port}`}, CLIENT_ID := 'demo', ${tls === undefined ? 'TLS := FALSE' : `CA_CERT := '${tls.caCert}'`});\n` +
      "  pub(CLIENT := client.CONNECTION, EXECUTE := send, TOPIC := 'plant/tick', PAYLOAD := 'tick', QOS := 1);\n" +
      "  subscriber(CLIENT := client.CONNECTION, EXECUTE := listen, TOPIC_FILTER := 'plant/cmd/#', QOS := 1);\n" +
      '  IF subscriber.RECEIVED THEN\n    last := subscriber.PAYLOAD;\n  END_IF;\n' +
      "  unsubscriber(CLIENT := client.CONNECTION, EXECUTE := stop, TOPIC_FILTER := 'plant/cmd/#');\n  state := client.ERROR_ID;",
  )

/** Project "mqtt-demo" with its broker at 10.0.0.5. */
export const MQTT_DEMO = mqttDemo('10.0.0.5')

/** The MQTT library length constants the generated code in `files` declares (`constexpr ... MQTT_<X>_LENGTH = <n>`). */
export function generatedMqttConstants(
  files: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, number> {
  const found: Record<string, number> = {}
  for (const content of Object.values(files ?? {})) {
    if (typeof content !== 'string') continue
    for (const [, name, value] of content.matchAll(/\bconstexpr\s+[\w:]+\s+(MQTT_\w+_LENGTH)\s*=\s*(\d+)\s*;/g)) {
      found[name] = Number(value)
    }
  }
  return found
}
