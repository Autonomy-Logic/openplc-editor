/**
 * The four MQTT client function blocks: their interface, the error codes each reports and their Structured Text body,
 * whose `{external}` code calls only the operations of `openplc_mqtt.h`.
 */

/** The string lengths a target gives the MQTT blocks, from its resolved MQTT profile. */
export interface MqttLibraryLengths {
  stringLength: number
  payloadLength: number
  privateKeyLength: number
}

/** A variable's type: an IEC type, or a STRING sized by one of the lengths. */
export type MqttBlockType = { iec: string } | { stringOf: keyof MqttLibraryLengths }

/** One variable of a block's interface, with its help text. */
export interface MqttBlockVariable {
  name: string
  type: MqttBlockType
  /** Initial value, as written in Structured Text. */
  initialValue?: string
  help: string
}

/** One MQTT function block. */
export interface MqttBlock {
  name: string
  summary: string
  inputs: readonly MqttBlockVariable[]
  outputs: readonly MqttBlockVariable[]
  /** Internal state, not part of the interface. */
  locals: ReadonlyArray<{ name: string; type: string }>
  /** Error codes the block reports besides NOT_SUPPORTED_ON_TARGET and NOT_AVAILABLE_IN_SIMULATOR. */
  codes: readonly number[]
  /** The body, with each length written as a numeric literal. */
  body: (lengths: MqttLibraryLengths) => string
}

const BOOL: MqttBlockType = { iec: 'BOOL' }
const DINT: MqttBlockType = { iec: 'DINT' }
const TEXT: MqttBlockType = { stringOf: 'stringLength' }
const PAYLOAD: MqttBlockType = { stringOf: 'payloadLength' }

/** A structure type of the library, declared before the blocks that use it. */
export interface MqttLibraryStruct {
  name: string
  fields: ReadonlyArray<{ name: string; type: string }>
}

/** The connection handle MQTT_CLIENT outputs as CONNECTION and the job blocks take as CLIENT: its connection slot. */
export const MQTT_CONNECTION: MqttLibraryStruct = {
  name: 'MQTT_CONNECTION',
  fields: [{ name: 'SLOT', type: 'USINT' }],
}

const HANDLE: MqttBlockType = { iec: MQTT_CONNECTION.name }

const CLIENT_INPUT: MqttBlockVariable = {
  name: 'CLIENT',
  type: HANDLE,
  help:
    'the CONNECTION output of the MQTT_CLIENT whose connection the block uses, bound as CLIENT := client1.CONNECTION; ' +
    'left unbound, the block reports NOT_CONNECTED',
}

const ERROR_OUTPUTS: readonly MqttBlockVariable[] = [
  { name: 'ERROR', type: BOOL, help: 'TRUE when the last request failed' },
  { name: 'ERROR_ID', type: DINT, help: 'the error code of the failure, 0 when there is none' },
]

/** The outputs of a block that runs one job per rising edge of EXECUTE. */
const JOB_OUTPUTS: readonly MqttBlockVariable[] = [
  { name: 'DONE', type: BOOL, help: 'TRUE when the job ended without error' },
  { name: 'BUSY', type: BOOL, help: 'TRUE while the job runs' },
  ...ERROR_OUTPUTS,
]

/** The `openplc_mqtt_*` C expression of a STRING variable: its bytes and its length. */
const text = (name: string): string => `${name}.c_str(), ${name}.length()`
const bytes = (name: string): string => `(const uint8_t *)${name}.c_str(), ${name}.length()`
/** C statements setting the config field `field` and its `_len` from a STRING variable. */
const configText = (field: string, name: string, cast = ''): string =>
  `cfg.${field} = ${cast}${name}.c_str();\n    cfg.${field}_len = ${name}.length();`

/**
 * The body of a block that starts one job on each rising edge of EXECUTE with `start` (a C expression starting it on
 * `slot` into `job`), then polls it on that slot; DONE or ERROR stays set while EXECUTE is TRUE, at least one call.
 */
const jobBody = (start: string): string => `  IF NOT EXECUTE AND NOT BUSY THEN
    DONE := FALSE;
    ERROR := FALSE;
    ERROR_ID := 0;
  END_IF;
  IF EXECUTE AND NOT EXECUTE_PREV AND NOT BUSY THEN
    {external
      uint8_t slot = CLIENT.SLOT.get();
      uint16_t job = 0;
      openplc_mqtt_err err = ${start};
      JOB_SLOT = slot;
      JOB = job;
      DONE = false;
      BUSY = err == OPENPLC_MQTT_ERR_OK;
      ERROR = err != OPENPLC_MQTT_ERR_OK;
      ERROR_ID = (int32_t)err;
    }
  ELSIF BUSY THEN
    {external
      openplc_mqtt_job_status status = {};
      openplc_mqtt_err err = openplc_mqtt_job_poll(JOB_SLOT.get(), JOB.get(), &status);
      bool failed = err != OPENPLC_MQTT_ERR_OK || status.error;
      DONE = !failed && status.done;
      BUSY = !failed && !status.done && status.busy;
      ERROR = failed;
      ERROR_ID = (int32_t)(err != OPENPLC_MQTT_ERR_OK ? err : status.error_code);
    }
  END_IF;
  EXECUTE_PREV := EXECUTE;
`

const JOB_LOCALS = [
  { name: 'EXECUTE_PREV', type: 'BOOL' },
  { name: 'JOB_SLOT', type: 'USINT' },
  { name: 'JOB', type: 'UINT' },
]

export const MQTT_CLIENT: MqttBlock = {
  name: 'MQTT_CLIENT',
  summary:
    'MQTT_CLIENT connects to an MQTT 3.1.1 broker while ENABLE is TRUE and keeps the connection the MQTT_PUBLISH, ' +
    'MQTT_SUBSCRIBE and MQTT_UNSUBSCRIBE blocks use. The configuration is read on the rising edge of ENABLE.',
  inputs: [
    { name: 'ENABLE', type: BOOL, help: 'connects while TRUE and disconnects on its falling edge' },
    { name: 'BROKER', type: TEXT, help: 'IP address or host name of the broker' },
    {
      name: 'PORT',
      type: { iec: 'UINT' },
      initialValue: '0',
      help: 'broker port; 0 means 8883 with TLS and 1883 without',
    },
    { name: 'CLIENT_ID', type: TEXT, help: 'client identifier; empty means one generated per device and instance' },
    { name: 'USERNAME', type: TEXT, help: 'user name, empty for none' },
    { name: 'PASSWORD', type: TEXT, help: 'password, empty for none' },
    { name: 'TLS', type: BOOL, initialValue: 'TRUE', help: 'TRUE connects over TLS' },
    { name: 'CA_CERT', type: TEXT, help: 'name of the project certificate that verifies the broker' },
    { name: 'CLIENT_CERT', type: TEXT, help: 'name of the project certificate the client presents, empty for none' },
    { name: 'CLIENT_KEY', type: { stringOf: 'privateKeyLength' }, help: 'private key of the client certificate' },
    { name: 'KEEP_ALIVE', type: { iec: 'TIME' }, initialValue: 'T#30s', help: 'MQTT keep-alive interval' },
    {
      name: 'CONNECT_TIMEOUT',
      type: { iec: 'TIME' },
      initialValue: 'T#10s',
      help: 'how long a connection attempt may take',
    },
    { name: 'WILL_TOPIC', type: TEXT, help: 'topic of the last-will message, empty for none' },
    { name: 'WILL_PAYLOAD', type: PAYLOAD, help: 'payload of the last-will message' },
    { name: 'WILL_QOS', type: { iec: 'USINT' }, initialValue: '0', help: 'QoS of the last-will message, 0 or 1' },
    { name: 'WILL_RETAIN', type: BOOL, initialValue: 'FALSE', help: 'the broker retains the last-will message' },
  ],
  outputs: [
    { name: 'CONNECTED', type: BOOL, help: 'TRUE while connected to the broker' },
    { name: 'BUSY', type: BOOL, help: 'TRUE while connecting' },
    { name: 'ERROR', type: BOOL, help: 'TRUE while the last failure stands, until it connects or is disabled' },
    { name: 'ERROR_ID', type: DINT, help: 'the error code of the last failure, 0 when there is none' },
    {
      name: 'CONNECTION',
      type: HANDLE,
      help:
        'the handle MQTT_PUBLISH, MQTT_SUBSCRIBE and MQTT_UNSUBSCRIBE take as CLIENT; its SLOT is 0 while the ' +
        'block holds no connection, before the first connect and after a disable',
    },
  ],
  locals: [{ name: 'SLOT', type: 'USINT' }],
  codes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 16, 19, 20, 21],
  body: () => `  {external
    auto to_ms = [](int64_t ns) -> uint32_t {
      if (ns <= 0) return 0;
      int64_t ms = ns / 1000000;
      return ms > 0xFFFFFFFFLL ? 0xFFFFFFFFu : (uint32_t)ms;
    };
    openplc_mqtt_client_config cfg = {};
    ${configText('broker', 'BROKER')}
    uint16_t port = PORT.get();
    cfg.port = port != 0 ? port : (TLS.get() ? 8883 : 1883);
    ${configText('client_id', 'CLIENT_ID')}
    ${configText('username', 'USERNAME')}
    ${configText('password', 'PASSWORD')}
    cfg.tls = TLS.get();
    ${configText('ca_cert_name', 'CA_CERT')}
    ${configText('client_cert_name', 'CLIENT_CERT')}
    ${configText('client_key', 'CLIENT_KEY')}
    cfg.keep_alive_ms = to_ms(KEEP_ALIVE.get());
    cfg.connect_timeout_ms = to_ms(CONNECT_TIMEOUT.get());
    ${configText('will_topic', 'WILL_TOPIC')}
    ${configText('will_payload', 'WILL_PAYLOAD', '(const uint8_t *)')}
    cfg.will_qos = WILL_QOS.get();
    cfg.will_retain = WILL_RETAIN.get();
    uint8_t slot = SLOT.get();
    openplc_mqtt_client_status status = {};
    openplc_mqtt_client_poll(&slot, &cfg, ENABLE.get(), &status);
    SLOT = slot;
    CONNECTED = status.connected;
    BUSY = status.busy;
    ERROR = status.error;
    ERROR_ID = (int32_t)status.error_code;
  }
  CONNECTION.SLOT := SLOT;
`,
}

const MQTT_PUBLISH: MqttBlock = {
  name: 'MQTT_PUBLISH',
  summary: 'MQTT_PUBLISH sends one message through CLIENT on each rising edge of EXECUTE.',
  inputs: [
    CLIENT_INPUT,
    { name: 'EXECUTE', type: BOOL, help: 'publishes on its rising edge' },
    { name: 'TOPIC', type: TEXT, help: 'topic name, without wildcards' },
    { name: 'PAYLOAD', type: PAYLOAD, help: 'message body' },
    { name: 'QOS', type: { iec: 'USINT' }, initialValue: '0', help: 'QoS, 0 or 1' },
    { name: 'RETAIN_FLAG', type: BOOL, initialValue: 'FALSE', help: 'the broker retains the message' },
  ],
  outputs: JOB_OUTPUTS,
  locals: JOB_LOCALS,
  codes: [10, 11, 13, 15, 19, 21],
  body: () =>
    jobBody(
      `openplc_mqtt_publish_start(slot, ${text('TOPIC')}, ${bytes('PAYLOAD')}, QOS.get(), RETAIN_FLAG.get(), &job)`,
    ),
}

const MQTT_SUBSCRIBE: MqttBlock = {
  name: 'MQTT_SUBSCRIBE',
  summary:
    'MQTT_SUBSCRIBE subscribes through CLIENT on each rising edge of EXECUTE, then hands over one received message ' +
    'per call, with RECEIVED TRUE for that call only.',
  inputs: [
    CLIENT_INPUT,
    { name: 'EXECUTE', type: BOOL, help: 'subscribes on its rising edge' },
    { name: 'TOPIC_FILTER', type: TEXT, help: 'topic filter, wildcards + and # allowed' },
    { name: 'QOS', type: { iec: 'USINT' }, initialValue: '0', help: 'highest QoS requested, 0 or 1' },
  ],
  outputs: [
    { name: 'SUBSCRIBED', type: BOOL, help: 'TRUE while the broker holds the subscription' },
    { name: 'RECEIVED', type: BOOL, help: 'TRUE for the call that hands over a message' },
    { name: 'TOPIC', type: TEXT, help: 'topic of the message handed over' },
    { name: 'PAYLOAD', type: PAYLOAD, help: 'payload of the message handed over' },
    { name: 'LOST_COUNT', type: { iec: 'UDINT' }, help: 'messages dropped because the receive queue was full' },
    ...ERROR_OUTPUTS,
  ],
  locals: [
    { name: 'EXECUTE_PREV', type: 'BOOL' },
    { name: 'ACTIVE', type: 'BOOL' },
    { name: 'SUB_SLOT', type: 'USINT' },
    { name: 'SUB', type: 'USINT' },
  ],
  codes: [10, 11, 12, 13, 14, 15, 19, 21],
  body: (lengths) => `  RECEIVED := FALSE;
  IF EXECUTE AND NOT EXECUTE_PREV THEN
    {external
      uint8_t slot = CLIENT.SLOT.get();
      uint8_t sub = 0;
      openplc_mqtt_err err = openplc_mqtt_subscribe_start(slot, ${text('TOPIC_FILTER')}, QOS.get(), &sub);
      SUB_SLOT = slot;
      SUB = sub;
      ACTIVE = err == OPENPLC_MQTT_ERR_OK;
      SUBSCRIBED = false;
      LOST_COUNT = 0;
      ERROR = err != OPENPLC_MQTT_ERR_OK;
      ERROR_ID = (int32_t)err;
    }
  ELSIF ACTIVE THEN
    {external
      uint8_t slot = SUB_SLOT.get();
      openplc_mqtt_subscription_status status = {};
      openplc_mqtt_err err = openplc_mqtt_subscription_poll(slot, SUB.get(), &status);
      SUBSCRIBED = status.subscribed;
      LOST_COUNT = status.lost_count;
      ERROR = err != OPENPLC_MQTT_ERR_OK;
      ERROR_ID = (int32_t)err;
      if (status.subscribed) {
        char topic[${lengths.stringLength}];
        char payload[${lengths.payloadLength}];
        size_t topic_len = 0;
        size_t payload_len = 0;
        int popped = openplc_mqtt_receive_pop(slot, SUB.get(), topic, sizeof topic, &topic_len, (uint8_t *)payload,
                                              sizeof payload, &payload_len);
        if (popped == 1) {
          RECEIVED = true;
          TOPIC = IECString<${lengths.stringLength}>(topic, topic_len);
          PAYLOAD = IECString<${lengths.payloadLength}>(payload, payload_len);
        } else if (popped < 0) {
          ERROR = true;
          ERROR_ID = (int32_t)-popped;
        }
      }
    }
  END_IF;
  EXECUTE_PREV := EXECUTE;
`,
}

const MQTT_UNSUBSCRIBE: MqttBlock = {
  name: 'MQTT_UNSUBSCRIBE',
  summary: 'MQTT_UNSUBSCRIBE drops a subscription of CLIENT on each rising edge of EXECUTE.',
  inputs: [
    CLIENT_INPUT,
    { name: 'EXECUTE', type: BOOL, help: 'unsubscribes on its rising edge' },
    { name: 'TOPIC_FILTER', type: TEXT, help: 'the topic filter to drop, as it was subscribed' },
  ],
  outputs: JOB_OUTPUTS,
  locals: JOB_LOCALS,
  codes: [10, 13, 15, 19, 21],
  body: () => jobBody(`openplc_mqtt_unsubscribe_start(slot, ${text('TOPIC_FILTER')}, &job)`),
}

/** The blocks of the MQTT library, MQTT_CLIENT first since the others take its CONNECTION as CLIENT. */
export const MQTT_BLOCKS: readonly MqttBlock[] = [MQTT_CLIENT, MQTT_PUBLISH, MQTT_SUBSCRIBE, MQTT_UNSUBSCRIBE]
