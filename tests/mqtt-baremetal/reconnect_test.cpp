// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
reconnect_test.cpp - the bare-metal client over harness time: the reconnection
backoff and the subscriptions restored after it (TC66), the 10 s acknowledgement
bound, requests in flight when the connection drops or is disabled (TD25), and a
QoS 0 publish after a drop that left bytes unsent.
*/

#include "harness.h"

using namespace harness;

namespace {

const uint32_t ACK_TIMEOUT_MS = 10000;

/** Delays between the attempts after a failure: 1, 2, 4, 8 and 16 s, then every 30 s. */
const std::vector<uint32_t> BACKOFF_MS = {1000, 2000, 4000, 8000, 16000, 30000, 30000};

/** Runs passes with `client` and every subscription in `subs` scanned, none reading, for `ms` of harness time. */
void idle_for(MqttClient &client, const std::vector<MqttSubscribe *> &subs, uint32_t ms)
{
    Stats stats;
    run_for([&] {
        client.scan();
        for (MqttSubscribe *sub : subs)
            sub->scan(false);
    },
            ms, stats);
}

/** Runs passes like idle_for() until `done()` holds or `max_ms` pass; true when it held. */
bool idle_until(MqttClient &client, const std::vector<MqttSubscribe *> &subs, const std::function<bool()> &done,
                uint32_t max_ms)
{
    Stats stats;
    return run_until([&] {
        client.scan();
        for (MqttSubscribe *sub : subs)
            sub->scan(false);
    },
                     done, max_ms, stats);
}

/** The broker ends the current connection now; it accepts the next attempt unless its mode says otherwise. */
void drop(Peer &b)
{
    b.close_at_us = now_us();
}

/**
 * Empty when the attempts of `p` after `from_ms` come `delays` apart, the first `delays[0]` after `from_ms`, each at
 * most two scans late; otherwise what came instead.
 */
std::string off_schedule(const Peer &p, uint64_t from_ms, const std::vector<uint32_t> &delays)
{
    std::vector<uint64_t> after;
    for (uint64_t at : p.attempt_ms)
    {
        if (at > from_ms)
            after.push_back(at);
    }
    bool on = after.size() >= delays.size();
    uint64_t previous = from_ms;
    for (size_t i = 0; on && i < delays.size(); i++)
    {
        const uint64_t gap = after[i] - previous;
        on = gap >= delays[i] && gap <= delays[i] + 2 * SCAN_MS;
        previous = after[i];
    }
    if (on)
        return "";
    std::string seen;
    for (uint64_t at : after)
        seen += (seen.empty() ? "" : ", ") + std::to_string(at - from_ms);
    return "attempts came at " + (seen.empty() ? std::string("none") : seen) + " ms";
}

/** TC66: the schedule from the first attempt, failed by `refuse`, and again from 1 s once a connection reaches CONNACK. */
void backoff_from_first_attempt(const std::function<void(Peer &)> &refuse, const std::function<void(Peer &)> &accept)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    refuse(b);
    MqttClient client;
    client.enable = true;
    idle_until(client, {}, [&] { return b.attempts >= 1; }, 1000);
    EXPECT(b.attempts == 1, "MQTT_CLIENT made no first attempt");
    const uint64_t first_ms = b.attempt_ms[0];
    idle_for(client, {}, 91000 + 500);
    const std::string schedule = off_schedule(b, first_ms, BACKOFF_MS);
    EXPECT(schedule.empty(), "after the first attempt failed, " + schedule +
                                 " after it, not at 1000, 3000, 7000, 15000, 31000, 61000 and 91000");
    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected to a broker that refused it");

    accept(b);
    EXPECT(idle_until(client, {}, [&] { return client.status.connected; }, 31000),
           "MQTT_CLIENT did not connect once the broker accepted");
    b.mode = REFUSE;
    const uint64_t lost_ms = now_ms();
    drop(b);
    idle_for(client, {}, 3000 + 500);
    const std::string restarted = off_schedule(b, lost_ms, {1000, 2000});
    EXPECT(restarted.empty(), "after a connection reached CONNACK and was lost, " + restarted +
                                  " after the loss, not at 1000 and 3000");
}

/**
 * Whether an ACK_TIMEOUT a scan saw `now_ms() - sent_ms` after the request reached the broker came at 10 s: the scan
 * reads the state of the pass before it, so the code shows two scans after the pass that set it, at most two late.
 */
bool at_ack_timeout(uint64_t sent_ms)
{
    const uint64_t after_ms = now_ms() - sent_ms;
    return after_ms >= ACK_TIMEOUT_MS && after_ms <= ACK_TIMEOUT_MS + 4 * SCAN_MS;
}

/** TD25: a SUBACK withheld for 10 s after the SUBSCRIBE of `filter` on connection `connection` ends it with ACK_TIMEOUT. */
void ends_at_ack_timeout(Peer &b, size_t connection, const std::string &filter, MqttClient &client,
                         MqttSubscribe &sub, const std::vector<MqttSubscribe *> &others)
{
    std::vector<MqttSubscribe *> all = others;
    all.push_back(&sub);
    EXPECT(idle_until(client, all, [&] { return subscribed_on(b, connection, filter); }, 5000),
           "the SUBSCRIBE of " + filter + " never reached the broker");
    const uint64_t sent_ms = filter_sent_ms(b, connection, 8, filter);
    idle_until(client, all, [&] { return reported(sub.codes, OPENPLC_MQTT_ERR_ACK_TIMEOUT); }, ACK_TIMEOUT_MS + 2000);

    EXPECT(reported(sub.codes, OPENPLC_MQTT_ERR_ACK_TIMEOUT) &&
               sub.status.last_error_code == OPENPLC_MQTT_ERR_ACK_TIMEOUT,
           filter + " reported " + code_names(sub.codes) + ", not OPENPLC_MQTT_ERR_ACK_TIMEOUT");
    EXPECT(at_ack_timeout(sent_ms),
           "ACK_TIMEOUT came " + std::to_string(now_ms() - sent_ms) + " ms after the SUBSCRIBE, not at 10 s");
    EXPECT(!sub.status.subscribed, filter + " reports SUBSCRIBED after its ACK_TIMEOUT");
}

/** Drops the connection, waits for the next one to connect, and runs `settle_ms` more; true when it connected. */
bool drop_and_reconnect(Peer &b, MqttClient &client, const std::vector<MqttSubscribe *> &subs, uint32_t settle_ms)
{
    const size_t before = b.connections.size();
    drop(b);
    const bool back = idle_until(client, subs, [&] {
        return b.connections.size() > before && client.status.connected;
    },
                                 10000);
    idle_for(client, subs, settle_ms);
    return back;
}

/** The broker, the client and the requests of a TD25 in-flight case. */
struct InFlight
{
    Peer *b = nullptr;
    MqttClient client;
    MqttSubscribe active;
    MqttSubscribe leaving;
    MqttSubscribe pending;
    MqttUnsubscribe unsubscribe;
};

/**
 * TD25: a subscribe of plant/line2/cmd and an unsubscribe of plant/line3/cmd are in flight, their acknowledgements
 * withheld, when `end` ends the connection; both end with CONNECTION_LOST long before 10 s.
 */
void in_flight_ends_connection_lost(InFlight &f, const std::function<void(InFlight &)> &end)
{
    f.b = &broker(10, 0, 0, 5, 1883);
    Peer &b = *f.b;
    EXPECT(connect(f.client), "MQTT_CLIENT never connected: " + code_names(f.client.codes));
    EXPECT(subscribe(f.client, f.active, "plant/line1/cmd", 1), "plant/line1/cmd never became active");
    EXPECT(subscribe(f.client, f.leaving, "plant/line3/cmd", 1), "plant/line3/cmd never became active");
    broker_publish(b, "plant/line1/cmd", "queued");
    const std::vector<MqttSubscribe *> subs = {&f.active, &f.leaving, &f.pending};
    idle_for(f.client, subs, 200);

    b.script.suback = false;
    b.script.unsuback = false;
    pass([&] {
        f.client.scan();
        f.pending.start(f.client, "plant/line2/cmd", 1);
        f.unsubscribe.start(f.client, "plant/line3/cmd");
        f.unsubscribe.scan();
    });
    EXPECT(idle_until(f.client, subs, [&] {
        return subscribed_on(b, 1, "plant/line2/cmd") && unsubscribed_on(b, 1, "plant/line3/cmd");
    },
                      2000),
           "the SUBSCRIBE and the UNSUBSCRIBE never reached the broker");

    end(f);
    Stats stats;
    run_until([&] {
        f.client.scan();
        for (MqttSubscribe *sub : subs)
            sub->scan(false);
        f.unsubscribe.scan();
    },
              [&] { return reported(f.pending.codes, OPENPLC_MQTT_ERR_CONNECTION_LOST) && !f.unsubscribe.status.busy; },
              1000, stats);

    EXPECT(reported(f.pending.codes, OPENPLC_MQTT_ERR_CONNECTION_LOST) &&
               f.pending.status.last_error_code == OPENPLC_MQTT_ERR_CONNECTION_LOST && !f.pending.status.subscribed,
           "the subscribe in flight reported " + code_names(f.pending.codes) + ", not OPENPLC_MQTT_ERR_CONNECTION_LOST");
    EXPECT(f.unsubscribe.status.error && f.unsubscribe.codes.size() == 1 &&
               f.unsubscribe.codes[0] == OPENPLC_MQTT_ERR_CONNECTION_LOST,
           "the unsubscribe in flight reported " + code_names(f.unsubscribe.codes) +
               ", not OPENPLC_MQTT_ERR_CONNECTION_LOST alone");
}

}

HARNESS_TEST(tc66_reconnects_on_backoff_and_restores_subscription)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 1), "plant/+/cmd never became active");
    broker_publish(b, "plant/line1/cmd", "queued", 1, 1);
    idle_for(client, {&sub}, 200);

    const uint64_t stopped_ms = now_ms();
    b.mode = REFUSE;
    drop(b);
    bool back = false;
    bool subscribed_while_down = false;
    int popped_while_down = 0;
    Message queued;
    Stats stats;
    run_until([&] {
        if (!back && now_ms() >= stopped_ms + 90000)
        {
            b.mode = ACCEPT;
            back = true;
        }
        client.scan();
        sub.scan(false);
        if (client.status.connected)
            return;
        subscribed_while_down = subscribed_while_down || sub.status.subscribed;
        if (popped_while_down == 0 && now_ms() >= stopped_ms + 5000)
            popped_while_down = sub.pop(queued);
    },
              [&] { return back && client.status.connected; }, 95000, stats);

    EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_CONNECTION_LOST),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not the connection lost");
    EXPECT(!subscribed_while_down, "MQTT_SUBSCRIBE reported SUBSCRIBED while the broker was down");
    EXPECT(popped_while_down == 1 && queued.payload == "queued",
           "the message queued before the loss was not readable during it (receive_pop gave " +
               std::to_string(popped_while_down) + ")");
    const std::string schedule = off_schedule(b, stopped_ms, BACKOFF_MS);
    EXPECT(schedule.empty(), schedule + " after the broker stopped, not at 1000, 3000, 7000, 15000, 31000, 61000 and 91000");
    EXPECT(client.status.connected, "MQTT_CLIENT did not connect at the attempt after the broker came back");

    EXPECT(idle_until(client, {&sub}, [&] { return subscribed_on(b, 2, "plant/+/cmd") && sub.status.subscribed; }, 2000),
           "plant/+/cmd was not subscribed again on the new connection with no program action");
    broker_publish(b, "plant/line2/cmd", "stop", 1, 9);
    run_until([&] {
        client.scan();
        sub.scan();
    },
              [&] { return !sub.messages.empty(); }, 2000, stats);
    EXPECT(sub.messages.size() == 1 && sub.messages[0].topic == "plant/line2/cmd" && sub.messages[0].payload == "stop",
           "\"stop\" on plant/line2/cmd was not read through the original subscription");
}

HARNESS_ROW(tc66_backoff_covers_every_failure, first_attempt_refused)
{
    backoff_from_first_attempt([](Peer &b) { b.mode = REFUSE; }, [](Peer &b) { b.mode = ACCEPT; });
}

HARNESS_ROW(tc66_backoff_covers_every_failure, connack_refused)
{
    backoff_from_first_attempt([](Peer &b) { b.script.connack_rc = 3; }, [](Peer &b) { b.script.connack_rc = 0; });
}

HARNESS_TEST(tc66_refused_restore_ends_subscription)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 1), "plant/+/cmd never became active");

    b.script.suback_rc = 0x80;
    EXPECT(drop_and_reconnect(b, client, {&sub}, 1000), "MQTT_CLIENT did not connect again after the drop");
    EXPECT(subscribed_on(b, 2, "plant/+/cmd"), "plant/+/cmd was not restored on the new connection");
    EXPECT(reported(sub.codes, OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED) && !sub.status.subscribed,
           "the refused restore reported " + code_names(sub.codes) + ", not OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED");

    b.script.suback_rc = -1;
    EXPECT(drop_and_reconnect(b, client, {&sub}, 2000), "MQTT_CLIENT did not connect a third time");
    EXPECT(!subscribed_on(b, 3, "plant/+/cmd"), "the subscription ended by the refused restore was restored again");
}

HARNESS_ROW(td25_no_ack_ends_with_ack_timeout, subscribe)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe active;
    EXPECT(subscribe(client, active, "plant/line1/cmd", 1), "plant/line1/cmd never became active");

    b.script.suback = false;
    MqttSubscribe unanswered;
    pass([&] {
        client.scan();
        unanswered.start(client, "plant/line2/cmd", 1);
        unanswered.scan(false);
    });
    ends_at_ack_timeout(b, 1, "plant/line2/cmd", client, unanswered, {&active});

    b.script.suback = true;
    EXPECT(drop_and_reconnect(b, client, {&active, &unanswered}, 2000), "MQTT_CLIENT did not connect again");
    EXPECT(subscribed_on(b, 2, "plant/line1/cmd"), "the active subscription was not restored");
    EXPECT(!subscribed_on(b, 2, "plant/line2/cmd"), "the timed-out subscribe was restored");
}

HARNESS_ROW(td25_no_ack_ends_with_ack_timeout, unsubscribe)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe active;
    EXPECT(subscribe(client, active, "plant/line1/cmd", 1), "plant/line1/cmd never became active");

    b.script.unsuback = false;
    MqttUnsubscribe unsubscribe;
    pass([&] {
        client.scan();
        unsubscribe.start(client, "plant/line1/cmd");
        unsubscribe.scan();
    });
    Stats stats;
    const bool sent = run_until([&] {
        client.scan();
        unsubscribe.scan();
    },
                                [&] { return unsubscribed_on(b, 1, "plant/line1/cmd"); }, 5000, stats);
    EXPECT(sent, "the UNSUBSCRIBE never reached the broker");
    const uint64_t sent_ms = filter_sent_ms(b, 1, 10, "plant/line1/cmd");
    run_until([&] {
        client.scan();
        unsubscribe.scan();
    },
              [&] { return !unsubscribe.status.busy; }, ACK_TIMEOUT_MS + 2000, stats);

    EXPECT(unsubscribe.status.error && unsubscribe.codes.size() == 1 &&
               unsubscribe.codes[0] == OPENPLC_MQTT_ERR_ACK_TIMEOUT,
           "MQTT_UNSUBSCRIBE reported " + code_names(unsubscribe.codes) + ", not OPENPLC_MQTT_ERR_ACK_TIMEOUT");
    EXPECT(at_ack_timeout(sent_ms),
           "ACK_TIMEOUT came " + std::to_string(now_ms() - sent_ms) + " ms after the UNSUBSCRIBE, not at 10 s");
}

HARNESS_ROW(td25_no_ack_ends_with_ack_timeout, restore)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    MqttSubscribe sub;
    EXPECT(subscribe(client, sub, "plant/+/cmd", 1), "plant/+/cmd never became active");

    b.script.suback = false;
    EXPECT(drop_and_reconnect(b, client, {&sub}, 0), "MQTT_CLIENT did not connect again after the drop");
    ends_at_ack_timeout(b, 2, "plant/+/cmd", client, sub, {});

    b.script.suback = true;
    EXPECT(drop_and_reconnect(b, client, {&sub}, 2000), "MQTT_CLIENT did not connect a third time");
    EXPECT(!subscribed_on(b, 3, "plant/+/cmd"), "the subscription ended by the restore's ACK_TIMEOUT was restored again");
}

HARNESS_ROW(td25_in_flight_ends_connection_lost, broker_drops_connection)
{
    InFlight f;
    in_flight_ends_connection_lost(f, [](InFlight &g) { drop(*g.b); });
    if (failed())
        return;
    Peer &b = *f.b;
    b.script.suback = true;
    b.script.unsuback = true;
    const std::vector<MqttSubscribe *> subs = {&f.active, &f.leaving, &f.pending};
    EXPECT(idle_until(f.client, subs, [&] { return b.connections.size() >= 2 && f.client.status.connected; }, 10000),
           "MQTT_CLIENT did not connect again after the drop");
    idle_for(f.client, subs, 2000);
    EXPECT(subscribed_on(b, 2, "plant/line1/cmd") && f.active.status.subscribed,
           "the active subscription was not restored on the new connection");
    EXPECT(!subscribed_on(b, 2, "plant/line2/cmd"), "the subscribe in flight was sent again");
    EXPECT(!unsubscribed_on(b, 2, "plant/line3/cmd"), "the unsubscribe in flight was sent again");
}

HARNESS_ROW(td25_in_flight_ends_connection_lost, program_disables_client)
{
    InFlight f;
    in_flight_ends_connection_lost(f, [](InFlight &g) { g.client.enable = false; });
    if (failed())
        return;
    Peer &b = *f.b;
    EXPECT(f.active.status.last_error_code == OPENPLC_MQTT_ERR_CONNECTION_LOST && !f.active.status.subscribed,
           "the active subscription reported " + code_names(f.active.codes) + " after the disable, not CONNECTION_LOST");
    Message left;
    EXPECT(f.active.pop(left) == 0, "the active subscription's queue was not emptied by the disable");

    b.script.suback = true;
    b.script.unsuback = true;
    EXPECT(connect(f.client), "MQTT_CLIENT did not connect when the program enabled it again");
    idle_for(f.client, {&f.active, &f.leaving, &f.pending}, 2000);
    EXPECT(!subscribed_on(b, 2, "plant/line1/cmd") && !f.active.status.subscribed,
           "a subscription came back with no new rising edge of EXECUTE");
}

/**
 * A drop with the bytes of QoS 0 publish "a" still unsent ends "a" with CONNECTION_LOST; after the reconnection, QoS 0
 * publish "b" ends DONE once its bytes are written, not BUSY until ACK_TIMEOUT.
 */
HARNESS_TEST(qos0_publish_after_drop_with_bytes_unsent_ends_done)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT never connected: " + code_names(client.codes));
    Stats stats;

    b.tx_room = 0;
    MqttPublish unsent;
    pass([&] {
        client.scan();
        unsent.start(client, "plant/line1/state", "a", 0, false);
        unsent.scan();
    });
    EXPECT(unsent.started == OPENPLC_MQTT_ERR_OK, std::string("publish_start of \"a\" returned ") +
                                                      code_name(unsent.started));
    passes(3, [&] {
        client.scan();
        unsent.scan();
    },
           stats);
    EXPECT(unsent.status.busy && publishes(b, 1).empty(), "\"a\" left the client before the drop: " + unsent.states);

    drop(b);
    run_until([&] {
        client.scan();
        unsent.scan();
    },
              [&] { return !unsent.status.busy; }, 1000, stats);
    EXPECT(unsent.codes.size() == 1 && unsent.codes[0] == OPENPLC_MQTT_ERR_CONNECTION_LOST && !unsent.status.done,
           "\"a\", dropped unsent, reported " + code_names(unsent.codes) + " (states " + unsent.states +
               "), not OPENPLC_MQTT_ERR_CONNECTION_LOST alone");

    b.tx_room = SIZE_MAX;
    EXPECT(idle_until(client, {}, [&] { return b.connections.size() >= 2 && client.status.connected; }, 10000),
           "MQTT_CLIENT did not connect again after the drop: " + code_names(client.codes));
    MqttPublish after;
    const uint64_t started_ms = now_ms();
    pass([&] {
        client.scan();
        after.start(client, "plant/line1/state", "b", 0, false);
        after.scan();
    });
    EXPECT(after.started == OPENPLC_MQTT_ERR_OK, std::string("publish_start of \"b\" returned ") +
                                                     code_name(after.started));
    run_until([&] {
        client.scan();
        after.scan();
    },
              [&] { return after.status.done || after.status.error; }, ACK_TIMEOUT_MS + 2000, stats);
    const uint64_t after_ms = now_ms() - started_ms;

    const std::vector<Packet> sent = publishes(b, 2);
    EXPECT(sent.size() == 1 && parse_publish(sent[0]).payload == "b",
           "the broker got " + std::to_string(sent.size()) + " PUBLISH packets on the new connection, not \"b\" alone");
    EXPECT(after.status.done && !after.status.error && !reported(after.codes, OPENPLC_MQTT_ERR_ACK_TIMEOUT),
           "\"b\", written in full after the reconnection, reported " + code_names(after.codes) + " (states " +
               after.states + ") after " + std::to_string(after_ms) + " ms instead of DONE");
    EXPECT(after_ms <= 2000, "\"b\" ended DONE " + std::to_string(after_ms) + " ms after its start, not within 2 s");
}
