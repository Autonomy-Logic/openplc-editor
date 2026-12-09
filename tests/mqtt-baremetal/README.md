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
subscriptions, queue depth 1, 256-byte payloads), and `client_l`, the ENC28J60 branch again, with class L (two
connections, four subscriptions, queue depth 4, 1,024-byte payloads). `violation_test.cpp` is built in both `client`
and `client_l`, so the malformed-packet rows run under both profiles.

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
| `*_test.cpp`             | The tests; `send_some_test.cpp` is built for both the lwIP and the mbed environment.                         |
| `demo_main.cpp`          | The loop of the computer builds of "mqtt-demo" and "mqtt-limits" for the broker run.                         |
| `projects/mqtt-limits/`  | Project "mqtt-limits": every MQTT block at the class limits, per class.                                      |

The broker run (`--broker`) reuses `tests/mqtt-tls/broker/run.sh` and `tests/mqtt-tls/pki/generate.mjs`: it needs
Docker, the OpenSSL CLI and the Mosquitto clients (`mosquitto_sub`, `mosquitto_pub`). It publishes the broker on
three free host ports and builds the programs for the plain one, so a broker already listening on 1883 is left alone.
It runs two programs against Mosquitto 2.0: "mqtt-demo" publishes "tick", and the class S "mqtt-limits" echoes a
message from `plant/line2/cmd` to `plant/echo/1` before and after `docker restart` of the broker, which proves it
reconnects and restores its subscription on its own.

## Board builds (`verify-builds.mjs`)

`verify-builds.mjs` builds "mqtt-limits" for the boards of the MQTT board set and checks their RAM headroom. It is
evidence tooling run by hand where the Arduino cores are installed, never in CI, and has no tests of its own.

```bash
npm run build:cli:dev                                   # the CLI bundle it runs (or npm run build:main)
node tests/mqtt-baremetal/verify-builds.mjs             # results table
node tests/mqtt-baremetal/verify-builds.mjs --json      # the same as JSON
node tests/mqtt-baremetal/verify-builds.mjs --only p1am-100,esp32-wroom   # some devices only
```

It reads the openplc-packages checkout next to this repository (`--packages <dir>` for another) and, in a scratch
folder it removes at the end:

1. makes a signing key with `scripts/keygen.ts` and moves the pair out of the checkout;
2. builds each package of the board set with `scripts/build.ts --package <id> --unsigned` and signs the VPP with
   `scripts/sign.ts`;
3. installs the VPPs with `openplc-cli packages install` into a scratch user data folder;
4. copies the class project of each board (`projects/mqtt-limits/class-<s|m|l>`, by the board's figure: S under 64 KB,
   M under 256 KB, L from 256 KB), sets its Network screen (Wi-Fi, Ethernet, or the SPI module's driver) and runs
   `openplc-cli compile <project> --target <board> --clean`;
5. reads the size report: static data and `upload.maximum_data_size` ("Global variables use N bytes ... Maximum is M
   bytes"), flash use and its maximum (the app partition on ESP32), and the RAM overflow of a failed build.

The board set is the representatives listed in the script, every carrier device whose `maxDataSize` figure is from
32 KB to under 128 KB, and every MQTT device whose figure comes from `manifestRam`. Headroom: from 32 KB to under
128 KB, free RAM (`maximum_data_size` - static data) must be at least 25 % of `maximum_data_size` and at least 8,192
bytes; a board with a manifest figure must keep its static data below it; every other board must build and fit flash.

The table gives the board, its Network choice, FQBN, the figure and its source (`toolchain`, `manifest` or `table`),
the class, static data, free RAM, the headroom verdict, flash and whether it fits. Exit code 0 when every board
passes, 1 when one fails or does not build, 2 on a setup error, and 3 for a gap: the CLI trusts only the keys built
into it, so it refuses the local key ("Untrusted signing key") and no board is built.
