// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
netsocket/TCPSocket.h for the host harness: mbed's TCP socket over scripted
peers. In non-blocking mode connect() answers IN_PROGRESS, then ALREADY until
the peer answers, then IS_CONNECTED (or NO_CONNECTION when refused); send()
takes at most what the peer has room for and answers WOULD_BLOCK when there is
none; recv() answers WOULD_BLOCK when nothing is due and 0 at end of stream.
*/

#ifndef MQTT_BM_MBED_TCP_SOCKET_H
#define MQTT_BM_MBED_TCP_SOCKET_H

#include <stddef.h>
#include <stdint.h>

#include "netsocket/NetworkInterface.h"
#include "netsocket/SocketAddress.h"

namespace harness {
struct Peer;
}

/** One TCP socket. */
class TCPSocket
{
public:
    TCPSocket();
    nsapi_error_t open(NetworkInterface *stack);
    void set_blocking(bool blocking);
    nsapi_error_t connect(const SocketAddress &address);
    nsapi_size_or_error_t send(const void *data, nsapi_size_t size);
    nsapi_size_or_error_t recv(void *data, nsapi_size_t size);
    nsapi_error_t close();

private:
    bool open_;
    bool blocking_;
    bool started_;
    bool refused_;
    uint64_t until_us_;
    harness::Peer *peer_;
};

#endif
