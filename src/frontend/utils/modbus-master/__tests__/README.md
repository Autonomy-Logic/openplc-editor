# Modbus master header tests

- `generate-modbus-master-header.test.ts`: the generator, its field validation and the AS-05 abuse scenario.
- `firmware-abi.test.ts`: the skeleton stub `modbus_master_config.h` and the record types in
  `modbus_master_types.h`, read as text from the firmware sources.
- `host-compile.test.ts`: the stub and the generated headers of its fixtures compile with
  `modbus_master_types.h` and a `HardwareSerial` stand-in, through
  `g++ -std=gnu++11 -fsyntax-only`. It needs `g++` on the host, so it is skipped unless
  `MB_MASTER_HOST_COMPILE=1` is set.
- `firmware-master-sources.test.ts`: the master modules ship, name no network class (only `baremetal_net`
  does), never touch `mb_frame`, and no firmware source resolves a host name or carries a pending-work marker.
  No source keeps `BM_NET_SEND_UNMETERED` or calls `checkDataSent()`; `reached`, `put16` and `get16` are
  `static inline` in one SPDX-headed Baremetal header that includes only `<stdint.h>` and that the three master
  units include. No Wi-Fi supervision is left: `wifi_supervision.h` is gone, no Baremetal file (`ARCHITECTURE.md`
  included) names a supervision identifier, the code of `modbus_tcp.cpp` calls no `reconnect()`, `onEvent()` or
  `onStationMode*()` and names no `WiFiEventHandler`, and still calls `setSleep(false)` after `WiFi.begin()` and
  before the join wait. `modbus_master_tcp.cpp` takes the MBAP frame length from `mbap_frame_len(length)` and keeps
  no `6u + length` sum. Read as text; runs everywhere.
- `firmware-master-gates.test.ts`: the build gates, through the host C preprocessor (`g++ -E`) with every
  Arduino and network library header replaced by an empty stand-in. `baremetal_net.h` opens for a TCP master
  and stays closed for an RTU-only master or the stub; a NINA board takes `WiFiNINA.h`; `Baremetal.ino` calls
  `mb_master_task()` from `scheduler()` and `loop()` before the forces, maps the empty buffers for a master-only
  build, and calls nothing of the master with the stub. On a NINA board `baremetal_net.cpp` calls no
  `checkDataSent()`, `delay()` or `setRetry(true)` and names `ServerDrv`; on an ENC28J60 board `Connection::close()`
  stops only after a zero connection timeout (or aborts). On a NINA board with the OPC-UA server and
  `OPCUA_DEBUG_LOG 1` (an `opcua_config.h` override), `NinaServer` declares `available()` and every member
  `opcua_log.cpp` calls on the log server, and `NinaClient` declares `port()` and every member `opcua_log.cpp`
  and the accept log of `baremetal_net.cpp` call on a client; with `OPCUA_DEBUG_LOG 0` the log unit is empty.
  On ESP32 Wi-Fi with `OPLC_NET_ENABLED`, `modbus_tcp.cpp` calls `setSleep(false)` after `WiFi.begin()` and before
  the join wait with a TCP master, and calls no `setSleep()` with the skeleton stub or an RTU-only master.
  On ESP32 and ESP8266 Wi-Fi with `OPLC_NET_ENABLED`, ESP32 `MBTCP_ETHERNET`, NINA Wi-Fi and ESP32 Wi-Fi without
  `OPLC_NET_ENABLED`, `modbus_tcp.cpp` defines no `mbconfig_wifi_supervise()` and calls no `reconnect()`, `onEvent()`
  or `onStationMode*()`, and `loop()` names no `mbconfig_wifi_supervise`.
  `bm_net::link_up()` preprocessed for ESP32 Wi-Fi is compiled with `g++` against a fake `WiFi` (status,
  `STA.connected()`, `STA.linkUp()`, `localIP()`) and answers up only when the status is `WL_CONNECTED`, the station
  is associated, its interface is up and its address is not `0.0.0.0`. On ESP8266, NINA and generic `MBTCP_WIFI` it
  stays `return WiFi.status() == WL_CONNECTED;`, and no branch but ESP32 Wi-Fi names `STA`.
  `bm_net::Connection::send()` on the Uno R4 WiFi branch (`BOARD_PORTENTA` with `MBTCP_WIFI`, no ESP32 or mbed
  core) is compiled with `g++` from the real `baremetal_net.cpp` against stand-in `Print`, `Client` and `WiFiClient`
  types: on a client without its own `availableForWrite()` it calls `write()` once and judges by the count (the whole
  request is `BM_SEND_OK`, 0 is `BM_SEND_NO_ROOM` with the connection kept, a partial count is `BM_SEND_LOST` with the
  connection closed); on a metered client with no room it is `BM_SEND_NO_ROOM` with no `write()`.
  The generic `MBTCP_WIFI` branch (the Industrial Shields ESP32 PLC on Wi-Fi, `ISPLC_ESP32_PLC_14_4_20MA`) selects
  `BM_NET_CONNECT_LWIP` with `BM_NET_CLOSE_WAITS` 0 when `ARDUINO_ARCH_ESP32` is defined, and the library client with
  `BM_NET_CLOSE_WAITS` 1 when it is not, taking `WiFi.h` in both; on the esp32 core `bm_net::Connection::send()` is one
  `lwip_send()` with `MSG_DONTWAIT` and calls no client `write()`.
  Skipped unless `MB_MASTER_HOST_COMPILE=1` is set.
- `firmware-master-tcp-link.test.ts`: the TCP master's network link gate and Reconnect timing on the host. It copies
  the real master sources unchanged next to stand-ins for the network seam (a scripted `bm_net::Connection`,
  `bm_net::link_up()` and the per-pass connect token `bm_net::pass_begin()` / `bm_net::claim_connect()`), the clock, the PLC state, the image and the PDU lengths, builds a driver with
  `g++ -std=gnu++11 -Wall`, once with Reconnect off and once with it on, and plays scenarios S1 to S9 on a 10 ms fake
  pass: no connect while the link is down and at most one link query per pass; a connect that fails while the link is
  down is not counted; the 2 s, x1.5, up to 30 s back-off; a truncated frame or a late answer of an old transaction
  costs failed polls and keeps the connection; with Reconnect on, a failed poll (an exception answer, then a truncated
  answer and silence) costs failed polls and keeps the connection. S10 and S11 move the fake clock by 0x10000000 ms
  per pass nine times, an outage past 2^31 ms: after a connection refused that long (S10) the first request goes out
  within five passes of the reconnect, and after the network link was down that long while two endpoints waited (S11)
  each endpoint connects within three passes of the link coming back, one connect per pass. Every connect start
  follows a granted claim of the token in the same pass (S2, S4, S11), and while MQTT holds the token (S12, denied
  until 1000 ms) the master starts no connect, then connects in the pass it is granted. A probe that includes
  `modbus_master_util.h` is checked by `clang++ --target=avr -mmcu=atmega328p` (16-bit `int`): `mbap_frame_len()`
  never wraps. Skipped unless `MB_MASTER_HOST_COMPILE=1` is set.
- `firmware-master-rtu-sources.test.ts`: the RTU master and the RS-485 helper ship; the RTU master calls no
  `flush()`, `delayMicroseconds()` or `delay()`, never touches `mb_frame`, `mb_rx_*` or the frame-bound
  `calcCrc()`, and includes `modbus_crc.h`; the server and the master both include `modbus_rs485.h`, which
  includes no upper-layer header and carries every CONTROLLINO RS-485 call and pin, gone from
  `modbus_serial.cpp`. Read as text; runs everywhere.
- `firmware-master-rtu-gates.test.ts`: through `g++ -E` like the gates above, `Baremetal.ino` with an RTU-only
  master runs `mb_master_task()` from `scheduler()` and `loop()` before the forces and maps the empty buffers;
  `modbus_rs485` keeps the CONTROLLINO MAXI and MEGA calls on `Serial3`, the MICRO DE and RE pins on
  `Serial2`, and neither on another board; with an RTU master whose bus has an RS-485 pin, `setup()` sets to 255,
  after `hardwareInit()`, the pin-mask elements equal to each `MB_MASTER_BUSES` pin, and names no
  `MB_MASTER_BUSES` with the stub or a TCP-only master. The part of `setup()` between `hardwareInit()` and
  `runtime_init_plc_state()` is built with `g++` against the real `modbus_rs485.cpp` and recording stand-ins, for a
  bus on `Serial1` with pin 2 and a bus on `Serial2` with none: it sets pin 2 `OUTPUT` and `LOW`, touches no other
  pin and begins no UART. Skipped unless `MB_MASTER_HOST_COMPILE=1` is set.

CI runs the host suites: the "Run tests with coverage" step of `.github/workflows/ci-unit-tests.yml` sets
`MB_MASTER_HOST_COMPILE: '1'` in both repositories. They need `g++` and `clang++` with the AVR target on the host
(`ubuntu-latest` has both).

Run the host checks locally from the repository root:

```sh
# openplc-editor
MB_MASTER_HOST_COMPILE=1 npx jest --config jest.config.json --no-coverage src/frontend/utils/modbus-master/__tests__/host-compile.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-gates.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-rtu-gates.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-tcp-link.test.ts

# openplc-web
MB_MASTER_HOST_COMPILE=1 npx vitest run --config vitest.config.ts src/frontend/utils/modbus-master/__tests__/host-compile.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-gates.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-rtu-gates.test.ts src/frontend/utils/modbus-master/__tests__/firmware-master-tcp-link.test.ts
```
