// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
tls_test.cpp - SEC08 on a dual-core ESP32 TLS build, in harness time: the
board verifies the broker against the CA the program names from the project
list, by the IPv4 address it dials (IP SAN only) and against the build time of
project_certs.h, 2026-12-07 12:00:00 UTC, and sends no MQTT CONNECT before the
broker is verified (TC70, TC71 TLS rows, AS-ED-04); a TLS connection over
MQTT_MAX_TLS_CONNECTIONS gets the limit code (TC65 TLS row). The project list
holds "plant-ca" (Plant CA 2026) and "line-ca" (Line CA 2026) of the per-run
PKI, and "broken-ca", a CERTIFICATE block whose bytes are not DER; each
recording TLS server listens at 127.0.0.1, the address the rows call 10.0.0.5.
Built for the lwIP environment with the TLS profile of the harness, the class L
dual-core profile of Nano ESP32 and ESP32-S3 (2 connections, both may use TLS),
and the worker inline.
*/

#include <stdio.h>

#include "harness.h"
#include "mqtt_config.h"
#include "tls/tls_peer.h"

using namespace harness;

namespace {

const uint16_t TLS_PORT = 8883;
const char *USERNAME = "plc01";
const char *PASSWORD_MARKER = "Mq-marker-ED04";
/** The protocol name field that opens every MQTT 3.1.1 CONNECT, as it would cross the wire in clear. */
const std::string CONNECT_IN_CLEAR("\x00\x04MQTT", 6);

/** MQTT_CLIENT as AS-ED-04 enables it: TLS at its default, broker 127.0.0.1:`port`, CA `ca`, user plc01. */
void set_as_ed_04(MqttClient &client, uint16_t port, const char *ca)
{
    client.set_broker("127.0.0.1");
    client.set_port(port);
    client.set_tls(true);
    client.set_ca_cert(ca);
    client.set_credentials(USERNAME, PASSWORD_MARKER);
}

/** `version` as 0xNNNN, for messages. */
std::string hex(int version)
{
    char text[16];
    snprintf(text, sizeof text, "0x%04X", (unsigned)version);
    return text;
}

/**
 * The broker presents `profile` (or stays silent); MQTT_CLIENT, set as AS-ED-04 with CA "plant-ca", must end with
 * `expected` within `max_ms`, never report connected, and the server must get no application data and no CONNECT,
 * on the wire or decrypted.
 */
void refused_before_connect(const char *profile, openplc_mqtt_err expected, uint32_t max_ms, bool silent = false)
{
    TlsPeerOptions options;
    options.profile = profile;
    options.silent = silent;
    Peer &b = tls_broker(127, 0, 0, 1, TLS_PORT, options);
    MqttClient client;
    set_as_ed_04(client, TLS_PORT, "plant-ca");
    client.enable = true;
    Stats stats;
    run_until([&] { client.scan(); }, [&] { return reported(client.codes, expected); }, max_ms, stats);

    EXPECT(reported(client.codes, expected), "MQTT_CLIENT reported " + code_names(client.codes) + ", not " +
                                                 code_name(expected) + ", for a broker presenting " + profile);
    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected to a broker presenting " + std::string(profile));
    Lock lock;
    EXPECT(b.attempts >= 1, "MQTT_CLIENT never reached the TLS server");
    EXPECT(application_bytes(b) == 0, "the server got " + std::to_string(application_bytes(b)) +
                                          " bytes of application data before the broker was verified");
    EXPECT(packets_of(b, 1).empty(), "the server received an MQTT CONNECT packet");
    EXPECT(!wire_contains(b, CONNECT_IN_CLEAR) && !wire_contains(b, PASSWORD_MARKER),
           "an MQTT CONNECT crossed the wire in clear");
}

/** MQTT_CLIENT set as AS-ED-04, changed by `change`, must end with `expected` and never reach the broker while enabled. */
void refused_before_any_byte(const std::function<void(MqttClient &)> &change, openplc_mqtt_err expected)
{
    Peer &b = tls_broker(127, 0, 0, 1, TLS_PORT, TlsPeerOptions());
    MqttClient client;
    set_as_ed_04(client, TLS_PORT, "plant-ca");
    change(client);
    client.enable = true;
    Stats stats;
    run_for([&] { client.scan(); }, 10000, stats);

    EXPECT(reported(client.codes, expected),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not " + code_name(expected));
    Lock lock;
    EXPECT(b.attempts == 0, "MQTT_CLIENT reached the broker " + std::to_string(b.attempts) +
                                " time(s) in 10 s; the refusal must come before any byte and not be retried");
}

}

HARNESS_TEST(tc70_tls_connects_with_the_named_ca)
{
    Peer &b = tls_broker(127, 0, 0, 1, TLS_PORT, TlsPeerOptions());
    MqttClient client;
    set_as_ed_04(client, TLS_PORT, "plant-ca");
    EXPECT(connect(client, 30000), "MQTT_CLIENT never reported connected over TLS: " + code_names(client.codes));

    const std::vector<TlsConnectionRecord> records = tls_records(b);
    EXPECT(records.size() == 1 && records[0].handshake_done, "the TLS server completed no handshake");
    EXPECT(records[0].version >= 0x0303,
           "the connection negotiated protocol version " + hex(records[0].version) + ", below TLS 1.2");
    Lock lock;
    const std::vector<Packet> connects = packets_of(b, 1);
    EXPECT(connects.size() == 1, "the server decrypted " + std::to_string(connects.size()) + " CONNECT packets, not 1");
    const ConnectInfo info = parse_connect(connects[0]);
    EXPECT(info.valid && info.username == USERNAME && info.password == PASSWORD_MARKER,
           "the CONNECT does not carry username plc01 and the password as given");
    EXPECT(!wire_contains(b, CONNECT_IN_CLEAR) && !wire_contains(b, PASSWORD_MARKER),
           "the CONNECT crossed the wire in clear");
}

HARNESS_ROW(tls_refused_before_connect, expired_on_2026_01_01)
{
    refused_before_connect("server-expired", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, for_other_plant_local_and_another_address)
{
    refused_before_connect("server-other-ip", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, issued_by_line_ca_listed_but_not_named)
{
    refused_before_connect("server-line-ca", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, self_signed_copying_plant_ca_names)
{
    refused_before_connect("server-self-signed", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, intermediate_expired_before_build_time)
{
    refused_before_connect("server-intermediate", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, address_only_in_common_name)
{
    refused_before_connect("server-cn-only", OPENPLC_MQTT_ERR_CERT_INVALID, 10000);
}

HARNESS_ROW(tls_refused_before_connect, handshake_running_at_connect_timeout)
{
    refused_before_connect("server-ok", OPENPLC_MQTT_ERR_BROKER_UNREACHABLE, 12000, true);
}

HARNESS_ROW(tls_refused_before_any_byte, empty_ca_name)
{
    refused_before_any_byte([](MqttClient &client) { client.set_ca_cert(""); }, OPENPLC_MQTT_ERR_CERT_INVALID);
}

HARNESS_ROW(tls_refused_before_any_byte, ca_not_listed)
{
    refused_before_any_byte([](MqttClient &client) { client.set_ca_cert("old-ca"); },
                            OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN);
}

HARNESS_ROW(tls_refused_before_any_byte, ca_mbedtls_cannot_parse)
{
    refused_before_any_byte([](MqttClient &client) { client.set_ca_cert("broken-ca"); }, OPENPLC_MQTT_ERR_CERT_INVALID);
}

HARNESS_ROW(tls_refused_before_any_byte, ca_name_over_the_text_limit)
{
    static const std::string over_limit(MQTT_STRING_LEN + 1, 'c');
    refused_before_any_byte([](MqttClient &client) { client.set_ca_cert(over_limit.c_str()); },
                            OPENPLC_MQTT_ERR_TOO_LONG);
}

HARNESS_ROW(tls_refused_before_any_byte, client_certificate_with_tls)
{
    refused_before_any_byte([](MqttClient &client) { client.set_client_cert("plc01-cert"); },
                            OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET);
}

HARNESS_TEST(tc65_tls_connection_over_the_limit_gets_the_limit_code)
{
    EXPECT(MQTT_MAX_TLS_CONNECTIONS == 2 && MQTT_MAX_CONNECTIONS == 2,
           "this program is not built with the harness TLS profile (class L: 2 connections, both may use TLS)");
    Peer &first = tls_broker(127, 0, 0, 1, 8883, TlsPeerOptions());
    Peer &second = tls_broker(127, 0, 0, 1, 8884, TlsPeerOptions());
    Peer &third = tls_broker(127, 0, 0, 1, 8885, TlsPeerOptions());
    MqttClient a;
    MqttClient b;
    MqttClient c;
    set_as_ed_04(a, 8883, "plant-ca");
    set_as_ed_04(b, 8884, "plant-ca");
    set_as_ed_04(c, 8885, "plant-ca");
    a.enable = true;
    b.enable = true;
    Stats stats;
    EXPECT(run_until([&] {
        a.scan();
        b.scan();
    },
                     [&] { return a.status.connected && b.status.connected; }, 30000, stats),
           "the first two TLS clients never both reported connected: " + code_names(a.codes) + " / " +
               code_names(b.codes));

    c.enable = true;
    run_for([&] {
        a.scan();
        b.scan();
        c.scan();
    },
            5000, stats);

    EXPECT(c.returned == OPENPLC_MQTT_ERR_LIMIT_REACHED || reported(c.codes, OPENPLC_MQTT_ERR_LIMIT_REACHED),
           "the third TLS client reported " + code_names(c.codes) + ", not the limit code");
    EXPECT(a.status.connected && b.status.connected, "a TLS client under the limit stopped reporting connected");
    Lock lock;
    EXPECT(third.attempts == 0, "the TLS connection over the limit reached its broker");
    EXPECT(first.connections.size() == 1 && second.connections.size() == 1,
           "a TLS connection under the limit was dropped and opened again");
}
