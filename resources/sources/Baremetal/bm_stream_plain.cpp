// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "bm_stream.h"

#if MQTT_ENABLED

#include "baremetal_net.h"

#if BM_NET_CLOSE_WAITS
#error "MQTT: this board's network library waits when it closes a connection, so it cannot run the MQTT client"
#endif

namespace bm_stream {

namespace {

/** A Transport over one bm_net::Connection, with no encryption. */
class PlainTransport : public Transport
{
public:
    OpenResult open(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms) override
    {
        if (!bm_net::link_up())
            return OPEN_FAILED;
        if (!bm_net::claim_connect())
            return OPEN_DENIED;
#if BM_NET_CONNECT == BM_NET_CONNECT_CLIENT
        if (timeout_ms > BM_NET_CONNECT_HOLD_MAX_MS)
            timeout_ms = BM_NET_CONNECT_HOLD_MAX_MS;
#endif
        return conn_.start(ip, port, timeout_ms) ? OPEN_STARTED : OPEN_FAILED;
    }

    StreamState poll() override
    {
        switch (conn_.poll())
        {
            case bm_net::BM_CONN_PENDING:
                return STREAM_CONNECTING;
            case bm_net::BM_CONN_CONNECTED:
                return STREAM_OPEN;
            case bm_net::BM_CONN_FAILED:
                return STREAM_FAILED;
            default:
                return STREAM_CLOSED;
        }
    }

    int32_t read(uint8_t* buf, size_t cap) override { return conn_.read(buf, cap); }

    int32_t send_some(const uint8_t* buf, size_t len) override { return conn_.send_some(buf, len); }

    void close() override { conn_.close(); }

private:
    bm_net::Connection conn_;
};

PlainTransport g_plain[MQTT_MAX_CONNECTIONS];

}

Transport& plain(uint8_t index)
{
    return g_plain[index];
}

void device_mac(uint8_t mac[6])
{
    bm_net::mac_address(mac);
}

}

#endif
