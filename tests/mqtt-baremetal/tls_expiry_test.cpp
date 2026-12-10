// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
tls_expiry_test.cpp - TC78: the computer build with TLS checks the broker
certificate's expiry against the build time of project_certs.h, 2026-06-01
00:00:00 UTC, and never its start date. MQTT_CLIENT is set as in TC70 (TLS at
its default, CA "plant-ca"); each recording TLS server at 127.0.0.1 presents a
certificate of the per-run PKI issued by Plant CA 2026. Built for the lwIP
environment with the TLS profile, the worker inline and the 2026-06-01 build
time.
*/

#include "harness.h"
#include "tls/tls_peer.h"

using namespace harness;

namespace {

const uint16_t TLS_PORT = 8883;

/** TC78: a broker presenting `profile` makes MQTT_CLIENT report connected (`connects`) or "certificate invalid". */
void tc78(const char *profile, bool connects)
{
    TlsPeerOptions options;
    options.profile = profile;
    Peer &b = tls_broker(127, 0, 0, 1, TLS_PORT, options);
    MqttClient client;
    client.set_broker("127.0.0.1");
    client.set_port(TLS_PORT);
    client.set_tls(true);
    client.set_ca_cert("plant-ca");
    client.enable = true;
    Stats stats;
    run_until([&] { client.scan(); },
              [&] { return client.status.connected || reported(client.codes, OPENPLC_MQTT_ERR_CERT_INVALID); }, 10000,
              stats);

    if (connects)
    {
        EXPECT(client.status.connected, "MQTT_CLIENT reported " + code_names(client.codes) +
                                            ", not connected, for a broker presenting " + profile);
        return;
    }
    EXPECT(reported(client.codes, OPENPLC_MQTT_ERR_CERT_INVALID),
           "MQTT_CLIENT reported " + code_names(client.codes) + ", not certificate invalid, for " + profile);
    EXPECT(!client.ever_connected, "MQTT_CLIENT reported connected to a broker presenting " + std::string(profile));
    EXPECT(application_bytes(b) == 0, "the server got application data before the broker was verified");
}

}

HARNESS_ROW(tc78_expiry_against_build_time, valid_until_2026_05_31)
{
    tc78("server-until-2026-05-31", false);
}

HARNESS_ROW(tc78_expiry_against_build_time, valid_until_2026_06_30)
{
    tc78("server-until-2026-06-30", true);
}

HARNESS_ROW(tc78_expiry_against_build_time, valid_from_2026_07_01)
{
    tc78("server-from-2026-07-01", true);
}
