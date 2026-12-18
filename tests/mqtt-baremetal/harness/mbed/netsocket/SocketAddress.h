// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/* netsocket/SocketAddress.h for the host harness: an IPv4 address and port. */

#ifndef MQTT_BM_MBED_SOCKET_ADDRESS_H
#define MQTT_BM_MBED_SOCKET_ADDRESS_H

#include <stdint.h>
#include <string.h>

#include "netsocket/NetworkInterface.h"

/** An IP address and port, IPv4 only in the harness. */
class SocketAddress
{
public:
    SocketAddress() : port_(0) { memset(ip_, 0, sizeof ip_); }
    void set_ip_bytes(const void *bytes, nsapi_version_t) { memcpy(ip_, bytes, sizeof ip_); }
    void set_port(uint16_t port) { port_ = port; }
    const uint8_t *ip_bytes() const { return ip_; }
    uint16_t get_port() const { return port_; }

private:
    uint8_t ip_[4];
    uint16_t port_;
};

#endif
