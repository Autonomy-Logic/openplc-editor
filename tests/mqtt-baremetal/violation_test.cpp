// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
violation_test.cpp - a malformed packet from the broker closes the connection
with PROTOCOL_VIOLATION and queues nothing (AS-ED-01, SEC01), with the rows of
the abuse scenario and the other violations the client checks, the same list
as Runtime v4. Built twice, with the class S profile (client environment) and
the class L profile (client_l environment); run.mjs --sanitize builds both
with AddressSanitizer and UndefinedBehaviorSanitizer, under gcc and clang.
*/

#include "harness.h"

using namespace harness;

namespace {

/**
 * The broker connected to MQTT_CLIENT, MQTT_SUBSCRIBE active on plant/+/cmd with an empty queue, then `inject` sends
 * the malformed packet: MQTT_CLIENT reports PROTOCOL_VIOLATION, the device closes the connection and the queue stays
 * empty.
 */
void closes_with_protocol_violation(const std::function<void(Peer &, MqttClient &)> &inject)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 1), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    inject(b, client);
    Stats stats;
    run_until([&] {
        client.scan();
        sub.scan();
    },
              [&] { return reported(client.codes, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION); }, 1000, stats);

    EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION");
    EXPECT(b.connections[0].closed_by_client, "the device did not close the connection");
    Message left;
    EXPECT(sub.messages.empty() && sub.pop(left) == 0, "the malformed packet reached the subscription's queue");
}

/** The broker sends `violation` once the subscription is active. */
void injected(Violation violation)
{
    closes_with_protocol_violation([&](Peer &b, MqttClient &) { broker_raw(b, violation_bytes(violation)); });
}

}

HARNESS_ROW(as_ed_01_violation_closes_connection, both_qos_bits)
{
    injected(BOTH_QOS_BITS);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, topic_length_past_packet)
{
    injected(TOPIC_LENGTH_PAST_PACKET);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, five_byte_remaining_length)
{
    injected(FIVE_BYTE_REMAINING_LENGTH);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, wildcard_in_topic)
{
    injected(WILDCARD_IN_TOPIC);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, second_connack)
{
    injected(SECOND_CONNACK);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, qos2_publish)
{
    injected(QOS2_PUBLISH);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, dup_on_qos0_publish)
{
    injected(DUP_ON_QOS0_PUBLISH);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, wrong_type_for_state)
{
    injected(WRONG_TYPE_FOR_STATE);
}

HARNESS_ROW(as_ed_01_violation_closes_connection, suback_return_code_2)
{
    MqttSubscribe second;
    closes_with_protocol_violation([&](Peer &b, MqttClient &client) {
        b.script.suback_rc = 2;
        pass([&] {
            client.scan();
            second.start(client, "plant/line9/cmd", 1);
            second.scan(false);
        });
    });
}
