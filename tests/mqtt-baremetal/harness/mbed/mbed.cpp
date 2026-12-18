// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "Ethernet.h"
#include "netsocket/TCPSocket.h"

#include <string.h>

#include <algorithm>

#include "harness.h"

EthernetClass Ethernet;

void EthernetClass::MACAddress(uint8_t *mac)
{
    const uint8_t fixed[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x04};
    memcpy(mac, fixed, sizeof fixed);
}

TCPSocket::TCPSocket()
    : open_(false), blocking_(true), started_(false), refused_(false), until_us_(0), peer_(nullptr)
{
}

nsapi_error_t TCPSocket::open(NetworkInterface *stack)
{
    if (stack == nullptr)
        return NSAPI_ERROR_PARAMETER;
    open_ = true;
    blocking_ = true;
    started_ = false;
    refused_ = false;
    peer_ = nullptr;
    return NSAPI_ERROR_OK;
}

void TCPSocket::set_blocking(bool blocking)
{
    blocking_ = blocking;
}

nsapi_error_t TCPSocket::connect(const SocketAddress &address)
{
    if (!open_)
        return NSAPI_ERROR_NO_SOCKET;
    if (!started_)
    {
        started_ = true;
        peer_ = harness::peer_at(address.ip_bytes(), address.get_port());
        const harness::ConnectOutcome outcome = harness::peer_attempt(peer_);
        refused_ = outcome.refused;
        until_us_ = harness::now_us() + (uint64_t)outcome.after_ms * 1000u;
        if (blocking_)
            harness::advance_ms(outcome.after_ms);
    }
    if (refused_)
        return NSAPI_ERROR_NO_CONNECTION;
    if (harness::now_us() < until_us_)
        return NSAPI_ERROR_ALREADY;
    if (!peer_->established)
    {
        harness::peer_established(peer_);
        return NSAPI_ERROR_OK;
    }
    return NSAPI_ERROR_IS_CONNECTED;
}

nsapi_size_or_error_t TCPSocket::send(const void *data, nsapi_size_t size)
{
    if (!open_ || peer_ == nullptr || !peer_->established)
        return NSAPI_ERROR_NO_CONNECTION;
    if (harness::peer_closed(peer_))
        return NSAPI_ERROR_CONNECTION_LOST;
    if (peer_->tx_room == 0)
        return NSAPI_ERROR_WOULD_BLOCK;
    const size_t taken = std::min((size_t)size, peer_->tx_room);
    harness::peer_receive(peer_, (const uint8_t *)data, taken);
    if (peer_->tx_room != SIZE_MAX)
        peer_->tx_room -= taken;
    return (nsapi_size_or_error_t)taken;
}

nsapi_size_or_error_t TCPSocket::recv(void *data, nsapi_size_t size)
{
    if (!open_ || peer_ == nullptr || !peer_->established)
        return NSAPI_ERROR_NO_CONNECTION;
    const size_t got = harness::peer_take(peer_, (uint8_t *)data, size);
    if (got > 0)
        return (nsapi_size_or_error_t)got;
    if (harness::peer_eof(peer_))
        return 0;
    return NSAPI_ERROR_WOULD_BLOCK;
}

nsapi_error_t TCPSocket::close()
{
    if (peer_ != nullptr && peer_->open)
        harness::peer_client_closed(peer_);
    open_ = false;
    started_ = false;
    peer_ = nullptr;
    return NSAPI_ERROR_OK;
}
