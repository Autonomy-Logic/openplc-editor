// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
subscribe_test.cpp - MQTT_SUBSCRIBE and MQTT_UNSUBSCRIBE on bare metal with
the class S profile (one connection, two subscriptions, queue depth 1, 256-byte
payloads): a wildcard subscription hands over the payload and the actual topic
for one call (TC56), filters match by level, an over-long message is refused
with TOO_LONG and never cut, on publish and on receive (TC57), each over-long
message received in one hold is reported by one poll and then cleared, a queue
overflow after an over-long message does not replace its TOO_LONG, an unsubscribe
drops its subscription, an unsubscribe the connection has no free job for
gets LIMIT_REACHED, and a topic filter over the text limit is refused with
TOO_LONG on subscribe and unsubscribe, never sent. Built for the ENC28J60
branch twice: with the class S profile (client environment), which runs the
tests above, and with the class L profile (client_l environment), which runs
only the row that needs a second connection: a one-scan disable after an
unsubscribe, re-enabled onto another slot, ends the old subscription with
CONNECTION_LOST. The scripted broker is 10.0.0.5:1883.
*/

#include "harness.h"
#include "mqtt_config.h"

using namespace harness;

namespace {

/** Largest payload of the class S profile, in bytes. */
const size_t CLASS_S_MAX_PAYLOAD = 256;

/** Longest text of the class S profile, topics included, in characters. */
const size_t CLASS_S_MAX_STRING = 254;

/** Messages a subscription of the class S profile queues, in messages. */
const size_t CLASS_S_QUEUE_DEPTH = 1;

/** Connects `client` to the broker 10.0.0.5:1883; the broker, or nullptr when the client never connected. */
Peer *connected_broker(MqttClient &client)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    return connect(client) ? &b : nullptr;
}

#if MQTT_MAX_CONNECTIONS == 1
/** Runs passes with `client` and every subscription in `subs` scanned, each reading, for `ms` of harness time. */
void read_for(MqttClient &client, const std::vector<MqttSubscribe *> &subs, uint32_t ms)
{
    Stats stats;
    run_for([&] {
        client.scan();
        for (MqttSubscribe *sub : subs)
            sub->scan();
    },
            ms, stats);
}

/** Unsubscribe starts tried before giving up on finding the connection's job limit. */
const size_t MAX_UNSUBSCRIBE_STARTS = 64;

/** A well-formed topic filter of `length` characters: "plant/" and then 't' up to the length. */
std::string filter_of(size_t length)
{
    return "plant/" + std::string(length - 6, 't');
}

/** The payloads of `messages`, in order, comma separated, for failure messages. */
std::string payloads(const std::vector<Message> &messages)
{
    std::string out;
    for (const Message &m : messages)
        out += (out.empty() ? "" : ", ") + m.topic + "=" + m.payload.substr(0, 16);
    return out.empty() ? "none" : out;
}
#endif

}

#if MQTT_MAX_CONNECTIONS == 1
HARNESS_TEST(tc56_wildcard_reads_payload_and_actual_topic)
{
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 1), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));
    const std::vector<Packet> subscribes = packets_of(*b, 8);
    EXPECT(subscribes.size() == 1, "the broker got " + std::to_string(subscribes.size()) + " SUBSCRIBE packets, not one");
    const SubscribeInfo info = parse_subscribe(subscribes[0]);
    EXPECT(info.valid && info.filters == std::vector<std::string>{"plant/+/cmd"} &&
               info.qos == std::vector<uint8_t>{1},
           "the SUBSCRIBE does not carry plant/+/cmd at QoS 1");

    broker_publish(*b, "plant/line2/cmd", "start", 1, 7);
    uint32_t received_calls = 0;
    Stats stats;
    run_for([&] {
        client.scan();
        sub.scan();
        if (sub.received)
            received_calls++;
    },
            1000, stats);

    EXPECT(received_calls == 1, "RECEIVED was TRUE for " + std::to_string(received_calls) + " calls, not one");
    EXPECT(sub.messages.size() == 1 && sub.messages[0].payload == "start",
           "MQTT_SUBSCRIBE handed over " + payloads(sub.messages) + ", not PAYLOAD \"start\"");
    EXPECT(sub.messages[0].topic == "plant/line2/cmd",
           "TOPIC is \"" + sub.messages[0].topic + "\", not the actual topic plant/line2/cmd");
}

HARNESS_TEST(tc56_filters_match_by_level)
{
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe plus;
    MqttSubscribe hash;
    EXPECT(subscribe(client, plus, "plant/+/cmd", 0), "plant/+/cmd never became active: " + code_names(plus.codes));
    EXPECT(subscribe(client, hash, "plant/line1/#", 0), "plant/line1/# never became active: " + code_names(hash.codes));

    broker_publish(*b, "plant/line2/cmd", "a");
    broker_publish(*b, "plant/line1/x/y", "b");
    broker_publish(*b, "plant/a/b/cmd", "c");
    broker_publish(*b, "factory/line1/cmd", "d");
    broker_publish(*b, "plant/line3/cmd", "e");
    read_for(client, {&plus, &hash}, 2000);

    EXPECT(plus.messages.size() == 2 && plus.messages[0].payload == "a" && plus.messages[1].payload == "e",
           "plant/+/cmd received " + payloads(plus.messages) + ", not plant/line2/cmd and plant/line3/cmd only");
    EXPECT(hash.messages.size() == 1 && hash.messages[0].payload == "b",
           "plant/line1/# received " + payloads(hash.messages) + ", not plant/line1/x/y only");
    EXPECT(plus.status.lost_count == 0 && hash.status.lost_count == 0,
           "a message was counted lost, so an unmatched topic reached a queue");
}

HARNESS_TEST(tc57_publish_over_max_payload_too_long_sends_nothing)
{
    EXPECT(MQTT_MAX_PAYLOAD == CLASS_S_MAX_PAYLOAD && MQTT_STRING_LEN == CLASS_S_MAX_STRING,
           "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    Stats stats;

    MqttPublish too_long;
    pass([&] {
        client.scan();
        too_long.start(client, "plant/line1/state", std::string(CLASS_S_MAX_PAYLOAD + 1, 'x'), 1, false);
        too_long.scan();
    });
    run_for([&] {
        client.scan();
        too_long.scan();
    },
            1000, stats);
    const bool refused = too_long.started == OPENPLC_MQTT_ERR_TOO_LONG ||
                         (too_long.codes.size() == 1 && too_long.codes[0] == OPENPLC_MQTT_ERR_TOO_LONG);
    EXPECT(refused, std::string("the 257-character publish gave ") + code_name(too_long.started) + " / " +
                        code_names(too_long.codes) + ", not OPENPLC_MQTT_ERR_TOO_LONG");
    EXPECT(publishes(*b, 1).empty(), "the broker received a PUBLISH of the 257-character payload");

    const std::string long_topic(CLASS_S_MAX_STRING + 1, 't');
    MqttPublish topic_too_long;
    pass([&] {
        client.scan();
        topic_too_long.start(client, long_topic.c_str(), "p1", 1, false);
        topic_too_long.scan();
    });
    run_for([&] {
        client.scan();
        topic_too_long.scan();
    },
            1000, stats);
    const bool topic_refused = topic_too_long.started == OPENPLC_MQTT_ERR_TOO_LONG ||
                               (topic_too_long.codes.size() == 1 && topic_too_long.codes[0] == OPENPLC_MQTT_ERR_TOO_LONG);
    EXPECT(topic_refused, std::string("the publish of \"p1\" to a 255-character topic gave ") +
                              code_name(topic_too_long.started) + " / " + code_names(topic_too_long.codes) +
                              ", not OPENPLC_MQTT_ERR_TOO_LONG");
    EXPECT(publishes(*b, 1).empty(), "the broker received a PUBLISH of \"p1\" to the 255-character topic");

    MqttPublish at_max;
    pass([&] {
        client.scan();
        at_max.start(client, "plant/line1/state", std::string(CLASS_S_MAX_PAYLOAD, 'y'), 1, false);
        at_max.scan();
    });
    run_until([&] {
        client.scan();
        at_max.scan();
    },
              [&] { return at_max.status.done || at_max.status.error; }, 2000, stats);
    const std::vector<Packet> sent = publishes(*b, 1);
    EXPECT(sent.size() == 1 && parse_publish(sent[0]).payload == std::string(CLASS_S_MAX_PAYLOAD, 'y'),
           "the 256-character publish did not reach the broker whole");
}

HARNESS_TEST(tc57_receive_over_max_payload_refused_never_stored)
{
    EXPECT(MQTT_MAX_PAYLOAD == CLASS_S_MAX_PAYLOAD, "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/line1/cmd", 1), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD + 1, 'x'), 1, 1);
    Stats stats;
    run_until([&] {
        client.scan();
        sub.scan();
    },
              [&] { return reported(sub.codes, OPENPLC_MQTT_ERR_TOO_LONG); }, 1000, stats);
    EXPECT(reported(sub.codes, OPENPLC_MQTT_ERR_TOO_LONG) && sub.status.last_error_code == OPENPLC_MQTT_ERR_TOO_LONG,
           "MQTT_SUBSCRIBE reported " + code_names(sub.codes) + ", not OPENPLC_MQTT_ERR_TOO_LONG");
    read_for(client, {&sub}, 500);
    EXPECT(sub.messages.empty(), "the program read " + payloads(sub.messages) + ": part of the message was stored");

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD, 'y'), 1, 2);
    run_until([&] {
        client.scan();
        sub.scan();
    },
              [&] { return !sub.messages.empty(); }, 1000, stats);
    EXPECT(sub.messages.size() == 1 && sub.messages[0].payload == std::string(CLASS_S_MAX_PAYLOAD, 'y'),
           "the 256-byte message on the same connection did not arrive whole");
    EXPECT(client.status.connected && b->connections.size() == 1 && !b->connections[0].closed_by_client,
           "the connection did not stay open");
}

HARNESS_ROW(tc57_receive_over_max_payload, each_refusal_of_a_hold_reported_once)
{
    EXPECT(MQTT_MAX_PAYLOAD == CLASS_S_MAX_PAYLOAD, "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/line1/cmd", 1), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    uint32_t too_long_scans = 0;
    const std::function<void()> scan = [&] {
        client.scan();
        sub.scan();
        if (sub.returned == OPENPLC_MQTT_ERR_TOO_LONG)
            too_long_scans++;
    };
    const std::function<bool()> answered = [&] { return sub.returned != OPENPLC_MQTT_ERR_OK; };
    Stats stats;

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD + 1, 'x'), 1, 1);
    run_until(scan, answered, 1000, stats);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_TOO_LONG,
           std::string("for the first 257-byte message the subscription poll answered ") + code_name(sub.returned) +
               ", not OPENPLC_MQTT_ERR_TOO_LONG");
    pass(scan);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_OK && sub.status.subscribed,
           std::string("the poll after the one that reported the first 257-byte message answered ") +
               code_name(sub.returned) + (sub.status.subscribed ? "" : " with SUBSCRIBED FALSE") +
               ", not OK with SUBSCRIBED TRUE: TOO_LONG stayed latched");

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD + 1, 'z'), 1, 2);
    run_until(scan, answered, 1000, stats);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_TOO_LONG,
           std::string("for the second 257-byte message of the hold the subscription poll answered ") +
               code_name(sub.returned) + ", not OPENPLC_MQTT_ERR_TOO_LONG");
    pass(scan);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_OK && sub.status.subscribed,
           std::string("the poll after the one that reported the second 257-byte message answered ") +
               code_name(sub.returned) + (sub.status.subscribed ? "" : " with SUBSCRIBED FALSE") +
               ", not OK with SUBSCRIBED TRUE: TOO_LONG stayed latched");

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD, 'y'), 1, 3);
    run_until(scan, [&] { return !sub.messages.empty(); }, 1000, stats);
    EXPECT(sub.messages.size() == 1 && sub.messages[0].payload == std::string(CLASS_S_MAX_PAYLOAD, 'y'),
           "the 256-byte message after the two refusals did not arrive whole: " + payloads(sub.messages));
    EXPECT(too_long_scans == 2, std::to_string(too_long_scans) +
                                    " scans had the subscription poll answer OPENPLC_MQTT_ERR_TOO_LONG, not one per "
                                    "257-byte message (two)");
}

HARNESS_ROW(tc57_receive_over_max_payload, too_long_kept_over_a_later_overflow)
{
    EXPECT(MQTT_MAX_PAYLOAD == CLASS_S_MAX_PAYLOAD && MQTT_QUEUE_DEPTH == CLASS_S_QUEUE_DEPTH,
           "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/line1/cmd", 1), "MQTT_SUBSCRIBE never reported subscribed: " + code_names(sub.codes));

    broker_publish(*b, "plant/line1/cmd", std::string(CLASS_S_MAX_PAYLOAD + 1, 'x'), 1, 1);
    broker_publish(*b, "plant/line1/cmd", "one", 1, 2);
    broker_publish(*b, "plant/line1/cmd", "two", 1, 3);
    Stats stats;
    EXPECT(run_until([&] { client.scan(); },
                     [&] { return pubacked(*b, 1, 1) && pubacked(*b, 1, 2) && pubacked(*b, 1, 3); }, 2000, stats),
           "the broker did not get a PUBACK for each of the 257-byte, \"one\" and \"two\" messages");

    const std::function<void()> scan = [&] {
        client.scan();
        sub.scan(false);
    };
    pass(scan);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_TOO_LONG && sub.status.lost_count == 1,
           std::string("the first poll after a 257-byte message and then an overflow answered ") +
               code_name(sub.returned) + " with LOST_COUNT " + std::to_string(sub.status.lost_count) +
               ", not OPENPLC_MQTT_ERR_TOO_LONG with LOST_COUNT 1: the overflow replaced the pending TOO_LONG");
    pass(scan);
    EXPECT(sub.returned == OPENPLC_MQTT_ERR_OK,
           std::string("the poll after the one that reported TOO_LONG answered ") + code_name(sub.returned) +
               ", not OK");
}

HARNESS_ROW(unsubscribe, drops_the_subscription)
{
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe dropped;
    MqttSubscribe kept;
    EXPECT(subscribe(client, dropped, "plant/line1/cmd", 1), "plant/line1/cmd never became active");
    EXPECT(subscribe(client, kept, "plant/line2/cmd", 0), "plant/line2/cmd never became active");

    MqttUnsubscribe unsubscribe;
    pass([&] {
        client.scan();
        unsubscribe.start(client, "plant/line1/cmd");
        unsubscribe.scan();
    });
    Stats stats;
    run_until([&] {
        client.scan();
        unsubscribe.scan();
        dropped.scan();
        kept.scan();
    },
              [&] { return unsubscribe.status.done || unsubscribe.status.error; }, 2000, stats);

    EXPECT(unsubscribe.started == OPENPLC_MQTT_ERR_OK,
           std::string("unsubscribe_start returned ") + code_name(unsubscribe.started));
    EXPECT(unsubscribe.states == "BD", "MQTT_UNSUBSCRIBE went through \"" + unsubscribe.states + "\", not BUSY then DONE");
    const std::vector<Packet> unsubscribes = packets_of(*b, 10);
    EXPECT(unsubscribes.size() == 1 &&
               parse_subscribe(unsubscribes[0]).filters == std::vector<std::string>{"plant/line1/cmd"},
           "the broker did not get one UNSUBSCRIBE of plant/line1/cmd");
    EXPECT(!dropped.status.subscribed, "the dropped subscription still reports SUBSCRIBED");

    broker_publish(*b, "plant/line1/cmd", "after");
    broker_publish(*b, "plant/line2/cmd", "barrier");
    read_for(client, {&dropped, &kept}, 1000);
    EXPECT(kept.messages.size() == 1 && kept.messages[0].payload == "barrier", "the kept subscription stopped receiving");
    Message left;
    EXPECT(dropped.messages.empty() && dropped.pop(left) == 0, "a message reached the dropped subscription");
}

HARNESS_ROW(unsubscribe, no_free_job_limit_reached)
{
    BrokerScript script;
    script.unsuback = false;
    Peer &b = broker(10, 0, 0, 5, 1883, script);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));

    std::vector<MqttUnsubscribe> jobs(MAX_UNSUBSCRIBE_STARTS);
    size_t started = 0;
    while (started < jobs.size())
    {
        MqttUnsubscribe &job = jobs[started];
        pass([&] {
            client.scan();
            job.start(client, "plant/line1/cmd");
        });
        if (job.started != OPENPLC_MQTT_ERR_OK)
            break;
        started++;
    }

    EXPECT(started > 0, std::string("the first unsubscribe_start returned ") + code_name(jobs[0].started));
    EXPECT(started < jobs.size(), "unsubscribe_start never ran out of jobs in " + std::to_string(jobs.size()) + " starts");
    EXPECT(jobs[started].started == OPENPLC_MQTT_ERR_LIMIT_REACHED,
           "the unsubscribe with no free job got " + std::string(code_name(jobs[started].started)) +
               ", not LIMIT_REACHED");
    Stats stats;
    run_for([&] {
        client.scan();
        for (size_t i = 0; i < started; i++)
            jobs[i].scan();
    },
            500, stats);
    for (size_t i = 0; i < started; i++)
        EXPECT(jobs[i].status.busy && !jobs[i].status.error,
               "unsubscribe " + std::to_string(i + 1) + " in flight went through \"" + jobs[i].states + "\"");
    EXPECT(client.status.connected && b.connections.size() == 1 && !b.connections[0].closed_by_client,
           "the connection did not stay open: " + code_names(client.codes));
}

HARNESS_ROW(filter_over_max_string_too_long_never_sent, subscribe)
{
    EXPECT(MQTT_STRING_LEN == CLASS_S_MAX_STRING, "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));

    MqttSubscribe too_long;
    pass([&] {
        client.scan();
        too_long.start(client, filter_of(CLASS_S_MAX_STRING + 1), 1);
        too_long.scan();
    });
    EXPECT(too_long.started == OPENPLC_MQTT_ERR_TOO_LONG,
           std::string("subscribe_start with a 255-character filter returned ") + code_name(too_long.started) +
               ", not OPENPLC_MQTT_ERR_TOO_LONG");
    read_for(client, {&too_long}, 500);
    EXPECT(packets_of(*b, 8).empty(), "the broker received a SUBSCRIBE of the 255-character filter");

    MqttSubscribe at_max;
    EXPECT(subscribe(client, at_max, filter_of(CLASS_S_MAX_STRING), 1),
           "the 254-character filter never became active: " + code_names(at_max.codes));
    const std::vector<Packet> sent = packets_of(*b, 8);
    EXPECT(sent.size() == 1 &&
               parse_subscribe(sent[0]).filters == std::vector<std::string>{filter_of(CLASS_S_MAX_STRING)},
           "the broker did not get one SUBSCRIBE of the 254-character filter");
}

HARNESS_ROW(filter_over_max_string_too_long_never_sent, unsubscribe)
{
    EXPECT(MQTT_STRING_LEN == CLASS_S_MAX_STRING, "this program is not built with the class S profile");
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    Stats stats;

    MqttUnsubscribe too_long;
    pass([&] {
        client.scan();
        too_long.start(client, filter_of(CLASS_S_MAX_STRING + 1));
        too_long.scan();
    });
    EXPECT(too_long.started == OPENPLC_MQTT_ERR_TOO_LONG,
           std::string("unsubscribe_start with a 255-character filter returned ") + code_name(too_long.started) +
               ", not OPENPLC_MQTT_ERR_TOO_LONG");
    run_for([&] {
        client.scan();
        too_long.scan();
    },
            500, stats);
    EXPECT(packets_of(*b, 10).empty(), "the broker received an UNSUBSCRIBE of the 255-character filter");

    MqttUnsubscribe at_max;
    pass([&] {
        client.scan();
        at_max.start(client, filter_of(CLASS_S_MAX_STRING));
        at_max.scan();
    });
    run_until([&] {
        client.scan();
        at_max.scan();
    },
              [&] { return at_max.status.done || at_max.status.error; }, 2000, stats);
    EXPECT(at_max.started == OPENPLC_MQTT_ERR_OK && at_max.status.done && !at_max.status.error,
           std::string("the unsubscribe of the 254-character filter returned ") + code_name(at_max.started) +
               " and went through \"" + at_max.states + "\"");
    const std::vector<Packet> sent = packets_of(*b, 10);
    EXPECT(sent.size() == 1 &&
               parse_subscribe(sent[0]).filters == std::vector<std::string>{filter_of(CLASS_S_MAX_STRING)},
           "the broker did not get one UNSUBSCRIBE of the 254-character filter");
}
#endif

#if MQTT_MAX_CONNECTIONS >= 2
HARNESS_ROW(unsubscribe, then_disable_onto_another_slot_ends_it_with_connection_lost)
{
    const std::string filter = "plant/line1/cmd";
    MqttClient client;
    Peer *b = connected_broker(client);
    EXPECT(b != nullptr, "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe held;
    EXPECT(subscribe(client, held, filter, 1), "plant/line1/cmd never became active: " + code_names(held.codes));

    MqttUnsubscribe unsubscribe;
    pass([&] {
        client.scan();
        unsubscribe.start(client, filter);
        unsubscribe.scan();
    });
    Stats stats;
    run_until([&] {
        client.scan();
        unsubscribe.scan();
        held.scan(false);
    },
              [&] { return unsubscribe.status.done || unsubscribe.status.error; }, 2000, stats);
    EXPECT(unsubscribe.status.done, "MQTT_UNSUBSCRIBE went through \"" + unsubscribe.states + "\", not BUSY then DONE");
    pass([&] {
        client.scan();
        held.scan(false);
    });
    EXPECT(held.returned == OPENPLC_MQTT_ERR_OK && !held.status.subscribed,
           std::string("after the UNSUBACK the subscription poll answered ") + code_name(held.returned) +
               (held.status.subscribed ? " with SUBSCRIBED TRUE" : "") + ", not OK with SUBSCRIBED FALSE");

    const uint8_t old_slot = held.slot;
    pass([&] {
        client.enable = false;
        client.scan();
        client.enable = true;
        client.scan();
    });
    EXPECT(client.slot != 0 && client.slot != old_slot,
           "the re-enable claimed slot " + std::to_string(client.slot) + ", not a slot other than " +
               std::to_string(old_slot) + ": " + code_name(client.returned));

    pass([&] {
        client.scan();
        held.scan(false);
    });
    EXPECT(held.returned == OPENPLC_MQTT_ERR_CONNECTION_LOST,
           std::string("after slot ") + std::to_string(old_slot) + " closed, the old handle answered " +
               code_name(held.returned) + ", not OPENPLC_MQTT_ERR_CONNECTION_LOST");

    EXPECT(connect(client), "MQTT_CLIENT never connected again on slot " + std::to_string(client.slot) + ": " +
                                code_names(client.codes));
    MqttSubscribe again;
    EXPECT(subscribe(client, again, filter, 1),
           "the new subscribe of plant/line1/cmd never became active: " + code_names(again.codes));
    EXPECT(again.slot == client.slot && again.slot != old_slot,
           "the new subscription is on slot " + std::to_string(again.slot) + ", not on the new slot " +
               std::to_string(client.slot));
    EXPECT(b->connections.size() == 2 && subscribed_on(*b, 2, filter),
           "the broker did not get a SUBSCRIBE of plant/line1/cmd on the new connection");
}
#endif
