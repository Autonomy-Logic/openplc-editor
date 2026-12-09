// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
client_test.cpp - connection bounds on a CLIENT-branch path (TC64 BR44 rows),
the per-pass connect token (C13) and send_some on a metered client (C10).

Built for the ENC28J60 environment: EthernetENC's blocking connect, held by
the fake for as long as the connection timeout set on the client allows, so a
pass that waits shows up as harness time. The project has one Modbus TCP
endpoint, 192.168.1.50:502, polled by the real master beside MQTT.
*/

#include "baremetal_net.h"
#include "harness.h"

using namespace harness;

namespace {

const uint32_t TC64_PASSES = 300;
const uint32_t BR44_HOLD_MS = 500;

/** The Modbus endpoint the master polls; it accepts and never answers. */
Peer &modbus_endpoint()
{
    return peer(192, 168, 1, 50, 502);
}

/** TC64 on the CLIENT branch: MQTT_CLIENT enabled for 300 passes beside the master. */
Stats run_tc64(MqttClient &client)
{
    modbus_endpoint();
    client.enable = true;
    Stats stats;
    passes(TC64_PASSES, [&] { client.scan(); }, stats);
    return stats;
}

/** TC64 rows whose broker accepts the connection, after `connack_delay_ms`. */
void tc64_connects(uint32_t connack_delay_ms)
{
    BrokerScript script;
    script.connack_delay_ms = connack_delay_ms;
    broker(10, 0, 0, 5, 1883, script);
    MqttClient client;
    const Stats stats = run_tc64(client);

    EXPECT(stats.max_hold_ms <= BR44_HOLD_MS, "a pass held the loop " + std::to_string(stats.max_hold_ms) + " ms");
    EXPECT(stats.max_attempts <= 1, "a pass started " + std::to_string(stats.max_attempts) + " connection attempts");
    EXPECT(client.status.connected, "MQTT_CLIENT reports " + code_names(client.codes) + " instead of connected");
}

/** TC64 rows whose broker is never reached: the connect would block for 2 s, or is refused. */
void tc64_unreachable(ConnectMode mode)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    b.mode = mode;
    b.connect_ms = 2000;
    MqttClient client;
    const Stats stats = run_tc64(client);

    EXPECT(stats.max_hold_ms <= BR44_HOLD_MS, "a pass held the loop " + std::to_string(stats.max_hold_ms) + " ms");
    EXPECT(stats.max_attempts <= 1, "a pass started " + std::to_string(stats.max_attempts) + " connection attempts");
    EXPECT(b.attempts >= 1, "MQTT_CLIENT never tried the broker");
    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected to a broker it never reached");
    EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not OPENPLC_MQTT_ERR_BROKER_UNREACHABLE");
}

}

HARNESS_ROW(tc64_bounded_connects, at_once)
{
    tc64_connects(0);
}

HARNESS_ROW(tc64_bounded_connects, pending_for_50_passes)
{
    tc64_connects(50 * SCAN_MS);
}

HARNESS_ROW(tc64_bounded_unreachable, would_block_for_2_s)
{
    tc64_unreachable(PENDING);
}

HARNESS_ROW(tc64_bounded_unreachable, refused)
{
    tc64_unreachable(REFUSE);
}

HARNESS_TEST(tc64_bounded_closed_after_connack)
{
    BrokerScript script;
    script.close_after_connack_ms = 1000;
    Peer &b = broker(10, 0, 0, 5, 1883, script);
    MqttClient client;
    const Stats stats = run_tc64(client);

    EXPECT(stats.max_hold_ms <= BR44_HOLD_MS, "a pass held the loop " + std::to_string(stats.max_hold_ms) + " ms");
    EXPECT(stats.max_attempts <= 1, "a pass started " + std::to_string(stats.max_attempts) + " connection attempts");
    EXPECT(client.ever_connected, "MQTT_CLIENT never connected: " + code_names(client.codes));
    EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_CONNECTION_LOST),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not OPENPLC_MQTT_ERR_CONNECTION_LOST");
    EXPECT(b.attempts >= 2, "MQTT_CLIENT did not try the broker again within 300 passes of the close");
}

HARNESS_TEST(token_once_per_pass)
{
    Peer &slave = peer(192, 168, 1, 60, 502);
    bm_net::Connection connection;

    bm_net::pass_begin();
    EXPECT(bm_net::claim_connect(), "the first claim of a pass was denied");
    EXPECT(!bm_net::claim_connect(), "a second claim in the same pass was granted");
    EXPECT(connection.start(slave.ip, slave.port, 500), "the connection could not start");
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "the connection to an accepting peer did not connect");

    bm_net::pass_begin();
    EXPECT(bm_net::claim_connect(), "the first claim of the next pass was denied");

    bm_net::pass_begin();
    connection.close();
    EXPECT(!bm_net::claim_connect(), "a claim was granted in a pass where a connection closed");

    bm_net::pass_begin();
    EXPECT(bm_net::claim_connect(), "the first claim of the pass after a close was denied");
}

HARNESS_TEST(send_some_client_metered)
{
    Peer &slave = peer(192, 168, 1, 60, 502);
    slave.tx_room = 7;
    bm_net::Connection connection;
    EXPECT(connection.start(slave.ip, slave.port, 500), "the connection could not start");
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "the connection to an accepting peer did not connect");
    uint8_t bytes[20];
    for (size_t i = 0; i < sizeof bytes; i++)
        bytes[i] = (uint8_t)(0xA0 + i);

    const auto taken = connection.send_some(bytes, sizeof bytes);
    EXPECT(taken == 7, "send_some took " + std::to_string((long)taken) + " bytes with 7 writable");
    EXPECT(slave.connections.back().received == std::vector<uint8_t>(bytes, bytes + 7),
           "the peer did not get the first 7 bytes, in order");
    const auto none = connection.send_some(bytes + 7, sizeof bytes - 7);
    EXPECT(none == 0, "send_some returned " + std::to_string((long)none) + " with no room");
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "a send with no room ended the connection");

    slave.tx_room = SIZE_MAX;
    slave.close_at_us = now_us();
    const auto lost = connection.send_some(bytes + 7, sizeof bytes - 7);
    EXPECT(lost == -1, "send_some returned " + std::to_string((long)lost) + " on a connection the peer closed");
}
