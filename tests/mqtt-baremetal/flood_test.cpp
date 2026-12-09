// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
flood_test.cpp - a message flood does not hold the loop (AS-ED-06): with the
class S profile and a program that never reads, the broker keeps at least
three 256-byte PUBLISH packets waiting before every pass for 1,000 passes. The
client handles at most one packet per connection per pass, keeps the
connection open, and the subscription's lost count keeps growing. Built for
the ENC28J60 environment.
*/

#include <algorithm>

#include "harness.h"

using namespace harness;

namespace {

/** Packets the client may handle per connection per pass. */
const uint32_t RECEIVE_BOUND = 1;

const uint32_t FLOOD_PASSES = 1000;

}

HARNESS_TEST(as_ed_06_flood_one_packet_per_pass)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 0), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    const std::vector<uint8_t> packet = encode_publish("plant/line1/cmd", std::string(256, 'f'));
    uint32_t previous = sub.status.lost_count;
    uint32_t most_in_one_pass = 0;
    uint32_t lost_before_last_100 = 0;
    for (uint32_t i = 0; i < FLOOD_PASSES; i++)
    {
        while (peer_due(&b) < 3 * packet.size())
            broker_raw(b, packet);
        if (i == FLOOD_PASSES - 100)
            lost_before_last_100 = sub.status.lost_count;
        pass([&] {
            client.scan();
            sub.scan(false);
            most_in_one_pass = std::max(most_in_one_pass, sub.status.lost_count - previous);
            previous = sub.status.lost_count;
        });
    }

    EXPECT(most_in_one_pass <= RECEIVE_BOUND,
           "one pass handled " + std::to_string(most_in_one_pass) + " packets of the connection, over the bound of 1");
    EXPECT(sub.status.lost_count > lost_before_last_100,
           "LOST_COUNT stopped growing: " + std::to_string(sub.status.lost_count) + " after 1,000 passes");
    EXPECT(client.status.connected && b.connections.size() == 1 && !b.connections[0].closed_by_client,
           "the flood closed the connection: " + code_names(client.codes));
}
