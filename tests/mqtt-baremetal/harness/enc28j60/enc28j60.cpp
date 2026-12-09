// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "EthernetENC.h"

#include <string.h>

#include <algorithm>

#include "harness.h"

EthernetClass Ethernet;

void EthernetClass::MACAddress(uint8_t *mac)
{
    const uint8_t fixed[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x01};
    memcpy(mac, fixed, sizeof fixed);
}

EthernetClient::EthernetClient() : peer_(nullptr), timeout_ms_(1000)
{
}

int EthernetClient::connect(IPAddress ip, uint16_t port)
{
    if (peer_ != nullptr)
        stop();
    const uint8_t bytes[4] = {ip[0], ip[1], ip[2], ip[3]};
    harness::Peer *p = harness::peer_at(bytes, port);
    const harness::ConnectOutcome outcome = harness::peer_attempt(p);
    if (outcome.refused)
        return 0;
    if (outcome.after_ms > timeout_ms_)
    {
        harness::advance_ms(timeout_ms_);
        p->open = false;
        return 0;
    }
    harness::advance_ms(outcome.after_ms);
    harness::peer_established(p);
    peer_ = p;
    return 1;
}

int EthernetClient::connect(const char *, uint16_t)
{
    harness::name_lookups++;
    return 0;
}

size_t EthernetClient::write(uint8_t b)
{
    return write(&b, 1);
}

size_t EthernetClient::write(const uint8_t *buf, size_t size)
{
    if (peer_ == nullptr || harness::peer_closed(peer_))
    {
        setWriteError();
        return 0;
    }
    const size_t taken = std::min(size, peer_->tx_room);
    harness::peer_receive(peer_, buf, taken);
    if (peer_->tx_room != SIZE_MAX)
        peer_->tx_room -= taken;
    return taken;
}

int EthernetClient::availableForWrite()
{
    if (peer_ == nullptr)
        return 0;
    return (int)std::min(peer_->tx_room, (size_t)2048);
}

int EthernetClient::available()
{
    return peer_ == nullptr ? 0 : (int)harness::peer_due(peer_);
}

int EthernetClient::read()
{
    uint8_t b = 0;
    return read(&b, 1) == 1 ? b : -1;
}

int EthernetClient::read(uint8_t *buf, size_t size)
{
    if (peer_ == nullptr)
        return -1;
    const size_t got = harness::peer_take(peer_, buf, size);
    return got > 0 ? (int)got : -1;
}

int EthernetClient::peek()
{
    if (peer_ == nullptr || harness::peer_due(peer_) == 0)
        return -1;
    return peer_->to_client.front().bytes.front();
}

void EthernetClient::stop()
{
    if (peer_ == nullptr)
        return;
    harness::advance_ms(timeout_ms_);
    harness::peer_client_closed(peer_);
    peer_ = nullptr;
}

uint8_t EthernetClient::connected()
{
    if (peer_ == nullptr)
        return 0;
    if (harness::peer_due(peer_) > 0)
        return 1;
    return harness::peer_eof(peer_) ? 0 : 1;
}
