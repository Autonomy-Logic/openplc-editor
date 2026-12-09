import type { TargetCapabilities } from '../target-capabilities/types'

/** True when the target's MQTT client opens TLS connections, the only targets that show Device > Certificates. */
export function showsProjectCertificates(capabilities: Pick<TargetCapabilities, 'mqttClient' | 'mqtt'>): boolean {
  return capabilities.mqttClient === true && capabilities.mqtt?.tls === true
}
