// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
send_some_test.cpp - bm_net::Connection::send_some on the zero-wait socket
branches (C10): it takes what the stack has room for, 0 when there is none,
and -1 once the peer reset the connection. Built twice, for the lwIP
environment (ESP32) and the mbed environment (Portenta, Giga); the CLIENT and
W5X00 branches are covered in client_test.cpp and w5x00_test.cpp.
*/

#include "baremetal_net.h"
#include "harness.h"

using namespace harness;

#if BM_NET_CONNECT == BM_NET_CONNECT_LWIP
#define SEND_SOME_TEST send_some_lwip
#elif BM_NET_CONNECT == BM_NET_CONNECT_MBED
#define SEND_SOME_TEST send_some_mbed
#else
#error "send_some_test.cpp is built for the lwIP and mbed environments only"
#endif

/** HARNESS_TEST with the name expanded first, so the test registers as send_some_lwip or send_some_mbed. */
#define HARNESS_TEST_EXPANDED(name) HARNESS_TEST(name)

HARNESS_TEST_EXPANDED(SEND_SOME_TEST)
{
    Peer &slave = peer(192, 168, 1, 60, 502);
    slave.tx_room = 5;
    bm_net::Connection connection;
    EXPECT(connection.start(slave.ip, slave.port, 500), "the connection could not start");
    for (int i = 0; i < 3 && connection.poll() == bm_net::BM_CONN_PENDING; i++)
        advance_ms(SCAN_MS);
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "the connection to an accepting peer did not connect");
    uint8_t bytes[12];
    for (size_t i = 0; i < sizeof bytes; i++)
        bytes[i] = (uint8_t)(0x50 + i);

    const auto taken = connection.send_some(bytes, sizeof bytes);
    EXPECT(taken == 5, "send_some took " + std::to_string((long)taken) + " bytes with room for 5");
    EXPECT(slave.connections.back().received == std::vector<uint8_t>(bytes, bytes + 5),
           "the peer did not get the first 5 bytes, in order");
    const auto none = connection.send_some(bytes + 5, sizeof bytes - 5);
    EXPECT(none == 0, "send_some returned " + std::to_string((long)none) + " when the stack would block");
    EXPECT(connection.poll() == bm_net::BM_CONN_CONNECTED, "a send that would block ended the connection");

    slave.tx_room = SIZE_MAX;
    slave.close_at_us = now_us();
    const auto lost = connection.send_some(bytes + 5, sizeof bytes - 5);
    EXPECT(lost == -1, "send_some returned " + std::to_string((long)lost) + " after the peer reset the connection");
}
