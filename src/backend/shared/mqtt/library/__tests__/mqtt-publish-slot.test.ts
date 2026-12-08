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
import { mqttLibraryArchive } from '..'

/** The STruC++ runtime headers the generated C++ includes. */
const STRUCPP_RUNTIME = join(process.cwd(), 'node_modules', 'strucpp', 'src', 'runtime', 'include')

/** A program that publishes through one MQTT_PUBLISH bound to one MQTT_CLIENT while GO is TRUE. */
const PROGRAM =
  'PROGRAM main\n' +
  '  VAR\n    client : MQTT_CLIENT;\n    pub : MQTT_PUBLISH;\n    go : BOOL;\n  END_VAR\n' +
  "  pub(CLIENT := client, EXECUTE := go, TOPIC := 'plant/tick', PAYLOAD := 'x');\n" +
  'END_PROGRAM\n'

/**
 * A C1 stand-in recording the slot of each publish_start and job_poll call, with a job that stays busy, and a driver:
 * the client's SLOT is 3 when the job starts and 0 on the next scan, as after the client is disabled.
 */
const HARNESS = `#include <cstdio>
#include "generated.hpp"

static int publish_slots[8];
static int publish_count = 0;
static int poll_slots[8];
static int poll_count = 0;

extern "C" {
openplc_mqtt_err openplc_mqtt_client_poll(uint8_t *, const openplc_mqtt_client_config *, bool,
                                          openplc_mqtt_client_status *) {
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

int main() {
  strucpp::Program_MAIN program;
  program.CLIENT.SLOT = 3;
  program.GO = true;
  program.run();
  program.CLIENT.SLOT = 0;
  program.run();
  printf("{");
  print_slots("publishStart", publish_slots, publish_count);
  printf(",");
  print_slots("jobPoll", poll_slots, poll_count);
  printf("}\\n");
  return 0;
}
`

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' } })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout
}

describe('MQTT_PUBLISH polling slot', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('polls its job on the slot the job started on, not the client slot read later', () => {
    const built = runProgramBuildPipeline({
      source: PROGRAM,
      md5: '0',
      pous: [],
      libraries: [
        ...bundledIecLibraries(),
        mqttLibraryArchive({ stringLength: 100, payloadLength: 300, privateKeyLength: 500 }),
      ],
      missingLibraries: [],
      hasCBlocks: false,
      providedHeaders: plcProvidedHeaders({ mqttClient: true }),
    })
    expect(built.errors.map((error) => error.formatted)).toEqual([])

    dir = mkdtempSync(join(tmpdir(), 'mqtt-publish-slot-'))
    for (const file of built.files) writeFileSync(join(dir, file.name), file.content)
    writeFileSync(join(dir, 'harness.cpp'), HARNESS)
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

    expect(JSON.parse(run(join(dir, 'harness'), [], dir))).toEqual({ publishStart: [3], jobPoll: [3] })
  })
})
