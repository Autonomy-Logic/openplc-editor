# MQTT TLS bench spike (ESP32-WROOM, gate G1)

Bench tooling that measures bare-metal TLS on an ESP32-WROOM with the handshake in a FreeRTOS worker task on core 0,
beside a simulated 10 ms PLC task on the loop task. The figures it prints decide gate G1. It is test tooling only: it
lives outside `src/` and `resources/`, is not built into the editor and is not product code. The sketch sends no MQTT
packet; it only opens and closes TLS connections to the broker's TLS port.

| Path                                     | What it is                                                                                           |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `pki/generate.mjs`                       | Writes a per-run test PKI (OpenSSL CLI) into a directory given as an argument; never committed.      |
| `broker/mosquitto.conf`, `broker/run.sh` | Eclipse Mosquitto 2.0 in a container named `mqtt-tls-bench`, with plain, TLS and password listeners. |
| `bench/mqtt_tls_spike/`                  | The `esp32:esp32` 3.3.10 sketch that runs the measurements and prints the G1 figures.                |
| `bench/read-loop-stats.mjs`              | Reads the TC79 loop readout (function code 0x51) of a firmware built with `--loop-test-readout`.     |

## Prerequisites

- `arduino-cli` with the core `esp32:esp32@3.3.10` (`arduino-cli core install esp32:esp32@3.3.10`).
- Docker, for the broker.
- The OpenSSL CLI (`openssl`), which the PKI generator runs.
- The Mosquitto clients (`mosquitto_sub`), which `run.sh` uses to wait for the broker.
- Node.js, for the PKI generator. It uses only Node's own modules.
- An ESP32-WROOM board on the same network as the bench host, and the host's firewall open on 1883, 8883 and 1884.

## PKI

`node tests/mqtt-tls/pki/generate.mjs <output-dir> [broker-ipv4] [broker-host-name]` writes the PKI into
`<output-dir>`. The broker address defaults to `127.0.0.1` and the host name to `broker.plant.local`. Keys are ECDSA
P-256 unless the name says RSA; every certificate has explicit start and end dates (UTC). The bench uses
`${TMPDIR:-/tmp}/mqtt-pki`, outside the repository; a directory named `mqtt-pki/` is git-ignored anywhere in the
repository, so a PKI generated inside the worktree by mistake is never committed.

| Files                                 | Issuer          | Distinguishing property                                                             |
| ------------------------------------- | --------------- | ----------------------------------------------------------------------------------- |
| `plant-ca.crt`, `.key`                | self            | CA "Plant CA 2026", from 2026-01-01                                                 |
| `line-ca.crt`, `.key`                 | self            | CA "Line CA 2026", from 2026-01-01                                                  |
| `intermediate-ca.crt`, `.key`         | Plant CA        | CA, valid until 2026-06-30                                                          |
| `server-ok.crt`, `.key`               | Plant CA        | IP SAN = broker address, DNS SAN = host name                                        |
| `server-other-ip.crt`, `.key`         | Plant CA        | IP SAN 10.0.0.5 (10.0.0.6 when the broker is 10.0.0.5), DNS SAN `other.plant.local` |
| `server-line-ca.crt`, `.key`          | Line CA         | IP SAN = broker address                                                             |
| `server-self-signed.crt`, `.key`      | self            | Subject and issuer copied from Plant CA, its own key, IP SAN = broker address       |
| `server-cn-only.crt`, `.key`          | Plant CA        | Broker address only in the common name, no SAN                                      |
| `server-intermediate.crt`, `.key`     | intermediate CA | Signed through an intermediate valid until 2026-06-30                               |
| `server-intermediate-chain.crt`       |                 | The `server-intermediate` leaf followed by `intermediate-ca.crt`                    |
| `server-expired.crt`, `.key`          | Plant CA        | 2025-01-01 to 2026-01-01                                                            |
| `server-until-2026-05-31.crt`, `.key` | Plant CA        | Until 2026-05-31, IP SAN = broker address                                           |
| `server-until-2026-06-30.crt`, `.key` | Plant CA        | Until 2026-06-30, IP SAN = broker address                                           |
| `server-from-2026-07-01.crt`, `.key`  | Plant CA        | From 2026-07-01, IP SAN = broker address                                            |
| `client-plc01.crt`, `.key`            | Plant CA        | Client `plc01`, EC P-256, matching key                                              |
| `client-plc01-rsa.crt`, `.key`        | Plant CA        | Client `plc01`, RSA-2048, matching key                                              |
| `client-plc01-mismatch.key`           |                 | EC P-256 key matching neither client certificate                                    |

A date "until D" ends at D 23:59:59 UTC and "from D" starts at D 00:00:00 UTC. Every other certificate, the CAs
included, is valid from 2026-01-01 to 2027-12-31 23:59:59 UTC, or to one year after the run when that is later, so a
PKI generated on any day works with the real clock.

## Broker

`bash tests/mqtt-tls/broker/run.sh <pki-dir> [server-profile]` starts Eclipse Mosquitto 2.0 (`eclipse-mosquitto:2.0`)
detached, in a container named `mqtt-tls-bench` that replaces one of that name, with the PKI directory mounted
read-only and ports 1883, 8883 and 1884 published on every host interface. The server profile defaults to
`server-ok`; for `server-intermediate` the TLS listener serves `server-intermediate-chain.crt`. The script exits 0
once the plain listener answers and non-zero after 20 s without an answer, printing the broker's last log lines.
`MQTT_BENCH_PLAIN_PORT`, `MQTT_BENCH_TLS_PORT` and `MQTT_BENCH_PASSWORD_PORT` publish the three listeners on other
host ports; the defaults are the ports below, which the bench board uses.

| Port | Listener                                                                    |
| ---- | --------------------------------------------------------------------------- |
| 1883 | Plain MQTT, anonymous allowed                                               |
| 8883 | TLS 1.2 minimum, anonymous allowed, the chosen server profile's certificate |
| 1884 | Plain MQTT with a password: user `plc01`, password `Mq-pass-184`            |

`docker logs mqtt-tls-bench` shows the connection log (every log type); `docker rm -f mqtt-tls-bench` stops the
broker.

## Sketch

`bench/mqtt_tls_spike/mqtt_tls_spike.ino` always includes `bench_secrets.h`, which is git-ignored. Copy
`bench_secrets.example.h` to `bench_secrets.h` when that file does not exist yet, then fill it in:

- `BENCH_WIFI_SSID`, `BENCH_WIFI_PASSWORD`: the bench Wi-Fi network. The sketch never prints the password.
- `BENCH_BROKER_IP`: the bench host's IPv4 address on that network, the address the PKI was generated for.
- `BENCH_BUILD_TIME_UTC`: the build time in UTC, `YYYY-MM-DDTHH:MM:SSZ` (`date -u +%Y-%m-%dT%H:%M:%SZ`). The verify
  callback refuses a chain certificate whose notAfter is before it.
- `BENCH_CA_PEM`: the run's `plant-ca.crt`, the only CA the sketch trusts. Print the block to paste with
  `{ printf '#define BENCH_CA_PEM \\\n'; sed 's/.*/    "&\\n" \\/' "$PKI/plant-ca.crt"; printf '    ""\n'; }`. A new
  PKI has a new CA, so paste it again after each `generate.mjs` run.

The sketch compiles with the placeholders, and stops at start, naming the setting, until they are filled in.

What it does:

- Joins Wi-Fi (power save off), prints the mbedTLS version, `MBEDTLS_HAVE_TIME_DATE`, `MBEDTLS_PLATFORM_MEMORY`,
  `MBEDTLS_THREADING_C`, `CONFIG_FREERTOS_HZ`, the loop task's core and the priorities of the lwIP task (`tiT`), the
  Wi-Fi task (`wifi`) and the TLS worker. It stops when the worker's priority (2) is not below both.
- Reserves a 32 KB heap block (the OPC-UA arena default), then creates the TLS worker with `xTaskCreatePinnedToCore`
  on core 0 (8192-byte stack, priority 2). The worker owns every mbedTLS object, including its own CTR-DRBG seeded
  from the hardware RNG; a draw from another task is refused and counted.
- The loop hands jobs to the worker and takes results back only through single-producer single-consumer slots. The
  worker runs `mbedtls_ssl_handshake` to completion over a raw non-blocking lwIP socket with its own BIO, one
  handshake at a time, TLS 1.2 minimum, offering X25519 ahead of P-256. Every handshake and BIO call checks the
  current task handle and counts a call made on the loop task.
- The loop task runs a simulated 10 ms PLC task (a 1000 µs busy scan) the whole time and records, with `micros()`,
  the longest interval between consecutive task starts (overall and while a handshake is in flight) and the scan
  overruns (starts more than one period late).
- First, a probe handshake with stock mbedTLS name matching: `mbedtls_ssl_set_hostname` with the broker's IPv4
  literal and no SEC08 callback (only the validity-period flags are dropped, since the board's clock is not set).
  It prints `accepted` or `refused` for the certificate the broker serves.
- Then two TLS connections with the SEC08 prototype verify callback: trust only the compiled-in CA, require an IP SAN
  equal to the broker address (never the common name), refuse a chain certificate whose notAfter is before
  `BENCH_BUILD_TIME_UTC`, never check notBefore. Every 5 s the next connection in turn is dropped and re-enabled (or
  re-enabled when it is down), so one reconnects while the other stays up. The run ends after 100 reconnections and
  at least 100 completed handshakes, or after 200 connection attempts. It records the free heap at reconnections 10
  and 100 and `ESP.getMinFreeHeap()`.
- When the SEC08 callback refuses the served certificate before any handshake completed, the run stops there and
  prints the refusal with its verify flags.
- At the end it prints one `G1 | <figure> | <value>` line per figure of the table below, with the worker and
  loop-task stack high-water marks, the flash use against the running partition and whether the task watchdog fired
  (the IDLE1 watchdog is turned off when the core watches it, so a trigger is core 0's idle task).

mbedTLS verify flags in the output: `0x01` expired (here: notAfter before the build time), `0x04` name mismatch (here:
no matching IP SAN), `0x08` not trusted.

## Commands

Run from the repository root (the worktree), in one shell, so `PKI` and `SKETCH` stay set. Groups C and D need
Docker, arduino-cli and the `esp32:esp32@3.3.10` core.

```bash
PKI="${TMPDIR:-/tmp}/mqtt-pki"
SKETCH=tests/mqtt-tls/bench/mqtt_tls_spike

# A. Scope and secrets
git diff --name-only origin/development...HEAD
git check-ignore -v "$SKETCH/bench_secrets.h"
git check-ignore -v mqtt-pki/plant-ca.key tests/mqtt-tls/mqtt-pki/plant-ca.key
grep -nF '${TMPDIR:-/tmp}/mqtt-pki' tests/mqtt-tls/README.md
grep -nF 'bench_secrets.example.h' tests/mqtt-tls/README.md
test -f "$SKETCH/bench_secrets.h" || cp "$SKETCH/bench_secrets.example.h" "$SKETCH/bench_secrets.h"
git status --porcelain -- tests/mqtt-tls .gitignore

# B. PKI
node tests/mqtt-tls/pki/generate.mjs "$PKI" 127.0.0.1 broker.plant.local
for c in "$PKI"/*.crt; do
  echo "== $c"
  openssl x509 -noout -subject -issuer -dates -ext subjectAltName -in "$c"
  openssl x509 -noout -text -in "$c" | grep -E 'Public Key Algorithm|Public-Key|ASN1 OID|NIST CURVE'
done
crtpub() { openssl x509 -noout -pubkey -in "$1"; }
keypub() { openssl pkey -pubout -in "$1"; }
cmp <(crtpub "$PKI/client-plc01.crt") <(keypub "$PKI/client-plc01.key") && echo "EC pair matches"
cmp <(crtpub "$PKI/client-plc01-rsa.crt") <(keypub "$PKI/client-plc01-rsa.key") && echo "RSA pair matches"
cmp -s <(crtpub "$PKI/client-plc01.crt") <(keypub "$PKI/client-plc01-mismatch.key") || echo "mismatching key differs"
for k in client-plc01.key client-plc01-rsa.key client-plc01-mismatch.key; do
  echo "== $k"; keypub "$PKI/$k" | openssl pkey -pubin -noout -text | grep -E 'Public-Key|ASN1 OID|NIST CURVE'
done
openssl verify -no_check_time -CAfile "$PKI/plant-ca.crt" -untrusted "$PKI/server-intermediate-chain.crt" "$PKI/server-intermediate.crt"
openssl x509 -noout -enddate -in "$PKI/intermediate-ca.crt"

# C. Broker
bash tests/mqtt-tls/broker/run.sh "$PKI" server-ok
openssl s_client -connect 127.0.0.1:8883 -CAfile "$PKI/plant-ca.crt" -verify_return_error -verify_ip 127.0.0.1 -brief </dev/null
openssl s_client -connect 127.0.0.1:8883 -CAfile "$PKI/plant-ca.crt" -tls1_1 -cipher 'DEFAULT:@SECLEVEL=0' -brief </dev/null
mosquitto_sub -h 127.0.0.1 -p 1883 -t '$SYS/broker/version' -C 1 -W 5
mosquitto_sub -h 127.0.0.1 -p 1884 -u plc01 -P Mq-pass-184 -t '$SYS/broker/version' -C 1 -W 5
mosquitto_sub -h 127.0.0.1 -p 1884 -u plc01 -P wrong-pass -t '$SYS/broker/version' -C 1 -W 5
docker logs mqtt-tls-bench 2>&1 | grep -E 'New connection from|New client connected|not authori[sz]ed'
docker rm -f mqtt-tls-bench

# D. Sketch compile from a clean checkout
test -f "$SKETCH/bench_secrets.h" || cp "$SKETCH/bench_secrets.example.h" "$SKETCH/bench_secrets.h"
arduino-cli compile --fqbn esp32:esp32:esp32 "$SKETCH"
```

Expected results:

- A: `git diff` lists only paths under `tests/mqtt-tls/` and `.gitignore`. Each `git check-ignore -v` path is
  matched, `bench_secrets.h` by its entry and both PKI paths by `mqtt-pki/`. Both `grep` calls find the README lines.
  After the copy, `git status --porcelain` lists no `bench_secrets.h`.
- B: every certificate shows its subject, issuer, dates, SAN and key algorithm: `id-ecPublicKey` with `prime256v1`
  for every profile except `client-plc01-rsa`, which is `rsaEncryption` with `Public-Key: (2048 bit)`. The script
  prints "EC pair matches", "RSA pair matches" and "mismatching key differs"; `client-plc01-mismatch.key` is P-256.
  `openssl verify` prints `server-intermediate.crt: OK` and the intermediate's `notAfter` is on Jun 30 2026
  (`-no_check_time` because the intermediate has already expired).
- C: `run.sh` exits 0. The first `s_client` exits 0 and prints `Verification: OK`. The `-tls1_1` `s_client` fails
  with a protocol version alert from the broker. `mosquitto_sub` on 1883 and on 1884 with `plc01` prints the broker
  version; with the wrong password it exits non-zero with "not authorised". `docker logs` shows the connections on
  8883, 1883 and 1884 and the refused one.
- D: the copy creates `bench_secrets.h` only when it is missing. The compile succeeds and prints the sketch's flash
  and RAM use, which go into the G1 table.

## Bench run on the board

The board reaches the broker over the network, so the run uses a PKI made for the bench host's address on the Wi-Fi
network (`BROKER_IP` below), in the same shell as the commands above.

```bash
BROKER_IP=192.168.1.50   # the bench host's IPv4 address on the board's network
PORT=/dev/ttyUSB0        # the board's serial port
node tests/mqtt-tls/pki/generate.mjs "$PKI" "$BROKER_IP" broker.plant.local
bash tests/mqtt-tls/broker/run.sh "$PKI" server-ok
test -f "$SKETCH/bench_secrets.h" || cp "$SKETCH/bench_secrets.example.h" "$SKETCH/bench_secrets.h"
date -u +%Y-%m-%dT%H:%M:%SZ
{ printf '#define BENCH_CA_PEM \\\n'; sed 's/.*/    "&\\n" \\/' "$PKI/plant-ca.crt"; printf '    ""\n'; }
# fill in bench_secrets.h: Wi-Fi, BENCH_BROKER_IP="$BROKER_IP", the build time and the CA block printed above
arduino-cli compile --fqbn esp32:esp32:esp32 "$SKETCH"
arduino-cli upload --fqbn esp32:esp32:esp32 -p "$PORT" "$SKETCH"
arduino-cli monitor -p "$PORT" -c baudrate=115200
```

1. With `server-ok`, reset the board with the monitor open and wait for the `=== G1 figures ===` block (about 9
   minutes). Copy its lines into the table below, with the RAM and flash use of the compile output.
2. For IP SAN matching, serve `server-cn-only` (`bash tests/mqtt-tls/broker/run.sh "$PKI" server-cn-only`) and reset
   the board: the `probe` line gives stock mbedTLS's verdict on a certificate with the address only in the common
   name, and the SEC08 callback must refuse it (flags `0x04`). Optionally do the same with `server-other-ip`,
   `server-line-ca`, `server-self-signed`, `server-expired` and `server-intermediate` to see the SEC08 refusals.
3. `docker logs mqtt-tls-bench` shows the board's connections; `docker rm -f mqtt-tls-bench` stops the broker.

## G1 figures (filled by the developer)

| Figure                                                                                                        | Unit              | Value |
| ------------------------------------------------------------------------------------------------------------- | ----------------- | ----- |
| Handshakes completed in the core-0 worker / failed                                                            | count             |       |
| Handshake steps seen on the loop task                                                                         | count (must be 0) |       |
| Loop's longest interval between 10 ms task starts during handshakes                                           | µs                |       |
| Scan overruns of the 10 ms task                                                                               | count             |       |
| Handshake time (median, max)                                                                                  | ms                |       |
| Minimum free heap over 100 reconnections, two TLS clients, Wi-Fi up, 32 KB reservation, worker stack included | bytes             |       |
| Free heap at reconnection 10 and at 100 (drift)                                                               | bytes             |       |
| Worker stack size, high-water mark and priority; lwIP and Wi-Fi task priorities                               | bytes, number     |       |
| Loop-task core; `CONFIG_FREERTOS_HZ`; `MBEDTLS_THREADING_C`                                                   | text              |       |
| Task watchdog triggered on core 0                                                                             | yes/no            |       |
| Sketch RAM, flash and fit in the ESP32-WROOM default partition                                                | bytes, yes/no     |       |
| IP SAN matching in stock mbedTLS (server-ok accepted, server-cn-only refused)                                 | yes/no            |       |
| mbedTLS version; `MBEDTLS_HAVE_TIME_DATE`; `MBEDTLS_PLATFORM_MEMORY`                                          | text              |       |
| Loop-task stack high-water mark                                                                               | bytes             |       |

G1 is a "go" when all three hold on ESP32-WROOM:

1. The worker-task prototype works: 100 handshakes complete in the core-0 worker, the loop task keeps running
   throughout with its longest interval recorded, and no handshake step runs on the loop task.
2. Heap rule: a minimum free heap of at least 32 KB over 100 reconnections (two TLS clients, Wi-Fi up, 32 KB
   reserved, worker stack counted), with a drift under 1 KB between reconnections 10 and 100, gives
   `maxTlsConnections` = 2; otherwise 1 (2 connections in all, at most 1 with TLS); if 1 also fails, "no-go".
3. Partition fit: the WROOM TLS sketch fits its default partition.

IP SAN matching, `MBEDTLS_HAVE_TIME_DATE`, the mbedTLS version, `MBEDTLS_THREADING_C`, `CONFIG_FREERTOS_HZ`, the loop
core, the worker stack and priority and the watchdog effect are recorded facts, not criteria.

## TC79 run on the board (product firmware)

TC79 checks the product's TLS worker on ESP32-WROOM: with one MQTT_CLIENT over TLS re-enabled every 5 s until 100
handshakes complete, the run passes with no 10 ms scan overrun, at most one handshake in progress at once, at least
100 handshakes, and a longest loop interval at most 1 ms above the baseline: the same board and program with the
client never enabled. The rule is relative because the ESP32 Wi-Fi build's scan jitter already reaches about 12.3 ms
on a 10 ms task with no MQTT client (bench of 2026-12-15). The firmware counts these only when built with
`--loop-test-readout`
(`LOOP_TEST_READOUT`), and `bench/read-loop-stats.mjs` reads them over Modbus TCP (port 502, the debugger's slave id
1). A product build has neither the counters nor function code 0x51.

1. Generate the PKI for the bench host's address and start the broker with `server-ok`, as in "Bench run on the
   board".
2. In OpenPLC Editor, make an ESP32-WROOM project with Wi-Fi on (the bench network) and Plant CA 2026 of the run's
   PKI in Device > Certificates as `plant-ca` (the content of `$PKI/plant-ca.crt`). Set the task to `T#10ms` and the
   program to:

   ```
   PROGRAM main
     VAR
       client : MQTT_CLIENT;
       cycle : TON;
       enable : BOOL := TRUE;
       state : DINT;
     END_VAR
     cycle(IN := NOT cycle.Q, PT := T#5s);
     IF cycle.Q THEN
       enable := NOT enable OR NOT client.CONNECTED;
     END_IF;
     client(ENABLE := enable, BROKER := '<BROKER_IP>', CLIENT_ID := 'tc79', CA_CERT := 'plant-ca');
     state := client.ERROR_ID;
   END_PROGRAM
   ```

   `<BROKER_IP>` is the bench host's IPv4 address. Each 5 s the client is turned off when it is connected and on
   otherwise, so it makes a new TLS handshake every 10 s.

3. Baseline: the same project and build with the client never enabled, so the MQTT code is compiled in and never
   connects. Change only the client call to
   `client(ENABLE := FALSE, BROKER := '<BROKER_IP>', CLIENT_ID := 'tc79', CA_CERT := 'plant-ca');`, upload it with
   `--loop-test-readout` as in step 4, and once the board has joined Wi-Fi start the counts over with
   `node tests/mqtt-tls/bench/read-loop-stats.mjs <board-ip> --reset`. Let it run as long as the TC79 run (about 17
   minutes), with the polling of step 6, then read it with
   `node tests/mqtt-tls/bench/read-loop-stats.mjs <board-ip> --json`:
   with no baseline there is no verdict, and its `longestIntervalUs` is the baseline. Record the JSON in the evidence,
   and put the program above back.
4. Build with the readout and upload over USB: `openplc-cli upload <project> --port <serial> --loop-test-readout`
   (`openplc-cli compile <project> --loop-test-readout` builds without uploading).
5. Once the board has joined Wi-Fi, start the counts over with
   `node tests/mqtt-tls/bench/read-loop-stats.mjs <board-ip> --reset`.
6. Leave it running until `handshakesCompleted` reaches 100 (about 17 minutes), polling the five counters with
   `read-loop-stats.mjs <board-ip>` every 15 s for the first 5 minutes, then every 60 s. `docker logs mqtt-tls-bench`
   shows each connection.
7. Read the final figures:
   `node tests/mqtt-tls/bench/read-loop-stats.mjs <board-ip> --baseline-us <baseline> --json`. The run passes, exit
   code 0 and `"tc79": true`, when `scanOverruns` is 0, `longestIntervalUs` is at most the baseline + 1,000,
   `handshakesCompleted` is at least 100 and `maxHandshakesInProgress` is at most 1. Record the JSON in the evidence.

`node tests/mqtt-tls/bench/read-loop-stats.mjs --from-json <file> --baseline-us <n>` judges a saved `--json` readout
again, for example against another baseline.

| Counter                   | What it counts since the last reset                               |
| ------------------------- | ----------------------------------------------------------------- |
| `longestIntervalUs`       | Longest interval between two scan starts, in µs                   |
| `scanOverruns`            | Scans that started more than one task period after their due time |
| `handshakesCompleted`     | TLS handshakes the worker completed                               |
| `maxHandshakesInProgress` | Most TLS handshakes in progress at the same time                  |
| `scans`                   | Scans counted                                                     |
