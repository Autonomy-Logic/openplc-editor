// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
wiznet_receive_test.cpp - the rows of AS-ED-01 through the WIZnet register
code: each packet from the broker is placed across the end of the chip's
receive buffer (the CONNACK and the SUBACK come first, so the socket's read
pointer starts that much before the packet). A malformed packet closes the
connection with PROTOCOL_VIOLATION, a 257-byte payload is refused with
TOO_LONG on a kept connection, a 256-byte payload is read whole, every queue
that should stay empty does, and the chip counts no access outside what it
reported. Built for the W5x00 environment with the class S profile.
*/

#include "Ethernet.h"
#include "utility/w5100.h"
#include "harness.h"
#include "w5x00_chip.h"

using namespace harness;

namespace {

/** Bytes the broker sends before the packet under test: the CONNACK (4) and the SUBACK of one filter (5). */
const uint16_t BEFORE_PACKET = 4 + 5;

/** What the client should do with the packet under test. */
enum Outcome
{
    CLOSES_WITH_VIOLATION,
    REFUSES_TOO_LONG,
    READS_WHOLE
};

/**
 * Places `packet` across the end of the receive buffer of the socket MQTT_CLIENT connects on, sends it once
 * MQTT_SUBSCRIBE is active on plant/+/cmd with an empty queue, and checks `outcome`.
 */
void across_buffer_end(const std::vector<uint8_t> &packet, Outcome outcome, const std::string &payload = "")
{
    const uint16_t start = (uint16_t)(W5100Class::SSIZE - BEFORE_PACKET - packet.size() / 2);
    w5x00_chip::set_initial_pointers(0, start);
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 0), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    broker_raw(b, packet);
    Stats stats;
    run_until([&] {
        client.scan();
        sub.scan();
    },
              [&] {
                  return reported(client.codes, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION) ||
                         reported(sub.codes, OPENPLC_MQTT_ERR_TOO_LONG) || !sub.messages.empty();
              },
              1000, stats);
    run_for([&] {
        client.scan();
        sub.scan();
    },
            200, stats);

    EXPECT(w5x00_chip::violations() == 0, w5x00_chip::violation_log());
    if (outcome == CLOSES_WITH_VIOLATION)
    {
        EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION),
               "MQTT_CLIENT reported " + code_names(client.codes) + ", not OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION");
        EXPECT(b.connections[0].closed_by_client, "the device did not close the connection");
    }
    else
    {
        EXPECT(client.status.connected && b.connections.size() == 1 && !b.connections[0].closed_by_client,
               "the connection did not stay open: " + code_names(client.codes));
    }
    if (outcome == READS_WHOLE)
    {
        EXPECT(sub.messages.size() == 1 && sub.messages[0].payload == payload,
               "MQTT_SUBSCRIBE did not read the 256-byte payload whole");
        return;
    }
    if (outcome == REFUSES_TOO_LONG)
        EXPECT(reported(sub.codes, OPENPLC_MQTT_ERR_TOO_LONG),
               "MQTT_SUBSCRIBE reported " + code_names(sub.codes) + ", not OPENPLC_MQTT_ERR_TOO_LONG");
    Message left;
    EXPECT(sub.messages.empty() && sub.pop(left) == 0, "the packet reached the subscription's queue");
}

}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, both_qos_bits)
{
    across_buffer_end(violation_bytes(BOTH_QOS_BITS), CLOSES_WITH_VIOLATION);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, topic_length_past_packet)
{
    across_buffer_end(violation_bytes(TOPIC_LENGTH_PAST_PACKET), CLOSES_WITH_VIOLATION);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, five_byte_remaining_length)
{
    across_buffer_end(violation_bytes(FIVE_BYTE_REMAINING_LENGTH), CLOSES_WITH_VIOLATION);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, wildcard_in_topic)
{
    across_buffer_end(violation_bytes(WILDCARD_IN_TOPIC), CLOSES_WITH_VIOLATION);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, second_connack)
{
    across_buffer_end(violation_bytes(SECOND_CONNACK), CLOSES_WITH_VIOLATION);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, payload_257_bytes)
{
    across_buffer_end(encode_publish("plant/line1/cmd", std::string(257, 'x')), REFUSES_TOO_LONG);
}

HARNESS_ROW(as_ed_01_wiznet_across_buffer_end, payload_256_bytes_control)
{
    const std::string payload(256, 'y');
    across_buffer_end(encode_publish("plant/line1/cmd", payload), READS_WHOLE, payload);
}
