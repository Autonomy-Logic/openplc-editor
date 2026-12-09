// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
w5x00_test.cpp - the BM_NET_CONNECT_W5X00 branch of bm_net::Connection over
the fake W5100 register map: a connect started and polled without waiting, a
refused connect, a receive across the end of the chip's buffer and sends held
to the chip's free size. The chip counts every access outside what it reported
as a violation.
*/

#include <string.h>

#include "Ethernet.h"
#include "baremetal_net.h"
#include "utility/w5100.h"
#include "harness.h"
#include "w5x00_chip.h"

using namespace harness;

namespace {

const uint32_t CONNECT_TIMEOUT_MS = 10000;

/** Polls `connection` once a pass until it leaves PENDING or `max_ms` pass; false when a poll moved harness time. */
bool poll_without_waiting(bm_net::Connection &connection, uint32_t max_ms)
{
    const uint64_t until = now_ms() + max_ms;
    for (;;)
    {
        const uint64_t before = now_us();
        const bm_net::ConnStatus status = connection.poll();
        if (now_us() != before)
            return false;
        if (status != bm_net::BM_CONN_PENDING || now_ms() >= until)
            return true;
        advance_ms(SCAN_MS);
    }
}

/** Starts `connection` to the peer at 10.0.0.5:1883, which accepts at once, and checks it connects. */
bool connect_at_once(bm_net::Connection &connection)
{
    Peer &b = peer(10, 0, 0, 5, 1883);
    return connection.start(b.ip, b.port, CONNECT_TIMEOUT_MS) && poll_without_waiting(connection, 1000) &&
           connection.poll() == bm_net::BM_CONN_CONNECTED;
}

}

HARNESS_TEST(w5x00_connect_pending_then_connected)
{
    w5x00_chip::listen(0, 502);
    for (uint8_t s = 1; s < w5x00_chip::SOCKETS; s++)
        EthernetServer::server_port[s] = 502;
    Peer &b = peer(10, 0, 0, 5, 1883);
    b.mode = PENDING;
    b.connect_ms = 2000;
    bm_net::Connection connection;

    const uint64_t before = now_us();
    EXPECT(connection.start(b.ip, b.port, CONNECT_TIMEOUT_MS), "the connect did not start");
    EXPECT(now_us() == before, "starting the connect held the loop");
    EXPECT(connection.poll() == bm_net::BM_CONN_PENDING, "the connect is not pending while the peer has not answered");
    EXPECT(poll_without_waiting(connection, 5000), "a poll of the pending connect held the loop");
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "the connect did not complete once the peer answered");

    const int s = w5x00_chip::connect_socket();
    EXPECT(s > 0, "the connect took the listening socket 0 or no socket");
    EXPECT(EthernetServer::server_port[s] == 0, "the connected socket is still marked as the library server's");
    EXPECT(w5x00_chip::status(0) == SnSR::LISTEN && EthernetServer::server_port[0] == 502,
           "the listening socket was disturbed");
    EXPECT(w5x00_chip::violations() == 0, w5x00_chip::violation_log());
}

HARNESS_TEST(w5x00_refused)
{
    Peer &b = peer(10, 0, 0, 5, 1883);
    b.mode = REFUSE;
    bm_net::Connection connection;

    const uint64_t before = now_us();
    connection.start(b.ip, b.port, CONNECT_TIMEOUT_MS);
    EXPECT(poll_without_waiting(connection, 1000), "a poll of the refused connect held the loop");
    EXPECT(now_us() - before <= 1000u * (1000u + SCAN_MS), "the refusal was not seen within a second");
    EXPECT(connection.poll() == bm_net::BM_CONN_FAILED, "the refused connect did not fail");
    EXPECT(w5x00_chip::violations() == 0, w5x00_chip::violation_log());
}

HARNESS_TEST(w5x00_receive_wraps_bounded)
{
    w5x00_chip::set_initial_pointers(0, W5100Class::SSIZE - 6);
    bm_net::Connection connection;
    EXPECT(connect_at_once(connection), "the connection did not connect");
    Peer &b = peer(10, 0, 0, 5, 1883);
    uint8_t sent[20];
    for (size_t i = 0; i < sizeof sent; i++)
        sent[i] = (uint8_t)(0x30 + i);
    peer_send(&b, sent, sizeof sent);
    const int s = w5x00_chip::connect_socket();
    EXPECT(s >= 0 && s < w5x00_chip::SOCKETS, "no socket was connected");

    struct
    {
        uint8_t data[8];
        uint8_t canary[8];
    } small;
    memset(&small, 0xEE, sizeof small);
    const int first = connection.read(small.data, sizeof small.data);
    EXPECT(first > 0 && first <= 8, "the first read returned " + std::to_string(first) + " into 8 bytes");
    EXPECT(w5x00_chip::rx_bytes_read((uint8_t)s) <= 8, "the first read took more bytes from the chip than fit in 8");
    for (uint8_t c : small.canary)
        EXPECT(c == 0xEE, "the read wrote past its 8-byte destination");

    std::vector<uint8_t> got(small.data, small.data + first);
    uint8_t rest[64];
    for (int i = 0; i < 4 && got.size() < sizeof sent; i++)
    {
        const int n = connection.read(rest, sizeof rest);
        EXPECT(n >= 0, "a read failed on a live connection");
        got.insert(got.end(), rest, rest + n);
    }
    EXPECT(got == std::vector<uint8_t>(sent, sent + sizeof sent), "the bytes across the buffer end arrived changed");
    EXPECT(connection.read(rest, sizeof rest) == 0, "a read with nothing received returned data or failed");
    EXPECT(w5x00_chip::violations() == 0, w5x00_chip::violation_log());
}

HARNESS_TEST(w5x00_send_bounded_by_tx_free)
{
    w5x00_chip::set_initial_pointers(W5100Class::SSIZE - 4, 0);
    bm_net::Connection connection;
    EXPECT(connect_at_once(connection), "the connection did not connect");
    Peer &b = peer(10, 0, 0, 5, 1883);
    const int socket = w5x00_chip::connect_socket();
    EXPECT(socket >= 0 && socket < w5x00_chip::SOCKETS, "no socket was connected");
    const uint8_t s = (uint8_t)socket;
    uint8_t bytes[30];
    for (size_t i = 0; i < sizeof bytes; i++)
        bytes[i] = (uint8_t)(0x40 + i);

    w5x00_chip::hold_tx_free(s, 10);
    const auto taken = connection.send_some(bytes, sizeof bytes);
    EXPECT(taken == 10, "send_some took " + std::to_string((long)taken) + " bytes with 10 free");
    w5x00_chip::hold_tx_free(s, 10);
    EXPECT(connection.send(bytes + 10, 20) == bm_net::BM_SEND_NO_ROOM, "send of 20 bytes with 10 free was not NO_ROOM");
    EXPECT(b.connections.back().received.size() == 10, "send with no room for the whole buffer sent part of it");

    w5x00_chip::release_tx_free(s);
    const auto rest = connection.send_some(bytes + 10, 20);
    EXPECT(rest == 20, "send_some took " + std::to_string((long)rest) + " bytes with the buffer free");
    EXPECT(b.connections.back().received == std::vector<uint8_t>(bytes, bytes + sizeof bytes),
           "the bytes across the buffer end arrived changed");
    EXPECT(w5x00_chip::violations() == 0, w5x00_chip::violation_log());
}
