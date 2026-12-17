// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
publish_test.cpp - MQTT_PUBLISH on bare metal: one message per rising edge
(TC55), QoS 0 with retain, a partial send, a publish while not connected (TC59),
the 10 s acknowledgement bound, a publish in flight when the connection ends
(TD25) and a new publish taking a job whose end was read before an unread one.
*/

#include "harness.h"

using namespace harness;

namespace {

const char *const TOPIC = "plant/line1/state";
const uint32_t ACK_TIMEOUT_MS = 10000;

/** Connects `client` to a broker running `script`; the broker, or nullptr when the client never connected. */
Peer *connected_broker(MqttClient &client, const BrokerScript &script = BrokerScript())
{
    Peer &b = broker(10, 0, 0, 5, 1883, script);
    return connect(client) ? &b : nullptr;
}

/** Runs passes with `client` and `publish` scanned, until the publish is done or failed or `max_ms` pass. */
void settle(MqttClient &client, MqttPublish &publish, uint32_t max_ms)
{
    Stats stats;
    run_until([&] {
        client.scan();
        publish.scan();
    },
              [&] { return publish.status.done || publish.status.error; }, max_ms, stats);
}

/** TD25: a QoS 1 publish is in flight on the first connection when `end` ends it; it fails once with 19, never resent. */
void td25_in_flight(const BrokerScript &script, const std::function<void(MqttClient &)> &end)
{
    MqttClient client;
    Peer *b = connected_broker(client, script);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttPublish publish;
    Stats stats;
    pass([&] {
        client.scan();
        publish.start(client, TOPIC, "td25", 1, false);
        publish.scan();
    });
    EXPECT(publish.started == OPENPLC_MQTT_ERR_OK, std::string("publish_start returned ") + code_name(publish.started));
    end(client);
    run_for([&] {
        client.scan();
        publish.scan();
    },
            ACK_TIMEOUT_MS + 5000, stats);

    EXPECT(publish.codes.size() == 1 && publish.codes[0] == OPENPLC_MQTT_ERR_CONNECTION_LOST,
           "the publish reported " + code_names(publish.codes) + " instead of OPENPLC_MQTT_ERR_CONNECTION_LOST alone");
    EXPECT(!reported(publish.codes, OPENPLC_MQTT_ERR_ACK_TIMEOUT), "the publish reported a later ACK_TIMEOUT");

    client.enable = true;
    EXPECT(connect(client, 120000), "MQTT_CLIENT did not connect again: " + code_names(client.codes));
    run_for([&] { client.scan(); }, 15000, stats);
    EXPECT(b->connections.size() >= 2, "the broker saw no second connection");
    EXPECT(publishes(*b, 2).empty(), "the in-flight publish was sent again after reconnecting");
}

/**
 * TC59: "p1" started on a connection that cannot carry it fails with NOT_CONNECTED and never reaches the broker in
 * the next 60 s of client1 connected. With `wired`, CLIENT is client1's CONNECTION while the broker refuses it;
 * otherwise client1 is connected and CLIENT is left unbound, the slot 0 of an MQTT_CONNECTION nobody set.
 */
void tc59_not_connected(bool wired)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    Stats stats;
    if (wired)
    {
        b.mode = REFUSE;
        client.enable = true;
        run_for([&] { client.scan(); }, 2000, stats);
    }
    else
    {
        EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    }
    const MqttClient unbound;
    MqttPublish publish;
    pass([&] {
        client.scan();
        publish.start(wired ? client : unbound, TOPIC, "p1", 1, false);
        publish.scan();
    });

    const bool refused_at_once = publish.started == OPENPLC_MQTT_ERR_NOT_CONNECTED ||
                                 (publish.codes.size() == 1 && publish.codes[0] == OPENPLC_MQTT_ERR_NOT_CONNECTED);
    EXPECT(refused_at_once, std::string("the publish while not connected gave ") + code_name(publish.started) + " / " +
                                code_names(publish.codes));
    b.mode = ACCEPT;
    EXPECT(connect(client), "MQTT_CLIENT did not connect once the broker started: " + code_names(client.codes));
    run_for([&] {
        client.scan();
        publish.scan();
    },
            60000, stats);
    EXPECT(packets_of(b, 3).empty(), "the publish refused while not connected reached the broker later");
}

}

HARNESS_TEST(tc55_qos1_one_message_busy_then_done)
{
    BrokerScript script;
    script.puback_delay_ms = SCAN_MS;
    MqttClient client;
    Peer *b = connected_broker(client, script);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    const std::string payload = "{\"temp\":21.5,\"run\":true}";
    MqttPublish publish;
    Stats stats;
    pass([&] {
        client.scan();
        publish.start(client, TOPIC, payload, 1, false);
        publish.scan();
    });
    passes(20, [&] {
        client.scan();
        publish.scan();
    },
           stats);

    EXPECT(publish.started == OPENPLC_MQTT_ERR_OK, std::string("publish_start returned ") + code_name(publish.started));
    const std::vector<Packet> sent = publishes(*b, 1);
    EXPECT(sent.size() == 1, "the broker got " + std::to_string(sent.size()) + " PUBLISH packets, not one");
    const PublishInfo info = parse_publish(sent[0]);
    EXPECT(info.topic == TOPIC, "the message went to \"" + info.topic + "\"");
    EXPECT(info.payload == payload, "the payload arrived as \"" + info.payload + "\"");
    EXPECT(info.qos == 1 && !info.retain, "the message was not QoS 1 without retain");
    EXPECT(publish.states == "BD", "MQTT_PUBLISH went through \"" + publish.states + "\", not BUSY then DONE");
}

HARNESS_TEST(publish_qos0_retain)
{
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttPublish publish;
    pass([&] {
        client.scan();
        publish.start(client, TOPIC, "kept", 0, true);
        publish.scan();
    });
    settle(client, publish, 1000);

    const std::vector<Packet> sent = publishes(*b, 1);
    EXPECT(sent.size() == 1, "the broker got " + std::to_string(sent.size()) + " PUBLISH packets, not one");
    const PublishInfo info = parse_publish(sent[0]);
    EXPECT(info.qos == 0 && info.retain, "the message was not QoS 0 with retain");
    EXPECT(info.payload == "kept", "the payload arrived as \"" + info.payload + "\"");
    EXPECT(publish.status.done && !publish.status.error, "MQTT_PUBLISH did not end DONE: " + code_names(publish.codes));
}

HARNESS_TEST(publish_partial_send_continues_from_cursor)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    b.tx_room_per_pass = 7;
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected at 7 bytes a pass: " + code_names(client.codes));
    std::string payload;
    for (int i = 0; i < 200; i++)
        payload.push_back((char)('a' + i % 26));
    MqttPublish publish;
    pass([&] {
        client.scan();
        publish.start(client, TOPIC, payload, 1, false);
        publish.scan();
    });
    settle(client, publish, 5000);

    const std::vector<Packet> sent = publishes(b, 1);
    EXPECT(sent.size() == 1, "the broker got " + std::to_string(sent.size()) + " PUBLISH packets, not one");
    EXPECT(parse_publish(sent[0]).payload == payload, "the payload sent 7 bytes a pass arrived changed");
    EXPECT(publish.status.done && !publish.status.error, "MQTT_PUBLISH did not end DONE: " + code_names(publish.codes));
}

HARNESS_ROW(tc59_publish_not_connected_never_sent_later, broker_stopped_client_wired)
{
    tc59_not_connected(true);
}

HARNESS_ROW(tc59_publish_not_connected_never_sent_later, client_connected_client_unbound)
{
    tc59_not_connected(false);
}

HARNESS_TEST(publish_ack_timeout)
{
    BrokerScript script;
    script.puback = false;
    MqttClient client;
    Peer *b = connected_broker(client, script);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttPublish publish;
    const uint64_t started_ms = now_ms();
    pass([&] {
        client.scan();
        publish.start(client, TOPIC, "unacked", 1, false);
        publish.scan();
    });
    settle(client, publish, ACK_TIMEOUT_MS + 2000);
    const uint64_t after_ms = now_ms() - started_ms;

    EXPECT(publish.codes.size() == 1 && publish.codes[0] == OPENPLC_MQTT_ERR_ACK_TIMEOUT,
           "the unacknowledged publish reported " + code_names(publish.codes));
    EXPECT(after_ms >= ACK_TIMEOUT_MS && after_ms <= ACK_TIMEOUT_MS + 3 * SCAN_MS,
           "ACK_TIMEOUT came " + std::to_string(after_ms) + " ms after the publish, not at 10 s");
}

HARNESS_ROW(td25_inflight_publish_ends_connection_lost, broker_drops_connection)
{
    BrokerScript script;
    script.drop_on_publish = true;
    td25_in_flight(script, [](MqttClient &) {});
}

HARNESS_ROW(td25_inflight_publish_ends_connection_lost, program_disables_client)
{
    BrokerScript script;
    script.puback = false;
    td25_in_flight(script, [](MqttClient &client) { client.enable = false; });
}

/**
 * A publish that ended unread stays readable while a job whose end was read can be taken: "a" ends unpolled, three
 * publishes are read to DONE, and a fifth one on the four jobs of the connection takes a read job.
 */
HARNESS_TEST(publish_recycles_a_read_job_before_an_unread_one)
{
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    Stats stats;
    MqttPublish unread;
    pass([&] {
        client.scan();
        unread.start(client, TOPIC, "a", 0, false);
    });
    EXPECT(unread.started == OPENPLC_MQTT_ERR_OK, std::string("publish_start of \"a\" returned ") +
                                                      code_name(unread.started));
    run_for([&] { client.scan(); }, 1000, stats);
    EXPECT(publishes(*b, 1).size() == 1, "\"a\" did not reach the broker before the next publishes");

    MqttPublish read[3];
    for (MqttPublish &publish : read)
    {
        pass([&] {
            client.scan();
            publish.start(client, TOPIC, "read", 0, false);
            publish.scan();
        });
        settle(client, publish, 1000);
        EXPECT(publish.status.done && !publish.status.error,
               "a publish polled to its end did not end DONE: " + code_names(publish.codes));
    }

    MqttPublish fifth;
    pass([&] {
        client.scan();
        fifth.start(client, TOPIC, "fifth", 0, false);
    });
    EXPECT(fifth.started == OPENPLC_MQTT_ERR_OK, std::string("the fifth publish_start returned ") +
                                                     code_name(fifth.started));

    unread.scan();
    EXPECT(unread.status.done && !unread.status.error,
           "\"a\" ended unread and was polled after the fifth publish started: " + code_names(unread.codes) +
               " instead of DONE");
}
