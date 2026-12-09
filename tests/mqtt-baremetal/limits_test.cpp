// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
limits_test.cpp - the class L limits of ESP32-WROOM without TLS (two
connections, four subscriptions per connection, queue depth 4): one connection
or subscription over the maximum ends with LIMIT_REACHED and the others stay
active (TC65), and a full queue refuses new messages with QUEUE_OVERFLOW and
counts them in LOST_COUNT, acknowledging each at QoS 1 (TC58). Built for the
ENC28J60 environment with the class L profile.
*/

#include "harness.h"
#include "mqtt_config.h"

using namespace harness;

namespace {

/** The class L profile of the packages. */
const uint32_t CLASS_L_CONNECTIONS = 2;
const uint32_t CLASS_L_SUBSCRIPTIONS = 4;
const uint32_t CLASS_L_QUEUE_DEPTH = 4;

/** Runs passes with every client in `clients` scanned for `ms` of harness time. */
void scan_clients(const std::vector<MqttClient *> &clients, uint32_t ms)
{
    Stats stats;
    run_for([&] {
        for (MqttClient *c : clients)
            c->scan();
    },
            ms, stats);
}

/** TC58: D + 4 messages at `qos` into a queue of depth D with no reads leave m1..mD, LOST_COUNT 4 and QUEUE_OVERFLOW. */
void full_queue_refuses_and_counts(uint8_t qos)
{
    EXPECT(MQTT_QUEUE_DEPTH == CLASS_L_QUEUE_DEPTH, "this program is not built with the class L profile");
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/line1/cmd", qos), "MQTT_SUBSCRIBE never reported subscribed");

    const uint32_t sent = CLASS_L_QUEUE_DEPTH + 4;
    for (uint32_t i = 1; i <= sent; i++)
        broker_publish(b, "plant/line1/cmd", "m" + std::to_string(i), qos, (uint16_t)i);
    Stats stats;
    run_until([&] {
        client.scan();
        sub.scan(false);
    },
              [&] { return sub.status.lost_count >= 4; }, 2000, stats);

    EXPECT(sub.status.lost_count == 4, "LOST_COUNT is " + std::to_string(sub.status.lost_count) + ", not 4");
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_QUEUE_OVERFLOW &&
               sub.status.last_error_code == OPENPLC_MQTT_ERR_QUEUE_OVERFLOW,
           "MQTT_SUBSCRIBE's ERROR_ID is " + std::string(code_name(sub.returned)) + ", not queue overflow");
    run_for([&] {
        client.scan();
        sub.scan();
    },
            1000, stats);
    bool in_order = sub.messages.size() == CLASS_L_QUEUE_DEPTH;
    for (size_t i = 0; in_order && i < sub.messages.size(); i++)
        in_order = sub.messages[i].payload == "m" + std::to_string(i + 1);
    EXPECT(in_order, "the program read " + std::to_string(sub.messages.size()) + " messages, not m1 to m4 in order");
    if (qos == 1)
    {
        for (uint32_t i = 1; i <= sent; i++)
            EXPECT(pubacked(b, 1, (uint16_t)i), "message m" + std::to_string(i) + " got no PUBACK");
    }
}

}

HARNESS_TEST(tc65_connection_over_limit_gets_limit_code)
{
    EXPECT(MQTT_MAX_CONNECTIONS == CLASS_L_CONNECTIONS, "this program is not built with the class L profile");
    broker(10, 0, 0, 5, 1883);
    broker(10, 0, 0, 6, 1883);
    Peer &third_broker = broker(10, 0, 0, 7, 1883);
    MqttClient first;
    MqttClient second;
    second.set_broker("10.0.0.6");
    first.enable = true;
    second.enable = true;
    Stats stats;
    const bool both = run_until([&] {
        first.scan();
        second.scan();
    },
                                [&] { return first.status.connected && second.status.connected; }, 10000, stats);
    EXPECT(both, "the two MQTT_CLIENT instances did not both connect");

    MqttClient third;
    third.set_broker("10.0.0.7");
    third.enable = true;
    scan_clients({&first, &second, &third}, 2000);

    EXPECT(third.returned == OPENPLC_MQTT_ERR_LIMIT_REACHED || reported(third.codes, OPENPLC_MQTT_ERR_LIMIT_REACHED),
           "the third MQTT_CLIENT reported " + code_names(third.codes) + ", not OPENPLC_MQTT_ERR_LIMIT_REACHED");
    EXPECT(third.slot == 0 && !third.ever_connected, "the third MQTT_CLIENT holds a slot or connected");
    EXPECT(third_broker.attempts == 0, "the third MQTT_CLIENT reached its broker 10.0.0.7");
    EXPECT(first.status.connected && second.status.connected, "the two others did not stay connected");
}

HARNESS_TEST(tc65_subscription_over_limit_gets_limit_code)
{
    EXPECT(MQTT_MAX_SUBSCRIPTIONS == CLASS_L_SUBSCRIPTIONS, "this program is not built with the class L profile");
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    std::vector<MqttSubscribe> subs(CLASS_L_SUBSCRIPTIONS);
    for (uint32_t i = 0; i < CLASS_L_SUBSCRIPTIONS; i++)
        EXPECT(subscribe(client, subs[i], "plant/s" + std::to_string(i + 1) + "/cmd", 0),
               "subscription " + std::to_string(i + 1) + " never became active");

    MqttSubscribe extra;
    pass([&] {
        client.scan();
        extra.start(client, "plant/s5/cmd", 0);
        extra.scan(false);
    });
    Stats stats;
    run_for([&] {
        client.scan();
        extra.scan(false);
        for (MqttSubscribe &s : subs)
            s.scan(false);
    },
            2000, stats);

    EXPECT(reported(extra.codes, OPENPLC_MQTT_ERR_LIMIT_REACHED),
           "the fifth subscription reported " + code_names(extra.codes) + ", not OPENPLC_MQTT_ERR_LIMIT_REACHED");
    EXPECT(!extra.status.subscribed, "the fifth subscription reports SUBSCRIBED");
    EXPECT(!subscribed_on(b, 1, "plant/s5/cmd"), "the fifth filter reached the broker");
    for (const MqttSubscribe &s : subs)
        EXPECT(s.status.subscribed, "one of the four other subscriptions stopped being subscribed");
}

HARNESS_ROW(tc58_full_queue_refuses_and_counts, qos0)
{
    full_queue_refuses_and_counts(0);
}

HARNESS_ROW(tc58_full_queue_refuses_and_counts, qos1)
{
    full_queue_refuses_and_counts(1);
}
