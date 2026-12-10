// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
tls_peer.h - the recording TLS server of the harness

A scripted broker behind a TLS 1.2 server of the pinned host mbedTLS: it
presents a server profile of the per-run PKI (tests/mqtt-tls/pki/generate.mjs,
directory in MQTT_BAREMETAL_PKI), records every byte the client puts on the
wire and, once the handshake is done, hands the decrypted bytes to the broker
script, whose answers it encrypts. It can hold its first handshake flight,
stay silent, or reset each connection once the client has read that flight.
*/

#ifndef MQTT_BM_TLS_PEER_H
#define MQTT_BM_TLS_PEER_H

#include <stdint.h>

#include <string>
#include <vector>

#include "harness.h"

namespace harness {

/** How the recording TLS server behaves. */
struct TlsPeerOptions
{
    /** Server profile of the PKI: `<profile>.crt` (the chain file for server-intermediate) and `<profile>.key`. */
    std::string profile = "server-ok";
    /** Sends its first handshake flight this long after the ClientHello arrived, in ms. */
    uint32_t first_flight_delay_ms = 0;
    /** Never answers the ClientHello. */
    bool silent = false;
    /** Resets each connection once the client has read the server's first flight, before the handshake ends. */
    bool reset_after_first_flight = false;
};

/** What the TLS server saw on one connection. */
struct TlsConnectionRecord
{
    bool client_hello = false;
    bool first_flight_sent = false;
    bool handshake_done = false;
    bool handshake_failed = false;
    /** Negotiated protocol version (0x0303 is TLS 1.2); 0 before the handshake is done. */
    int version = 0;
};

/** Declares a broker at `a.b.c.d:port` behind the recording TLS server. */
Peer &tls_broker(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port, const TlsPeerOptions &options,
                 const BrokerScript &script = BrokerScript());

/** What the TLS server of `p` saw on each of its connections, in order. */
std::vector<TlsConnectionRecord> tls_records(const Peer &p);

/** Whether any connection of `p` carried `needle` on the wire, as the client sent it. */
bool wire_contains(const Peer &p, const std::string &needle);

/** Application bytes the TLS server of `p` decrypted, over every connection. */
size_t application_bytes(const Peer &p);

}

#endif
