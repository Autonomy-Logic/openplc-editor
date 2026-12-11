# Bare-metal MQTT client host harness

The bare-metal MQTT client, the network seam it shares with the Modbus TCP master and the master itself, built for a
computer and run against fake network libraries in harness time. It is test tooling only: it is not built into the
editor or the firmware.

```bash
npm run test:mqtt-baremetal    # gcc and clang, sanitized, then the broker run
node tests/mqtt-baremetal/run.mjs --cc gcc    # quick run, no sanitizers, no broker
```

The real firmware units (`baremetal_net.cpp`, `mqtt_client.cpp`, `bm_stream_*.cpp`, coreMQTT, `modbus_master.cpp`,
`modbus_master_tcp.cpp`) are compiled unchanged. Only the libraries under them are fakes, so the tests exercise the
real `bm_net::Connection` of each branch, the real per-pass connect token and the real client. The fakes move harness
time only where the real library would block the loop, so a test reads how long each pass held the loop.

Each environment builds with one MQTT profile: `client`, `w5x00`, `lwip` and `mbed` with class S (one connection, two
subscriptions, queue depth 1, 256-byte payloads), `client_m`, the ENC28J60 branch again, with class M, the profile of
ESP32-WROOM (one connection, four subscriptions, queue depth 2, 512-byte payloads), for `limits_test.cpp`, and
`client_l`, the ENC28J60 branch again, with class L (two connections, four subscriptions, queue depth 4, 1,024-byte
payloads). `violation_test.cpp` is built in both `client` and `client_l`, so the malformed-packet rows run under both
profiles. `subscribe_test.cpp` is built in both too: its class S tests build only with one connection, and the row that
re-enables a disabled client onto another slot builds only with two.

Three environments build the ESP32 lwIP branch with TLS, on the class L dual-core profile of Nano ESP32 and ESP32-S3
(two connections, both may use TLS), so two handshakes can contend for the one worker:

- `tls`: the TLS worker inline (it runs its job inside `poll()`), with `project_certs.h` built on
  2026-12-07 12:00 UTC from "plant-ca" and "line-ca" of the per-run PKI and "broken-ca", a block that is not DER;
  it runs `tls_test.cpp` and `tls_worker_test.cpp`;
- `tls_tc78`: the same, built on 2026-06-01 00:00 UTC; it runs `tls_expiry_test.cpp`;
- `tls_thread`: the TLS worker on a pthread; it runs `tls_worker_test.cpp` and, under `--sanitize`, is built once
  with ThreadSanitizer and once with AddressSanitizer. The loop runs at most one pass per ms of real time, so harness
  time cannot outrun a handshake on the worker, and each test disables its clients and waits until every connection
  is closed before it returns. On Linux the ThreadSanitizer build runs under `setarch -R` (address randomization off
  for that process only): gcc 13's ThreadSanitizer otherwise stops with "unexpected memory mapping" under high mmap
  randomization.

They link the host mbedTLS 3.6.5, the version the esp32:esp32 core 3.3.10 ships, built with
`harness/tls/harness_mbedtls_user_config.h`, which turns off what that core's `sdkconfig` turns off (TLS 1.3, the
certificate date check, mbedTLS threading). `run.mjs` downloads the release archive once, checks its SHA-256 and
builds one library per compiler and sanitizer into `node_modules/.cache/mqtt-baremetal` (or `MQTT_BAREMETAL_CACHE`).
The recording TLS servers (`harness/tls/tls_peer.*`) are mbedTLS servers inside the harness, presenting the per-run
PKI of `tests/mqtt-tls/pki/generate.mjs` for 127.0.0.1. The firmware's handshake calls are linked through
`-Wl,--wrap` to `harness/tls/tls_watch.*`, which counts handshakes in progress and the thread each call runs on.
A TLS build for a board that is not an ESP32, or for a single-core ESP32, must stop at the `#error` of `bm_tls.h`.

| Path                     | What it is                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `run.mjs`                | Generates, builds one test program per network environment and runs each test in its own process.            |
| `generate.ts`            | `mqtt_config.h`, the Modbus master tables and the "mqtt-demo" firmware, through the real build steps.        |
| `harness/harness.*`      | Harness time, scripted peers (a broker that parses MQTT, silent Modbus slaves), the pass runner, the blocks. |
| `harness/arduino/`       | `Arduino.h`, `SPI.h`, `Client.h` over the simulator's ArduinoCore-API, and the avr-libc conversions.         |
| `harness/enc28j60/`      | EthernetENC with a connect that blocks up to its connection timeout: the CLIENT branch (BR44 paths).         |
| `harness/w5x00/`         | Arduino Ethernet 2.0 over a fake W5100 register map that counts every access outside what the chip reports.  |
| `harness/wifi/`, `lwip/` | The ESP32 Wi-Fi station and its lwIP sockets.                                                                |
| `harness/mbed/`          | mbed's `TCPSocket` and the Ethernet network it opens on.                                                     |
| `harness/posix/`         | lwIP sockets mapped onto POSIX sockets and the real clock, for the broker run.                               |
| `harness/esp32/`         | The ESP32 hardware random number calls, deterministic.                                                       |
| `harness/tls/`           | The mbedTLS configuration, the recording TLS servers and the handshake watch.                                |
| `*_test.cpp`             | The tests; `send_some_test.cpp` is built for both the lwIP and the mbed environment.                         |
| `demo_main.cpp`          | The loop of the computer builds of "mqtt-demo" and "mqtt-limits" for the broker run.                         |
| `projects/mqtt-limits/`  | Project "mqtt-limits": every MQTT block at the class limits, per class.                                      |

The broker run (`--broker`) reuses `tests/mqtt-tls/broker/run.sh` and `tests/mqtt-tls/pki/generate.mjs`: it needs
Docker, the OpenSSL CLI and the Mosquitto clients (`mosquitto_sub`, `mosquitto_pub`). It publishes the broker on
three free host ports and builds the programs for the plain one, so a broker already listening on 1883 is left alone.
It runs three programs against Mosquitto 2.0: "mqtt-demo" publishes "tick", the class S "mqtt-limits" echoes a
message from `plant/line2/cmd` to `plant/echo/1` before and after each of two `docker restart`s of the broker, which
proves it reconnects and restores its subscription on its own while its MQTT_SUBSCRIBE blocks follow `CONNECTED`, and
"mqtt-demo" over TLS, built by the real pipeline for
ESP32-WROOM at class M with its one connection over TLS, with `project_certs.h` and the TLS worker on a pthread,
publishes "tick" through the broker's TLS listener.

## Board builds (`verify-builds.mjs`)

`verify-builds.mjs` builds "mqtt-limits" for the boards of the MQTT board set and checks their RAM headroom. It is
evidence tooling run by hand where the Arduino cores are installed, never in CI, and has no tests of its own.

```bash
node tests/mqtt-baremetal/verify-builds.mjs                     # results table
node tests/mqtt-baremetal/verify-builds.mjs --json              # the same as JSON
node tests/mqtt-baremetal/verify-builds.mjs --only p1am-100,esp32-wroom   # some devices only
node tests/mqtt-baremetal/verify-builds.mjs --log <dir>         # also keep each board's arduino-cli command and output
node tests/mqtt-baremetal/verify-builds.mjs --string-length 128  # build with stringLength 128 in every board's MQTT profile
```

It needs the openplc-packages checkout next to this repository (`--packages <dir>` for another), the editor's
arduino-cli (`resources/bin/<platform>/<arch>/arduino-cli`, from `npm install`), the pinned cores in
`--arduino-data <dir>` (default `~/.arduino15`) and the libraries in `--arduino-user <dir>` (default the editor's
`~/.config/open-plc-editor/arduino/user`). Everything runs in one Node process, without Electron and without
`openplc-cli`; the editor's modules load through ts-node with `electron` stubbed, its `app.getPath` returning a
scratch user data folder. In a scratch folder it removes at the end, it:

1. writes `User/arduino-cli.yaml` for the scratch user data: the editor's configuration with the data and user
   folders above and a build cache inside the scratch folder;
2. lists the installed cores and libraries (`arduino-cli core list --json`, `lib list --json`) and, for each board,
   plans what it needs (its pinned core, its libraries and the global ones) with the editor's dependency planner; a
   board missing any of them is not built, and the commands that install them are printed instead;
3. makes a signing key with the packages' `scripts/keygen.ts` and moves the pair out of the checkout;
4. builds each package of the board set with `scripts/build.ts --package <id> --unsigned` and signs the VPP with
   `scripts/sign.ts --key <private key> --keyId <id>`;
5. extracts each VPP (`extractVppArchive`) and installs it by hand (`installByHand`) into `packages/` of the scratch
   user data;
6. checks the packages with `PackageManagerModule` and a trust module generated for that key by the trust test kit
   (`generateTestModule`, `loadModule`); the product's trust anchor is not used and not changed;
7. for each board, copies the class project (`projects/mqtt-limits/class-<s|m|l>`: the class of the device's entry in
   the packages' `scripts/data/mqtt-class-overrides.json`, else by the board's recorded figure: S under 64 KB, M under
   256 KB, L from 256 KB), sets its Network screen (Wi-Fi, Ethernet, or the SPI module's driver),
   resolves the board with `BoardInfoResolver` and `resolveBoardSelection`, checks the package's integrity, and runs
   `runCompilePipeline` with the project's program, pin mapping, servers and Network state, the firmware skeleton,
   the STruC++ runtime headers and the board's HAL;
8. compiles the files the pipeline hands to arduino-cli with the editor's arguments (`buildArduinoCliCompileArgs`,
   `mergeStandardFlags`, the platform options, `--clean`);
9. reads the size report: static data and `upload.maximum_data_size` ("Global variables use N bytes ... Maximum is M
   bytes"), flash use and its maximum (the app partition on ESP32), and the RAM overflow of a failed build. On ESP8266
   it reads the core's own report ("Variables and constants in RAM ... used N / M bytes", "Code in flash ... used N /
   M bytes"); a core that reports no static data (FACTS SAMD) gets the sizes of `.data` and `.bss` from the ELF
   arduino-cli exported next to the sketch, and the row says so (`staticDataSource`).

The board set is the representatives listed in the script, every carrier device whose `maxDataSize` figure is from
32 KB to under 128 KB, and every MQTT carrier device whose figure comes from `manifestRam`. Headroom: from 32 KB to
under 128 KB, free RAM (`maximum_data_size` - static data) must be at least 25 % of `maximum_data_size` and at least
8,192 bytes; a board with a manifest figure must keep its static data below it; every other board must build and fit
flash. A device in the class override map reports its free RAM against the map's `staticLimit` instead of
`maximum_data_size`.

The table gives the board, its Network choice, FQBN, the recorded figure, the figure used and its source
(`toolchain`, `manifest` or `table`), the class, the override's `staticLimit`, static data, free RAM, the headroom verdict, flash and whether it
fits; the socket warnings of a build follow it. Exit code 0 when every board passes, 1 when one fails or does not
build, 2 on a setup error, and 3 when a board could not be tried (a core, a library or arduino-cli missing, or a
package that did not build).
