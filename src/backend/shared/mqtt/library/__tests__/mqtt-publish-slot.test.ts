/**
 * @jest-environment node
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { plcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'

import { bundledIecLibraries } from '../../../library/__tests__/fixtures/bundled-libraries'
import { runProgramBuildPipeline } from '../../../library/program-build-pipeline'
import { FIRMWARE_SOURCES } from '../../../simulator/__tests__/fixtures/firmware-skeleton'
import { mqttLibraryArchive, type MqttLibraryLengths } from '..'

/** The STruC++ runtime headers the generated C++ includes. */
const STRUCPP_RUNTIME = join(process.cwd(), 'node_modules', 'strucpp', 'src', 'runtime', 'include')

/** The class S length set of bare-metal boards. */
const CLASS_S: MqttLibraryLengths = { stringLength: 254, payloadLength: 257, privateKeyLength: 64 }

/**
 * A C1 stand-in recording the slot of each publish_start and job_poll call: client_poll hands out slot 3 while enabled
 * and releases it to 0 when disabled, and a started job stays busy.
 */
const RECORDING_C1 = `#include <cstdio>
#include "generated.hpp"

static int publish_slots[8];
static int publish_count = 0;
static int poll_slots[8];
static int poll_count = 0;

extern "C" {
openplc_mqtt_err openplc_mqtt_client_poll(uint8_t *slot, const openplc_mqtt_client_config *, bool enable,
                                          openplc_mqtt_client_status *status) {
  if (enable) {
    if (*slot == 0) *slot = 3;
    status->connected = true;
  } else {
    *slot = 0;
  }
  return OPENPLC_MQTT_ERR_OK;
}
openplc_mqtt_err openplc_mqtt_publish_start(uint8_t slot, const char *, size_t, const uint8_t *, size_t, uint8_t, bool,
                                            uint16_t *job) {
  if (publish_count < 8) publish_slots[publish_count++] = slot;
  *job = 7;
  return OPENPLC_MQTT_ERR_OK;
}
openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t, const char *, size_t, uint8_t, uint8_t *) {
  return OPENPLC_MQTT_ERR_OK;
}
openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t, const char *, size_t, uint16_t *) {
  return OPENPLC_MQTT_ERR_OK;
}
openplc_mqtt_err openplc_mqtt_job_poll(uint8_t slot, uint16_t, openplc_mqtt_job_status *status) {
  if (poll_count < 8) poll_slots[poll_count++] = slot;
  status->busy = true;
  return OPENPLC_MQTT_ERR_OK;
}
openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t, uint8_t, openplc_mqtt_subscription_status *) {
  return OPENPLC_MQTT_ERR_OK;
}
int openplc_mqtt_receive_pop(uint8_t, uint8_t, char *, size_t, size_t *, uint8_t *, size_t, size_t *) { return 0; }
}

static void print_slots(const char *name, const int *slots, int count) {
  printf("\\"%s\\":[", name);
  for (int i = 0; i < count; i++) printf("%s%d", i ? "," : "", slots[i]);
  printf("]");
}
`

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' } })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout
}

/**
 * Builds `program` against the MQTT library for `lengths` with the real STruC++, links it with host g++ to the
 * recording C1 stand-in and `main`, runs it in `dir` and returns what it prints, parsed as JSON.
 */
function runOnHost(dir: string, program: string, lengths: MqttLibraryLengths, main: string): unknown {
  const built = runProgramBuildPipeline({
    source: program,
    md5: '0',
    pous: [],
    libraries: [...bundledIecLibraries(), mqttLibraryArchive(lengths)],
    missingLibraries: [],
    hasCBlocks: false,
    providedHeaders: plcProvidedHeaders({ mqttClient: true }),
  })
  expect(built.errors.map((error) => error.formatted)).toEqual([])

  for (const file of built.files) writeFileSync(join(dir, file.name), file.content)
  writeFileSync(join(dir, 'harness.cpp'), `${RECORDING_C1}\n${main}`)
  const units = built.files
    .map((file) => file.name)
    .filter((name) => name.endsWith('.cpp') && name !== 'generated_debug.cpp')
  run(
    'g++',
    [
      '-std=gnu++17',
      '-w',
      `-I${STRUCPP_RUNTIME}`,
      `-I${join(FIRMWARE_SOURCES, 'Baremetal')}`,
      '-I.',
      ...units,
      'harness.cpp',
      '-o',
      'harness',
    ],
    dir,
  )
  return JSON.parse(run(join(dir, 'harness'), [], dir))
}

describe('the MQTT connection handle', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mqtt-connection-handle-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("starts a publish on the slot MQTT_CLIENT's CONNECTION carries, and keeps polling it there after CONNECTION drops to 0", () => {
    const program =
      'PROGRAM main\n' +
      '  VAR\n    client1 : MQTT_CLIENT;\n    pub : MQTT_PUBLISH;\n    connect : BOOL;\n    go : BOOL;\n' +
      '    handle : USINT;\n  END_VAR\n' +
      "  client1(ENABLE := connect, BROKER := '10.0.0.5', TLS := FALSE);\n" +
      '  handle := client1.CONNECTION.SLOT;\n' +
      "  pub(CLIENT := client1.CONNECTION, EXECUTE := go, TOPIC := 'plant/tick', PAYLOAD := 'x');\n" +
      'END_PROGRAM\n'
    const main = `int main() {
  strucpp::Program_MAIN program;
  int handles[2];
  program.CONNECT = true;
  program.GO = true;
  program.run();
  handles[0] = program.HANDLE.get();
  program.CONNECT = false;
  program.run();
  handles[1] = program.HANDLE.get();
  printf("{");
  print_slots("connection", handles, 2);
  printf(",");
  print_slots("publishStart", publish_slots, publish_count);
  printf(",");
  print_slots("jobPoll", poll_slots, poll_count);
  printf("}\\n");
  return 0;
}
`

    expect(runOnHost(dir, program, CLASS_S, main)).toEqual({
      connection: [3, 0],
      publishStart: [3],
      jobPoll: [3],
    })
  })

  it('makes an MQTT_SUBSCRIBE instance smaller than an MQTT_CLIENT at the class S lengths', () => {
    const program =
      'PROGRAM main\n' +
      '  VAR\n    client1 : MQTT_CLIENT;\n    subscriber : MQTT_SUBSCRIBE;\n  END_VAR\n' +
      'END_PROGRAM\n'
    const main = `int main() {
  strucpp::Program_MAIN program;
  printf("{\\"subscribe\\":%zu,\\"client\\":%zu}\\n", sizeof program.SUBSCRIBER, sizeof program.CLIENT1);
  return 0;
}
`

    const sizes = runOnHost(dir, program, CLASS_S, main) as { subscribe: number; client: number }

    expect(sizes.subscribe).toBeLessThan(sizes.client)
  })
})
