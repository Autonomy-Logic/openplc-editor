/**
 * @jest-environment node
 *
 * The OpenPLC Simulator's stand-in for the MQTT client, `wasm-sim/sim_mqtt.cpp`: every C1 operation of `openplc_mqtt.h`
 * answers NOT_AVAILABLE_IN_SIMULATOR (18) while the client is enabled, and nothing reaches the network. The stub is
 * compiled with the host `g++` against the real header and driven from a small program, so the oracle is the codes
 * the generated block code reads.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FIRMWARE_SOURCES } from '../../simulator/__tests__/fixtures/firmware-skeleton'

const WASM_SIM = join(FIRMWARE_SOURCES, 'wasm-sim')
const BAREMETAL = join(FIRMWARE_SOURCES, 'Baremetal')

const HARNESS = `#include <cstdio>
#include "openplc_mqtt.h"

static void print_status(const char *name, int returned, const openplc_mqtt_client_status &s) {
  printf("\\"%s\\":{\\"returned\\":%d,\\"connected\\":%d,\\"busy\\":%d,\\"error\\":%d,\\"code\\":%d},", name, returned,
         s.connected, s.busy, s.error, (int)s.error_code);
}

int main() {
  uint8_t slot = 0;
  openplc_mqtt_client_config cfg = {};
  cfg.broker = "10.0.0.5";
  cfg.broker_len = 8;
  cfg.port = 1883;
  cfg.tls = false;
  cfg.keep_alive_ms = 30000;
  cfg.connect_timeout_ms = 10000;
  openplc_mqtt_client_status first = {};
  openplc_mqtt_client_status second = {};
  openplc_mqtt_client_status disabled = {};
  int poll1 = openplc_mqtt_client_poll(&slot, &cfg, true, &first);
  int poll2 = openplc_mqtt_client_poll(&slot, &cfg, true, &second);
  int slot_after = slot;
  uint16_t job = 0;
  uint8_t sub = 0;
  const uint8_t payload[] = {'x'};
  int publish = openplc_mqtt_publish_start(slot, "plant/tick", 10, payload, 1, 0, false, &job);
  int subscribe = openplc_mqtt_subscribe_start(slot, "plant/#", 7, 0, &sub);
  int unsubscribe = openplc_mqtt_unsubscribe_start(slot, "plant/#", 7, &job);
  openplc_mqtt_job_status job_status = {};
  openplc_mqtt_subscription_status sub_status = {};
  int job_poll = openplc_mqtt_job_poll(slot, job, &job_status);
  int sub_poll = openplc_mqtt_subscription_poll(slot, sub, &sub_status);
  char topic[16];
  uint8_t body[16];
  size_t topic_len = 0;
  size_t body_len = 0;
  int pop = openplc_mqtt_receive_pop(slot, sub, topic, sizeof topic, &topic_len, body, sizeof body, &body_len);
  int poll3 = openplc_mqtt_client_poll(&slot, &cfg, false, &disabled);
  printf("{");
  print_status("enabled", poll1, first);
  print_status("enabledAgain", poll2, second);
  print_status("disabled", poll3, disabled);
  printf("\\"slot\\":%d,\\"publish\\":%d,\\"subscribe\\":%d,\\"unsubscribe\\":%d,\\"jobPoll\\":%d,"
         "\\"subscriptionPoll\\":%d,\\"pop\\":%d}\\n",
         slot_after, publish, subscribe, unsubscribe, job_poll, sub_poll, pop);
  return 0;
}
`

/** Undefined symbols that would reach the network: BSD sockets, name resolution and WASI sockets. */
const NETWORK_SYMBOL =
  /^(socket|connect|bind|listen|accept|send|sendto|sendmsg|recv|recvfrom|recvmsg|getaddrinfo|gethostbyname\w*|sock_\w+)$/

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' } })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout
}

describe('the simulator stub of the MQTT client', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('reports not available in the simulator while enabled, nothing when disabled, and calls no network', () => {
    dir = mkdtempSync(join(tmpdir(), 'mqtt-sim-stub-'))
    writeFileSync(join(dir, 'harness.cpp'), HARNESS)
    const flags = ['-std=gnu++17', '-w', '-DARDUINO=10819', '-DARDUINO_ARCH_WASM']
    const includes = [`-I${join(WASM_SIM, 'stub')}`, `-I${join(WASM_SIM, 'core')}`, `-I${BAREMETAL}`]
    run('g++', [...flags, ...includes, '-c', join(WASM_SIM, 'sim_mqtt.cpp'), '-o', 'stub.o'], dir)
    run('g++', [...flags, ...includes, '-c', 'harness.cpp', '-o', 'harness.o'], dir)
    run('g++', ['stub.o', 'harness.o', '-o', 'harness'], dir)

    const notAvailable = { returned: 18, connected: 0, busy: 0, error: 1, code: 18 }
    expect(JSON.parse(run(join(dir, 'harness'), [], dir))).toEqual({
      enabled: notAvailable,
      enabledAgain: notAvailable,
      disabled: { returned: 0, connected: 0, busy: 0, error: 0, code: 0 },
      slot: 0,
      publish: 18,
      subscribe: 18,
      unsubscribe: 18,
      jobPoll: 18,
      subscriptionPoll: 18,
      pop: 0,
    })
    const networkCalls = run('nm', ['-u', '-C', '--format=just-symbols', 'stub.o'], dir)
      .split('\n')
      .map((line) => line.trim().replace(/@.*$/, ''))
      .filter((symbol) => NETWORK_SYMBOL.test(symbol))
    expect(networkCalls).toEqual([])
  }, 30_000)
})
