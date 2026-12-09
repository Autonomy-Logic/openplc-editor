// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
topic_test.cpp - a received topic over the string length (MQTT_STRING_LEN,
254 bytes) is refused with TOO_LONG and never stored. When the packet fits the
client's incoming buffer (MQTT_IN_BUFFER_BYTES), only the subscriptions whose
filter matches the full topic get TOO_LONG; when it does not, every active
wildcard subscription of the connection gets it. A subscription without a wildcard never does, a QoS 1
message is still acknowledged, and the connection stays open. Built for the
ENC28J60 environment with the class L profile, whose four subscriptions hold
the three filters each case needs.
*/

#include "harness.h"
#include "mqtt_client.h"
#include "mqtt_config.h"

using namespace harness;

namespace {

/** "plant/<a...>/cmd" of exactly `length` bytes, matched by plant/+/cmd. */
std::string topic_of(size_t length)
{
    return "plant/" + std::string(length - 10, 'a') + "/cmd";
}

/**
 * Subscribes plant/+/cmd (matches the long topic), `other_wildcard` (matches it not) and the exact filter
 * factory/line1/cmd, then the broker sends a QoS 1 message on a `length`-byte topic followed by a message on
 * factory/line1/cmd. `other_gets_it` says whether `other_wildcard` must report TOO_LONG too.
 */
void long_topic_refused(size_t length, const std::string &other_wildcard, bool other_gets_it)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe matching;
    MqttSubscribe other;
    MqttSubscribe exact;
    EXPECT(subscribe(client, matching, "plant/+/cmd", 1), "plant/+/cmd never became active");
    EXPECT(subscribe(client, other, other_wildcard, 1), other_wildcard + " never became active");
    EXPECT(subscribe(client, exact, "factory/line1/cmd", 1), "factory/line1/cmd never became active");

    broker_publish(b, topic_of(length), "x", 1, 5);
    broker_publish(b, "factory/line1/cmd", "barrier");
    Stats stats;
    run_until([&] {
        client.scan();
        matching.scan();
        other.scan();
        exact.scan();
    },
              [&] { return !exact.messages.empty(); }, 5000, stats);
    run_for([&] {
        client.scan();
        matching.scan();
        other.scan();
        exact.scan();
    },
            500, stats);

    EXPECT(exact.messages.size() == 1 && exact.messages[0].payload == "barrier",
           "the message after the long topic was not delivered");
    EXPECT(reported(matching.codes, OPENPLC_MQTT_ERR_TOO_LONG) &&
               matching.status.last_error_code == OPENPLC_MQTT_ERR_TOO_LONG,
           "plant/+/cmd, which matches the topic, reported " + code_names(matching.codes) + ", not TOO_LONG");
    EXPECT(reported(other.codes, OPENPLC_MQTT_ERR_TOO_LONG) == other_gets_it,
           other_wildcard + " reported " + code_names(other.codes) +
               (other_gets_it ? ", not TOO_LONG" : ": TOO_LONG reached a filter that does not match"));
    EXPECT(!reported(exact.codes, OPENPLC_MQTT_ERR_TOO_LONG), "the exact filter factory/line1/cmd reported TOO_LONG");
    EXPECT(matching.messages.empty() && other.messages.empty(), "part of the long-topic message was stored");
    EXPECT(pubacked(b, 1, 5), "the QoS 1 message on the long topic got no PUBACK");
    EXPECT(client.status.connected && b.connections.size() == 1 && !b.connections[0].closed_by_client,
           "the connection did not stay open: " + code_names(client.codes));
}

}

HARNESS_ROW(topic_over_string_length_too_long, fits_incoming_buffer)
{
    long_topic_refused(MQTT_STRING_LEN + 1, "plant/+/state", false);
}

HARNESS_ROW(topic_over_string_length_too_long, over_incoming_buffer)
{
#ifdef MQTT_IN_BUFFER_BYTES
    long_topic_refused(MQTT_IN_BUFFER_BYTES + 1, "other/#", true);
#else
    harness::fail(__FILE__, __LINE__, "mqtt_client.h defines no MQTT_IN_BUFFER_BYTES");
#endif
}
