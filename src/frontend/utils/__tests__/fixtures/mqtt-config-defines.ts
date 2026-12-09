/** The numeric `#define MQTT_*` values of a generated `mqtt_config.h`, by name; a repeated name throws. */
export function readMqttDefines(header: string): Record<string, number> {
  const defines: Record<string, number> = {}
  for (const match of header.matchAll(/^\s*#\s*define\s+(MQTT_\w+)\s+\(?\s*(\d+)[uUlL]*\s*\)?\s*$/gm)) {
    const [, name, value] = match
    if (name in defines) throw new Error(`mqtt_config.h defines ${name} twice`)
    defines[name] = Number(value)
  }
  return defines
}
