// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
lifecycle_test.cpp - MQTT_CLIENT on bare metal from CONNECT to close: login
(TC69), the refusals made before any byte (TC71), the close when the PLC
stops (TC68) and the password kept out of the debug output (TC73). Built for
the ENC28J60 environment.
*/

#include "harness.h"
#include "openplc.h"

using namespace harness;

namespace {

const char *const PASSWORD = "Mq-pass-184";

/** The first CONNECT the broker received, parsed; invalid when there was none. */
ConnectInfo first_connect(const Peer &b)
{
    const std::vector<Packet> connects = packets_of(b, 1);
    return connects.empty() ? ConnectInfo() : parse_connect(connects[0]);
}

/** TC69 refusal rows: the broker answers CONNACK `rc`; MQTT_CLIENT reports `expected` and never connects. */
void tc69_refused(int rc, openplc_mqtt_err expected)
{
    BrokerScript script;
    script.connack_rc = rc;
    broker(10, 0, 0, 5, 1883, script);
    MqttClient client;
    client.set_credentials("plc01", "wrong-184");
    client.enable = true;
    Stats stats;
    run_until([&] { client.scan(); }, [&] { return !client.codes.empty(); }, 10000, stats);

    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected after CONNACK " + std::to_string(rc));
    EXPECT(client.codes.size() >= 1 && client.codes[0] == expected,
           "CONNACK " + std::to_string(rc) + " gave " + code_names(client.codes) + ", not " + code_name(expected));
}

/** TC71: MQTT_CLIENT set up by `setup` with the password reports `expected` and sends nothing, not even a TCP connect. */
void tc71_refused(const std::function<void(MqttClient &)> &setup, openplc_mqtt_err expected)
{
    Peer &b = broker(10, 0, 0, 66, 1883);
    MqttClient client;
    client.set_broker("10.0.0.66");
    client.set_credentials("plc01", PASSWORD);
    setup(client);
    client.enable = true;
    Stats stats;
    run_for([&] { client.scan(); }, 5000, stats);

    EXPECT(client.codes.size() >= 1 && client.codes[0] == expected,
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not " + code_name(expected));
    EXPECT(b.attempts == 0 && b.connections.empty(), "a connection reached the fake broker");
    EXPECT(packets_of(b, 1).empty(), "the fake broker received a CONNECT packet");
    EXPECT(name_lookups == 0, "the firmware looked a host name up");
    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected");
}

/** TC68: MQTT_CLIENT runs for `run_ms`, then the PLC stops: no socket stays open and no attempt follows. */
void tc68_stop(Peer &b, uint32_t run_ms)
{
    MqttClient client;
    client.enable = true;
    Stats running;
    run_for([&] { client.scan(); }, run_ms, running);
    const uint32_t attempts_before = b.attempts;

    plc_state = PLC_STATE_STOPPED;
    Stats stopped;
    run_for([&] { client.scan(); }, 60000, stopped);

    EXPECT(stopped.max_hold_ms == 0, "a pass after the stop held the loop " + std::to_string(stopped.max_hold_ms) + " ms");
    EXPECT(!b.open, "the device still holds a socket to 10.0.0.5 after the stop");
    EXPECT(b.attempts == attempts_before,
           std::to_string(b.attempts - attempts_before) + " connection attempts reached 10.0.0.5 after the stop");
}

/** TC73: runs MQTT_CLIENT with the password for `run_ms` against `script`; MQTT_LOG writes, never the password. */
void tc73_no_password(const BrokerScript &script, uint32_t run_ms)
{
    broker(10, 0, 0, 5, 1883, script);
    MqttClient client;
    client.set_credentials("plc01", PASSWORD);
    client.enable = true;
    Stats stats;
    run_for([&] { client.scan(); }, run_ms, stats);

    EXPECT(!serial_output.empty(), "MQTT_LOG recorded no line on Serial with MQTT_DEBUG_LOG 1");
    EXPECT(serial_output.find(PASSWORD) == std::string::npos, "the debug output carries the password");
}

}

HARNESS_TEST(tc69_anonymous)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    EXPECT(connect(client), "MQTT_CLIENT did not connect anonymously: " + code_names(client.codes));
    const ConnectInfo info = first_connect(b);

    EXPECT(info.valid, "the CONNECT packet does not parse as MQTT 3.1.1");
    EXPECT(info.protocol == "MQTT" && info.level == 4, "the CONNECT is not MQTT 3.1.1");
    EXPECT(info.clean_session, "the CONNECT does not ask for a clean session");
    EXPECT(info.keep_alive_s == 30, "the CONNECT keep-alive is " + std::to_string(info.keep_alive_s) + " s, not 30");
    EXPECT(info.client_id == "line1-plc", "the CONNECT client ID is \"" + info.client_id + "\"");
    EXPECT(!info.has_username && !info.has_password, "the anonymous CONNECT carries a username or a password");
    EXPECT(!info.will, "the CONNECT carries a Last Will no input asked for");
}

HARNESS_TEST(tc69_password)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    MqttClient client;
    client.set_credentials("plc01", PASSWORD);
    EXPECT(connect(client), "MQTT_CLIENT did not connect with a password: " + code_names(client.codes));
    const ConnectInfo info = first_connect(b);

    EXPECT(info.valid, "the CONNECT packet does not parse as MQTT 3.1.1");
    EXPECT(info.has_username && info.username == "plc01", "the CONNECT username is \"" + info.username + "\"");
    EXPECT(info.has_password && info.password == PASSWORD, "the CONNECT does not carry the password as given");
}

HARNESS_ROW(tc69_connack_refusals, rc1_protocol_version)
{
    tc69_refused(1, OPENPLC_MQTT_ERR_CONNECT_REFUSED);
}

HARNESS_ROW(tc69_connack_refusals, rc2_identifier_rejected)
{
    tc69_refused(2, OPENPLC_MQTT_ERR_CONNECT_REFUSED);
}

HARNESS_ROW(tc69_connack_refusals, rc3_server_unavailable)
{
    tc69_refused(3, OPENPLC_MQTT_ERR_CONNECT_REFUSED);
}

HARNESS_ROW(tc69_connack_refusals, rc4_bad_credentials)
{
    tc69_refused(4, OPENPLC_MQTT_ERR_AUTH_REFUSED);
}

HARNESS_ROW(tc69_connack_refusals, rc5_not_authorized)
{
    tc69_refused(5, OPENPLC_MQTT_ERR_AUTH_REFUSED);
}

HARNESS_ROW(tc71_refusals_before_any_byte, tls_default)
{
    tc71_refused([](MqttClient &client) { client.set_tls(true); }, OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_ROW(tc71_refusals_before_any_byte, client_certificate)
{
    tc71_refused([](MqttClient &client) { client.set_client_cert("plc01-cert"); },
                 OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_ROW(tc71_refusals_before_any_byte, client_key_without_tls)
{
    tc71_refused([](MqttClient &client) { client.set_client_key("plc01-key"); },
                 OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_ROW(tc71_refusals_before_any_byte, host_name)
{
    tc71_refused([](MqttClient &client) { client.set_broker("broker.plant.local"); },
                 OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED);
}

HARNESS_ROW(tc71_refusal_order, client_certificate_before_host_name)
{
    tc71_refused(
        [](MqttClient &client) {
            client.set_client_cert("plc01-cert");
            client.set_broker("broker.plant.local");
        },
        OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_ROW(tc71_refusal_order, tls_before_host_name)
{
    tc71_refused(
        [](MqttClient &client) {
            client.set_tls(true);
            client.set_broker("broker.plant.local");
        },
        OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_ROW(tc68_stop_closes_without_waiting, broker_reachable)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    tc68_stop(b, 2000);
    EXPECT(b.connections.size() == 1 && b.connections[0].closed_by_client,
           "the connection of the stopped program was not closed by the device");
}

HARNESS_ROW(tc68_stop_closes_without_waiting, broker_unreachable)
{
    Peer &b = broker(10, 0, 0, 5, 1883);
    b.mode = PENDING;
    b.connect_ms = 2000;
    tc68_stop(b, 5000);
}

HARNESS_ROW(tc73_no_password_in_debug_output, succeeds)
{
    tc73_no_password(BrokerScript(), 2000);
}

HARNESS_ROW(tc73_no_password_in_debug_output, refused_for_wrong_credentials)
{
    BrokerScript script;
    script.connack_rc = 5;
    tc73_no_password(script, 5000);
}

HARNESS_ROW(tc73_no_password_in_debug_output, lost_and_retried)
{
    BrokerScript script;
    script.close_after_connack_ms = 1000;
    tc73_no_password(script, 10000);
}
