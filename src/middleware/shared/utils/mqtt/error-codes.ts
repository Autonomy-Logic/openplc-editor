/** One MQTT error code: its value, the C enumerator of `openplc_mqtt_err` and the message shown to the user. */
export type MqttErrorCodeRow = { value: number; cName: string; message: string }

/** The MQTT error codes in value order, the same list as `openplc_mqtt_err` in `openplc_mqtt.h`. Appended only. */
export const MQTT_ERROR_CODES: readonly MqttErrorCodeRow[] = [
  { value: 0, cName: 'OPENPLC_MQTT_ERR_OK', message: 'no error' },
  { value: 1, cName: 'OPENPLC_MQTT_ERR_NAME_RESOLUTION', message: 'name resolution failed' },
  { value: 2, cName: 'OPENPLC_MQTT_ERR_BROKER_UNREACHABLE', message: 'broker unreachable' },
  { value: 3, cName: 'OPENPLC_MQTT_ERR_AUTH_REFUSED', message: 'authentication refused' },
  { value: 4, cName: 'OPENPLC_MQTT_ERR_CERT_INVALID', message: 'certificate invalid' },
  { value: 5, cName: 'OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN', message: 'certificate name unknown' },
  { value: 6, cName: 'OPENPLC_MQTT_ERR_CLIENT_KEY_MISMATCH', message: 'client key mismatch' },
  { value: 7, cName: 'OPENPLC_MQTT_ERR_CLIENT_CERT_REQUIRES_TLS', message: 'client certificate requires TLS' },
  { value: 8, cName: 'OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED', message: 'TLS handshake failed' },
  { value: 9, cName: 'OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED', message: 'host name not supported' },
  { value: 10, cName: 'OPENPLC_MQTT_ERR_NOT_CONNECTED', message: 'not connected' },
  { value: 11, cName: 'OPENPLC_MQTT_ERR_TOO_LONG', message: 'too long' },
  { value: 12, cName: 'OPENPLC_MQTT_ERR_QUEUE_OVERFLOW', message: 'queue overflow' },
  {
    value: 13,
    cName: 'OPENPLC_MQTT_ERR_LIMIT_REACHED',
    message: 'connection, subscription or jobs-in-flight limit reached',
  },
  { value: 14, cName: 'OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED', message: 'subscription refused' },
  { value: 15, cName: 'OPENPLC_MQTT_ERR_ACK_TIMEOUT', message: 'acknowledgement timeout' },
  { value: 16, cName: 'OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION', message: 'protocol violation' },
  { value: 17, cName: 'OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET', message: 'not supported on this target' },
  { value: 18, cName: 'OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR', message: 'not available in the simulator' },
  { value: 19, cName: 'OPENPLC_MQTT_ERR_CONNECTION_LOST', message: 'connection lost' },
  {
    value: 20,
    cName: 'OPENPLC_MQTT_ERR_CONNECT_REFUSED',
    message: 'connection refused by the broker (CONNACK 1, 2 or 3)',
  },
  {
    value: 21,
    cName: 'OPENPLC_MQTT_ERR_INVALID_INPUT',
    message: 'invalid input (empty broker or topic, QoS above 1, wildcard in a publish topic, malformed filter)',
  },
]
