// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
wiznet_test.cpp - MQTT_CLIENT and the Modbus TCP master on the WIZnet path:
the TC64 rows that never hold, the shared per-pass connect token across MQTT
and two Modbus endpoints (NFR11), and disabling the client (TC67). Built for
the W5x00 environment, whose project has the Modbus TCP endpoints
192.168.1.50:502 and 192.168.1.51:503.
*/

#include "harness.h"

using namespace harness;

namespace {

/** TC64 on the WIZnet path: 300 passes beside the master never hold the loop; MQTT_CLIENT ends as `connected` says. */
void tc64_wiznet(ConnectMode mode, bool connected)
{
    peer(192, 168, 1, 50, 502);
    peer(192, 168, 1, 51, 503);
    Peer &b = broker(10, 0, 0, 5, 1883);
    b.mode = mode;
    b.connect_ms = 2000;
    MqttClient client;
    client.enable = true;
    Stats stats;
    passes(300, [&] { client.scan(); }, stats);

    EXPECT(stats.max_hold_ms == 0, "a pass held the loop " + std::to_string(stats.max_hold_ms) + " ms");
    EXPECT(stats.max_attempts <= 1, "a pass started " + std::to_string(stats.max_attempts) + " connection attempts");
    if (connected)
        EXPECT(client.status.connected, "MQTT_CLIENT reports " + code_names(client.codes) + " instead of connected");
    else
        EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE) && !client.ever_connected,
               "MQTT_CLIENT reported " + code_names(client.codes) + ", not OPENPLC_MQTT_ERR_BROKER_UNREACHABLE");
}

/** Whether `p` holds an established connection. */
bool held(const Peer &p)
{
    return p.open && p.established;
}

}

HARNESS_ROW(tc64_wiznet, would_block_for_2_s)
{
    tc64_wiznet(PENDING, true);
}

HARNESS_ROW(tc64_wiznet, refused)
{
    tc64_wiznet(REFUSE, false);
}

HARNESS_TEST(nfr11_master_and_mqtt_share_token)
{
    Peer &first = peer(192, 168, 1, 50, 502);
    Peer &second = peer(192, 168, 1, 51, 503);
    Peer &b = broker(10, 0, 0, 5, 1883);
    for (Peer *p : {&first, &second, &b})
    {
        p->mode = PENDING;
        p->connect_ms = 1000;
    }
    MqttClient client;
    client.enable = true;
    Stats stats;
    bool second_closed = false;
    run_for(
        [&] {
            client.scan();
            if (!second_closed && held(second) && now_us() >= second.established_at_us + 1000000u)
            {
                second.close_at_us = now_us();
                second_closed = true;
            }
        },
        20000, stats);

    EXPECT(second_closed, "the endpoint 192.168.1.51:503 never connected, so it was never closed");
    EXPECT(stats.max_attempts <= 1, "a pass started " + std::to_string(stats.max_attempts) + " connection attempts");
    EXPECT(stats.attempts_after_close == 0,
           std::to_string(stats.attempts_after_close) + " passes started a connection after a connection closed");
    EXPECT(second.connections.size() >= 2, "the master did not reconnect to 192.168.1.51:503 after the close");
    EXPECT(held(first) && held(second), "a Modbus endpoint did not end connected");
    EXPECT(client.status.connected, "MQTT_CLIENT reports " + code_names(client.codes) + " instead of connected");
}

HARNESS_TEST(tc67_disable_connected)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    const uint32_t attempts = b.attempts;

    client.enable = false;
    const PassLog disabling = pass([&] { client.scan(); });
    Stats stats;
    run_for([&] { client.scan(); }, 60000, stats);

    const std::vector<Packet> disconnects = packets_of(b, 14);
    EXPECT(disconnects.size() == 1 && disconnects[0].body.empty() && disconnects[0].flags == 0,
           "the broker did not receive one DISCONNECT");
    EXPECT(b.connections[0].closed_by_client, "the device did not close the connection");
    EXPECT(disabling.hold_ms == 0 && stats.max_hold_ms == 0, "closing held the loop");
    EXPECT(b.attempts == attempts, "a connection attempt reached 10.0.0.5:1883 after the disable");
    EXPECT(!client.status.connected, "MQTT_CLIENT still reports connected");
}

HARNESS_TEST(tc67_disable_retrying)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    b.mode = REFUSE;
    MqttClient client;
    client.enable = true;
    Stats stats;
    run_for([&] { client.scan(); }, 5000, stats);
    EXPECT(b.attempts >= 1, "MQTT_CLIENT never tried the stopped broker");
    const uint32_t attempts = b.attempts;

    client.enable = false;
    pass([&] { client.scan(); });
    EXPECT(!client.status.connected && !client.status.busy, "MQTT_CLIENT does not report disconnected");
    run_for([&] { client.scan(); }, 60000, stats);
    EXPECT(b.attempts == attempts, "a connection attempt reached 10.0.0.5:1883 after the disable");
}
