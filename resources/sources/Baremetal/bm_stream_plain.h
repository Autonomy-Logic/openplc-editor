// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
bm_stream_plain.h - the plain TCP Transport over one bm_net::Connection

The MQTT client's plain transports are PlainTransport objects; the TLS
transport carries one for its TCP connection.
*/

#ifndef BM_STREAM_PLAIN_H
#define BM_STREAM_PLAIN_H

#include "bm_stream.h"

#if MQTT_ENABLED

#include "baremetal_net.h"

namespace bm_stream {

/** A Transport over one bm_net::Connection, with no encryption. */
class PlainTransport : public Transport
{
public:
    OpenResult open(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms) override;
    StreamState poll() override;
    int32_t read(uint8_t* buf, size_t cap) override;
    int32_t send_some(const uint8_t* buf, size_t len) override;
    void close() override;

    /** The connection under the stream. */
    bm_net::Connection& connection() { return conn_; }

private:
    bm_net::Connection conn_;
};

}

#endif

#endif
